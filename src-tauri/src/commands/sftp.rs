use once_cell::sync::Lazy;
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::Emitter;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::io::SeekFrom;
use tokio::sync::RwLock;

fn validate_path(path: &str) -> Result<String, String> {
    let path = path.trim();

    if path.is_empty() {
        return Err("路径不能为空".to_string());
    }

    if path.contains('\0') {
        return Err("路径包含非法字符".to_string());
    }

    let normalized = path.replace('\\', "/");

    // ../ 才是穿越向量；~/ 指向用户 home（AI 助手高频用法），改写为相对路径交给
    // sftp-server 解析（OpenSSH sftp-server 以用户 home 为工作目录）
    let normalized = if normalized == "~" {
        ".".to_string()
    } else if let Some(rest) = normalized.strip_prefix("~/") {
        format!("./{rest}")
    } else {
        normalized
    };

    let suspicious_patterns = ["../", "/..", "//.."];
    for pattern in suspicious_patterns {
        if normalized.contains(pattern) {
            return Err("路径包含非法序列".to_string());
        }
    }

    let dangerous_starts = ["/etc/passwd", "/etc/shadow", "/root/.ssh"];
    for dangerous in dangerous_starts {
        if normalized.starts_with(dangerous) || normalized.starts_with(&format!("/{}", dangerous)) {
            return Err("禁止访问系统敏感目录".to_string());
        }
    }

    Ok(normalized)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    pub size: u64,
    pub modified: String,
    pub permissions: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct TransferResult {
    pub success: bool,
    pub bytes_transferred: u64,
    pub error: Option<String>,
    pub cancelled: bool,
}

pub struct SftpSessionState {
    pub session: Arc<SftpSession>,
}

static SFTP_SESSIONS: Lazy<RwLock<HashMap<String, SftpSessionState>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

static TRANSFER_CANCELLED: Lazy<RwLock<HashMap<String, bool>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

static TRANSFER_PAUSED: Lazy<RwLock<HashMap<String, bool>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

/// MCP 传输任务状态（后台任务 + 轮询模式）。
/// 大文件传输耗时数分钟，同步等完成会撞 agent host 的工具调用超时，
/// 因此 HTTP 端点立即返回 task_id，传输在后台跑，agent 轮询此表拿进度。
#[derive(Debug, Clone, Serialize)]
pub struct McpTransferStatus {
    pub kind: String, // upload / download / upload_folder / upload_sudo
    pub state: String, // running / done / failed
    pub transferred: u64,
    pub total: u64, // 已知时填充，未知为 0
    pub error: Option<String>,
    pub started_at: i64,
    pub updated_at: i64,
}

static MCP_TRANSFER_STATUS: Lazy<RwLock<HashMap<String, McpTransferStatus>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

pub async fn set_transfer_running(task_id: &str, kind: &str, total: u64) {
    let now = chrono::Utc::now().timestamp_millis();
    MCP_TRANSFER_STATUS.write().await.insert(
        task_id.to_string(),
        McpTransferStatus {
            kind: kind.to_string(),
            state: "running".to_string(),
            transferred: 0,
            total,
            error: None,
            started_at: now,
            updated_at: now,
        },
    );
}

pub async fn set_transfer_progress(task_id: &str, transferred: u64) {
    let mut status = MCP_TRANSFER_STATUS.write().await;
    if let Some(s) = status.get_mut(task_id) {
        s.transferred = transferred;
        s.updated_at = chrono::Utc::now().timestamp_millis();
    }
}

pub async fn finish_transfer(task_id: &str, ok: bool, error: Option<String>, transferred: u64) {
    let mut status = MCP_TRANSFER_STATUS.write().await;
    if let Some(s) = status.get_mut(task_id) {
        s.state = if ok { "done" } else { "failed" }.to_string();
        s.transferred = transferred;
        s.error = error;
        s.updated_at = chrono::Utc::now().timestamp_millis();
    }
}

pub async fn get_mcp_transfer_status(task_id: &str) -> Option<McpTransferStatus> {
    MCP_TRANSFER_STATUS.read().await.get(task_id).cloned()
}

async fn create_sftp_connection(
    connection: &super::ssh::SSHConnection,
) -> Result<Arc<SftpSession>, String> {
    use super::ssh::EstablishedSession;

    // 与终端连接走同一套主机密钥校验和认证。这里没法弹窗确认：默认新主机的密钥自动信任，
    // 用户也没打开「连接新主机前先确认」时，再被拦下只可能是密钥变了，换成看得懂的提示
    let EstablishedSession {
        handle,
        jumps: _,
    } = super::ssh::establish_session(connection, super::host_key::app_policy(), None, None)
            .await
            .map_err(|e| {
                format!(
                    "SFTP连接失败: {}",
                    super::host_key::describe(&e).unwrap_or(e)
                )
            })?;

    let channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("Failed to open SFTP channel: {}", e))?;

    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("Failed to request SFTP subsystem: {}", e))?;

    let sftp = SftpSession::new(channel.into_stream())
        .await
        .map_err(|e| format!("Failed to create SFTP session: {}", e))?;

    Ok(Arc::new(sftp))
}

/// 每个连接的 SFTP 建连锁：多请求（多智能体）并发首次访问同一连接时，
/// 只有一个请求真正建连，其余等它完成后直接用缓存。
/// 之前 read-miss 后无锁建连再 insert，后写覆盖先写，被覆盖的连接成为
/// 永不关闭的孤儿 sshd 会话。锁粒度到 connection：A 建连不阻塞 B 的缓存查询。
static SFTP_CONNECT_LOCKS: Lazy<tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    Lazy::new(|| tokio::sync::Mutex::new(HashMap::new()));

