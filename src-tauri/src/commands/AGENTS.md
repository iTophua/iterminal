# Commands Module

Tauri command handlers for SSH operations (russh 0.50 + russh-sftp 2.1).

## Structure

```
commands/
├── mod.rs      # Module exports
├── ssh.rs      # SSH connection, shell, command execution (~540 lines)
├── sftp.rs     # SFTP file operations (~1250 lines)
├── db.rs       # Database CRUD, encrypted storage (~200 lines)
├── diagnostics.rs # Diagnostics export (read-only snapshot, no secrets)
├── license.rs  # License validation (~260 lines)
├── api.rs      # HTTP API server for MCP (~200 lines)
└── system.rs   # System info (fonts) (~50 lines)

src/db/       # (与 commands/ 同级) crypto.rs (credential encryption, versioned ciphertext)
              # + keychain.rs (master key in the OS keychain)
```

## Where to Look

| 符号 | 类型 | 文件 | 角色 |
|------|------|------|------|
| `SshClientHandler` | struct | ssh.rs | russh Handler 实现 |
| `SshSession` | struct | ssh.rs | SSH 连接 (Handle + Connection 凭据) |
| `ShellSession` | struct | ssh.rs | Shell 会话 (cancel_tx, resize_tx, write_tx) |
| `SESSIONS` | static | ssh.rs | Global SSH session storage (RwLock<HashMap>) |
| `SHELLS` | static | ssh.rs | Shell session storage (RwLock<HashMap>) |
| `connect_ssh` | async fn | ssh.rs | TCP + auth + License check (10s timeout) |
| `test_connection` | async fn | ssh.rs | Test connection with password/key auth |
| `get_shell` | async fn | ssh.rs | Spawns PTY + tokio task with Events |
| `write_shell` | async fn | ssh.rs | Sends data via mpsc channel |
| `resize_shell` | async fn | ssh.rs | Sends resize via mpsc channel |
| `disconnect_ssh` | async fn | ssh.rs | Sends cancel signal, closes all |
| `execute_command` | async fn | ssh.rs | Execute remote command |
| `get_system_monitor` | async fn | ssh.rs | Get system stats (CPU, memory, disk) |
| `get_network_stats` | async fn | ssh.rs | Get network interface stats |
| `list_processes` | async fn | ssh.rs | List top 50 processes by memory |
| `kill_process` | async fn | ssh.rs | Kill a process by PID |
| `SftpSessionState` | struct | sftp.rs | SFTP 会话 (Arc<SftpSession>) |
| `create_sftp_connection` | async fn | sftp.rs | 创建独立 SFTP SSH 连接 |
| `get_sftp_session` | async fn | sftp.rs | 获取或创建 SFTP 会话 |
| `upload_file` | async fn | sftp.rs | 后台上传 (tokio::spawn + Events) |
| `download_file` | async fn | sftp.rs | 后台下载 (tokio::spawn + Events) |
| `upload_folder` | async fn | sftp.rs | 后台上传文件夹 |
| `compress_file` | async fn | sftp.rs | 远程压缩 (tar -czf) |
| `extract_file` | async fn | sftp.rs | 远程解压 (tar/unzip/gzip) |
| `search_files` | async fn | sftp.rs | 文件搜索 (find 命令) |
| `read_file_content` | async fn | sftp.rs | 文件预览 (支持二进制) |
| `write_file_content` | async fn | sftp.rs | 文件编辑 |
| `pause_transfer` | async fn | sftp.rs | 暂停传输 |
| `resume_transfer` | async fn | sftp.rs | 恢复传输 |
| `cancel_transfer` | async fn | sftp.rs | 取消传输 |
| `list_directory` | async fn | sftp.rs | 列出目录内容 |
| `is_directory` | async fn | sftp.rs | 检查远程路径是否为目录 |
| `is_local_directory` | async fn | sftp.rs | 检查本地路径是否为目录 |
| `LicenseType` | enum | license.rs | Free/Personal/Professional/Enterprise |
| `LicenseInfo` | struct | license.rs | License 信息 (类型、功能、过期时间) |
| `LICENSE_INFO` | static | license.rs | Global license state (RwLock) |
| `verify_license` | async fn | license.rs | 验证 License Key 格式和校验和 |
| `get_license` | async fn | license.rs | 获取当前 License 信息 |
| `get_max_connections` | async fn | license.rs | 返回最大连接数 (免费版 3, 付费版 999) |
| `check_connection_limit` | async fn | license.rs | 检查是否超限 |
| `start_api_server_command` | async fn | api.rs | 启动 HTTP API (端口 27149) |
| `stop_api_server` | async fn | api.rs | 停止 API 服务器 |
| `is_api_server_running` | async fn | api.rs | 检查 API 状态 |
| `get_monospace_fonts` | async fn | system.rs | 获取系统等宽字体列表 |
| `init_database` | async fn | db.rs | 初始化 SQLite 数据库 |
| `get_connections` | async fn | db.rs | 获取所有连接 |
| `get_connection_by_id` | async fn | db.rs | 根据 ID 获取连接 |
| `save_connection` | async fn | db.rs | 保存连接 (密码加密) |
| `delete_connection` | async fn | db.rs | 删除连接 |
| `export_connections` | async fn | db.rs | 导出连接为 JSON |
| `import_connections` | async fn | db.rs | 从 JSON 导入连接 |
| `migrate_from_localstorage` | async fn | db.rs | 迁移 localStorage 数据 |
| `encrypt_password` / `decrypt_password` | fn | db/crypto.rs | 凭据加解密。`v3:` 钥匙串主密钥、`v2:` 机器标识派生、无前缀 = 更早版本；按前缀选密钥 |
| `master_key` | fn | db/keychain.rs | 系统钥匙串里的主密钥；不用或用不了时为 None，加解密退回 v2。开发构建默认不用（`ITERMINAL_KEYCHAIN=on` 打开） |
| `migrate_secrets_to_current` | fn | db.rs | 主密钥可用时每次启动把还不是 v3 的密文换成 v3（IMMEDIATE 事务）；解不开的原样保留 |
| `is_locked_ciphertext` | fn | db.rs | 「暂时锁住」= v3 密文 + 此刻没有主密钥。导出 / 导入的拦截只认它（`is_undecryptable_ciphertext` 是更宽的「现在解不开」） |
| `save_connection_into` / `resolve_secret` | fn | db.rs | 保存连接、合并导入：没传（或传空串）而库里那条现在解不开时保留原密文，不用 NULL 覆盖；读与写在同一个 IMMEDIATE 事务里 |
| `ensure_no_locked_secrets` | fn | db.rs | 带密码导出（可只看选中的 id）、全量备份、覆盖 / 全量导入前的检查：有暂时锁住的凭据就报错，不产出缺密码的文件、不删除 |
| `with_immediate_transaction` | fn | db.rs | `BEGIN IMMEDIATE` 写事务 + RAII 守卫（返回错误 / panic / COMMIT 失败都会回滚）；并发写时等待而非 `database is locked`。不能嵌套 |
| `collect_diagnostics` | fn | diagnostics.rs | 诊断信息：凭据保护方式、各版本密文条数、三种状态的提醒；不含任何密文 |

