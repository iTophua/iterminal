use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::Utc;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tauri::Emitter;

use crate::commands::db::{
    export_all_data, get_setting_inner, import_all_data, save_setting_inner,
};
use crate::db::crypto::{decrypt_password, encrypt_password};

const SYNC_CONFIG_KEY: &str = "webdav_sync_config";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredSyncConfig {
    url: String,
    username: String,
    password_enc: String,
    passphrase_enc: String,
    last_sync_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncConfigView {
    pub url: String,
    pub username: String,
    pub has_password: bool,
    pub has_passphrase: bool,
    pub last_sync_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveSyncConfigInput {
    pub url: String,
    pub username: String,
    pub password: Option<String>,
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

fn build_dav_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("初始化 WebDAV 客户端失败: {e}"))
}

#[tauri::command]
pub fn get_sync_config() -> Result<SyncConfigView, String> {
    let cfg = load_stored_config()?;
    Ok(SyncConfigView {
        url: cfg.url,
        username: cfg.username,
        has_password: !cfg.password_enc.is_empty(),
        has_passphrase: !cfg.passphrase_enc.is_empty(),
        last_sync_at: cfg.last_sync_at,
    })
}

#[tauri::command]
pub fn save_sync_config(input: SaveSyncConfigInput) -> Result<SyncConfigView, String> {
    let mut cfg = load_stored_config()?;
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
    Ok(SyncConfigView {
        url: cfg.url,
        username: cfg.username,
        has_password: !cfg.password_enc.is_empty(),
        has_passphrase: !cfg.passphrase_enc.is_empty(),
        last_sync_at: cfg.last_sync_at,
    })
}

#[tauri::command]
pub async fn test_webdav_sync() -> Result<String, String> {
    let cfg = load_stored_config()?;
    if cfg.url.is_empty() {
        return Err("请先填写 WebDAV 文件地址".to_string());
    }
    let password = decrypt_password(&cfg.password_enc).unwrap_or_default();
    let client = build_dav_client()?;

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

#[tauri::command]
pub async fn push_webdav_sync() -> Result<String, String> {
    let mut cfg = load_stored_config()?;
    if cfg.url.is_empty() {
        return Err("请先配置 WebDAV 地址".to_string());
    }
    let password = decrypt_password(&cfg.password_enc).unwrap_or_default();
    let passphrase = decrypt_password(&cfg.passphrase_enc)
        .ok_or_else(|| "请先设置端到端加密口令".to_string())?;

    let exported = export_all_data()?;
    let encrypted = encrypt_sync_payload(&exported, &passphrase)?;

    let client = build_dav_client()?;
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

    let now = Utc::now().to_rfc3339();
    cfg.last_sync_at = Some(now.clone());
    save_stored_config(&cfg)?;
    Ok(now)
}

#[tauri::command]
pub async fn pull_webdav_sync(app: tauri::AppHandle) -> Result<usize, String> {
    let mut cfg = load_stored_config()?;
    if cfg.url.is_empty() {
        return Err("请先配置 WebDAV 地址".to_string());
    }
    let password = decrypt_password(&cfg.password_enc).unwrap_or_default();
    let passphrase = decrypt_password(&cfg.passphrase_enc)
        .ok_or_else(|| "请先设置端到端加密口令".to_string())?;

    let client = build_dav_client()?;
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

    let raw = resp
        .text()
        .await
        .map_err(|e| format!("读取云端数据失败: {e}"))?;
    // 先解密再落库：口令错误或数据损坏时本地数据保持原样
    let decrypted = decrypt_sync_payload(&raw, &passphrase)?;
    let count = import_all_data(decrypted)?;

    cfg.last_sync_at = Some(Utc::now().to_rfc3339());
    save_stored_config(&cfg)?;
    // 与 MCP 保存连接走同一条通知：前端收到后从 DB 重载连接列表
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
}
