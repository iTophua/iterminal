use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Utc;
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{Emitter, Manager};

use crate::commands::db::{
    export_all_data, get_connections, get_setting_inner, import_all_data, save_setting_inner,
};
use crate::db::crypto::{decrypt_password, encrypt_password};

const SYNC_CONFIG_KEY: &str = "webdav_sync_config";
const SYNC_FILENAME: &str = "iterminal-sync.enc.json";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredSyncConfig {
    #[serde(default)]
    provider: String, // "folder" | "gist" | "webdav"
    #[serde(default)]
    folder_path: String,
    #[serde(default)]
    gist_token_enc: String,
    #[serde(default)]
    gist_id: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    username: String,
    #[serde(default)]
    password_enc: String,
    #[serde(default)]
    passphrase_enc: String,
    #[serde(default)]
    last_sync_at: Option<String>,
}

impl StoredSyncConfig {
    fn effective_provider(&self) -> &str {
        match self.provider.as_str() {
            "folder" | "gist" | "webdav" => self.provider.as_str(),
            _ => {
                if !self.url.trim().is_empty() {
                    "webdav"
                } else {
                    "folder"
                }
            }
        }
    }

    fn to_view(&self) -> SyncConfigView {
        SyncConfigView {
            provider: self.effective_provider().to_string(),
            folder_path: self.folder_path.clone(),
            gist_id: self.gist_id.clone(),
            has_gist_token: !self.gist_token_enc.is_empty(),
            url: self.url.clone(),
            username: self.username.clone(),
            has_password: !self.password_enc.is_empty(),
            has_passphrase: !self.passphrase_enc.is_empty(),
            last_sync_at: self.last_sync_at.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncConfigView {
    pub provider: String,
    pub folder_path: String,
    pub gist_id: String,
    pub has_gist_token: bool,
    pub url: String,
    pub username: String,
    pub has_password: bool,
    pub has_passphrase: bool,
    pub last_sync_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveSyncConfigInput {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub folder_path: Option<String>,
    #[serde(default)]
    pub gist_token: Option<String>,
    #[serde(default)]
    pub gist_id: Option<String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EncryptedPayload {
    version: u8,
    salt: String,
    nonce: String,
    ciphertext: String,
    updated_at: String,
}

/// 同步加密包版本：
/// - 1：历史版本，密钥 = 单次 SHA-256(salt | 域分隔串 | passphrase)，只用于解旧云备份
/// - 2：当前版本，密钥 = PBKDF2-HMAC-SHA256(passphrase, salt)
const SYNC_PAYLOAD_VERSION_V1: u8 = 1;
const SYNC_PAYLOAD_VERSION: u8 = 2;

/// v2 的 PBKDF2-HMAC-SHA256 迭代次数；与 version 2 绑定，改次数必须同时升版本。
const SYNC_KDF_ITERATIONS: u32 = 210_000;

type HmacSha256 = Hmac<Sha256>;

fn new_hmac(passphrase: &[u8]) -> HmacSha256 {
    // aes_gcm::KeyInit 也有 new_from_slice，这里显式指定 hmac::Mac 的实现
    <HmacSha256 as Mac>::new_from_slice(passphrase).expect("HMAC 支持任意长度的 key")
}

/// v1（历史）密钥派生：单次 SHA-256，仅用于解密老备份。
fn derive_key_v1(passphrase: &str, salt: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(salt);
    hasher.update(b":iterminal-e2e-sync:");
    hasher.update(passphrase.as_bytes());
    let digest = hasher.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest[..32]);
    key
}

/// PBKDF2-HMAC-SHA256（RFC 8018）：dkLen = 32 字节，只需要一个 block（T_1）。
fn pbkdf2_hmac_sha256(passphrase: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut mac = new_hmac(passphrase);
    mac.update(salt);
    mac.update(&1u32.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let mut u = [0u8; 32];
    u.copy_from_slice(&digest);
    let mut out = u;

    for _ in 1..iterations.max(1) {
        let mut mac = new_hmac(passphrase);
        mac.update(&u);
        let digest = mac.finalize().into_bytes();
        u.copy_from_slice(&digest);
        for (o, x) in out.iter_mut().zip(u.iter()) {
            *o ^= x;
        }
    }

    out
}

fn derive_key_v2(passphrase: &str, salt: &[u8]) -> [u8; 32] {
    pbkdf2_hmac_sha256(passphrase.as_bytes(), salt, SYNC_KDF_ITERATIONS)
}

pub fn encrypt_sync_payload(plaintext: &str, passphrase: &str) -> Result<String, String> {
    if passphrase.trim().is_empty() {
        return Err("请先设置端到端加密口令".to_string());
    }
    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut salt);
    rand::thread_rng().fill_bytes(&mut nonce_bytes);

    let key = derive_key_v2(passphrase, &salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| format!("初始化加密器失败: {e}"))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_bytes())
        .map_err(|e| format!("加密同步数据失败: {e}"))?;

    let payload = EncryptedPayload {
        version: SYNC_PAYLOAD_VERSION,
        salt: BASE64.encode(salt),
        nonce: BASE64.encode(nonce_bytes),
        ciphertext: BASE64.encode(ciphertext),
        updated_at: Utc::now().to_rfc3339(),
    };

    serde_json::to_string_pretty(&payload).map_err(|e| format!("序列化加密包失败: {e}"))
}

pub fn decrypt_sync_payload(raw: &str, passphrase: &str) -> Result<String, String> {
    if passphrase.trim().is_empty() {
        return Err("请先设置端到端加密口令".to_string());
    }
    let payload: EncryptedPayload =
        serde_json::from_str(raw).map_err(|e| format!("解析云端加密包失败: {e}"))?;
    let salt = BASE64
        .decode(&payload.salt)
        .map_err(|_| "云端加密包 salt 格式无效".to_string())?;
    let nonce_bytes = BASE64
        .decode(&payload.nonce)
        .map_err(|_| "云端加密包 nonce 格式无效".to_string())?;
    let ciphertext = BASE64
        .decode(&payload.ciphertext)
        .map_err(|_| "云端加密包密文格式无效".to_string())?;

    if nonce_bytes.len() != 12 {
        return Err("云端加密包 nonce 长度无效".to_string());
    }

    // 老备份（version 1）用旧 KDF 解，新备份（version 2）用 PBKDF2-HMAC-SHA256
    let key = match payload.version {
        SYNC_PAYLOAD_VERSION_V1 => derive_key_v1(passphrase, &salt),
        SYNC_PAYLOAD_VERSION => derive_key_v2(passphrase, &salt),
        other => return Err(format!("不支持的云端加密包版本: {}", other)),
    };
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| format!("初始化解密器失败: {e}"))?;
    let plaintext = cipher
        .decrypt(Nonce::from_slice(&nonce_bytes), ciphertext.as_ref())
        .map_err(|_| "解密失败：加密口令不正确或云端数据已损坏".to_string())?;

    String::from_utf8(plaintext).map_err(|_| "解密后的数据不是有效的 UTF-8 文本".to_string())
}

fn load_stored_config() -> Result<StoredSyncConfig, String> {
    match get_setting_inner(SYNC_CONFIG_KEY)? {
        Some(raw) if !raw.trim().is_empty() => {
            serde_json::from_str(&raw).map_err(|e| format!("读取同步配置失败: {e}"))
        }
        _ => Ok(StoredSyncConfig::default()),
    }
}

fn save_stored_config(cfg: &StoredSyncConfig) -> Result<(), String> {
    let raw = serde_json::to_string(cfg).map_err(|e| format!("序列化同步配置失败: {e}"))?;
    save_setting_inner(SYNC_CONFIG_KEY, &raw)
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("iTerminal")
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

fn sync_file_in_folder(folder: &str) -> Result<PathBuf, String> {
    let trimmed = folder.trim();
    if trimmed.is_empty() {
        return Err("请先选择同步文件夹".to_string());
    }
    Ok(Path::new(trimmed).join(SYNC_FILENAME))
}

fn write_sync_file_atomic(target: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建同步目录失败: {e}"))?;
    }
    let tmp = target.with_extension("json.tmp");
    std::fs::write(&tmp, content.as_bytes()).map_err(|e| format!("写入临时同步文件失败: {e}"))?;
    std::fs::rename(&tmp, target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("替换同步文件失败: {e}")
    })?;
    Ok(())
}

async fn find_existing_gist_id(client: &reqwest::Client, token: &str) -> Result<Option<String>, String> {
    let resp = client
        .get("https://api.github.com/gists?per_page=100")
        .bearer_auth(token)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("查询 GitHub Gist 失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("查询 GitHub Gist 失败（HTTP {}）", resp.status().as_u16()));
    }

    let list: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 Gist 列表失败: {e}"))?;
    if let Some(arr) = list.as_array() {
        for item in arr {
            if item
                .get("files")
                .and_then(|f| f.get(SYNC_FILENAME))
                .is_some()
            {
                if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                    return Ok(Some(id.to_string()));
                }
            }
        }
    }
    Ok(None)
}