async fn get_sftp_session(connection_id: &str) -> Result<Arc<SftpSession>, String> {
    {
        let sessions = SFTP_SESSIONS.read().await;
        if let Some(state) = sessions.get(connection_id) {
            return Ok(state.session.clone());
        }
    }

    let connect_lock = {
        let mut locks = SFTP_CONNECT_LOCKS.lock().await;
        locks
            .entry(connection_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    let _guard = connect_lock.lock().await;

    // double-check：等锁期间可能已被首个请求建好
    {
        let sessions = SFTP_SESSIONS.read().await;
        if let Some(state) = sessions.get(connection_id) {
            return Ok(state.session.clone());
        }
    }

    let connection = {
        let ssh_sessions = super::ssh::SESSIONS.read().await;
        let ssh_session = ssh_sessions
            .get(connection_id)
            .ok_or("SSH session not found")?;
        ssh_session.connection.clone()
    };

    let sftp = create_sftp_connection(&connection).await?;

    SFTP_SESSIONS.write().await.insert(
        connection_id.to_string(),
        SftpSessionState {
            session: sftp.clone(),
        },
    );

    Ok(sftp)
}

#[tauri::command]
pub async fn list_directory(connection_id: String, path: String) -> Result<Vec<FileEntry>, String> {
    let path = validate_path(&path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    let entries = sftp
        .read_dir(&path)
        .await
        .map_err(|e| format!("Failed to read directory: {}", e))?;

    let mut result = Vec::new();
    for entry in entries {
        let metadata = entry.metadata();
        let is_dir = metadata.is_dir();

        let size = if is_dir {
            0
        } else {
            metadata.size.unwrap_or(0)
        };

        let modified = metadata
            .mtime
            .map(|t| {
                let datetime = chrono::DateTime::from_timestamp(t as i64, 0)
                    .unwrap_or_else(|| chrono::Utc::now());
                datetime.format("%Y-%m-%d %H:%M:%S").to_string()
            })
            .unwrap_or_else(|| "unknown".to_string());

        let permissions = metadata.permissions.map(|p| format!("{:o}", p));

        let file_name = entry.file_name();
        let full_path = if path.ends_with('/') {
            format!("{}{}", path, file_name)
        } else {
            format!("{}/{}", path, file_name)
        };

        result.push(FileEntry {
            name: file_name,
            path: full_path,
            is_directory: is_dir,
            size,
            modified,
            permissions,
        });
    }

    Ok(result)
}

#[tauri::command]
pub async fn create_file(
    connection_id: String,
    path: String,
    content: Option<String>,
) -> Result<bool, String> {
    let path = validate_path(&path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    use russh_sftp::protocol::OpenFlags;

    let mut file = sftp
        .open_with_flags(
            &path,
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
        )
        .await
        .map_err(|e| format!("Failed to create file: {}", e))?;

    if let Some(data) = content {
        file.write_all(data.as_bytes())
            .await
            .map_err(|e| format!("Failed to write content: {}", e))?;
        file.flush()
            .await
            .map_err(|e| format!("Failed to flush: {}", e))?;
    }

    file.shutdown()
        .await
        .map_err(|e| format!("Failed to close file: {}", e))?;

    Ok(true)
}

#[tauri::command]
pub async fn create_directory(connection_id: String, path: String) -> Result<bool, String> {
    let sftp = get_sftp_session(&connection_id).await?;

    sftp.create_dir(&path)
        .await
        .map_err(|e| format!("Failed to create directory: {}", e))?;

    Ok(true)
}

#[tauri::command]
pub async fn rename_file(
    connection_id: String,
    old_path: String,
    new_path: String,
) -> Result<bool, String> {
    let old_path = validate_path(&old_path)?;
    let new_path = validate_path(&new_path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    sftp.rename(&old_path, &new_path)
        .await
        .map_err(|e| format!("Failed to rename: {}", e))?;

    Ok(true)
}

/// 远程复制文件或目录（递归）。
/// SFTP 协议无原生 copy，需 read 源 + write 目标实现。
#[tauri::command]
pub async fn copy_path(
    connection_id: String,
    source_path: String,
    dest_path: String,
) -> Result<bool, String> {
    let source_path = validate_path(&source_path)?;
    let dest_path = validate_path(&dest_path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    copy_remote_recursive(&sftp, &source_path, &dest_path).await?;

    Ok(true)
}

/// 递归复制远程路径（文件或目录）。
/// 用 metadata 明确判断类型，避免依赖 read_dir 失败的隐式假设。
/// 防止 dest 位于 source 子树时无限递归。
async fn copy_remote_recursive(
    sftp: &Arc<SftpSession>,
    source: &str,
    dest: &str,
) -> Result<(), String> {
    use russh_sftp::protocol::OpenFlags;

    // 防止复制到自身或自身子目录（无限递归）
    let source_norm = source.trim_end_matches('/');
    let dest_norm = dest.trim_end_matches('/');
    if dest_norm == source_norm || dest_norm.starts_with(&format!("{}/", source_norm)) {
        return Err("目标路径不能是源路径或其子目录".to_string());
    }

    // 用 metadata 明确判断类型（read_dir 失败可能是因为不存在，不能等同于"是文件"）
    let metadata = sftp
        .metadata(source)
        .await
        .map_err(|e| format!("无法读取源路径信息 '{}': {}", source, e))?;

    if !metadata.is_dir() {
        // 文件：read 源 + write 目标
        let mut src_file = sftp
            .open_with_flags(source, OpenFlags::READ)
            .await
            .map_err(|e| format!("打开源文件失败: {}", e))?;
        let mut dest_file = sftp
            .open_with_flags(dest, OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE)
            .await
            .map_err(|e| format!("创建目标文件失败: {}", e))?;
        tokio::io::copy(&mut src_file, &mut dest_file)
            .await
            .map_err(|e| format!("复制文件内容失败: {}", e))?;
        src_file.shutdown().await.ok();
        dest_file.shutdown().await.ok();
        return Ok(());
    }

    // 目录：创建目标目录，递归复制子项
    sftp.create_dir(dest).await.ok();

    let entries = sftp
        .read_dir(source)
        .await
        .map_err(|e| format!("读取源目录失败: {}", e))?;

    for entry in entries {
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let src_sub = if source.ends_with('/') {
            format!("{}{}", source, name)
        } else {
            format!("{}/{}", source, name)
        };
        let dest_sub = if dest.ends_with('/') {
            format!("{}{}", dest, name)
        } else {
            format!("{}/{}", dest, name)
        };
        Box::pin(copy_remote_recursive(sftp, &src_sub, &dest_sub)).await?;
    }

    Ok(())
}

#[tauri::command]
pub async fn delete_file(connection_id: String, path: String) -> Result<bool, String> {
    let path = validate_path(&path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    sftp.remove_file(&path)
        .await
        .map_err(|e| format!("Failed to delete file: {}", e))?;

    Ok(true)
}

#[tauri::command]
pub async fn delete_directory(connection_id: String, path: String) -> Result<bool, String> {
    let path = validate_path(&path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    sftp.remove_dir(&path)
        .await
        .map_err(|e| format!("Failed to delete directory: {}", e))?;

    Ok(true)
}

#[tauri::command]
pub async fn chmod_file(connection_id: String, path: String, mode: i32) -> Result<bool, String> {
    let path = validate_path(&path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    use russh_sftp::protocol::FileAttributes;

    let metadata = FileAttributes {
        permissions: Some(mode as u32),
        ..Default::default()
    };

    sftp.set_metadata(&path, metadata)
        .await
        .map_err(|e| format!("Failed to change permissions: {}", e))?;

    Ok(true)
}

/// SFTP 的错误是不是「文件 / 目录不存在」。只有这一种能当成不存在：
/// 权限不足、连接断开、超时都属于「检查失败」。调用方据此决定要不要覆盖同名文件，
/// 把失败当成不存在就会不询问直接覆盖
fn is_no_such_file(err: &russh_sftp::client::error::Error) -> bool {
    match err {
        russh_sftp::client::error::Error::Status(status) => {
            matches!(status.status_code, russh_sftp::protocol::StatusCode::NoSuchFile)
        }
        _ => false,
    }
}

#[tauri::command]
pub async fn file_exists(connection_id: String, path: String) -> Result<bool, String> {
    let path = validate_path(&path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    match sftp.metadata(&path).await {
        Ok(_) => Ok(true),
        Err(err) if is_no_such_file(&err) => Ok(false),
        Err(err) => Err(format!("Failed to check if the file exists: {}", err)),
    }
}

/// 远程用户的 home 目录。SFTP 会话从 home 开始，canonicalize(".") 就是它的绝对路径；
/// 比 /home/<用户名> 的猜测可靠（root 是 /root，macOS 是 /Users/<用户名>，还可能被自定义）
#[tauri::command]
pub async fn get_remote_home_dir(connection_id: String) -> Result<String, String> {
    let sftp = get_sftp_session(&connection_id).await?;
    sftp.canonicalize(".")
        .await
        .map_err(|e| format!("Failed to resolve the remote home directory: {}", e))
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FileContent {
    pub content: String,
    pub size: u64,
    pub truncated: bool,
    pub encoding: String,
}

#[tauri::command]
pub async fn read_file_content(
    connection_id: String,
    path: String,
    max_size: Option<u64>,
) -> Result<FileContent, String> {
    let path = validate_path(&path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    let metadata = sftp
        .metadata(&path)
        .await
        .map_err(|e| format!("获取文件信息失败: {}", e))?;
    let file_size = metadata.size.unwrap_or(0);

    let max = max_size.unwrap_or(1024 * 1024);
    let truncated = file_size > max;

    let read_size = if truncated {
        max as usize
    } else {
        file_size as usize
    };
    let mut buffer = vec![0u8; read_size];
    let mut file = sftp
        .open(&path)
        .await
        .map_err(|e| format!("打开文件失败: {}", e))?;
    // 循环读满：单次 read 只返回一个 SFTP packet（约 32KB），
    // 只调一次会导致大于 32KB 的文件静默只返回开头一小段
    let mut bytes_read = 0usize;
    while bytes_read < read_size {
        let n = file
            .read(&mut buffer[bytes_read..])
            .await
            .map_err(|e| format!("读取文件失败: {}", e))?;
        if n == 0 {
            break;
        }
        bytes_read += n;
    }
    buffer.truncate(bytes_read);

    let (content, encoding) = if is_binary(&buffer) {
        (hex_encode(&buffer), "binary".to_string())
    } else {
        (
            String::from_utf8_lossy(&buffer).to_string(),
            "text".to_string(),
        )
    };

    Ok(FileContent {
        content,
        size: file_size,
        truncated,
        encoding,
    })
}

/// 常见 shell 的历史文件（相对用户 home）
const SHELL_HISTORY_FILES: [&str; 3] = [".zsh_history", ".bash_history", ".sh_history"];
/// 单个历史文件最多读取的字节数（只读末尾）
const MAX_HISTORY_BYTES: u64 = 512 * 1024;

#[derive(Debug, Serialize, Deserialize)]
pub struct ShellHistoryFile {
    /// 文件名，如 .bash_history
    pub name: String,
    /// 修改时间（Unix 秒），取不到为 None
    pub mtime: Option<u64>,
    /// 文件末尾的文本（非法 UTF-8 按有损转换）
    pub content: String,
    /// 文件超过读取上限，只取了末尾
    pub truncated: bool,
}

/// 读取服务器上的 shell 历史文件，供命令提示导入候选。
/// 历史文件按时间顺序追加、越靠后越新，所以超限时只读末尾。
/// 不存在的文件直接跳过（可能返回空列表）；SFTP 不可用等错误原样返回。
#[tauri::command]
pub async fn read_shell_history(connection_id: String) -> Result<Vec<ShellHistoryFile>, String> {
    let sftp = get_sftp_session(&connection_id).await?;
    let mut files = Vec::new();

    for name in SHELL_HISTORY_FILES {
        let path = format!("~/{name}");
        let Ok(path) = validate_path(&path) else {
            continue;
        };
        let Ok(metadata) = sftp.metadata(&path).await else {
            continue;
        };
        let size = metadata.size.unwrap_or(0);
        let start = size.saturating_sub(MAX_HISTORY_BYTES);
        let Ok(mut file) = sftp.open(&path).await else {
            continue;
        };
        if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
            continue;
        }

        let mut buffer = Vec::new();
        let mut chunk = vec![0u8; 32 * 1024];
        while buffer.len() as u64 <= MAX_HISTORY_BYTES {
            let n = match file.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            buffer.extend_from_slice(&chunk[..n]);
        }

        files.push(ShellHistoryFile {
            name: name.to_string(),
            mtime: metadata.mtime.map(|t| t as u64),
            content: String::from_utf8_lossy(&buffer).into_owned(),
            truncated: start > 0,
        });
    }

    Ok(files)
}

/// 按字符边界安全截断（避免按字节切在 UTF-8 多字节字符中间导致 panic）
pub fn truncate_chars(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn is_binary(data: &[u8]) -> bool {
    if data.is_empty() {
        return false;
    }
    let sample_len = std::cmp::min(data.len(), 8192);
    let sample = &data[..sample_len];
    let null_count = sample.iter().filter(|&&b| b == 0).count();
    null_count > sample_len / 10
}

fn hex_encode(data: &[u8]) -> String {
    // 一次预分配 + 查表，替代每字节一次 format!（1MB 文件省掉百万次堆分配）
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(data.len().saturating_mul(3));
    for (i, b) in data.iter().enumerate() {
        if i > 0 {
            s.push(' ');
        }
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

#[tauri::command]
pub async fn write_file_content(
    connection_id: String,
    path: String,
    content: String,
) -> Result<bool, String> {
    let path = validate_path(&path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    let mut file = sftp
        .create(&path)
        .await
        .map_err(|e| format!("创建文件失败: {}", e))?;

    file.write_all(content.as_bytes())
        .await
        .map_err(|e| format!("写入文件失败: {}", e))?;

    Ok(true)
}

// ============ 断点续传 ============
// 传输先写进 `<目标>.part`，传完才换成正式文件名；中途取消、出错或应用被杀，留下的是 .part。
// 重试时靠本地的一份标记判断能不能接着传：标记里记着开始传输那一刻源文件的大小和修改时间，
// 与现在的源文件一致才续传——源文件变了（重新打包、日志增长）就从头传。
// 大小和时间都取自同一台机器的前后两次读数，所以不受本机与服务器时钟不同步的影响。

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PartialMarker {
    source_size: u64,
    source_mtime: Option<u64>,
}

fn unix_seconds(meta: &std::fs::Metadata) -> Option<u64> {
    meta.modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs())
}

/// 能否从 `part_len` 处接着传。返回 Some(已传字节数)；None 表示要从头传。
/// `part_len == source_size` 也算能续传（接着读会是 0 字节，直接走到收尾改名）。
fn resume_offset(
    marker: Option<&PartialMarker>,
    source_size: u64,
    source_mtime: Option<u64>,
    part_len: u64,
) -> Option<u64> {
    let marker = marker?;
    if marker.source_size != source_size {
        return None;
    }
    // 两边都拿得到修改时间才比较；拿不到就只按大小判断
    if let (Some(recorded), Some(current)) = (marker.source_mtime, source_mtime) {
        if recorded != current {
            return None;
        }
    }
    if part_len == 0 || part_len > source_size {
        return None;
    }
    Some(part_len)
}

fn partial_marker_dir(app: &tauri::AppHandle) -> std::path::PathBuf {
    use tauri::Manager;
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("iterminal"))
        .join("transfer-partials")
}

fn partial_marker_path(app: &tauri::AppHandle, parts: &[&str]) -> std::path::PathBuf {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(parts.join("\u{1f}").as_bytes());
    partial_marker_dir(app).join(format!("{}.json", hex::encode(digest)))
}

fn read_partial_marker(app: &tauri::AppHandle, parts: &[&str]) -> Option<PartialMarker> {
    let raw = std::fs::read_to_string(partial_marker_path(app, parts)).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_partial_marker(app: &tauri::AppHandle, parts: &[&str], marker: &PartialMarker) {
    let path = partial_marker_path(app, parts);
    if std::fs::create_dir_all(path.parent().unwrap_or(std::path::Path::new("/"))).is_err() {
        return;
    }
    if let Ok(raw) = serde_json::to_string(marker) {
        let _ = std::fs::write(path, raw);
    }
}

fn remove_partial_marker(app: &tauri::AppHandle, parts: &[&str]) {
    let _ = std::fs::remove_file(partial_marker_path(app, parts));
}

/// 上传完成后把 `.part` 换成正式文件名。
/// 标准的 SFTP rename 在目标已存在时会失败（OpenSSH），所以先把旧文件挪开；
/// 新文件没就位时把旧文件还原，任何一步失败 `.part` 都原样保留。
async fn publish_remote_part(
    sftp: &Arc<SftpSession>,
    part_path: &str,
    remote_path: &str,
) -> Result<(), String> {
    let old_backup = format!("{remote_path}.iterminal-old");
    // 上次异常退出可能留下同名备份，先清掉，否则下面的 rename 会因为目标存在而失败
    let _ = sftp.remove_file(&old_backup).await;
    let moved_old = sftp.rename(remote_path, &old_backup).await.is_ok();
    match sftp.rename(part_path, remote_path).await {
        Ok(_) => {
            if moved_old {
                let _ = sftp.remove_file(&old_backup).await;
            }
            Ok(())
        }
        Err(e) => {
            if moved_old {
                let _ = sftp.rename(&old_backup, remote_path).await;
            }
            Err(format!(
                "文件已传完，但重命名为正式文件名失败: {}",
                e
            ))
        }
    }
}

fn progress_payload(transferred: u64, total: u64, paused: bool, resumed_from: Option<u64>) -> serde_json::Value {
    let mut payload = serde_json::json!({
        "transferred": transferred,
        "total": total,
        "percentage": if total > 0 { (transferred * 100 / total) as u8 } else { 0 },
        "paused": paused
    });
    if let Some(from) = resumed_from {
        payload["resumed_from"] = serde_json::json!(from);
    }
    payload
}

/// 放弃一次没传完的传输：删掉 `.part` 和对应的续传标记。返回是否删掉了文件。
#[tauri::command]
pub async fn discard_transfer_partial(
    transfer_type: String,
    connection_id: Option<String>,
    local_path: Option<String>,
    remote_path: Option<String>,
    app: tauri::AppHandle,
) -> Result<bool, String> {
    let connection_id = connection_id.unwrap_or_default();

    let removed = if transfer_type == "download" {
        let local_path = local_path.filter(|p| !p.is_empty()).ok_or("缺少本地路径")?;
        let part_path = format!("{local_path}.part");
        let removed = tokio::fs::remove_file(&part_path).await.is_ok();
        remove_partial_marker(
            &app,
            &["d", &connection_id, remote_path.as_deref().unwrap_or(""), &local_path],
        );
        removed
    } else {
        let remote_path = remote_path.filter(|p| !p.is_empty()).ok_or("缺少远程路径")?;
        let remote_path = validate_path(&remote_path)?;
        let part_path = format!("{remote_path}.part");
        let sftp = get_sftp_session(&connection_id).await?;
        let removed = sftp.remove_file(&part_path).await.is_ok();
        remove_partial_marker(
            &app,
            &["u", &connection_id, &remote_path, local_path.as_deref().unwrap_or("")],
        );
        removed
    };

    Ok(removed)
}

#[tauri::command]
pub async fn upload_file(
    connection_id: String,
    local_path: String,
    remote_path: String,
    task_id: String,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let remote_path = validate_path(&remote_path)?;
    let sftp = get_sftp_session(&connection_id).await?;
    let task_id_clone = task_id.clone();

    tokio::spawn(async move {
        use russh_sftp::protocol::OpenFlags;
        use tauri::Emitter;

        let mut local_file = match tokio::fs::File::open(&local_path).await {
            Ok(f) => f,
            Err(e) => {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("Failed to open local file: {}", e) }),
                );
                return;
            }
        };

        let local_meta = match local_file.metadata().await {
            Ok(m) => m,
            Err(e) => {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("Failed to get metadata: {}", e) }),
                );
                return;
            }
        };
        let total_size = local_meta.len();
        let local_mtime = unix_seconds(&local_meta);

        // 正式路径上已有的同名文件可能只是旧版本，不能当成「上次没传完的」，所以只认 .part
        let part_path = format!("{remote_path}.part");
        let marker_parts: [&str; 4] = ["u", &connection_id, &remote_path, &local_path];
        let part_len = sftp.metadata(&part_path).await.map(|a| a.len()).unwrap_or(0);
        let resume_from = resume_offset(
            read_partial_marker(&app, &marker_parts).as_ref(),
            total_size,
            local_mtime,
            part_len,
        )
        .unwrap_or(0);
        if resume_from == 0 {
            write_partial_marker(&app, &marker_parts, &PartialMarker {
                source_size: total_size,
                source_mtime: local_mtime,
            });
        }

        let mut remote_file = match sftp
            .open_with_flags(
                &part_path,
                if resume_from > 0 {
                    OpenFlags::CREATE | OpenFlags::WRITE
                } else {
                    OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE
                },
            )
            .await
        {
            Ok(f) => f,
            Err(e) => {
                let err_str = format!("Failed to create remote file: {}", e);
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({
                        "success": false,
                        "error": &err_str,
                        "permission_denied": is_permission_error(&err_str),
                    }),
                );
                return;
            }
        };

        if resume_from > 0
            && (remote_file.seek(SeekFrom::Start(resume_from)).await.is_err()
                || local_file.seek(SeekFrom::Start(resume_from)).await.is_err())
        {
            let _ = app.emit(
                &format!("transfer-complete-{}", task_id_clone),
                serde_json::json!({ "success": false, "error": "定位断点位置失败" }),
            );
            return;
        }

        let mut buffer = vec![0u8; 65536];
        let mut transferred: u64 = resume_from;
        let mut cancelled = false;
        let mut paused = false;
        let mut last_progress_update = std::time::Instant::now();

        if resume_from > 0 {
            let _ = app.emit(
                &format!("transfer-progress-{}", task_id_clone),
                progress_payload(resume_from, total_size, false, Some(resume_from)),
            );
        }

        loop {
            if TRANSFER_CANCELLED
                .read()
                .await
                .get(&task_id_clone)
                .copied()
                .unwrap_or(false)
            {
                cancelled = true;
                break;
            }

            if TRANSFER_PAUSED
                .read()
                .await
                .get(&task_id_clone)
                .copied()
                .unwrap_or(false)
            {
                if !paused {
                    paused = true;
                    let _ = app.emit(
                        &format!("transfer-paused-{}", task_id_clone),
                        serde_json::json!({ "paused": true }),
                    );
                }
                tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
                continue;
            }

            if paused {
                paused = false;
                let _ = app.emit(
                    &format!("transfer-resumed-{}", task_id_clone),
                    serde_json::json!({ "resumed": true }),
                );
            }

            let n = match local_file.read(&mut buffer).await {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) => {
                    let _ = app.emit(
                        &format!("transfer-complete-{}", task_id_clone),
                        serde_json::json!({ "success": false, "error": format!("Failed to read: {}", e) }),
                    );
                    return;
                }
            };

            if let Err(e) = remote_file.write_all(&buffer[..n]).await {
                let err_str = format!("Failed to write: {}", e);
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({
                        "success": false,
                        "error": &err_str,
                        "permission_denied": is_permission_error(&err_str),
                    }),
                );
                return;
            }

            transferred += n as u64;

            if last_progress_update.elapsed().as_millis() > 200 {
                let _ = app.emit(
                    &format!("transfer-progress-{}", task_id_clone),
                    serde_json::json!({
                        "transferred": transferred,
                        "total": total_size,
                        "percentage": if total_size > 0 { (transferred * 100 / total_size) as u8 } else { 0 },
                        "paused": paused
                    }),
                );
                last_progress_update = std::time::Instant::now();
            }
        }

        let _ = remote_file.flush().await;
        let _ = remote_file.shutdown().await;
        drop(remote_file);

        TRANSFER_CANCELLED.write().await.remove(&task_id_clone);
        TRANSFER_PAUSED.write().await.remove(&task_id_clone);

        // 取消：.part 和续传标记都留着，重试时从这里接着传
        if cancelled {
            let _ = app.emit(
                &format!("transfer-complete-{}", task_id_clone),
                serde_json::json!({
                    "success": false,
                    "bytes_transferred": transferred,
                    "cancelled": true,
                    "resumable": true,
                }),
            );
            return;
        }

        if let Err(e) = publish_remote_part(&sftp, &part_path, &remote_path).await {
            let _ = app.emit(
                &format!("transfer-complete-{}", task_id_clone),
                serde_json::json!({ "success": false, "error": e, "resumable": true }),
            );
            return;
        }
        remove_partial_marker(&app, &marker_parts);

        let _ = app.emit(
            &format!("transfer-complete-{}", task_id_clone),
            serde_json::json!({
                "success": true,
                "bytes_transferred": transferred,
                "cancelled": false
            }),
        );
    });

    Ok(task_id)
}

#[tauri::command]
pub async fn download_file(
    connection_id: String,
    remote_path: String,
    local_path: String,
    task_id: String,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let remote_path = validate_path(&remote_path)?;
    let sftp = get_sftp_session(&connection_id).await?;
    let task_id_clone = task_id.clone();

    tokio::spawn(async move {
        use russh_sftp::protocol::OpenFlags;
        use tauri::Emitter;

        let mut remote_file = match sftp.open_with_flags(&remote_path, OpenFlags::READ).await {
            Ok(f) => f,
            Err(e) => {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("Failed to open remote file: {}", e) }),
                );
                return;
            }
        };

        let remote_attrs = match remote_file.metadata().await {
            Ok(m) => m,
            Err(e) => {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("Failed to get metadata: {}", e) }),
                );
                return;
            }
        };
        let total_size = remote_attrs.len();
        let remote_mtime = remote_attrs.mtime.map(u64::from);

        let part_path = format!("{local_path}.part");
        let marker_parts: [&str; 4] = ["d", &connection_id, &remote_path, &local_path];
        let part_len = tokio::fs::metadata(&part_path).await.map(|m| m.len()).unwrap_or(0);
        let resume_from = resume_offset(
            read_partial_marker(&app, &marker_parts).as_ref(),
            total_size,
            remote_mtime,
            part_len,
        )
        .unwrap_or(0);
        if resume_from == 0 {
            write_partial_marker(&app, &marker_parts, &PartialMarker {
                source_size: total_size,
                source_mtime: remote_mtime,
            });
        }

        // 续传时接着 .part 往后写；从头传时新建
        let mut open_options = tokio::fs::OpenOptions::new();
        open_options.write(true).create(true);
        if resume_from > 0 {
            open_options.append(true);
        } else {
            open_options.truncate(true);
        }
        let mut local_file = match open_options.open(&part_path).await {
            Ok(f) => f,
            Err(e) => {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("Failed to create local file: {}", e) }),
                );
                return;
            }
        };

        if resume_from > 0 && remote_file.seek(SeekFrom::Start(resume_from)).await.is_err() {
            let _ = app.emit(
                &format!("transfer-complete-{}", task_id_clone),
                serde_json::json!({ "success": false, "error": "定位断点位置失败" }),
            );
            return;
        }

        let mut buffer = vec![0u8; 65536];
        let mut transferred: u64 = resume_from;
        let mut cancelled = false;
        let mut paused = false;
        let mut last_progress_update = std::time::Instant::now();

        if resume_from > 0 {
            let _ = app.emit(
                &format!("transfer-progress-{}", task_id_clone),
                progress_payload(resume_from, total_size, false, Some(resume_from)),
            );
        }

        loop {
            if TRANSFER_CANCELLED
                .read()
                .await
                .get(&task_id_clone)
                .copied()
                .unwrap_or(false)
            {
                cancelled = true;
                break;
            }

            if TRANSFER_PAUSED
                .read()
                .await
                .get(&task_id_clone)
                .copied()
                .unwrap_or(false)
            {
                if !paused {
                    paused = true;
                    let _ = app.emit(
                        &format!("transfer-paused-{}", task_id_clone),
                        serde_json::json!({ "paused": true }),
                    );
                }
                tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
                continue;
            }

            if paused {
                paused = false;
                let _ = app.emit(
                    &format!("transfer-resumed-{}", task_id_clone),
                    serde_json::json!({ "resumed": true }),
                );
            }

            let n = match remote_file.read(&mut buffer).await {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) => {
                    let _ = app.emit(
                        &format!("transfer-complete-{}", task_id_clone),
                        serde_json::json!({ "success": false, "error": format!("Failed to read: {}", e) }),
                    );
                    return;
                }
            };

            if let Err(e) = local_file.write_all(&buffer[..n]).await {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("Failed to write: {}", e) }),
                );
                return;
            }

            transferred += n as u64;

            if last_progress_update.elapsed().as_millis() > 200 {
                let _ = app.emit(
                    &format!("transfer-progress-{}", task_id_clone),
                    serde_json::json!({
                        "transferred": transferred,
                        "total": total_size,
                        "percentage": if total_size > 0 { (transferred * 100 / total_size) as u8 } else { 0 },
                        "paused": paused
                    }),
                );
                last_progress_update = std::time::Instant::now();
            }
        }

        let _ = local_file.flush().await;
        let _ = remote_file.shutdown().await;
        drop(local_file);

        TRANSFER_CANCELLED.write().await.remove(&task_id_clone);
        TRANSFER_PAUSED.write().await.remove(&task_id_clone);

        // 取消：.part 和续传标记都留着，重试时从这里接着传
        if cancelled {
            let _ = app.emit(
                &format!("transfer-complete-{}", task_id_clone),
                serde_json::json!({
                    "success": false,
                    "bytes_transferred": transferred,
                    "cancelled": true,
                    "resumable": true,
                }),
            );
            return;
        }

        // 下完才换成正式文件名。Windows 上 rename 不能覆盖已有文件，先删掉旧的；
        // 这一步之后即使改名失败，完整的数据仍在 .part 里，重试会直接走到这里
        let _ = tokio::fs::remove_file(&local_path).await;
        if let Err(e) = tokio::fs::rename(&part_path, &local_path).await {
            let _ = app.emit(
                &format!("transfer-complete-{}", task_id_clone),
                serde_json::json!({
                    "success": false,
                    "error": format!("下载完成，但重命名为正式文件名失败: {}", e),
                    "resumable": true,
                }),
            );
            return;
        }
        remove_partial_marker(&app, &marker_parts);

        let _ = app.emit(
            &format!("transfer-complete-{}", task_id_clone),
            serde_json::json!({
                "success": true,
                "bytes_transferred": transferred,
                "cancelled": false
            }),
        );
    });

    Ok(task_id)
}