## Tauri Events Architecture

```
前端                              后端
  │──── listen("shell-output-{id}") ───►│  监听事件
  │                                     │
  │◄─── emit("shell-output-{id}", data) │  有数据时推送
  │                                     │
  │──── listen("transfer-progress-{id}")─►│ 监听传输进度
  │                                     │
  │◄─── emit("transfer-progress-{id}") ──│ 每 200ms 推送
  │                                     │
  │◄─── emit("transfer-complete-{id}") ──│ 传输完成
```

## Database Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                     SQLite Database                          │
├─────────────────────────────────────────────────────────────┤
│  connections 表                                              │
│  ├─ id: TEXT PRIMARY KEY                                     │
│  ├─ name, host, port, username                               │
│  ├─ password: TEXT (AES-256-GCM 加密)                        │
│  ├─ group_name: TEXT                                         │
│  ├─ tags: TEXT (JSON 字符串)                                 │
│  └─ created_at, updated_at                                   │
└─────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────┐
│                加密 (db/crypto.rs + db/keychain.rs)          │
├─────────────────────────────────────────────────────────────┤
│  encrypt_password(plaintext) -> "v3:" | "v2:" + base64(...)  │
│  decrypt_password(ciphertext) -> plaintext (按前缀选密钥)     │
│  算法: AES-256-GCM                                           │
│  密钥: 正式构建 = 系统钥匙串里的随机主密钥 (keyring crate)     │
│        钥匙串不可用 / 开发构建 = 从机器特征派生 (v2, 同以前)   │
└─────────────────────────────────────────────────────────────┘
```

## SSH Connection Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                     SSH Connection 1 (Shell)                 │
├─────────────────────────────────────────────────────────────┤
│  SESSIONS[id] = SshSession { handle, connection }           │
│  用于: 终端会话、命令执行、系统监控                            │
└─────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────┐
│                     SSH Connection 2 (SFTP)                  │
├─────────────────────────────────────────────────────────────┤
│  SFTP_SESSIONS[id] = SftpSessionState { session }           │
│  用于: 文件传输，独立连接，不阻塞 Shell                       │
└─────────────────────────────────────────────────────────────┘
```