#[tauri::command]
pub fn get_sync_config() -> Result<SyncConfigView, String> {
    let cfg = load_stored_config()?;
    Ok(cfg.to_view())
}

#[tauri::command]
pub fn save_sync_config(input: SaveSyncConfigInput) -> Result<SyncConfigView, String> {
    let mut cfg = load_stored_config()?;
    if let Some(provider) = input.provider {
        if matches!(provider.as_str(), "folder" | "gist" | "webdav") {
            cfg.provider = provider;
        }
    }
    if let Some(folder) = input.folder_path {
        cfg.folder_path = folder.trim().to_string();
    }
    if let Some(gid) = input.gist_id {
        cfg.gist_id = gid.trim().to_string();
    }
    if let Some(token) = input.gist_token {
        // 前端对只含空白的输入传 null；这里再判一次全空白（不裁剪原值，口令允许含空格），
        // 避免一串空格覆盖已保存的令牌
        if !token.trim().is_empty() {
            cfg.gist_token_enc = encrypt_password(&token);
        }
    }
    cfg.url = input.url.trim().to_string();
    cfg.username = input.username.trim().to_string();
    if let Some(pwd) = input.password {
        if !pwd.trim().is_empty() {
            cfg.password_enc = encrypt_password(&pwd);
        }
    }
    if let Some(pass) = input.passphrase {
        if !pass.trim().is_empty() {
            cfg.passphrase_enc = encrypt_password(&pass);
        }
    }
    save_stored_config(&cfg)?;
    Ok(cfg.to_view())
}