/// 递归统计远程目录的文件数和总大小。
/// 路径不存在或无权限时返回错误（避免静默下载 0 文件误导用户）。
async fn count_remote_recursive(
    sftp: &Arc<SftpSession>,
    remote: &str,
) -> Result<(u64, u64), String> {
    let mut count = 0u64;
    let mut size = 0u64;
    let entries = sftp
        .read_dir(remote)
        .await
        .map_err(|e| format!("Failed to read remote directory '{}': {}", remote, e))?;
    for entry in entries {
        let metadata = entry.metadata();
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let child_path = if remote.ends_with('/') {
            format!("{}{}", remote, name)
        } else {
            format!("{}/{}", remote, name)
        };
        if metadata.is_dir() {
            let (c, s) = Box::pin(count_remote_recursive(sftp, &child_path))
                .await?;
            count += c;
            size += s;
        } else {
            count += 1;
            size += metadata.size.unwrap_or(0);
        }
    }
    Ok((count, size))
}

/// 下载整个远程文件夹到本地（递归），带进度、暂停、取消
#[tauri::command]
pub async fn download_folder(
    connection_id: String,
    remote_path: String,
    local_path: String,
    task_id: String,
    app: tauri::AppHandle,
) -> Result<TransferResult, String> {
    let remote_path = validate_path(&remote_path)?;
    let sftp = get_sftp_session(&connection_id).await?;
    let task_id_clone = task_id.clone();
    let app_clone = app.clone();

    // 先递归统计总数与总大小（用于进度条）。失败时立即通知前端，不进入 spawn。
    let (total_files, total_size) = match count_remote_recursive(&sftp, &remote_path).await {
        Ok(v) => v,
        Err(e) => {
            let _ = app.emit(
                &format!("transfer-complete-{}", task_id_clone),
                serde_json::json!({ "success": false, "error": e, "cancelled": false }),
            );
            return Ok(TransferResult {
                success: false,
                bytes_transferred: 0,
                error: Some(e),
                cancelled: false,
            });
        }
    };

    let _ = app.emit(
        &format!("transfer-progress-{}", task_id_clone),
        serde_json::json!({
            "transferred": 0,
            "total": total_size,
            "totalFiles": total_files,
            "completedFiles": 0,
            "percentage": 0
        }),
    );

    tokio::spawn(async move {
        use russh_sftp::protocol::OpenFlags;
        use tauri::Emitter;

        let mut completed_files = 0u64;
        let mut transferred = 0u64;
        let mut cancelled = false;
        let mut last_progress_update = std::time::Instant::now();

        fn download_dir_recursive<'a>(
            sftp: &'a Arc<SftpSession>,
            remote: &'a str,
            local: &'a std::path::Path,
            transferred: &'a mut u64,
            completed_files: &'a mut u64,
            total_files: u64,
            total_size: u64,
            task_id: &'a str,
            app: &'a tauri::AppHandle,
            last_progress_update: &'a mut std::time::Instant,
            cancelled: &'a mut bool,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
            Box::pin(async move {
                if TRANSFER_CANCELLED
                    .read()
                    .await
                    .get(task_id)
                    .copied()
                    .unwrap_or(false)
                {
                    *cancelled = true;
                    return Ok(());
                }

                // 创建本地目录
                tokio::fs::create_dir_all(local)
                    .await
                    .map_err(|e| format!("Failed to create local directory: {}", e))?;

                let entries = sftp
                    .read_dir(remote)
                    .await
                    .map_err(|e| format!("Failed to read remote directory: {}", e))?;

                for entry in entries {
                    if *cancelled
                        || TRANSFER_CANCELLED
                            .read()
                            .await
                            .get(task_id)
                            .copied()
                            .unwrap_or(false)
                    {
                        *cancelled = true;
                        break;
                    }

                    // 暂停处理
                    loop {
                        if TRANSFER_PAUSED
                            .read()
                            .await
                            .get(task_id)
                            .copied()
                            .unwrap_or(false)
                        {
                            tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
                        } else {
                            break;
                        }
                    }

                    let name = entry.file_name();
                    if name == "." || name == ".." {
                        continue;
                    }
                    let remote_sub = if remote.ends_with('/') {
                        format!("{}{}", remote, name)
                    } else {
                        format!("{}/{}", remote, name)
                    };
                    let local_sub = local.join(&name);

                    let metadata = entry.metadata();
                    if metadata.is_dir() {
                        download_dir_recursive(
                            sftp,
                            &remote_sub,
                            &local_sub,
                            transferred,
                            completed_files,
                            total_files,
                            total_size,
                            task_id,
                            app,
                            last_progress_update,
                            cancelled,
                        )
                        .await?;
                    } else {
                        let mut remote_file = sftp
                            .open_with_flags(&remote_sub, OpenFlags::READ)
                            .await
                            .map_err(|e| format!("Failed to open remote file: {}", e))?;

                        let file_size = metadata.size.unwrap_or(0);

                        let mut local_file = tokio::fs::File::create(&local_sub)
                            .await
                            .map_err(|e| format!("Failed to create local file: {}", e))?;

                        tokio::io::copy(&mut remote_file, &mut local_file)
                            .await
                            .map_err(|e| format!("Failed to copy file: {}", e))?;

                        remote_file.shutdown().await.ok();

                        *transferred += file_size;
                        *completed_files += 1;

                        if last_progress_update.elapsed().as_millis() > 200 {
                            let _ = app.emit(
                                &format!("transfer-progress-{}", task_id),
                                serde_json::json!({
                                    "transferred": *transferred,
                                    "total": total_size,
                                    "totalFiles": total_files,
                                    "completedFiles": *completed_files,
                                    "percentage": if total_size > 0 { (*transferred * 100 / total_size) as u8 } else { 0 }
                                }),
                            );
                            *last_progress_update = std::time::Instant::now();
                        }
                    }
                }

                Ok(())
            })
        }

        let result = download_dir_recursive(
            &sftp,
            &remote_path,
            std::path::Path::new(&local_path),
            &mut transferred,
            &mut completed_files,
            total_files,
            total_size,
            &task_id_clone,
            &app_clone,
            &mut last_progress_update,
            &mut cancelled,
        )
        .await;

        TRANSFER_CANCELLED.write().await.remove(&task_id_clone);
        TRANSFER_PAUSED.write().await.remove(&task_id_clone);

        let _ = app_clone.emit(
            &format!("transfer-complete-{}", task_id_clone),
            serde_json::json!({
                "success": result.is_ok() && !cancelled,
                "bytes_transferred": transferred,
                "cancelled": cancelled,
                "error": result.err().map(|e| e.to_string())
            }),
        );
    });

    Ok(TransferResult {
        success: true,
        bytes_transferred: 0,
        error: None,
        cancelled: false,
    })
}

