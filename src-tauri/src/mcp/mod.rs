//! 原生 MCP server：`iterminal --mcp`（stdio）或 `iterminal --mcp-sse`（HTTP+SSE）。
//!
//! 不启动 GUI。SSH 会话保存在应用进程里，所以这里通过本机 HTTP API（commands::api）
//! 操作正在运行的 iTerminal——MCP 的操作因此会显示在应用的终端里。
//! 应用没开时，工具调用会在后台把它拉起来并等服务就绪（autostart）。
//! 工具定义在 tools.json、提示词定义在 prompts.json，编译期嵌入二进制；
//! 应用不再随包分发 Node 运行时和 mcp-bundle。

mod autostart;
mod client;
mod server;
mod sse;
mod transport;

use std::ffi::OsString;
use std::sync::Arc;

pub use server::McpServer;

/// `--mcp` 走 stdio；`--mcp-sse`（或 `--mcp` 配合 ITERMINAL_MCP_TRANSPORT=sse）走 HTTP+SSE。
/// SSE 端口取 `--port N`，否则 ITERMINAL_MCP_PORT，默认 3107。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Stdio,
    Sse { port: u16 },
}

impl Mode {
    pub fn from_args(args: &[OsString]) -> Option<Self> {
        let has = |flag: &str| args.iter().any(|a| a == flag);
        if !(has("--mcp") || has("--mcp-sse")) {
            return None;
        }
        let sse = has("--mcp-sse")
            || (has("--mcp") && std::env::var("ITERMINAL_MCP_TRANSPORT").as_deref() == Ok("sse"));
        if !sse {
            return Some(Mode::Stdio);
        }

        let mut port = None;
        let mut iter = args.iter();
        while let Some(arg) = iter.next() {
            let value = if arg == "--port" {
                iter.next().and_then(|v| v.to_str())
            } else {
                arg.to_str().and_then(|v| v.strip_prefix("--port="))
            };
            if let Some(value) = value {
                port = value.parse().ok();
            }
        }
        Some(Mode::Sse {
            port: port
                .or_else(|| {
                    std::env::var("ITERMINAL_MCP_PORT")
                        .ok()
                        .and_then(|v| v.parse().ok())
                })
                .unwrap_or(3107),
        })
    }
}

pub async fn run(mode: Mode) -> Result<(), String> {
    let server = Arc::new(McpServer::new());
    match mode {
        // stdout 专用于 JSON-RPC，诊断信息只能进 stderr
        Mode::Stdio => transport::run_stdio(server.as_ref().clone()).await,
        Mode::Sse { port } => sse::serve(server, port).await,
    }
}
