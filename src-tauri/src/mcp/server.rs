//! MCP server 本体：工具、资源、提示词。
//! 逻辑迁自原 Node 实现，对外行为（工具名、参数、请求体字段、返回文本）保持一致——
//! 契约测试见 scripts/mcp-contract.mjs。

use std::sync::OnceLock;

use reqwest::Method;
use rmcp::{
    model::{
        CallToolRequestParams, CallToolResult, Content, GetPromptRequestParams, GetPromptResult,
        Implementation, ListPromptsResult, ListResourcesResult, ListToolsResult,
        PaginatedRequestParams, Prompt, PromptMessage, PromptMessageRole, ProtocolVersion,
        ReadResourceRequestParams, ReadResourceResult, ResourceContents, ServerCapabilities,
        ServerInfo, Tool,
    },
    service::{RequestContext, RoleServer},
    ErrorData, ServerHandler,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::client::{ApiClient, ApiResponse, CONNECT_TIMEOUT, NO_TIMEOUT};

pub const SERVER_NAME: &str = "iterminal-mcp";
const HOST_KEY_CHALLENGE_PREFIX: &str = "HOST_KEY_CHALLENGE:";
/// 1MB 原始输出直接进上下文会撑爆（≈25 万 token），exec 保尾截断
const EXEC_OUTPUT_LIMIT: usize = 131072;
/// 每台只带回末尾 2000 字符：30 台机器的完整输出能把上下文吃光
const BATCH_OUTPUT_LIMIT: usize = 2000;

type Args = Map<String, Value>;
type DispatchResult = Result<Value, String>;

#[derive(Clone)]
pub struct McpServer {
    client: ApiClient,
}

impl Default for McpServer {
    fn default() -> Self {
        Self::new()
    }
}

impl McpServer {
    pub fn new() -> Self {
        Self {
            client: ApiClient::new(),
        }
    }
}

/// 工具定义（名称、说明、JSON Schema），编译期嵌入
fn tools() -> &'static [Tool] {
    static TOOLS: OnceLock<Vec<Tool>> = OnceLock::new();
    TOOLS.get_or_init(|| {
        serde_json::from_str(include_str!("tools.json")).expect("tools.json 不是合法的工具定义")
    })
}

fn prompts() -> &'static [Prompt] {
    static PROMPTS: OnceLock<Vec<Prompt>> = OnceLock::new();
    PROMPTS.get_or_init(|| {
        serde_json::from_str(include_str!("prompts.json"))
            .expect("prompts.json 不是合法的提示词定义")
    })
}