#[tauri::command]
pub async fn upload_folder(
    connection_id: String,
    local_path: String,
    remote_path: String,
    task_id: String,
    app: tauri::AppHandle,
) -> Result<TransferResult, String> {
    let sftp = get_sftp_session(&connection_id).await?;
    let task_id_clone = task_id.clone();
    let app_clone = app.clone();

    fn count_files_and_size(local: &std::path::Path) -> (u64, u64) {
        let mut count = 0u64;
        let mut size = 0u64;
        if let Ok(entries) = std::fs::read_dir(local) {
            for entry in entries.flatten() {
                if let Ok(file_type) = entry.file_type() {
                    if file_type.is_dir() {
                        let (sub_count, sub_size) = count_files_and_size(&entry.path());
                        count += sub_count;
                        size += sub_size;
                    } else {
                        count += 1;
                        if let Ok(metadata) = entry.metadata() {
                            size += metadata.len();
                        }
                    }
                }
            }
        }
        (count, size)
    }

    let local = std::path::Path::new(&local_path);
    let (total_files, total_size) = count_files_and_size(local);

    let _ = app.emit(
        &format!("transfer-progress-{}", task_id_clone),
        serde_json::json!({
            "transferred": 0,
            "total": total_size,
            "totalFiles": total_files,
            "completedFiles": 0,
            "percentage": 0
        }),
    );

    tokio::spawn(async move {
        use tauri::Emitter;

        let mut completed_files = 0u64;
        let mut transferred = 0u64;
        let mut cancelled = false;
        let mut last_progress_update = std::time::Instant::now();

        fn copy_dir_recursive<'a>(
            sftp: &'a Arc<SftpSession>,
            local: &'a std::path::Path,
            remote: &'a str,
            transferred: &'a mut u64,
            completed_files: &'a mut u64,
            total_files: u64,
            total_size: u64,
            task_id: &'a str,
            app: &'a tauri::AppHandle,
            last_progress_update: &'a mut std::time::Instant,
            cancelled: &'a mut bool,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>>
        {
            Box::pin(async move {
                if TRANSFER_CANCELLED
                    .read()
                    .await
                    .get(task_id)
                    .copied()
                    .unwrap_or(false)
                {
                    *cancelled = true;
                    return Ok(());
                }

                sftp.create_dir(remote).await.ok();

                let mut entries = tokio::fs::read_dir(local)
                    .await
                    .map_err(|e| format!("Failed to read directory: {}", e))?;

                while let Some(entry) = entries
                    .next_entry()
                    .await
                    .map_err(|e| format!("Failed to read entry: {}", e))?
                {
                    if *cancelled {
                        break;
                    }

                    let name = entry.file_name().to_string_lossy().to_string();
                    let local_sub = entry.path();
                    let remote_sub = format!("{}/{}", remote, name);

                    if entry
                        .file_type()
                        .await
                        .map_err(|e| format!("Failed to get file type: {}", e))?
                        .is_dir()
                    {
                        copy_dir_recursive(
                            sftp,
                            &local_sub,
                            &remote_sub,
                            transferred,
                            completed_files,
                            total_files,
                            total_size,
                            task_id,
                            app,
                            last_progress_update,
                            cancelled,
                        )
                        .await?;
                    } else {
                        use russh_sftp::protocol::OpenFlags;
                        let mut local_file = tokio::fs::File::open(&local_sub)
                            .await
                            .map_err(|e| format!("Failed to open local file: {}", e))?;

                        let file_size = local_file.metadata().await.map(|m| m.len()).unwrap_or(0);

                        let mut remote_file = sftp
                            .open_with_flags(
                                &remote_sub,
                                OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
                            )
                            .await
                            .map_err(|e| format!("Failed to create remote file: {}", e))?;

                        tokio::io::copy(&mut local_file, &mut remote_file)
                            .await
                            .map_err(|e| format!("Failed to copy file: {}", e))?;

                        remote_file.shutdown().await.ok();

                        *transferred += file_size;
                        *completed_files += 1;

                        if last_progress_update.elapsed().as_millis() > 200 {
                            let _ = app.emit(
                                &format!("transfer-progress-{}", task_id),
                                serde_json::json!({
                                    "transferred": *transferred,
                                    "total": total_size,
                                    "totalFiles": total_files,
                                    "completedFiles": *completed_files,
                                    "percentage": if total_size > 0 { (*transferred * 100 / total_size) as u8 } else { 0 }
                                }),
                            );
                            *last_progress_update = std::time::Instant::now();
                        }
                    }
                }

                Ok(())
            })
        }

        let result = copy_dir_recursive(
            &sftp,
            std::path::Path::new(&local_path),
            &remote_path,
            &mut transferred,
            &mut completed_files,
            total_files,
            total_size,
            &task_id_clone,
            &app_clone,
            &mut last_progress_update,
            &mut cancelled,
        )
        .await;

        TRANSFER_CANCELLED.write().await.remove(&task_id_clone);

        let _ = app_clone.emit(
            &format!("transfer-complete-{}", task_id_clone),
            serde_json::json!({
                "success": result.is_ok() && !cancelled,
                "bytes_transferred": transferred,
                "cancelled": cancelled,
                "error": result.err().map(|e| e.to_string())
            }),
        );
    });

    Ok(TransferResult {
        success: true,
        bytes_transferred: 0,
        error: None,
        cancelled: false,
    })
}

