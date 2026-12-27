use crate::db::crypto::{
    ciphertext_version, decrypt_password, encrypt_password, master_key, migrate_encrypted_password,
    CiphertextVersion,
};
use rusqlite::OptionalExtension as _;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use tauri::Manager;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ConnectionRecord {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: Option<String>,
    pub key_file: Option<String>,
    /// 私钥口令（落库时与密码一样加密）
    #[serde(default)]
    pub key_passphrase: Option<String>,
    /// 认证方式：password / publickey / agent；空则按 password / key_file 推断
    #[serde(default)]
    pub auth_method: Option<String>,
    /// 跳板机：已保存连接的 id
    #[serde(default)]
    pub jump_host_id: Option<String>,
    /// 颜色标记，只用于界面上区分主机（红 / 橙 / 绿…）
    #[serde(default)]
    pub color: Option<String>,
    pub group_name: Option<String>,
    pub tags: Option<String>,
    pub last_connected_at: Option<String>,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub sort_order: Option<i32>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    pub theme: Option<String>,
    pub terminal_font: Option<String>,
    pub terminal_font_size: Option<u16>,
    pub terminal_scrollback: Option<u32>,
    pub terminal_cursor_style: Option<String>,
    pub terminal_cursor_blink: Option<bool>,
    pub terminal_copy_on_select: Option<bool>,
    pub terminal_theme: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ExportData {
    pub version: String,
    pub exported_at: String,
    pub connections: Vec<ConnectionRecord>,
    #[serde(default)]
    pub settings: Option<AppSettings>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CleanupResult {
    pub expired: usize,
    pub orphaned: usize,
}

lazy_static::lazy_static! {
    static ref DB_PATH: Mutex<Option<String>> = Mutex::new(None);
    static ref DB_INITIALIZED: AtomicBool = AtomicBool::new(false);
}

pub(crate) fn get_db() -> Result<Connection, String> {
    if !DB_INITIALIZED.load(Ordering::SeqCst) {
        return Err("Database not initialized. Call init_database() first.".to_string());
    }
    let guard = DB_PATH.lock().map_err(|e| e.to_string())?;
    let path = guard.as_ref().ok_or("Database path not set")?;
    Connection::open(path).map_err(|e| e.to_string())
}

/// 读取一条 setting（供其它模块内部复用，不经 Tauri 命令层）
pub(crate) fn get_setting_inner(key: &str) -> Result<Option<String>, String> {
    let conn = get_db()?;
    Ok(get_setting_from(&conn, key))
}

fn get_setting_from(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
        row.get(0)
    })
    .ok()
}

/// 当前数据库文件路径（诊断信息用；没初始化时返回 None）
pub(crate) fn current_db_path() -> Option<String> {
    DB_PATH.lock().ok().and_then(|guard| guard.clone())
}

/// 写入一条 setting（供其它模块内部复用）
pub(crate) fn save_setting_inner(key: &str, value: &str) -> Result<(), String> {
    let conn = get_db()?;
    conn.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
        [key, value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn init_database(app_handle: tauri::AppHandle) -> Result<bool, String> {
    if DB_INITIALIZED.load(Ordering::SeqCst) {
        return Ok(true);
    }

    let app_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&app_dir).map_err(|e| e.to_string())?;

    // 开发模式使用独立的数据库文件，避免污染生产数据
    #[cfg(debug_assertions)]
    let db_name = "iterminal-dev.db";

    #[cfg(not(debug_assertions))]
    let db_name = "iterminal.db";

    let db_path = app_dir.join(db_name);
    let path_str = db_path.to_string_lossy().to_string();

    {
        let mut guard = DB_PATH.lock().map_err(|e| e.to_string())?;
        *guard = Some(path_str.clone());
    }

    let conn = Connection::open(&path_str).map_err(|e| e.to_string())?;

    // 先设 busy_timeout（并发访问时等待而非立即失败），再启用 WAL 模式提升并发性能——
    // 两个实例同时首次建库时，设置 WAL 这一步本身也可能撞锁
    conn.pragma_update(None, "busy_timeout", &5000)
        .map_err(|e| format!("Failed to set busy_timeout: {}", e))?;

    conn.pragma_update(None, "journal_mode", &"WAL")
        .map_err(|e| format!("Failed to enable WAL mode: {}", e))?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS connections (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            host TEXT NOT NULL,
            port INTEGER DEFAULT 22,
            username TEXT NOT NULL,
            password TEXT,
            key_file TEXT,
            group_name TEXT,
            tags TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    if let Err(e) = conn.execute("ALTER TABLE connections ADD COLUMN key_file TEXT", []) {
        if !e.to_string().contains("duplicate column") {
            eprintln!("Warning: Failed to add key_file column: {}", e);
        }
    }

    // 私钥口令 / 认证方式 / 跳板机
    for column in ["key_passphrase TEXT", "auth_method TEXT", "jump_host_id TEXT", "color TEXT"] {
        if let Err(e) = conn.execute(&format!("ALTER TABLE connections ADD COLUMN {column}"), []) {
            if !e.to_string().contains("duplicate column") {
                eprintln!("Warning: Failed to add {column} column: {e}");
            }
        }
    }

    conn.execute(
        "CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS groups (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    if let Err(e) = conn.execute(
        "ALTER TABLE connections ADD COLUMN last_connected_at TEXT",
        [],
    ) {
        if !e.to_string().contains("duplicate column") {
            eprintln!("Warning: Failed to add last_connected_at column: {}", e);
        }
    }

    if let Err(e) = conn.execute(
        "ALTER TABLE connections ADD COLUMN sort_order INTEGER DEFAULT 0",
        [],
    ) {
        if !e.to_string().contains("duplicate column") {
            eprintln!("Warning: Failed to add sort_order column: {}", e);
        }
    }

    conn.execute(
        "CREATE TABLE IF NOT EXISTS command_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            connection_id TEXT NOT NULL,
            text TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            count INTEGER DEFAULT 1,
            UNIQUE(connection_id, text)
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_command_history_connection 
         ON command_history(connection_id, timestamp DESC)",
        [],
    )
    .map_err(|e| e.to_string())?;

    cleanup_expired_command_history(&conn)?;

    cleanup_invalid_command_history(&conn)?;

    cleanup_orphaned_command_history(&conn)?;

    // 命令片段库（Pro 功能）：用户保存常用命令，一键插入或执行
    conn.execute(
        "CREATE TABLE IF NOT EXISTS snippets (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            command TEXT NOT NULL,
            description TEXT,
            category TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            sort_order INTEGER DEFAULT 0
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_snippets_category ON snippets(category, sort_order)",
        [],
    )
    .map_err(|e| e.to_string())?;

    // AI 对话（Pro 功能）：多轮对话历史持久化
    conn.execute(
        "CREATE TABLE IF NOT EXISTS ai_conversations (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            connection_id TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS ai_messages (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content TEXT NOT NULL,
            context TEXT,
            created_at INTEGER NOT NULL
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_ai_messages_conv ON ai_messages(conversation_id, created_at)",
        [],
    )
    .map_err(|e| e.to_string())?;

    // MCP 操作日志（持久化，供独立日志页面查询）
    conn.execute(
        "CREATE TABLE IF NOT EXISTS mcp_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            operation TEXT NOT NULL,
            connection_id TEXT,
            details TEXT NOT NULL,
            success INTEGER NOT NULL,
            error TEXT,
            created_at INTEGER NOT NULL
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_mcp_logs_time ON mcp_logs(created_at DESC)",
        [],
    )
    .map_err(|e| e.to_string())?;

    // 主机密钥信任记录（host_key.rs）：每台主机的每种密钥类型一条
    conn.execute(
        "CREATE TABLE IF NOT EXISTS known_hosts (
            host TEXT NOT NULL,
            port INTEGER NOT NULL,
            key_type TEXT NOT NULL,
            key TEXT NOT NULL,
            first_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (host, port, key_type)
        )",
        [],
    )
    .map_err(|e| e.to_string())?;

    // 迁移：新增 result 列（存储 exec 命令的输出结果，截断到 2000 字符）
    // 失败说明列已存在，忽略
    let _ = conn.execute("ALTER TABLE mcp_logs ADD COLUMN result TEXT", []);

    cleanup_expired_mcp_logs(&conn);

    migrate_passwords_if_needed(&conn)?;

    // 系统钥匙串里的主密钥可用时，把还不是 v3 的密文换成 v3。每次启动都跑：已经是 v3 的只核对能否解开、不重写
    if crate::db::keychain::keychain_active() {
        let count = migrate_secrets_to_current(&conn)?;
        if count > 0 {
            println!(
                "[Database] Re-encrypted {} secrets with the keychain master key (v3)",
                count
            );
        }
    }

    DB_INITIALIZED.store(true, Ordering::SeqCst);

    Ok(true)
}

/// settings 里保存了加密凭据的 JSON 字段：迁移到新 KDF 时一并重新加密。
pub(crate) const SECRET_SETTING_FIELDS: &[(&str, &[&str])] = &[
    ("ai_config", &["encrypted_api_key"]),
    (
        "webdav_sync_config",
        &["gist_token_enc", "password_enc", "passphrase_enc"],
    ),
];

/// 一次性迁移：把老 KDF（v1 DefaultHasher / v0）写的密文透明地换成带版本前缀的密文。
///
/// 老的 `password_migration_v2` 标记是 v0→v1 迁移留下的，那时密文还是无前缀格式；
/// v2 密文带 "v2:" 前缀，靠独立的 `credential_kdf_v2_migrated` 标记再迁一次。
/// 没来得及迁移的老密文也不会丢：decrypt_password 会自动回退 v1 / v0 密钥。
///
/// 这里换成的是「当前版本」：系统钥匙串可用时直接就是 v3，否则是 v2（已经是当前版本的只核对能否解开、不重写）
fn migrate_passwords_if_needed(conn: &Connection) -> Result<(), String> {
    let migrated: bool = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'credential_kdf_v2_migrated'",
            [],
            |row| row.get::<_, String>(0),
        )
        .unwrap_or_else(|_| "false".to_string())
        == "true";

    if migrated {
        return Ok(());
    }

    // 主密钥可能要弹系统授权框：在开事务之前解析，不要在持有写锁的时候等用户
    let master_key = master_key();
    let migrated_count = with_immediate_transaction(conn, |tx| {
        let migrated_count = migrate_secrets_with(tx, master_key)?;
        tx.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('credential_kdf_v2_migrated', 'true')",
            [],
        )
        .map_err(|e| e.to_string())?;
        Ok(migrated_count)
    })?;

    if migrated_count > 0 {
        println!(
            "[Database] Migrated {} secrets to the current encryption key",
            migrated_count
        );
    }

    Ok(())
}

/// 把还不是当前版本的密文换成当前版本（主密钥可用时是 v3），返回改写了多少个。
///
/// 只要主密钥可用，每次启动都跑一遍：已经是当前版本的只核对还能不能解开、不重写，开销可以忽略。
/// 不用「只迁一次」的标记，是因为钥匙串可能时好时坏（用户拒绝过一次授权、之后又允许）：
/// 按标记只迁一次的话，钥匙串不可用期间写下的 v2 密文就永远是 v2 了。
/// 解不开的密文（包括主密钥不可用时的 v3）原样保留，见 migrate_encrypted_password 的说明
fn migrate_secrets_to_current(conn: &Connection) -> Result<usize, String> {
    let master_key = master_key();
    with_immediate_transaction(conn, |tx| migrate_secrets_with(tx, master_key))
}

/// 以 BEGIN IMMEDIATE 跑一段写事务：一开始就持有写锁。
///
/// `unchecked_transaction()` 默认是 DEFERRED（读到才加读锁、写到才升级成写锁）：WAL 下两个进程同时启动、
/// 都先读后写时，后提交的那个升级写锁会直接得到 `database is locked`，busy_timeout 对这种升级不生效；
/// IMMEDIATE 下后者会等前者提交（受 busy_timeout 约束）再正常执行
fn with_immediate_transaction<T>(
    conn: &Connection,
    body: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| e.to_string())?;
    let mut guard = RollbackOnDrop { conn, done: false };
    let value = body(conn)?;
    // COMMIT 失败时 guard 还没标记完成，drop 时会回滚
    conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
    guard.done = true;
    Ok(value)
}

