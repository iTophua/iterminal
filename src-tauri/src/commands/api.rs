use axum::{
    extract::{Path, Query},
    http::{Method, StatusCode},
    response::{IntoResponse, Json},
    routing::{delete, get, post},
    Router,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio_util::sync::CancellationToken;
use tower_http::cors::CorsLayer;

use super::batch_exec;
use super::db::{self, ConnectionRecord};
use super::host_key::{self, HostKeyPolicy};
use super::sftp::{self, FileEntry};
use super::session_log;
use super::ssh_config;
use super::ssh::{self, CommandResult, MonitorData, SSHConnection};

use once_cell::sync::Lazy;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::RwLock;

static API_RUNNING: AtomicBool = AtomicBool::new(false);
static API_CANCELLATION_TOKEN: Lazy<RwLock<Option<CancellationToken>>> =
    Lazy::new(|| RwLock::new(None));

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ConnectionState {
    pub id: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub connected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiOperation {
    pub timestamp: String,
    pub operation: String,
    pub connection_id: Option<String>,
    pub details: String,
    pub success: bool,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ApiResponse<T> {
    pub success: bool,
    pub data: Option<T>,
    pub error: Option<String>,
}

impl<T: Serialize> ApiResponse<T> {
    pub fn success(data: T) -> Self {
        Self {
            success: true,
            data: Some(data),
            error: None,
        }
    }

    pub fn error(msg: &str) -> Self {
        Self {
            success: false,
            data: None,
            error: Some(msg.to_string()),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ConnectRequest {
    pub id: String,
    pub host: String,
    pub port: Option<u16>,
    pub username: String,
    pub password: Option<String>,
    /// 首次见到的主机密钥是否自动信任（等同 OpenSSH 的 accept-new）；缺省必须先在应用里确认过。
    /// 字段名用下划线风格（同 key_file 等）；兼容驼峰别名——写错成 acceptHostKey 时 serde 默认是静默忽略，
    /// 结果是「带了 true 也不生效」，比报错难查得多
    #[serde(default, alias = "acceptHostKey")]
    pub accept_host_key: bool,
    /// 本机私钥文件路径
    #[serde(default)]
    pub key_file: Option<String>,
    /// 私钥口令
    #[serde(default)]
    pub key_passphrase: Option<String>,
    /// 认证方式：password / publickey / agent；不传按 key_file / password 推断
    #[serde(default)]
    pub auth_method: Option<String>,
    /// 跳板机：已保存连接的 id
    #[serde(default)]
    pub jump_host_id: Option<String>,
    /// 服务器交互式验证（动态口令等）提问的预备回答，按提问顺序；不传则弹在应用窗口里由用户回答
    #[serde(default)]
    pub auth_answers: Option<Vec<String>>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ExecRequest {
    pub command: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PathRequest {
    pub path: String,
}

pub struct ApiState {
    pub app_handle: AppHandle,
    /// API 鉴权 token（为空则不校验）
    pub token: Option<String>,
}

fn emit_operation(
    app: &AppHandle,
    operation: &str,
    connection_id: Option<&str>,
    details: &str,
    success: bool,
    error: Option<&str>,
    result: Option<&str>,
) {
    let log = ApiOperation {
        timestamp: chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        operation: operation.to_string(),
        connection_id: connection_id.map(|s| s.to_string()),
        details: details.to_string(),
        success,
        error: error.map(|s| s.to_string()),
        result: result.map(|s| s.to_string()),
    };

    // 持久化到 DB（供独立日志页面查询历史）。
    // spawn_blocking 异步写：SQLite 单写者 + 每次事务 fsync，同步写在请求路径上会把
    // 高频调用（多智能体轮询）串行排队并阻塞 tokio worker。日志允许偶尔丢失，不等结果。
    // 无 tokio runtime 的上下文（理论上不存在）退回同步写。
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            let op = operation.to_string();
            let cid = connection_id.map(|s| s.to_string());
            let det = details.to_string();
            let err = error.map(|s| s.to_string());
            let res = result.map(|s| s.to_string());
            handle.spawn_blocking(move || {
                db::save_mcp_log(
                    &op,
                    cid.as_deref(),
                    &det,
                    success,
                    err.as_deref(),
                    res.as_deref(),
                );
            });
        }
        Err(_) => {
            db::save_mcp_log(operation, connection_id, details, success, error, result);
        }
    }

    let _ = app.emit("api-operation", &log);

    if let Some(id) = connection_id {
        let _ = app.emit(
            "connection-state-changed",
            serde_json::json!({
                "connectionId": id,
                "operation": operation,
                "success": success
            }),
        );

        // 同步到前端终端：
        // - exec 除外——exec handler 单独 emit 含完整输出的活动通知
        // - 连接管理类（connect/disconnect/quick_connect/list_saved）不需要显示在终端
        //   （连接建立时 shell 可能还没创建，写了也看不到）
        match operation {
            "exec" | "connect" | "disconnect" | "quick_connect" | "list_saved" => {}
            _ => {
            let label = match operation {
                "list_dir" => format!("\r\n\x1b[36m[MCP] ls {}\x1b[0m\r\n", details),
                "mkdir" => format!("\r\n\x1b[36m[MCP] mkdir {}\x1b[0m\r\n", details),
                "rm" => format!("\r\n\x1b[36m[MCP] rm {}\x1b[0m\r\n", details),
                "rename" => format!("\r\n\x1b[36m[MCP] mv {}\x1b[0m\r\n", details),
                "read_file" => format!("\r\n\x1b[36m[MCP] cat {}\x1b[0m\r\n", details),
                "write_file" => format!("\r\n\x1b[36m[MCP] write {}\x1b[0m\r\n", details),
                "upload" => format!("\r\n\x1b[36m[MCP] upload {}\x1b[0m\r\n", details),
                "download" => format!("\r\n\x1b[36m[MCP] download {}\x1b[0m\r\n", details),
                _ => format!("\r\n\x1b[36m[MCP] {} {}\x1b[0m\r\n", operation, details),
            };
            emit_mcp_activity(app, id, &label);
            }
        }
    }
}

/// 发送增强的连接状态变更事件，附带连接信息（供前端自动打开终端）。
///
/// 与 emit_operation 的区别：这个附带 connection 对象，让前端无需再查 DB。
/// 仅在 connect/quick_connect 成功时调用。
async fn emit_connection_opened(
    app: &AppHandle,
    connection_id: &str,
    name: Option<&str>,
    host: &str,
    port: u16,
    username: &str,
) {
    let _ = app.emit(
        "connection-opened",
        serde_json::json!({
            "connectionId": connection_id,
            "connection": {
                "id": connection_id,
                "name": name.unwrap_or(host),
                "host": host,
                "port": port,
                "username": username
            }
        }),
    );
}

/// MCP 操作时把操作内容同步 emit 给前端终端，让用户能看到 AI 在做什么。
///
/// 前端 Terminal.tsx 订阅 `mcp-activity` 事件，按 connectionId 找到对应 xterm，
/// 把 `text` 写入终端显示。这样 MCP（iterminal-mcp-server）执行的命令和文件操作
/// 不会在前端"隐身"——用户能看到完整的操作记录。
fn emit_mcp_activity(app: &AppHandle, connection_id: &str, text: &str) {
    let _ = app.emit(
        "mcp-activity",
        serde_json::json!({
            "connectionId": connection_id,
            "text": text
        }),
    );
}

pub fn create_api_router(app_handle: AppHandle, token: Option<String>) -> Router {
    let state = Arc::new(ApiState { app_handle, token: token.clone() });

    Router::new()
        .route("/api/status", get(get_status))
        .route("/api/connections", get(list_connections))
        .route("/api/connections", post(create_connection))
        .route("/api/connections/{id}", delete(delete_connection))
        .route("/api/connections/{id}/test", post(test_connection_handler))
        .route("/api/connections/{id}/exec", post(execute_command_handler))
        .route("/api/connections/{id}/monitor", get(get_monitor_handler))
        .route("/api/connections/{id}/files", get(list_files_handler))
        .route(
            "/api/connections/{id}/mkdir",
            post(create_directory_handler),
        )
        .route("/api/connections/{id}/rm", post(delete_file_handler))
        .route("/api/connections/{id}/rename", post(rename_file_handler))
        .route("/api/connections/{id}/read_file", post(read_file_handler))
        .route("/api/connections/{id}/write_file", post(write_file_handler))
        .route("/api/connections/{id}/upload", post(upload_file_handler))
        .route(
            "/api/connections/{id}/download",
            post(download_file_handler),
        )
        .route(
            "/api/transfers/{task_id}",
            get(get_transfer_status_handler),
        )
        .route("/api/batch-exec", post(batch_exec_handler))
        .route("/api/session-logs", get(list_session_logs_handler))
        .route("/api/session-logs/read", get(read_session_log_handler))
        .route("/api/snippets", get(list_snippets_handler))
        .route("/api/ssh-config", get(preview_ssh_config_handler))
        .route("/api/ssh-config/import", post(import_ssh_config_handler))
        .route("/api/known-hosts", get(list_known_hosts_handler))
        .route("/api/known-hosts", delete(forget_known_host_handler))
        .route("/api/known-hosts/trust", post(trust_known_host_handler))
        .route("/api/saved-connections", get(list_saved_connections))
        .route("/api/saved-connections", post(save_and_connect_handler))
        .route(
            "/api/saved-connections/{id}/connect",
            post(quick_connect_handler),
        )
        .route(
            "/api/connections/{id}/network-stats",
            get(get_network_stats_handler),
        )
        .route(
            "/api/connections/{id}/processes",
            get(list_processes_handler),
        )
        .route(
            "/api/connections/{id}/kill-process",
            post(kill_process_handler),
        )
        .route("/api/connections/{id}/compress", post(compress_handler))
        .route("/api/connections/{id}/extract", post(extract_handler))
        .route(
            "/api/connections/{id}/search-files",
            get(search_files_handler),
        )
        .route(
            "/api/connections/{id}/upload-folder",
            post(upload_folder_handler),
        )
        .route(
            "/api/connections/{id}/create-file",
            post(create_file_handler),
        )
        .route(
            "/api/connections/{id}/delete-directory",
            post(delete_directory_handler),
        )
        .layer(axum::middleware::from_fn_with_state(
            token.clone(),
            auth_middleware,
        ))
        .layer(
            CorsLayer::new()
                .allow_origin([
                    "http://localhost:1430".parse().unwrap(),
                    "http://127.0.0.1:1430".parse().unwrap(),
                    format!("http://localhost:{}", api_server_port()).parse().unwrap(),
                    format!("http://127.0.0.1:{}", api_server_port()).parse().unwrap(),
                ])
                .allow_methods([Method::GET, Method::POST, Method::DELETE])
                .allow_headers(tower_http::cors::Any),
        )
        .with_state(state)
}

/// Token 鉴权 middleware：校验 Authorization: Bearer {token}。
/// /api/status 白名单不校验（健康检查）。token 为 None 时跳过（兼容旧版）。
async fn auth_middleware(
    axum::extract::State(expected_token): axum::extract::State<Option<String>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    // 无 token 配置 → 不校验
    let expected = match &expected_token {
        Some(t) if !t.is_empty() => t.clone(),
        _ => return next.run(req).await,
    };

    // 健康检查白名单
    if req.uri().path() == "/api/status" {
        return next.run(req).await;
    }

    // 校验 Authorization header
    let auth_header = req
        .headers()
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());

    match auth_header {
        Some(h) if h.starts_with("Bearer ") => {
            let provided = &h[7..];
            if provided == expected {
                next.run(req).await
            } else {
                (
                    StatusCode::UNAUTHORIZED,
                    Json(ApiResponse::<serde_json::Value>::error("Invalid token")),
                )
                    .into_response()
            }
        }
        _ => (
            StatusCode::UNAUTHORIZED,
            Json(ApiResponse::<serde_json::Value>::error(
                "Missing or invalid Authorization header",
            )),
        )
            .into_response(),
    }
}

async fn get_status() -> Json<ApiResponse<serde_json::Value>> {
    Json(ApiResponse::success(serde_json::json!({
        "name": "iTerminal API",
        "version": "1.0.0",
        "status": "running"
    })))
}

async fn list_connections() -> Json<ApiResponse<Vec<ConnectionState>>> {
    let sessions = ssh::SESSIONS.read().await;
    let connections: Vec<ConnectionState> = sessions
        .iter()
        .map(|(id, session)| ConnectionState {
            id: id.clone(),
            host: session.connection.host.clone(),
            port: session.connection.port,
            username: session.connection.username.clone(),
            connected: true,
        })
        .collect();
    drop(sessions);
    Json(ApiResponse::success(connections))
}

/// MCP 请求 → 连接参数。认证方式写得不对时报错，不悄悄忽略
#[allow(clippy::too_many_arguments)]
fn to_ssh_connection(
    host: String,
    port: Option<u16>,
    username: String,
    password: Option<String>,
    key_file: Option<String>,
    key_passphrase: Option<String>,
    auth_method: Option<String>,
    jump_host_id: Option<String>,
) -> Result<SSHConnection, String> {
    let auth_method = match auth_method {
        None => None,
        Some(value) => Some(ssh::parse_auth_method(&value)?),
    };
    Ok(SSHConnection {
        host,
        port: port.unwrap_or(22),
        username,
        password,
        key_file,
        key_passphrase,
        auth_method,
        jump_host_id,
        auth_answers: None,
    })
}

/// MCP 请求里的 accept_host_key → 主机密钥策略。跟随应用的设置：默认首次见到的密钥自动信任，
/// 这时 accept_host_key 用不上；设置里打开了「连接新主机前先确认」才必须显式带上
fn host_key_policy(accept_new: bool) -> HostKeyPolicy {
    host_key::policy_for(host_key::confirm_new_hosts(), accept_new)
}

async fn create_connection(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Json(payload): Json<ConnectRequest>,
) -> Result<Json<ApiResponse<String>>, (StatusCode, Json<ApiResponse<String>>)> {
    let connection = to_ssh_connection(
        payload.host.clone(),
        payload.port,
        payload.username.clone(),
        payload.password.clone(),
        payload.key_file.clone(),
        payload.key_passphrase.clone(),
        payload.auth_method.clone(),
        payload.jump_host_id.clone(),
    )
    .map_err(|e| (StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))?;

    let details = format!(
        "{}@{}:{}",
        payload.username,
        payload.host,
        payload.port.unwrap_or(22)
    );

    let policy = host_key_policy(payload.accept_host_key);
    let connection = SSHConnection {
        auth_answers: payload.auth_answers.clone(),
        ..connection
    };

    match ssh::connect_ssh_with(
        payload.id.clone(),
        connection,
        policy,
        Some(state.app_handle.clone()),
    )
    .await
    {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "connect",
                Some(&payload.id),
                &details,
                true,
                None,
        None,
            );
            // 通知前端自动打开终端（附带连接信息）
            emit_connection_opened(
                &state.app_handle,
                &payload.id,
                None,
                &payload.host,
                payload.port.unwrap_or(22),
                &payload.username,
            )
            .await;
            Ok(Json(ApiResponse::success(payload.id)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "connect",
                Some(&payload.id),
                &details,
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

async fn delete_connection(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    let sessions = ssh::SESSIONS.read().await;
    let info = sessions.get(&id).map(|s| {
        format!(
            "{}@{}:{}",
            s.connection.username, s.connection.host, s.connection.port
        )
    });
    drop(sessions);

    match ssh::disconnect_ssh(id.clone()).await {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "disconnect",
                Some(&id),
                &info.unwrap_or_default(),
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(true)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "disconnect",
                Some(&id),
                &id,
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

async fn test_connection_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Json(payload): Json<ConnectRequest>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    let policy = host_key_policy(payload.accept_host_key);
    let connection = to_ssh_connection(
        payload.host,
        payload.port,
        payload.username,
        payload.password,
        payload.key_file,
        payload.key_passphrase,
        payload.auth_method,
        payload.jump_host_id,
    )
    .map_err(|e| (StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))?;
    let connection = SSHConnection {
        auth_answers: payload.auth_answers,
        ..connection
    };

    match ssh::test_connection_with(connection, policy, Some(state.app_handle.clone())).await
    {
        Ok(result) => Ok(Json(ApiResponse::success(result))),
        Err(e) => Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e)))),
    }
}

async fn execute_command_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<ExecRequest>,
) -> Result<Json<ApiResponse<CommandResult>>, (StatusCode, Json<ApiResponse<CommandResult>>)> {
    let full_command = payload.command.clone();

    match ssh::execute_command(id.clone(), payload.command).await {
        Ok(result) => {
            // exec 记录命令输出到日志（截断到 2000 字符，防止大输出撑爆 DB）
            let output_for_log = if result.output.is_empty() && result.error.is_none() {
                None
            } else {
                let combined = if let Some(stderr) = &result.error {
                    format!("{}{}", result.output, stderr)
                } else {
                    result.output.clone()
                };
                Some(if combined.len() > 2000 {
                    // 按字符边界截断，防止切在 UTF-8 多字节字符中间 panic
                    format!(
                        "{}…\n(截断，完整输出共 {} 字符)",
                        sftp::truncate_chars(&combined, 2000),
                        combined.chars().count()
                    )
                } else {
                    combined
                })
            };
            emit_operation(
                &state.app_handle,
                "exec",
                Some(&id),
                &full_command,
                result.success,
                result.error.as_deref(),
                output_for_log.as_deref(),
            );
            // 同步到前端终端：显示命令 + 输出 + 退出码
            let mut activity = format!("\r\n\x1b[36m[MCP] $\x1b[0m {}\r\n", full_command);
            if !result.output.is_empty() {
                activity.push_str(&result.output);
                if !result.output.ends_with('\n') {
                    activity.push('\n');
                }
            }
            if let Some(stderr) = &result.error {
                if !stderr.is_empty() {
                    activity.push_str(stderr);
                    if !stderr.ends_with('\n') {
                        activity.push('\n');
                    }
                }
            }
            if result.timed_out {
                activity.push_str("\x1b[33m[MCP] 命令超时被终止（60s），以上为超时前已收到的输出\x1b[0m\r\n");
            }
            if result.output_truncated {
                activity.push_str("\x1b[33m[MCP] 输出超过 1MB 已截断\x1b[0m\r\n");
            }
            activity.push_str(&format!(
                "\x1b[{}m[MCP] exit code: {}\x1b[0m\r\n",
                if result.success { "36" } else { "31" },
                if result.success { 0 } else { 1 }
            ));
            emit_mcp_activity(&state.app_handle, &id, &activity);
            Ok(Json(ApiResponse::success(result)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "exec",
                Some(&id),
                &full_command,
                false,
                Some(&e),
        None,
            );
            let activity = format!(
                "\r\n\x1b[36m[MCP] $\x1b[0m {}\r\n\x1b[31m[MCP] error: {}\x1b[0m\r\n",
                full_command, e
            );
            emit_mcp_activity(&state.app_handle, &id, &activity);
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

async fn get_monitor_handler(
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<MonitorData>>, (StatusCode, Json<ApiResponse<MonitorData>>)> {
    match ssh::get_system_monitor(id).await {
        Ok(data) => Ok(Json(ApiResponse::success(data))),
        Err(e) => Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e)))),
    }
}

async fn list_files_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Result<Json<ApiResponse<Vec<FileEntry>>>, (StatusCode, Json<ApiResponse<Vec<FileEntry>>>)> {
    let path = params
        .get("path")
        .cloned()
        .unwrap_or_else(|| "/".to_string());

    match sftp::list_directory(id.clone(), path.clone()).await {
        Ok(entries) => {
            emit_operation(&state.app_handle, "list_dir", Some(&id), &path, true, None, None);
            Ok(Json(ApiResponse::success(entries)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "list_dir",
                Some(&id),
                &path,
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

async fn create_directory_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<PathRequest>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    match sftp::create_directory(id.clone(), payload.path.clone()).await {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "mkdir",
                Some(&id),
                &payload.path,
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(true)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "mkdir",
                Some(&id),
                &payload.path,
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

async fn delete_file_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<PathRequest>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    match sftp::delete_file(id.clone(), payload.path.clone()).await {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "rm",
                Some(&id),
                &payload.path,
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(true)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "rm",
                Some(&id),
                &payload.path,
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

async fn rename_file_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<serde_json::Value>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    let old_path = payload
        .get("old_path")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let new_path = payload
        .get("new_path")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    match sftp::rename_file(id.clone(), old_path.to_string(), new_path.to_string()).await {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "rename",
                Some(&id),
                &format!("{} -> {}", old_path, new_path),
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(true)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "rename",
                Some(&id),
                &format!("{} -> {}", old_path, new_path),
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ReadFileRequest {
    pub path: String,
    pub max_size: Option<u64>,
}

async fn read_file_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<ReadFileRequest>,
) -> Result<Json<ApiResponse<sftp::FileContent>>, (StatusCode, Json<ApiResponse<sftp::FileContent>>)>
{
    let max_size = payload.max_size.unwrap_or(1024 * 1024);

    match sftp::read_file_content(id.clone(), payload.path.clone(), Some(max_size)).await {
        Ok(content) => {
            emit_operation(
                &state.app_handle,
                "read_file",
                Some(&id),
                &payload.path,
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(content)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "read_file",
                Some(&id),
                &payload.path,
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct WriteFileRequest {
    pub path: String,
    pub content: String,
}

async fn write_file_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<WriteFileRequest>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    match sftp::write_file_content(id.clone(), payload.path.clone(), payload.content.clone()).await
    {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "write_file",
                Some(&id),
                &payload.path,
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(true)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "write_file",
                Some(&id),
                &payload.path,
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct UploadRequest {
    pub local_path: String,
    pub remote_path: String,
    pub use_sudo: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TransferResult {
    pub success: bool,
    pub bytes_transferred: u64,
    pub error: Option<String>,
}

/// 传输发起响应：后台任务模式，立即返回 task_id 供轮询。
/// 大文件同步等完成会撞 agent host 的工具调用超时（329MB 传输数分钟），
/// 故改为 spawn 后台执行 + GET /api/transfers/{task_id} 轮询进度。
#[derive(Debug, Serialize)]
pub struct TransferInitiated {
    pub success: bool,
    pub task_id: String,
    pub state: String,
}

async fn upload_file_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<UploadRequest>,
) -> Result<Json<ApiResponse<TransferInitiated>>, (StatusCode, Json<ApiResponse<TransferInitiated>>)> {
    let task_id = format!("mcp-upload-{}", chrono::Utc::now().timestamp_millis());
    let kind = if payload.use_sudo.unwrap_or(false) {
        "upload_sudo"
    } else {
        "upload"
    };
    // 先建状态条目（total=0），后台任务内部的 set_transfer_running 会带准确 total 覆盖；
    // 本地文件打不开等早期失败也能落到这个条目上，轮询方不会拿到"任务不存在"
    sftp::set_transfer_running(&task_id, kind, 0).await;
    let task_id_for_response = task_id.clone();

    let details = format!("{} -> {}", payload.local_path, payload.remote_path);
    let app_handle = state.app_handle.clone();

    tokio::spawn(async move {
        let result = if kind == "upload_sudo" {
            sftp::upload_file_sudo_sync(
                id.clone(),
                payload.local_path.clone(),
                payload.remote_path.clone(),
            )
            .await
        } else {
            sftp::upload_file_sync(
                id.clone(),
                task_id.clone(),
                payload.local_path.clone(),
                payload.remote_path.clone(),
            )
            .await
        };

        match result {
            Ok(bytes) => {
                sftp::finish_transfer(&task_id, true, None, bytes).await;
                emit_operation(&app_handle, "upload", Some(&id), &details, true, None, None);
            }
            Err(e) => {
                sftp::finish_transfer(&task_id, false, Some(e.clone()), 0).await;
                emit_operation(&app_handle, "upload", Some(&id), &details, false, Some(&e), None);
            }
        }
    });

    Ok(Json(ApiResponse::success(TransferInitiated {
        success: true,
        task_id: task_id_for_response,
        state: "running".to_string(),
    })))
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DownloadRequest {
    pub remote_path: String,
    pub local_path: String,
}

async fn download_file_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<DownloadRequest>,
) -> Result<Json<ApiResponse<TransferInitiated>>, (StatusCode, Json<ApiResponse<TransferInitiated>>)> {
    let task_id = format!("mcp-download-{}", chrono::Utc::now().timestamp_millis());
    // 先建条目；download_file_sync 内部会带准确 total 覆盖
    sftp::set_transfer_running(&task_id, "download", 0).await;
    let task_id_for_response = task_id.clone();

    let details = format!("{} -> {}", payload.remote_path, payload.local_path);
    let app_handle = state.app_handle.clone();

    tokio::spawn(async move {
        let result = sftp::download_file_sync(
            id.clone(),
            task_id.clone(),
            payload.remote_path.clone(),
            payload.local_path.clone(),
        )
        .await;

        match result {
            Ok(bytes) => {
                sftp::finish_transfer(&task_id, true, None, bytes).await;
                emit_operation(&app_handle, "download", Some(&id), &details, true, None, None);
            }
            Err(e) => {
                sftp::finish_transfer(&task_id, false, Some(e.clone()), 0).await;
                emit_operation(
                    &app_handle,
                    "download",
                    Some(&id),
                    &details,
                    false,
                    Some(&e),
                    None,
                );
            }
        }
    });

    Ok(Json(ApiResponse::success(TransferInitiated {
        success: true,
        task_id: task_id_for_response,
        state: "running".to_string(),
    })))
}

/// 查询 MCP 后台传输任务状态（轮询端点）
async fn get_transfer_status_handler(
    Path(task_id): Path<String>,
) -> Result<Json<ApiResponse<sftp::McpTransferStatus>>, (StatusCode, Json<ApiResponse<sftp::McpTransferStatus>>)> {
    match sftp::get_mcp_transfer_status(&task_id).await {
        Some(s) => Ok(Json(ApiResponse::success(s))),
        None => Err((
            StatusCode::NOT_FOUND,
            Json(ApiResponse::error("传输任务不存在")),
        )),
    }
}

async fn list_saved_connections(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
) -> Json<ApiResponse<Vec<ConnectionRecord>>> {
    match db::get_connections() {
        Ok(connections) => {
            emit_operation(
                &state.app_handle,
                "list_saved",
                None,
                &format!("{} 条已保存连接", connections.len()),
                true,
                None,
        None,
            );
            Json(ApiResponse::success(connections))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "list_saved",
                None,
                "读取已保存连接",
                false,
                Some(&e),
        None,
            );
            Json(ApiResponse::error(&e))
        }
    }
}

/// 保存新连接并可选自动连接。
/// POST /api/saved-connections
#[derive(Debug, Serialize, Deserialize)]
pub struct SaveConnectionRequest {
    pub name: String,
    pub host: String,
    pub port: Option<u16>,
    pub username: String,
    pub password: Option<String>,
    pub key_file: Option<String>,
    /// 是否保存后自动连接
    #[serde(default, alias = "autoConnect")]
    pub auto_connect: bool,
    /// 自动连接时，首次见到的主机密钥是否自动信任
    #[serde(default, alias = "acceptHostKey")]
    pub accept_host_key: bool,
    #[serde(default)]
    pub key_passphrase: Option<String>,
    /// 认证方式：password / publickey / agent；不传按 key_file / password 推断
    #[serde(default)]
    pub auth_method: Option<String>,
    /// 跳板机：已保存连接的 id
    #[serde(default)]
    pub jump_host_id: Option<String>,
    /// 颜色标记，只用于界面上区分主机
    #[serde(default)]
    pub color: Option<String>,
}

async fn save_and_connect_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Json(payload): Json<SaveConnectionRequest>,
) -> Result<Json<ApiResponse<String>>, (StatusCode, Json<ApiResponse<String>>)> {
    let port = payload.port.unwrap_or(22);
    let id = format!("conn-{}", chrono::Utc::now().timestamp_millis());

    // 保存到 DB
    let record = ConnectionRecord {
        id: id.clone(),
        name: payload.name.clone(),
        host: payload.host.clone(),
        port,
        username: payload.username.clone(),
        password: payload.password.clone(),
        key_file: payload.key_file.clone(),
        key_passphrase: payload.key_passphrase.clone(),
        auth_method: payload.auth_method.clone(),
        jump_host_id: payload.jump_host_id.clone(),
        color: payload.color.clone(),
        group_name: None,
        tags: None,
        last_connected_at: None,
        created_at: None,
        updated_at: None,
        sort_order: None,
    };
    db::save_connection(record).map_err(|e| {
        (StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e)))
    })?;

    // MCP 写库绕过了前端 store，通知前端重载连接列表（连接管理/主机墙实时可见）
    let _ = state.app_handle.emit("connections-changed", ());

    let details = format!("{}@{}:{}", payload.username, payload.host, port);
    emit_operation(
        &state.app_handle,
        "save_connection",
        None,
        &format!("保存连接 {} ({})", payload.name, details),
        true,
        None,
None,
    );

    // 自动连接
    if payload.auto_connect {
        let policy = host_key_policy(payload.accept_host_key);
        let connection = to_ssh_connection(
            payload.host.clone(),
            Some(port),
            payload.username.clone(),
            payload.password.clone(),
            payload.key_file.clone(),
            payload.key_passphrase.clone(),
            payload.auth_method.clone(),
            payload.jump_host_id.clone(),
        )
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))?;
        match ssh::connect_ssh_with(
        id.clone(),
        connection,
        policy,
        Some(state.app_handle.clone()),
    )
    .await
    {
            Ok(_) => {
                emit_operation(
                    &state.app_handle,
                    "connect",
                    Some(&id),
                    &details,
                    true,
                    None,
            None,
                );
                emit_connection_opened(
                    &state.app_handle,
                    &id,
                    Some(&payload.name),
                    &payload.host,
                    port,
                    &payload.username,
                )
                .await;
            }
            Err(e) => {
                emit_operation(
                    &state.app_handle,
                    "connect",
                    Some(&id),
                    &details,
                    false,
                    Some(&e),
            None,
                );
                return Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))));
            }
        }
    }

    Ok(Json(ApiResponse::success(id)))
}

/// POST /api/saved-connections/{id}/connect 的可选请求体
#[derive(Debug, Default, Deserialize)]
pub struct QuickConnectRequest {
    /// 首次见到的主机密钥是否自动信任
    #[serde(default, alias = "acceptHostKey")]
    pub accept_host_key: bool,
}

/// 解析 quick connect 的请求体：不传、空、`{}` 都等同全默认值。
///
/// 不能用 `Option<Json<_>>` 提取：请求只要带了 `Content-Type: application/json`，axum 就要求请求体是
/// 合法 JSON，空请求体按解析失败直接拒绝（400 纯文本，进不到处理函数）。MCP 调用方不带
/// acceptHostKey 时发的正是「有 Content-Type、没请求体」的请求，按名称连接因此整条失效过。
fn parse_quick_connect_body(body: &[u8]) -> Result<QuickConnectRequest, String> {
    if body.iter().all(|byte| byte.is_ascii_whitespace()) {
        return Ok(QuickConnectRequest::default());
    }
    serde_json::from_slice(body).map_err(|e| format!("请求体格式错误: {e}"))
}

async fn quick_connect_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    body: axum::body::Bytes,
) -> Result<Json<ApiResponse<String>>, (StatusCode, Json<ApiResponse<String>>)> {
    let request = parse_quick_connect_body(&body)
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))?;

    let connections = db::get_connections()
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))?;

    let record = connections.iter().find(|c| c.id == id).ok_or_else(|| {
        (
            StatusCode::NOT_FOUND,
            Json(ApiResponse::error("连接未找到")),
        )
    })?;

    let connection = SSHConnection::from_record(&record);

    let details = format!("{}@{}:{}", record.username, record.host, record.port);
    let policy = host_key_policy(request.accept_host_key);
    // 克隆前端需要的信息（emit_connection_opened 用）
    let conn_name = record.name.clone();
    let conn_host = record.host.clone();
    let conn_port = record.port;
    let conn_username = record.username.clone();

    match ssh::connect_ssh_with(
        id.clone(),
        connection,
        policy,
        Some(state.app_handle.clone()),
    )
    .await
    {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "quick_connect",
                Some(&id),
                &details,
                true,
                None,
        None,
            );
            // 通知前端自动打开终端
            emit_connection_opened(
                &state.app_handle,
                &id,
                Some(&conn_name),
                &conn_host,
                conn_port,
                &conn_username,
            )
            .await;
            Ok(Json(ApiResponse::success(id)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "quick_connect",
                Some(&id),
                &details,
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct BatchExecRequest {
    /// 已连接或已保存的连接 id
    pub ids: Vec<String>,
    pub command: String,
    /// 临时建连时，首次见到的主机密钥是否自动信任
    #[serde(default, alias = "acceptHostKey")]
    pub accept_host_key: bool,
}

/// POST /api/batch-exec：在多条连接上并发执行同一条命令，汇总返回
async fn batch_exec_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Json(payload): Json<BatchExecRequest>,
) -> Result<Json<ApiResponse<Vec<batch_exec::BatchExecResult>>>, (StatusCode, Json<ApiResponse<Vec<batch_exec::BatchExecResult>>>)> {
    if payload.ids.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(ApiResponse::error("ids 不能为空")),
        ));
    }
    let details = format!("{} 条连接: {}", payload.ids.len(), payload.command);
    match batch_exec::run(
        &payload.ids,
        &payload.command,
        host_key_policy(payload.accept_host_key),
        Some(state.app_handle.clone()),
    )
    .await
    {
        Ok(results) => {
            let failed = results.iter().filter(|result| !result.success).count();
            emit_operation(
                &state.app_handle,
                "batch_exec",
                None,
                &format!("{}（成功 {} / 失败 {}）", details, results.len() - failed, failed),
                true,
        None,
        None,
            );
            Ok(Json(ApiResponse::success(results)))
        }
        Err(e) => {
            emit_operation(&state.app_handle, "batch_exec", None, &details, false, Some(&e), None);
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct SessionLogQuery {
    /// 日志目录；不给用默认的 ~/iTerminal/logs
    pub dir: Option<String>,
    pub limit: Option<usize>,
    pub name: Option<String>,
    pub max_bytes: Option<u64>,
}

/// GET /api/session-logs：会话日志文件，新的在前
async fn list_session_logs_handler(
    axum::extract::Query(query): axum::extract::Query<SessionLogQuery>,
) -> Json<ApiResponse<Vec<session_log::SessionLogFile>>> {
    match session_log::list_session_logs(query.dir.clone(), query.limit) {
        Ok(files) => Json(ApiResponse::success(files)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/session-logs/read?name=：读一份会话日志的末尾
async fn read_session_log_handler(
    axum::extract::Query(query): axum::extract::Query<SessionLogQuery>,
) -> Result<Json<ApiResponse<session_log::SessionLogContent>>, (StatusCode, Json<ApiResponse<session_log::SessionLogContent>>)> {
    let name = query.name.unwrap_or_default();
    match session_log::read_session_log(query.dir.clone(), name, query.max_bytes) {
        Ok(content) => Ok(Json(ApiResponse::success(content))),
        Err(e) => Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e)))),
    }
}

/// GET /api/snippets：用户保存的命令片段
async fn list_snippets_handler(
    axum::extract::Query(query): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<ApiResponse<Vec<db::Snippet>>> {
    match db::list_snippets(query.get("category").cloned()) {
        Ok(snippets) => Json(ApiResponse::success(snippets)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/ssh-config：预览用户 ~/.ssh/config 里可导入的 Host
async fn preview_ssh_config_handler(
) -> Result<Json<ApiResponse<Vec<ssh_config::SshConfigEntry>>>, (StatusCode, Json<ApiResponse<Vec<ssh_config::SshConfigEntry>>>)> {
    match ssh_config::preview_ssh_config() {
        Ok(entries) => Ok(Json(ApiResponse::success(entries))),
        Err(e) => Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e)))),
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct SshConfigImportRequest {
    /// 导入到的分组
    pub group: Option<String>,
    /// 只导入这些别名；不给则全部
    pub aliases: Option<Vec<String>>,
}

/// POST /api/ssh-config/import：把 ~/.ssh/config 的 Host 存成连接
async fn import_ssh_config_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Json(payload): Json<SshConfigImportRequest>,
) -> Result<Json<ApiResponse<ssh_config::SshConfigImportResult>>, (StatusCode, Json<ApiResponse<ssh_config::SshConfigImportResult>>)> {
    let entries = ssh_config::preview_ssh_config().map_err(|e| (StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))?;
    let entries: Vec<ssh_config::SshConfigEntry> = match &payload.aliases {
        None => entries,
        Some(aliases) => entries
            .into_iter()
            .filter(|entry| aliases.iter().any(|alias| alias.eq_ignore_ascii_case(&entry.alias)))
            .collect(),
    };

    match ssh_config::import(&entries, payload.group.as_deref()) {
        Ok(result) => {
            // MCP 写库绕过了前端 store，通知前端重载连接列表
            let _ = state.app_handle.emit("connections-changed", ());
            emit_operation(
                &state.app_handle,
                "import_ssh_config",
                None,
                &format!("从 ~/.ssh/config 导入 {} 条连接", result.imported),
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(result)))
        }
        Err(e) => Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e)))),
    }
}