#[tauri::command]
pub async fn compress_file(
    connection_id: String,
    source_path: String,
    output_path: String,
) -> Result<bool, String> {
    let handle = {
        let sessions = super::ssh::SESSIONS.read().await;
        sessions
            .get(&connection_id)
            .ok_or("SSH session not found")?
            .handle
            .clone()
    };
    let mut channel = super::ssh::open_channel_session(&handle).await?;

    let command = build_compress_command(&source_path, &output_path);
    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("Failed to execute command: {}", e))?;

    let mut output = Vec::new();
    let mut exit_status: u32 = 0;
    while let Some(msg) = channel.wait().await {
        match msg {
            russh::ChannelMsg::Data { data } => output.extend_from_slice(&data),
            russh::ChannelMsg::ExtendedData { data, ext } => {
                if ext == 1 {
                    output.extend_from_slice(&data);
                }
            }
            russh::ChannelMsg::ExitStatus {
                exit_status: status,
            } => {
                exit_status = status;
            }
            russh::ChannelMsg::Eof => break,
            _ => {}
        }
    }

    if exit_status != 0 {
        let error_msg = String::from_utf8_lossy(&output).to_string();
        return Err(format!(
            "压缩失败 (exit code {}): {}",
            exit_status, error_msg
        ));
    }

    Ok(true)
}

/// 远程压缩命令。所有路径都经过 shell_quote，`--` 防止以 - 开头的路径被当成 tar 选项。
fn build_compress_command(source_path: &str, output_path: &str) -> String {
    format!(
        "tar -czf {} -- {}",
        shell_quote(output_path),
        shell_quote(source_path)
    )
}

/// 解压后的目标文件路径：`<target_dir>/<输出文件名>`。
fn extract_dest_path(target_dir: &str, output_name: &str) -> String {
    format!("{}/{}", target_dir.trim_end_matches('/'), output_name)
}

/// 远程解压命令。路径/输出文件名全部 shell_quote，不做未转义的字符串拼接。
fn build_extract_command(file_path: &str, target_dir: &str) -> Result<String, String> {
    let q_dir = shell_quote(target_dir);
    let q_file = shell_quote(file_path);
    let mkdir = format!("mkdir -p -- {}", q_dir);

    let command = if file_path.ends_with(".tar.gz") || file_path.ends_with(".tgz") {
        format!("{} && tar -xzf {} -C {}", mkdir, q_file, q_dir)
    } else if file_path.ends_with(".tar.bz2") || file_path.ends_with(".tbz2") {
        format!("{} && tar -xjf {} -C {}", mkdir, q_file, q_dir)
    } else if file_path.ends_with(".tar.xz") || file_path.ends_with(".txz") {
        format!("{} && tar -xJf {} -C {}", mkdir, q_file, q_dir)
    } else if file_path.ends_with(".tar") {
        format!("{} && tar -xf {} -C {}", mkdir, q_file, q_dir)
    } else if file_path.ends_with(".zip") {
        format!("{} && unzip -o {} -d {}", mkdir, q_file, q_dir)
    } else if file_path.ends_with(".gz") {
        let output_file = file_path.trim_end_matches(".gz");
        let output_name = output_file.rsplit('/').next().unwrap_or("file");
        format!(
            "{} && gunzip -c {} > {}",
            mkdir,
            q_file,
            shell_quote(&extract_dest_path(target_dir, output_name))
        )
    } else if file_path.ends_with(".bz2") {
        let output_file = file_path.trim_end_matches(".bz2");
        let output_name = output_file.rsplit('/').next().unwrap_or("file");
        format!(
            "{} && bunzip2 -c {} > {}",
            mkdir,
            q_file,
            shell_quote(&extract_dest_path(target_dir, output_name))
        )
    } else if file_path.ends_with(".xz") {
        let output_file = file_path.trim_end_matches(".xz");
        let output_name = output_file.rsplit('/').next().unwrap_or("file");
        format!(
            "{} && xz -dc {} > {}",
            mkdir,
            q_file,
            shell_quote(&extract_dest_path(target_dir, output_name))
        )
    } else {
        return Err("不支持的压缩格式".to_string());
    };

    Ok(command)
}

#[tauri::command]
pub async fn extract_file(
    connection_id: String,
    file_path: String,
    target_dir: String,
) -> Result<bool, String> {
    let handle = {
        let sessions = super::ssh::SESSIONS.read().await;
        sessions
            .get(&connection_id)
            .ok_or("SSH session not found")?
            .handle
            .clone()
    };
    let mut channel = super::ssh::open_channel_session(&handle).await?;

    let command = build_extract_command(&file_path, &target_dir)?;

    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("Failed to execute command: {}", e))?;

    let mut output = Vec::new();
    let mut exit_status: u32 = 0;
    while let Some(msg) = channel.wait().await {
        match msg {
            russh::ChannelMsg::Data { data } => output.extend_from_slice(&data),
            russh::ChannelMsg::ExtendedData { data, ext } => {
                if ext == 1 {
                    output.extend_from_slice(&data);
                }
            }
            russh::ChannelMsg::ExitStatus {
                exit_status: status,
            } => {
                exit_status = status;
            }
            russh::ChannelMsg::Eof => break,
            _ => {}
        }
    }

    if exit_status != 0 {
        let error_msg = String::from_utf8_lossy(&output).to_string();
        return Err(format!(
            "解压失败 (exit code {}): {}",
            exit_status, error_msg
        ));
    }

    Ok(true)
}

#[tauri::command]
pub async fn open_folder(path: String) -> Result<bool, String> {
    let _ = std::process::Command::new("open").arg(&path).status();
    Ok(true)
}

#[tauri::command]
pub async fn open_file_location(path: String) -> Result<bool, String> {
    let parent = std::path::Path::new(&path)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(path);
    let _ = std::process::Command::new("open").arg(&parent).status();
    Ok(true)
}

async fn ensure_remote_directory(
    sftp: &russh_sftp::client::SftpSession,
    path: &str,
) -> Result<(), String> {
    if path.is_empty() || path == "/" {
        return Ok(());
    }

    let mut current = String::new();
    for part in path.split('/') {
        if part.is_empty() {
            continue;
        }
        current.push('/');
        current.push_str(part);

        match sftp.create_dir(&current).await {
            Ok(_) => {}
            Err(e) => {
                if !e.to_string().contains("exists") && !e.to_string().contains("Failure") {
                    return Err(format!("创建目录失败: {}", e));
                }
            }
        }
    }
    Ok(())
}

pub async fn upload_file_sync(
    connection_id: String,
    task_id: String,
    local_path: String,
    remote_path: String,
) -> Result<u64, String> {
    let sftp = get_sftp_session(&connection_id).await?;

    let mut local_file = tokio::fs::File::open(&local_path)
        .await
        .map_err(|e| format!("无法打开本地文件: {}", e))?;

    let metadata = local_file
        .metadata()
        .await
        .map_err(|e| format!("无法获取文件信息: {}", e))?;
    let total_size = metadata.len();
    set_transfer_running(&task_id, "upload", total_size).await;

    let remote_parent = remote_path
        .rfind('/')
        .map(|i| &remote_path[..i])
        .unwrap_or("/");
    ensure_remote_directory(&sftp, remote_parent).await?;

    use russh_sftp::protocol::OpenFlags;
    let mut remote_file = sftp
        .open_with_flags(&remote_path, OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE)
        .await
        .map_err(|e| format!("无法创建远程文件: {}", e))?;

    let mut buffer = vec![0u8; 65536];
    let mut transferred: u64 = 0;

    loop {
        if TRANSFER_CANCELLED.read().await.contains_key(&task_id) {
            return Err("传输已取消".to_string());
        }

        while TRANSFER_PAUSED.read().await.contains_key(&task_id) {
            tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        }

        let n = local_file
            .read(&mut buffer)
            .await
            .map_err(|e| format!("读取失败: {}", e))?;

        if n == 0 {
            break;
        }

        remote_file
            .write_all(&buffer[..n])
            .await
            .map_err(|e| format!("写入失败: {}", e))?;

        transferred += n as u64;
        set_transfer_progress(&task_id, transferred).await;
    }

    Ok(transferred)
}