/// 事务守卫：函数体返回错误、panic，或 COMMIT 失败时回滚，不让连接上挂着半截事务
struct RollbackOnDrop<'a> {
    conn: &'a Connection,
    done: bool,
}

impl Drop for RollbackOnDrop<'_> {
    fn drop(&mut self) {
        if !self.done {
            let _ = self.conn.execute_batch("ROLLBACK");
        }
    }
}

/// connections 里的登录密码 / 私钥口令，以及 settings 里嵌着的加密字段，逐个换成 `master_key` 对应版本的密文
/// （有主密钥是 v3，没有是 v2）。返回改写了多少个
fn migrate_secrets_with(conn: &Connection, master_key: Option<&[u8; 32]>) -> Result<usize, String> {
    let mut migrated_count = 0usize;

    // 1. connections：登录密码 + 私钥口令
    {
        let mut stmt = conn
            .prepare("SELECT id, password, key_passphrase FROM connections")
            .map_err(|e| e.to_string())?;
        let records: Vec<(String, Option<String>, Option<String>)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();

        for (id, password, key_passphrase) in records {
            let (password_needs, new_password) =
                migrate_encrypted_password(master_key, password.as_deref());
            let (passphrase_needs, new_passphrase) =
                migrate_encrypted_password(master_key, key_passphrase.as_deref());

            if password_needs || passphrase_needs {
                conn.execute(
                    "UPDATE connections SET password = COALESCE(?1, password), key_passphrase = COALESCE(?2, key_passphrase) WHERE id = ?3",
                    rusqlite::params![new_password, new_passphrase, id],
                )
                .map_err(|e| e.to_string())?;
                migrated_count += 1;
            }
        }
    }

    // 2. settings 里嵌着的加密字段（AI API Key、WebDAV / Gist / 同步口令）
    migrated_count += migrate_setting_secrets(conn, master_key)?;

    Ok(migrated_count)
}

/// 把 settings 里 JSON 中的加密字段换成 `master_key` 对应版本的密文（只动已知字段，其它内容原样保留）。
fn migrate_setting_secrets(
    conn: &Connection,
    master_key: Option<&[u8; 32]>,
) -> Result<usize, String> {
    let mut migrated = 0usize;

    for (setting_key, fields) in SECRET_SETTING_FIELDS {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [setting_key],
                |row| row.get(0),
            )
            .ok();
        let Some(raw) = raw else { continue };
        let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(obj) = value.as_object_mut() else {
            continue;
        };

        let mut changed = false;
        for field in fields.iter() {
            let enc = match obj.get(*field).and_then(|v| v.as_str()) {
                Some(s) if !s.is_empty() => s.to_string(),
                _ => continue,
            };
            let (needs, new_value) = migrate_encrypted_password(master_key, Some(&enc));
            if needs {
                if let Some(new_value) = new_value {
                    obj.insert((*field).to_string(), serde_json::Value::String(new_value));
                    changed = true;
                    migrated += 1;
                }
            }
        }

        if changed {
            let updated = serde_json::to_string(&value).map_err(|e| e.to_string())?;
            conn.execute(
                "UPDATE settings SET value = ?1 WHERE key = ?2",
                [&updated, *setting_key],
            )
            .map_err(|e| e.to_string())?;
        }
    }

    Ok(migrated)
}

#[tauri::command]
pub fn get_connections() -> Result<Vec<ConnectionRecord>, String> {
    let conn = get_db()?;
    get_connections_from(&conn)
}

/// 从指定连接读取全部连接（测试用内存库，生产走 get_db 的库文件）。
fn get_connections_from(conn: &Connection) -> Result<Vec<ConnectionRecord>, String> {
    let mut stmt = conn.prepare(
        "SELECT id, name, host, port, username, password, key_file, group_name, tags, last_connected_at, created_at, updated_at, sort_order, key_passphrase, auth_method, jump_host_id, color FROM connections ORDER BY sort_order, name"
    ).map_err(|e| e.to_string())?;

    let connections = stmt
        .query_map([], |row| {
            let password_encrypted: Option<String> = row.get(5)?;
            let password = password_encrypted.and_then(|enc| decrypt_password(&enc));
            let passphrase_encrypted: Option<String> = row.get(13)?;
            let key_passphrase = passphrase_encrypted.and_then(|enc| decrypt_password(&enc));

            Ok(ConnectionRecord {
                id: row.get(0)?,
                name: row.get(1)?,
                host: row.get(2)?,
                port: row.get(3)?,
                username: row.get(4)?,
                password,
                key_file: row.get(6)?,
                key_passphrase,
                auth_method: row.get(14)?,
                jump_host_id: row.get(15)?,
                color: row.get(16)?,
                group_name: row.get(7)?,
                tags: row.get(8)?,
                last_connected_at: row.get(9)?,
                created_at: row.get(10)?,
                updated_at: row.get(11)?,
                sort_order: row.get(12)?,
            })
        })
        .map_err(|e| e.to_string())?;

    let mut result = Vec::new();
    for c in connections {
        match c {
            Ok(record) => result.push(record),
            Err(e) => eprintln!("[Database] Failed to parse connection row: {}", e),
        }
    }
    Ok(result)
}

/// 一条连接在库里现有的凭据密文：(password, key_passphrase)
fn stored_connection_secrets(
    conn: &Connection,
    id: &str,
) -> Result<(Option<String>, Option<String>), String> {
    conn.query_row(
        "SELECT password, key_passphrase FROM connections WHERE id = ?1",
        [id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()
    .map_err(|e| e.to_string())
    .map(|row| row.unwrap_or((None, None)))
}

/// 「暂时锁住」的凭据：用系统钥匙串主密钥加密的 v3 密文，而此刻没有主密钥（钥匙串被拒绝、暂时故障、
/// 用环境变量关了）。它只是暂时读不出来，**绝不能被改写或删除**——钥匙串恢复之后还能用。
///
/// 只认这一种。其它解不开的密文（损坏的、别的机器写的 v2 / 旧版、主密钥被更换后的 v3）是已经丢了，
/// 不是暂时读不出来，按「没有」处理，行为与以前一致
pub(crate) fn is_locked_ciphertext(encrypted: Option<&str>) -> bool {
    match encrypted {
        Some(value) => {
            !value.is_empty()
                && ciphertext_version(value) == CiphertextVersion::Keychain
                && master_key().is_none()
        }
        None => false,
    }
}

/// 表里实际存在的列名（表不存在时为空集）。`table` 只能是本文件里的字面量
fn existing_columns(
    conn: &Connection,
    table: &str,
) -> Result<std::collections::HashSet<String>, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| e.to_string())?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| e.to_string())?
        .collect::<Result<std::collections::HashSet<String>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(names)
}

/// 连接表里的凭据密文：登录密码 / 私钥口令（空值不算）
fn connection_secret_ciphertexts(
    conn: &Connection,
    ids: Option<&[String]>,
) -> Result<Vec<String>, String> {
    let mut secrets = Vec::new();
    // 给了 id 列表却是空的：没有选中任何连接，也就没有凭据可看（不能拼出 WHERE id IN ()）
    if ids.is_some_and(<[String]>::is_empty) {
        return Ok(secrets);
    }

    // 老库 / 测试库可能缺其中一列：只查表里实际有的。其它数据库错误照常返回——这个结果用于判断
    // 「有没有暂时锁住的凭据」，不能因为查询失败就当成没有
    let existing = existing_columns(conn, "connections")?;
    let selected: Vec<&str> = ["password", "key_passphrase"]
        .into_iter()
        .filter(|column| existing.contains(*column))
        .collect();
    if !selected.is_empty() {
        // 给了 id 列表就只看这些连接（导出子集时不让别的连接把这次导出拦下来）
        let placeholders = ids
            .map(|list| vec!["?"; list.len()].join(","))
            .unwrap_or_default();
        let filter = if ids.is_some() {
            format!(" WHERE id IN ({placeholders})")
        } else {
            String::new()
        };
        let sql = format!("SELECT {} FROM connections{filter}", selected.join(", "));
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(ids.unwrap_or(&[])), |row| {
                (0..selected.len())
                    .map(|i| row.get::<_, Option<String>>(i))
                    .collect::<Result<Vec<Option<String>>, _>>()
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let values: Vec<Option<String>> = row.map_err(|e| e.to_string())?;
            secrets.extend(
                values
                    .into_iter()
                    .flatten()
                    .filter(|secret| !secret.is_empty()),
            );
        }
    }
    Ok(secrets)
}

/// 库里所有加密过的凭据密文：连接的登录密码 / 私钥口令，以及 settings 里嵌着的加密字段（空值不算）。
/// 用于诊断信息统计各版本的条数
pub(crate) fn collect_secret_ciphertexts(conn: &Connection) -> Result<Vec<String>, String> {
    let mut secrets = connection_secret_ciphertexts(conn, None)?;

    for (setting_key, fields) in SECRET_SETTING_FIELDS {
        // 没有这一项设置是正常的；解析不了的非 JSON 旧值也跳过
        let Some(value) = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [setting_key],
                |row| row.get::<_, String>(0),
            )
            .ok()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        else {
            continue;
        };
        for field in fields.iter() {
            if let Some(secret) = value.get(*field).and_then(|v| v.as_str()) {
                if !secret.is_empty() {
                    secrets.push(secret.to_string());
                }
            }
        }
    }
    Ok(secrets)
}

/// 连接表里「暂时锁住」的凭据条数；给了 `ids` 就只数这些连接。只数连接：带密码导出、备份、覆盖导入动的只是
/// connections 表，AI Key / 同步口令这类设置项不在其中（同步口令的保存是「空白保留旧值」；AI Key 的保存是
/// None 保留、Some("") 才是显式清空，界面上的空输入会转成 None）
pub(crate) fn locked_connection_secret_count(
    conn: &Connection,
    ids: Option<&[String]>,
) -> Result<usize, String> {
    Ok(connection_secret_ciphertexts(conn, ids)?
        .iter()
        .filter(|secret| is_locked_ciphertext(Some(secret)))
        .count())
}

/// 带密码导出 / 备份 / 覆盖导入之前调用：有解不开的凭据就拒绝。`consequence` 说明如果继续会发生什么
/// （「导出的文件会缺少这些密码」「覆盖导入会把它们删除」），不要产出一份缺密码的文件让用户以为密码都带上了
pub(crate) fn ensure_no_locked_secrets(
    conn: &Connection,
    consequence: &str,
    ids: Option<&[String]>,
) -> Result<(), String> {
    let locked = locked_connection_secret_count(conn, ids)?;
    if locked > 0 {
        return Err(format!(
            "有 {locked} 条凭据现在解不开（系统钥匙串不可用），{consequence}。请等钥匙串恢复可用后重试",
        ));
    }
    Ok(())
}

/// 有密文而现在解不开——不论原因：暂时锁住、主密钥被更换、别的机器写的、损坏的。
/// 用户没有碰密码时不顺手抹掉它：它可能还找得回来（钥匙串条目有备份、以后修好了解密），
/// 留着也不碍事——解不开的密文在读出来时本来就按「没有」处理
pub(crate) fn is_undecryptable_ciphertext(encrypted: Option<&str>) -> bool {
    match encrypted {
        Some(value) if !value.is_empty() => decrypt_password(value).is_none(),
        _ => false,
    }
}

