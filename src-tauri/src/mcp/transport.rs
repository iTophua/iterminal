//! stdio 与 SSE 共用的会话接线：一对通道 ↔ rmcp 的 Sink/Stream 传输。
//!
//! 入站是客户端发来的 JSON-RPC 消息，出站是发给客户端的 JSON-RPC 文本。
//! 两种传输只差「文本从哪来、到哪去」，会话本身完全一样。

use futures::{channel::mpsc, StreamExt};
use rmcp::{
    model::{ClientRequest, EmptyResult, ErrorCode, ErrorData, JsonRpcMessage, ServerResult},
    service::{RoleServer, RxJsonRpcMessage, TxJsonRpcMessage},
    transport::sink_stream::SinkStreamTransport,
    ServiceExt,
};
use serde_json::Value;
use tokio::task::JoinHandle;

use super::server::McpServer;

pub type Inbound = RxJsonRpcMessage<RoleServer>;
type Outbound = TxJsonRpcMessage<RoleServer>;

/// 新版协议（2026-07-28 起）的客户端首次连接会先发 `server/discover` 探测，收到与 id
/// 对应的 JSON-RPC 错误才回退到旧版 `initialize` 握手；若不回包，客户端要等满默认请求超时。
const DISCOVER_METHOD: &str = "server/discover";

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

/// 收到 initialize 请求之前的入站消息怎么处理。
enum BeforeInitialize {
    /// 交给 rmcp 开始握手
    Forward,
    /// 丢弃：通知不需要应答，响应也没有对应请求
    Drop,
    /// 立刻回一条 JSON-RPC 应答。不能交给 rmcp——它会直接把这种会话当初始化失败结束掉，
    /// 客户端既等不到回包，后续的同连接 initialize 也没人接了
    Reply(Outbound),
}

fn classify_before_initialize(message: &Inbound) -> BeforeInitialize {
    let JsonRpcMessage::Request(request) = message else {
        return BeforeInitialize::Drop;
    };
    match &request.request {
        ClientRequest::InitializeRequest(_) => return BeforeInitialize::Forward,
        // 协议允许初始化前 ping（新版客户端探测期间也会发）
        ClientRequest::PingRequest(_) => {
            return BeforeInitialize::Reply(JsonRpcMessage::response(
                ServerResult::EmptyResult(EmptyResult {}),
                request.id.clone(),
            ));
        }
        _ => {}
    }
    let error = if request.request.method() == DISCOVER_METHOD {
        // 新版客户端据此识别出旧版服务端，立刻回退到 initialize，不用等请求超时
        ErrorData::new(
            ErrorCode::METHOD_NOT_FOUND,
            "Method not found: server/discover (use initialize)",
            None,
        )
    } else {
        ErrorData::new(ErrorCode(-32002), "Server not initialized", None)
    };
    BeforeInitialize::Reply(JsonRpcMessage::error(error, request.id.clone()))
}