#[tauri::command]
pub async fn test_webdav_sync() -> Result<String, String> {
    let cfg = load_stored_config()?;
    match cfg.effective_provider() {
        "folder" => {
            let file = sync_file_in_folder(&cfg.folder_path)?;
            let dir = Path::new(cfg.folder_path.trim());
            if !dir.exists() {
                return Ok("目录尚未创建，点击「立即上传」时会自动创建".to_string());
            }
            if file.exists() {
                Ok(format!("目录可用，已检测到加密备份（{}）", SYNC_FILENAME))
            } else {
                Ok("目录可用（尚无备份文件，可点击「立即上传」创建）".to_string())
            }
        }
        "gist" => {
            let token = decrypt_password(&cfg.gist_token_enc)
                .filter(|t| !t.trim().is_empty())
                .ok_or_else(|| "请先填写 GitHub Personal Access Token（需勾选 gist 权限）".to_string())?;
            let client = build_http_client()?;
            let user_resp = client
                .get("https://api.github.com/user")
                .bearer_auth(&token)
                .header("Accept", "application/vnd.github+json")
                .send()
                .await
                .map_err(|e| format!("连接 GitHub 失败: {e}"))?;
            if !user_resp.status().is_success() {
                return Err(format!("GitHub Token 验证失败（HTTP {}）", user_resp.status().as_u16()));
            }
            let user_json: serde_json::Value = user_resp.json().await.unwrap_or_default();
            let login = user_json.get("login").and_then(|v| v.as_str()).unwrap_or("GitHub");

            let existing = if !cfg.gist_id.trim().is_empty() {
                Some(cfg.gist_id.clone())
            } else {
                find_existing_gist_id(&client, &token).await?
            };
            if let Some(gid) = existing {
                Ok(format!("已连接 GitHub（{login}），检测到已有私有 Gist（{gid}）"))
            } else {
                Ok(format!("已连接 GitHub（{login}），点击「立即上传」将自动创建私有 Gist"))
            }
        }
        _ => {
            if cfg.url.is_empty() {
                return Err("请先填写 WebDAV 文件地址".to_string());
            }
            let password = decrypt_password(&cfg.password_enc).unwrap_or_default();
            let client = build_http_client()?;

            let resp = client
                .head(&cfg.url)
                .basic_auth(&cfg.username, Some(&password))
                .send()
                .await
                .map_err(|e| format!("连接 WebDAV 失败: {e}"))?;

            let status = resp.status();
            if status.is_success() || status.as_u16() == 404 {
                Ok(if status.as_u16() == 404 {
                    "连接成功（云端尚无备份文件，可点击「立即上传」创建）".to_string()
                } else {
                    "连接成功，已检测到云端加密备份".to_string()
                })
            } else {
                Err(format!("WebDAV 鉴权或访问失败（HTTP {}）", status.as_u16()))
            }
        }
    }
}

#[tauri::command]
pub async fn push_webdav_sync() -> Result<String, String> {
    let mut cfg = load_stored_config()?;
    let passphrase = decrypt_password(&cfg.passphrase_enc)
        .filter(|p| !p.trim().is_empty())
        .ok_or_else(|| "请先设置端到端加密口令".to_string())?;

    let exported = export_all_data()?;
    let encrypted = encrypt_sync_payload(&exported, &passphrase)?;

    match cfg.effective_provider() {
        "folder" => {
            let target = sync_file_in_folder(&cfg.folder_path)?;
            write_sync_file_atomic(&target, &encrypted)?;
        }
        "gist" => {
            let token = decrypt_password(&cfg.gist_token_enc)
                .filter(|t| !t.trim().is_empty())
                .ok_or_else(|| "请先配置 GitHub Token".to_string())?;
            let client = build_http_client()?;

            let mut gist_id = cfg.gist_id.trim().to_string();
            if gist_id.is_empty() {
                if let Some(found) = find_existing_gist_id(&client, &token).await? {
                    gist_id = found;
                }
            }

            let body = serde_json::json!({
                "description": "iTerminal End-to-End Encrypted Sync",
                "public": false,
                "files": {
                    SYNC_FILENAME: {
                        "content": encrypted
                    }
                }
            });

            if gist_id.is_empty() {
                let resp = client
                    .post("https://api.github.com/gists")
                    .bearer_auth(&token)
                    .header("Accept", "application/vnd.github+json")
                    .json(&body)
                    .send()
                    .await
                    .map_err(|e| format!("创建私有 Gist 失败: {e}"))?;
                if !resp.status().is_success() {
                    return Err(format!("创建私有 Gist 失败（HTTP {}）", resp.status().as_u16()));
                }
                let created: serde_json::Value = resp
                    .json()
                    .await
                    .map_err(|e| format!("解析 Gist 响应失败: {e}"))?;
                if let Some(id) = created.get("id").and_then(|v| v.as_str()) {
                    cfg.gist_id = id.to_string();
                }
            } else {
                let resp = client
                    .patch(format!("https://api.github.com/gists/{gist_id}"))
                    .bearer_auth(&token)
                    .header("Accept", "application/vnd.github+json")
                    .json(&body)
                    .send()
                    .await
                    .map_err(|e| format!("更新私有 Gist 失败: {e}"))?;
                if !resp.status().is_success() {
                    return Err(format!("更新私有 Gist 失败（HTTP {}）", resp.status().as_u16()));
                }
                cfg.gist_id = gist_id;
            }
        }
        _ => {
            if cfg.url.is_empty() {
                return Err("请先配置 WebDAV 地址".to_string());
            }
            let password = decrypt_password(&cfg.password_enc).unwrap_or_default();
            let client = build_http_client()?;
            let resp = client
                .put(&cfg.url)
                .basic_auth(&cfg.username, Some(&password))
                .header("Content-Type", "application/json")
                .body(encrypted)
                .send()
                .await
                .map_err(|e| format!("上传到 WebDAV 失败: {e}"))?;

            if !resp.status().is_success() {
                return Err(format!("上传失败（HTTP {}）", resp.status().as_u16()));
            }
        }
    }

    let now = Utc::now().to_rfc3339();
    cfg.last_sync_at = Some(now.clone());
    save_stored_config(&cfg)?;
    Ok(now)
}

