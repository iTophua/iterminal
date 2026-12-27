//! 诊断信息导出：给用户 / 支持人员做问题排查用的只读快照。
//!
//! 只包含版本、平台、数据库路径、各表行数、开关状态、「是否配置」布尔值，
//! 以及凭据保护方式的概况（用的是系统钥匙串还是机器标识密钥、各版本密文各有多少条——只有条数）；
//! 绝不包含密码、私钥口令、API Key、MCP token、同步口令等敏感值，也不包含任何密文。

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::commands::db::{collect_secret_ciphertexts, current_db_path, get_db};
use crate::db::crypto::{ciphertext_version, decrypt_with_backend, master_key, CiphertextVersion};
use crate::db::keychain;

#[derive(Debug, Serialize, Deserialize)]
pub struct DiagnosticsCounts {
    pub connections: Option<u64>,
    pub snippets: Option<u64>,
    pub command_history: Option<u64>,
    pub known_hosts: Option<u64>,
    pub ai_conversations: Option<u64>,
}

/// 各版本密文的条数（连接的登录密码 / 私钥口令 + 设置里的加密字段）
#[derive(Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct CiphertextCounts {
    /// v3：系统钥匙串里的随机主密钥
    pub keychain_v3: u64,
    /// v2：按机器标识派生的密钥
    pub machine_id_v2: u64,
    /// 更早的无前缀密文（或不是密文的旧值）
    pub legacy: u64,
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
    /// 凭据由什么保护：系统钥匙串里的随机主密钥，还是按机器标识派生的密钥（附未使用钥匙串的原因）
    pub credential_storage: String,
    /// 各版本密文的条数
    pub credential_ciphertexts: CiphertextCounts,
    /// 当前进程是否拿到了钥匙串里的主密钥
    pub credential_keychain_active: bool,
    /// 钥匙串可用、却解不开的 v3 密文条数（主密钥条目被删除或更换过）
    pub credential_keychain_undecryptable: u64,
    /// 凭据方面需要提醒用户的事，例如有密文是用钥匙串主密钥加密的、但当前用不了钥匙串
    pub credential_warnings: Vec<String>,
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

/// 数一遍库里的密文各是哪个版本、有几条现在解不开；给出凭据保护方式的说明和需要提醒的事。
///
/// `master_key` 由调用方传入（正常是进程里的主密钥），便于在不访问系统钥匙串的测试里覆盖「钥匙串可用 / 不可用」两种状态
/// 凭据统计读取失败时的提醒开头；摘要据此改成「状态未知」而不是「一切正常」
const CREDENTIAL_STATS_UNAVAILABLE: &str = "无法统计库里的凭据";

fn credential_status_with(conn: &Connection, master_key: Option<&[u8; 32]>) -> CredentialStatus {
    // 诊断信息不能因为数据库出错而失败；但读不到也不能显示成「一切正常」
    let secrets = match collect_secret_ciphertexts(conn) {
        Ok(secrets) => secrets,
        Err(err) => {
            return CredentialStatus {
                keychain_active: master_key.is_some(),
                keychain_undecryptable: 0,
                storage: match master_key {
                    Some(_) => "系统钥匙串里的随机主密钥（AES-256-GCM，密文 v3）".to_string(),
                    None => format!(
                        "按机器标识派生的密钥（AES-256-GCM，密文 v2）；未使用系统钥匙串：{}",
                        keychain::unavailable_reason().unwrap_or("原因未知")
                    ),
                },
                counts: CiphertextCounts::default(),
                warnings: vec![format!(
                    "{CREDENTIAL_STATS_UNAVAILABLE}（{err}），下面的数字按 0 计，不代表没有问题"
                )],
            }
        }
    };
    let mut counts = CiphertextCounts::default();
    // 钥匙串里的主密钥可用、却解不开的 v3 密文：条目被删除或更换过，这些凭据已经找不回来
    let mut keychain_undecryptable = 0u64;
    for secret in &secrets {
        match ciphertext_version(secret) {
            CiphertextVersion::Keychain => {
                counts.keychain_v3 += 1;
                if master_key.is_some() && decrypt_with_backend(master_key, secret).is_none() {
                    keychain_undecryptable += 1;
                }
            }
            CiphertextVersion::MachineId => counts.machine_id_v2 += 1,
            CiphertextVersion::Legacy => counts.legacy += 1,
        }
    }

    let credential_storage = match master_key {
        Some(_) => "系统钥匙串里的随机主密钥（AES-256-GCM，密文 v3）".to_string(),
        None => format!(
            "按机器标识派生的密钥（AES-256-GCM，密文 v2）；未使用系统钥匙串：{}",
            keychain::unavailable_reason().unwrap_or("原因未知")
        ),
    };

    let mut credential_warnings = Vec::new();
    if keychain_undecryptable > 0 {
        credential_warnings.push(format!(
            "有 {keychain_undecryptable} 条凭据是用系统钥匙串主密钥加密的，但现在这把主密钥解不开它们：\
             钥匙串里的主密钥条目可能被删除或更换过。除非还能从钥匙串备份里找回原来的条目，\
             否则这些凭据需要重新填写（其余凭据不受影响）"
        ));
    } else if counts.keychain_v3 > 0 && master_key.is_none() {
        // 钥匙串此刻不可用：这些凭据只是暂时读不出来，库里的密文会原样保留，不会被改写
        let reason = keychain::unavailable_reason().unwrap_or("原因未知");
        credential_warnings.push(format!(
            "有 {} 条凭据是用系统钥匙串主密钥加密的，但现在用不了钥匙串（{reason}），暂时解不开；\
             钥匙串恢复可用后重新启动即可，期间它们会被原样保留",
            counts.keychain_v3
        ));
    }

    CredentialStatus {
        keychain_active: master_key.is_some(),
        keychain_undecryptable,
        storage: credential_storage,
        counts,
        warnings: credential_warnings,
    }
}

