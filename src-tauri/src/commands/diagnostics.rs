//! 诊断信息导出：给用户 / 支持人员做问题排查用的只读快照。
//!
//! 只包含版本、平台、数据库路径、各表行数、开关状态和「是否配置」布尔值；
//! 绝不包含密码、私钥口令、API Key、MCP token、同步口令等敏感值。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::commands::db::{current_db_path, get_db};

#[derive(Debug, Serialize, Deserialize)]
pub struct DiagnosticsCounts {
    pub connections: Option<u64>,
    pub snippets: Option<u64>,
    pub command_history: Option<u64>,
    pub known_hosts: Option<u64>,
    pub ai_conversations: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DiagnosticsReport {
    pub app_version: String,
    pub os: String,
    pub arch: String,
    /// 数据库文件路径（本机路径，不含凭据）
    pub database_path: Option<String>,
    pub counts: DiagnosticsCounts,
    pub mcp_api_running: bool,
    /// 只报告是否配置过，绝不回传 token 本身
    pub mcp_token_configured: bool,
    pub sync_last_sync_at: Option<String>,
    /// 只报告是否配置过，绝不回传 API Key / 密文
    pub ai_key_configured: bool,
    /// 一行给人看的中文摘要
    pub summary: String,
}

fn count_table(conn: &Connection, table: &str) -> Option<u64> {
    // 表名只来自本文件里的常量；老库缺表时返回 None，不影响其它字段
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [table],
            |row| row.get(0),
        )
        .ok()?;
    if exists == 0 {
        return None;
    }
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
        row.get(0)
    })
    .ok()
}

fn read_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
        row.get(0)
    })
    .ok()
}

/// ai_config 里是否存了加密的 API Key（只看有没有，不解密、不输出密文）。
fn ai_key_configured(conn: &Connection) -> bool {
    read_setting(conn, "ai_config")
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| {
            v.get("encrypted_api_key")
                .and_then(|k| k.as_str())
                .map(|s| !s.trim().is_empty())
        })
        .unwrap_or(false)
}

fn sync_last_sync_at(conn: &Connection) -> Option<String> {
    let raw = read_setting(conn, "webdav_sync_config")?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    value
        .get("last_sync_at")
        .and_then(|v| v.as_str())
        .map(str::to_owned)
}

fn build_summary(report: &DiagnosticsReport) -> String {
    format!(
        "iTerminal {}（{} {}）· 连接 {} 个 · 命令历史 {} 条 · 已知主机 {} 个 · AI 密钥{} · MCP 服务{} · 上次同步 {}",
        report.app_version,
        report.os,
        report.arch,
        report.counts.connections.unwrap_or(0),
        report.counts.command_history.unwrap_or(0),
        report.counts.known_hosts.unwrap_or(0),
        if report.ai_key_configured { "已配置" } else { "未配置" },
        if report.mcp_api_running { "运行中" } else { "未运行" },
        report.sync_last_sync_at.as_deref().unwrap_or("从未"),
    )
}

/// 组装诊断报告（不依赖 Tauri 运行时，便于用内存库做单测）。
fn build_report(
    conn: &Connection,
    database_path: Option<String>,
    mcp_api_running: bool,
    mcp_token_file_exists: bool,
) -> DiagnosticsReport {
    let counts = DiagnosticsCounts {
        connections: count_table(conn, "connections"),
        snippets: count_table(conn, "snippets"),
        command_history: count_table(conn, "command_history"),
        known_hosts: count_table(conn, "known_hosts"),
        ai_conversations: count_table(conn, "ai_conversations"),
    };
    let mcp_token_configured = read_setting(conn, "mcp_api_token")
        .map(|t| !t.trim().is_empty())
        .unwrap_or(false)
        || mcp_token_file_exists;

    let mut report = DiagnosticsReport {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        database_path,
        counts,
        mcp_api_running,
        mcp_token_configured,
        sync_last_sync_at: sync_last_sync_at(conn),
        ai_key_configured: ai_key_configured(conn),
        summary: String::new(),
    };
    report.summary = build_summary(&report);
    report
}

/// 收集诊断信息，成功返回 JSON 字符串（字段见 DiagnosticsReport）。
///
/// 失败返回 `Err`，让前端的 `invoke` 走 reject 分支提示用户；不要返回
/// `{"error": "..."}` 这样的「成功」字符串——前端会当成功处理并提示复制成功。
fn collect_diagnostics_json(conn: Result<Connection, String>) -> Result<String, String> {
    let conn = conn.map_err(|e| format!("数据库尚未初始化，无法收集诊断信息: {e}"))?;
    let report = build_report(
        &conn,
        current_db_path(),
        crate::commands::api::is_api_server_running_now(),
        crate::commands::api::mcp_token_file_path()
            .map(|p| p.exists())
            .unwrap_or(false),
    );

    serde_json::to_string_pretty(&report).map_err(|e| format!("序列化诊断信息失败: {e}"))
}