/// 单引号转义：把路径安全地包进 shell 单引号。
/// 单引号内的单引号用 '\'' 结束当前引号、转义单引号、再重新开引号。
pub(crate) fn shell_quote(s: &str) -> String {
    let escaped = s.replace('\'', "'\\''");
    format!("'{}'", escaped)
}

/// 判断 SFTP 错误是否为权限不足（供前端弹窗 sudo 询问用）
pub fn is_permission_error(err: &str) -> bool {
    let e = err.to_lowercase();
    e.contains("permission denied")
        || e.contains("denied")
        || e.contains("failure (ssh_fx")
        || e.contains("failure (bad")
}

/// sudo 旁路上传（同步版，MCP/Tauri 共用核心）：
/// 1. sftp 上传到 /tmp/iterminal_<ts>_<filename>
/// 2. sudo mv 临时文件到目标路径（密码通过 stdin 喂入 sudo -S）
/// 3. 清理临时文件
pub async fn upload_file_sudo_sync(
    connection_id: String,
    local_path: String,
    remote_path: String,
) -> Result<u64, String> {
    let remote_path = validate_path(&remote_path)?;
    let sftp = get_sftp_session(&connection_id).await?;

    // 1. 打开本地文件
    let mut local_file = tokio::fs::File::open(&local_path)
        .await
        .map_err(|e| format!("无法打开本地文件: {}", e))?;

    // 2. 生成临时路径 /tmp/iterminal_<ts>_<filename>
    let filename = local_path
        .rsplit('/')
        .next()
        .unwrap_or("upload");
    let timestamp = chrono::Utc::now().timestamp_millis();
    let tmp_path = format!("/tmp/iterminal_{}_{}", timestamp, filename);

    // 3. sftp 上传到临时路径（/tmp 当前用户可写）
    // 注意：必须用 CREATE|TRUNCATE|WRITE，sftp.open() 默认是 READ only！
    use russh_sftp::protocol::OpenFlags;
    let mut remote_file = sftp
        .open_with_flags(&tmp_path, OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE)
        .await
        .map_err(|e| format!("无法创建临时文件 {}: {}", tmp_path, e))?;

    let mut buffer = vec![0u8; 65536];
    let mut transferred: u64 = 0;
    loop {
        let n = local_file
            .read(&mut buffer)
            .await
            .map_err(|e| format!("读取失败: {}", e))?;
        if n == 0 {
            break;
        }
        remote_file
            .write_all(&buffer[..n])
            .await
            .map_err(|e| format!("写入临时文件失败: {}", e))?;
        transferred += n as u64;
    }
    // 显式关闭 remote_file，确保 flush 到磁盘
    drop(remote_file);

    // 4. sudo mv 临时文件到目标路径
    // 从主 session 拿密码（sudo -S 通过 stdin 喂入）
    let password = {
        let sessions = super::ssh::SESSIONS.read().await;
        sessions
            .get(&connection_id)
            .and_then(|s| s.connection.password.clone())
    };

    let mv_cmd = format!(
        "mv -- {} {}",
        shell_quote(&tmp_path),
        shell_quote(&remote_path)
    );

    let sudo_result = if let Some(pwd) = password {
        // 有密码：sudo -S 通过 stdin 喂密码
        let full_cmd = format!("sudo -S sh -c {}", shell_quote(&mv_cmd));
        super::ssh::execute_command_with_input(
            connection_id.clone(),
            full_cmd,
            Some(format!("{}\n", pwd)),
        )
        .await
    } else {
        // 无密码：尝试 sudo -n（NOPASSWD 免密）
        let full_cmd = format!("sudo -n sh -c {}", shell_quote(&mv_cmd));
        super::ssh::execute_command_with_input(connection_id.clone(), full_cmd, None).await
    };

    // 5. 无论 mv 成功失败都清理临时文件（当前用户对 /tmp 有权，不需 sudo）
    let cleanup_cmd = format!("rm -f {}", shell_quote(&tmp_path));
    let _ = super::ssh::execute_command(connection_id, cleanup_cmd).await;

    match sudo_result {
        Ok(cmd_result) if cmd_result.success => Ok(transferred),
        Ok(cmd_result) => {
            let err = cmd_result
                .error
                .unwrap_or_else(|| "sudo 执行失败（未知原因）".to_string());
            // 过滤掉 sudo 密码提示噪声
            let clean_err = err
                .lines()
                .filter(|l| !l.contains("password for") && !l.contains("[sudo]"))
                .collect::<Vec<_>>()
                .join("\n");
            Err(if clean_err.is_empty() {
                "sudo 提权失败，密码错误或用户不在 sudoers".to_string()
            } else {
                format!("sudo 提权失败: {}", clean_err)
            })
        }
        Err(e) => Err(format!("sudo 提权失败: {}", e)),
    }
}

/// sudo 旁路上传（Tauri 命令版，发 progress/complete 事件）。
/// 流程：sftp 上传 /tmp（带进度）→ sudo mv 到目标 → 清理临时文件。
#[tauri::command]
pub async fn upload_file_sudo(
    connection_id: String,
    local_path: String,
    remote_path: String,
    task_id: String,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let remote_path = validate_path(&remote_path)?;
    let sftp = get_sftp_session(&connection_id).await?;
    let task_id_clone = task_id.clone();

    tokio::spawn(async move {
        use tauri::Emitter;

        // 1. 打开本地文件
        let mut local_file = match tokio::fs::File::open(&local_path).await {
            Ok(f) => f,
            Err(e) => {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("Failed to open local file: {}", e) }),
                );
                return;
            }
        };

        let total_size = match local_file.metadata().await {
            Ok(m) => m.len(),
            Err(e) => {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("Failed to get metadata: {}", e) }),
                );
                return;
            }
        };

        // 2. 生成临时路径
        let filename = local_path.rsplit('/').next().unwrap_or("upload");
        let timestamp = chrono::Utc::now().timestamp_millis();
        let tmp_path = format!("/tmp/iterminal_{}_{}", timestamp, filename);

        // 3. sftp 上传到 /tmp（带进度）。必须用 CREATE|TRUNCATE|WRITE。
        use russh_sftp::protocol::OpenFlags;
        let mut remote_file = match sftp
            .open_with_flags(&tmp_path, OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE)
            .await
        {
            Ok(f) => f,
            Err(e) => {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("无法创建临时文件: {}", e) }),
                );
                return;
            }
        };

        let mut buffer = vec![0u8; 65536];
        let mut transferred: u64 = 0;
        let mut last_progress = std::time::Instant::now();
        let mut upload_failed = false;

        loop {
            let n = match local_file.read(&mut buffer).await {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) => {
                    let _ = app.emit(
                        &format!("transfer-complete-{}", task_id_clone),
                        serde_json::json!({ "success": false, "error": format!("读取失败: {}", e) }),
                    );
                    upload_failed = true;
                    break;
                }
            };

            if let Err(e) = remote_file.write_all(&buffer[..n]).await {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("写入临时文件失败: {}", e) }),
                );
                upload_failed = true;
                break;
            }

            transferred += n as u64;

            // 每 200ms 发一次进度
            if last_progress.elapsed() >= std::time::Duration::from_millis(200) {
                let _ = app.emit(
                    &format!("transfer-progress-{}", task_id_clone),
                    serde_json::json!({ "transferred": transferred, "total": total_size }),
                );
                last_progress = std::time::Instant::now();
            }
        }
        drop(remote_file);

        if upload_failed {
            // 清理临时文件
            let cleanup = format!("rm -f {}", shell_quote(&tmp_path));
            let _ = super::ssh::execute_command(connection_id.clone(), cleanup).await;
            return;
        }

        // 发送 100% 进度
        let _ = app.emit(
            &format!("transfer-progress-{}", task_id_clone),
            serde_json::json!({ "transferred": total_size, "total": total_size }),
        );

        // 4. sudo mv 临时文件到目标
        let password = {
            let sessions = super::ssh::SESSIONS.read().await;
            sessions
                .get(&connection_id)
                .and_then(|s| s.connection.password.clone())
        };

        let mv_cmd = format!(
            "mv -- {} {}",
            shell_quote(&tmp_path),
            shell_quote(&remote_path)
        );

        let sudo_result = if let Some(pwd) = password {
            let full_cmd = format!("sudo -S sh -c {}", shell_quote(&mv_cmd));
            super::ssh::execute_command_with_input(
                connection_id.clone(),
                full_cmd,
                Some(format!("{}\n", pwd)),
            )
            .await
        } else {
            let full_cmd = format!("sudo -n sh -c {}", shell_quote(&mv_cmd));
            super::ssh::execute_command_with_input(connection_id.clone(), full_cmd, None).await
        };

        // 5. 清理临时文件（无论 mv 成败）
        let cleanup = format!("rm -f {}", shell_quote(&tmp_path));
        let _ = super::ssh::execute_command(connection_id, cleanup).await;

        match sudo_result {
            Ok(cmd_result) if cmd_result.success => {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": true, "bytes_transferred": transferred }),
                );
            }
            Ok(cmd_result) => {
                let err = cmd_result.error.unwrap_or_else(|| "sudo 执行失败".to_string());
                let clean_err = err
                    .lines()
                    .filter(|l| !l.contains("password for") && !l.contains("[sudo]"))
                    .collect::<Vec<_>>()
                    .join("\n");
                let msg = if clean_err.is_empty() {
                    "sudo 提权失败，密码错误或用户不在 sudoers".to_string()
                } else {
                    format!("sudo 提权失败: {}", clean_err)
                };
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": msg }),
                );
            }
            Err(e) => {
                let _ = app.emit(
                    &format!("transfer-complete-{}", task_id_clone),
                    serde_json::json!({ "success": false, "error": format!("sudo 提权失败: {}", e) }),
                );
            }
        }
    });

    Ok(task_id)
}

pub async fn download_file_sync(
    connection_id: String,
    task_id: String,
    remote_path: String,
    local_path: String,
) -> Result<u64, String> {
    let sftp = get_sftp_session(&connection_id).await?;

    let mut remote_file = sftp
        .open(&remote_path)
        .await
        .map_err(|e| format!("无法打开远程文件: {}", e))?;

    // 总量从 SFTP metadata 获取（失败则 0 = 未知）
    let total_size = sftp
        .metadata(&remote_path)
        .await
        .ok()
        .and_then(|m| m.size)
        .unwrap_or(0);
    set_transfer_running(&task_id, "download", total_size).await;

    let local_parent = std::path::Path::new(&local_path)
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| std::path::PathBuf::from("/"));

    tokio::fs::create_dir_all(&local_parent).await.ok();

    let mut local_file = tokio::fs::File::create(&local_path)
        .await
        .map_err(|e| format!("无法创建本地文件: {}", e))?;

    let mut buffer = vec![0u8; 65536];
    let mut transferred: u64 = 0;

    loop {
        if TRANSFER_CANCELLED.read().await.contains_key(&task_id) {
            return Err("传输已取消".to_string());
        }

        while TRANSFER_PAUSED.read().await.contains_key(&task_id) {
            tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        }

        let n = remote_file
            .read(&mut buffer)
            .await
            .map_err(|e| format!("读取失败: {}", e))?;

        if n == 0 {
            break;
        }

        local_file
            .write_all(&buffer[..n])
            .await
            .map_err(|e| format!("写入失败: {}", e))?;

        transferred += n as u64;
        set_transfer_progress(&task_id, transferred).await;
    }

    Ok(transferred)
}