struct CredentialStatus {
    keychain_active: bool,
    keychain_undecryptable: u64,
    storage: String,
    counts: CiphertextCounts,
    warnings: Vec<String>,
}

fn build_summary(report: &DiagnosticsReport) -> String {
    format!(
        "iTerminal {}（{} {}）· 连接 {} 个 · 命令历史 {} 条 · 已知主机 {} 个 · AI 密钥{} · MCP 服务{} · 上次同步 {} · 凭据{}",
        report.app_version,
        report.os,
        report.arch,
        report.counts.connections.unwrap_or(0),
        report.counts.command_history.unwrap_or(0),
        report.counts.known_hosts.unwrap_or(0),
        if report.ai_key_configured { "已配置" } else { "未配置" },
        if report.mcp_api_running { "运行中" } else { "未运行" },
        report.sync_last_sync_at.as_deref().unwrap_or("从未"),
        if report
            .credential_warnings
            .iter()
            .any(|warning| warning.starts_with(CREDENTIAL_STATS_UNAVAILABLE))
        {
            "状态未知（统计失败）".to_string()
        } else if !report.credential_keychain_active {
            if report.credential_ciphertexts.keychain_v3 > 0 {
                // 库里有用钥匙串主密钥加密的凭据、现在却用不了钥匙串：它们此刻解不开，必须在摘要里点明
                format!(
                    "未用系统钥匙串（{} 条凭据暂时解不开）",
                    report.credential_ciphertexts.keychain_v3
                )
            } else {
                "未用系统钥匙串".to_string()
            }
        } else if report.credential_keychain_undecryptable > 0 {
            // 钥匙串可用但主密钥对不上：不能因为「钥匙串在用」就写成一切正常
            format!(
                "系统钥匙串保护（{} 条凭据已解不开）",
                report.credential_keychain_undecryptable
            )
        } else {
            "系统钥匙串保护".to_string()
        },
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

    let credential = credential_status_with(conn, master_key());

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
        credential_storage: credential.storage,
        credential_ciphertexts: credential.counts,
        credential_keychain_active: credential.keychain_active,
        credential_keychain_undecryptable: credential.keychain_undecryptable,
        credential_warnings: credential.warnings,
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

    #[test]
    fn test_diagnostics_reports_credential_storage_without_leaking_ciphertexts() {
        use crate::db::crypto::encrypt_password;

        let conn = test_conn();
        conn.execute_batch(
            "ALTER TABLE connections ADD COLUMN password TEXT;
             ALTER TABLE connections ADD COLUMN key_passphrase TEXT;
             UPDATE connections SET password = 'v3:not-a-real-ciphertext-1' WHERE id = 'c1';
             UPDATE connections SET password = 'v2:not-a-real-ciphertext-2', key_passphrase = 'v3:not-a-real-ciphertext-3' WHERE id = 'c2';",
        )
        .unwrap();
        // 测试进程里没有主密钥：新写的是 v2 密文
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('webdav_sync_config', ?1)",
            [format!(
                "{{\"password_enc\":\"{}\",\"last_sync_at\":\"2026-01-01\"}}",
                encrypt_password("sync-pass")
            )],
        )
        .unwrap();

        let report = build_report(&conn, None, false, false);
        assert_eq!(
            report.credential_ciphertexts,
            CiphertextCounts {
                keychain_v3: 2,
                machine_id_v2: 2, // c2 的密码 + 同步口令
                legacy: 1,        // 测试库里的 ai_config 是一个不是密文的旧值
            }
        );
        // 测试进程不访问系统钥匙串：说明里写明原因，并提醒有 v3 密文现在解不开
        assert!(report.credential_storage.contains("未使用系统钥匙串"));
        assert!(!report.credential_keychain_active);
        assert_eq!(report.credential_keychain_undecryptable, 0);
        assert_eq!(report.credential_warnings.len(), 1);
        assert!(report.credential_warnings[0].contains("2 条凭据"));
        assert!(report.credential_warnings[0].contains("原样保留"));
        assert!(
            !report.credential_warnings[0].contains("密码暂时"),
            "口令 / API Key / 同步口令也算在内，要说「凭据」"
        );
        assert!(report.summary.contains("凭据未用系统钥匙串"));
        // 摘要里要点明有解不开的凭据，不能因为库里有 v3 密文就写成「系统钥匙串保护」
        assert!(report
            .summary
            .contains("凭据未用系统钥匙串（2 条凭据暂时解不开）"));
        assert!(!report.summary.contains("系统钥匙串保护"));

        // 诊断 JSON 里只有条数和说明，没有任何密文
        let json = serde_json::to_string(&report).unwrap();
        assert!(!json.contains("not-a-real-ciphertext"));
        assert!(!json.contains("sync-pass"));
    }

    #[test]
    fn test_diagnostics_warns_when_the_keychain_is_active_but_cannot_decrypt_v3() {
        use crate::db::crypto::encrypt_with_backend;

        const OLD: [u8; 32] = [1u8; 32];
        const NEW: [u8; 32] = [2u8; 32];
        let conn = test_conn();
        conn.execute_batch(
            "ALTER TABLE connections ADD COLUMN password TEXT;
             ALTER TABLE connections ADD COLUMN key_passphrase TEXT;",
        )
        .unwrap();
        // 一条用「旧主密钥」加密、一条用「新主密钥」加密的 v3 密文：钥匙串条目被删除后应用会生成一把新的，
        // 旧的那条从此解不开——这和「钥匙串暂时不可用」是两回事，必须区分开报
        conn.execute(
            "UPDATE connections SET password = ?1 WHERE id = 'c1'",
            [encrypt_with_backend(Some(&OLD), "pw-1")],
        )
        .unwrap();
        conn.execute(
            "UPDATE connections SET password = ?1 WHERE id = 'c2'",
            [encrypt_with_backend(Some(&NEW), "pw-2")],
        )
        .unwrap();

        // 钥匙串可用、进程里的主密钥是 NEW：c1 解不开（找不回了），c2 正常
        let status = credential_status_with(&conn, Some(&NEW));
        assert!(status.keychain_active);
        assert_eq!(status.keychain_undecryptable, 1);
        assert_eq!(status.counts.keychain_v3, 2);
        assert_eq!(status.warnings.len(), 1);
        assert!(
            status.warnings[0].contains("1 条凭据"),
            "{}",
            status.warnings[0]
        );
        assert!(status.warnings[0].contains("被删除或更换过"));
        assert!(status.warnings[0].contains("需要重新填写"));
        assert!(
            !status.warnings[0].contains("无法找回"),
            "旧条目可能还有备份，不要把话说死"
        );
        assert!(status.storage.starts_with("系统钥匙串"));

        // 摘要不能因为「钥匙串在用」就写成一切正常
        let mut report = build_report(&conn, None, false, false);
        report.credential_keychain_active = true;
        report.credential_keychain_undecryptable = 1;
        assert!(
            build_summary(&report).contains("凭据系统钥匙串保护（1 条凭据已解不开）"),
            "{}",
            build_summary(&report)
        );
        report.credential_keychain_undecryptable = 0;
        let summary = build_summary(&report);
        assert!(summary.contains("· 凭据系统钥匙串保护"), "{summary}");
        assert!(!summary.contains("已解不开"), "{summary}");

        // 没有主密钥时是另一种状态：只是暂时解不开，不是丢了
        let status = credential_status_with(&conn, None);
        assert_eq!(status.keychain_undecryptable, 0);
        assert!(status.warnings[0].contains("暂时解不开"));

        // 说明文字里不出现任何密文
        assert!(!status.warnings[0].contains("v3:"));
    }

    #[test]
    fn test_diagnostics_credential_counts_tolerate_old_schema() {
        // 没有 password 列的库：计数为 0，不报错，也没有提醒
        let report = build_report(&test_conn(), None, false, false);
        assert_eq!(report.credential_ciphertexts.keychain_v3, 0);
        assert!(report.credential_warnings.is_empty());
        assert!(report.summary.contains("凭据未用系统钥匙串"));
    }
}