**关键代码 - SFTP 独立连接**：

```rust
async fn create_sftp_connection(connection: &SSHConnection) -> Result<Arc<SftpSession>, String> {
    // 创建全新的 SSH 连接，不复用 SESSIONS
    let mut handle = russh::client::connect(config, &addr_str, SshClientHandler).await?;
    // 认证...
    // 打开 SFTP channel...
}
```

## File Transfer Background Execution

```rust
#[tauri::command]
pub async fn upload_file(...) -> Result<String, String> {
    let sftp = get_sftp_session(&connection_id).await?;  // 独立连接
    let task_id_clone = task_id.clone();

    tokio::spawn(async move {
        // 后台传输
        let mut buffer = vec![0u8; 65536];  // 64KB buffer
        let mut last_progress_update = std::time::Instant::now();

        loop {
            // 读取、写入...
            transferred += n as u64;

            // 每 200ms 发送进度事件
            if last_progress_update.elapsed().as_millis() > 200 {
                let _ = app.emit(&format!("transfer-progress-{}", task_id_clone), ...);
                last_progress_update = std::time::Instant::now();
            }
        }

        // 发送完成事件
        let _ = app.emit(&format!("transfer-complete-{}", task_id_clone), ...);
    });

    Ok(task_id)  // 立即返回，不等待完成
}
```

## Conventions

- **Storage**: All state in `once_cell::Lazy<RwLock<HashMap>>` keyed by connection/shell ID
- **Events**: Shell output pushed via `AppHandle.emit()`, not polled
- **Shell task**: `get_shell` spawns tokio task; `cancel_tx` oneshot controls it
- **Async I/O**: Native async/await with russh, no blocking mode needed
- **Auth priority**: Password first, then key file (key auth supported)
- **Key formats**: OpenSSH and PEM formats supported
- **Key path**: Supports `~` expansion via shellexpand
- **Shell ID format**: `{connection_id}-shell-{timestamp_ms}`
- **Event name format**: `shell-output-{shell_id}`, `transfer-progress-{task_id}`
- **SFTP connection**: Independent SSH connection, not shared with Shell
- **Progress events**: Limited to every 200ms to avoid IPC blocking

## ShellSession Channel Design

```
ShellSession {
    cancel_tx: oneshot::Sender<()>,    // 取消信号
    resize_tx: mpsc::Sender<(u32, u32)>, // resize 命令
    write_tx: mpsc::Sender<Vec<u8>>,   // 数据写入
}
```