/// 实际要写进库的凭据密文：传了非空的新值就用当前密钥加密；没传（或传的是空串）而库里那条现在解不开，就保留原密文；
/// 否则按「没有」处理。界面上的编辑、批量改分组、合并导入都会在用户没碰密码时传上来空值——
/// 用 NULL 覆盖一条现在读不出来的密文，可能把还能找回来的密码变成永久丢失
fn resolve_secret(incoming: Option<&str>, stored: Option<String>) -> Option<String> {
    // 空串等同于没传：外部或旧版的导入文件里可能写着 "password": ""
    let incoming = incoming.filter(|value| !value.is_empty());
    match incoming {
        Some(value) => Some(encrypt_password(value)),
        None if is_undecryptable_ciphertext(stored.as_deref()) => stored,
        None => None,
    }
}

#[tauri::command]
pub fn save_connection(connection: ConnectionRecord) -> Result<bool, String> {
    save_connection_into(&get_db()?, &connection)
}

fn save_connection_into(conn: &Connection, connection: &ConnectionRecord) -> Result<bool, String> {
    // 读旧密文与写新值放在同一个写事务里：两个实例同时保存同一条连接时，不会把旧密文回写、覆盖对方刚写入的值
    with_immediate_transaction(conn, |tx| save_connection_row(tx, connection))
}

/// 在已开启的事务里写入一条连接
fn save_connection_row(tx: &Connection, connection: &ConnectionRecord) -> Result<bool, String> {
    let (stored_password, stored_passphrase) = stored_connection_secrets(tx, &connection.id)?;
    let encrypted_password = resolve_secret(connection.password.as_deref(), stored_password);
    let encrypted_passphrase =
        resolve_secret(connection.key_passphrase.as_deref(), stored_passphrase);

    tx.execute(
        "INSERT OR REPLACE INTO connections (id, name, host, port, username, password, key_file, group_name, tags, key_passphrase, auth_method, jump_host_id, updated_at, color)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, CURRENT_TIMESTAMP, ?13)",
        rusqlite::params![
            connection.id,
            connection.name,
            connection.host,
            connection.port,
            connection.username,
            encrypted_password,
            connection.key_file,
            connection.group_name,
            connection.tags,
            encrypted_passphrase,
            connection.auth_method,
            connection.jump_host_id,
            connection.color,
        ],
    ).map_err(|e| e.to_string())?;

    Ok(true)
}

#[tauri::command]
pub fn delete_connection(id: String) -> Result<bool, String> {
    let conn = get_db()?;

    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;

    tx.execute(
        "DELETE FROM command_history WHERE connection_id = ?1",
        [&id],
    )
    .map_err(|e| e.to_string())?;

    tx.execute("DELETE FROM connections WHERE id = ?1", [&id])
        .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())?;

    Ok(true)
}

#[tauri::command]
pub fn get_setting(key: String) -> Result<Option<String>, String> {
    let conn = get_db()?;

    let result: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key = ?1", [&key], |row| {
            row.get(0)
        })
        .ok();

    Ok(result)
}

#[tauri::command]
pub fn save_setting(key: String, value: String) -> Result<bool, String> {
    let conn = get_db()?;

    conn.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
        [&key, &value],
    )
    .map_err(|e| e.to_string())?;

    Ok(true)
}

#[derive(Debug, Deserialize)]
struct LegacyConnection {
    id: String,
    name: String,
    host: String,
    port: u16,
    username: String,
    password: Option<String>,
    #[serde(rename = "keyFile")]
    key_file: Option<String>,
    #[serde(rename = "group")]
    group_name: Option<String>,
    tags: Option<Vec<String>>,
    #[serde(rename = "lastConnectedAt")]
    last_connected_at: Option<String>,
    /// 颜色标记
    #[serde(default)]
    color: Option<String>,
}

/// 把连接序列化为导出 JSON。
/// `include_password=false`（默认）时抹掉登录密码和私钥口令，其它字段与 JSON 结构不变。
fn export_connections_json(
    all_connections: Vec<ConnectionRecord>,
    connection_ids: Option<Vec<String>>,
    include_password: bool,
) -> Result<String, String> {
    let mut connections: Vec<ConnectionRecord> = match connection_ids {
        Some(ids) => all_connections
            .into_iter()
            .filter(|c| ids.contains(&c.id))
            .collect(),
        None => all_connections,
    };

    if !include_password {
        for c in &mut connections {
            c.password = None;
            c.key_passphrase = None;
        }
    }

    let export_data = ExportData {
        version: "1.0".to_string(),
        exported_at: chrono::Utc::now().to_rfc3339(),
        connections,
        settings: None,
    };

    serde_json::to_string_pretty(&export_data).map_err(|e| e.to_string())
}

/// 导出连接。`includePassword` 默认 false（不导出密码/私钥口令），前端传 true 才带上。
#[tauri::command]
pub fn export_connections(
    connection_ids: Option<Vec<String>>,
    include_password: Option<bool>,
) -> Result<String, String> {
    let include_password = include_password.unwrap_or(false);
    if include_password {
        // 只看要导出的那些连接
        ensure_no_locked_secrets(
            &get_db()?,
            "导出的文件会缺少这些密码（也可以选择不包含密码导出）",
            connection_ids.as_deref(),
        )?;
    }
    let all_connections = get_connections()?;
    export_connections_json(all_connections, connection_ids, include_password)
}

fn parse_import_connections(json_data: &str) -> Result<Vec<ConnectionRecord>, String> {
    // 尝试解析为新的 ExportData 格式
    let connections: Vec<ConnectionRecord> = if let Ok(export_data) = serde_json::from_str::<ExportData>(json_data) {
        export_data.connections
    } else {
        // 兼容旧格式：直接是 Connection[] 数组（前端旧版导出的格式）
        let legacy: Vec<LegacyConnection> = serde_json::from_str(json_data)
            .map_err(|e| format!("无效的导入文件格式: {}", e))?;
        legacy.into_iter().map(|c| ConnectionRecord {
            id: c.id,
            name: c.name,
            host: c.host,
            port: c.port,
            username: c.username,
            password: c.password,
            key_file: c.key_file,
            key_passphrase: None,
            auth_method: None,
            jump_host_id: None,
            color: c.color,
            group_name: c.group_name,
            tags: c.tags.map(|t| serde_json::to_string(&t).unwrap_or_default()),
            last_connected_at: c.last_connected_at,
            created_at: None,
            updated_at: None,
            sort_order: None,
        }).collect()
    };
    Ok(connections)
}

fn import_connections_into(
    conn: &Connection,
    json_data: &str,
    merge: bool,
) -> Result<usize, String> {
    let connections = parse_import_connections(json_data)?;
    // 写事务：合并导入要先读旧密文再写，读与写之间不能有别人提交（DEFERRED 下会直接 database is locked）；
    // 守卫和随后的删除也在同一个事务里
    with_immediate_transaction(conn, |tx| {
        if !merge {
            // 覆盖导入会清掉现有的全部连接：其中有现在解不开的凭据时拒绝，免得它们被无声地删掉
            ensure_no_locked_secrets(tx, "覆盖导入会把它们删除", None)?;
            tx.execute("DELETE FROM connections", [])
                .map_err(|e| e.to_string())?;
        }

        let mut imported_count = 0;
        for record in connections {
            // 合并导入时文件里可能不带密码（导出时没勾选）：保留库里那条现在解不开的
            let (stored_password, stored_passphrase) = stored_connection_secrets(tx, &record.id)?;
            let encrypted_password = resolve_secret(record.password.as_deref(), stored_password);
            let encrypted_passphrase =
                resolve_secret(record.key_passphrase.as_deref(), stored_passphrase);
            tx.execute(
                "INSERT OR REPLACE INTO connections (id, name, host, port, username, password, key_file, group_name, tags, key_passphrase, auth_method, jump_host_id, updated_at, color)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, CURRENT_TIMESTAMP, ?13)",
                rusqlite::params![
                    record.id,
                    record.name,
                    record.host,
                    record.port,
                    record.username,
                    encrypted_password,
                    record.key_file,
                    record.group_name,
                    record.tags,
                    encrypted_passphrase,
                    record.auth_method,
                    record.jump_host_id,
                    record.color,
                ],
            )
            .map_err(|e| e.to_string())?;
            imported_count += 1;
        }
        Ok(imported_count)
    })
}

#[tauri::command]
pub fn import_connections(json_data: String, merge: bool) -> Result<usize, String> {
    let conn = get_db()?;
    import_connections_into(&conn, &json_data, merge)
}

