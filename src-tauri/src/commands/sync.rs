use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Utc;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Emitter;

use crate::commands::db::{
    export_all_data, get_setting_inner, import_all_data, save_setting_inner,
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

fn derive_key(passphrase: &str, salt: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(salt);
    hasher.update(b":iterminal-e2e-sync:");
    hasher.update(passphrase.as_bytes());
    let digest = hasher.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest[..32]);
    key
}

pub fn encrypt_sync_payload(plaintext: &str, passphrase: &str) -> Result<String, String> {
    if passphrase.trim().is_empty() {
        return Err("请先设置端到端加密口令".to_string());
    }
    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut salt);
    rand::thread_rng().fill_bytes(&mut nonce_bytes);

    let key = derive_key(passphrase, &salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| format!("初始化加密器失败: {e}"))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_bytes())
        .map_err(|e| format!("加密同步数据失败: {e}"))?;

    let payload = EncryptedPayload {
        version: 1,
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

    let key = derive_key(passphrase, &salt);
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
        if !token.is_empty() {
            cfg.gist_token_enc = encrypt_password(&token);
        }
    }
    cfg.url = input.url.trim().to_string();
    cfg.username = input.username.trim().to_string();
    if let Some(pwd) = input.password {
        if !pwd.is_empty() {
            cfg.password_enc = encrypt_password(&pwd);
        }
    }
    if let Some(pass) = input.passphrase {
        if !pass.is_empty() {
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
    let count = import_all_data(decrypted)?;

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
}