## Key Functions

### connect_ssh
- DNS resolution with timeout (10s)
- SSH handshake with timeout (10s)
- Password authentication with timeout (5s)
- Stores `SshSession { handle, connection }` for later SFTP use

### get_shell
- Opens PTY channel
- Spawns tokio task with `tokio::select!` loop
- Emits `shell-output-{shellId}` events to frontend

### upload_file / download_file
- Creates independent SSH connection via `create_sftp_connection`
- Spawns background tokio task
- Returns `task_id` immediately
- Emits progress events every 200ms
- Emits complete event when done

### compress_file
- Uses existing SSH session from SESSIONS
- Executes `tar -czf` command remotely
- Waits for command completion

### extract_file
- Uses existing SSH session from SESSIONS
- Supports: tar.gz, tar.bz2, tar.xz, tar, zip, gz, bz2, xz
- Creates target directory with `mkdir -p`
- Waits for command completion

### search_files
- Uses existing SSH session from SESSIONS
- Executes `find` command with `-printf` formatting
- Returns structured SearchResult array

## Anti-Patterns

- **Don't** hold SESSIONS write lock across async operations
- **Don't** use `#[async_trait]` with russh Handler - use native async fn
- **Don't** forget to send cancel signal before closing shell
- **Don't** call `channel.wait()` without `mut` reference
- **Don't** use `entry.metadata().await` - it returns FileAttributes directly, not a Future
- **Don't** forget to wrap `SftpSession` in `Arc` for cloning between functions
- **Don't** share SSH connection between Shell and SFTP - use independent connections
- **Don't** emit progress events too frequently - limit to every 200ms
- **Don't** use blocking operations in Tauri commands - use `tokio::spawn`
- **Don't** 改已有密文版本的语义（`v3:` / `v2:` 前缀、v2 KDF 的域分隔串）——老密文会解不开。换密钥方案必须新增版本前缀，并保留所有旧版本的解密路径
- **Don't** 在主密钥不可用时改写 v3 密文（例如退化成 v2）——解不开就原样保留，等钥匙串恢复；改写只会把「暂时解不开」变成「密码永久丢失」
- **Don't** 去掉主密钥「取或建」的文件锁（`~/.iterminal/credential-master-key.lock`），也不要在拿不到锁时允许新建——应用不阻止多开，
  同时启动的实例会并发地第一次用它；钥匙串后端都是「有就覆盖」，不加锁时实测 6 个并发进程里 5 个拿不到主密钥，
  「先查后覆盖」的交错下还会各拿到一把不同的密钥（`iterminal --mcp` 进程不碰钥匙串和数据库，不是并发方）
- **Don't** 用 NULL / 空串覆盖一条现在解不开的凭据密文——它只是读不出来，不是没有，可能还找得回来。写入统一走
  `resolve_secret`（没传或空串 + 解不开 → 保留）；会删行的操作（带密码导出、全量备份、覆盖 / 全量导入）先过
  `ensure_no_locked_secrets`，但拦截只认「暂时锁住」（v3 + 无主密钥）——把「解不开」定义得太宽，一条坏密文就会把这些操作永久拦住
- **Don't** 在「先读后写」的路径上用 DEFERRED 事务（`unchecked_transaction()`）——启动迁移、保存连接、合并导入都是先读再写，
  WAL 下并发时后者在读后升级写锁会直接 `database is locked`（busy_timeout 对这种升级不生效）。一律用 `with_immediate_transaction`；
  主密钥要在开事务之前解析（解析可能要弹授权框，不能拿着写锁等）
- **Don't** 让单元测试访问系统钥匙串——`cfg(test)` 下 keychain 模块固定按「不用」处理；真钥匙串往返测试需要 `ITERMINAL_TEST_REAL_KEYCHAIN=1`，用独立条目并在结束时删除