const SYNC_BACKUP_DIR: &str = "sync-backups";
/// 本机最多保留的拉取前备份份数（只保留最近 N 份加密备份）
const SYNC_BACKUP_KEEP: usize = 5;
const SYNC_BACKUP_PREFIX: &str = "local-before-pull-";

fn sync_backup_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录: {e}"))?
        .join(SYNC_BACKUP_DIR))
}

/// 写入拉取前备份：内容必须是调用方用同步口令加密后的密文（`.enc.json`），
/// 不再把 `export_all_data` 里的明文密码 / 私钥口令落盘。
/// 目录 0700、文件 0600（Unix），并清理过期备份与旧版明文备份。返回备份文件路径。
fn write_sync_backup_file(
    dir: &Path,
    encrypted: &str,
    now: chrono::DateTime<Utc>,
    keep: usize,
) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("创建同步备份目录失败（{}）: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // 目录里是加密后的全量本地数据，只允许当前用户进入
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }

    let stamp = now.format("%Y%m%d-%H%M%S%.3f");
    let path = dir.join(format!("{}{}.enc.json", SYNC_BACKUP_PREFIX, stamp));
    write_private_file(&path, encrypted)?;
    let _ = prune_sync_backups(dir, keep);
    Ok(path)
}

/// 创建/覆盖仅当前用户可读写的文件（Unix 0600；创建时即带 mode，避免先宽后收紧）。
fn write_private_file(path: &Path, content: &str) -> Result<(), String> {
    use std::io::Write;

    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|e| format!("写入同步备份失败（{}）: {e}", path.display()))?;
    if let Err(e) = file.write_all(content.as_bytes()) {
        drop(file);
        // 写了一半的残文件不留在备份目录里
        let _ = std::fs::remove_file(path);
        return Err(format!("写入同步备份失败（{}）: {e}", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // 同名文件已存在时 mode() 不生效，再收紧一次
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("设置同步备份权限失败（{}）: {e}", path.display()))?;
    }
    Ok(())
}

/// 清理备份目录：
/// - 旧版明文备份 `local-before-pull-*.json`（非 `.enc.json`）含明文凭据，直接删除
/// - 加密备份按文件名里的时间戳排序，只保留最近 `keep` 份
fn prune_sync_backups(dir: &Path, keep: usize) -> std::io::Result<()> {
    let mut encrypted: Vec<(String, PathBuf)> = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(SYNC_BACKUP_PREFIX) || !name.ends_with(".json") {
            continue;
        }
        if name.ends_with(".enc.json") {
            encrypted.push((name, entry.path()));
        } else {
            // 旧版留下的明文备份：含解密后的密码 / 口令，不能再留在磁盘上
            let _ = std::fs::remove_file(entry.path());
        }
    }
    encrypted.sort_by(|a, b| a.0.cmp(&b.0));
    let remove_count = encrypted.len().saturating_sub(keep.max(1));
    for (_, path) in encrypted.into_iter().take(remove_count) {
        let _ = std::fs::remove_file(path);
    }
    Ok(())
}

/// 拉取写库的顺序约束：导出本地 → 用同步口令加密备份 → 落盘成功 → 才导入云端数据。
/// 备份任一步失败都不会调用导入（`PullApplyError::Backup`），本地库保持原样。
/// 抽成闭包注入，单测可覆盖「备份失败 → 中止」这条分支。
fn pull_apply<F, G>(
    backup_dir: &Path,
    passphrase: &str,
    decrypted: &str,
    export_local: F,
    import_remote: G,
    now: chrono::DateTime<Utc>,
) -> Result<(usize, PathBuf), PullApplyError>
where
    F: FnOnce() -> Result<String, String>,
    G: FnOnce(&str) -> Result<usize, String>,
{
    let local_json = export_local().map_err(PullApplyError::Backup)?;
    let encrypted_backup =
        encrypt_sync_payload(&local_json, passphrase).map_err(PullApplyError::Backup)?;
    let backup_path = write_sync_backup_file(backup_dir, &encrypted_backup, now, SYNC_BACKUP_KEEP)
        .map_err(PullApplyError::Backup)?;
    let count = import_remote(decrypted).map_err(PullApplyError::Import)?;
    Ok((count, backup_path))
}

