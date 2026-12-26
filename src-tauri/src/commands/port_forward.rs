//! SSH 端口转发：本地 `-L`、远程 `-R`、动态 SOCKS5 `-D`
//!
//! - 本地转发（`local` / `-L`）：本机 `127.0.0.1:local_port` → 经 SSH 连接访问 `remote_host:remote_port`
//! - 远程转发（`remote` / `-R`）：远端服务器 `listen_host:listen_port` → 经 SSH 连接回本机 `target_host:target_port`
//! - 动态转发（`dynamic` / `-D`）：本机 `127.0.0.1:local_port` 提供 SOCKS5 代理（无认证，仅 CONNECT）
//!
//! 远程转发的入站连接由服务器通过 `Handler::server_channel_open_forwarded_tcpip`
//! 回调交给 [`handle_forwarded_tcpip`]：按 `(connection_id, 实际监听端口)` 在
//! `REMOTE_TARGETS` 中查找本机目标，随后立即返回，由独立任务完成桥接。
//! 记录 `connection_id` 的 `SshClientHandler` 只属于主连接（跳板机链上的 Handler
//! 不参与远程转发的匹配）。
//!
//! # 关于 `Handle` 的互斥锁与并发代价
//! 远程转发要调 russh 的 `tcpip_forward(&mut self)`，而 `Handle` 不可 `Clone`，
//! 所以 `SshSession.handle` 是 `Arc<tokio::sync::Mutex<Handle>>`。代价是同一连接上的
//! channel 打开会排队：russh 的 `channel_open_*` 要等服务器回确认，这期间锁一直被持有
//! （每次约一个 RTT）。`-D` 代理下浏览器并发几十条连接时，新开终端 / 监控轮询会排在后面。
//! 所有打开都经 `ssh::open_channel_session` / `open_channel_direct_tcpip` 限时，
//! 网络分区时一条卡住的打开不会拖死其它操作（含断开）。
//! 后续 russh 若把 `tcpip_forward` 改成 `&self`，应去掉这把锁恢复并发打开。

use once_cell::sync::Lazy;
use russh::client::Msg;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::RwLock;
use tokio::task::JoinHandle;

use super::ssh::{SharedSshHandle, SESSIONS};

static FORWARD_ID_COUNTER: AtomicU64 = AtomicU64::new(1);

/// 远程转发取消（cancel-tcpip-forward）的等待上限，避免连接无响应时卡住停止/清理流程
const REMOTE_CANCEL_TIMEOUT: Duration = Duration::from_secs(3);
/// 向服务器请求建立远程转发（tcpip-forward）的等待上限
const REMOTE_FORWARD_TIMEOUT: Duration = Duration::from_secs(15);
/// SOCKS5 握手（问候 + 请求）总超时
const SOCKS5_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

fn next_forward_id() -> String {
    format!("pf-{}", FORWARD_ID_COUNTER.fetch_add(1, Ordering::SeqCst))
}

fn default_kind() -> String {
    "local".to_string()
}

/// 启动端口转发的请求（字段与前端 `invoke('start_port_forward', { request })` 一一对应）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartPortForwardRequest {
    pub connection_id: String,
    /// "local"(默认) | "remote" | "dynamic"
    #[serde(default = "default_kind")]
    pub kind: String,
    /// -L / -D: 本地监听端口（0 = 自动分配；-L 兼容旧调用）
    #[serde(default)]
    pub local_port: Option<u16>,
    /// -L: 远端目标主机/端口（-L 时必填）
    #[serde(default)]
    pub remote_host: Option<String>,
    #[serde(default)]
    pub remote_port: Option<u16>,
    /// -R: 远端服务器上的监听地址（默认 "127.0.0.1"）与端口（0 = 让服务器分配实际端口）
    #[serde(default)]
    pub listen_host: Option<String>,
    #[serde(default)]
    pub listen_port: Option<u16>,
    /// -R: 转发回本机的目标地址（默认 "127.0.0.1"）/端口（必填）
    #[serde(default)]
    pub target_host: Option<String>,
    #[serde(default)]
    pub target_port: Option<u16>,
}

/// 一个活跃转发的公开信息（序列化为 snake_case，前端直接使用）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortForwardInfo {
    pub id: String,
    pub connection_id: String,
    /// "local" | "remote" | "dynamic"
    pub kind: String,
    /// -L/-D: "127.0.0.1"；-R: 远端绑定地址
    pub listen_host: String,
    /// 实际监听端口（-R 可能由服务器分配）
    pub listen_port: u16,
    /// -L: 远端目标；-R: 本机目标；-D: ""
    pub target_host: String,
    /// -L/-R 目标端口；-D: 0
    pub target_port: u16,
}

/// 校验并补齐默认值后的转发请求
#[derive(Debug, Clone, PartialEq, Eq)]
enum ValidatedForward {
    Local {
        local_port: u16,
        remote_host: String,
        remote_port: u16,
    },
    Remote {
        listen_host: String,
        listen_port: u16,
        target_host: String,
        target_port: u16,
    },
    Dynamic {
        local_port: u16,
    },
}

/// 校验主机字段：trim 后为空时回退默认值（有默认值时），不接受空白字符。
fn normalize_host(
    value: Option<&str>,
    default: Option<&str>,
    label: &str,
) -> Result<String, String> {
    let trimmed = value.map(str::trim).filter(|v| !v.is_empty());
    let host = match trimmed {
        Some(host) => host,
        None => match default {
            Some(default) => default,
            None => return Err(format!("{}不能为空", label)),
        },
    };
    if host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("{}不能包含空白字符", label));
    }
    Ok(host.to_string())
}

/// 必填端口：缺失或为 0 都报错（u16 已保证上限）。
fn required_port(value: Option<u16>, label: &str) -> Result<u16, String> {
    match value {
        None => Err(format!("{}不能为空", label)),
        Some(0) => Err(format!("{}无效（1-65535）", label)),
        Some(port) => Ok(port),
    }
}

/// 校验 start_port_forward 的请求。纯函数，便于单元测试。
fn validate_request(req: &StartPortForwardRequest) -> Result<ValidatedForward, String> {
    if req.connection_id.trim().is_empty() {
        return Err("连接 ID 不能为空".into());
    }
    match req.kind.trim() {
        "local" => {
            let remote_host = normalize_host(req.remote_host.as_deref(), None, "远程主机")?;
            let remote_port = required_port(req.remote_port, "远程端口")?;
            Ok(ValidatedForward::Local {
                local_port: req.local_port.unwrap_or(0),
                remote_host,
                remote_port,
            })
        }
        "remote" => {
            let listen_host = normalize_host(
                req.listen_host.as_deref(),
                Some("127.0.0.1"),
                "远端监听地址",
            )?;
            let target_host =
                normalize_host(req.target_host.as_deref(), Some("127.0.0.1"), "目标主机")?;
            let target_port = required_port(req.target_port, "目标端口")?;
            Ok(ValidatedForward::Remote {
                listen_host,
                listen_port: req.listen_port.unwrap_or(0),
                target_host,
                target_port,
            })
        }
        "dynamic" => Ok(ValidatedForward::Dynamic {
            local_port: req.local_port.unwrap_or(0),
        }),
        other => Err(format!("不支持的转发类型: {}", other)),
    }
}

/// 一个活跃的端口转发
struct ActiveForward {
    info: PortForwardInfo,
    /// -L/-D: 本地 accept loop 任务（停止时 abort）；-R: None（由远端服务器监听）
    listener_task: Option<JoinHandle<()>>,
}