#[tauri::command]
pub fn collect_diagnostics() -> Result<String, String> {
    collect_diagnostics_json(get_db())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE connections (id TEXT PRIMARY KEY, name TEXT);
             CREATE TABLE snippets (id TEXT PRIMARY KEY);
             CREATE TABLE command_history (id INTEGER PRIMARY KEY);
             CREATE TABLE known_hosts (host TEXT, port INTEGER, key_type TEXT);
             CREATE TABLE ai_conversations (id TEXT PRIMARY KEY);
             INSERT INTO connections VALUES ('c1', 'n1'), ('c2', 'n2');
             INSERT INTO snippets VALUES ('s1');
             INSERT INTO command_history VALUES (1), (2), (3);
             INSERT INTO known_hosts VALUES ('h', 22, 'ssh-ed25519');
             INSERT INTO ai_conversations VALUES ('a1');
             INSERT INTO settings VALUES ('ai_config', '{\"base_url\":\"https://x\",\"encrypted_api_key\":\"AI_CIPHER_SECRET\",\"model\":\"m\"}');
             INSERT INTO settings VALUES ('mcp_api_token', 'MCP_SECRET_TOKEN');
             INSERT INTO settings VALUES ('webdav_sync_config', '{\"gist_token_enc\":\"GIST_SECRET\",\"passphrase_enc\":\"SYNC_SECRET\",\"last_sync_at\":\"2026-12-25T08:00:00+00:00\"}');",
        )
        .unwrap();
        conn
    }

    #[test]
    fn test_diagnostics_counts_and_flags() {
        let conn = test_conn();
        let report = build_report(&conn, Some("/tmp/test.db".into()), true, false);

        assert_eq!(report.app_version, env!("CARGO_PKG_VERSION"));
        assert_eq!(report.os, std::env::consts::OS);
        assert_eq!(report.arch, std::env::consts::ARCH);
        assert_eq!(report.database_path.as_deref(), Some("/tmp/test.db"));
        assert_eq!(report.counts.connections, Some(2));
        assert_eq!(report.counts.snippets, Some(1));
        assert_eq!(report.counts.command_history, Some(3));
        assert_eq!(report.counts.known_hosts, Some(1));
        assert_eq!(report.counts.ai_conversations, Some(1));
        assert!(report.mcp_api_running);
        assert!(report.mcp_token_configured);
        assert!(report.ai_key_configured);
        assert_eq!(
            report.sync_last_sync_at.as_deref(),
            Some("2026-12-25T08:00:00+00:00")
        );
        assert!(report.summary.contains("iTerminal"));
    }

    #[test]
    fn test_diagnostics_does_not_leak_secrets() {
        let conn = test_conn();
        let report = build_report(&conn, Some("/tmp/test.db".into()), false, true);
        let json = serde_json::to_string(&report).unwrap();

        // 密文、token、口令一律不能出现在诊断 JSON 里
        for secret in [
            "AI_CIPHER_SECRET",
            "MCP_SECRET_TOKEN",
            "GIST_SECRET",
            "SYNC_SECRET",
        ] {
            assert!(!json.contains(secret), "diagnostics leaked {secret}");
        }
        // 只报告「是否配置」
        assert!(json.contains("\"ai_key_configured\":true"));
        assert!(json.contains("\"mcp_token_configured\":true"));
    }

    #[test]
    fn test_diagnostics_tolerates_missing_tables_and_unconfigured() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);")
            .unwrap();
        let report = build_report(&conn, None, false, false);
        assert_eq!(report.counts.connections, None);
        assert_eq!(report.counts.snippets, None);
        assert_eq!(report.counts.command_history, None);
        assert_eq!(report.counts.known_hosts, None);
        assert_eq!(report.counts.ai_conversations, None);
        assert!(!report.ai_key_configured);
        assert!(!report.mcp_token_configured);
        assert!(report.sync_last_sync_at.is_none());
        assert!(report.database_path.is_none());
    }

    #[test]
    fn test_collect_diagnostics_json_result_contract() {
        // 数据库未初始化 → Err（前端 invoke reject，提示失败而不是「复制成功」）
        let err = collect_diagnostics_json(Err("Database not initialized".into())).unwrap_err();
        assert!(err.contains("无法收集诊断信息"), "{err}");

        // 正常路径 → Ok(JSON 字符串)，字段可解析且带摘要
        let json = collect_diagnostics_json(Ok(test_conn())).unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["app_version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(v["counts"]["connections"], 2);
        assert!(v["summary"].as_str().unwrap().contains("iTerminal"));
        assert_eq!(v["ai_key_configured"], true);
        // 返回值里仍然不能有密文 / token
        assert!(!json.contains("AI_CIPHER_SECRET"));
        assert!(!json.contains("MCP_SECRET_TOKEN"));
    }
}