#[derive(Debug, PartialEq, Eq)]
enum PullApplyError {
    /// 备份阶段失败（导出 / 加密 / 写盘）→ 中止拉取，不能覆盖本地
    Backup(String),
    /// 备份已落盘，导入阶段失败
    Import(String),
}

/// 把 `pull_apply` 的错误映射成给用户看的中文提示。
fn map_pull_apply_error(err: PullApplyError) -> String {
    match err {
        PullApplyError::Backup(msg) => {
            format!("拉取前备份本地数据失败，已取消拉取（本地数据未改动）: {msg}")
        }
        PullApplyError::Import(msg) => msg,
    }
}

/// 构造 `sync-conflict-warning` 事件的 payload（键名是契约，单测锁定）。
fn build_conflict_warning(modified: usize, backup_path: &Path) -> serde_json::Value {
    serde_json::json!({
        "message": format!(
            "上次同步后本地有 {} 个连接被修改，本次拉取会覆盖它们；拉取前的本地数据已加密备份到 {}（可用同一同步口令解开）",
            modified,
            backup_path.display()
        ),
        "localModifiedConnections": modified,
        "backupPath": backup_path.display().to_string(),
    })
}

/// 解析 SQLite CURRENT_TIMESTAMP（UTC，「YYYY-MM-DD HH:MM:SS」）或 RFC3339 时间。
fn parse_sync_timestamp(raw: &str) -> Option<chrono::DateTime<Utc>> {
    let raw = raw.trim();
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(raw) {
        return Some(dt.with_timezone(&Utc));
    }
    chrono::NaiveDateTime::parse_from_str(raw, "%Y-%m-%d %H:%M:%S")
        .ok()
        .map(|n| n.and_utc())
}

/// 统计上次同步之后在本地被修改过的连接数（只做冲突提示，不阻止拉取）。
fn count_connections_modified_since(
    connections: &[crate::commands::db::ConnectionRecord],
    last_sync_at: &str,
) -> usize {
    let Some(last) = parse_sync_timestamp(last_sync_at) else {
        return 0;
    };
    connections
        .iter()
        .filter(|c| {
            c.updated_at
                .as_deref()
                .and_then(parse_sync_timestamp)
                .map(|t| t > last)
                .unwrap_or(false)
        })
        .count()
}