/// GET /api/known-hosts：已信任的主机密钥
async fn list_known_hosts_handler(
) -> Result<
    Json<ApiResponse<Vec<host_key::KnownHostRecord>>>,
    (StatusCode, Json<ApiResponse<Vec<host_key::KnownHostRecord>>>),
> {
    match host_key::get_known_hosts() {
        Ok(records) => Ok(Json(ApiResponse::success(records))),
        Err(e) => Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e)))),
    }
}

#[derive(Debug, Deserialize)]
pub struct KnownHostQuery {
    pub host: String,
    pub port: u16,
    /// 只忘掉某一种类型；不给就忘掉这台主机的全部密钥
    pub key_type: Option<String>,
}

/// DELETE /api/known-hosts：忘记一台主机的密钥，下次连接会重新询问
async fn forget_known_host_handler(
    Query(query): Query<KnownHostQuery>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    match host_key::forget_host_key(query.host, query.port, query.key_type) {
        Ok(_) => Ok(Json(ApiResponse::success(true))),
        Err(e) => Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e)))),
    }
}

/// POST /api/known-hosts/trust 的请求体
#[derive(Debug, Deserialize)]
pub struct TrustHostKeyRequest {
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    /// 要信任的 SHA256 指纹。主机密钥已变化时必须带上，表示新指纹已核对过
    #[serde(default)]
    pub fingerprint: Option<String>,
}