#[tauri::command]
pub async fn cancel_transfer(task_id: String) -> Result<bool, String> {
    TRANSFER_CANCELLED.write().await.insert(task_id, true);
    Ok(true)
}

#[tauri::command]
pub async fn pause_transfer(task_id: String) -> Result<bool, String> {
    TRANSFER_PAUSED.write().await.insert(task_id, true);
    Ok(true)
}

#[tauri::command]
pub async fn resume_transfer(task_id: String) -> Result<bool, String> {
    TRANSFER_PAUSED.write().await.remove(&task_id);
    Ok(true)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SearchResult {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    pub size: u64,
    pub modified: String,
}

/// 远程搜索命令：优先 `find`，没有 `find` 时退回 `ls -R` + `grep`。
/// 路径 / 模式全部经过 shell_quote；`find`/`ls` 前加 `--`，`grep` 用 `-e` 传模式，
/// 防止以 `-` 开头的参数被当成选项。`find -iname` 收到的是包在单引号里的字面量 glob。
fn build_search_command(path: &str, pattern: &str, max: u32) -> String {
    let q_path = shell_quote(path);
    let q_glob = shell_quote(&format!("*{}*", pattern));
    let q_pattern = shell_quote(pattern);
    format!(
        "command -v find >/dev/null 2>&1 && find -- {} -iname {} 2>/dev/null | head -n {} || ls -R -- {} 2>/dev/null | grep -i -e {} | head -n {}",
        q_path, q_glob, max, q_path, q_pattern, max
    )
}

#[tauri::command]
pub async fn search_files(
    connection_id: String,
    path: String,
    pattern: String,
    max_results: Option<u32>,
) -> Result<Vec<SearchResult>, String> {
    let handle = {
        let sessions = super::ssh::SESSIONS.read().await;
        sessions
            .get(&connection_id)
            .ok_or("SSH session not found")?
            .handle
            .clone()
    };
    let mut channel = super::ssh::open_channel_session(&handle).await?;

    let max = max_results.unwrap_or(100);
    let command = build_search_command(&path, &pattern, max);

    eprintln!("[search_files] Executing command: {}", command);

    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("Failed to execute command: {}", e))?;

    let mut output = Vec::new();
    let mut stderr = Vec::new();
    while let Some(msg) = channel.wait().await {
        match msg {
            russh::ChannelMsg::Data { data } => output.extend_from_slice(&data),
            russh::ChannelMsg::ExtendedData { data, ext } => {
                if ext == 1 {
                    stderr.extend_from_slice(&data);
                }
            }
            russh::ChannelMsg::Eof => break,
            _ => {}
        }
    }

    let output_str = String::from_utf8_lossy(&output);
    let stderr_str = String::from_utf8_lossy(&stderr);
    eprintln!("[search_files] stdout: {}", truncate_chars(&output_str, 500));
    eprintln!("[search_files] stderr: {}", truncate_chars(&stderr_str, 500));
    let mut results: Vec<SearchResult> = Vec::new();

    for line in output_str.lines() {
        let full_path = line.trim();
        if full_path.is_empty() {
            continue;
        }
        let name = full_path
            .rsplit('/')
            .next()
            .unwrap_or(full_path)
            .to_string();

        results.push(SearchResult {
            name,
            path: full_path.to_string(),
            is_directory: false,
            size: 0,
            modified: String::new(),
        });
    }

    Ok(results)
}

#[tauri::command]
pub async fn is_directory(connection_id: String, path: String) -> Result<bool, String> {
    let sftp = get_sftp_session(&connection_id).await?;

    let metadata = sftp
        .metadata(&path)
        .await
        .map_err(|e| format!("Failed to get metadata: {}", e))?;

    Ok(metadata.is_dir())
}

