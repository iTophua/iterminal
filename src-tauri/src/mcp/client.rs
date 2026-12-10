//! 本机 HTTP API 客户端：鉴权 token、超时、错误透传。
//! 行为对齐原 Node 实现的 `apiCall`（请求体字段名、空请求体不带 Content-Type、401 重读 token 重试一次）。

use reqwest::{header::CONTENT_TYPE, Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
// 只要 Error::source（遍历 reqwest 的错误链），不引入 Error 这个名字
use std::error::Error as _;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// 慢认证服务器（PAM/GSSAPI）后端最长等 30 秒
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(60);
/// 不限时（大文件压缩/解压、批量执行可能很久）
pub const NO_TIMEOUT: Duration = Duration::ZERO;

/// ITERMINAL_API_BASE 只给契约测试（scripts/mcp-contract.mjs）换成假的应用 API 用
fn custom_api_base() -> Option<String> {
    std::env::var("ITERMINAL_API_BASE")
        .ok()
        .filter(|base| !base.is_empty())
}

/// 正常跟随本构建的 API 端口（release 27149 / debug 27150）
fn api_base() -> String {
    custom_api_base().unwrap_or_else(|| {
        format!(
            "http://127.0.0.1:{}",
            crate::commands::api::api_server_port()
        )
    })
}

/// 请求没发出去的原因
enum SendFailure {
    /// 目标端口没人监听：应用没启动，或 MCP 服务没开启
    Unreachable,
    /// 其它失败，已经是可以直接给调用方看的文字
    Other(String),
}

/// 请求发不出去是不是因为目标端口没人监听。
/// 系统错误在 reqwest 错误链的最里层；连接阶段的其它失败（解析、重置）不算
fn is_connection_refused(error: &reqwest::Error) -> bool {
    if !error.is_connect() {
        return false;
    }
    let mut source = error.source();
    while let Some(err) = source {
        if let Some(io) = err.downcast_ref::<std::io::Error>() {
            return io.kind() == std::io::ErrorKind::ConnectionRefused;
        }
        source = err.source();
    }
    false
}

fn send_failure(error: reqwest::Error) -> SendFailure {
    if is_connection_refused(&error) {
        SendFailure::Unreachable
    } else {
        SendFailure::Other(error.to_string())
    }
}

/// 应用 API 的统一响应；`data` / `error` 为空时后端也会带出 null，原样回给调用方
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiResponse {
    pub success: bool,
    #[serde(default)]
    pub data: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
}

impl ApiResponse {
    pub fn fail(error: impl Into<String>) -> Self {
        Self {
            success: false,
            data: None,
            error: Some(error.into()),
        }
    }

    pub fn into_value(self) -> Value {
        serde_json::to_value(self).expect("ApiResponse 一定能序列化")
    }
}

#[derive(Clone)]
pub struct ApiClient {
    http: reqwest::Client,
    base: String,
    /// 启动时读一次；401 时重读文件再试一次，不要求重启 MCP 会话
    token: Arc<Mutex<Option<String>>>,
    /// 连不上应用时是否在后台把它拉起来：只有工具调用开启（见 `for_tool_calls`）
    autostart: bool,
}

impl ApiClient {
    pub fn new() -> Self {
        Self::with_base(api_base())
    }

    pub fn with_base(base: String) -> Self {
        let http = reqwest::Client::builder()
            // 回环请求不走系统代理：HTTP_PROXY 没排除 localhost 时会把本机 API 请求发给代理
            .no_proxy()
            .build()
            .expect("构建 HTTP 客户端失败");
        Self {
            http,
            base: base.trim_end_matches('/').to_string(),
            token: Arc::new(Mutex::new(load_token())),
            autostart: false,
        }
    }

    /// 工具调用用的副本：连不上应用时允许把它在后台拉起来。
    /// 只给工具调用用——AI 工具一连上就会列举资源，那条路不能把应用拉起来；
    /// 指定了 ITERMINAL_API_BASE（契约测试指向假的应用）时也不拉：那不是本机的应用实例
    pub fn for_tool_calls(&self) -> Self {
        let mut client = self.clone();
        client.autostart = custom_api_base().is_none();
        client
    }

    pub async fn get(&self, path: &str) -> ApiResponse {
        self.call(Method::GET, path, None, DEFAULT_TIMEOUT).await
    }

    pub async fn delete(&self, path: &str) -> ApiResponse {
        self.call(Method::DELETE, path, None, DEFAULT_TIMEOUT).await
    }

    pub async fn post(&self, path: &str, body: Option<Value>) -> ApiResponse {
        self.call(Method::POST, path, body, DEFAULT_TIMEOUT).await
    }

    pub async fn call(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        timeout: Duration,
    ) -> ApiResponse {
        if self.autostart {
            self.exchange(
                method,
                path,
                body.as_ref(),
                timeout,
                super::autostart::ensure_app(),
            )
            .await
        } else {
            let give_up = std::future::ready(Err(super::autostart::UNREACHABLE.to_string()));
            self.exchange(method, path, body.as_ref(), timeout, give_up)
                .await
        }
    }

    /// 发一次请求。连不上应用时先跑 `restart`（把应用拉起来并等它就绪），成功后重发一次——
    /// 连接被拒说明请求根本没到应用，重发不会造成重复执行
    async fn exchange<F: Future<Output = Result<(), String>>>(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
        restart: F,
    ) -> ApiResponse {
        let mut response = match self.send(&method, path, body, timeout).await {
            Ok(response) => response,
            Err(SendFailure::Other(error)) => return ApiResponse::fail(error),
            Err(SendFailure::Unreachable) => {
                if let Err(reason) = restart.await {
                    return ApiResponse::fail(reason);
                }
                match self.send(&method, path, body, timeout).await {
                    Ok(response) => response,
                    Err(SendFailure::Unreachable) => {
                        return ApiResponse::fail(super::autostart::UNREACHABLE)
                    }
                    Err(SendFailure::Other(error)) => return ApiResponse::fail(error),
                }
            }
        };

        // 401：应用侧 token 可能已轮换，重读 token 文件一次并重试
        if response.status() == StatusCode::UNAUTHORIZED {
            if let Some(refreshed) = load_token() {
                // 锁只在比较和写入时持有，不能带进 await（否则 future 不是 Send）
                let changed = {
                    let mut token = self.token.lock().unwrap_or_else(|e| e.into_inner());
                    if token.as_ref() == Some(&refreshed) {
                        false
                    } else {
                        *token = Some(refreshed);
                        true
                    }
                };
                if changed {
                    response = match self.send(&method, path, body, timeout).await {
                        Ok(response) => response,
                        Err(SendFailure::Unreachable) => {
                            return ApiResponse::fail(super::autostart::UNREACHABLE)
                        }
                        Err(SendFailure::Other(error)) => return ApiResponse::fail(error),
                    };
                }
            }
        }

        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        if !status.is_success() {
            // 业务错误统一是 4xx，具体原因在 body 的 error 字段——透传给调用方
            let json_error = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v.get("error")?.as_str().map(str::to_string))
                .filter(|error| !error.is_empty());
            let detail = match json_error {
                Some(error) => format!("：{error}"),
                None => {
                    // body 不是 JSON（请求没进到处理函数就被拒，或网关的错误页）：把这段文本带出去
                    let plain = text.trim();
                    if plain.is_empty() {
                        format!(": {}", status.canonical_reason().unwrap_or(""))
                    } else {
                        format!(": {}", plain.chars().take(200).collect::<String>())
                    }
                }
            };
            return ApiResponse::fail(if status == StatusCode::UNAUTHORIZED {
                format!(
                    "HTTP 401: token 无效（已尝试重读 {} 重试仍失败，请在 iTerminal 设置中确认 MCP 已开启）",
                    crate::commands::api::mcp_token_file_display()
                )
            } else {
                format!("HTTP {}{}", status.as_u16(), detail)
            });
        }

        serde_json::from_str::<ApiResponse>(&text).unwrap_or_else(|_| ApiResponse {
            success: true,
            data: Some(Value::String(text)),
            error: None,
        })
    }

    async fn send(
        &self,
        method: &Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<reqwest::Response, SendFailure> {
        let mut request = self
            .http
            .request(method.clone(), format!("{}{}", self.base, path));
        // 没有请求体就不声明 Content-Type：应用那边只要看到 application/json 就要求请求体是合法 JSON，
        // 空请求体会被当成解析失败直接拒绝（400），根本进不到处理函数
        if let Some(body) = body {
            request = request
                .header(CONTENT_TYPE, "application/json")
                .body(body.to_string());
        }
        if let Some(token) = self.token.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            request = request.bearer_auth(token);
        }

        let send = request.send();
        if timeout.is_zero() {
            return send.await.map_err(send_failure);
        }
        let sent = tokio::time::timeout(timeout, send).await.map_err(|_| {
            SendFailure::Other(format!(
                "请求超时（{} 秒），文件可能过大或网络较慢",
                timeout.as_secs()
            ))
        })?;
        sent.map_err(send_failure)
    }
}