/// POST /api/known-hosts/trust：握手取回服务器当前的主机密钥并记为信任（只握手、不登录）
async fn trust_known_host_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Json(payload): Json<TrustHostKeyRequest>,
) -> Result<Json<ApiResponse<host_key::HostKeyInfo>>, (StatusCode, Json<ApiResponse<host_key::HostKeyInfo>>)> {
    let port = payload.port.unwrap_or(22);
    let details = format!("{}:{}", payload.host, port);
    match host_key::trust(&payload.host, port, payload.fingerprint).await {
        Ok(info) => {
            emit_operation(&state.app_handle, "trust_host_key", None, &details, true, None, None);
            Ok(Json(ApiResponse::success(info)))
        }
        Err(e) => {
            emit_operation(&state.app_handle, "trust_host_key", None, &details, false, Some(&e), None);
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

async fn get_network_stats_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<ssh::NetworkStats>>, (StatusCode, Json<ApiResponse<ssh::NetworkStats>>)>
{
    match ssh::get_network_stats(id.clone()).await {
        Ok(stats) => {
            emit_operation(&state.app_handle, "network_stats", Some(&id), "网络统计", true, None, None);
            Ok(Json(ApiResponse::success(stats)))
        }
        Err(e) => {
            emit_operation(&state.app_handle, "network_stats", Some(&id), "网络统计", false, Some(&e), None);
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

async fn list_processes_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
) -> Result<
    Json<ApiResponse<Vec<ssh::ProcessInfo>>>,
    (StatusCode, Json<ApiResponse<Vec<ssh::ProcessInfo>>>),
> {
    match ssh::list_processes(id.clone()).await {
        Ok(processes) => {
            emit_operation(&state.app_handle, "list_processes", Some(&id), &format!("{} 个进程", processes.len()), true, None, None);
            Ok(Json(ApiResponse::success(processes)))
        }
        Err(e) => {
            emit_operation(&state.app_handle, "list_processes", Some(&id), "进程列表", false, Some(&e), None);
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct KillProcessRequest {
    pub pid: u32,
}

async fn kill_process_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<KillProcessRequest>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    match ssh::kill_process(id.clone(), payload.pid, None).await {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "kill_process",
                Some(&id),
                &format!("pid: {}", payload.pid),
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(true)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "kill_process",
                Some(&id),
                &format!("pid: {}", payload.pid),
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CompressRequest {
    pub source_path: String,
    pub target_path: String,
}

async fn compress_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<CompressRequest>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    match sftp::compress_file(
        id.clone(),
        payload.source_path.clone(),
        payload.target_path.clone(),
    )
    .await
    {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "compress",
                Some(&id),
                &format!("{} -> {}", payload.source_path, payload.target_path),
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(true)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "compress",
                Some(&id),
                &format!("{} -> {}", payload.source_path, payload.target_path),
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ExtractRequest {
    pub file_path: String,
    pub target_dir: String,
}

async fn extract_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<ExtractRequest>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    match sftp::extract_file(
        id.clone(),
        payload.file_path.clone(),
        payload.target_dir.clone(),
    )
    .await
    {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "extract",
                Some(&id),
                &format!("{} -> {}", payload.file_path, payload.target_dir),
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(true)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "extract",
                Some(&id),
                &format!("{} -> {}", payload.file_path, payload.target_dir),
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

async fn search_files_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Result<
    Json<ApiResponse<Vec<sftp::SearchResult>>>,
    (StatusCode, Json<ApiResponse<Vec<sftp::SearchResult>>>),
> {
    let path = params
        .get("path")
        .cloned()
        .unwrap_or_else(|| "/".to_string());
    let pattern = params
        .get("pattern")
        .cloned()
        .unwrap_or_else(|| "*".to_string());
    let max_results: u32 = params
        .get("max_results")
        .and_then(|s| s.parse().ok())
        .unwrap_or(100);

    match sftp::search_files(id.clone(), path.clone(), pattern.clone(), Some(max_results)).await {
        Ok(results) => {
            emit_operation(
                &state.app_handle,
                "search_files",
                Some(&id),
                &format!("path={}, pattern={}", path, pattern),
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(results)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "search_files",
                Some(&id),
                &format!("path={}, pattern={}", path, pattern),
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub struct UploadFolderRequest {
    pub local_path: String,
    pub remote_path: String,
    pub use_sudo: Option<bool>,
}

async fn upload_folder_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<UploadFolderRequest>,
) -> Result<Json<ApiResponse<TransferInitiated>>, (StatusCode, Json<ApiResponse<TransferInitiated>>)> {
    let task_id = format!(
        "mcp-upload-folder-{}",
        chrono::Utc::now().timestamp_millis()
    );
    // 文件夹总量未知，total=0；upload_folder 内部不发细粒度状态，只有 running/done/failed
    sftp::set_transfer_running(&task_id, "upload_folder", 0).await;
    let task_id_for_response = task_id.clone();

    let app_handle = state.app_handle.clone();
    let details = format!("{} -> {}", payload.local_path, payload.remote_path);

    tokio::spawn(async move {
        let result = sftp::upload_folder(
            id.clone(),
            payload.local_path.clone(),
            payload.remote_path.clone(),
            task_id.clone(),
            app_handle.clone(),
        )
        .await;

        match result {
            Ok(r) => {
                sftp::finish_transfer(
                    &task_id,
                    r.success,
                    r.error.clone(),
                    r.bytes_transferred,
                )
                .await;
                emit_operation(
                    &app_handle,
                    "upload_folder",
                    Some(&id),
                    &details,
                    r.success,
                    r.error.as_deref(),
                    None,
                );
            }
            Err(e) => {
                sftp::finish_transfer(&task_id, false, Some(e.clone()), 0).await;
                emit_operation(
                    &app_handle,
                    "upload_folder",
                    Some(&id),
                    &details,
                    false,
                    Some(&e),
                    None,
                );
            }
        }
    });

    Ok(Json(ApiResponse::success(TransferInitiated {
        success: true,
        task_id: task_id_for_response,
        state: "running".to_string(),
    })))
}

async fn create_file_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<PathRequest>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    match sftp::create_file(id.clone(), payload.path.clone(), None).await {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "create_file",
                Some(&id),
                &payload.path,
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(true)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "create_file",
                Some(&id),
                &payload.path,
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

async fn delete_directory_handler(
    axum::extract::State(state): axum::extract::State<Arc<ApiState>>,
    Path(id): Path<String>,
    Json(payload): Json<PathRequest>,
) -> Result<Json<ApiResponse<bool>>, (StatusCode, Json<ApiResponse<bool>>)> {
    match sftp::delete_directory(id.clone(), payload.path.clone()).await {
        Ok(_) => {
            emit_operation(
                &state.app_handle,
                "delete_directory",
                Some(&id),
                &payload.path,
                true,
                None,
        None,
            );
            Ok(Json(ApiResponse::success(true)))
        }
        Err(e) => {
            emit_operation(
                &state.app_handle,
                "delete_directory",
                Some(&id),
                &payload.path,
                false,
                Some(&e),
        None,
            );
            Err((StatusCode::BAD_REQUEST, Json(ApiResponse::error(&e))))
        }
    }
}

// ============ API Token 鉴权 ============

const MCP_TOKEN_SETTING_KEY: &str = "mcp_api_token";

/// token 文件名按构建区分：正式构建 `mcp_token`，开发构建 `mcp_token-dev`。
/// 与 `iterminal-dev.db`、27150 端口是同一套区分——共用一个文件的话，
/// 开发实例一开 MCP 服务就会用 dev 库里的 token 覆盖它，正式版的 MCP 客户端随即 401
fn mcp_token_file_name(dev_build: bool) -> &'static str {
    if dev_build {
        "mcp_token-dev"
    } else {
        "mcp_token"
    }
}

/// token 文件路径：`~/.iterminal/<文件名>`。MCP 侧读的也是这个路径
pub fn mcp_token_file_path() -> Option<std::path::PathBuf> {
    dirs::home_dir().map(|home| {
        home.join(".iterminal")
            .join(mcp_token_file_name(cfg!(debug_assertions)))
    })
}

/// 给人看的位置（错误提示、设置页）：home 用 `~` 缩写
pub fn mcp_token_file_display() -> String {
    format!(
        "~/.iterminal/{}",
        mcp_token_file_name(cfg!(debug_assertions))
    )
}

/// 生成 32 字节随机 token（hex 编码 = 64 字符）
fn generate_random_token() -> String {
    use rand::Rng;
    let bytes: [u8; 32] = rand::thread_rng().gen();
    hex::encode(bytes)
}

/// 将 token 写入文件供 MCP 服务器读取（权限 0600）
fn write_token_file(token: &str) {
    if let Some(path) = mcp_token_file_path() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if std::fs::write(&path, token).is_ok() {
            // Unix 下设置 0600 权限
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
            }
        }
    }
}

/// 确保 token 存在：DB 有则读，没有则生成并存 DB + 写文件。
/// 每次启动 API 服务（打开 MCP 开关）都会无条件用 DB 的 token 覆盖文件，
/// 保证 DB 与文件始终一致，避免 MCP 服务器读到过期 token 而鉴权失败。
fn ensure_mcp_token() -> Option<String> {
    // 尝试从 DB 读
    if let Ok(Some(stored)) = super::db::get_setting_inner(MCP_TOKEN_SETTING_KEY) {
        if !stored.is_empty() {
            // 无条件回写：确保文件内容与 DB 一致
            // （之前只在文件不存在时写，一旦两者脱节就永远修复不了，导致 401）
            write_token_file(&stored);
            return Some(stored);
        }
    }

    // 生成新 token
    let token = generate_random_token();
    let _ = super::db::save_setting_inner(MCP_TOKEN_SETTING_KEY, &token);
    write_token_file(&token);
    Some(token)
}

/// API 服务端口：正式构建 27149；debug 构建（npm run tauri dev）用 27150，
/// 避免开发实例与已安装的正式应用抢占同一端口，导致正式应用 MCP 401/静默失效。
pub fn api_server_port() -> u16 {
    if cfg!(debug_assertions) {
        27150
    } else {
        27149
    }
}

/// 获取当前 MCP token（明文，供设置页展示）
#[tauri::command]
pub async fn get_mcp_token() -> Result<Option<String>, String> {
    Ok(super::db::get_setting_inner(MCP_TOKEN_SETTING_KEY)?)
}

/// token 文件的位置（供设置页展示；按构建区分，所以不写死在前端）
#[tauri::command]
pub async fn get_mcp_token_file() -> Result<String, String> {
    Ok(mcp_token_file_display())
}

/// 重置 token：生成新的，存 DB + 写文件。
/// 注意：需要重启 API 服务才能生效（新连接用新 token）。
#[tauri::command]
pub async fn reset_mcp_token() -> Result<String, String> {
    let token = generate_random_token();
    super::db::save_setting_inner(MCP_TOKEN_SETTING_KEY, &token)?;
    write_token_file(&token);
    Ok(token)
}

pub async fn start_api_server(app_handle: AppHandle) {
    let cancel_token = CancellationToken::new();

    {
        let mut token_guard = API_CANCELLATION_TOKEN.write().await;
        *token_guard = Some(cancel_token.clone());
    }

    API_RUNNING.store(true, Ordering::SeqCst);

    // 生成或读取 API 鉴权 token
    let api_token = ensure_mcp_token();

    let app = create_api_router(app_handle, api_token);
    let port = api_server_port();
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));

    println!("iTerminal API Server running on http://{}", addr);

    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!(
                "Failed to bind API server on port {} ({}): {}。端口被占用通常意味着另一个 iTerminal 实例正在运行（dev 与正式应用端口已分离：debug=27150 / release=27149），请勿同时开启两个实例的 MCP，或稍后重试。",
                port,
                if cfg!(debug_assertions) { "dev 构建" } else { "正式构建" },
                e
            );
            API_RUNNING.store(false, Ordering::SeqCst);
            return;
        }
    };

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            cancel_token.cancelled().await;
            println!("API Server shutting down...");
        })
        .await
        .ok();

    API_RUNNING.store(false, Ordering::SeqCst);
    println!("API Server stopped");
}

#[tauri::command]
pub async fn is_api_server_running() -> bool {
    API_RUNNING.load(Ordering::SeqCst)
}

/// 同步读取 API 服务是否在运行（诊断信息用，不经过异步命令层）。
pub(crate) fn is_api_server_running_now() -> bool {
    API_RUNNING.load(Ordering::SeqCst)
}

#[tauri::command]
pub async fn stop_api_server() -> Result<bool, String> {
    if !API_RUNNING.load(Ordering::SeqCst) {
        return Ok(false);
    }

    let token_guard = API_CANCELLATION_TOKEN.read().await;
    if let Some(token) = token_guard.as_ref() {
        token.cancel();
    }

    for _ in 0..50 {
        if !API_RUNNING.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
    }

    Ok(true)
}

#[tauri::command]
pub async fn start_api_server_command(app_handle: AppHandle) -> Result<bool, String> {
    if API_RUNNING.load(Ordering::SeqCst) {
        return Ok(true);
    }

    {
        let token_guard = API_CANCELLATION_TOKEN.read().await;
        if let Some(token) = token_guard.as_ref() {
            if token.is_cancelled() {
                drop(token_guard);
                let mut token_guard = API_CANCELLATION_TOKEN.write().await;
                *token_guard = None;
            }
        }
    }

    std::thread::spawn(move || {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            start_api_server(app_handle).await;
        });
    });

    for _ in 0..50 {
        if API_RUNNING.load(Ordering::SeqCst) {
            return Ok(true);
        }
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
    }

    Err("Failed to start API server".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_api_response_success() {
        let response: ApiResponse<String> = ApiResponse::success("test data".to_string());
        assert!(response.success);
        assert_eq!(response.data, Some("test data".to_string()));
        assert!(response.error.is_none());
    }

    #[test]
    fn test_api_response_error() {
        let response: ApiResponse<String> = ApiResponse::error("something went wrong");
        assert!(!response.success);
        assert!(response.data.is_none());
        assert_eq!(response.error, Some("something went wrong".to_string()));
    }

    #[test]
    fn test_connection_state() {
        let state = ConnectionState {
            id: "conn-1".to_string(),
            host: "192.168.1.1".to_string(),
            port: 22,
            username: "root".to_string(),
            connected: true,
        };
        assert_eq!(state.id, "conn-1");
        assert_eq!(state.host, "192.168.1.1");
        assert!(state.connected);
    }

    #[test]
    fn test_api_operation() {
        let op = ApiOperation {
            timestamp: "2024-01-01 12:00:00".to_string(),
            operation: "connect".to_string(),
            connection_id: Some("conn-1".to_string()),
            details: "Connected to server".to_string(),
            success: true,
            error: None,
            result: None,
        };
        assert_eq!(op.operation, "connect");
        assert!(op.success);
    }

    #[test]
    fn test_connect_request() {
        let req = ConnectRequest {
            id: "conn-1".to_string(),
            host: "192.168.1.1".to_string(),
            port: Some(22),
            username: "root".to_string(),
            password: Some("secret".to_string()),
            accept_host_key: false,
            key_file: None,
            key_passphrase: None,
            auth_method: None,
            jump_host_id: None,
            auth_answers: None,
        };
        assert_eq!(req.id, "conn-1");
        assert_eq!(req.port, Some(22));
    }

    #[test]
    fn test_exec_request() {
        let req = ExecRequest {
            command: "ls -la".to_string(),
        };
        assert_eq!(req.command, "ls -la");
    }

    #[test]
    fn test_path_request() {
        let req = PathRequest {
            path: "/home/user".to_string(),
        };
        assert_eq!(req.path, "/home/user");
    }

    // 以下几条盯的是 MCP（src-tauri/src/mcp）与应用 API 之间的请求体契约：
    // 字段用下划线风格，驼峰拼写也认。MCP 那边发什么由 scripts/mcp-contract.mjs 把关。

    #[test]
    fn quick_connect_body_is_optional() {
        for body in ["", "  \n", "{}"] {
            let request = parse_quick_connect_body(body.as_bytes()).unwrap();
            assert!(!request.accept_host_key, "{body:?}");
        }
        for body in [r#"{"accept_host_key":true}"#, r#"{"acceptHostKey":true}"#] {
            let request = parse_quick_connect_body(body.as_bytes()).unwrap();
            assert!(request.accept_host_key, "{body}");
        }
        assert!(parse_quick_connect_body(b"{").is_err());
    }

    #[test]
    fn connect_request_reads_accept_host_key_in_both_spellings() {
        for body in [
            r#"{"id":"c1","host":"h","port":22,"username":"u","accept_host_key":true}"#,
            r#"{"id":"c1","host":"h","port":22,"username":"u","acceptHostKey":true}"#,
        ] {
            let request: ConnectRequest = serde_json::from_str(body).unwrap();
            assert!(request.accept_host_key, "{body}");
        }
        let request: ConnectRequest =
            serde_json::from_str(r#"{"id":"c1","host":"h","username":"u"}"#).unwrap();
        assert!(!request.accept_host_key);
    }

    #[test]
    fn save_connection_request_reads_camel_case_aliases() {
        let request: SaveConnectionRequest = serde_json::from_str(
            r#"{"name":"n","host":"h","username":"u","autoConnect":true,"acceptHostKey":true}"#,
        )
        .unwrap();
        assert!(request.auto_connect);
        assert!(request.accept_host_key);
    }

    #[test]
    fn batch_exec_request_reads_accept_host_key_in_both_spellings() {
        for body in [
            r#"{"ids":["a"],"command":"uptime","accept_host_key":true}"#,
            r#"{"ids":["a"],"command":"uptime","acceptHostKey":true}"#,
        ] {
            let request: BatchExecRequest = serde_json::from_str(body).unwrap();
            assert!(request.accept_host_key, "{body}");
        }
    }

    #[test]
    fn dev_build_keeps_its_own_token_file() {
        assert_eq!(mcp_token_file_name(false), "mcp_token");
        assert_eq!(mcp_token_file_name(true), "mcp_token-dev");
        // 测试跑在开发构建上：当前进程读写的就该是带 -dev 的那个，不碰正式版的
        assert_eq!(mcp_token_file_display(), "~/.iterminal/mcp_token-dev");
        let path = mcp_token_file_path().unwrap();
        assert!(
            path.ends_with(".iterminal/mcp_token-dev"),
            "{}",
            path.display()
        );
    }
}
