//! stdio 与 SSE 共用的会话接线：一对通道 ↔ rmcp 的 Sink/Stream 传输。
//!
//! 入站是客户端发来的 JSON-RPC 消息，出站是发给客户端的 JSON-RPC 文本。
//! 两种传输只差「文本从哪来、到哪去」，会话本身完全一样。

use futures::{channel::mpsc, StreamExt};
use rmcp::{
    service::{RoleServer, RxJsonRpcMessage, TxJsonRpcMessage},
    transport::sink_stream::SinkStreamTransport,
    ServiceExt,
};
use serde_json::Value;
use tokio::task::JoinHandle;

use super::server::McpServer;

pub type Inbound = RxJsonRpcMessage<RoleServer>;
type Outbound = TxJsonRpcMessage<RoleServer>;

/// 协议要求客户端在 initialize 之后发一条 notifications/initialized；协议库收不到时会把下一条
/// 请求当成初始化失败并结束会话。原来的实现不强制这一步，有些精简客户端也会省略它——
/// 所以服务端收到 initialize 后自己补一条，客户端再发只是重复通知，没有副作用。
const INITIALIZED_NOTIFICATION: &str = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
const PARSE_ERROR_REPLY: &str =
    r#"{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}"#;

/// 一行客户端消息 → 入站消息（initialize 请求后面跟着补发的 initialized 通知）
pub fn parse_incoming(text: &str) -> Result<Vec<Inbound>, ()> {
    let message = serde_json::from_str::<Inbound>(text).map_err(|_| ())?;
    let mut messages = vec![message];
    let is_initialize_request = serde_json::from_str::<Value>(text)
        .ok()
        .is_some_and(|value| {
            value.get("method").and_then(Value::as_str) == Some("initialize")
                && value.get("id").is_some()
        });
    if is_initialize_request {
        if let Ok(notification) = serde_json::from_str::<Inbound>(INITIALIZED_NOTIFICATION) {
            messages.push(notification);
        }
    }
    Ok(messages)
}

/// 起一个 MCP 会话：`inbound` 收客户端消息，返回的通道给出要发给客户端的 JSON-RPC 文本。
/// 入站通道关闭（所有发送端释放）时会话结束，出站通道随后关闭。
pub(super) fn spawn_session(
    server: McpServer,
    inbound: mpsc::UnboundedReceiver<Inbound>,
) -> (mpsc::UnboundedReceiver<String>, JoinHandle<()>) {
    let (outbound_tx, outbound_rx) = mpsc::unbounded::<String>();
    let (sink, mut sink_rx) = mpsc::unbounded::<Outbound>();
    let handle = tokio::spawn(async move {
        let forward = tokio::spawn(async move {
            while let Some(message) = sink_rx.next().await {
                let Ok(json) = serde_json::to_string(&message) else {
                    continue;
                };
                if outbound_tx.unbounded_send(json).is_err() {
                    break;
                }
            }
        });
        match server.serve(SinkStreamTransport::new(sink, inbound)).await {
            Ok(running) => {
                let _ = running.waiting().await;
            }
            Err(e) => eprintln!("[iterminal-mcp] MCP 会话初始化失败: {e:?}"),
        }
        // sink 已随会话释放；等转发任务把最后几条消息写完再关出站通道
        let _ = forward.await;
    });
    (outbound_rx, handle)
}

/// stdio 传输：stdin 逐行读 JSON-RPC，响应写到 stdout。诊断信息只进 stderr。
pub async fn run_stdio(server: McpServer) -> Result<(), String> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let (inbound_tx, inbound_rx) = mpsc::unbounded::<Inbound>();
    let (parse_error_tx, parse_error_rx) = mpsc::unbounded::<String>();
    let (outbound_rx, session) = spawn_session(server, inbound_rx);

    // 只有一个写 stdout 的任务：会话响应和解析错误应答汇到一起，按到达顺序逐行写出
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        let mut outgoing = futures::stream::select(outbound_rx, parse_error_rx);
        while let Some(line) = outgoing.next().await {
            let frame = format!("{line}\n");
            if stdout.write_all(frame.as_bytes()).await.is_err() || stdout.flush().await.is_err() {
                break;
            }
        }
    });

    eprintln!("iTerminal MCP Server running on stdio");
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    loop {
        let line = match lines.next_line().await {
            Ok(Some(line)) => line,
            Ok(None) => break,
            Err(e) => {
                eprintln!("[iterminal-mcp] 读取 stdin 失败: {e}");
                break;
            }
        };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        match parse_incoming(line) {
            Ok(messages) => {
                // 发不出去说明会话已经结束
                if messages
                    .into_iter()
                    .any(|message| inbound_tx.unbounded_send(message).is_err())
                {
                    break;
                }
            }
            // 坏行只应答这一条（-32700），连接不断
            Err(()) => {
                let _ = parse_error_tx.unbounded_send(PARSE_ERROR_REPLY.to_string());
            }
        }
    }

    drop(inbound_tx);
    drop(parse_error_tx);
    // 会话把剩下的响应写完，writer 在出站通道关闭后自行结束
    let _ = session.await;
    let _ = writer.await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initialize_request_gets_a_follow_up_initialized_notification() {
        let messages = parse_incoming(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}"#,
        )
        .unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(
            serde_json::to_value(&messages[1]).unwrap()["method"],
            "notifications/initialized"
        );
    }

    #[test]
    fn other_messages_pass_through_unchanged_and_bad_lines_are_rejected() {
        for text in [
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"iter_status","arguments":{}}}"#,
            // 不认识的通知方法也是合法消息（协议库按自定义通知处理，服务端忽略）
            r#"{"jsonrpc":"2.0","method":"no/such/notification"}"#,
        ] {
            assert_eq!(parse_incoming(text).unwrap().len(), 1, "{text}");
        }
        for text in ["not json", "{}", r#"{"jsonrpc":"1.0","method":"ping"}"#] {
            assert!(parse_incoming(text).is_err(), "{text} 不该被当成合法消息");
        }
    }
}