fn export_all_data_from(conn: &Connection) -> Result<String, String> {
    // 全量导出用于换机迁移和同步备份：宁可失败，也不产出一份缺密码的备份
    ensure_no_locked_secrets(conn, "这份全量备份会缺少这些密码", None)?;
    let connections = get_connections_from(conn)?;

    let settings = AppSettings {
        theme: get_setting_from(conn, "theme"),
        terminal_font: get_setting_from(conn, "terminal_font"),
        terminal_font_size: get_setting_from(conn, "terminal_font_size")
            .and_then(|s| s.parse().ok()),
        terminal_scrollback: get_setting_from(conn, "terminal_scrollback")
            .and_then(|s| s.parse().ok()),
        terminal_cursor_style: get_setting_from(conn, "terminal_cursor_style"),
        terminal_cursor_blink: get_setting_from(conn, "terminal_cursor_blink")
            .and_then(|s| s.parse().ok()),
        terminal_copy_on_select: get_setting_from(conn, "terminal_copy_on_select")
            .and_then(|s| s.parse().ok()),
        terminal_theme: get_setting_from(conn, "terminal_theme"),
    };

    let export_data = ExportData {
        version: "1.0".to_string(),
        exported_at: chrono::Utc::now().to_rfc3339(),
        connections,
        settings: Some(settings),
    };

    serde_json::to_string_pretty(&export_data).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn export_all_data() -> Result<String, String> {
    let conn = get_db()?;
    export_all_data_from(&conn)
}

/// 全量导入（同步拉取入口）。
///
/// 注意：只覆盖 AppSettings 白名单（theme / terminal_font / …）里、payload 带值的设置键。
/// 以前这里是 `DELETE FROM settings` 全清，会把 ai_config、mcp_api_token、confirm_new_hosts、
/// webdav_sync_config 等本机设置一起抹掉。现在白名单之外的键一条都不动；
/// 白名单内 payload 为 null 的键也保留本地原值（对方没设置 ≠ 要把本地清空）。
pub(crate) fn import_all_data_into(conn: &Connection, json_data: &str) -> Result<usize, String> {
    let import_data: ExportData = serde_json::from_str(json_data).map_err(|e| e.to_string())?;
    // 全量导入会清掉现有的全部连接：守卫和随后的删除放在同一个写事务里
    with_immediate_transaction(conn, |tx| {
        ensure_no_locked_secrets(tx, "全量导入会把它们删除", None)?;

        tx.execute("DELETE FROM connections", [])
            .map_err(|e| e.to_string())?;

        let mut imported_count = 0;
        for record in import_data.connections.clone() {
            let encrypted_password = record.password.as_ref().map(|p| encrypt_password(p));
            let encrypted_passphrase = record.key_passphrase.as_ref().map(|p| encrypt_password(p));
            tx.execute(
                "INSERT OR REPLACE INTO connections (id, name, host, port, username, password, key_file, group_name, tags, key_passphrase, auth_method, jump_host_id, updated_at, color)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, CURRENT_TIMESTAMP, ?13)",
                rusqlite::params![
                    record.id,
                    record.name,
                    record.host,
                    record.port,
                    record.username,
                    encrypted_password,
                    record.key_file,
                    record.group_name,
                    record.tags,
                    encrypted_passphrase,
                    record.auth_method,
                    record.jump_host_id,
                    record.color,
                ],
            ).map_err(|e| e.to_string())?;
            imported_count += 1;
        }

        if let Some(settings) = import_data.settings {
            let pairs: [(&str, Option<String>); 8] = [
                ("theme", settings.theme),
                ("terminal_font", settings.terminal_font),
                (
                    "terminal_font_size",
                    settings.terminal_font_size.map(|v| v.to_string()),
                ),
                (
                    "terminal_scrollback",
                    settings.terminal_scrollback.map(|v| v.to_string()),
                ),
                ("terminal_cursor_style", settings.terminal_cursor_style),
                (
                    "terminal_cursor_blink",
                    settings.terminal_cursor_blink.map(|v| v.to_string()),
                ),
                (
                    "terminal_copy_on_select",
                    settings.terminal_copy_on_select.map(|v| v.to_string()),
                ),
                ("terminal_theme", settings.terminal_theme),
            ];
            for (key, value) in pairs {
                if let Some(v) = value {
                    tx.execute(
                        "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                        [key, &v],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }
        Ok(imported_count)
    })
}

#[tauri::command]
pub fn import_all_data(json_data: String) -> Result<usize, String> {
    let conn = get_db()?;
    import_all_data_into(&conn, &json_data)
}

#[tauri::command]
pub fn migrate_from_localstorage(connections_json: String) -> Result<usize, String> {
    let conn = get_db()?;

    // 检查是否已迁移过
    let migrated: bool = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'localstorage_migrated'",
            [],
            |row| row.get::<_, String>(0),
        )
        .unwrap_or_else(|_| "false".to_string())
        == "true";

    if migrated {
        return Ok(0); // 已迁移过，不再重复迁移
    }

    let connections: Vec<ConnectionRecord> =
        serde_json::from_str(&connections_json).map_err(|e| e.to_string())?;

    if connections.is_empty() {
        return Ok(0);
    }

    let total_count = connections.len();

    // 检查数据库是否已有连接数据
    let existing_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM connections", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;

    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;

    let mut migrated_count = 0;
    for record in connections {
        let encrypted_password = record.password.as_ref().map(|p| encrypt_password(p));
        let encrypted_passphrase = record.key_passphrase.as_ref().map(|p| encrypt_password(p));

        // 使用 INSERT OR IGNORE 避免覆盖已有数据
        let result = tx.execute(
            "INSERT OR IGNORE INTO connections (id, name, host, port, username, password, key_file, group_name, tags, key_passphrase, auth_method, jump_host_id, updated_at, color)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, CURRENT_TIMESTAMP, ?13)",
            rusqlite::params![
                record.id,
                record.name,
                record.host,
                record.port,
                record.username,
                encrypted_password,
                record.key_file,
                record.group_name,
                record.tags,
                encrypted_passphrase,
                record.auth_method,
                record.jump_host_id,
                record.color,
            ],
        );

        if let Ok(rows_affected) = result {
            if rows_affected > 0 {
                migrated_count += 1;
            }
        }
    }

    // 标记迁移完成
    tx.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES ('localstorage_migrated', 'true')",
        [],
    )
    .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())?;

    if migrated_count > 0 {
        println!(
            "[Database] Migrated {} connections from localStorage ({} skipped, already exist)",
            migrated_count,
            total_count - migrated_count
        );
    } else if existing_count > 0 {
        println!(
            "[Database] Skipped localStorage migration: {} connections already in database",
            existing_count
        );
    }

    Ok(migrated_count)
}

#[tauri::command]
pub fn record_connection_history(id: String) -> Result<(), String> {
    let conn = get_db()?;
    let now = chrono::Utc::now().to_rfc3339();

    conn.execute(
        "UPDATE connections SET last_connected_at = ? WHERE id = ?",
        [&now, &id],
    )
    .map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
pub fn get_recent_connections(limit: Option<usize>) -> Result<Vec<ConnectionRecord>, String> {
    let conn = get_db()?;
    let limit = limit.unwrap_or(10);

    let mut stmt = conn.prepare(
        "SELECT id, name, host, port, username, password, key_file, group_name, tags, last_connected_at, created_at, updated_at, sort_order, key_passphrase, auth_method, jump_host_id, color FROM connections WHERE last_connected_at IS NOT NULL ORDER BY last_connected_at DESC LIMIT ?"
    ).map_err(|e| e.to_string())?;

    let connections = stmt
        .query_map([limit as i32], |row| {
            let password_encrypted: Option<String> = row.get(5)?;
            let password = password_encrypted.and_then(|enc| decrypt_password(&enc));
            let passphrase_encrypted: Option<String> = row.get(13)?;
            let key_passphrase = passphrase_encrypted.and_then(|enc| decrypt_password(&enc));

            Ok(ConnectionRecord {
                id: row.get(0)?,
                name: row.get(1)?,
                host: row.get(2)?,
                port: row.get(3)?,
                username: row.get(4)?,
                password,
                key_file: row.get(6)?,
                key_passphrase,
                auth_method: row.get(14)?,
                jump_host_id: row.get(15)?,
                color: row.get(16)?,
                group_name: row.get(7)?,
                tags: row.get(8)?,
                last_connected_at: row.get(9)?,
                created_at: row.get(10)?,
                updated_at: row.get(11)?,
                sort_order: row.get(12)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(connections)
}

#[tauri::command]
pub fn update_connection_order(order: Vec<(String, i32)>) -> Result<bool, String> {
    let conn = get_db()?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;

    for (id, sort_order) in order {
        tx.execute(
            "UPDATE connections SET sort_order = ? WHERE id = ?",
            rusqlite::params![sort_order, id],
        )
        .map_err(|e| e.to_string())?;
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}

const MAX_HISTORY_PER_CONNECTION: i32 = 1000;
const MAX_GLOBAL_HISTORY: i32 = 2000;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CommandHistoryRecord {
    pub text: String,
    pub timestamp: i64,
    pub count: i32,
}

#[tauri::command]
pub fn get_all_command_history() -> Result<Vec<CommandHistoryRecord>, String> {
    let conn = get_db()?;

    let mut stmt = conn
        .prepare(
            "SELECT text, MAX(timestamp) AS timestamp, SUM(count) AS count
             FROM command_history
             GROUP BY text
             ORDER BY timestamp DESC
             LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;

    let records = stmt
        .query_map(rusqlite::params![MAX_GLOBAL_HISTORY], |row| {
            Ok(CommandHistoryRecord {
                text: row.get(0)?,
                timestamp: row.get(1)?,
                count: row.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(records)
}

#[tauri::command]
pub fn get_command_history(connection_id: String) -> Result<Vec<CommandHistoryRecord>, String> {
    let conn = get_db()?;

    let mut stmt = conn
        .prepare(
            "SELECT text, timestamp, count FROM command_history 
             WHERE connection_id = ?1 
             ORDER BY timestamp DESC 
             LIMIT ?2",
        )
        .map_err(|e| e.to_string())?;

    let records = stmt
        .query_map(
            rusqlite::params![connection_id, MAX_HISTORY_PER_CONNECTION],
            |row| {
                Ok(CommandHistoryRecord {
                    text: row.get(0)?,
                    timestamp: row.get(1)?,
                    count: row.get(2)?,
                })
            },
        )
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(records)
}

#[tauri::command]
pub fn save_command(connection_id: String, text: String) -> Result<(), String> {
    let conn = get_db()?;
    let now = chrono::Utc::now().timestamp_millis();

    conn.execute(
        "INSERT INTO command_history (connection_id, text, timestamp, count) 
         VALUES (?1, ?2, ?3, 1)
         ON CONFLICT(connection_id, text) DO UPDATE SET 
           timestamp = excluded.timestamp,
           count = MIN(count + 1, 999)",
        rusqlite::params![connection_id, text, now],
    )
    .map_err(|e| e.to_string())?;

    cleanup_old_history(&conn, &connection_id)?;

    Ok(())
}

#[tauri::command]
pub fn clear_command_history(connection_id: String) -> Result<(), String> {
    let conn = get_db()?;

    conn.execute(
        "DELETE FROM command_history WHERE connection_id = ?1",
        [connection_id],
    )
    .map_err(|e| e.to_string())?;

    Ok(())
}

fn cleanup_old_history(conn: &Connection, connection_id: &str) -> Result<(), String> {
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM command_history WHERE connection_id = ?1",
            [connection_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;

    if count > MAX_HISTORY_PER_CONNECTION as i64 {
        let delete_count = count - MAX_HISTORY_PER_CONNECTION as i64;
        conn.execute(
            "DELETE FROM command_history WHERE id IN (
                SELECT id FROM command_history 
                WHERE connection_id = ?1 
                ORDER BY timestamp ASC 
                LIMIT ?2
            )",
            rusqlite::params![connection_id, delete_count],
        )
        .map_err(|e| e.to_string())?;
    }

    Ok(())
}

const COMMAND_HISTORY_EXPIRE_DAYS: i64 = 90;

fn cleanup_expired_command_history(conn: &Connection) -> Result<usize, String> {
    let expire_threshold =
        chrono::Utc::now().timestamp_millis() - (COMMAND_HISTORY_EXPIRE_DAYS * 24 * 60 * 60 * 1000);

    let deleted = conn
        .execute(
            "DELETE FROM command_history WHERE timestamp < ?1",
            [expire_threshold],
        )
        .map_err(|e| e.to_string())?;

    if deleted > 0 {
        println!(
            "[Database] Cleaned up {} expired command history records (older than {} days)",
            deleted, COMMAND_HISTORY_EXPIRE_DAYS
        );
    }

    Ok(deleted)
}

fn cleanup_invalid_command_history(conn: &Connection) -> Result<(), String> {
    let deleted = conn
        .execute("DELETE FROM command_history WHERE text LIKE '%\t%'", [])
        .map_err(|e| e.to_string())?;

    if deleted > 0 {
        println!(
            "[Database] Cleaned up {} invalid command history records (containing tab characters)",
            deleted
        );
    }

    Ok(())
}

fn cleanup_orphaned_command_history(conn: &Connection) -> Result<usize, String> {
    let deleted = conn
        .execute(
            "DELETE FROM command_history WHERE connection_id NOT IN (SELECT id FROM connections)",
            [],
        )
        .map_err(|e| e.to_string())?;

    if deleted > 0 {
        println!(
            "[Database] Cleaned up {} orphaned command history records (connection no longer exists)",
            deleted
        );
    }

    Ok(deleted)
}

#[tauri::command]
pub fn cleanup_command_history() -> Result<CleanupResult, String> {
    let conn = get_db()?;

    let expired = cleanup_expired_command_history(&conn)?;
    let orphaned = cleanup_orphaned_command_history(&conn)?;

    Ok(CleanupResult { expired, orphaned })
}

// ============ 命令片段库（Pro 功能）============

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Snippet {
    pub id: String,
    pub title: String,
    pub command: String,
    pub description: Option<String>,
    pub category: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub sort_order: i64,
}

/// 生成 snippet id
fn generate_snippet_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("snippet-{}", ts)
}

#[tauri::command]
pub fn list_snippets(category: Option<String>) -> Result<Vec<Snippet>, String> {
    let conn = get_db()?;
    let mut stmt = if category.is_some() {
        conn.prepare(
            "SELECT id, title, command, description, category, created_at, updated_at, sort_order
             FROM snippets WHERE category = ? ORDER BY sort_order ASC, updated_at DESC",
        )
        .map_err(|e| e.to_string())?
    } else {
        conn.prepare(
            "SELECT id, title, command, description, category, created_at, updated_at, sort_order
             FROM snippets ORDER BY sort_order ASC, updated_at DESC",
        )
        .map_err(|e| e.to_string())?
    };

    let map_row = |row: &rusqlite::Row| -> rusqlite::Result<Snippet> {
        Ok(Snippet {
            id: row.get(0)?,
            title: row.get(1)?,
            command: row.get(2)?,
            description: row.get(3)?,
            category: row.get(4)?,
            created_at: row.get(5)?,
            updated_at: row.get(6)?,
            sort_order: row.get(7)?,
        })
    };

    let snippets = if let Some(cat) = category {
        stmt.query_map([&cat], map_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    } else {
        stmt.query_map([], map_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };

    Ok(snippets)
}

#[tauri::command]
pub fn save_snippet(
    id: Option<String>,
    title: String,
    command: String,
    description: Option<String>,
    category: Option<String>,
) -> Result<String, String> {
    let conn = get_db()?;
    let now = chrono::Utc::now().timestamp();
    let snippet_id = id.unwrap_or_else(generate_snippet_id);

    conn.execute(
        "INSERT INTO snippets (id, title, command, description, category, created_at, updated_at, sort_order)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0)
         ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            command = excluded.command,
            description = excluded.description,
            category = excluded.category,
            updated_at = excluded.updated_at",
        rusqlite::params![snippet_id, title, command, description, category, now, now],
    )
    .map_err(|e| e.to_string())?;

    Ok(snippet_id)
}

#[tauri::command]
pub fn delete_snippet(id: String) -> Result<bool, String> {
    let conn = get_db()?;
    conn.execute("DELETE FROM snippets WHERE id = ?", [&id])
        .map_err(|e| e.to_string())?;
    Ok(true)
}

// ============ AI 对话历史（Pro 功能 ai_assistant）============

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConversation {
    pub id: String,
    pub title: String,
    pub connection_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiMessage {
    pub id: String,
    pub conversation_id: String,
    /// user | assistant | system
    pub role: String,
    pub content: String,
    /// JSON：本轮附带的终端上下文快照（仅 user 消息可能有）
    pub context: Option<String>,
    pub created_at: i64,
}

fn generate_ai_id(prefix: &str) -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{}", prefix, ts)
}

/// 列出对话（按 updated_at 倒序）。可按 connection_id 筛选。
#[tauri::command]
pub fn list_ai_conversations(connection_id: Option<String>) -> Result<Vec<AiConversation>, String> {
    let conn = get_db()?;
    let mut stmt = if connection_id.is_some() {
        conn.prepare(
            "SELECT id, title, connection_id, created_at, updated_at
             FROM ai_conversations WHERE connection_id = ?1
             ORDER BY updated_at DESC",
        )
        .map_err(|e| e.to_string())?
    } else {
        conn.prepare(
            "SELECT id, title, connection_id, created_at, updated_at
             FROM ai_conversations ORDER BY updated_at DESC",
        )
        .map_err(|e| e.to_string())?
    };

    let map_row = |row: &rusqlite::Row| -> rusqlite::Result<AiConversation> {
        Ok(AiConversation {
            id: row.get(0)?,
            title: row.get(1)?,
            connection_id: row.get(2)?,
            created_at: row.get(3)?,
            updated_at: row.get(4)?,
        })
    };

    let convs = if let Some(cid) = connection_id {
        stmt.query_map([&cid], map_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    } else {
        stmt.query_map([], map_row)
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };

    Ok(convs)
}

/// 创建新对话
#[tauri::command]
pub fn create_ai_conversation(
    title: String,
    connection_id: Option<String>,
) -> Result<AiConversation, String> {
    let conn = get_db()?;
    let now = chrono::Utc::now().timestamp();
    let id = generate_ai_id("aiconv");

    conn.execute(
        "INSERT INTO ai_conversations (id, title, connection_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?4)",
        rusqlite::params![id, title, connection_id, now],
    )
    .map_err(|e| e.to_string())?;

    Ok(AiConversation {
        id,
        title,
        connection_id,
        created_at: now,
        updated_at: now,
    })
}

/// 重命名对话
#[tauri::command]
pub fn rename_ai_conversation(id: String, title: String) -> Result<bool, String> {
    let conn = get_db()?;
    let now = chrono::Utc::now().timestamp();
    conn.execute(
        "UPDATE ai_conversations SET title = ?1, updated_at = ?2 WHERE id = ?3",
        rusqlite::params![title, now, id],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

/// 删除对话（级联删其所有消息）
#[tauri::command]
pub fn delete_ai_conversation(id: String) -> Result<bool, String> {
    let conn = get_db()?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM ai_messages WHERE conversation_id = ?1", [&id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM ai_conversations WHERE id = ?1", [&id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}

/// 清空对话的所有消息（保留对话壳，标题不变）
#[tauri::command]
pub fn clear_ai_messages(id: String) -> Result<bool, String> {
    let conn = get_db()?;
    conn.execute("DELETE FROM ai_messages WHERE conversation_id = ?1", [&id])
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// 读取对话的所有消息（按时间正序）
#[tauri::command]
pub fn get_ai_messages(conversation_id: String) -> Result<Vec<AiMessage>, String> {
    let conn = get_db()?;
    let mut stmt = conn
        .prepare(
            "SELECT id, conversation_id, role, content, context, created_at
             FROM ai_messages WHERE conversation_id = ?1 ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;

    let messages = stmt
        .query_map(
            [&conversation_id],
            |row| {
                Ok(AiMessage {
                    id: row.get(0)?,
                    conversation_id: row.get(1)?,
                    role: row.get(2)?,
                    content: row.get(3)?,
                    context: row.get(4)?,
                    created_at: row.get(5)?,
                })
            },
        )
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(messages)
}

/// 追加一条消息到对话，并更新对话的 updated_at
#[tauri::command]
pub fn save_ai_message(
    conversation_id: String,
    role: String,
    content: String,
    context: Option<String>,
) -> Result<AiMessage, String> {
    let conn = get_db()?;
    let now = chrono::Utc::now().timestamp();
    let id = generate_ai_id("aimsg");

    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO ai_messages (id, conversation_id, role, content, context, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![id, conversation_id, role, content, context, now],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE ai_conversations SET updated_at = ?1 WHERE id = ?2",
        rusqlite::params![now, conversation_id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;

    Ok(AiMessage {
        id,
        conversation_id,
        role,
        content,
        context,
        created_at: now,
    })
}

// ============ MCP 操作日志 ============

/// MCP 日志记录（camelCase，前端直接用）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpLog {
    pub id: i64,
    pub operation: String,
    pub connection_id: Option<String>,
    pub details: String,
    pub success: bool,
    pub error: Option<String>,
    pub result: Option<String>,
    pub created_at: i64,
}

/// MCP 日志保留上限（条数）
const MCP_LOGS_MAX_ROWS: i64 = 10000;
/// MCP 日志过期天数
const MCP_LOGS_EXPIRE_DAYS: i64 = 30;

/// 写入一条 MCP 操作日志（供 api.rs 的 emit_operation 调用）。
/// pub(crate) — 不暴露为 Tauri 命令，仅后端内部使用。
pub(crate) fn save_mcp_log(
    operation: &str,
    connection_id: Option<&str>,
    details: &str,
    success: bool,
    error: Option<&str>,
    result: Option<&str>,
) {
    let conn = match get_db() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[MCP] Failed to get DB for log: {}", e);
            return;
        }
    };
    let now = chrono::Utc::now().timestamp_millis();
    if let Err(e) = conn.execute(
        "INSERT INTO mcp_logs (operation, connection_id, details, success, error, result, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            operation,
            connection_id,
            details,
            success as i32,
            error,
            result,
            now
        ],
    ) {
        eprintln!("[MCP] Failed to save log: {}", e);
        return;
    }
    cleanup_mcp_logs(&conn);
}

/// 清理过期 + 超量 MCP 日志。非致命：失败只打日志。
pub(crate) fn cleanup_mcp_logs(conn: &Connection) {
    let expire_threshold =
        chrono::Utc::now().timestamp_millis() - (MCP_LOGS_EXPIRE_DAYS * 24 * 60 * 60 * 1000);
    let _ = conn.execute(
        "DELETE FROM mcp_logs WHERE created_at < ?1",
        [expire_threshold],
    );
    let _ = conn.execute(
        "DELETE FROM mcp_logs WHERE id NOT IN (
            SELECT id FROM mcp_logs ORDER BY created_at DESC LIMIT ?1
        )",
        [MCP_LOGS_MAX_ROWS],
    );
}

/// 启动时清理过期日志（init_database 中调用）
fn cleanup_expired_mcp_logs(conn: &Connection) {
    cleanup_mcp_logs(conn);
}

/// 查询 MCP 日志（分页 + 可选成功/失败过滤），按时间倒序。
#[tauri::command]
pub fn list_mcp_logs(
    limit: Option<i64>,
    offset: Option<i64>,
    filter_success: Option<bool>,
) -> Result<Vec<McpLog>, String> {
    let conn = get_db()?;
    let limit = limit.unwrap_or(200).min(1000).max(1);
    let offset = offset.unwrap_or(0).max(0);

    let mut stmt = match filter_success {
        Some(true) => conn
            .prepare(
                "SELECT id, operation, connection_id, details, success, error, result, created_at
                 FROM mcp_logs WHERE success = 1
                 ORDER BY created_at DESC LIMIT ?1 OFFSET ?2",
            )
            .map_err(|e| e.to_string())?,
        Some(false) => conn
            .prepare(
                "SELECT id, operation, connection_id, details, success, error, result, created_at
                 FROM mcp_logs WHERE success = 0
                 ORDER BY created_at DESC LIMIT ?1 OFFSET ?2",
            )
            .map_err(|e| e.to_string())?,
        None => conn
            .prepare(
                "SELECT id, operation, connection_id, details, success, error, result, created_at
                 FROM mcp_logs
                 ORDER BY created_at DESC LIMIT ?1 OFFSET ?2",
            )
            .map_err(|e| e.to_string())?,
    };

    let logs = stmt
        .query_map(rusqlite::params![limit, offset], |row| {
            Ok(McpLog {
                id: row.get(0)?,
                operation: row.get(1)?,
                connection_id: row.get(2)?,
                details: row.get(3)?,
                success: row.get::<_, i32>(4)? != 0,
                error: row.get(5)?,
                result: row.get(6)?,
                created_at: row.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    Ok(logs)
}

/// 统计 MCP 日志（成功数/失败数/总数）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpLogStats {
    pub total: i64,
    pub success: i64,
    pub failed: i64,
}

#[tauri::command]
pub fn count_mcp_logs() -> Result<McpLogStats, String> {
    let conn = get_db()?;
    let total: i64 = conn
        .query_row("SELECT COUNT(*) FROM mcp_logs", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let success: i64 = conn
        .query_row("SELECT COUNT(*) FROM mcp_logs WHERE success = 1", [], |row| {
            row.get(0)
        })
        .map_err(|e| e.to_string())?;
    Ok(McpLogStats {
        total,
        success,
        failed: total - success,
    })
}

/// 清空所有 MCP 日志
#[tauri::command]
pub fn clear_mcp_logs() -> Result<bool, String> {
    let conn = get_db()?;
    conn.execute("DELETE FROM mcp_logs", [])
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::sync::{Arc, Mutex as StdMutex};

    fn init_test_db() -> Arc<StdMutex<Connection>> {
        let conn = Connection::open_in_memory().expect("Failed to create in-memory DB");
        create_test_schema(&conn);
        Arc::new(StdMutex::new(conn))
    }

    /// 临时文件库（WAL + busy_timeout），供需要两个连接的并发测试用；每个 tag 一个目录
    /// （Connection 不是 Sync，各线程自己打开；这里返回库文件所在目录）
    fn init_test_db_file(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("iterminal-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.pragma_update(None, "busy_timeout", &3000).unwrap();
        conn.pragma_update(None, "journal_mode", &"WAL").unwrap();
        create_test_schema(&conn);
        drop(conn);
        dir
    }

    fn open_test_db_file(dir: &std::path::Path) -> Connection {
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.pragma_update(None, "busy_timeout", &3000).unwrap();
        conn
    }

    fn create_test_schema(conn: &Connection) {
        conn.execute(
            "CREATE TABLE IF NOT EXISTS connections (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                host TEXT NOT NULL,
                port INTEGER DEFAULT 22,
                username TEXT NOT NULL,
                password TEXT,
                key_file TEXT,
                key_passphrase TEXT,
                auth_method TEXT,
                jump_host_id TEXT,
                color TEXT,
                group_name TEXT,
                tags TEXT,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
                sort_order INTEGER DEFAULT 0
            )",
            [],
        )
        .expect("Failed to create connections table");

        conn.execute(
            "CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT
            )",
            [],
        )
        .expect("Failed to create settings table");
    }

    fn save_connection_test(
        db: &Arc<StdMutex<Connection>>,
        connection: &ConnectionRecord,
    ) -> Result<bool, String> {
        let conn = db.lock().map_err(|e| e.to_string())?;

        let encrypted_password = connection.password.as_ref().map(|p| encrypt_password(p));

        let encrypted_passphrase = connection.key_passphrase.as_ref().map(|p| encrypt_password(p));

        conn.execute(
            "INSERT OR REPLACE INTO connections (id, name, host, port, username, password, key_file, group_name, tags, key_passphrase, auth_method, jump_host_id, updated_at, sort_order, color)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, CURRENT_TIMESTAMP, ?13, ?14)",
            rusqlite::params![
                connection.id,
                connection.name,
                connection.host,
                connection.port,
                connection.username,
                encrypted_password,
                connection.key_file,
                connection.group_name,
                connection.tags,
                encrypted_passphrase,
                connection.auth_method,
                connection.jump_host_id,
                connection.sort_order,
                connection.color,
            ],
        ).map_err(|e| e.to_string())?;

        Ok(true)
    }

    fn get_connections_test(
        db: &Arc<StdMutex<Connection>>,
    ) -> Result<Vec<ConnectionRecord>, String> {
        let conn = db.lock().map_err(|e| e.to_string())?;

        let mut stmt = conn.prepare(
            "SELECT id, name, host, port, username, password, key_file, group_name, tags, created_at, updated_at, sort_order, key_passphrase, auth_method, jump_host_id, color FROM connections ORDER BY name"
        ).map_err(|e| e.to_string())?;

        let connections = stmt
            .query_map([], |row| {
                let password_encrypted: Option<String> = row.get(5)?;
                let password = password_encrypted.and_then(|enc| decrypt_password(&enc));
                let passphrase_encrypted: Option<String> = row.get(12)?;
                let key_passphrase = passphrase_encrypted.and_then(|enc| decrypt_password(&enc));

                Ok(ConnectionRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    host: row.get(2)?,
                    port: row.get(3)?,
                    username: row.get(4)?,
                    password,
                    key_file: row.get(6)?,
                    key_passphrase,
                    auth_method: row.get(13)?,
                    jump_host_id: row.get(14)?,
                    color: row.get(15)?,
                    group_name: row.get(7)?,
                    tags: row.get(8)?,
                    last_connected_at: None,
                    created_at: row.get(9)?,
                    updated_at: row.get(10)?,
                    sort_order: row.get(11)?,
                })
            })
            .map_err(|e| e.to_string())?;

        let result: Vec<ConnectionRecord> = connections.filter_map(|c| c.ok()).collect();
        Ok(result)
    }

    fn delete_connection_test(db: &Arc<StdMutex<Connection>>, id: &str) -> Result<bool, String> {
        let conn = db.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM connections WHERE id = ?1", [id])
            .map_err(|e| e.to_string())?;
        Ok(true)
    }

    #[test]
    fn test_save_and_get_connection() {
        let db = init_test_db();

        let conn = ConnectionRecord {
            id: "conn-1".to_string(),
            name: "Test Server".to_string(),
            host: "192.168.1.1".to_string(),
            port: 22,
            username: "root".to_string(),
            password: Some("secret123".to_string()),
            key_file: None,
            key_passphrase: None,
            auth_method: None,
            jump_host_id: None,
            color: None,
            group_name: Some("Production".to_string()),
            tags: Some(r#"["tag1","tag2"]"#.to_string()),
            last_connected_at: None,
            created_at: None,
            updated_at: None,
            sort_order: None,
        };

        save_connection_test(&db, &conn).unwrap();

        let connections = get_connections_test(&db).unwrap();
        assert_eq!(connections.len(), 1);
        assert_eq!(connections[0].id, "conn-1");
        assert_eq!(connections[0].name, "Test Server");
        assert_eq!(connections[0].password, Some("secret123".to_string()));
    }

    #[test]
    fn test_connection_color_roundtrip() {
        let db = init_test_db();

        // 设了颜色的能原样读回
        let mut conn = ConnectionRecord {
            id: "conn-1".to_string(),
            name: "Prod".to_string(),
            host: "192.168.1.1".to_string(),
            port: 22,
            username: "root".to_string(),
            password: None,
            key_file: None,
            key_passphrase: None,
            auth_method: None,
            jump_host_id: None,
            color: Some("red".to_string()),
            group_name: Some("生产环境".to_string()),
            tags: None,
            last_connected_at: None,
            created_at: None,
            updated_at: None,
            sort_order: None,
        };
        save_connection_test(&db, &conn).unwrap();
        let color = get_connections_test(&db).unwrap().remove(0).color;
        assert_eq!(color.as_deref(), Some("red"));

        // 清掉颜色再保存，读到的要是 None（老数据这一列本来也是 NULL）
        conn.color = None;
        save_connection_test(&db, &conn).unwrap();
        let color = get_connections_test(&db).unwrap().remove(0).color;
        assert_eq!(color, None);
    }

    #[test]
    fn test_password_encryption_in_db() {
        let db = init_test_db();

        let conn = ConnectionRecord {
            id: "conn-1".to_string(),
            name: "Test".to_string(),
            host: "localhost".to_string(),
            port: 22,
            username: "user".to_string(),
            password: Some("my_password".to_string()),
            key_file: None,
            key_passphrase: None,
            auth_method: None,
            jump_host_id: None,
            color: None,
            group_name: None,
            tags: None,
            last_connected_at: None,
            created_at: None,
            updated_at: None,
            sort_order: None,
        };

        save_connection_test(&db, &conn).unwrap();

        let connections = get_connections_test(&db).unwrap();
        assert_eq!(connections[0].password, Some("my_password".to_string()));
    }

    #[test]
    fn test_delete_connection() {
        let db = init_test_db();

        let conn = ConnectionRecord {
            id: "conn-1".to_string(),
            name: "Test".to_string(),
            host: "localhost".to_string(),
            port: 22,
            username: "user".to_string(),
            password: None,
            key_file: None,
            key_passphrase: None,
            auth_method: None,
            jump_host_id: None,
            color: None,
            group_name: None,
            tags: None,
            last_connected_at: None,
            created_at: None,
            updated_at: None,
            sort_order: None,
        };

        save_connection_test(&db, &conn).unwrap();
        assert_eq!(get_connections_test(&db).unwrap().len(), 1);

        delete_connection_test(&db, "conn-1").unwrap();
        assert_eq!(get_connections_test(&db).unwrap().len(), 0);
    }

    #[test]
    fn test_update_connection() {
        let db = init_test_db();

        let conn = ConnectionRecord {
            id: "conn-1".to_string(),
            name: "Original".to_string(),
            host: "localhost".to_string(),
            port: 22,
            username: "user".to_string(),
            password: None,
            key_file: None,
            key_passphrase: None,
            auth_method: None,
            jump_host_id: None,
            color: None,
            group_name: None,
            tags: None,
            last_connected_at: None,
            created_at: None,
            updated_at: None,
            sort_order: None,
        };

        save_connection_test(&db, &conn).unwrap();

        let updated = ConnectionRecord {
            id: "conn-1".to_string(),
            name: "Updated".to_string(),
            host: "192.168.1.1".to_string(),
            port: 2222,
            username: "admin".to_string(),
            password: Some("newpass".to_string()),
            key_file: None,
            key_passphrase: None,
            auth_method: None,
            jump_host_id: None,
            color: None,
            group_name: Some("Production".to_string()),
            tags: None,
            last_connected_at: None,
            created_at: None,
            updated_at: None,
            sort_order: None,
        };

        save_connection_test(&db, &updated).unwrap();

        let connections = get_connections_test(&db).unwrap();
        assert_eq!(connections.len(), 1);
        assert_eq!(connections[0].name, "Updated");
        assert_eq!(connections[0].host, "192.168.1.1");
        assert_eq!(connections[0].port, 2222);
        assert_eq!(connections[0].password, Some("newpass".to_string()));
    }

    #[test]
    fn test_settings_crud() {
        let db = init_test_db();
        let conn = db.lock().unwrap();

        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('theme', 'dark')",
            [],
        )
        .unwrap();

        let result: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'theme'",
                [],
                |row| row.get(0),
            )
            .ok();

        assert_eq!(result, Some("dark".to_string()));

        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('theme', 'light')",
            [],
        )
        .unwrap();

        let updated: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'theme'",
                [],
                |row| row.get(0),
            )
            .ok();

        assert_eq!(updated, Some("light".to_string()));
    }

    #[test]
    fn test_multiple_connections() {
        let db = init_test_db();

        for i in 1..=5 {
            let conn = ConnectionRecord {
                id: format!("conn-{}", i),
                name: format!("Server {}", i),
                host: format!("192.168.1.{}", i),
                port: 22,
                username: "root".to_string(),
                password: Some(format!("pass{}", i)),
                key_file: None,
                key_passphrase: None,
                auth_method: None,
                jump_host_id: None,
                color: None,
                group_name: None,
                tags: None,
            last_connected_at: None,
            created_at: None,
            updated_at: None,
            sort_order: None,
        };

        save_connection_test(&db, &conn).unwrap();
        }

        let connections = get_connections_test(&db).unwrap();
        assert_eq!(connections.len(), 5);

        for conn in &connections {
            assert!(conn.password.is_some());
            let password = conn.password.as_ref().unwrap();
            assert!(password.starts_with("pass"));
        }
    }

    // ============ 导出 / 导入（密码选项 + 设置白名单） ============

    fn sample_connection(id: &str) -> ConnectionRecord {
        ConnectionRecord {
            id: id.to_string(),
            name: format!("Server {}", id),
            host: "10.0.0.1".to_string(),
            port: 22,
            username: "root".to_string(),
            password: Some("login-secret".to_string()),
            key_file: Some("/root/.ssh/id_ed25519".to_string()),
            key_passphrase: Some("passphrase-secret".to_string()),
            auth_method: Some("password".to_string()),
            jump_host_id: None,
            color: Some("red".to_string()),
            group_name: Some("prod".to_string()),
            tags: Some(r#"["tag1"]"#.to_string()),
            last_connected_at: None,
            created_at: None,
            updated_at: Some("2026-01-01 00:00:00".to_string()),
            sort_order: Some(0),
        }
    }

    fn setting_value(conn: &Connection, key: &str) -> Option<String> {
        conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .ok()
    }

    #[test]
    fn test_export_connections_without_flag_strips_secrets() {
        let json = export_connections_json(vec![sample_connection("c1")], None, false).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        let c = &v["connections"][0];
        assert!(c["password"].is_null());
        assert!(c["key_passphrase"].is_null());
        // 其它字段和结构保持原样
        assert_eq!(c["name"], "Server c1");
        assert_eq!(c["key_file"], "/root/.ssh/id_ed25519");
        assert_eq!(c["color"], "red");
        assert_eq!(c["auth_method"], "password");
        assert_eq!(v["version"], "1.0");
    }

    #[test]
    fn test_export_connections_with_flag_keeps_secrets() {
        let json = export_connections_json(vec![sample_connection("c1")], None, true).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["connections"][0]["password"], "login-secret");
        assert_eq!(v["connections"][0]["key_passphrase"], "passphrase-secret");
    }

    #[test]
    fn test_export_connections_json_roundtrips_through_import() {
        let db = init_test_db();
        let original = vec![sample_connection("c1"), sample_connection("c2")];

        // 默认导出（无密码）也能被 import_connections 正常导入
        let stripped = export_connections_json(original.clone(), None, false).unwrap();
        let count = import_connections_into(&db.lock().unwrap(), &stripped, false).unwrap();
        assert_eq!(count, 2);
        let got = get_connections_test(&db).unwrap();
        assert_eq!(got.len(), 2);
        assert!(got
            .iter()
            .all(|c| c.password.is_none() && c.key_passphrase.is_none()));

        // 带密码导出（可按 id 筛选），导入后密码能还原
        let with_secrets =
            export_connections_json(original, Some(vec!["c1".to_string()]), true).unwrap();
        let count = import_connections_into(&db.lock().unwrap(), &with_secrets, true).unwrap();
        assert_eq!(count, 1);
        let got = get_connections_test(&db).unwrap();
        let c1 = got.iter().find(|c| c.id == "c1").unwrap();
        assert_eq!(c1.password.as_deref(), Some("login-secret"));
        assert_eq!(c1.key_passphrase.as_deref(), Some("passphrase-secret"));
    }

    #[test]
    fn test_import_all_data_preserves_non_synced_settings() {
        let db = init_test_db();
        let conn = db.lock().unwrap();

        conn.execute_batch(
            "INSERT INTO settings (key, value) VALUES
                ('theme', 'dark'),
                ('terminal_font', 'local-mono'),
                ('ai_config', '{\"encrypted_api_key\":\"local-ai-ciphertext\"}'),
                ('mcp_api_token', 'local-mcp-token'),
                ('confirm_new_hosts', 'true'),
                ('webdav_sync_config', '{\"last_sync_at\":\"2026-01-01T00:00:00+00:00\"}');
             INSERT INTO connections (id, name, host, port, username) VALUES ('old', 'old', 'h', 22, 'u');",
        )
        .unwrap();

        let payload = serde_json::json!({
            "version": "1.0",
            "exported_at": "2026-01-02T00:00:00Z",
            "connections": [sample_connection("new")],
            "settings": {
                "theme": "light",
                "terminal_font": null,
                "terminal_font_size": 16,
                "terminal_scrollback": 5000,
                "terminal_cursor_style": null,
                "terminal_cursor_blink": true,
                "terminal_copy_on_select": null,
                "terminal_theme": null
            }
        });

        let count = import_all_data_into(&conn, &payload.to_string()).unwrap();
        assert_eq!(count, 1);

        // 同步白名单里 payload 给了值的键被覆盖
        assert_eq!(setting_value(&conn, "theme").as_deref(), Some("light"));
        assert_eq!(
            setting_value(&conn, "terminal_font_size").as_deref(),
            Some("16")
        );
        assert_eq!(
            setting_value(&conn, "terminal_scrollback").as_deref(),
            Some("5000")
        );
        assert_eq!(
            setting_value(&conn, "terminal_cursor_blink").as_deref(),
            Some("true")
        );
        // 白名单里 payload 为 null 的键保留本地原值（不能被空值清掉）
        assert_eq!(
            setting_value(&conn, "terminal_font").as_deref(),
            Some("local-mono")
        );
        // 不同步的本机设置一条都不能丢
        assert_eq!(
            setting_value(&conn, "ai_config").as_deref(),
            Some(r#"{"encrypted_api_key":"local-ai-ciphertext"}"#)
        );
        assert_eq!(
            setting_value(&conn, "mcp_api_token").as_deref(),
            Some("local-mcp-token")
        );
        assert_eq!(
            setting_value(&conn, "confirm_new_hosts").as_deref(),
            Some("true")
        );
        assert_eq!(
            setting_value(&conn, "webdav_sync_config").as_deref(),
            Some(r#"{"last_sync_at":"2026-01-01T00:00:00+00:00"}"#)
        );

        // 连接被 payload 里的全量连接替换
        let ids: Vec<String> = conn
            .prepare("SELECT id FROM connections ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        assert_eq!(ids, vec!["new".to_string()]);
    }

    #[test]
    fn test_import_all_data_without_settings_keeps_all_local_settings() {
        let db = init_test_db();
        let conn = db.lock().unwrap();
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('theme', 'dark')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('ai_config', 'keep-me')",
            [],
        )
        .unwrap();

        let payload = serde_json::json!({
            "version": "1.0",
            "exported_at": "2026-01-02T00:00:00Z",
            "connections": [],
            "settings": null
        });
        import_all_data_into(&conn, &payload.to_string()).unwrap();
        assert_eq!(setting_value(&conn, "theme").as_deref(), Some("dark"));
        assert_eq!(
            setting_value(&conn, "ai_config").as_deref(),
            Some("keep-me")
        );
    }

    #[test]
    fn test_migrate_passwords_migrates_legacy_ciphertexts() {
        use crate::db::crypto::{encrypt_legacy_v1_for_test, is_current_ciphertext};

        let db = init_test_db();
        let conn = db.lock().unwrap();
        let legacy_pw = encrypt_legacy_v1_for_test("legacy-pw");
        let legacy_pp = encrypt_legacy_v1_for_test("legacy-pp");
        let legacy_ai = encrypt_legacy_v1_for_test("sk-legacy");
        assert!(!is_current_ciphertext(&legacy_pw));

        conn.execute(
            "INSERT INTO connections (id, name, host, port, username, password, key_passphrase) VALUES ('c1', 'C1', 'h', 22, 'root', ?1, ?2)",
            rusqlite::params![legacy_pw, legacy_pp],
        )
        .unwrap();
        let ai_config = serde_json::json!({
            "base_url": "https://example.test",
            "encrypted_api_key": legacy_ai,
            "model": "m"
        });
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('ai_config', ?1)",
            [ai_config.to_string()],
        )
        .unwrap();

        migrate_passwords_if_needed(&conn).unwrap();

        let (password, pp): (String, String) = conn
            .query_row(
                "SELECT password, key_passphrase FROM connections WHERE id = 'c1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(is_current_ciphertext(&password));
        assert!(is_current_ciphertext(&pp));
        assert_eq!(decrypt_password(&password).as_deref(), Some("legacy-pw"));
        assert_eq!(decrypt_password(&pp).as_deref(), Some("legacy-pp"));

        let ai: serde_json::Value =
            serde_json::from_str(&setting_value(&conn, "ai_config").unwrap()).unwrap();
        let enc = ai["encrypted_api_key"].as_str().unwrap();
        assert!(is_current_ciphertext(enc));
        assert_eq!(decrypt_password(enc).as_deref(), Some("sk-legacy"));
        assert_eq!(ai["base_url"], "https://example.test");

        // 迁移标记生效：再跑一次不会重复加密
        migrate_passwords_if_needed(&conn).unwrap();
        let password_again: String = conn
            .query_row(
                "SELECT password FROM connections WHERE id = 'c1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(password_again, password);
    }

    /// 主密钥可用时密文换成 v3；主密钥不可用时不碰 v3。测试进程里没有真的钥匙串，
    /// 用一把固定的测试密钥直接走 migrate_secrets_with
    #[test]
    fn test_migrate_secrets_to_v3_with_master_key_and_leave_v3_alone_without_it() {
        use crate::db::crypto::{ciphertext_version, decrypt_with_backend, CiphertextVersion};

        const KEY: [u8; 32] = [5u8; 32];
        let db = init_test_db();
        let conn = db.lock().unwrap();

        // 测试进程里没有主密钥：新写的是 v2 密文
        let v2_pw = encrypt_password("pw-1");
        assert_eq!(ciphertext_version(&v2_pw), CiphertextVersion::MachineId);
        conn.execute(
            "INSERT INTO connections (id, name, host, port, username, password, key_passphrase) VALUES ('c1', 'C1', 'h', 22, 'root', ?1, NULL)",
            rusqlite::params![v2_pw],
        )
        .unwrap();
        let ai_config = serde_json::json!({
            "base_url": "https://example.test",
            "encrypted_api_key": encrypt_password("sk-1"),
            "model": "m"
        });
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('ai_config', ?1)",
            [ai_config.to_string()],
        )
        .unwrap();

        // 主密钥可用：两处都换成 v3，并且能用这把主密钥解开；其它字段原样保留
        assert_eq!(migrate_secrets_with(&conn, Some(&KEY)).unwrap(), 2);
        let password: String = conn
            .query_row(
                "SELECT password FROM connections WHERE id = 'c1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(ciphertext_version(&password), CiphertextVersion::Keychain);
        assert_eq!(
            decrypt_with_backend(Some(&KEY), &password).as_deref(),
            Some("pw-1")
        );
        let ai: serde_json::Value =
            serde_json::from_str(&setting_value(&conn, "ai_config").unwrap()).unwrap();
        let enc = ai["encrypted_api_key"].as_str().unwrap();
        assert_eq!(ciphertext_version(enc), CiphertextVersion::Keychain);
        assert_eq!(
            decrypt_with_backend(Some(&KEY), enc).as_deref(),
            Some("sk-1")
        );
        assert_eq!(ai["base_url"], "https://example.test");

        // 已经是 v3：再跑一遍没有需要改写的
        assert_eq!(migrate_secrets_with(&conn, Some(&KEY)).unwrap(), 0);

        // 主密钥不可用：v3 密文解不开，但不被改写（否则密码就永久丢了）
        assert_eq!(migrate_secrets_with(&conn, None).unwrap(), 0);
        let password_again: String = conn
            .query_row(
                "SELECT password FROM connections WHERE id = 'c1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(password_again, password);
    }

    /// 连接保存：库里那条凭据现在解不开（钥匙串不可用时的 v3 密文）时，没传密码就保留原密文。
    /// 测试进程里没有主密钥，所以用固定密钥写出的 v3 密文正好是「解不开」的
    mod locked_secrets {
        use super::*;
        use crate::db::crypto::{ciphertext_version, encrypt_with_backend, CiphertextVersion};

        const KEY: [u8; 32] = [5u8; 32];

        fn record(id: &str, name: &str) -> ConnectionRecord {
            ConnectionRecord {
                id: id.into(),
                name: name.into(),
                host: "h".into(),
                port: 22,
                username: "root".into(),
                password: None,
                key_file: None,
                key_passphrase: None,
                auth_method: None,
                jump_host_id: None,
                color: None,
                group_name: Some("prod".into()),
                tags: None,
                last_connected_at: None,
                created_at: None,
                updated_at: None,
                sort_order: None,
            }
        }

        fn insert_locked(db: &Connection) -> (String, String) {
            let password = encrypt_with_backend(Some(&KEY), "pw-1");
            let passphrase = encrypt_with_backend(Some(&KEY), "pp-1");
            assert_eq!(ciphertext_version(&password), CiphertextVersion::Keychain);
            db.execute(
                "INSERT INTO connections (id, name, host, port, username, password, key_passphrase) VALUES ('c1', 'C1', 'h', 22, 'root', ?1, ?2)",
                rusqlite::params![password, passphrase],
            )
            .unwrap();
            (password, passphrase)
        }

        fn stored(db: &Connection) -> (Option<String>, Option<String>, String) {
            db.query_row(
                "SELECT password, key_passphrase, name FROM connections WHERE id = 'c1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap()
        }

        #[test]
        fn saving_without_a_password_keeps_a_ciphertext_that_cannot_be_decrypted_right_now() {
            let db = init_test_db();
            let conn = db.lock().unwrap();
            let (password, passphrase) = insert_locked(&conn);
            assert!(is_locked_ciphertext(Some(&password)));

            // 相当于界面上只改了名称 / 分组，或批量改分组：密码字段传上来是空
            save_connection_into(&conn, &record("c1", "renamed")).unwrap();

            let (stored_password, stored_passphrase, name) = stored(&conn);
            assert_eq!(
                stored_password.as_deref(),
                Some(password.as_str()),
                "locked password must survive"
            );
            assert_eq!(stored_passphrase.as_deref(), Some(passphrase.as_str()));
            assert_eq!(name, "renamed");
        }

        #[test]
        fn saving_with_a_new_password_replaces_the_locked_one_and_clearing_a_decryptable_one_still_works(
        ) {
            let db = init_test_db();
            let conn = db.lock().unwrap();
            insert_locked(&conn);

            // 用户重新输入了密码：用当前密钥重新加密并覆盖（旧的那条本来就解不开）
            let mut edited = record("c1", "C1");
            edited.password = Some("new-pw".into());
            save_connection_into(&conn, &edited).unwrap();
            let (stored_password, stored_passphrase, _) = stored(&conn);
            assert_ne!(stored_password.as_deref(), None);
            assert_eq!(
                decrypt_password(stored_password.as_deref().unwrap()).as_deref(),
                Some("new-pw")
            );
            // 没碰私钥口令：那条解不开的口令仍然保留
            assert!(is_locked_ciphertext(stored_passphrase.as_deref()));

            // 库里的密码能正常解开时，行为与以前一致：不传密码 = 清掉
            let mut cleared = record("c1", "C1");
            cleared.password = None;
            save_connection_into(&conn, &cleared).unwrap();
            let (stored_password, _, _) = stored(&conn);
            assert_eq!(stored_password, None);
        }

        #[test]
        fn export_with_passwords_and_full_backup_refuse_while_secrets_are_locked() {
            let db = init_test_db();
            let conn = db.lock().unwrap();
            assert_eq!(locked_connection_secret_count(&conn, None).unwrap(), 0);
            assert!(ensure_no_locked_secrets(&conn, "X", None).is_ok());

            insert_locked(&conn);
            assert_eq!(locked_connection_secret_count(&conn, None).unwrap(), 2);
            let err =
                ensure_no_locked_secrets(&conn, "导出的文件会缺少这些密码", None).unwrap_err();
            assert!(err.contains("2 条凭据现在解不开"), "{err}");
            assert!(err.contains("导出的文件会缺少"), "{err}");
            assert!(
                export_all_data_from(&conn).is_err(),
                "a full backup must not silently omit passwords"
            );

            // 不带密码的导出不看这些（密码字段本来就会被抹掉）
            let data = export_connections_json(vec![record("c1", "C1")], None, false).unwrap();
            assert!(data.contains("\"password\": null"));
        }

        /// 导入文件里的一条连接（不带密码）
        fn import_payload(name: &str) -> String {
            serde_json::json!([{
                "id": "c1", "name": name, "host": "h2", "port": 22, "username": "u",
                "password": null, "key_file": null, "key_passphrase": null, "auth_method": null,
                "jump_host_id": null, "color": null, "group_name": "staging", "tags": null,
                "last_connected_at": null, "created_at": null, "updated_at": null, "sort_order": null
            }])
            .to_string()
        }

        #[test]
        fn merge_import_keeps_a_ciphertext_that_cannot_be_decrypted_right_now() {
            let db = init_test_db();
            let conn = db.lock().unwrap();
            let (password, _) = insert_locked(&conn);

            // 合并导入的文件里这条连接不带密码：其它字段照常更新，解不开的密码保留
            let count = import_connections_into(&conn, &import_payload("imported"), true).unwrap();
            assert_eq!(count, 1);
            let (stored_password, _, name) = stored(&conn);
            assert_eq!(stored_password.as_deref(), Some(password.as_str()));
            assert_eq!(name, "imported");
        }

        #[test]
        fn replacing_imports_refuse_while_secrets_are_locked() {
            let db = init_test_db();
            let conn = db.lock().unwrap();
            insert_locked(&conn);

            let err =
                import_connections_into(&conn, &import_payload("imported"), false).unwrap_err();
            assert!(err.contains("覆盖导入会把它们删除"), "{err}");
            // 全量导入的载荷是 ExportData 对象，不是数组
            let record: Vec<ConnectionRecord> =
                serde_json::from_str(&import_payload("imported")).unwrap();
            let full = serde_json::json!({
                "version": "1.0",
                "exported_at": "2026-01-01T00:00:00Z",
                "connections": [record.into_iter().next().unwrap()],
                "settings": null
            });
            let err = import_all_data_into(&conn, &full.to_string()).unwrap_err();
            assert!(err.contains("全量导入会把它们删除"), "{err}");

            // 本地数据原样保留
            let (_, passphrase, name) = stored(&conn);
            assert!(is_locked_ciphertext(passphrase.as_deref()));
            assert_eq!(name, "C1");
        }

        #[test]
        fn an_empty_string_counts_as_not_providing_a_password() {
            let db = init_test_db();
            let conn = db.lock().unwrap();
            let (password, _) = insert_locked(&conn);

            // 导入文件里的 "password": "" 等同没传：锁住的密文保留
            let mut blank = record("c1", "C1");
            blank.password = Some(String::new());
            save_connection_into(&conn, &blank).unwrap();
            assert_eq!(stored(&conn).0.as_deref(), Some(password.as_str()));

            // 库里那条能解开时：空串等同清掉，与传 None 一样
            let mut with_password = record("c1", "C1");
            with_password.password = Some("real-pw".into());
            save_connection_into(&conn, &with_password).unwrap();
            let mut blank_again = record("c1", "C1");
            blank_again.password = Some(String::new());
            save_connection_into(&conn, &blank_again).unwrap();
            assert_eq!(stored(&conn).0, None);
        }

        #[test]
        fn any_ciphertext_that_cannot_be_decrypted_is_kept_when_no_password_is_given() {
            use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};

            let db = init_test_db();
            let conn = db.lock().unwrap();
            insert_locked(&conn);
            // 别的机器写的 v2 密文：不是「暂时锁住」（不拦导出 / 导入），但同样不该在用户没碰密码时被抹掉
            let foreign = format!("v2:{}", BASE64.encode([7u8; 40]));
            conn.execute(
                "UPDATE connections SET password = ?1, key_passphrase = NULL WHERE id = 'c1'",
                [&foreign],
            )
            .unwrap();
            assert!(is_undecryptable_ciphertext(Some(&foreign)));
            assert!(!is_locked_ciphertext(Some(&foreign)));
            assert_eq!(locked_connection_secret_count(&conn, None).unwrap(), 0);

            save_connection_into(&conn, &record("c1", "renamed")).unwrap();
            assert_eq!(stored(&conn).0.as_deref(), Some(foreign.as_str()));
            assert_eq!(stored(&conn).2, "renamed");
        }

        #[test]
        fn password_export_of_a_subset_only_looks_at_the_selected_connections() {
            let db = init_test_db();
            let conn = db.lock().unwrap();
            insert_locked(&conn);
            conn.execute(
                "INSERT INTO connections (id, name, host, port, username) VALUES ('c2', 'C2', 'h', 22, 'root')",
                [],
            )
            .unwrap();

            let only_c2 = vec!["c2".to_string()];
            assert_eq!(
                locked_connection_secret_count(&conn, Some(&only_c2)).unwrap(),
                0
            );
            assert!(ensure_no_locked_secrets(&conn, "X", Some(&only_c2)).is_ok());
            let both = vec!["c1".to_string(), "c2".to_string()];
            assert!(ensure_no_locked_secrets(&conn, "X", Some(&both)).is_err());
            assert!(ensure_no_locked_secrets(&conn, "X", None).is_err());
            // 空列表 = 没有选中任何连接：不是 SQL 错误，也没有可拦的
            let none: Vec<String> = Vec::new();
            assert_eq!(
                locked_connection_secret_count(&conn, Some(&none)).unwrap(),
                0
            );
            assert!(ensure_no_locked_secrets(&conn, "X", Some(&none)).is_ok());
        }
    }

    /// 迁移用的 IMMEDIATE 事务：两个连接同时写时后者等待前者提交，而不是读后升级写锁时直接失败
    #[test]
    fn immediate_transaction_waits_for_another_writer_instead_of_failing() {
        use std::sync::mpsc;

        let dir = std::env::temp_dir().join(format!("iterminal-txn-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("txn.db");
        let setup = Connection::open(&path).unwrap();
        setup.pragma_update(None, "busy_timeout", &3000).unwrap();
        setup.pragma_update(None, "journal_mode", &"WAL").unwrap();
        setup
            .execute_batch("CREATE TABLE t (k TEXT PRIMARY KEY, v INTEGER)")
            .unwrap();

        let writer = Connection::open(&path).unwrap();
        writer.pragma_update(None, "busy_timeout", &3000).unwrap();
        let reader = Connection::open(&path).unwrap();
        reader.pragma_update(None, "busy_timeout", &3000).unwrap();

        let (locked_tx, locked_rx) = mpsc::channel();
        let holder = std::thread::spawn(move || {
            with_immediate_transaction(&writer, |tx| {
                tx.execute("INSERT INTO t (k, v) VALUES ('a', 1)", [])
                    .map_err(|e| e.to_string())?;
                locked_tx.send(()).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(400));
                Ok(())
            })
        });
        locked_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();

        // 另一个连接要写：等前者提交（约 400ms）后成功
        let started = std::time::Instant::now();
        let count = with_immediate_transaction(&reader, |tx| {
            tx.query_row("SELECT COUNT(*) FROM t", [], |r| r.get::<_, i64>(0))
                .map_err(|e| e.to_string())
        })
        .unwrap();
        holder.join().unwrap().unwrap();
        assert_eq!(count, 1);
        assert!(
            started.elapsed() >= std::time::Duration::from_millis(300),
            "must have waited for the other writer"
        );

        // 函数体失败时回滚：之后的连接看不到半截写入
        let failed = with_immediate_transaction(&reader, |tx| {
            tx.execute("INSERT INTO t (k, v) VALUES ('b', 2)", [])
                .map_err(|e| e.to_string())?;
            Err::<(), String>("boom".to_string())
        });
        assert_eq!(failed.unwrap_err(), "boom");
        let left: i64 = reader
            .query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 1);
        drop((setup, reader));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 合并导入要先读旧密文再写：另一个连接持写锁时它会等待并成功，而不是读后升级写锁时 database is locked
    #[test]
    fn merge_import_waits_for_another_writer_instead_of_failing() {
        use std::sync::mpsc;

        let dir = init_test_db_file("merge-import");
        let conn_b = open_test_db_file(&dir);

        let (locked_tx, locked_rx) = mpsc::channel();
        let holder = {
            let dir = dir.clone();
            std::thread::spawn(move || {
                let conn_a = open_test_db_file(&dir);
                with_immediate_transaction(&conn_a, |tx| {
                    tx.execute(
                        "INSERT INTO connections (id, name, host, port, username) VALUES ('c1', 'C1', 'h', 22, 'root')",
                        [],
                    )
                    .map_err(|e| e.to_string())?;
                    locked_tx.send(()).unwrap();
                    std::thread::sleep(std::time::Duration::from_millis(400));
                    Ok(())
                })
            })
        };
        locked_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();

        let payload = serde_json::json!([{
            "id": "c1", "name": "imported", "host": "h2", "port": 22, "username": "u",
            "password": null, "key_file": null, "key_passphrase": null, "auth_method": null,
            "jump_host_id": null, "color": null, "group_name": null, "tags": null,
            "last_connected_at": null, "created_at": null, "updated_at": null, "sort_order": null
        }])
        .to_string();
        let started = std::time::Instant::now();
        let count = import_connections_into(&conn_b, &payload, true).unwrap();
        holder.join().unwrap().unwrap();
        assert_eq!(count, 1);
        assert!(
            started.elapsed() >= std::time::Duration::from_millis(300),
            "must have waited for the other writer"
        );
        let name: String = conn_b
            .query_row("SELECT name FROM connections WHERE id = 'c1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(name, "imported");
        drop(conn_b);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn immediate_transaction_rolls_back_when_the_body_panics() {
        let db = init_test_db();
        let conn = db.lock().unwrap();
        conn.execute_batch("CREATE TABLE t2 (k TEXT)").unwrap();

        // 测试里故意 panic：把默认的 panic 输出静音，结束后恢复
        let previous_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            with_immediate_transaction(&conn, |tx| -> Result<(), String> {
                tx.execute("INSERT INTO t2 (k) VALUES ('x')", [])
                    .map_err(|e| e.to_string())?;
                panic!("boom");
            })
        }));
        std::panic::set_hook(previous_hook);
        assert!(outcome.is_err());

        // 守卫已回滚：没有挂着的事务、写入的行不存在，并且可以马上开始新事务
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM t2", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
        with_immediate_transaction(&conn, |tx| {
            tx.execute("INSERT INTO t2 (k) VALUES ('y')", [])
                .map(|_| ())
                .map_err(|e| e.to_string())
        })
        .unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM t2", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }
}