#[tauri::command]
pub async fn is_local_directory(path: String) -> Result<bool, String> {
    let metadata = tokio::fs::metadata(&path)
        .await
        .map_err(|e| format!("Failed to get local metadata: {}", e))?;

    Ok(metadata.is_dir())
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalFileEntry {
    pub name: String,
    pub path: String,
    pub is_directory: bool,
    pub size: u64,
    pub modified: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalDirListing {
    pub current_path: String,
    pub parent_path: Option<String>,
    pub entries: Vec<LocalFileEntry>,
}

/// 列出本地目录内容（供 SFTP 本地-远程双栏视图使用）
#[tauri::command]
pub async fn list_local_directory(
    path: Option<String>,
    show_hidden: Option<bool>,
) -> Result<LocalDirListing, String> {
    let show_hidden = show_hidden.unwrap_or(false);
    let target = match path.as_deref().map(str::trim) {
        Some(p) if !p.is_empty() => std::path::PathBuf::from(p),
        _ => dirs::home_dir().ok_or_else(|| "无法定位本地主目录".to_string())?,
    };

    let canonical = tokio::fs::canonicalize(&target)
        .await
        .unwrap_or(target);

    let mut read_dir = tokio::fs::read_dir(&canonical)
        .await
        .map_err(|e| format!("读取本地目录失败: {e}"))?;

    let mut entries = Vec::new();
    while let Some(entry) = read_dir
        .next_entry()
        .await
        .map_err(|e| format!("遍历本地目录失败: {e}"))?
    {
        let name = entry.file_name().to_string_lossy().to_string();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let Ok(meta) = entry.metadata().await else {
            continue;
        };
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|d| chrono::DateTime::from_timestamp(d.as_secs() as i64, 0))
            .map(|dt| dt.format("%Y-%m-%d %H:%M").to_string())
            .unwrap_or_default();

        entries.push(LocalFileEntry {
            name,
            path: entry.path().to_string_lossy().to_string(),
            is_directory: meta.is_dir(),
            size: if meta.is_dir() { 0 } else { meta.len() },
            modified,
        });
    }

    entries.sort_by(|a, b| {
        b.is_directory
            .cmp(&a.is_directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    let parent_path = canonical
        .parent()
        .map(|p| p.to_string_lossy().to_string());

    Ok(LocalDirListing {
        current_path: canonical.to_string_lossy().to_string(),
        parent_path,
        entries,
    })
}

pub async fn close_sftp_session(connection_id: &str) {
    SFTP_SESSIONS.write().await.remove(connection_id);
}

#[derive(Debug, Clone, Serialize)]
struct ExternalEditSyncEvent {
    connection_id: String,
    remote_path: String,
    success: bool,
    error: Option<String>,
}

/// 下载远程文本文件到本地临时目录，用本机默认编辑器打开，并后台监听保存后自动 SFTP 回传
#[tauri::command]
pub async fn open_remote_file_in_external_editor(
    connection_id: String,
    remote_path: String,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let file_content = read_file_content(connection_id.clone(), remote_path.clone(), None).await?;
    if file_content.encoding == "binary" {
        return Err("二进制文件不支持用外部文本编辑器自动同步".to_string());
    }

    let file_name = std::path::Path::new(&remote_path)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("remote_file.txt");

    let safe_conn: String = connection_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let edit_dir = std::env::temp_dir().join("iterminal-edit").join(safe_conn);
    tokio::fs::create_dir_all(&edit_dir)
        .await
        .map_err(|e| format!("创建临时编辑目录失败: {e}"))?;

    let local_path = edit_dir.join(file_name);
    tokio::fs::write(&local_path, file_content.content.as_bytes())
        .await
        .map_err(|e| format!("写入本地临时文件失败: {e}"))?;

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&local_path)
            .spawn()
            .map_err(|e| format!("无法调用本机编辑器打开文件: {e}"))?;
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &local_path.to_string_lossy()])
            .spawn()
            .map_err(|e| format!("无法调用本机编辑器打开文件: {e}"))?;
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&local_path)
            .spawn()
            .map_err(|e| format!("无法调用本机编辑器打开文件: {e}"))?;
    }

    let initial_mtime = std::fs::metadata(&local_path).and_then(|m| m.modified()).ok();
    let watch_path = local_path.clone();
    let conn_id = connection_id.clone();
    let r_path = remote_path.clone();

    // 后台监听本地文件修改（最长 2 小时），保存后防抖回传到服务器
    tokio::spawn(async move {
        let mut last_mtime = initial_mtime;
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(1));
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(7200);

        loop {
            ticker.tick().await;
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            if !watch_path.is_file() {
                break;
            }
            let current_mtime = std::fs::metadata(&watch_path).and_then(|m| m.modified()).ok();
            if current_mtime.is_some() && current_mtime != last_mtime {
                // 等待编辑器完成原子写入
                tokio::time::sleep(std::time::Duration::from_millis(350)).await;
                last_mtime = std::fs::metadata(&watch_path).and_then(|m| m.modified()).ok();
                match tokio::fs::read_to_string(&watch_path).await {
                    Ok(content) => {
                        match write_file_content(conn_id.clone(), r_path.clone(), content).await {
                            Ok(_) => {
                                let _ = app.emit(
                                    "external-edit-synced",
                                    ExternalEditSyncEvent {
                                        connection_id: conn_id.clone(),
                                        remote_path: r_path.clone(),
                                        success: true,
                                        error: None,
                                    },
                                );
                            }
                            Err(e) => {
                                let _ = app.emit(
                                    "external-edit-synced",
                                    ExternalEditSyncEvent {
                                        connection_id: conn_id.clone(),
                                        remote_path: r_path.clone(),
                                        success: false,
                                        error: Some(e),
                                    },
                                );
                            }
                        }
                    }
                    Err(e) => {
                        let _ = app.emit(
                            "external-edit-synced",
                            ExternalEditSyncEvent {
                                connection_id: conn_id.clone(),
                                remote_path: r_path.clone(),
                                success: false,
                                error: Some(format!("读取本地修改失败: {e}")),
                            },
                        );
                    }
                }
            }
        }
    });

    Ok(local_path.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_exists_only_treats_no_such_file_as_missing() {
        use russh_sftp::client::error::Error;
        use russh_sftp::protocol::{Status, StatusCode};
        let status = |code: StatusCode| {
            Error::Status(Status {
                id: 0,
                status_code: code,
                error_message: String::new(),
                language_tag: String::new(),
            })
        };
        assert!(is_no_such_file(&status(StatusCode::NoSuchFile)));
        assert!(!is_no_such_file(&status(StatusCode::PermissionDenied)));
        assert!(!is_no_such_file(&status(StatusCode::Failure)));
        assert!(!is_no_such_file(&Error::Timeout));
    }

    #[test]
    fn test_is_binary_detects_binary() {
        let binary_data = vec![0u8, 1, 2, 3, 0, 5, 6, 0, 8, 9, 0, 11, 12];
        assert!(is_binary(&binary_data));
    }

    #[test]
    fn test_is_binary_detects_text() {
        let text_data = b"Hello, World! This is a text file with normal content.".to_vec();
        assert!(!is_binary(&text_data));
    }

    #[test]
    fn test_is_binary_empty_data() {
        let empty_data: Vec<u8> = vec![];
        assert!(!is_binary(&empty_data));
    }

    #[test]
    fn test_is_binary_small_null_ratio() {
        let mut data = vec![0u8; 100];
        for i in 0..95 {
            data[i] = b'a';
        }
        assert!(!is_binary(&data));
    }

    #[test]
    fn test_is_binary_high_null_ratio() {
        let mut data = vec![b'a'; 100];
        for i in 0..15 {
            data[i] = 0;
        }
        assert!(is_binary(&data));
    }

    #[test]
    fn test_hex_encode_basic() {
        let data = vec![0x48, 0x65, 0x6c, 0x6c, 0x6f];
        let result = hex_encode(&data);
        assert_eq!(result, "48 65 6c 6c 6f");
    }

    #[test]
    fn test_hex_encode_empty() {
        let data: Vec<u8> = vec![];
        let result = hex_encode(&data);
        assert_eq!(result, "");
    }

    #[test]
    fn test_hex_encode_all_zeros() {
        let data = vec![0u8, 0, 0];
        let result = hex_encode(&data);
        assert_eq!(result, "00 00 00");
    }

    #[test]
    fn test_file_content_struct() {
        let content = FileContent {
            content: "test content".to_string(),
            size: 100,
            truncated: false,
            encoding: "text".to_string(),
        };
        assert_eq!(content.content, "test content");
        assert_eq!(content.size, 100);
        assert!(!content.truncated);
        assert_eq!(content.encoding, "text");
    }

    #[test]
    fn test_file_content_truncated() {
        let content = FileContent {
            content: "partial".to_string(),
            size: 10_000_000,
            truncated: true,
            encoding: "text".to_string(),
        };
        assert!(content.truncated);
        assert_eq!(content.size, 10_000_000);
    }

    #[test]
    fn test_transfer_result() {
        let result = TransferResult {
            success: true,
            bytes_transferred: 1024,
            error: None,
            cancelled: false,
        };
        assert!(result.success);
        assert_eq!(result.bytes_transferred, 1024);
        assert!(!result.cancelled);
    }

    #[test]
    fn test_transfer_result_failed() {
        let result = TransferResult {
            success: false,
            bytes_transferred: 0,
            error: Some("Connection failed".to_string()),
            cancelled: false,
        };
        assert!(!result.success);
        assert_eq!(result.error, Some("Connection failed".to_string()));
    }

    #[test]
    fn test_transfer_result_cancelled() {
        let result = TransferResult {
            success: false,
            bytes_transferred: 512,
            error: None,
            cancelled: true,
        };
        assert!(result.cancelled);
    }

    #[test]
    fn test_search_result() {
        let result = SearchResult {
            name: "test.txt".to_string(),
            path: "/home/user/test.txt".to_string(),
            is_directory: false,
            size: 1024,
            modified: "2024-01-15".to_string(),
        };
        assert_eq!(result.name, "test.txt");
        assert_eq!(result.path, "/home/user/test.txt");
        assert!(!result.is_directory);
        assert_eq!(result.size, 1024);
    }

    #[test]
    fn test_search_result_directory() {
        let result = SearchResult {
            name: "documents".to_string(),
            path: "/home/user/documents".to_string(),
            is_directory: true,
            size: 0,
            modified: "2024-01-15".to_string(),
        };
        assert!(result.is_directory);
    }

    // ============ 断点续传 ============

    #[test]
    fn resume_continues_from_part_length_when_source_is_unchanged() {
        let marker = PartialMarker { source_size: 1000, source_mtime: Some(1700000000) };
        assert_eq!(resume_offset(Some(&marker), 1000, Some(1700000000), 400), Some(400));
        // 已经传满：也走续传，接着读 0 字节后直接收尾改名
        assert_eq!(resume_offset(Some(&marker), 1000, Some(1700000000), 1000), Some(1000));
    }

    #[test]
    fn resume_restarts_when_source_changed_or_part_is_unusable() {
        let marker = PartialMarker { source_size: 1000, source_mtime: Some(1700000000) };
        // 源文件大小变了（重新打包、日志增长）
        assert_eq!(resume_offset(Some(&marker), 1200, Some(1700000000), 400), None);
        // 源文件修改时间变了
        assert_eq!(resume_offset(Some(&marker), 1000, Some(1700000500), 400), None);
        // 没有标记（从没传过、或标记被清掉）、断点文件为空或比源文件还大
        assert_eq!(resume_offset(None, 1000, Some(1700000000), 400), None);
        assert_eq!(resume_offset(Some(&marker), 1000, Some(1700000000), 0), None);
        assert_eq!(resume_offset(Some(&marker), 1000, Some(1700000000), 1500), None);
    }

    #[test]
    fn resume_falls_back_to_size_only_when_mtime_is_unknown() {
        // 拿不到修改时间（任一边）时只比大小
        let marker = PartialMarker { source_size: 1000, source_mtime: None };
        assert_eq!(resume_offset(Some(&marker), 1000, Some(1700000000), 400), Some(400));
        let marker = PartialMarker { source_size: 1000, source_mtime: Some(1700000000) };
        assert_eq!(resume_offset(Some(&marker), 1000, None, 400), Some(400));
    }

    // ============ 远程命令的 shell 转义 ============

    fn nasty_paths() -> Vec<&'static str> {
        vec![
            "/tmp/with space/file.tar.gz",
            "/tmp/it's a file.tar.gz",
            "/tmp/double\"quote.tar.gz",
            "/tmp/$(touch /tmp/iterminal-pwned).tar.gz",
            "/tmp/`touch /tmp/iterminal-pwned-2`.tar.gz",
            "$HOME/.ssh/config",
            "/tmp/line\nbreak.tar.gz",
            "-rf --help",
            "/tmp/'quoted' \"both\" $HOME `id` $(echo hi).tar.gz",
        ]
    }

    #[cfg(unix)]
    fn sh_syntax_ok(cmd: &str) -> bool {
        std::process::Command::new("sh")
            .arg("-n")
            .arg("-c")
            .arg(cmd)
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[cfg(unix)]
    #[test]
    fn test_shell_quote_roundtrips_through_real_shell() {
        for path in nasty_paths() {
            let quoted = shell_quote(path);
            assert!(quoted.starts_with('\'') && quoted.ends_with('\''));
            let out = std::process::Command::new("sh")
                .arg("-c")
                .arg(format!("printf '%s' {}", quoted))
                .output()
                .expect("run sh");
            assert!(out.status.success());
            assert_eq!(
                String::from_utf8_lossy(&out.stdout).as_ref(),
                path,
                "path: {:?}",
                path
            );
        }
    }

    #[test]
    fn test_compress_command_quotes_paths() {
        let src = "/tmp/a b/it's $(touch /tmp/iterminal-pwned) `id` $HOME\nnext.tar.gz";
        let out = "/tmp/out \"q\" 'z'.tar.gz";
        let cmd = build_compress_command(src, out);
        assert!(cmd.starts_with("tar -czf "));
        assert!(cmd.contains(&shell_quote(out)));
        assert!(cmd.contains(&shell_quote(src)));
        assert!(cmd.contains(" -- "));
        // 前导 - 的源路径放在 -- 之后，不会被当成 tar 选项
        let dash = build_compress_command("-rf /", "-out.tgz");
        assert!(dash.contains(&format!(" -- {}", shell_quote("-rf /"))));
        #[cfg(unix)]
        assert!(sh_syntax_ok(&cmd));
    }

    #[cfg(unix)]
    #[test]
    fn test_compress_command_reaches_tar_as_literal_arguments() {
        let src = "/tmp/a b/it's $(touch /tmp/iterminal-pwned) `id` $HOME";
        let out = "/tmp/out \"q\" 'z'.tar.gz";
        let cmd = build_compress_command(src, out);
        // 用 shell 函数接住 tar，只打印收到的 argv（\0 分隔），不真正执行
        let script = format!("tar() {{ printf '%s\\0' \"$@\"; }}; {}", cmd);
        let output = std::process::Command::new("sh")
            .arg("-c")
            .arg(script)
            .output()
            .expect("run sh");
        assert!(output.status.success());
        let args: Vec<String> = String::from_utf8_lossy(&output.stdout)
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        assert_eq!(args, vec!["-czf", out, "--", src]);
        assert!(!std::path::Path::new("/tmp/iterminal-pwned").exists());
    }

    #[test]
    fn test_extract_command_quotes_all_paths() {
        let dir = "/tmp/ex tract/it's $(touch /tmp/pwned)";
        let file = "/tmp/arch \"q\" $(id).tar.gz";
        let cmd = build_extract_command(file, dir).unwrap();
        assert!(cmd.contains(&format!("mkdir -p -- {}", shell_quote(dir))));
        assert!(cmd.contains(&format!(
            "tar -xzf {} -C {}",
            shell_quote(file),
            shell_quote(dir)
        )));
        #[cfg(unix)]
        assert!(sh_syntax_ok(&cmd));

        for ext in ["tar.bz2", "tar.xz", "tar", "zip", "gz", "bz2", "xz"] {
            let f = format!("/tmp/arch 'x' $(id).{}", ext);
            let c = build_extract_command(&f, dir).unwrap();
            assert!(c.contains(&shell_quote(&f)), "ext={}: {}", ext, c);
            assert!(c.contains(&shell_quote(dir)), "ext={}: {}", ext, c);
            #[cfg(unix)]
            assert!(sh_syntax_ok(&c), "ext={}: {}", ext, c);
        }

        // 单文件压缩：`<target>/<去掉扩展名的文件名>` 也要转义
        let gz = build_extract_command("/tmp/data $(id).txt.gz", dir).unwrap();
        assert!(gz.contains(&shell_quote(&format!("{}/data $(id).txt", dir))));
    }

    #[test]
    fn test_extract_command_rejects_unknown_format() {
        assert!(build_extract_command("/tmp/file.rar", "/tmp/out").is_err());
    }

    #[test]
    fn test_search_command_quotes_path_and_pattern() {
        let path = "/home/u/a b/it's $(touch /tmp/pwned)";
        let pattern = "*.log $(id) `id`; rm -rf /";
        let cmd = build_search_command(path, &pattern, 50);
        assert!(cmd.contains(&format!(
            "find -- {} -iname {}",
            shell_quote(path),
            shell_quote(&format!("*{}*", pattern))
        )));
        assert!(cmd.contains(&format!("ls -R -- {}", shell_quote(path))));
        assert!(cmd.contains(&format!("grep -i -e {}", shell_quote(pattern))));
        assert!(cmd.contains("head -n 50"));
        #[cfg(unix)]
        assert!(sh_syntax_ok(&cmd));

        // 前导 - 的路径 / 模式不会被当成选项
        let cmd2 = build_search_command("-weird", "-name", 10);
        assert!(cmd2.contains("find -- '-weird'"));
        assert!(cmd2.contains("ls -R -- '-weird'"));
        assert!(cmd2.contains("grep -i -e '-name'"));
    }
}