impl ServerHandler for McpServer {
    fn get_info(&self) -> ServerInfo {
        ServerInfo {
            protocol_version: ProtocolVersion::default(),
            capabilities: ServerCapabilities {
                prompts: Some(Default::default()),
                resources: Some(Default::default()),
                tools: Some(Default::default()),
                ..Default::default()
            },
            server_info: Implementation {
                name: SERVER_NAME.to_owned(),
                title: Some("iTerminal".to_owned()),
                version: env!("CARGO_PKG_VERSION").to_owned(),
                ..Default::default()
            },
            instructions: Some("通过 iTerminal 管理 SSH 连接、执行命令、传输文件。".to_owned()),
            ..Default::default()
        }
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        Ok(ListToolsResult {
            tools: tools().to_vec(),
            ..Default::default()
        })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let args = request.arguments.unwrap_or_default();
        let text = if !tools().iter().any(|tool| tool.name == request.name) {
            format!("未知工具: {}", request.name)
        } else {
            // 只有工具调用会在应用没开时把它拉起来（资源列举不行，见 ApiClient::for_tool_calls）
            match dispatch(&self.client.for_tool_calls(), &request.name, &args).await {
                Ok(value) => {
                    // 紧凑序列化（无缩进）：缩进空格在 LLM 上下文里是纯浪费；
                    // 部分工具已格式化为文本（list_dir / processes / saved-connections 等），直接透传
                    return Ok(CallToolResult::success(vec![Content::text(render(value))]));
                }
                // 工具内部的异常（缺参数等）：按协议约定放进 isError，而不是 JSON-RPC 错误
                Err(message) => format!("错误: {message}"),
            }
        };
        Ok(CallToolResult::error(vec![Content::text(text)]))
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        let result = self.client.get("/api/connections").await;
        let resources = result
            .data
            .as_ref()
            .and_then(as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|c| {
                        let username = txt(c, "username");
                        let host = txt(c, "host");
                        serde_json::from_value(json!({
                            "uri": format!("iterminal://{}/", txt(c, "id")),
                            "name": format!("{username}@{host}"),
                            "description": format!("SSH 连接 {username}@{host}:{} 的文件系统", num_of(c, "port")),
                            "mimeType": "text/directory",
                        }))
                        .ok()
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(ListResourcesResult {
            resources,
            ..Default::default()
        })
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResult, ErrorData> {
        let invalid =
            || ErrorData::invalid_params(format!("Invalid URI format: {}", request.uri), None);
        let rest = request
            .uri
            .strip_prefix("iterminal://")
            .ok_or_else(invalid)?;
        // uri 格式: iterminal://{connectionId}/{path}
        let (conn_id, raw_path) = rest.split_once('/').ok_or_else(invalid)?;
        let path = if raw_path.is_empty() {
            "/".to_string()
        } else {
            urlencoding::decode(raw_path)
                .map(|p| p.into_owned())
                .map_err(|_| invalid())?
        };
        let base = format!("/api/connections/{}", enc(conn_id));

        // 先尝试列目录
        let listing = self
            .client
            .get(&format!("{base}/files?path={}", enc(&path)))
            .await;
        if listing.success && listing.data.as_ref().is_some_and(Value::is_array) {
            let lines: Vec<String> = listing
                .data
                .as_ref()
                .and_then(as_array)
                .unwrap()
                .iter()
                .map(|f| {
                    format!(
                        "{} {}{}\t{} bytes\t{}",
                        if is_true(f, "is_directory") {
                            "📁"
                        } else {
                            "📄"
                        },
                        txt(f, "name"),
                        if is_true(f, "is_directory") { "/" } else { "" },
                        js_num(f.get("size").unwrap_or(&Value::Null)),
                        txt(f, "modified")
                    )
                })
                .collect();
            return Ok(ReadResourceResult {
                contents: vec![text_contents(
                    &request.uri,
                    format!("目录: {path}\n\n{}", lines.join("\n")),
                )],
            });
        }

        // 目录列表失败 → 可能是文件，尝试读内容
        let read = self
            .client
            .post(&format!("{base}/read_file"), Some(json!({ "path": path })))
            .await;
        if read.success {
            if let Some(content) = read
                .data
                .as_ref()
                .and_then(|d| d.get("content"))
                .and_then(Value::as_str)
            {
                return Ok(ReadResourceResult {
                    contents: vec![text_contents(&request.uri, content.to_string())],
                });
            }
        }
        let reason = listing
            .error
            .or(read.error)
            .unwrap_or_else(|| "未知错误".to_string());
        Err(ErrorData::internal_error(
            format!("无法读取 {path}: {reason}"),
            None,
        ))
    }

    async fn list_prompts(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListPromptsResult, ErrorData> {
        Ok(ListPromptsResult {
            prompts: prompts().to_vec(),
            ..Default::default()
        })
    }

    async fn get_prompt(
        &self,
        request: GetPromptRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<GetPromptResult, ErrorData> {
        let args = request.arguments.unwrap_or_default();
        let conn_id = arg(&args, "connection_id").unwrap_or_else(|| "<connection_id>".to_string());
        let template = match request.name.as_str() {
            "troubleshoot-high-cpu" => {
                let hint = arg(&args, "process_hint")
                    .map(|hint| format!("\n3. 重点关注进程名包含 \"{hint}\" 的进程"))
                    .unwrap_or_default();
                format!(
                    "请帮我在连接 {conn_id} 上排查 CPU 占用过高的问题。\n\n请依次执行以下命令并分析：\n\
                     1. 用 iter_exec 执行 `top -bn1 | head -20` 查看整体 CPU 使用和占用最高的进程\n\
                     2. 用 iter_exec 执行 `ps aux --sort=-%cpu | head -10` 查看 CPU 排名{hint}\n\n\
                     分析完后给出具体的优化建议。"
                )
            }
            "check-disk-space" => format!(
                "请帮我在连接 {conn_id} 上检查磁盘空间：\n\n\
                 1. 用 iter_exec 执行 `df -h` 查看各分区使用率\n\
                 2. 对使用率超过 80% 的分区，用 iter_exec 执行 `du -sh /* 2>/dev/null | sort -rh | head -10` 找大目录\n\
                 3. 给出清理建议（日志/缓存/临时文件等）"
            ),
            "analyze-logs" => {
                let service = arg(&args, "service").unwrap_or_else(|| "nginx".to_string());
                let lines = arg(&args, "lines").unwrap_or_else(|| "100".to_string());
                format!(
                    "请在连接 {conn_id} 上分析 {service} 的日志：\n\n\
                     1. 用 iter_exec 执行 `journalctl -u {service} --no-pager -n {lines}` 查看最近 {lines} 行\n\
                     2. 如果 journalctl 没有数据，尝试常见日志路径（/var/log/{service}/error.log 等）\n\
                     3. 找出 ERROR/WARN/FATAL 级别的日志并解释原因"
                )
            }
            "check-network" => format!(
                "请在连接 {conn_id} 上做网络诊断：\n\n\
                 1. 用 iter_exec 执行 `ss -tlnp` 查看监听端口\n\
                 2. 用 iter_exec 执行 `ss -tnp | head -20` 查看活动连接\n\
                 3. 用 iter_exec 执行 `iptables -L -n | head -30` 查看防火墙规则\n\
                 4. 分析是否有异常端口或可疑连接"
            ),
            "security-audit" => format!(
                "请在连接 {conn_id} 上做基础安全审计：\n\n\
                 1. 用 iter_exec 执行 `who` 查看当前登录用户\n\
                 2. 用 iter_exec 执行 `last -20` 查看最近登录记录\n\
                 3. 用 iter_exec 执行 `grep -v \"^#\" /etc/ssh/sshd_config | grep -E \"PermitRootLogin|PasswordAuthentication|Port \"` 检查 SSH 配置\n\
                 4. 用 iter_list_processes 查看是否有可疑进程\n\
                 5. 给出安全加固建议"
            ),
            other => {
                return Err(ErrorData::invalid_params(format!("Unknown prompt: {other}"), None));
            }
        };
        Ok(GetPromptResult {
            description: None,
            messages: vec![PromptMessage::new_text(PromptMessageRole::User, template)],
        })
    }
}

fn text_contents(uri: &str, text: String) -> ResourceContents {
    ResourceContents::TextResourceContents {
        uri: uri.to_string(),
        mime_type: Some("text/plain".to_string()),
        text,
        meta: None,
    }
}

async fn dispatch(client: &ApiClient, name: &str, args: &Args) -> DispatchResult {
    match name {
        "iter_status" => Ok(client.get("/api/status").await.into_value()),

        "iter_connect" => {
            let id = required(args, "id")?;
            let host = required(args, "host")?;
            let username = required(args, "username")?;
            let port = port_of(args);
            // 幂等复用：同 host:port:user 已有活跃连接时直接复用，省掉一次 SSH 握手（慢认证服务器可达 30s）
            let active = client.get("/api/connections").await;
            let existing = active.data.as_ref().and_then(as_array).and_then(|list| {
                list.iter().find(|c| {
                    txt(c, "host") == host
                        && c.get("port").and_then(Value::as_u64) == Some(u64::from(port))
                        && txt(c, "username") == username
                })
            });
            if let Some(existing) = existing {
                return Ok(json!({
                    "success": true,
                    "reused": true,
                    "id": txt(existing, "id"),
                    "message": format!("已复用现有连接 {username}@{host}"),
                }));
            }
            let mut body = object([
                ("id", json!(id)),
                ("host", json!(host)),
                ("port", json!(port)),
                ("username", json!(username)),
                // 请求体字段用下划线风格（应用 API 的字段名），和工具参数的驼峰不一样
                ("accept_host_key", json!(flag(args, "acceptHostKey"))),
                ("key_file", opt(args, "keyFile")),
                ("key_passphrase", opt(args, "keyPassphrase")),
                ("auth_method", opt(args, "authMethod")),
                ("jump_host_id", opt(args, "jumpHostId")),
                (
                    "auth_answers",
                    args.get("authAnswers").cloned().unwrap_or(Value::Null),
                ),
            ]);
            if let Some(password) = v(args, "password") {
                body["password"] = password.clone();
            }
            connect_tool(client, Method::POST, "/api/connections", Some(body)).await
        }

        "iter_disconnect" => {
            let id = required(args, "id")?;
            Ok(client.delete(&conn_path(&id, "")).await.into_value())
        }

        "iter_test_connection" => {
            let mut body = object([
                (
                    "id",
                    json!(format!("test-{}", chrono::Utc::now().timestamp_millis())),
                ),
                ("host", json!(required(args, "host")?)),
                ("port", json!(port_of(args))),
                ("username", json!(required(args, "username")?)),
                ("accept_host_key", json!(flag(args, "acceptHostKey"))),
                ("key_file", opt(args, "keyFile")),
                ("key_passphrase", opt(args, "keyPassphrase")),
                ("auth_method", opt(args, "authMethod")),
                ("jump_host_id", opt(args, "jumpHostId")),
                (
                    "auth_answers",
                    args.get("authAnswers").cloned().unwrap_or(Value::Null),
                ),
            ]);
            if let Some(password) = v(args, "password") {
                body["password"] = password.clone();
            }
            connect_tool(client, Method::POST, "/api/connections/test", Some(body)).await
        }

        "iter_list_connections" => Ok(client.get("/api/connections").await.into_value()),

        "iter_exec" => {
            let command = required(args, "command")?;
            let mut result = client
                .post(
                    &conn_path(&required(args, "id")?, "/exec"),
                    Some(json!({ "command": command })),
                )
                .await;
            // 1MB 原始输出直接进上下文会撑爆（≈25 万 token），保尾截断——日志类输出末尾最有价值
            if result.success {
                if let Some(output) = result.data.as_mut().and_then(|d| d.get_mut("output")) {
                    if let Some(text) = output.as_str() {
                        if text.chars().count() > EXEC_OUTPUT_LIMIT {
                            *output = Value::String(format!(
                                "[输出超 128KB，已保留末尾；需要头部或完整输出请用更精确的命令过滤，或重定向到文件后分段读取]\n{}",
                                tail_chars(text, EXEC_OUTPUT_LIMIT)
                            ));
                        }
                    }
                }
            }
            Ok(result.into_value())
        }

        "iter_batch_exec" => {
            let body = object([
                ("ids", args.get("ids").cloned().unwrap_or(Value::Null)),
                ("command", json!(required(args, "command")?)),
                ("accept_host_key", json!(flag(args, "acceptHostKey"))),
            ]);
            // 不限时：后端自带超时（建连 45s + 执行 60s）
            let result = client
                .call(Method::POST, "/api/batch-exec", Some(body), NO_TIMEOUT)
                .await;
            if !result.success {
                return Ok(result.into_value());
            }
            let Some(list) = result.data.as_ref().and_then(as_array) else {
                return Ok(result.into_value());
            };
            let ok = list.iter().filter(|x| is_true(x, "success")).count();
            let lines: Vec<String> = list
                .iter()
                .map(|x| {
                    let success = is_true(x, "success");
                    let timed_out = is_true(x, "timed_out");
                    let mark = if success {
                        "✓"
                    } else if timed_out {
                        "⏱"
                    } else {
                        "✗"
                    };
                    let detail = [txt(x, "error").trim_end(), txt(x, "output").trim_end()]
                        .into_iter()
                        .filter(|part| !part.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n");
                    let shown = if detail.chars().count() > BATCH_OUTPUT_LIMIT {
                        format!(
                            "{}\n…（输出过长，只保留末尾 2000 字符）",
                            tail_chars(&detail, BATCH_OUTPUT_LIMIT)
                        )
                    } else {
                        detail
                    };
                    let timeout_note = if timed_out {
                        "（超时，输出不完整）"
                    } else {
                        ""
                    };
                    let body = if shown.is_empty() {
                        "（无输出）"
                    } else {
                        &shown
                    };
                    format!("{mark} {}{timeout_note}\n{body}", txt(x, "label"))
                })
                .collect();
            Ok(Value::String(format!(
                "批量执行完成：成功 {ok} / {}\n\n{}",
                list.len(),
                lines.join("\n\n")
            )))
        }

        "iter_monitor" => {
            let mut result = client
                .get(&conn_path(&required(args, "id")?, "/monitor"))
                .await;
            // 核心数很多时 per_core 数组价值低且费 token，截断保留前 16 核
            if result.success {
                if let Some(cores) = result
                    .data
                    .as_mut()
                    .and_then(|d| d.get_mut("cpu"))
                    .and_then(|cpu| cpu.get_mut("per_core_usage"))
                    .and_then(Value::as_array_mut)
                {
                    cores.truncate(16);
                }
            }
            Ok(result.into_value())
        }

        "iter_list_dir" => {
            let path = s(args, "path").unwrap_or("/");
            let result = client
                .get(&format!(
                    "{}?path={}",
                    conn_path(&required(args, "id")?, "/files"),
                    enc(path)
                ))
                .await;
            if let Some(list) = successful_list(&result) {
                // 紧凑文本行（省略 path 前缀/permissions/年份），比 JSON 形式省约 8 倍 token
                let lines: Vec<String> = list
                    .iter()
                    .map(|f| {
                        format!(
                            "{} {}{} {} {}",
                            if is_true(f, "is_directory") { "d" } else { "-" },
                            txt(f, "name"),
                            if is_true(f, "is_directory") { "/" } else { "" },
                            fmt_size(num_of(f, "size")),
                            fmt_time(txt(f, "modified"))
                        )
                    })
                    .collect();
                Ok(Value::String(format!(
                    "目录 {path}（{} 项；权限位请用 iter_exec 跑 ls -la）\n{}",
                    list.len(),
                    lines.join("\n")
                )))
            } else {
                Ok(result.into_value())
            }
        }

        "iter_mkdir" => {
            let path = required(args, "path")?;
            Ok(client
                .post(
                    &conn_path(&required(args, "id")?, "/mkdir"),
                    Some(json!({ "path": path })),
                )
                .await
                .into_value())
        }

        "iter_rm" => {
            let path = required(args, "path")?;
            Ok(client
                .post(
                    &conn_path(&required(args, "id")?, "/rm"),
                    Some(json!({ "path": path })),
                )
                .await
                .into_value())
        }

        "iter_rename" => {
            let old_path = required(args, "old_path")?;
            let new_path = required(args, "new_path")?;
            Ok(client
                .post(
                    &conn_path(&required(args, "id")?, "/rename"),
                    Some(json!({ "old_path": old_path, "new_path": new_path })),
                )
                .await
                .into_value())
        }

        "iter_read_file" => {
            let path = required(args, "path")?;
            // 默认 64KB：1MB 文本进上下文会撑爆；大文件请用 iter_exec 过滤（tail -c / sed -n 等）
            let max_size = nonzero(args, "max_size").unwrap_or(65536.0);
            Ok(client
                .post(
                    &conn_path(&required(args, "id")?, "/read_file"),
                    Some(json!({ "path": path, "max_size": max_size as u64 })),
                )
                .await
                .into_value())
        }

        "iter_write_file" => {
            let path = required(args, "path")?;
            let content = required(args, "content")?;
            Ok(client
                .post(
                    &conn_path(&required(args, "id")?, "/write_file"),
                    Some(json!({ "path": path, "content": content })),
                )
                .await
                .into_value())
        }

        "iter_upload_file" => {
            let local_path = required(args, "local_path")?;
            let remote_path = required(args, "remote_path")?;
            let mut body = json!({ "local_path": local_path, "remote_path": remote_path });
            if flag(args, "use_sudo") {
                body["use_sudo"] = json!(true);
            }
            Ok(client
                .post(&conn_path(&required(args, "id")?, "/upload"), Some(body))
                .await
                .into_value())
        }

        "iter_download_file" => {
            let remote_path = required(args, "remote_path")?;
            let local_path = required(args, "local_path")?;
            Ok(client
                .post(
                    &conn_path(&required(args, "id")?, "/download"),
                    Some(json!({ "remote_path": remote_path, "local_path": local_path })),
                )
                .await
                .into_value())
        }

        "iter_transfer_status" => {
            let task_id = required(args, "task_id")?;
            Ok(client
                .get(&format!("/api/transfers/{}", enc(&task_id)))
                .await
                .into_value())
        }

        "iter_list_saved_connections" => {
            let result = client.get("/api/saved-connections").await;
            if let Some(list) = successful_list(&result) {
                // 紧凑文本行：省略 UUID/时间戳等对 LLM 无语义的字段（连接用 iter_quick_connect 传名称即可）
                let lines: Vec<String> = list
                    .iter()
                    .map(|c| {
                        let mut parts = vec![
                            txt(c, "name").to_string(),
                            format!(
                                "{}@{}:{}",
                                txt(c, "username"),
                                txt(c, "host"),
                                js_num(c.get("port").unwrap_or(&Value::Null))
                            ),
                        ];
                        if let Some(group) = txt_opt(c, "group_name") {
                            parts.push(format!("[{group}]"));
                        }
                        if let Some(tags) = c.get("tags").and_then(Value::as_array) {
                            let tags = tags
                                .iter()
                                .filter_map(Value::as_str)
                                .map(|t| format!("#{t}"))
                                .collect::<Vec<_>>()
                                .join(" ");
                            if !tags.is_empty() {
                                parts.push(tags);
                            }
                        }
                        if let Some(key) = txt_opt(c, "key_file") {
                            parts.push(format!("key={key}"));
                        }
                        parts.join(" ")
                    })
                    .collect();
                Ok(Value::String(format!(
                    "已保存 {} 个连接（iter_quick_connect 传名称或 IP 片段即可连接）\n{}",
                    list.len(),
                    lines.join("\n")
                )))
            } else {
                Ok(result.into_value())
            }
        }

        "iter_quick_connect" => {
            let key = s(args, "id").unwrap_or("");
            let mut conn_id = key.to_string();
            // 非 UUID 一律按键解析（见 find_saved_connection）
            if !key.is_empty() && !is_uuid(key) {
                let record = find_saved_connection(client, key).await?;
                conn_id = txt(&record, "id").to_string();
            }
            let body = flag(args, "acceptHostKey").then(|| json!({ "accept_host_key": true }));
            connect_tool(
                client,
                Method::POST,
                &format!("/api/saved-connections/{}/connect", enc(&conn_id)),
                body,
            )
            .await
        }

        "iter_save_connection" => {
            let mut body = object([
                ("name", json!(required(args, "name")?)),
                ("host", json!(required(args, "host")?)),
                ("username", json!(required(args, "username")?)),
                ("key_file", opt(args, "keyFile")),
                ("key_passphrase", opt(args, "keyPassphrase")),
                ("auth_method", opt(args, "authMethod")),
                ("jump_host_id", opt(args, "jumpHostId")),
                ("color", opt(args, "color")),
                ("auto_connect", json!(flag(args, "autoConnect"))),
                ("accept_host_key", json!(flag(args, "acceptHostKey"))),
            ]);
            if let Some(port) = v(args, "port") {
                body["port"] = port.clone();
            }
            if let Some(password) = v(args, "password") {
                body["password"] = password.clone();
            }
            connect_tool(client, Method::POST, "/api/saved-connections", Some(body)).await
        }

        "iter_preview_ssh_config" => {
            let result = client.get("/api/ssh-config").await;
            if let Some(list) = successful_list(&result) {
                Ok(Value::String(if list.is_empty() {
                    "~/.ssh/config 里没有可导入的 Host".to_string()
                } else {
                    list.iter()
                        .map(|e| {
                            let mut parts = vec![
                                txt(e, "alias").to_string(),
                                format!(
                                    "{}@{}:{}",
                                    txt_opt(e, "user").unwrap_or("<本机用户>"),
                                    txt(e, "host_name"),
                                    js_num(e.get("port").unwrap_or(&Value::Null))
                                ),
                            ];
                            if let Some(key) = txt_opt(e, "identity_file") {
                                parts.push(format!("key={key}"));
                            }
                            if let Some(via) = txt_opt(e, "proxy_jump") {
                                parts.push(format!("via={via}"));
                            }
                            if let Some(unsupported) = txt_opt(e, "unsupported") {
                                parts.push(format!("[不支持: {unsupported}]"));
                            }
                            parts.join(" ")
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                }))
            } else {
                Ok(result.into_value())
            }
        }

        "iter_import_ssh_config" => {
            let mut body = Map::new();
            if let Some(group) = v(args, "group") {
                body.insert("group".to_string(), group.clone());
            }
            if let Some(aliases) = v(args, "aliases") {
                body.insert("aliases".to_string(), aliases.clone());
            }
            Ok(client
                .post("/api/ssh-config/import", Some(Value::Object(body)))
                .await
                .into_value())
        }

        "iter_list_snippets" => {
            let query = s(args, "category")
                .map(|c| format!("?category={}", enc(c)))
                .unwrap_or_default();
            let result = client.get(&format!("/api/snippets{query}")).await;
            if let Some(list) = successful_list(&result) {
                let keyword = s(args, "keyword")
                    .map(|k| k.to_lowercase())
                    .unwrap_or_default();
                let items: Vec<&Value> = list
                    .iter()
                    .filter(|item| {
                        keyword.is_empty()
                            || format!("{} {}", txt(item, "title"), txt(item, "command"))
                                .to_lowercase()
                                .contains(&keyword)
                    })
                    .collect();
                Ok(Value::String(if items.is_empty() {
                    "没有匹配的片段".to_string()
                } else {
                    format!(
                        "共 {} 条片段\n{}",
                        items.len(),
                        items
                            .iter()
                            .map(|item| {
                                format!(
                                    "{}{}: {}{}",
                                    txt(item, "title"),
                                    txt_opt(item, "category")
                                        .map(|c| format!(" [{c}]"))
                                        .unwrap_or_default(),
                                    txt(item, "command"),
                                    txt_opt(item, "description")
                                        .map(|d| format!(" — {d}"))
                                        .unwrap_or_default()
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n")
                    )
                }))
            } else {
                Ok(result.into_value())
            }
        }

        "iter_list_session_logs" => {
            let query = query_string(&[
                ("dir", v(args, "dir").map(js_value)),
                (
                    "limit",
                    positive(args, "limit").map(|n| format!("{}", n.floor())),
                ),
            ]);
            let result = client.get(&format!("/api/session-logs{query}")).await;
            if let Some(list) = successful_list(&result) {
                Ok(Value::String(if list.is_empty() {
                    "还没有会话日志（用户可能没开启会话日志，或开启后还没有终端输出）".to_string()
                } else {
                    format!(
                        "共 {} 份日志，新的在前\n{}",
                        list.len(),
                        list.iter()
                            .map(|f| {
                                format!(
                                    "{} ({}, {})",
                                    txt(f, "name"),
                                    fmt_size(num_of(f, "size")),
                                    fmt_unix(num_of(f, "modified_at"))
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n")
                    )
                }))
            } else {
                Ok(result.into_value())
            }
        }

        "iter_read_session_log" => {
            let query = query_string(&[
                ("name", Some(s(args, "name").unwrap_or("").to_string())),
                ("dir", v(args, "dir").map(js_value)),
                (
                    "max_bytes",
                    positive(args, "maxBytes").map(|n| format!("{}", n.floor())),
                ),
            ]);
            let result = client.get(&format!("/api/session-logs/read{query}")).await;
            if result.success {
                if let Some(data) = &result.data {
                    let truncated = if is_true(data, "truncated") {
                        "，只显示末尾"
                    } else {
                        ""
                    };
                    return Ok(Value::String(format!(
                        "{}（{}{truncated}）\n\n{}",
                        txt(data, "name"),
                        fmt_size(num_of(data, "size")),
                        txt(data, "content")
                    )));
                }
            }
            Ok(result.into_value())
        }

        "iter_list_known_hosts" => {
            let result = client.get("/api/known-hosts").await;
            if let Some(list) = successful_list(&result) {
                Ok(Value::String(if list.is_empty() {
                    "还没有信任过任何主机".to_string()
                } else {
                    format!(
                        "已信任 {} 条主机密钥\n{}",
                        list.len(),
                        list.iter()
                            .map(|k| {
                                format!(
                                    "{}:{} {} {}{}",
                                    txt(k, "host"),
                                    js_num(k.get("port").unwrap_or(&Value::Null)),
                                    txt(k, "key_type"),
                                    txt(k, "fingerprint"),
                                    txt_opt(k, "first_seen_at")
                                        .map(|t| format!(" ({})", fmt_time(t)))
                                        .unwrap_or_default()
                                )
                            })
                            .collect::<Vec<_>>()
                            .join("\n")
                    )
                }))
            } else {
                Ok(result.into_value())
            }
        }

        "iter_forget_known_host" => {
            let host = required(args, "host")?;
            let query = query_string(&[
                ("host", Some(host)),
                ("port", Some(port_of(args).to_string())),
                ("key_type", v(args, "keyType").map(js_value)),
            ]);
            Ok(client
                .delete(&format!("/api/known-hosts{query}"))
                .await
                .into_value())
        }

        "iter_trust_host_key" => {
            let mut host = s(args, "host").unwrap_or("").trim().to_string();
            let mut port = port_of(args);
            if let Some(key) = s(args, "id").map(str::trim).filter(|k| !k.is_empty()) {
                let record = find_saved_connection(client, key).await?;
                host = txt(&record, "host").to_string();
                port = record
                    .get("port")
                    .and_then(Value::as_u64)
                    .filter(|p| *p > 0)
                    .unwrap_or(22) as u16;
            }
            if host.is_empty() {
                return Err(
                    "需要 id（已保存连接的名称 / IP / 片段）或 host（主机地址）".to_string()
                );
            }
            let fingerprint = s(args, "fingerprint")
                .map(str::trim)
                .filter(|f| !f.is_empty())
                .map(|f| json!(f))
                .unwrap_or(Value::Null);
            let result = client
                .post(
                    "/api/known-hosts/trust",
                    Some(json!({ "host": host, "port": port, "fingerprint": fingerprint })),
                )
                .await;
            if result.success {
                if let Some(info) = &result.data {
                    return Ok(Value::String(format!(
                        "已信任 {host}:{port} 的主机密钥（{}，指纹 {}），之后连接不再被它拦下",
                        txt(info, "key_type"),
                        txt(info, "fingerprint")
                    )));
                }
            }
            Ok(result.into_value())
        }

        "iter_network_stats" => Ok(client
            .get(&conn_path(&required(args, "id")?, "/network-stats"))
            .await
            .into_value()),

        "iter_list_processes" => {
            let top = nonzero(args, "top").unwrap_or(20.0).clamp(1.0, 100.0) as usize;
            let result = client
                .get(&conn_path(&required(args, "id")?, "/processes"))
                .await;
            if let Some(list) = successful_list(&result) {
                // 紧凑文本行；全量进程列表（数百条×7字段 JSON）非常耗 token
                let shown = &list[..list.len().min(top)];
                let lines: Vec<String> = shown
                    .iter()
                    .map(|p| {
                        format!(
                            "{} {} {}% {}% {} {}",
                            js_num(p.get("pid").unwrap_or(&Value::Null)),
                            txt(p, "user"),
                            js_num(p.get("cpu").unwrap_or(&Value::Null)),
                            js_num(p.get("mem").unwrap_or(&Value::Null)),
                            fmt_size(num_of(p, "rss") * 1024.0),
                            tail_chars(txt(p, "command"), 80)
                        )
                    })
                    .collect();
                Ok(Value::String(format!(
                    "Top {} 进程 / 共 {}（按内存排序；rss 为物理内存）\npid user cpu mem rss command\n{}",
                    shown.len(),
                    list.len(),
                    lines.join("\n")
                )))
            } else {
                Ok(result.into_value())
            }
        }

        "iter_kill_process" => {
            let pid = v(args, "pid").cloned().unwrap_or(Value::Null);
            Ok(client
                .post(
                    &conn_path(&required(args, "id")?, "/kill-process"),
                    Some(json!({ "pid": pid })),
                )
                .await
                .into_value())
        }

        "iter_compress" => {
            let body = json!({
                "source_path": required(args, "source_path")?,
                "target_path": required(args, "target_path")?,
            });
            Ok(client
                .call(
                    Method::POST,
                    &conn_path(&required(args, "id")?, "/compress"),
                    Some(body),
                    NO_TIMEOUT,
                )
                .await
                .into_value())
        }

        "iter_extract" => {
            let body = json!({
                "file_path": required(args, "file_path")?,
                "target_dir": required(args, "target_dir")?,
            });
            Ok(client
                .call(
                    Method::POST,
                    &conn_path(&required(args, "id")?, "/extract"),
                    Some(body),
                    NO_TIMEOUT,
                )
                .await
                .into_value())
        }

        "iter_search_files" => {
            let query = format!(
                "?path={}&pattern={}&max_results={}",
                enc(&required(args, "path")?),
                enc(&required(args, "pattern")?),
                nonzero(args, "max_results")
                    .map(|n| js_num(&json!(n)))
                    .unwrap_or_else(|| "100".to_string())
            );
            let result = client
                .get(&format!(
                    "{}{query}",
                    conn_path(&required(args, "id")?, "/search-files")
                ))
                .await;
            if let Some(list) = successful_list(&result) {
                // 搜索结果跨目录，path 必须完整；省略 name（path 已含）与 modified
                let lines: Vec<String> = list
                    .iter()
                    .map(|f| {
                        format!(
                            "{} {} {}",
                            if is_true(f, "is_directory") { "d" } else { "-" },
                            txt(f, "path"),
                            fmt_size(num_of(f, "size"))
                        )
                    })
                    .collect();
                Ok(Value::String(format!(
                    "{} 个匹配\n{}",
                    list.len(),
                    lines.join("\n")
                )))
            } else {
                Ok(result.into_value())
            }
        }

        "iter_upload_folder" => {
            let mut body = json!({
                "local_path": required(args, "local_path")?,
                "remote_path": required(args, "remote_path")?,
            });
            if flag(args, "use_sudo") {
                body["use_sudo"] = json!(true);
            }
            Ok(client
                .post(
                    &conn_path(&required(args, "id")?, "/upload-folder"),
                    Some(body),
                )
                .await
                .into_value())
        }

        "iter_create_file" => {
            let path = required(args, "path")?;
            Ok(client
                .post(
                    &conn_path(&required(args, "id")?, "/create-file"),
                    Some(json!({ "path": path })),
                )
                .await
                .into_value())
        }

        "iter_delete_directory" => {
            let path = required(args, "path")?;
            Ok(client
                .post(
                    &conn_path(&required(args, "id")?, "/delete-directory"),
                    Some(json!({ "path": path })),
                )
                .await
                .into_value())
        }

        other => Err(format!("未知工具: {other}")),
    }
}

/// 连接类工具统一走这里。主机密钥需要用户确认时，后端在错误里带挑战（JSON），
/// 原样透传对 Agent 没有用——换成它下一步该做什么。
async fn connect_tool(
    client: &ApiClient,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> DispatchResult {
    let response = client.call(method, path, body, CONNECT_TIMEOUT).await;
    if response.success {
        return Ok(response.into_value());
    }
    let error = response.error.clone().unwrap_or_default();
    let Some(challenge_json) = error
        .find(HOST_KEY_CHALLENGE_PREFIX)
        .map(|i| &error[i + HOST_KEY_CHALLENGE_PREFIX.len()..])
    else {
        return Ok(response.into_value());
    };
    let Ok(challenge) = serde_json::from_str::<HostKeyChallenge>(challenge_json) else {
        return Ok(response.into_value());
    };
    let Some(presented) = challenge.presented else {
        return Ok(response.into_value());
    };

    if challenge.kind == "changed" {
        let trusted = challenge.trusted.unwrap_or_else(|| HostKeyInfo {
            key_type: "未知".to_string(),
            fingerprint: "未知".to_string(),
        });
        return Ok(json!({
            "success": false,
            "host_key": "changed",
            "error": format!(
                "{}:{} 的主机密钥与之前信任的不一致（原 {} {}，现为 {} {}）。可能是服务器重装，也可能是中间人攻击，\
                 不能由你代为确认：把新指纹交给用户核对，确认服务器确实更换了密钥后，带 fingerprint 调用 \
                 iter_trust_host_key，再重试连接",
                challenge.host, challenge.port, trusted.key_type, trusted.fingerprint, presented.key_type, presented.fingerprint
            ),
        }));
    }
    Ok(json!({
        "success": false,
        "host_key": "unknown",
        "error": format!(
            "尚未信任 {}:{} 的主机密钥（{}，指纹 {}）。用户在 iTerminal 设置里打开了「连接新主机前先确认」。\
             向用户核对该指纹无误后，带 acceptHostKey: true 重新调用即可信任并连接（或调用 iter_trust_host_key 记为信任）；\
             已信任的密钥见 iter_list_known_hosts",
            challenge.host, challenge.port, presented.key_type, presented.fingerprint
        ),
    }))
}

#[derive(Debug, Deserialize, Serialize)]
struct HostKeyChallenge {
    kind: String,
    host: String,
    port: u16,
    presented: Option<HostKeyInfo>,
    #[serde(default)]
    trusted: Option<HostKeyInfo>,
}

#[derive(Debug, Deserialize, Serialize)]
struct HostKeyInfo {
    key_type: String,
    fingerprint: String,
}

/// 把「名称 / IP / 片段 / ID」解析成一条已保存的连接：ID → 精确名称 → 精确 host → 名称/host 包含
/// （IP 片段如 "11.114" 匹配 172.18.11.114）。片段多命中时不猜——连错服务器比多问一步代价大
async fn find_saved_connection(client: &ApiClient, key: &str) -> Result<Value, String> {
    let list = client.get("/api/saved-connections").await;
    let empty: Vec<Value> = Vec::new();
    let records = list.data.as_ref().and_then(as_array).unwrap_or(&empty);
    let is_id = is_uuid(key);
    let mut matches: Vec<Value> = records
        .iter()
        .filter(|c| txt(c, if is_id { "id" } else { "name" }) == key)
        .cloned()
        .collect();
    if matches.is_empty() && !is_id {
        matches = records
            .iter()
            .filter(|c| txt(c, "host") == key)
            .cloned()
            .collect();
    }
    if matches.is_empty() && !is_id {
        matches = records
            .iter()
            .filter(|c| txt(c, "name").contains(key) || txt(c, "host").contains(key))
            .cloned()
            .collect();
    }
    match matches.len() {
        0 => Err(format!(
            "没有匹配 \"{key}\" 的连接，可用 iter_list_saved_connections 查看全部"
        )),
        1 => Ok(matches.remove(0)),
        _ => {
            let candidates = matches
                .iter()
                .take(10)
                .map(|c| {
                    format!(
                        "{} {}@{}",
                        txt(c, "name"),
                        txt(c, "username"),
                        txt(c, "host")
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            Err(format!(
                "\"{key}\" 匹配到 {} 个连接，请用更长的 IP 片段或名称指定其一：\n{candidates}",
                matches.len()
            ))
        }
    }
}

// ============ 参数读取与格式化 ============

/// 字符串就原样返回，其余类型（如数字）按 JSON 的写法转成文本
fn render(value: Value) -> String {
    match value {
        Value::String(text) => text,
        other => other.to_string(),
    }
}

fn object<const N: usize>(pairs: [(&str, Value); N]) -> Value {
    Value::Object(pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
}

fn conn_path(id: &str, suffix: &str) -> String {
    format!("/api/connections/{id}{suffix}", id = enc(id))
}

fn enc(text: &str) -> String {
    urlencoding::encode(text).into_owned()
}

/// 查询串：没有参数时为空串
fn query_string(pairs: &[(&str, Option<String>)]) -> String {
    let pairs: Vec<String> = pairs
        .iter()
        .filter_map(|(key, value)| value.as_ref().map(|v| format!("{key}={}", enc(v))))
        .collect();
    if pairs.is_empty() {
        String::new()
    } else {
        format!("?{}", pairs.join("&"))
    }
}

fn s<'a>(args: &'a Args, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

/// 给了且不是 null 的参数
fn v<'a>(args: &'a Args, key: &str) -> Option<&'a Value> {
    args.get(key).filter(|v| !v.is_null())
}

/// 可选参数：没给、null 或空串都当作 null（对齐原实现的 `params.x || null`）
fn opt(args: &Args, key: &str) -> Value {
    v(args, key)
        .filter(|v| v.as_str() != Some(""))
        .cloned()
        .unwrap_or(Value::Null)
}

fn flag(args: &Args, key: &str) -> bool {
    args.get(key).and_then(Value::as_bool).unwrap_or(false)
}

/// 数字参数；数字字符串也接受
fn num(args: &Args, key: &str) -> Option<f64> {
    args.get(key).and_then(|v| {
        v.as_f64()
            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
    })
}

/// 对齐原实现的 `Number(x) || fallback`：没给、0 或不是数字都用默认值
fn nonzero(args: &Args, key: &str) -> Option<f64> {
    num(args, key).filter(|n| n.is_finite() && *n != 0.0)
}

fn positive(args: &Args, key: &str) -> Option<f64> {
    nonzero(args, key).filter(|n| *n > 0.0)
}

fn port_of(args: &Args) -> u16 {
    nonzero(args, "port")
        .filter(|p| *p >= 0.0 && *p <= 65535.0)
        .map(|p| p as u16)
        .unwrap_or(22)
}

fn required(args: &Args, key: &str) -> Result<String, String> {
    s(args, key)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| format!("缺少必填参数: {key}"))
}

fn arg(args: &Args, key: &str) -> Option<String> {
    v(args, key).map(|value| render(value.clone()))
}

fn js_value(value: &Value) -> String {
    render(value.clone())
}

fn txt<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn txt_opt<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn is_true(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn as_array(value: &Value) -> Option<&Vec<Value>> {
    value.as_array()
}

fn num_of(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

/// 接口成功且 data 是数组时的列表
fn successful_list(response: &ApiResponse) -> Option<&Vec<Value>> {
    response
        .data
        .as_ref()
        .and_then(as_array)
        .filter(|_| response.success)
}

/// 数值按 JavaScript 的写法输出（整数不带 .0），字段拼进文本行时用
fn js_num(value: &Value) -> String {
    match value {
        Value::Number(n) if n.is_f64() => {
            let f = n.as_f64().unwrap_or(0.0);
            if f.fract() == 0.0 && f.abs() < 1e15 {
                format!("{}", f as i64)
            } else {
                f.to_string()
            }
        }
        other => other.to_string(),
    }
}

/// 字节数人类可读化：1234567 → "1.2M"（比原数字更省 token 且易读）
fn fmt_size(bytes: f64) -> String {
    if bytes < 1024.0 {
        return js_num(&json!(bytes));
    }
    if bytes < 1048576.0 {
        return format!("{}K", (bytes / 1024.0).round() as i64);
    }
    if bytes < 1073741824.0 {
        return format!("{:.1}M", bytes / 1048576.0);
    }
    format!("{:.1}G", bytes / 1073741824.0)
}

/// ISO 时间 → "10-21 08:15"（去年份与秒，列表场景够用）
fn fmt_time(iso: &str) -> String {
    iso.chars()
        .skip(5)
        .take(11)
        .collect::<String>()
        .replace('T', " ")
}

/// Unix 秒 → "10-21 08:15"（本地时间，去年份与秒）
fn fmt_unix(seconds: f64) -> String {
    use chrono::TimeZone;
    chrono::Local
        .timestamp_opt(seconds as i64, 0)
        .single()
        .map(|t| t.format("%m-%d %H:%M").to_string())
        .unwrap_or_default()
}

/// 取文本末尾 n 个字符（按字符而不是字节，不会切坏中文）
fn tail_chars(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut tail: Vec<char> = text.chars().rev().take(limit).collect();
    tail.reverse();
    tail.into_iter().collect()
}

fn is_uuid(key: &str) -> bool {
    let bytes = key.as_bytes();
    bytes.len() == 36
        && [8, 13, 18, 23].iter().all(|i| bytes[*i] == b'-')
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| [8, 13, 18, 23].contains(&i) || b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_tool_definitions_are_valid_and_unique() {
        let tools = tools();
        assert_eq!(tools.len(), 37);
        let mut names: Vec<&str> = tools.iter().map(|t| t.name.as_ref()).collect();
        names.sort_unstable();
        let unique: Vec<&str> = {
            let mut u = names.clone();
            u.dedup();
            u
        };
        assert_eq!(names, unique, "工具名不能重复");
        assert!(names.iter().all(|n| n.starts_with("iter_")));
        // 每个工具的参数 schema 都要能被 MCP 协议原样发出去
        assert!(tools
            .iter()
            .all(|t| serde_json::to_value(&*t.input_schema).is_ok_and(|v| v.is_object())));
    }

    #[test]
    fn every_tool_has_a_dispatch_arm() {
        // 分发表里没有的工具，Agent 调用时只会拿到「未知工具」——定义和实现必须同步。
        // 这里不连真实的 API：没连上时各分支返回的是失败结果，不是「未知工具」
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .enable_io()
            .build()
            .unwrap();
        let client = ApiClient::with_base("http://127.0.0.1:9".into());
        for tool in tools() {
            let result = runtime.block_on(dispatch(&client, tool.name.as_ref(), &Map::new()));
            let unknown = matches!(&result, Err(message) if message.starts_with("未知工具"));
            assert!(!unknown, "{} 没有对应的分发分支", tool.name);
        }
    }

    #[test]
    fn formatting_helpers_match_the_javascript_output() {
        assert_eq!(fmt_size(512.0), "512");
        assert_eq!(fmt_size(1536.0), "2K");
        assert_eq!(fmt_size(1_234_567.0), "1.2M");
        assert_eq!(fmt_size(1_073_741_824.0), "1.0G");
        assert_eq!(fmt_time("2026-11-30T08:15:00Z"), "11-30 08:15");
        assert_eq!(js_num(&json!(1.0)), "1");
        assert_eq!(js_num(&json!(0.125)), "0.125");
        assert_eq!(tail_chars("abcdef", 4), "cdef");
        assert_eq!(tail_chars("中文输出测试", 2), "测试");
        assert!(is_uuid("11111111-1111-4111-8111-111111111111"));
        assert!(!is_uuid("web"));
        assert!(!is_uuid("11111111-1111-4111-8111-11111111111g"));
    }

    #[test]
    fn optional_parameters_follow_the_original_null_rules() {
        let args: Args = serde_json::from_value(json!({
            "keyFile": "", "authMethod": "agent", "password": null, "port": 0, "top": "50"
        }))
        .unwrap();
        assert_eq!(opt(&args, "keyFile"), Value::Null, "空串当作没给");
        assert_eq!(opt(&args, "authMethod"), json!("agent"));
        assert_eq!(opt(&args, "password"), Value::Null);
        assert_eq!(port_of(&args), 22);
        assert_eq!(nonzero(&args, "top"), Some(50.0));
        assert_eq!(
            query_string(&[("dir", None), ("limit", Some("20".into()))]),
            "?limit=20"
        );
        assert_eq!(query_string(&[("dir", None)]), "");
    }

    #[test]
    fn host_key_challenge_is_turned_into_next_step_guidance() {
        let changed = HostKeyChallenge {
            kind: "changed".into(),
            host: "10.0.0.1".into(),
            port: 22,
            presented: Some(HostKeyInfo {
                key_type: "ssh-ed25519".into(),
                fingerprint: "SHA256:new".into(),
            }),
            trusted: Some(HostKeyInfo {
                key_type: "ssh-ed25519".into(),
                fingerprint: "SHA256:old".into(),
            }),
        };
        let round_trip: HostKeyChallenge =
            serde_json::from_str(&serde_json::to_string(&changed).unwrap()).unwrap();
        assert_eq!(round_trip.kind, "changed");
        assert_eq!(round_trip.trusted.unwrap().fingerprint, "SHA256:old");
        // 后端的挑战里还带 key 字段，反序列化时不能因为多出字段而失败
        let with_key: HostKeyChallenge = serde_json::from_value(json!({
            "kind": "unknown", "host": "h", "port": 22,
            "presented": { "key_type": "ssh-ed25519", "key": "AAAA", "fingerprint": "SHA256:abc" }
        }))
        .unwrap();
        assert!(with_key.trusted.is_none());
    }
}
