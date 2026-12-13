//! ZMODEM（rz / sz）终端内收发文件。
//!
//! 触发点就在 SSH shell 的原始字节流上（`ssh.rs` 的 `get_shell`）：
//! - 远端跑 `sz` 会发 `**\x18B00`（ZRQINIT）；跑 `rz` 会发 `**\x18B01`（ZRINIT）。
//! - 检测到其中一种后，shell 循环把这一路字节转交给本模块的会话，不再把协议二进制吐给 xterm。
//! - 前端收到 `zmodem-request` 后弹系统文件/目录选择框，把结果通过 `zmodem_respond` 送回；
//!   取消则向远端发 10×CAN + 10×BS 结束 `rz`/`sz`，终端恢复正常交互。

use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, oneshot, RwLock};
use zmodem2::{Action, Event, FileInfo, Position, Receiver, Sender};

/// ZRQINIT（远端 `sz` 准备向本机发送文件）：`**` + ZDLE(0x18) + `B00`
const ZRQINIT_PREFIX: &[u8] = b"**\x18B00";
/// ZRINIT（远端 `rz` 等待本机发送文件）：`**` + ZDLE(0x18) + `B01`
const ZRINIT_PREFIX: &[u8] = b"**\x18B01";
/// 取消序列：10×CAN + 10×BS（同 lrzsz `canit()`）
pub const ABORT_SEQUENCE: &[u8] = &[
    0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x08, 0x08, 0x08, 0x08, 0x08, 0x08,
    0x08, 0x08, 0x08, 0x08,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ZmodemKind {
    /// 远端执行了 `sz`：本机接收文件（下载）
    Receive,
    /// 远端执行了 `rz`：本机发送文件（上传）
    Send,
}

#[derive(Debug, Clone, Serialize)]
pub struct ZmodemRequestEvent {
    pub shell_id: String,
    pub connection_id: String,
    pub kind: ZmodemKind,
}

#[derive(Debug, Clone, Serialize)]
pub struct ZmodemProgressEvent {
    pub shell_id: String,
    pub kind: ZmodemKind,
    pub file_name: String,
    pub transferred: u64,
    pub total: u64,
    pub file_index: usize,
    pub total_files: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ZmodemDoneEvent {
    pub shell_id: String,
    pub kind: ZmodemKind,
    pub success: bool,
    pub cancelled: bool,
    pub files: Vec<String>,
    pub error: Option<String>,
}

/// 用户的选择结果：传回给正在等决策的 ZMODEM 会话
#[derive(Debug, Clone)]
pub enum ZmodemDecision {
    /// Receive 时是保存目录（单元素）；Send 时是选中的本地文件路径列表
    Paths(Vec<PathBuf>),
    Cancel,
}

/// 挂在 shell 上的正在进行的 ZMODEM 控制句柄
pub struct ActiveZmodem {
    pub decision_tx: Option<oneshot::Sender<ZmodemDecision>>,
    pub cancel_tx: Option<oneshot::Sender<()>>,
}

static ACTIVE_ZMODEM: Lazy<Arc<RwLock<HashMap<String, ActiveZmodem>>>> =
    Lazy::new(|| Arc::new(RwLock::new(HashMap::new())));

/// 跨 chunk 检测 ZMODEM 握手头（6 字节）。
///
/// 平时数据直接透传给终端；只有末尾恰好是 `**\x18B00` / `**\x18B01` 的前缀时才暂存这几个字节，
/// 避免把半截协议头漏到 xterm 里，也不会拖慢普通终端输出。
#[derive(Default)]
pub struct ZmodemDetector {
    pending: Vec<u8>,
}

pub enum DetectOutput {
    /// 普通终端字节（可直接显示）
    Normal(Vec<u8>),
    /// 命中握手：前缀里属于普通输出的部分、命中的方向、以及从握手起点开始的剩余字节（要喂给状态机）
    Triggered {
        leading: Vec<u8>,
        kind: ZmodemKind,
        wire: Vec<u8>,
    },
}

impl ZmodemDetector {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn feed(&mut self, chunk: &[u8]) -> DetectOutput {
        let mut buf = std::mem::take(&mut self.pending);
        buf.extend_from_slice(chunk);

        if let Some((pos, kind)) = find_trigger(&buf) {
            let leading = buf[..pos].to_vec();
            let wire = buf[pos..].to_vec();
            return DetectOutput::Triggered { leading, kind, wire };
        }

        // 保留末尾可能构成触发前缀的最长子串（最多 5 字节），其余立即放行
        let keep = trailing_prefix_len(&buf);
        if keep > 0 {
            let split = buf.len() - keep;
            self.pending = buf.split_off(split);
        }
        DetectOutput::Normal(buf)
    }

    pub fn reset(&mut self) {
        self.pending.clear();
    }
}

fn find_trigger(buf: &[u8]) -> Option<(usize, ZmodemKind)> {
    let mut best: Option<(usize, ZmodemKind)> = None;
    for (needle, kind) in [
        (ZRQINIT_PREFIX, ZmodemKind::Receive),
        (ZRINIT_PREFIX, ZmodemKind::Send),
    ] {
        if let Some(pos) = buf.windows(needle.len()).position(|w| w == needle) {
            if best.map_or(true, |(b, _)| pos < b) {
                best = Some((pos, kind));
            }
        }
    }
    best
}

fn trailing_prefix_len(buf: &[u8]) -> usize {
    let max_len = ZRQINIT_PREFIX.len() - 1;
    let check = buf.len().min(max_len);
    for len in (1..=check).rev() {
        let tail = &buf[buf.len() - len..];
        if ZRQINIT_PREFIX.starts_with(tail) || ZRINIT_PREFIX.starts_with(tail) {
            return len;
        }
    }
    0
}

/// 清理远端发来的文件名：只保留最后一段、去掉路径穿越，防把文件写到目标目录外
fn sanitize_incoming_name(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let base = text
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim_matches(|c: char| c.is_control() || c == '\0')
        .trim();
    if base.is_empty() || base == "." || base == ".." {
        format!("zmodem-{}", chrono::Utc::now().timestamp())
    } else {
        base.to_string()
    }
}

/// 目标目录里已有同名文件时顺延 `name (1).ext`，避免静默覆盖
fn unique_dest_path(dir: &Path, file_name: &str) -> PathBuf {
    let candidate = dir.join(file_name);
    if !candidate.exists() {
        return candidate;
    }
    let path = Path::new(file_name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or(file_name);
    let ext = path.extension().and_then(|s| s.to_str());
    for i in 1..10_000 {
        let next = match ext {
            Some(e) => format!("{stem} ({i}).{e}"),
            None => format!("{stem} ({i})"),
        };
        let p = dir.join(next);
        if !p.exists() {
            return p;
        }
    }
    dir.join(format!("{file_name}.{}", chrono::Utc::now().timestamp()))
}

/// 驱动一次 ZMODEM 会话。
///
/// 由 `ssh.rs` 的 shell 循环在检测到握手后启动：
/// - `wire_rx`：shell 收到远端字节后转发到这里；
/// - `wire_tx`：协议产生的字节发回这里，由 shell 循环写进 SSH channel；
/// - 会话结束（完成、取消、报错）时 `wire_tx` 随任务结束而关闭，shell 循环据此切回普通终端模式。
pub fn spawn_session(
    shell_id: String,
    connection_id: String,
    kind: ZmodemKind,
    initial_wire: Vec<u8>,
    mut wire_rx: mpsc::Receiver<Vec<u8>>,
    wire_tx: mpsc::Sender<Vec<u8>>,
    app: AppHandle,
) {
    tokio::spawn(async move {
        let (decision_tx, mut decision_rx) = oneshot::channel();
        let (cancel_tx, mut cancel_rx) = oneshot::channel();

        ACTIVE_ZMODEM.write().await.insert(
            shell_id.clone(),
            ActiveZmodem {
                decision_tx: Some(decision_tx),
                cancel_tx: Some(cancel_tx),
            },
        );

        let _ = app.emit(
            "zmodem-request",
            ZmodemRequestEvent {
                shell_id: shell_id.clone(),
                connection_id,
                kind,
            },
        );

        // 等待用户在文件/目录对话框里做决定；等待期间把远端重复发来的握手字节丢掉，不积压
        let decision = loop {
            tokio::select! {
                res = &mut decision_rx => break res.unwrap_or(ZmodemDecision::Cancel),
                _ = &mut cancel_rx => break ZmodemDecision::Cancel,
                chunk = wire_rx.recv() => {
                    if chunk.is_none() {
                        break ZmodemDecision::Cancel;
                    }
                }
            }
        };

        let result = match decision {
            ZmodemDecision::Cancel => {
                let _ = wire_tx.send(ABORT_SEQUENCE.to_vec()).await;
                Err(SessionStop::Cancelled)
            }
            ZmodemDecision::Paths(paths) if paths.is_empty() => {
                let _ = wire_tx.send(ABORT_SEQUENCE.to_vec()).await;
                Err(SessionStop::Cancelled)
            }
            ZmodemDecision::Paths(paths) => match kind {
                ZmodemKind::Receive => {
                    run_receive(
                        &shell_id,
                        &paths[0],
                        initial_wire,
                        &mut wire_rx,
                        &wire_tx,
                        &mut cancel_rx,
                        &app,
                    )
                    .await
                }
                ZmodemKind::Send => {
                    run_send(
                        &shell_id,
                        &paths,
                        initial_wire,
                        &mut wire_rx,
                        &wire_tx,
                        &mut cancel_rx,
                        &app,
                    )
                    .await
                }
            },
        };

        ACTIVE_ZMODEM.write().await.remove(&shell_id);

        let done = match result {
            Ok(files) => ZmodemDoneEvent {
                shell_id,
                kind,
                success: true,
                cancelled: false,
                files,
                error: None,
            },
            Err(SessionStop::Cancelled) => ZmodemDoneEvent {
                shell_id,
                kind,
                success: false,
                cancelled: true,
                files: Vec::new(),
                error: None,
            },
            Err(SessionStop::Failed(msg)) => {
                let _ = wire_tx.send(ABORT_SEQUENCE.to_vec()).await;
                ZmodemDoneEvent {
                    shell_id,
                    kind,
                    success: false,
                    cancelled: false,
                    files: Vec::new(),
                    error: Some(msg),
                }
            }
        };
        let _ = app.emit("zmodem-done", done);
    });
}

enum SessionStop {
    Cancelled,
    Failed(String),
}

async fn run_receive(
    shell_id: &str,
    dest_dir: &Path,
    initial_wire: Vec<u8>,
    wire_rx: &mut mpsc::Receiver<Vec<u8>>,
    wire_tx: &mpsc::Sender<Vec<u8>>,
    cancel_rx: &mut oneshot::Receiver<()>,
    app: &AppHandle,
) -> Result<Vec<String>, SessionStop> {
    // SSH 通道本身可靠且带流控：告知远端可以连续流式发送，避免每 1KB 等一次往返
    let mut receiver =
        Receiver::with_flow_control(0, true).map_err(|e| SessionStop::Failed(e.to_string()))?;

    let mut input = initial_wire;
    let mut input_off = 0usize;
    let mut current_file: Option<(std::fs::File, String, u64, u64)> = None;
    let mut saved_files: Vec<String> = Vec::new();
    let mut last_progress = std::time::Instant::now();

    loop {
        match receiver.poll() {
            Action::WriteWire(bytes) => {
                let n = bytes.len();
                let owned = bytes.to_vec();
                receiver.wire_written(n);
                if wire_tx.send(owned).await.is_err() {
                    return Err(SessionStop::Failed("SSH 通道已断开".to_string()));
                }
            }
            Action::WriteFile(bytes) => {
                let n = bytes.len();
                if let Some((file, name, transferred, total)) = current_file.as_mut() {
                    file.write_all(bytes)
                        .map_err(|e| SessionStop::Failed(format!("写入文件失败: {e}")))?;
                    *transferred += n as u64;
                    if last_progress.elapsed().as_millis() >= 150 {
                        let _ = app.emit(
                            "zmodem-progress",
                            ZmodemProgressEvent {
                                shell_id: shell_id.to_string(),
                                kind: ZmodemKind::Receive,
                                file_name: name.clone(),
                                transferred: *transferred,
                                total: *total,
                                file_index: saved_files.len() + 1,
                                total_files: saved_files.len() + 1,
                            },
                        );
                        last_progress = std::time::Instant::now();
                    }
                }
                receiver
                    .file_written(n)
                    .map_err(|e| SessionStop::Failed(e.to_string()))?;
            }
            Action::Event(Event::FileStarted(info)) => {
                let name = sanitize_incoming_name(info.name);
                let total = info.size.map(|p| u64::from(p.get())).unwrap_or(0);
                let path = unique_dest_path(dest_dir, &name);
                let file = std::fs::File::create(&path)
                    .map_err(|e| SessionStop::Failed(format!("创建保存文件失败: {e}")))?;
                let final_name = path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&name)
                    .to_string();
                let _ = app.emit(
                    "zmodem-progress",
                    ZmodemProgressEvent {
                        shell_id: shell_id.to_string(),
                        kind: ZmodemKind::Receive,
                        file_name: final_name.clone(),
                        transferred: 0,
                        total,
                        file_index: saved_files.len() + 1,
                        total_files: saved_files.len() + 1,
                    },
                );
                current_file = Some((file, final_name, 0, total));
            }
            Action::Event(Event::FileCompleted) => {
                if let Some((mut file, name, transferred, total)) = current_file.take() {
                    let _ = file.flush();
                    saved_files.push(name.clone());
                    let _ = app.emit(
                        "zmodem-progress",
                        ZmodemProgressEvent {
                            shell_id: shell_id.to_string(),
                            kind: ZmodemKind::Receive,
                            file_name: name,
                            transferred,
                            total: total.max(transferred),
                            file_index: saved_files.len(),
                            total_files: saved_files.len(),
                        },
                    );
                }
            }
            Action::Event(Event::SessionCompleted) => return Ok(saved_files),
            Action::Event(Event::Aborted) => return Err(SessionStop::Cancelled),
            Action::Event(_) => {}
            Action::Idle => {
                if input_off < input.len() {
                    let consumed = receiver
                        .submit_wire(&input[input_off..])
                        .map_err(|e| SessionStop::Failed(format!("协议错误: {e}")))?;
                    input_off += consumed;
                    if input_off >= input.len() {
                        input.clear();
                        input_off = 0;
                    }
                    if consumed > 0 {
                        continue;
                    }
                }
                tokio::select! {
                    _ = &mut *cancel_rx => {
                        let _ = receiver.abort();
                        while let Action::WriteWire(bytes) = receiver.poll() {
                            let owned = bytes.to_vec();
                            receiver.wire_written(owned.len());
                            let _ = wire_tx.send(owned).await;
                        }
                        return Err(SessionStop::Cancelled);
                    }
                    chunk = wire_rx.recv() => match chunk {
                        Some(bytes) => {
                            input.extend_from_slice(&bytes);
                        }
                        None => return Err(SessionStop::Failed("SSH 连接已关闭".to_string())),
                    },
                    _ = tokio::time::sleep(std::time::Duration::from_secs(10)) => {
                        let _ = receiver.timeout();
                    }
                }
            }
            _ => {}
        }
    }
}

async fn run_send(
    shell_id: &str,
    paths: &[PathBuf],
    initial_wire: Vec<u8>,
    wire_rx: &mut mpsc::Receiver<Vec<u8>>,
    wire_tx: &mpsc::Sender<Vec<u8>>,
    cancel_rx: &mut oneshot::Receiver<()>,
    app: &AppHandle,
) -> Result<Vec<String>, SessionStop> {
    let mut sender = Sender::new().map_err(|e| SessionStop::Failed(e.to_string()))?;
    // SSH 通道可靠，放开流式窗口，避免每 10 个子包等一次往返
    sender.set_streaming_window(usize::MAX);

    let total_files = paths.len();
    let mut file_index = 0usize;
    let mut current: Option<(std::fs::File, String, u64)> = None;
    let mut sent_files: Vec<String> = Vec::new();
    let mut finished_requested = false;

    let open_next = |idx: usize,
                     sender: &mut Sender,
                     app: &AppHandle|
     -> Result<Option<(std::fs::File, String, u64)>, SessionStop> {
        let Some(path) = paths.get(idx) else {
            return Ok(None);
        };
        let meta = std::fs::metadata(path)
            .map_err(|e| SessionStop::Failed(format!("读取文件信息失败: {e}")))?;
        let size_u64 = meta.len();
        let size = u32::try_from(size_u64)
            .map_err(|_| SessionStop::Failed("ZMODEM 协议单文件上限为 4GB".to_string()))?;
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| SessionStop::Failed("无效的本地文件名".to_string()))?
            .to_string();
        let file = std::fs::File::open(path)
            .map_err(|e| SessionStop::Failed(format!("打开本地文件失败: {e}")))?;
        let mut info = FileInfo::new(name.as_bytes(), Some(Position::new(size)));
        if let Ok(modified) = meta.modified() {
            if let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH) {
                if let Ok(secs) = u32::try_from(dur.as_secs()) {
                    info = info.with_modified(secs);
                }
            }
        }
        sender
            .start_file(info)
            .map_err(|e| SessionStop::Failed(e.to_string()))?;
        let _ = app.emit(
            "zmodem-progress",
            ZmodemProgressEvent {
                shell_id: shell_id.to_string(),
                kind: ZmodemKind::Send,
                file_name: name.clone(),
                transferred: 0,
                total: size_u64,
                file_index: idx + 1,
                total_files,
            },
        );
        Ok(Some((file, name, size_u64)))
    };

    current = open_next(file_index, &mut sender, app)?;

    let mut input = initial_wire;
    let mut input_off = 0usize;
    let mut read_buf = vec![0u8; 4096];
    let mut last_progress = std::time::Instant::now();

    loop {
        match sender.poll() {
            Action::WriteWire(bytes) => {
                let n = bytes.len();
                let owned = bytes.to_vec();
                sender.wire_written(n);
                if wire_tx.send(owned).await.is_err() {
                    return Err(SessionStop::Failed("SSH 通道已断开".to_string()));
                }
            }
            Action::ReadFile { offset, max_len } => {
                let (file, name, total) = current
                    .as_mut()
                    .ok_or_else(|| SessionStop::Failed("内部状态异常：缺少当前文件".to_string()))?;
                let pos = u64::from(offset.get());
                file.seek(SeekFrom::Start(pos))
                    .map_err(|e| SessionStop::Failed(format!("读取本地文件失败: {e}")))?;
                let want = max_len.min(read_buf.len());
                let n = file
                    .read(&mut read_buf[..want])
                    .map_err(|e| SessionStop::Failed(format!("读取本地文件失败: {e}")))?;
                sender
                    .submit_file(&read_buf[..n])
                    .map_err(|e| SessionStop::Failed(e.to_string()))?;
                let sent = pos + n as u64;
                if last_progress.elapsed().as_millis() >= 150 {
                    let _ = app.emit(
                        "zmodem-progress",
                        ZmodemProgressEvent {
                            shell_id: shell_id.to_string(),
                            kind: ZmodemKind::Send,
                            file_name: name.clone(),
                            transferred: sent,
                            total: *total,
                            file_index: file_index + 1,
                            total_files,
                        },
                    );
                    last_progress = std::time::Instant::now();
                }
            }
            Action::Event(Event::FileCompleted) => {
                if let Some((_, name, total)) = current.take() {
                    sent_files.push(name.clone());
                    let _ = app.emit(
                        "zmodem-progress",
                        ZmodemProgressEvent {
                            shell_id: shell_id.to_string(),
                            kind: ZmodemKind::Send,
                            file_name: name,
                            transferred: total,
                            total,
                            file_index: file_index + 1,
                            total_files,
                        },
                    );
                }
                file_index += 1;
                if file_index < total_files {
                    current = open_next(file_index, &mut sender, app)?;
                } else if !finished_requested {
                    finished_requested = true;
                    sender
                        .finish()
                        .map_err(|e| SessionStop::Failed(e.to_string()))?;
                }
            }
            Action::Event(Event::SessionCompleted) => return Ok(sent_files),
            Action::Event(Event::Aborted) => return Err(SessionStop::Cancelled),
            Action::Event(_) => {}
            Action::Idle => {
                if input_off < input.len() {
                    let consumed = sender
                        .submit_wire(&input[input_off..])
                        .map_err(|e| SessionStop::Failed(format!("协议错误: {e}")))?;
                    input_off += consumed;
                    if input_off >= input.len() {
                        input.clear();
                        input_off = 0;
                    }
                    if consumed > 0 {
                        continue;
                    }
                }
                tokio::select! {
                    _ = &mut *cancel_rx => {
                        sender.abort();
                        while let Action::WriteWire(bytes) = sender.poll() {
                            let owned = bytes.to_vec();
                            sender.wire_written(owned.len());
                            let _ = wire_tx.send(owned).await;
                        }
                        return Err(SessionStop::Cancelled);
                    }
                    chunk = wire_rx.recv() => match chunk {
                        Some(bytes) => {
                            input.extend_from_slice(&bytes);
                        }
                        None => return Err(SessionStop::Failed("SSH 连接已关闭".to_string())),
                    },
                    _ = tokio::time::sleep(std::time::Duration::from_secs(10)) => {
                        let _ = sender.timeout();
                    }
                }
            }
            _ => {}
        }
    }
}