#[tauri::command]
pub async fn pull_webdav_sync(app: tauri::AppHandle) -> Result<usize, String> {
    let mut cfg = load_stored_config()?;
    let passphrase = decrypt_password(&cfg.passphrase_enc)
        .filter(|p| !p.trim().is_empty())
        .ok_or_else(|| "请先设置端到端加密口令".to_string())?;

    let raw = match cfg.effective_provider() {
        "folder" => {
            let target = sync_file_in_folder(&cfg.folder_path)?;
            if !target.exists() {
                return Err(format!("同步目录中还没有备份文件（{}），请先在另一台设备上「立即上传」", SYNC_FILENAME));
            }
            std::fs::read_to_string(&target).map_err(|e| format!("读取本地同步文件失败: {e}"))?
        }
        "gist" => {
            let token = decrypt_password(&cfg.gist_token_enc)
                .filter(|t| !t.trim().is_empty())
                .ok_or_else(|| "请先配置 GitHub Token".to_string())?;
            let client = build_http_client()?;

            let mut gist_id = cfg.gist_id.trim().to_string();
            if gist_id.is_empty() {
                gist_id = find_existing_gist_id(&client, &token)
                    .await?
                    .ok_or_else(|| "未在你的 GitHub Gist 中找到备份，请先在另一台设备上「立即上传」".to_string())?;
                cfg.gist_id = gist_id.clone();
            }

            let resp = client
                .get(format!("https://api.github.com/gists/{gist_id}"))
                .bearer_auth(&token)
                .header("Accept", "application/vnd.github+json")
                .send()
                .await
                .map_err(|e| format!("拉取 GitHub Gist 失败: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("拉取 GitHub Gist 失败（HTTP {}）", resp.status().as_u16()));
            }
            let detail: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("解析 Gist 内容失败: {e}"))?;
            detail
                .get("files")
                .and_then(|f| f.get(SYNC_FILENAME))
                .and_then(|f| f.get("content"))
                .and_then(|c| c.as_str())
                .map(|s| s.to_string())
                .ok_or_else(|| format!("该 Gist 中不包含 {}", SYNC_FILENAME))?
        }
        _ => {
            if cfg.url.is_empty() {
                return Err("请先配置 WebDAV 地址".to_string());
            }
            let password = decrypt_password(&cfg.password_enc).unwrap_or_default();
            let client = build_http_client()?;
            let resp = client
                .get(&cfg.url)
                .basic_auth(&cfg.username, Some(&password))
                .send()
                .await
                .map_err(|e| format!("从 WebDAV 拉取失败: {e}"))?;

            if resp.status().as_u16() == 404 {
                return Err("云端还没有备份文件，请先在另一台设备上「立即上传」".to_string());
            }
            if !resp.status().is_success() {
                return Err(format!("拉取失败（HTTP {}）", resp.status().as_u16()));
            }

            resp.text()
                .await
                .map_err(|e| format!("读取云端数据失败: {e}"))?
        }
    };

    // 先解密再落库：口令错误或数据损坏时本地数据保持原样
    let decrypted = decrypt_sync_payload(&raw, &passphrase)?;

    // 冲突提示用：导入前统计上次同步后被本地改过的连接数（只读，不改数据）
    let modified = cfg
        .last_sync_at
        .as_deref()
        .and_then(|last_sync_at| {
            get_connections()
                .ok()
                .map(|conns| count_connections_modified_since(&conns, last_sync_at))
        })
        .unwrap_or(0);

    // 覆盖本地数据前先备份：本地全量导出用同一同步口令加密后写成 0600 的 `.enc.json`，
    // 不把明文密码 / 私钥口令落盘。备份（导出 / 加密 / 写盘）任一步失败都中止拉取，
    // 本地数据库保持原样（宁可让用户重试，也不能无备份覆盖）。
    let backup_dir = sync_backup_dir(&app)?;
    let (count, backup_path) = pull_apply(
        &backup_dir,
        &passphrase,
        &decrypted,
        export_all_data,
        |data| import_all_data(data.to_string()),
        Utc::now(),
    )
    .map_err(map_pull_apply_error)?;
    eprintln!(
        "[sync] 拉取前已备份本地数据（已加密）: {}",
        backup_path.display()
    );

    // 冲突提示（不阻止）：拉取已覆盖本地，备份已就位。
    // 返回值结构不变（仍是 Result<usize, String>），只发事件 + 日志。
    if modified > 0 {
        let payload = build_conflict_warning(modified, &backup_path);
        if let Some(message) = payload.get("message").and_then(|m| m.as_str()) {
            eprintln!("[sync] {}", message);
        }
        let _ = app.emit("sync-conflict-warning", payload);
    }

    cfg.last_sync_at = Some(Utc::now().to_rfc3339());
    save_stored_config(&cfg)?;
    let _ = app.emit("connections-changed", ());
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_encrypt_decrypt_sync_payload_roundtrip() {
        let plain = r#"{"connections":[{"id":"1","name":"demo"}]}"#;
        let encrypted = encrypt_sync_payload(plain, "my-secret-pass").unwrap();
        assert!(!encrypted.contains("demo"));
        let decrypted = decrypt_sync_payload(&encrypted, "my-secret-pass").unwrap();
        assert_eq!(decrypted, plain);
    }

    #[test]
    fn test_decrypt_sync_payload_wrong_passphrase() {
        let encrypted = encrypt_sync_payload("secret", "right-pass").unwrap();
        assert!(decrypt_sync_payload(&encrypted, "wrong-pass").is_err());
    }

    #[test]
    fn test_write_sync_file_atomic_roundtrip() {
        let dir = std::env::temp_dir().join(format!("iterminal-sync-test-{}", std::process::id()));
        let target = dir.join(SYNC_FILENAME);
        let encrypted = encrypt_sync_payload(r#"{"ok":true}"#, "pass123").unwrap();
        write_sync_file_atomic(&target, &encrypted).unwrap();
        let read_back = std::fs::read_to_string(&target).unwrap();
        assert_eq!(decrypt_sync_payload(&read_back, "pass123").unwrap(), r#"{"ok":true}"#);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 用老的 v1 KDF 构造一个合法老云备份，验证新代码还能解开（不丢老用户的备份）。
    fn encrypt_with_legacy_v1_payload(plaintext: &str, passphrase: &str) -> String {
        let salt = [42u8; 16];
        let nonce = [7u8; 12];
        let key = derive_key_v1(passphrase, &salt);
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&nonce), plaintext.as_bytes())
            .unwrap();
        let payload = EncryptedPayload {
            version: 1,
            salt: BASE64.encode(salt),
            nonce: BASE64.encode(nonce),
            ciphertext: BASE64.encode(ciphertext),
            updated_at: "2026-01-01T00:00:00+00:00".to_string(),
        };
        serde_json::to_string(&payload).unwrap()
    }

    #[test]
    fn test_sync_payload_v2_version_and_roundtrip() {
        let encrypted = encrypt_sync_payload("plain", "pass").unwrap();
        let v: serde_json::Value = serde_json::from_str(&encrypted).unwrap();
        assert_eq!(v["version"], 2);
        assert_eq!(decrypt_sync_payload(&encrypted, "pass").unwrap(), "plain");
        assert!(decrypt_sync_payload(&encrypted, "wrong").is_err());
    }

    #[test]
    fn test_pbkdf2_hmac_sha256_matches_rfc_vectors() {
        // RFC 8018 / 常见 PBKDF2-HMAC-SHA256 测试向量：P="password", S="salt"
        assert_eq!(
            hex::encode(pbkdf2_hmac_sha256(b"password", b"salt", 1)),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        assert_eq!(
            hex::encode(pbkdf2_hmac_sha256(b"password", b"salt", 2)),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
    }

    #[test]
    fn test_v1_payload_still_decrypts() {
        let raw = encrypt_with_legacy_v1_payload("legacy-plain", "old-pass");
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["version"], 1);
        assert_eq!(
            decrypt_sync_payload(&raw, "old-pass").unwrap(),
            "legacy-plain"
        );
        assert!(decrypt_sync_payload(&raw, "wrong-pass").is_err());
    }

    #[test]
    fn test_unknown_sync_payload_version_rejected() {
        let mut v: serde_json::Value =
            serde_json::from_str(&encrypt_sync_payload("x", "p").unwrap()).unwrap();
        v["version"] = serde_json::json!(99);
        let err = decrypt_sync_payload(&v.to_string(), "p").unwrap_err();
        assert!(
            err.contains("版本"),
            "error should mention unsupported version: {err}"
        );
    }

    fn fixed_sync_now() -> chrono::DateTime<Utc> {
        chrono::DateTime::parse_from_rfc3339("2026-12-25T08:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    fn temp_sync_test_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "iterminal-sync-{tag}-{}-{nanos}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[cfg(unix)]
    fn mode_of(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn test_write_sync_backup_file_creates_private_encrypted_file() {
        let root = temp_sync_test_dir("backup-file");
        let dir = root.join("sync-backups");

        let now = chrono::DateTime::parse_from_rfc3339("2026-12-25T16:10:45.123+08:00")
            .unwrap()
            .with_timezone(&Utc);
        // 调用方传入已加密内容；写入器负责落盘、0600/0700 权限与保留份数
        let encrypted = encrypt_sync_payload(r#"{"connections":[]}"#, "sync-pass").unwrap();
        let path = write_sync_backup_file(&dir, &encrypted, now, SYNC_BACKUP_KEEP).unwrap();
        assert!(path.exists());
        let on_disk = std::fs::read_to_string(&path).unwrap();
        assert_eq!(on_disk, encrypted);
        assert_eq!(
            decrypt_sync_payload(&on_disk, "sync-pass").unwrap(),
            r#"{"connections":[]}"#
        );

        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("local-before-pull-"));
        assert!(name.ends_with(".enc.json"));
        assert!(name.contains("20261225"));
        assert_eq!(path.parent().unwrap(), dir);

        #[cfg(unix)]
        {
            assert_eq!(mode_of(&path), 0o600);
            assert_eq!(mode_of(&dir), 0o700);
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_sync_backup_retention_and_legacy_plaintext_cleanup() {
        let root = temp_sync_test_dir("backup-retention");
        let dir = root.join("sync-backups");
        std::fs::create_dir_all(&dir).unwrap();

        // 旧版留下的明文备份（可能含明文密码）必须被清掉；无关文件不动
        let legacy = dir.join("local-before-pull-20260101-000000.000.json");
        std::fs::write(&legacy, r#"{"connections":[{"password":"old-plaintext"}]}"#).unwrap();
        let unrelated = dir.join("notes.txt");
        std::fs::write(&unrelated, "keep").unwrap();

        let base = fixed_sync_now();
        let total = SYNC_BACKUP_KEEP + 2;
        let mut paths = Vec::new();
        for i in 0..total {
            let now = base + chrono::Duration::seconds(i as i64);
            paths.push(
                write_sync_backup_file(&dir, &format!("cipher-{i}"), now, SYNC_BACKUP_KEEP)
                    .unwrap(),
            );
        }

        assert!(!legacy.exists(), "legacy plaintext backup must be removed");
        assert!(unrelated.exists());
        for (i, path) in paths.iter().enumerate() {
            let should_keep = i >= 2;
            assert_eq!(path.exists(), should_keep, "backup {i}");
        }
        assert_eq!(
            std::fs::read_to_string(&paths[total - 1]).unwrap(),
            format!("cipher-{}", total - 1)
        );

        // 新写入后仍只保留最近 N 份加密备份
        let kept = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".enc.json"))
            .count();
        assert_eq!(kept, SYNC_BACKUP_KEEP);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_pull_apply_encrypts_backup_before_importing() {
        let root = temp_sync_test_dir("pull-apply-ok");
        let dir = root.join("sync-backups");
        let local = r#"{"connections":[{"id":"c1","password":"PLAINTEXT-LOGIN-SECRET","key_passphrase":"PLAINTEXT-KEY-PASSPHRASE"}],"settings":{"theme":"dark"}}"#;
        let remote = r#"{"connections":[{"id":"remote-only"}]}"#;
        let mut imported: Option<String> = None;

        let (count, backup_path) = pull_apply(
            &dir,
            "sync-passphrase",
            remote,
            || Ok(local.to_string()),
            |data| {
                imported = Some(data.to_string());
                Ok(3)
            },
            fixed_sync_now(),
        )
        .unwrap();

        assert_eq!(count, 3);
        assert_eq!(imported.as_deref(), Some(remote));
        assert!(backup_path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .ends_with(".enc.json"));

        // 落盘的是密文：明文密码 / 私钥口令不能出现在备份文件里
        let raw = std::fs::read_to_string(&backup_path).unwrap();
        assert!(!raw.contains("PLAINTEXT-LOGIN-SECRET"));
        assert!(!raw.contains("PLAINTEXT-KEY-PASSPHRASE"));
        assert!(!raw.contains("remote-only"));
        // 用同一同步口令可还原完整本地导出；错口令解不开
        assert_eq!(
            decrypt_sync_payload(&raw, "sync-passphrase").unwrap(),
            local
        );
        assert!(decrypt_sync_payload(&raw, "wrong-passphrase").is_err());

        #[cfg(unix)]
        assert_eq!(mode_of(&backup_path), 0o600);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_pull_apply_aborts_before_import_when_backup_fails() {
        let root = temp_sync_test_dir("pull-apply-fail");
        std::fs::create_dir_all(&root).unwrap();
        // 用一个普通文件挡住备份目录：create_dir_all 在各平台（含 root）都会失败
        let blocker = root.join("blocker");
        std::fs::write(&blocker, "x").unwrap();
        let backup_dir = blocker.join("sync-backups");

        let mut import_called = false;
        let result = pull_apply(
            &backup_dir,
            "sync-pass",
            r#"{"connections":[{"id":"remote"}]}"#,
            || Ok(r#"{"connections":[{"id":"local","password":"local-secret"}]}"#.to_string()),
            |_| {
                import_called = true;
                Ok(1)
            },
            fixed_sync_now(),
        );

        match result {
            Err(PullApplyError::Backup(msg)) => {
                assert!(!msg.is_empty());
                // 用户看到的错误要说明已取消、本地未改动
                let user_msg = map_pull_apply_error(PullApplyError::Backup(msg));
                assert!(user_msg.contains("已取消拉取"));
                assert!(user_msg.contains("本地数据未改动"));
            }
            other => panic!("expected Backup error, got {:?}", other),
        }
        assert!(!import_called, "备份失败时绝不能调用导入覆盖本地数据");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_pull_apply_aborts_when_local_export_fails() {
        let root = temp_sync_test_dir("pull-apply-export-fail");
        let dir = root.join("sync-backups");
        let mut import_called = false;
        let result = pull_apply(
            &dir,
            "sync-pass",
            r#"{"connections":[]}"#,
            || Err("导出本地数据失败".into()),
            |_| {
                import_called = true;
                Ok(1)
            },
            fixed_sync_now(),
        );
        assert!(matches!(result, Err(PullApplyError::Backup(_))));
        assert!(!import_called);
        assert!(!dir.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_pull_apply_reports_import_error_after_backup_written() {
        let root = temp_sync_test_dir("pull-apply-import-fail");
        let dir = root.join("sync-backups");
        let result = pull_apply(
            &dir,
            "sync-pass",
            r#"{"connections":[]}"#,
            || Ok(r#"{"connections":[]}"#.to_string()),
            |_| Err("导入失败".into()),
            fixed_sync_now(),
        );
        match result {
            Err(PullApplyError::Import(msg)) => assert_eq!(msg, "导入失败"),
            other => panic!("expected Import error, got {:?}", other),
        }
        // 备份已落盘（导入失败时也在），错误原样透传给调用方
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(
            map_pull_apply_error(PullApplyError::Import("x".into())),
            "x"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn test_conflict_warning_payload_contract() {
        let path =
            PathBuf::from("/tmp/app/sync-backups/local-before-pull-20261225-080000.000.enc.json");
        let payload = build_conflict_warning(2, &path);
        let obj = payload.as_object().unwrap();

        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(
            keys,
            vec!["backupPath", "localModifiedConnections", "message"]
        );
        assert_eq!(obj["localModifiedConnections"], 2);
        assert_eq!(obj["backupPath"], path.display().to_string());
        let message = obj["message"].as_str().unwrap();
        assert!(message.contains('2'));
        assert!(message.contains("local-before-pull-20261225-080000.000.enc.json"));
        // 事件里不能夹带任何明文数据字段
        for forbidden in ["password", "key_passphrase", "connections", "settings"] {
            assert!(!obj.contains_key(forbidden), "unexpected key {forbidden}");
        }
    }

    fn connection_updated_at(updated_at: Option<&str>) -> crate::commands::db::ConnectionRecord {
        serde_json::from_value(serde_json::json!({
            "id": "c",
            "name": "n",
            "host": "h",
            "port": 22,
            "username": "u",
            "password": null,
            "key_file": null,
            "key_passphrase": null,
            "auth_method": null,
            "jump_host_id": null,
            "color": null,
            "group_name": null,
            "tags": null,
            "last_connected_at": null,
            "created_at": null,
            "updated_at": updated_at,
            "sort_order": null
        }))
        .unwrap()
    }

    #[test]
    fn test_count_connections_modified_since() {
        let conns = vec![
            connection_updated_at(Some("2026-12-25 08:00:00")),
            connection_updated_at(Some("2026-12-25 08:00:01")),
            connection_updated_at(None),
        ];
        assert_eq!(
            count_connections_modified_since(&conns, "2026-12-25T08:00:00+00:00"),
            1
        );
        // 同一时刻不算「之后」；RFC3339 带时区也能比较
        assert_eq!(
            count_connections_modified_since(&conns, "2026-12-25T16:00:00+08:00"),
            1
        );
        assert_eq!(
            count_connections_modified_since(&conns, "2026-12-25T08:00:01+00:00"),
            0
        );
        assert_eq!(count_connections_modified_since(&conns, "not-a-time"), 0);
    }
}