static FORWARDS: Lazy<RwLock<HashMap<String, ActiveForward>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

/// -R 远程转发的路由表项：服务器发来 forwarded-tcpip 时按端口找到本机目标
#[derive(Debug, Clone, PartialEq, Eq)]
struct RemoteTarget {
    forward_id: String,
    listen_host: String,
    listen_port: u16,
    target_host: String,
    target_port: u16,
}

/// (connection_id, 远端实际监听端口) → 目标（同一端口可能因绑定地址不同有多条，按注册顺序匹配）
type RemoteTargets = HashMap<(String, u16), Vec<RemoteTarget>>;
static REMOTE_TARGETS: Lazy<RwLock<RemoteTargets>> = Lazy::new(|| RwLock::new(HashMap::new()));

async fn register_remote_target(connection_id: &str, listen_port: u16, target: RemoteTarget) {
    REMOTE_TARGETS
        .write()
        .await
        .entry((connection_id.to_string(), listen_port))
        .or_default()
        .push(target);
}

/// 服务器为某条连接上的 `connected_port` 打开了 forwarded-tcpip channel：
/// 找到对应的本机目标。优先匹配 `connected_address` 与请求的监听地址一致的项，
/// 否则回退到该端口的第一项。
async fn lookup_remote_target(
    connection_id: &str,
    connected_port: u16,
    connected_address: &str,
) -> Option<RemoteTarget> {
    let guard = REMOTE_TARGETS.read().await;
    let targets = guard.get(&(connection_id.to_string(), connected_port))?;
    targets
        .iter()
        .find(|t| t.listen_host == connected_address)
        .or_else(|| targets.first())
        .cloned()
}

/// 停止一条远程转发时移除路由表项（按 forward_id 精确匹配）。
async fn remove_remote_target(
    connection_id: &str,
    listen_port: u16,
    forward_id: &str,
) -> Option<RemoteTarget> {
    let key = (connection_id.to_string(), listen_port);
    let mut guard = REMOTE_TARGETS.write().await;
    let list = guard.get_mut(&key)?;
    let index = list.iter().position(|t| t.forward_id == forward_id)?;
    let removed = list.remove(index);
    if list.is_empty() {
        guard.remove(&key);
    }
    Some(removed)
}

/// 取出并清空某条连接的所有远程转发表项（连接断开时清理，返回剩余项用于取消监听）。
async fn take_remote_targets_for_connection(connection_id: &str) -> Vec<RemoteTarget> {
    let mut guard = REMOTE_TARGETS.write().await;
    let keys: Vec<(String, u16)> = guard
        .keys()
        .filter(|(id, _)| id == connection_id)
        .cloned()
        .collect();
    let mut removed = Vec::new();
    for key in keys {
        if let Some(list) = guard.remove(&key) {
            removed.extend(list);
        }
    }
    removed
}

/// 取当前 SSH 会话的共享 handle（clone Arc 后立刻释放 SESSIONS 读锁）
async fn get_session_handle(connection_id: &str) -> Result<SharedSshHandle, String> {
    let sessions = SESSIONS.read().await;
    sessions
        .get(connection_id)
        .map(|s| s.handle.clone())
        .ok_or_else(|| format!("SSH 连接不存在: {}", connection_id))
}

/// 启动端口转发（-L / -R / -D）。
#[tauri::command]
pub async fn start_port_forward(
    request: StartPortForwardRequest,
) -> Result<PortForwardInfo, String> {
    let validated = validate_request(&request)?;
    let connection_id = request.connection_id.clone();
    let handle = get_session_handle(&connection_id).await?;

    match validated {
        ValidatedForward::Local {
            local_port,
            remote_host,
            remote_port,
        } => start_local_forward(connection_id, handle, local_port, remote_host, remote_port).await,
        ValidatedForward::Remote {
            listen_host,
            listen_port,
            target_host,
            target_port,
        } => {
            start_remote_forward(
                connection_id,
                handle,
                listen_host,
                listen_port,
                target_host,
                target_port,
            )
            .await
        }
        ValidatedForward::Dynamic { local_port } => {
            start_dynamic_forward(connection_id, handle, local_port).await
        }
    }
}

/// 绑定本机 127.0.0.1 监听；失败时给出带端口的说明
async fn bind_local_listener(local_port: u16) -> Result<TcpListener, String> {
    TcpListener::bind(("127.0.0.1", local_port))
        .await
        .map_err(|e| format!("本地端口 {} 绑定失败: {}", local_port, e))
}

/// 启动本地端口转发（ssh -L local_port:remote_host:remote_port）
async fn start_local_forward(
    connection_id: String,
    handle: SharedSshHandle,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
) -> Result<PortForwardInfo, String> {
    let listener = bind_local_listener(local_port).await?;
    let actual_local_port = listener
        .local_addr()
        .map(|a| a.port())
        .unwrap_or(local_port);
    let forward_id = next_forward_id();
    let remote_host_for_task = remote_host.clone();

    // 监听任务：每个进来的 TCP 连接短暂锁住共享 handle 打开一个 SSH channel，然后双向桥接。
    // 停止依赖 stop_port_forward 调用 listener_task.abort()。
    let listener_task = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((tcp_stream, peer_addr)) => {
                    let handle = handle.clone();
                    let remote_host = remote_host_for_task.clone();
                    tokio::spawn(async move {
                        // 限时打开：Handle 的互斥锁在等服务器确认期间一直持有，
                        // 网络分区时不能让一条卡住的转发放任持锁，拖死同一连接上的其它操作
                        let channel = super::ssh::open_channel_direct_tcpip(
                            &handle,
                            remote_host.as_str(),
                            remote_port as u32,
                            peer_addr.ip().to_string(),
                            peer_addr.port() as u32,
                        )
                        .await;
                        match channel {
                            Ok(channel) => bridge(tcp_stream, channel).await,
                            Err(e) => eprintln!(
                                "[port_forward] 本地转发打开 SSH channel 失败 ({}:{}): {}",
                                remote_host, remote_port, e
                            ),
                        }
                    });
                }
                Err(e) => {
                    eprintln!("[port_forward] accept 失败: {}", e);
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    });

    let info = PortForwardInfo {
        id: forward_id.clone(),
        connection_id,
        kind: "local".to_string(),
        listen_host: "127.0.0.1".to_string(),
        listen_port: actual_local_port,
        target_host: remote_host,
        target_port: remote_port,
    };

    FORWARDS.write().await.insert(
        forward_id,
        ActiveForward {
            info: info.clone(),
            listener_task: Some(listener_task),
        },
    );

    Ok(info)
}

/// 把 russh 错误翻译成用户能看懂的中文说明
fn remote_forward_error(err: &russh::Error, listen_host: &str, listen_port: u16) -> String {
    match err {
        russh::Error::RequestDenied => format!(
            "服务器拒绝了远程转发请求（{}:{}）：请检查 sshd 的 AllowTcpForwarding、端口是否被占用或权限不足",
            listen_host, listen_port
        ),
        _ => format!(
            "远程转发 {}:{} 失败: {}",
            listen_host, listen_port, err
        ),
    }
}