/// 前端响应 `zmodem-request`：传回用户选好的文件/目录，或传 `None` 表示取消
#[tauri::command]
pub async fn zmodem_respond(shell_id: String, paths: Option<Vec<String>>) -> Result<(), String> {
    let decision = match paths {
        Some(list) if !list.is_empty() => {
            ZmodemDecision::Paths(list.into_iter().map(PathBuf::from).collect())
        }
        _ => ZmodemDecision::Cancel,
    };
    let mut guard = ACTIVE_ZMODEM.write().await;
    if let Some(active) = guard.get_mut(&shell_id) {
        if let Some(tx) = active.decision_tx.take() {
            let _ = tx.send(decision);
        }
    }
    Ok(())
}

/// 取消正在进行的 ZMODEM 传输
#[tauri::command]
pub async fn zmodem_cancel(shell_id: String) -> Result<(), String> {
    let mut guard = ACTIVE_ZMODEM.write().await;
    if let Some(active) = guard.get_mut(&shell_id) {
        if let Some(tx) = active.decision_tx.take() {
            let _ = tx.send(ZmodemDecision::Cancel);
        }
        if let Some(tx) = active.cancel_tx.take() {
            let _ = tx.send(());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detector_triggers_across_split_chunks() {
        let mut d = ZmodemDetector::new();
        // 普通输出直接放行，但末尾的 "**" 会暂存等待下一块
        match d.feed(b"rz\r\n**") {
            DetectOutput::Normal(out) => assert_eq!(out, b"rz\r\n"),
            _ => panic!("expected normal with buffered prefix"),
        }
        match d.feed(b"\x18B00000000000000\r\n") {
            DetectOutput::Triggered { leading, kind, wire } => {
                assert!(leading.is_empty());
                assert_eq!(kind, ZmodemKind::Receive);
                assert!(wire.starts_with(ZRQINIT_PREFIX));
            }
            _ => panic!("expected receive trigger"),
        }
    }

    #[test]
    fn detector_distinguishes_send_and_normal_asterisks() {
        let mut d = ZmodemDetector::new();
        match d.feed(b"**hello**") {
            DetectOutput::Normal(out) => assert_eq!(out, b"**hello"),
            _ => panic!("plain asterisks should not trigger"),
        }
        match d.feed(b"\x18B0100000023be50\r\n") {
            DetectOutput::Triggered { kind, .. } => assert_eq!(kind, ZmodemKind::Send),
            _ => panic!("expected send trigger"),
        }
    }

    #[test]
    fn sanitize_incoming_name_strips_path_traversal() {
        assert_eq!(sanitize_incoming_name(b"../../etc/passwd"), "passwd");
        assert_eq!(sanitize_incoming_name(b"C:\\temp\\report.log"), "report.log");
        assert!(sanitize_incoming_name(b"..").starts_with("zmodem-"));
    }
}
