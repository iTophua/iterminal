//! HTTP+SSE 传输（旧版 MCP 的 SSE 协议，默认端口 3107）：
//!   GET  /sse                       建立 SSE 连接，先下发 endpoint 事件（/messages?sessionId=...）
//!   POST /messages?sessionId=...    客户端发来的 JSON-RPC 消息，响应经 SSE 的 message 事件回传
//! 每条 SSE 连接是一个独立会话，和 stdio 共用同一个 McpServer。只监听 127.0.0.1。

use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, Mutex},
};

use axum::{
    body::Bytes,
    extract::{Query, State},
    http::StatusCode,
    response::sse::{Event, KeepAlive, Sse},
    routing::{get, post},
    Router,
};
use futures::{channel::mpsc, StreamExt};
use tokio::net::TcpListener;

use super::{
    server::McpServer,
    transport::{self, Inbound},
};

type SseFrame = Result<Event, Infallible>;

struct SseState {
    server: Arc<McpServer>,
    sessions: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Inbound>>>>,
}

/// SSE 连接断开（响应流被丢弃）时清掉会话：之后的 POST 返回 404，
/// 入站通道随之关闭，MCP 会话和转发任务都会结束
struct SessionGuard {
    sessions: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Inbound>>>>,
    id: String,
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.id);
    }
}

pub async fn serve(server: Arc<McpServer>, port: u16) -> Result<(), String> {
    let state = Arc::new(SseState {
        server,
        sessions: Arc::default(),
    });
    let router = Router::new()
        .route("/sse", get(open_stream))
        .route("/messages", post(post_message).delete(close_stream))
        .with_state(state);
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("SSE 端口 {port} 监听失败（可能已被占用）: {e}"))?;
    eprintln!("iTerminal MCP Server (SSE) running on http://127.0.0.1:{port}/sse");
    axum::serve(listener, router)
        .await
        .map_err(|e| e.to_string())
}

async fn open_stream(
    State(state): State<Arc<SseState>>,
) -> Sse<impl futures::Stream<Item = SseFrame>> {
    let id = format!("{:032x}", rand::random::<u128>());
    let (frames_tx, frames_rx) = mpsc::unbounded::<SseFrame>();
    let (inbound_tx, inbound_rx) = mpsc::unbounded::<Inbound>();
    state
        .sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.clone(), inbound_tx);

    // 客户端先拿到 endpoint，之后的消息都 POST 到这里
    let _ = frames_tx.unbounded_send(Ok(Event::default()
        .event("endpoint")
        .data(format!("/messages?sessionId={id}"))));

    // 出站：MCP 会话写出的 JSON-RPC → SSE 的 message 事件
    let server = state.server.as_ref().clone();
    tokio::spawn(async move {
        let (mut outbound_rx, session) = transport::spawn_session(server, inbound_rx);
        while let Some(json) = outbound_rx.next().await {
            if frames_tx
                .unbounded_send(Ok(Event::default().event("message").data(json)))
                .is_err()
            {
                break;
            }
        }
        let _ = session.await;
    });

    // guard 放进流的状态里：客户端断开时 hyper 丢弃响应流，guard 随之析构、会话清理
    let guard = SessionGuard {
        sessions: Arc::clone(&state.sessions),
        id,
    };
    let stream = futures::stream::unfold((frames_rx, guard), |(mut rx, guard)| async move {
        rx.next().await.map(|frame| (frame, (rx, guard)))
    });
    Sse::new(stream).keep_alive(KeepAlive::default())
}

async fn post_message(
    State(state): State<Arc<SseState>>,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> StatusCode {
    let Some(session_id) = query.get("sessionId") else {
        return StatusCode::BAD_REQUEST;
    };
    let Ok(text) = std::str::from_utf8(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    let Ok(messages) = transport::parse_incoming(text) else {
        return StatusCode::BAD_REQUEST;
    };
    let sender = state
        .sessions
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(session_id)
        .cloned();
    match sender {
        Some(sender)
            if messages
                .into_iter()
                .all(|message| sender.unbounded_send(message).is_ok()) =>
        {
            StatusCode::ACCEPTED
        }
        _ => StatusCode::NOT_FOUND,
    }
}

/// 客户端关闭 SSE 时会 DELETE endpoint；会话随 SSE 断开自行清理，这里只需应答
async fn close_stream() -> StatusCode {
    StatusCode::OK
}