/// 启动远程端口转发（ssh -R listen_host:listen_port:target_host:target_port）
async fn start_remote_forward(
    connection_id: String,
    handle: SharedSshHandle,
    listen_host: String,
    listen_port: u16,
    target_host: String,
    target_port: u16,
) -> Result<PortForwardInfo, String> {
    // Handle::tcpip_forward 需要 &mut self：短暂持有共享 handle 的互斥锁
    let granted_port = {
        let mut guard = handle.lock().await;
        match tokio::time::timeout(
            REMOTE_FORWARD_TIMEOUT,
            guard.tcpip_forward(listen_host.clone(), listen_port as u32),
        )
        .await
        {
            Ok(Ok(port)) => port,
            Ok(Err(e)) => return Err(remote_forward_error(&e, &listen_host, listen_port)),
            Err(_) => {
                return Err(format!(
                    "远程转发请求超时（{}:{}），请检查 SSH 连接状态",
                    listen_host, listen_port
                ))
            }
        }
    };

    // 请求固定端口时服务器成功应答不带端口（russh 返回 0），实际端口即请求的端口；
    // 请求 0 时服务器会在应答里返回它分配的端口。
    let actual_port = if granted_port == 0 {
        if listen_port == 0 {
            return Err("服务器未返回分配的远程监听端口".into());
        }
        listen_port
    } else {
        u16::try_from(granted_port)
            .map_err(|_| format!("服务器返回的远程监听端口无效: {}", granted_port))?
    };

    let forward_id = next_forward_id();
    let info = PortForwardInfo {
        id: forward_id.clone(),
        connection_id: connection_id.clone(),
        kind: "remote".to_string(),
        listen_host: listen_host.clone(),
        listen_port: actual_port,
        target_host: target_host.clone(),
        target_port,
    };

    // 服务器已经开始监听，先登记路由目标，避免入站连接到达时查不到
    register_remote_target(
        &connection_id,
        actual_port,
        RemoteTarget {
            forward_id: forward_id.clone(),
            listen_host,
            listen_port: actual_port,
            target_host,
            target_port,
        },
    )
    .await;

    FORWARDS.write().await.insert(
        forward_id,
        ActiveForward {
            info: info.clone(),
            listener_task: None,
        },
    );

    Ok(info)
}

/// 启动动态端口转发（ssh -D local_port）：本机 SOCKS5 代理。
async fn start_dynamic_forward(
    connection_id: String,
    handle: SharedSshHandle,
    local_port: u16,
) -> Result<PortForwardInfo, String> {
    let listener = bind_local_listener(local_port).await?;
    let actual_local_port = listener
        .local_addr()
        .map(|a| a.port())
        .unwrap_or(local_port);
    let forward_id = next_forward_id();

    let listener_task = tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((tcp_stream, _peer_addr)) => {
                    let handle = handle.clone();
                    tokio::spawn(async move {
                        handle_socks5(tcp_stream, handle).await;
                    });
                }
                Err(e) => {
                    eprintln!("[port_forward] accept 失败: {}", e);
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    });

    let info = PortForwardInfo {
        id: forward_id.clone(),
        connection_id,
        kind: "dynamic".to_string(),
        listen_host: "127.0.0.1".to_string(),
        listen_port: actual_local_port,
        target_host: String::new(),
        target_port: 0,
    };

    FORWARDS.write().await.insert(
        forward_id,
        ActiveForward {
            info: info.clone(),
            listener_task: Some(listener_task),
        },
    );

    Ok(info)
}

/// 服务器为 -R 远程转发打开了一个 forwarded-tcpip channel。
///
/// 在 `Handler::server_channel_open_forwarded_tcpip` 里被调用：这里只查路由表并
/// 立刻 spawn 桥接任务返回，不能阻塞 SSH 会话循环。查不到目标（转发已停止/连接
/// 不匹配）或连接本机目标失败时关闭该 channel。
pub(crate) async fn handle_forwarded_tcpip(
    connection_id: Option<&str>,
    channel: russh::Channel<Msg>,
    connected_address: &str,
    connected_port: u32,
    originator_address: &str,
    originator_port: u32,
) {
    let Some(connection_id) = connection_id else {
        eprintln!("[port_forward] 收到没有 connection_id 的远程转发 channel，已关闭");
        let _ = channel.close().await;
        return;
    };
    let Ok(connected_port) = u16::try_from(connected_port) else {
        eprintln!("[port_forward] 远程转发端口超出范围: {}", connected_port);
        let _ = channel.close().await;
        return;
    };
    let Some(target) = lookup_remote_target(connection_id, connected_port, connected_address).await
    else {
        eprintln!(
            "[port_forward] 没有匹配的远程转发（连接 {}，端口 {}），已关闭 channel",
            connection_id, connected_port
        );
        let _ = channel.close().await;
        return;
    };

    eprintln!(
        "[port_forward] 远程转发 {}:{} -> {}:{}（来源 {}:{}）",
        connected_address,
        connected_port,
        target.target_host,
        target.target_port,
        originator_address,
        originator_port
    );

    tokio::spawn(async move {
        match TcpStream::connect((target.target_host.as_str(), target.target_port)).await {
            Ok(tcp) => bridge(tcp, channel).await,
            Err(e) => {
                eprintln!(
                    "[port_forward] 远程转发连接本机目标 {}:{} 失败: {}",
                    target.target_host, target.target_port, e
                );
                let _ = channel.close().await;
            }
        }
    });
}

/// 双向桥接：TCP <-> SSH channel
async fn bridge(tcp: TcpStream, channel: russh::Channel<Msg>) {
    let stream = channel.into_stream();
    // tokio::io::split 把同时实现 AsyncRead+AsyncWrite 的流拆成独立的读写两半
    let (stream_read, stream_write) = tokio::io::split(stream);
    let (tcp_read, tcp_write) = tcp.into_split();

    // TCP -> SSH
    let mut tcp_read = tcp_read;
    let mut stream_write = stream_write;
    // SSH -> TCP
    let mut stream_read = stream_read;
    let mut tcp_write = tcp_write;

    // select! 任一方向结束即整体结束，避免单边断开后另一边长期挂起泄漏连接
    tokio::select! {
        _ = tokio::io::copy(&mut tcp_read, &mut stream_write) => {}
        _ = tokio::io::copy(&mut stream_read, &mut tcp_write) => {}
    }
}

/// 尽力向服务器取消一条远程监听（连接可能已经断开；失败只记日志）。
async fn cancel_remote_listener(handle: &SharedSshHandle, listen_host: &str, listen_port: u16) {
    let cancel = async {
        let guard = handle.lock().await;
        guard
            .cancel_tcpip_forward(listen_host.to_string(), listen_port as u32)
            .await
    };
    match tokio::time::timeout(REMOTE_CANCEL_TIMEOUT, cancel).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => eprintln!(
            "[port_forward] 取消远程监听 {}:{} 失败: {}",
            listen_host, listen_port, e
        ),
        Err(_) => eprintln!(
            "[port_forward] 取消远程监听 {}:{} 超时",
            listen_host, listen_port
        ),
    }
}

