//! 本机 HTTP API 客户端：鉴权 token、超时、错误透传。
//! 行为对齐原 Node 实现的 `apiCall`（请求体字段名、空请求体不带 Content-Type、401 重读 token 重试一次）。

use reqwest::{header::CONTENT_TYPE, Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// 慢认证服务器（PAM/GSSAPI）后端最长等 30 秒
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(60);
/// 不限时（大文件压缩/解压、批量执行可能很久）
pub const NO_TIMEOUT: Duration = Duration::ZERO;

/// ITERMINAL_API_BASE 只给契约测试（scripts/mcp-contract.mjs）换成假的应用 API 用；
/// 正常跟随本构建的 API 端口（release 27149 / debug 27150）
fn api_base() -> String {
    if let Ok(base) = std::env::var("ITERMINAL_API_BASE") {
        if !base.is_empty() {
            return base;
        }
    }
    format!(
        "http://127.0.0.1:{}",
        crate::commands::api::api_server_port()
    )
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
        }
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
        let mut response = match self.send(&method, path, body.as_ref(), timeout).await {
            Ok(response) => response,
            Err(error) => return ApiResponse::fail(error),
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
                    response = match self.send(&method, path, body.as_ref(), timeout).await {
                        Ok(response) => response,
                        Err(error) => return ApiResponse::fail(error),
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
                "HTTP 401: token 无效（已尝试重读 ~/.iterminal/mcp_token 重试仍失败，请在 iTerminal 设置中确认 MCP 已开启）".to_string()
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
    ) -> Result<reqwest::Response, String> {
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
            return send.await.map_err(|e| e.to_string());
        }
        let sent = tokio::time::timeout(timeout, send).await.map_err(|_| {
            format!(
                "请求超时（{} 秒），文件可能过大或网络较慢",
                timeout.as_secs()
            )
        })?;
        sent.map_err(|e| e.to_string())
    }
}

/// token 由应用生成，写在 ~/.iterminal/mcp_token（权限 0600）；XDG 目录作为兜底
fn load_token() -> Option<String> {
    let home = dirs::home_dir()?;
    [
        home.join(".iterminal").join("mcp_token"),
        home.join(".config").join("iterminal").join("mcp_token"),
    ]
    .into_iter()
    .find_map(|path| std::fs::read_to_string(path).ok())
    .map(|token| token.trim().to_string())
}