/// 起一个 MCP 会话：`inbound` 收客户端消息，返回的通道给出要发给客户端的 JSON-RPC 文本。
/// 入站通道关闭（所有发送端释放）时会话结束，出站通道随后关闭。
pub(super) fn spawn_session(
    server: McpServer,
    mut inbound: mpsc::UnboundedReceiver<Inbound>,
) -> (mpsc::UnboundedReceiver<String>, JoinHandle<()>) {
    let (outbound_tx, outbound_rx) = mpsc::unbounded::<String>();
    let (sink, mut sink_rx) = mpsc::unbounded::<Outbound>();
    let handle = tokio::spawn(async move {
        let (session_tx, session_rx) = mpsc::unbounded::<Inbound>();
        let reply_tx = outbound_tx.clone();
        let gate = tokio::spawn(async move {
            let mut initialized = false;
            while let Some(message) = inbound.next().await {
                if !initialized {
                    match classify_before_initialize(&message) {
                        BeforeInitialize::Forward => initialized = true,
                        BeforeInitialize::Drop => continue,
                        BeforeInitialize::Reply(reply) => {
                            if let Ok(json) = serde_json::to_string(&reply) {
                                if reply_tx.unbounded_send(json).is_err() {
                                    break;
                                }
                            }
                            continue;
                        }
                    }
                }
                if session_tx.unbounded_send(message).is_err() {
                    break;
                }
            }
        });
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
        match server
            .serve(SinkStreamTransport::new(sink, session_rx))
            .await
        {
            Ok(running) => {
                let _ = running.waiting().await;
            }
            Err(e) => eprintln!("[iterminal-mcp] MCP 会话初始化失败: {e:?}"),
        }
        gate.abort();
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

    #[test]
    fn pre_initialize_requests_get_direct_replies() {
        let first = |text: &str| parse_incoming(text).unwrap().into_iter().next().unwrap();
        let reply = |text: &str| match classify_before_initialize(&first(text)) {
            BeforeInitialize::Reply(reply) => serde_json::to_value(&reply).unwrap(),
            _ => panic!("{text} 应该被直接应答"),
        };

        // 新版协议的探测：旧版服务端回 method not found，客户端据此立刻回退 initialize
        let discover = reply(r#"{"jsonrpc":"2.0","id":7,"method":"server/discover","params":{}}"#);
        assert_eq!(discover["id"], 7);
        assert_eq!(discover["error"]["code"], -32601);

        let ping = reply(r#"{"jsonrpc":"2.0","id":8,"method":"ping"}"#);
        assert_eq!(ping["id"], 8);
        assert_eq!(ping["result"], serde_json::json!({}));

        let other = reply(r#"{"jsonrpc":"2.0","id":9,"method":"tools/list"}"#);
        assert_eq!(other["id"], 9);
        assert_eq!(other["error"]["code"], -32002);

        let initialize = first(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}"#,
        );
        assert!(matches!(
            classify_before_initialize(&initialize),
            BeforeInitialize::Forward
        ));

        let notification = first(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#);
        assert!(matches!(
            classify_before_initialize(&notification),
            BeforeInitialize::Drop
        ));
    }

    #[tokio::test]
    async fn discover_probe_gets_error_then_legacy_initialize_works_in_same_session() {
        use serde_json::json;
        use tokio::time::{timeout, Duration};

        async fn next_json(rx: &mut mpsc::UnboundedReceiver<String>) -> Value {
            let line = timeout(Duration::from_secs(2), rx.next())
                .await
                .expect("等待服务端输出超时")
                .expect("服务端提前关闭了出站通道");
            serde_json::from_str(&line).unwrap()
        }

        let (inbound_tx, inbound_rx) = mpsc::unbounded::<Inbound>();
        let (mut outbound_rx, session) = spawn_session(McpServer::new(), inbound_rx);
        let send = |line: &str| {
            for message in parse_incoming(line).unwrap() {
                inbound_tx.unbounded_send(message).unwrap();
            }
        };

        // 先来新版探测：立刻回与 id 对应的错误，会话不能死
        send(r#"{"jsonrpc":"2.0","id":0,"method":"server/discover","params":{}}"#);
        let discover = next_json(&mut outbound_rx).await;
        assert_eq!(discover["id"], 0);
        assert_eq!(discover["error"]["code"], -32601);

        // 同一个会话里接着走旧版 initialize 握手
        send(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}"#,
        );
        let initialize = next_json(&mut outbound_rx).await;
        assert_eq!(initialize["id"], 1);
        assert_eq!(initialize["result"]["serverInfo"]["name"], "iterminal-mcp");

        // 初始化后的请求照常处理
        send(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#);
        let tools = next_json(&mut outbound_rx).await;
        assert_eq!(tools["id"], 2);
        assert!(!tools["result"]["tools"].as_array().unwrap().is_empty());
        assert!(tools["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tool| tool["name"] == json!("iter_list_dir")));

        drop(inbound_tx);
        timeout(Duration::from_secs(2), session)
            .await
            .expect("会话没有随入站通道关闭而结束")
            .unwrap();
    }
}