/// 停止端口转发
#[tauri::command]
pub async fn stop_port_forward(forward_id: String) -> Result<bool, String> {
    let removed = { FORWARDS.write().await.remove(&forward_id) };
    let Some(fwd) = removed else {
        return Err(format!("端口转发不存在: {}", forward_id));
    };

    if let Some(task) = fwd.listener_task {
        task.abort();
    }

    if fwd.info.kind == "remote" {
        let _ =
            remove_remote_target(&fwd.info.connection_id, fwd.info.listen_port, &forward_id).await;

        // 连接可能已经断开：拿不到 session 就只做本地清理（连接关闭时服务器会一并释放绑定）
        let handle = {
            let sessions = SESSIONS.read().await;
            sessions
                .get(&fwd.info.connection_id)
                .map(|s| s.handle.clone())
        };
        if let Some(handle) = handle {
            cancel_remote_listener(&handle, &fwd.info.listen_host, fwd.info.listen_port).await;
        }
    }

    Ok(true)
}

/// 连接断开时统一清理该连接的所有端口转发。
///
/// `close_session` 在移除 SESSIONS 之前调用：这里 abort 该连接的所有 accept loop，
/// 清掉远程转发的路由表项，并向服务器取消 -R 的远程监听。否则 accept loop 持有的
/// 共享 handle 副本会让 SSH 连接一直无法真正释放。
pub async fn cleanup_forwards(connection_id: &str) {
    // 先摘掉远程转发的路由目标，避免清理期间新入站的 forwarded-tcpip 还匹配到旧目标
    let remote_targets = take_remote_targets_for_connection(connection_id).await;

    let removed: Vec<ActiveForward> = {
        let mut forwards = FORWARDS.write().await;
        let ids: Vec<String> = forwards
            .iter()
            .filter(|(_, f)| f.info.connection_id == connection_id)
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| forwards.remove(&id))
            .collect()
    };

    for fwd in removed {
        if let Some(task) = fwd.listener_task {
            task.abort();
        }
    }

    // 连接还在 SESSIONS 里：尽量向服务器取消远程监听。连接已断开时无从取消，
    // 服务器会在会话关闭时自行释放绑定。
    if remote_targets.is_empty() {
        return;
    }
    let handle = {
        let sessions = SESSIONS.read().await;
        sessions.get(connection_id).map(|s| s.handle.clone())
    };
    let Some(handle) = handle else {
        return;
    };
    for target in remote_targets {
        cancel_remote_listener(&handle, &target.listen_host, target.listen_port).await;
    }
}

/// 列出活跃的端口转发
#[tauri::command]
pub async fn list_port_forwards() -> Vec<PortForwardInfo> {
    let forwards = FORWARDS.read().await;
    forwards.values().map(|f| f.info.clone()).collect()
}

// ============ 动态转发：SOCKS5（RFC 1928，无认证、仅 CONNECT） ============

const SOCKS5_VERSION: u8 = 0x05;
const SOCKS5_METHOD_NO_AUTH: u8 = 0x00;
const SOCKS5_METHOD_NO_ACCEPTABLE: u8 = 0xFF;
const SOCKS5_CMD_CONNECT: u8 = 0x01;
const SOCKS5_ATYP_IPV4: u8 = 0x01;
const SOCKS5_ATYP_DOMAIN: u8 = 0x03;
const SOCKS5_ATYP_IPV6: u8 = 0x04;

const SOCKS5_REP_SUCCEEDED: u8 = 0x00;
const SOCKS5_REP_GENERAL_FAILURE: u8 = 0x01;
const SOCKS5_REP_CONNECTION_REFUSED: u8 = 0x05;
const SOCKS5_REP_COMMAND_NOT_SUPPORTED: u8 = 0x07;
const SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED: u8 = 0x08;

/// SOCKS5 请求解析出的目标（主机名交给 SSH 服务器侧解析）
#[derive(Debug, Clone, PartialEq, Eq)]
struct Socks5Request {
    host: String,
    port: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Socks5Error {
    Incomplete,
    UnsupportedVersion,
    NoAcceptableMethods,
    UnsupportedCommand(u8),
    UnsupportedAddressType(u8),
    InvalidReserved,
    InvalidDomain,
    InvalidPort,
}

impl Socks5Error {
    /// 请求阶段出错时回给客户端的 RFC 1928 REP 应答码
    fn reply_code(self) -> u8 {
        match self {
            Socks5Error::UnsupportedCommand(_) => SOCKS5_REP_COMMAND_NOT_SUPPORTED,
            Socks5Error::UnsupportedAddressType(_) => SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED,
            _ => SOCKS5_REP_GENERAL_FAILURE,
        }
    }
}

impl std::fmt::Display for Socks5Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Socks5Error::Incomplete => write!(f, "数据不完整"),
            Socks5Error::UnsupportedVersion => write!(f, "不支持的 SOCKS5 版本"),
            Socks5Error::NoAcceptableMethods => write!(f, "没有可接受的认证方式"),
            Socks5Error::UnsupportedCommand(cmd) => write!(f, "不支持的命令: {}", cmd),
            Socks5Error::UnsupportedAddressType(atyp) => write!(f, "不支持的地址类型: {}", atyp),
            Socks5Error::InvalidReserved => write!(f, "保留字段不为 0"),
            Socks5Error::InvalidDomain => write!(f, "目标域名无效"),
            Socks5Error::InvalidPort => write!(f, "目标端口无效"),
        }
    }
}

/// 解析 SOCKS5 客户端问候：`VER NMETHODS METHODS...`。
///
/// 成功返回问候占用的字节数（调用方据此只读到此处，不能越界吞掉后续数据）；
/// 客户端没有提供 0x00（无认证）时返回 [`Socks5Error::NoAcceptableMethods`]。
fn parse_socks5_greeting(buf: &[u8]) -> Result<usize, Socks5Error> {
    if buf.len() < 2 {
        return Err(Socks5Error::Incomplete);
    }
    if buf[0] != SOCKS5_VERSION {
        return Err(Socks5Error::UnsupportedVersion);
    }
    let method_count = buf[1] as usize;
    if method_count == 0 {
        return Err(Socks5Error::NoAcceptableMethods);
    }
    if buf.len() < 2 + method_count {
        return Err(Socks5Error::Incomplete);
    }
    if !buf[2..2 + method_count].contains(&SOCKS5_METHOD_NO_AUTH) {
        return Err(Socks5Error::NoAcceptableMethods);
    }
    Ok(2 + method_count)
}

/// 解析 SOCKS5 CONNECT 请求：`VER CMD RSV ATYP DST.ADDR DST.PORT`。
///
/// 成功返回解析出的目标与请求占用的字节数（`<= buf.len()`，尾部多余字节是应用数据）。
fn parse_socks5_request(buf: &[u8]) -> Result<(Socks5Request, usize), Socks5Error> {
    if buf.len() < 4 {
        return Err(Socks5Error::Incomplete);
    }
    if buf[0] != SOCKS5_VERSION {
        return Err(Socks5Error::UnsupportedVersion);
    }
    if buf[1] != SOCKS5_CMD_CONNECT {
        return Err(Socks5Error::UnsupportedCommand(buf[1]));
    }
    if buf[2] != 0x00 {
        return Err(Socks5Error::InvalidReserved);
    }

    let (host, addr_end) = match buf[3] {
        SOCKS5_ATYP_IPV4 => {
            if buf.len() < 4 + 4 {
                return Err(Socks5Error::Incomplete);
            }
            let ip = std::net::Ipv4Addr::new(buf[4], buf[5], buf[6], buf[7]);
            (ip.to_string(), 8)
        }
        SOCKS5_ATYP_IPV6 => {
            if buf.len() < 4 + 16 {
                return Err(Socks5Error::Incomplete);
            }
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&buf[4..20]);
            let ip = std::net::Ipv6Addr::from(octets);
            (ip.to_string(), 20)
        }
        SOCKS5_ATYP_DOMAIN => {
            if buf.len() < 5 {
                return Err(Socks5Error::Incomplete);
            }
            let len = buf[4] as usize;
            if len == 0 {
                return Err(Socks5Error::InvalidDomain);
            }
            let end = 5 + len;
            if buf.len() < end {
                return Err(Socks5Error::Incomplete);
            }
            let domain =
                std::str::from_utf8(&buf[5..end]).map_err(|_| Socks5Error::InvalidDomain)?;
            if domain.chars().any(|c| c.is_whitespace() || c.is_control()) {
                return Err(Socks5Error::InvalidDomain);
            }
            (domain.to_string(), end)
        }
        other => return Err(Socks5Error::UnsupportedAddressType(other)),
    };

    if buf.len() < addr_end + 2 {
        return Err(Socks5Error::Incomplete);
    }
    let port = u16::from_be_bytes([buf[addr_end], buf[addr_end + 1]]);
    if port == 0 {
        return Err(Socks5Error::InvalidPort);
    }

    Ok((Socks5Request { host, port }, addr_end + 2))
}