/// token 由应用生成（权限 0600）。先读应用写的那个文件——路径与应用侧共用同一个函数，
/// 按构建区分（开发构建是 mcp_token-dev）；XDG 目录是旧版留下的兜底
fn load_token() -> Option<String> {
    read_token(token_candidates())
}

fn token_candidates() -> impl Iterator<Item = std::path::PathBuf> {
    [
        crate::commands::api::mcp_token_file_path(),
        dirs::home_dir().map(|home| home.join(".config").join("iterminal").join("mcp_token")),
    ]
    .into_iter()
    .flatten()
}

fn read_token(mut paths: impl Iterator<Item = std::path::PathBuf>) -> Option<String> {
    paths
        .find_map(|path| std::fs::read_to_string(path).ok())
        .map(|token| token.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// 下面几个用例都靠「先占一个端口再放开」制造没人监听的端口。串行执行，
    /// 免得一个用例刚放开的端口正好被另一个用例的监听拿走
    static PORTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    /// 找一个此刻没人监听的回环端口：先占住再放开（调用期间需持有 PORTS）
    fn free_port() -> u16 {
        std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    /// 在 `port` 上起一个把请求体原样回显的服务，返回时已经开始监听
    async fn start_echo_server(port: u16) {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .unwrap();
        tokio::spawn(async move {
            let echo = axum::Router::new().fallback(|body: axum::body::Bytes| async move {
                let text = String::from_utf8(body.to_vec()).expect("请求体是 UTF-8");
                axum::Json(json!({ "success": true, "data": text, "error": null }))
            });
            axum::serve(listener, echo).await.unwrap();
        });
    }

    #[test]
    fn mcp_reads_the_token_file_the_app_writes_for_this_build() {
        // 两边共用同一个路径函数：应用按构建写哪个文件，MCP 就先读哪个
        assert_eq!(
            token_candidates().next(),
            crate::commands::api::mcp_token_file_path()
        );
    }

    #[test]
    fn token_is_trimmed_and_falls_back_to_the_next_candidate() {
        let dir = std::env::temp_dir().join(format!("iterminal-token-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let missing = dir.join("missing");
        let present = dir.join("present");
        std::fs::write(&present, "  abc123\n").unwrap();

        assert_eq!(
            read_token([missing.clone(), present.clone()].into_iter()).as_deref(),
            Some("abc123")
        );
        assert_eq!(
            read_token([missing, dir.join("also-missing")].into_iter()),
            None
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn connection_refused_is_told_apart_from_other_failures() {
        let _ports = PORTS.lock().await;
        // 用应用自己的客户端（不走系统代理），连一个没人监听的端口
        let client = ApiClient::with_base(format!("http://127.0.0.1:{}", free_port()));
        let error = client
            .http
            .get(format!("{}/api/status", client.base))
            .send()
            .await
            .unwrap_err();
        assert!(is_connection_refused(&error), "{error}");
    }

    #[tokio::test]
    async fn unreachable_app_reports_a_readable_reason() {
        let _ports = PORTS.lock().await;
        // with_base 出来的客户端不会拉起应用——契约测试和单测都靠这一点保证不真的启动 GUI
        let client = ApiClient::with_base(format!("http://127.0.0.1:{}", free_port()));
        let response = client.get("/api/status").await;
        assert!(!response.success);
        assert_eq!(
            response.error.as_deref(),
            Some(super::super::autostart::UNREACHABLE)
        );
    }

    #[test]
    fn only_tool_calls_may_launch_the_app() {
        // 默认不开：资源列举（AI 工具一连上就会做）不能把应用拉起来
        assert!(!ApiClient::new().autostart);
        // 指定了 ITERMINAL_API_BASE 时那是别的端点，连工具调用也不拉
        assert_eq!(
            ApiClient::new().for_tool_calls().autostart,
            custom_api_base().is_none()
        );
    }

    #[tokio::test]
    async fn request_is_resent_once_the_app_is_brought_up() {
        let _ports = PORTS.lock().await;
        let port = free_port(); // 放开后没人监听：此刻连上去是「连接被拒」
        let client = ApiClient::with_base(format!("http://127.0.0.1:{port}"));
        let body = json!({ "id": "c-1", "command": "uptime" });
        let brought_up = AtomicBool::new(false);
        let response = client
            .exchange(
                Method::POST,
                "/api/connections/c-1/exec",
                Some(&body),
                DEFAULT_TIMEOUT,
                async {
                    // 应用被拉起来的那一刻服务才开始监听
                    start_echo_server(port).await;
                    brought_up.store(true, Ordering::SeqCst);
                    Ok(())
                },
            )
            .await;
        assert!(
            brought_up.load(Ordering::SeqCst),
            "连接被拒后应先尝试拉起应用"
        );
        assert!(response.success, "{:?}", response.error);
        // 重发的是同一个请求
        assert_eq!(response.data, Some(json!(body.to_string())));
    }

    #[tokio::test]
    async fn failure_to_bring_up_the_app_is_the_reported_reason() {
        let _ports = PORTS.lock().await;
        let client = ApiClient::with_base(format!("http://127.0.0.1:{}", free_port()));
        let give_up = std::future::ready(Err("应用在运行，但 MCP 服务未开启".to_string()));
        let response = client
            .exchange(Method::GET, "/api/status", None, DEFAULT_TIMEOUT, give_up)
            .await;
        assert_eq!(
            response.error.as_deref(),
            Some("应用在运行，但 MCP 服务未开启")
        );
    }
}