/// SOCKS5 握手失败：`reply` 为 Some 表示需回给客户端一个 REP 错误码后关闭
#[derive(Debug)]
struct Socks5HandshakeError {
    reply: Option<u8>,
    message: String,
}

impl Socks5HandshakeError {
    fn io(err: std::io::Error) -> Self {
        Self {
            reply: None,
            message: format!("SOCKS5 读写出错: {}", err),
        }
    }

    fn close(message: String) -> Self {
        Self {
            reply: None,
            message,
        }
    }

    fn reply(code: u8, message: String) -> Self {
        Self {
            reply: Some(code),
            message,
        }
    }
}

/// 读取并校验 SOCKS5 问候与请求（不含"连接是否成功"的应答，由调用方在
/// 打开 SSH channel 之后再回）。读都是按协议长度 `read_exact`，不会多读。
async fn socks5_handshake<S>(stream: &mut S) -> Result<Socks5Request, Socks5HandshakeError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    // ---- 问候：VER NMETHODS METHODS... ----
    let mut greeting = vec![0u8; 2];
    stream
        .read_exact(&mut greeting)
        .await
        .map_err(Socks5HandshakeError::io)?;
    if greeting[0] != SOCKS5_VERSION {
        return Err(Socks5HandshakeError::close(format!(
            "SOCKS5 版本不受支持: {}",
            greeting[0]
        )));
    }
    let mut methods = vec![0u8; greeting[1] as usize];
    stream
        .read_exact(&mut methods)
        .await
        .map_err(Socks5HandshakeError::io)?;
    greeting.extend_from_slice(&methods);

    match parse_socks5_greeting(&greeting) {
        Ok(_) => {
            stream
                .write_all(&[SOCKS5_VERSION, SOCKS5_METHOD_NO_AUTH])
                .await
                .map_err(Socks5HandshakeError::io)?;
            stream.flush().await.map_err(Socks5HandshakeError::io)?;
        }
        Err(Socks5Error::NoAcceptableMethods) => {
            let _ = stream
                .write_all(&[SOCKS5_VERSION, SOCKS5_METHOD_NO_ACCEPTABLE])
                .await;
            let _ = stream.flush().await;
            return Err(Socks5HandshakeError::close(
                "没有可接受的 SOCKS5 认证方式（仅支持无认证）".into(),
            ));
        }
        Err(e) => {
            return Err(Socks5HandshakeError::close(format!(
                "SOCKS5 问候无效: {}",
                e
            )))
        }
    }

    // ---- 请求：VER CMD RSV ATYP DST.ADDR DST.PORT ----
    let mut request = vec![0u8; 4];
    stream
        .read_exact(&mut request)
        .await
        .map_err(Socks5HandshakeError::io)?;

    // 先用纯解析函数检查 4 字节头；Incomplete 才继续读（校验错的尽早回复）
    match parse_socks5_request(&request) {
        Err(Socks5Error::Incomplete) => {}
        Err(e) => {
            return Err(Socks5HandshakeError::reply(
                e.reply_code(),
                format!("SOCKS5 请求无效: {}", e),
            ))
        }
        Ok(_) => unreachable!("4 字节的 SOCKS5 请求不可能完整"),
    }

    // 依据地址类型恰好读剩余字节（domain: 1 字节长度 + 域名 + 2 字节端口）
    let rest_len = match request[3] {
        SOCKS5_ATYP_IPV4 => 4 + 2,
        SOCKS5_ATYP_IPV6 => 16 + 2,
        SOCKS5_ATYP_DOMAIN => {
            let mut len = [0u8; 1];
            stream
                .read_exact(&mut len)
                .await
                .map_err(Socks5HandshakeError::io)?;
            request.push(len[0]);
            len[0] as usize + 2
        }
        other => {
            return Err(Socks5HandshakeError::reply(
                SOCKS5_REP_ADDRESS_TYPE_NOT_SUPPORTED,
                format!("不支持的 SOCKS5 地址类型: {}", other),
            ))
        }
    };
    let start = request.len();
    request.resize(start + rest_len, 0);
    stream
        .read_exact(&mut request[start..])
        .await
        .map_err(Socks5HandshakeError::io)?;

    match parse_socks5_request(&request) {
        Ok((parsed, _)) => Ok(parsed),
        Err(e) => Err(Socks5HandshakeError::reply(
            e.reply_code(),
            format!("SOCKS5 请求无效: {}", e),
        )),
    }
}

/// 发送 SOCKS5 应答：VER=5 REP RSV=0 ATYP=IPv4 BND.ADDR=0.0.0.0 BND.PORT=0
async fn socks5_send_reply<S: AsyncWrite + Unpin>(stream: &mut S, rep: u8) -> std::io::Result<()> {
    stream
        .write_all(&[
            SOCKS5_VERSION,
            rep,
            0x00,
            SOCKS5_ATYP_IPV4,
            0,
            0,
            0,
            0,
            0,
            0,
        ])
        .await?;
    stream.flush().await
}

/// 处理一条 SOCKS5 客户端连接：握手 → 经共享 handle 打开 direct-tcpip channel → 桥接。
async fn handle_socks5(mut tcp: TcpStream, handle: SharedSshHandle) {
    let peer = tcp.peer_addr().ok();

    let handshake =
        tokio::time::timeout(SOCKS5_HANDSHAKE_TIMEOUT, socks5_handshake(&mut tcp)).await;

    let request = match handshake {
        Ok(Ok(request)) => request,
        Ok(Err(err)) => {
            eprintln!("[port_forward] SOCKS5 握手失败: {}", err.message);
            if let Some(code) = err.reply {
                let _ = socks5_send_reply(&mut tcp, code).await;
            }
            return;
        }
        Err(_) => {
            eprintln!("[port_forward] SOCKS5 握手超时");
            return;
        }
    };

    let (origin_ip, origin_port) = match peer {
        Some(addr) => (addr.ip().to_string(), addr.port() as u32),
        None => ("127.0.0.1".to_string(), 0),
    };

    // 限时打开（同本地转发）：SOCKS5 并发连接多，一条卡住不能拖死其它通道
    let channel = super::ssh::open_channel_direct_tcpip(
        &handle,
        request.host.as_str(),
        request.port as u32,
        origin_ip,
        origin_port,
    )
    .await;

    match channel {
        Ok(channel) => {
            if let Err(e) = socks5_send_reply(&mut tcp, SOCKS5_REP_SUCCEEDED).await {
                eprintln!("[port_forward] SOCKS5 发送成功应答失败: {}", e);
                return;
            }
            bridge(tcp, channel).await;
        }
        Err(e) => {
            eprintln!(
                "[port_forward] SOCKS5 打开 SSH channel 失败 ({}:{}): {}",
                request.host, request.port, e
            );
            let _ = socks5_send_reply(&mut tcp, SOCKS5_REP_CONNECTION_REFUSED).await;
        }
    }
}

// ============ 测试 ============

#[cfg(test)]
mod tests {
    use super::*;

    fn base_request(kind: &str) -> StartPortForwardRequest {
        StartPortForwardRequest {
            connection_id: "conn-1".to_string(),
            kind: kind.to_string(),
            local_port: None,
            remote_host: None,
            remote_port: None,
            listen_host: None,
            listen_port: None,
            target_host: None,
            target_port: None,
        }
    }

    #[test]
    fn test_forward_id_format() {
        let id = next_forward_id();
        assert!(id.starts_with("pf-"));
    }

    #[tokio::test]
    async fn test_list_empty() {
        let list = list_port_forwards().await;
        // 仅验证函数可调用（FORWARDS 可能有其它测试遗留，不断言长度）
        let _ = list;
    }

    #[tokio::test]
    async fn start_port_forward_requires_connected_session() {
        let mut req = base_request("dynamic");
        req.connection_id = "test-no-such-session".to_string();
        let err = start_port_forward(req).await.unwrap_err();
        assert!(err.contains("SSH 连接不存在"), "unexpected error: {}", err);
    }

    #[tokio::test]
    async fn start_port_forward_rejects_bad_kind_before_session_lookup() {
        let mut req = base_request("socks5");
        req.connection_id = "test-no-such-session".to_string();
        assert_eq!(
            start_port_forward(req).await.unwrap_err(),
            "不支持的转发类型: socks5"
        );
    }

    #[tokio::test]
    async fn stop_port_forward_unknown_id_errors() {
        let err = stop_port_forward("pf-test-does-not-exist".to_string())
            .await
            .unwrap_err();
        assert!(err.contains("端口转发不存在"), "unexpected error: {}", err);
    }

    #[test]
    fn request_deserializes_camel_case_and_defaults_kind() {
        // 旧调用：只有 localPort / remoteHost / remotePort
        let req: StartPortForwardRequest = serde_json::from_str(
            r#"{"connectionId":"c1","localPort":8080,"remoteHost":"example.com","remotePort":80}"#,
        )
        .unwrap();
        assert_eq!(req.connection_id, "c1");
        assert_eq!(req.kind, "local");
        assert_eq!(req.local_port, Some(8080));
        assert_eq!(req.remote_host.as_deref(), Some("example.com"));
        assert_eq!(req.remote_port, Some(80));

        let req: StartPortForwardRequest = serde_json::from_str(
            r#"{"connectionId":"c2","kind":"remote","listenHost":"0.0.0.0","listenPort":0,"targetPort":5432}"#,
        )
        .unwrap();
        assert_eq!(req.kind, "remote");
        assert_eq!(req.listen_host.as_deref(), Some("0.0.0.0"));
        assert_eq!(req.listen_port, Some(0));
        assert_eq!(req.target_host, None);
        assert_eq!(req.target_port, Some(5432));

        let req: StartPortForwardRequest =
            serde_json::from_str(r#"{"connectionId":"c3","kind":"dynamic","localPort":1080}"#)
                .unwrap();
        assert_eq!(req.kind, "dynamic");
        assert_eq!(req.local_port, Some(1080));
    }

    #[test]
    fn validate_local_ok_and_trims_host() {
        let mut req = base_request("local");
        req.local_port = Some(8080);
        req.remote_host = Some("  example.com  ".into());
        req.remote_port = Some(443);
        assert_eq!(
            validate_request(&req).unwrap(),
            ValidatedForward::Local {
                local_port: 8080,
                remote_host: "example.com".into(),
                remote_port: 443,
            }
        );

        // local_port 缺省 → 0（自动分配）
        req.local_port = None;
        assert_eq!(
            validate_request(&req).unwrap(),
            ValidatedForward::Local {
                local_port: 0,
                remote_host: "example.com".into(),
                remote_port: 443,
            }
        );
    }

    #[test]
    fn validate_local_rejects_bad_input() {
        let mut req = base_request("local");
        req.remote_host = Some("example.com".into());
        req.remote_port = Some(80);
        // 缺 remote_host
        let mut missing = req.clone();
        missing.remote_host = None;
        assert!(validate_request(&missing).unwrap_err().contains("远程主机"));
        // 空 remote_host
        let mut empty = req.clone();
        empty.remote_host = Some("   ".into());
        assert!(validate_request(&empty).unwrap_err().contains("远程主机"));
        // host 里带空白
        let mut spaced = req.clone();
        spaced.remote_host = Some("bad host".into());
        assert!(validate_request(&spaced)
            .unwrap_err()
            .contains("不能包含空白字符"));
        // 缺 remote_port
        let mut no_port = req.clone();
        no_port.remote_port = None;
        assert!(validate_request(&no_port).unwrap_err().contains("远程端口"));
        // 0 端口
        let mut zero_port = req.clone();
        zero_port.remote_port = Some(0);
        assert!(validate_request(&zero_port)
            .unwrap_err()
            .contains("远程端口"));
        // 空 connectionId
        let mut no_conn = req.clone();
        no_conn.connection_id = " ".into();
        assert!(validate_request(&no_conn).is_err());
        // 未改变的 req 仍然合法
        assert!(validate_request(&req).is_ok());
    }

    #[test]
    fn validate_remote_defaults() {
        let mut req = base_request("remote");
        req.target_port = Some(5432);
        assert_eq!(
            validate_request(&req).unwrap(),
            ValidatedForward::Remote {
                listen_host: "127.0.0.1".into(),
                listen_port: 0,
                target_host: "127.0.0.1".into(),
                target_port: 5432,
            }
        );

        let mut full = base_request("remote");
        full.listen_host = Some(" 0.0.0.0 ".into());
        full.listen_port = Some(2222);
        full.target_host = Some("localhost".into());
        full.target_port = Some(22);
        assert_eq!(
            validate_request(&full).unwrap(),
            ValidatedForward::Remote {
                listen_host: "0.0.0.0".into(),
                listen_port: 2222,
                target_host: "localhost".into(),
                target_port: 22,
            }
        );

        // listen_host/target_host 空串或纯空白：回退默认 127.0.0.1
        let mut blank = base_request("remote");
        blank.listen_host = Some("  ".into());
        blank.target_host = Some(String::new());
        blank.target_port = Some(22);
        assert_eq!(
            validate_request(&blank).unwrap(),
            ValidatedForward::Remote {
                listen_host: "127.0.0.1".into(),
                listen_port: 0,
                target_host: "127.0.0.1".into(),
                target_port: 22,
            }
        );
    }

    #[test]
    fn validate_remote_rejects_bad_input() {
        // target_port 必填
        let req = base_request("remote");
        assert!(validate_request(&req).unwrap_err().contains("目标端口"));
        let mut zero = base_request("remote");
        zero.target_port = Some(0);
        assert!(validate_request(&zero).unwrap_err().contains("目标端口"));
        // host 带空白
        let mut spaced = base_request("remote");
        spaced.target_port = Some(22);
        spaced.listen_host = Some("bad host".into());
        assert!(validate_request(&spaced)
            .unwrap_err()
            .contains("不能包含空白字符"));
        let mut spaced_target = base_request("remote");
        spaced_target.target_port = Some(22);
        spaced_target.target_host = Some("bad host".into());
        assert!(validate_request(&spaced_target)
            .unwrap_err()
            .contains("不能包含空白字符"));
    }

    #[test]
    fn validate_dynamic_allows_auto_port_and_fixed_port() {
        assert_eq!(
            validate_request(&base_request("dynamic")).unwrap(),
            ValidatedForward::Dynamic { local_port: 0 }
        );
        let mut req = base_request("dynamic");
        req.local_port = Some(1080);
        assert_eq!(
            validate_request(&req).unwrap(),
            ValidatedForward::Dynamic { local_port: 1080 }
        );
    }

    #[test]
    fn validate_rejects_unknown_kind() {
        let req = base_request("socks5");
        let err = validate_request(&req).unwrap_err();
        assert_eq!(err, "不支持的转发类型: socks5");
        // 未知 kind 时即使没填其它字段也先报类型错误
        assert_eq!(
            validate_request(&base_request("")).unwrap_err(),
            "不支持的转发类型: "
        );
    }

    #[test]
    fn port_forward_info_serializes_snake_case() {
        let info = PortForwardInfo {
            id: "pf-1".into(),
            connection_id: "conn-1".into(),
            kind: "remote".into(),
            listen_host: "127.0.0.1".into(),
            listen_port: 8080,
            target_host: "localhost".into(),
            target_port: 22,
        };
        let value = serde_json::to_value(&info).unwrap();
        assert_eq!(value["connection_id"], "conn-1");
        assert_eq!(value["listen_host"], "127.0.0.1");
        assert_eq!(value["listen_port"], 8080);
        assert_eq!(value["target_host"], "localhost");
        assert_eq!(value["target_port"], 22);
        assert!(value.get("connectionId").is_none());
        assert!(value.get("listenPort").is_none());
        let roundtrip: PortForwardInfo = serde_json::from_value(value).unwrap();
        assert_eq!(roundtrip, info);
    }

    // ---------- SOCKS5 解析 ----------

    #[test]
    fn socks5_greeting_parsing() {
        assert_eq!(parse_socks5_greeting(&[5, 1, 0]), Ok(3));
        assert_eq!(parse_socks5_greeting(&[5, 2, 2, 0]), Ok(4));
        assert_eq!(
            parse_socks5_greeting(&[5, 1, 2]),
            Err(Socks5Error::NoAcceptableMethods)
        );
        assert_eq!(
            parse_socks5_greeting(&[5, 0]),
            Err(Socks5Error::NoAcceptableMethods)
        );
        assert_eq!(parse_socks5_greeting(&[5]), Err(Socks5Error::Incomplete));
        assert_eq!(
            parse_socks5_greeting(&[5, 2, 0]),
            Err(Socks5Error::Incomplete)
        );
        assert_eq!(
            parse_socks5_greeting(&[4, 1, 0]),
            Err(Socks5Error::UnsupportedVersion)
        );
    }

    #[test]
    fn socks5_request_ipv4() {
        let buf = [5, 1, 0, 1, 127, 0, 0, 1, 0x1F, 0x90];
        let (req, consumed) = parse_socks5_request(&buf).unwrap();
        assert_eq!(
            req,
            Socks5Request {
                host: "127.0.0.1".into(),
                port: 8080
            }
        );
        assert_eq!(consumed, 10);
    }

    #[test]
    fn socks5_request_domain_keeps_trailing_payload() {
        let mut buf = vec![5, 1, 0, 3, 11];
        buf.extend_from_slice(b"example.com");
        buf.extend_from_slice(&80u16.to_be_bytes());
        buf.extend_from_slice(b"PAYLOAD");
        let (req, consumed) = parse_socks5_request(&buf).unwrap();
        assert_eq!(
            req,
            Socks5Request {
                host: "example.com".into(),
                port: 80
            }
        );
        assert_eq!(consumed, 5 + 11 + 2);
        assert_eq!(&buf[consumed..], b"PAYLOAD");
    }

    #[test]
    fn socks5_request_ipv6() {
        let mut buf = vec![5, 1, 0, 4];
        buf.extend_from_slice(&std::net::Ipv6Addr::LOCALHOST.octets());
        buf.extend_from_slice(&443u16.to_be_bytes());
        let (req, consumed) = parse_socks5_request(&buf).unwrap();
        assert_eq!(req.host, "::1");
        assert_eq!(req.port, 443);
        assert_eq!(consumed, 4 + 16 + 2);
    }

    #[test]
    fn socks5_request_unsupported_command_and_address_type() {
        let buf = [5, 2, 0, 1, 127, 0, 0, 1, 0, 80];
        assert_eq!(
            parse_socks5_request(&buf),
            Err(Socks5Error::UnsupportedCommand(2))
        );
        assert_eq!(
            parse_socks5_request(&[5, 1, 0, 9]),
            Err(Socks5Error::UnsupportedAddressType(9))
        );
        assert_eq!(Socks5Error::UnsupportedCommand(2).reply_code(), 0x07);
        assert_eq!(Socks5Error::UnsupportedAddressType(9).reply_code(), 0x08);
    }

    #[test]
    fn socks5_request_truncated_and_invalid() {
        assert_eq!(parse_socks5_request(&[5, 1]), Err(Socks5Error::Incomplete));
        // IPv4 缺端口
        assert_eq!(
            parse_socks5_request(&[5, 1, 0, 1, 127, 0, 0, 1]),
            Err(Socks5Error::Incomplete)
        );
        // domain 缺长度
        assert_eq!(
            parse_socks5_request(&[5, 1, 0, 3]),
            Err(Socks5Error::Incomplete)
        );
        // domain 缺端口
        let mut partial = vec![5, 1, 0, 3, 5];
        partial.extend_from_slice(b"ab");
        assert_eq!(parse_socks5_request(&partial), Err(Socks5Error::Incomplete));
        // 空域名
        assert_eq!(
            parse_socks5_request(&[5, 1, 0, 3, 0, 0, 80]),
            Err(Socks5Error::InvalidDomain)
        );
        // 非法 UTF-8 域名
        let mut bad_utf8 = vec![5, 1, 0, 3, 2];
        bad_utf8.extend_from_slice(&[0xFF, 0xFE]);
        bad_utf8.extend_from_slice(&80u16.to_be_bytes());
        assert_eq!(
            parse_socks5_request(&bad_utf8),
            Err(Socks5Error::InvalidDomain)
        );
        // 端口 0
        assert_eq!(
            parse_socks5_request(&[5, 1, 0, 1, 127, 0, 0, 1, 0, 0]),
            Err(Socks5Error::InvalidPort)
        );
        // RSV 非 0
        assert_eq!(
            parse_socks5_request(&[5, 1, 1, 1, 127, 0, 0, 1, 0, 80]),
            Err(Socks5Error::InvalidReserved)
        );
        // 版本不对
        assert_eq!(
            parse_socks5_request(&[4, 1, 0, 1, 127, 0, 0, 1, 0, 80]),
            Err(Socks5Error::UnsupportedVersion)
        );
    }

    #[tokio::test]
    async fn socks5_handshake_over_duplex_accepts_ipv4() {
        use tokio::io::AsyncReadExt as _;
        use tokio::io::AsyncWriteExt as _;

        let (mut client, mut server) = tokio::io::duplex(1024);
        let task = tokio::spawn(async move { socks5_handshake(&mut server).await });

        client.write_all(&[5, 1, 0]).await.unwrap();
        let mut method_reply = [0u8; 2];
        client.read_exact(&mut method_reply).await.unwrap();
        assert_eq!(method_reply, [5, 0]);

        client
            .write_all(&[5, 1, 0, 1, 127, 0, 0, 1, 0x1F, 0x90])
            .await
            .unwrap();
        let req = task.await.unwrap().unwrap();
        assert_eq!(
            req,
            Socks5Request {
                host: "127.0.0.1".into(),
                port: 8080
            }
        );
    }

    #[tokio::test]
    async fn socks5_handshake_does_not_overread_payload() {
        use tokio::io::AsyncReadExt as _;
        use tokio::io::AsyncWriteExt as _;

        let (mut client, mut server) = tokio::io::duplex(1024);
        let task = tokio::spawn(async move {
            let req = socks5_handshake(&mut server).await.unwrap();
            // 握手结束后，后续应用数据必须原样留在流里
            let mut payload = [0u8; 5];
            server.read_exact(&mut payload).await.unwrap();
            (req, payload)
        });

        let mut bytes = vec![5, 1, 0]; // greeting
        bytes.extend_from_slice(&[5, 1, 0, 3, 11]); // request header + domain len
        bytes.extend_from_slice(b"example.com");
        bytes.extend_from_slice(&80u16.to_be_bytes());
        bytes.extend_from_slice(b"HELLO");
        client.write_all(&bytes).await.unwrap();

        let mut reply = [0u8; 2];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply, [5, 0]);

        let (req, payload) = task.await.unwrap();
        assert_eq!(req.host, "example.com");
        assert_eq!(req.port, 80);
        assert_eq!(&payload, b"HELLO");
    }

    #[tokio::test]
    async fn socks5_handshake_rejects_no_acceptable_method() {
        use tokio::io::AsyncReadExt as _;
        use tokio::io::AsyncWriteExt as _;

        let (mut client, mut server) = tokio::io::duplex(1024);
        let task = tokio::spawn(async move { socks5_handshake(&mut server).await });

        client.write_all(&[5, 1, 2]).await.unwrap();
        let mut reply = [0u8; 2];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply, [5, 0xFF]);

        let err = task.await.unwrap().unwrap_err();
        assert!(err.reply.is_none());
        assert!(err.message.contains("认证方式"));
    }

    #[tokio::test]
    async fn socks5_handshake_replies_command_not_supported() {
        use tokio::io::AsyncReadExt as _;
        use tokio::io::AsyncWriteExt as _;

        let (mut client, mut server) = tokio::io::duplex(1024);
        let task = tokio::spawn(async move { socks5_handshake(&mut server).await });

        client.write_all(&[5, 1, 0]).await.unwrap();
        let mut reply = [0u8; 2];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply, [5, 0]);

        client
            .write_all(&[5, 2, 0, 1, 127, 0, 0, 1, 0, 80])
            .await
            .unwrap();
        let err = task.await.unwrap().unwrap_err();
        assert_eq!(err.reply, Some(SOCKS5_REP_COMMAND_NOT_SUPPORTED));
    }

    #[tokio::test]
    async fn socks5_reply_bytes_match_rfc1928() {
        let mut out = Vec::new();
        socks5_send_reply(&mut out, SOCKS5_REP_SUCCEEDED)
            .await
            .unwrap();
        assert_eq!(out, vec![5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);

        let mut refused = Vec::new();
        socks5_send_reply(&mut refused, SOCKS5_REP_CONNECTION_REFUSED)
            .await
            .unwrap();
        assert_eq!(refused, vec![5, 5, 0, 1, 0, 0, 0, 0, 0, 0]);
    }

    // ---------- -R 远程转发表 ----------

    fn remote_target(forward_id: &str, listen_host: &str, listen_port: u16) -> RemoteTarget {
        RemoteTarget {
            forward_id: forward_id.into(),
            listen_host: listen_host.into(),
            listen_port,
            target_host: "localhost".into(),
            target_port: 22,
        }
    }

    #[tokio::test]
    async fn remote_registry_register_lookup_remove() {
        let conn = "test-remote-registry-conn";
        let target = remote_target("pf-test-1", "127.0.0.1", 19000);
        register_remote_target(conn, 19000, target.clone()).await;

        assert_eq!(
            lookup_remote_target(conn, 19000, "127.0.0.1").await,
            Some(target.clone())
        );
        // 地址不完全一致时回退到同端口第一项
        assert_eq!(
            lookup_remote_target(conn, 19000, "0.0.0.0").await,
            Some(target.clone())
        );
        // 连接或端口不匹配
        assert_eq!(
            lookup_remote_target("test-remote-other-conn", 19000, "127.0.0.1").await,
            None
        );
        assert_eq!(lookup_remote_target(conn, 19001, "127.0.0.1").await, None);

        // 只有相同的 forward_id 才能移除
        assert_eq!(remove_remote_target(conn, 19000, "pf-other").await, None);
        assert_eq!(
            remove_remote_target(conn, 19000, "pf-test-1").await,
            Some(target)
        );
        assert_eq!(lookup_remote_target(conn, 19000, "127.0.0.1").await, None);
    }

    #[tokio::test]
    async fn remote_registry_prefers_matching_listen_address() {
        let conn = "test-remote-address-conn";
        register_remote_target(conn, 19001, remote_target("pf-test-a", "127.0.0.1", 19001)).await;
        register_remote_target(
            conn,
            19001,
            remote_target("pf-test-b", "192.168.1.5", 19001),
        )
        .await;

        let matched = lookup_remote_target(conn, 19001, "192.168.1.5")
            .await
            .unwrap();
        assert_eq!(matched.forward_id, "pf-test-b");
        let fallback = lookup_remote_target(conn, 19001, "10.0.0.1").await.unwrap();
        assert_eq!(fallback.forward_id, "pf-test-a");

        // 清理，避免影响其它测试
        let removed = take_remote_targets_for_connection(conn).await;
        assert_eq!(removed.len(), 2);
        assert_eq!(lookup_remote_target(conn, 19001, "127.0.0.1").await, None);
    }

    #[tokio::test]
    async fn remote_registry_take_for_connection_only_removes_match() {
        let conn = "test-remote-take-conn";
        let other = "test-remote-take-other";
        register_remote_target(conn, 19002, remote_target("pf-take-1", "127.0.0.1", 19002)).await;
        register_remote_target(conn, 19003, remote_target("pf-take-2", "127.0.0.1", 19003)).await;
        register_remote_target(other, 19002, remote_target("pf-take-3", "127.0.0.1", 19002)).await;

        let taken = take_remote_targets_for_connection(conn).await;
        assert_eq!(taken.len(), 2);
        assert_eq!(lookup_remote_target(conn, 19002, "127.0.0.1").await, None);
        assert_eq!(lookup_remote_target(conn, 19003, "127.0.0.1").await, None);
        assert!(lookup_remote_target(other, 19002, "127.0.0.1")
            .await
            .is_some());

        take_remote_targets_for_connection(other).await;
    }
}
