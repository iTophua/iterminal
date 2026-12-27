use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use rand::Rng;
use sha2::{Digest, Sha256};
use std::collections::hash_map::DefaultHasher;
use std::env;
use std::hash::{Hash, Hasher};

fn get_stable_machine_id() -> String {
    let mut components = Vec::new();

    // 1. Hostname - 通常不会改变
    if let Ok(hostname) =
        env::var("HOSTNAME").or_else(|_| hostname::get().map(|h| h.to_string_lossy().to_string()))
    {
        components.push(hostname);
    }

    // 2. 用户名 - macOS/Linux 通常是稳定的
    if let Ok(user) = env::var("USER").or_else(|_| env::var("USERNAME")) {
        components.push(user);
    }

    // 3. HOME 路径 - 用户目录位置
    if let Ok(home) = env::var("HOME") {
        components.push(home);
    } else if let Some(home_dir) = dirs::home_dir() {
        components.push(home_dir.to_string_lossy().to_string());
    }

    // 4. 平台特定的机器标识
    #[cfg(target_os = "macos")]
    {
        // macOS: 使用硬件 UUID (IOPlatformUUID)
        if let Ok(output) = std::process::Command::new("ioreg")
            .args(["-rd1", "-c", "IOPlatformExpertDevice"])
            .output()
        {
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                if line.contains("IOPlatformUUID") {
                    if let Some(uuid) = line.split('"').nth(3) {
                        components.push(uuid.to_string());
                        break;
                    }
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        // Windows: 使用机器 GUID
        if let Ok(output) = std::process::Command::new("reg")
            .args([
                "query",
                "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography",
                "/v",
                "MachineGuid",
            ])
            .output()
        {
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                if line.contains("MachineGuid") {
                    if let Some(guid) = line.split_whitespace().last() {
                        components.push(guid.to_string());
                        break;
                    }
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        // Linux: 使用 /etc/machine-id
        if let Ok(machine_id) = std::fs::read_to_string("/etc/machine-id") {
            components.push(machine_id.trim().to_string());
        } else if let Ok(machine_id) = std::fs::read_to_string("/var/lib/dbus/machine-id") {
            components.push(machine_id.trim().to_string());
        }
    }

    // 5. 开发模式标识 - 确保开发和生产使用不同的密钥
    #[cfg(debug_assertions)]
    components.push("dev-mode".to_string());

    components.join("|")
}

/// v2 密文前缀（按机器标识派生的密钥）。更早的密文是裸的 base64(nonce || ciphertext)，没有前缀。
const CIPHERTEXT_V2_PREFIX: &str = "v2:";

/// v3 密文前缀：用系统钥匙串里的主密钥加密（见 keychain.rs）。
/// 钥匙串不可用时新密文仍写 v2；解密按前缀各找各的密钥，所以同一个库里几种版本可以并存
const CIPHERTEXT_V3_PREFIX: &str = "v3:";

/// v2 密钥派生的固定域分隔串；改动会让所有已保存的密码无法解密。
const KEY_DERIVATION_DOMAIN: &[u8] = b"iterminal-credential-key-v2\0";

/// v2 密钥：SHA-256(域分隔串 || machine_id)。
///
/// 为什么换掉 DefaultHasher：它的算法未承诺跨 Rust 版本稳定，编译器一升级，老密文就可能
/// 全部解不开。SHA-256 是固定标准。v2 密文带 "v2:" 前缀，老密文仍按 v1 / v0 密钥解密。
fn derive_key_v2_from_machine_id(machine_id: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(KEY_DERIVATION_DOMAIN);
    hasher.update(machine_id.as_bytes());
    let digest = hasher.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest);
    key
}

fn derive_encryption_key_v2() -> [u8; 32] {
    derive_key_v2_from_machine_id(&get_stable_machine_id())
}

static ENCRYPTION_KEY_V2: once_cell::sync::Lazy<[u8; 32]> =
    once_cell::sync::Lazy::new(derive_encryption_key_v2);

/// v1 密钥（历史）：四轮 DefaultHasher 派生自 machine_id。
/// 只用于解密老密文，新写入一律走 v2。
fn derive_encryption_key_v1() -> [u8; 32] {
    let machine_id = get_stable_machine_id();

    // 使用多轮哈希增加强度
    let mut hasher = DefaultHasher::new();
    machine_id.hash(&mut hasher);
    let hash1 = hasher.finish();

    let mut hasher2 = DefaultHasher::new();
    format!("{}-iterminal-v2", hash1).hash(&mut hasher2);
    let hash2 = hasher2.finish();

    let mut hasher3 = DefaultHasher::new();
    format!("{}-salt-{}", hash2, machine_id.len()).hash(&mut hasher3);
    let hash3 = hasher3.finish();

    let mut hasher4 = DefaultHasher::new();
    format!("{}-final", hash3).hash(&mut hasher4);
    let hash4 = hasher4.finish();

    let mut key = [0u8; 32];
    key[0..8].copy_from_slice(&hash1.to_le_bytes());
    key[8..16].copy_from_slice(&hash2.to_be_bytes());
    key[16..24].copy_from_slice(&hash3.to_le_bytes());
    key[24..32].copy_from_slice(&hash4.to_be_bytes());

    key
}

static ENCRYPTION_KEY_V1: once_cell::sync::Lazy<[u8; 32]> =
    once_cell::sync::Lazy::new(derive_encryption_key_v1);

// 老版本密钥派生（用于迁移旧数据）
fn derive_legacy_encryption_key() -> [u8; 32] {
    let mut hasher = DefaultHasher::new();

    if let Ok(home) = env::var("HOME") {
        home.hash(&mut hasher);
    }

    if let Ok(user) = env::var("USER") {
        user.hash(&mut hasher);
    }

    if let Ok(path) = env::var("PATH") {
        path.hash(&mut hasher);
    }

    let hash1 = hasher.finish();

    let mut hasher2 = DefaultHasher::new();
    format!("{}-{}", hash1, "iterminal-salt").hash(&mut hasher2);
    let hash2 = hasher2.finish();

    let mut key = [0u8; 32];
    key[0..8].copy_from_slice(&hash1.to_le_bytes());
    key[8..16].copy_from_slice(&hash2.to_le_bytes());
    key[16..24].copy_from_slice(&hash1.to_be_bytes());
    key[24..32].copy_from_slice(&hash2.to_be_bytes());

    key
}

static LEGACY_ENCRYPTION_KEY: once_cell::sync::Lazy<[u8; 32]> =
    once_cell::sync::Lazy::new(derive_legacy_encryption_key);

/// 用指定密钥加密，返回裸 base64(nonce || ciphertext)（不带版本前缀）。
fn encrypt_with_key(key: &[u8; 32], password: &str) -> String {
    let cipher = Aes256Gcm::new_from_slice(key).expect("Invalid key size");
    let mut rng = rand::thread_rng();
    let mut nonce_bytes = [0u8; 12];
    rng.fill(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, password.as_bytes())
        .expect("Encryption failed");

    let mut combined = nonce_bytes.to_vec();
    combined.extend(ciphertext);

    BASE64.encode(combined)
}

fn decrypt_with_key(key: &[u8; 32], encrypted: &str) -> Option<String> {
    let combined = BASE64.decode(encrypted).ok()?;
    if combined.len() < 12 {
        return None;
    }

    let (nonce_bytes, ciphertext) = combined.split_at(12);
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    let nonce = Nonce::from_slice(nonce_bytes);

    let plaintext = cipher.decrypt(nonce, ciphertext).ok()?;

    String::from_utf8(plaintext).ok()
}

pub fn encrypt_password(password: &str) -> String {
    encrypt_with_backend(super::keychain::master_key(), password)
}

/// 用指定的后端加密：有主密钥写 v3，没有（不用或用不了系统钥匙串）写 v2
pub(crate) fn encrypt_with_backend(master_key: Option<&[u8; 32]>, password: &str) -> String {
    match master_key {
        Some(key) => format!(
            "{}{}",
            CIPHERTEXT_V3_PREFIX,
            encrypt_with_key(key, password)
        ),
        None => format!(
            "{}{}",
            CIPHERTEXT_V2_PREFIX,
            encrypt_with_key(&ENCRYPTION_KEY_V2, password)
        ),
    }
}

pub fn decrypt_password(encrypted: &str) -> Option<String> {
    decrypt_with_backend(super::keychain::master_key(), encrypted)
}

pub(crate) fn decrypt_with_backend(
    master_key: Option<&[u8; 32]>,
    encrypted: &str,
) -> Option<String> {
    if let Some(raw) = encrypted.strip_prefix(CIPHERTEXT_V3_PREFIX) {
        // 只能用主密钥解：系统钥匙串不可用或被拒绝访问时就是解不开，不回退到机器标识密钥
        return master_key.and_then(|key| decrypt_with_key(key, raw));
    }

    if let Some(raw) = encrypted.strip_prefix(CIPHERTEXT_V2_PREFIX) {
        // 带 v2 前缀的只能用 v2 密钥解；解不开说明被篡改或换了机器，不再回退老密钥
        return decrypt_with_key(&ENCRYPTION_KEY_V2, raw);
    }

    // 历史密文：先试 v1（machine_id DefaultHasher），再试更早的 v0（HOME/USER/PATH）密钥
    decrypt_with_key(&ENCRYPTION_KEY_V1, encrypted)
        .or_else(|| decrypt_with_key(&LEGACY_ENCRYPTION_KEY, encrypted))
}

/// 现在写新密文用的版本：主密钥可用时是 v3，否则退回 v2
fn current_prefix_for(master_key: Option<&[u8; 32]>) -> &'static str {
    match master_key {
        Some(_) => CIPHERTEXT_V3_PREFIX,
        None => CIPHERTEXT_V2_PREFIX,
    }
}

/// 当前进程可用的凭据主密钥（系统钥匙串里的随机密钥）；不用或用不了系统钥匙串时为 None，加解密退回 v2
pub fn master_key() -> Option<&'static [u8; 32]> {
    super::keychain::master_key()
}

/// 密文是哪个版本的（诊断信息用）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CiphertextVersion {
    /// 系统钥匙串里的主密钥
    Keychain,
    /// 按机器标识派生的密钥
    MachineId,
    /// 更早的无前缀密文
    Legacy,
}

pub fn ciphertext_version(encrypted: &str) -> CiphertextVersion {
    if encrypted.starts_with(CIPHERTEXT_V3_PREFIX) {
        CiphertextVersion::Keychain
    } else if encrypted.starts_with(CIPHERTEXT_V2_PREFIX) {
        CiphertextVersion::MachineId
    } else {
        CiphertextVersion::Legacy
    }
}

/// 是否已经是当前版本（v3，或钥匙串不可用时的 v2）的密文。只判断格式，不代表一定能解密
pub fn is_current_ciphertext(encrypted: &str) -> bool {
    encrypted.starts_with(current_prefix_for(super::keychain::master_key()))
}

/// 仅供测试/迁移测试构造老格式密文（v1 DefaultHasher 密钥，无前缀）。
#[cfg(test)]
pub(crate) fn encrypt_legacy_v1_for_test(plaintext: &str) -> String {
    encrypt_with_key(&ENCRYPTION_KEY_V1, plaintext)
}

/// 迁移用老密钥（v1 DefaultHasher 或更早的 v0）加密的密码到当前版本的密文。
/// 返回 (是否需要迁移, 迁移后的新密文)
/// 如果返回 (false, None)，说明密码为空、无需迁移，或老密文已损坏解不开
/// 如果返回 (false, Some(_))，说明已经是当前版本的密文，无需迁移
/// 如果返回 (true, new_encrypted)，说明迁移成功
///
/// 主密钥可用时当前版本是 v3：v2 密文也会被换成 v3。主密钥不可用时 v3 密文解不开，
/// 返回 (false, None)，**不会被改写成 v2**——那样只会把「钥匙串暂时不可用」变成「密码永久丢失」
pub fn migrate_encrypted_password(
    master_key: Option<&[u8; 32]>,
    encrypted: Option<&str>,
) -> (bool, Option<String>) {
    let encrypted = match encrypted {
        Some(e) if !e.is_empty() => e,
        _ => return (false, None), // 空密码，无需迁移
    };

    if encrypted.starts_with(current_prefix_for(master_key)) {
        // 已经是当前版本：解密成功说明无需迁移，解不开则视为损坏
        return (
            false,
            decrypt_with_backend(master_key, encrypted).map(|_| encrypted.to_string()),
        );
    }

    // 老密文：能解开就重新用当前版本加密
    match decrypt_with_backend(master_key, encrypted) {
        Some(password) => (true, Some(encrypt_with_backend(master_key, &password))),
        None => (false, None), // 解不开：可能是损坏的数据，或者钥匙串不可用
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_encrypt_decrypt_roundtrip() {
        let password = "my_secret_password_123";
        let encrypted = encrypt_password(password);

        assert_ne!(encrypted, password);
        assert!(encrypted.len() > password.len());

        let decrypted = decrypt_password(&encrypted);
        assert_eq!(decrypted, Some(password.to_string()));
    }

    #[test]
    fn test_encrypt_produces_different_ciphertext() {
        let password = "same_password";
        let encrypted1 = encrypt_password(password);
        let encrypted2 = encrypt_password(password);

        assert_ne!(encrypted1, encrypted2);

        assert_eq!(decrypt_password(&encrypted1), Some(password.to_string()));
        assert_eq!(decrypt_password(&encrypted2), Some(password.to_string()));
    }

    #[test]
    fn test_decrypt_invalid_base64() {
        let result = decrypt_password("not_valid_base64!!!");
        assert_eq!(result, None);
    }

    #[test]
    fn test_decrypt_too_short() {
        let short_encrypted = BASE64.encode(vec![1, 2, 3]);
        let result = decrypt_password(&short_encrypted);
        assert_eq!(result, None);
    }

    #[test]
    fn test_decrypt_wrong_key() {
        let encrypted = encrypt_password("password");

        let wrong_key: &[u8; 32] = b"12345678901234567890123456789012";
        let cipher = Aes256Gcm::new(wrong_key.into());

        let raw = encrypted.strip_prefix(CIPHERTEXT_V2_PREFIX).unwrap();
        let combined = BASE64.decode(raw).unwrap();
        let (nonce_bytes, ciphertext) = combined.split_at(12);
        let nonce = Nonce::from_slice(nonce_bytes);

        let result = cipher.decrypt(nonce, ciphertext);
        assert!(result.is_err());
    }

    #[test]
    fn test_empty_password() {
        let encrypted = encrypt_password("");
        let decrypted = decrypt_password(&encrypted);
        assert_eq!(decrypted, Some(String::new()));
    }

    #[test]
    fn test_unicode_password() {
        let password = "密码测试🔐🔥";
        let encrypted = encrypt_password(password);
        let decrypted = decrypt_password(&encrypted);
        assert_eq!(decrypted, Some(password.to_string()));
    }

    #[test]
    fn test_machine_id_stability() {
        let id1 = get_stable_machine_id();
        let id2 = get_stable_machine_id();
        assert_eq!(id1, id2, "Machine ID should be consistent within a session");
    }

    #[test]
    fn test_new_ciphertext_is_versioned() {
        let encrypted = encrypt_password("secret");
        assert!(encrypted.starts_with(CIPHERTEXT_V2_PREFIX));
        assert!(is_current_ciphertext(&encrypted));
        assert!(!is_current_ciphertext("not-a-ciphertext"));
    }

    /// 固定输入 -> 固定密钥。这个断言失败说明 v2 KDF 变了，已有密文会解不开，
    /// 必须同时升版本前缀并保留旧密钥解密路径，不能直接改这个向量。
    #[test]
    fn test_v2_key_derivation_known_vector_is_stable() {
        let key = derive_key_v2_from_machine_id("iterminal-test-machine|user|/home/test");
        assert_eq!(
            hex::encode(key),
            "aaff9d68f21219917c842f1af77e5c5c4c82e673045ec25e2a8ee789be829297"
        );
    }

    #[test]
    fn test_v1_legacy_ciphertext_still_decrypts_and_migrates() {
        // 模拟旧版本写下的密文：裸 base64(nonce || ciphertext)，用 v1 DefaultHasher 密钥
        let legacy = encrypt_with_key(&ENCRYPTION_KEY_V1, "legacy-pass-123");
        assert!(!legacy.starts_with(CIPHERTEXT_V2_PREFIX));
        assert_eq!(
            decrypt_password(&legacy).as_deref(),
            Some("legacy-pass-123")
        );

        let (needs_migrate, new_encrypted) = migrate_encrypted_password(None, Some(&legacy));
        assert!(needs_migrate);
        let new_encrypted = new_encrypted.expect("should return re-encrypted value");
        assert!(new_encrypted.starts_with(CIPHERTEXT_V2_PREFIX));
        assert_eq!(
            decrypt_password(&new_encrypted).as_deref(),
            Some("legacy-pass-123")
        );

        // 已经是 v2 的密文不再迁移
        let (needs_migrate, same) = migrate_encrypted_password(None, Some(&new_encrypted));
        assert!(!needs_migrate);
        assert_eq!(same.as_deref(), Some(new_encrypted.as_str()));
    }

    #[test]
    fn test_v0_legacy_ciphertext_still_decrypts_and_migrates() {
        // 更早的一版密文（HOME/USER/PATH 派生），迁移逻辑也要认得
        let legacy = encrypt_with_key(&LEGACY_ENCRYPTION_KEY, "ancient-pass");
        assert_eq!(decrypt_password(&legacy).as_deref(), Some("ancient-pass"));
        let (needs_migrate, new_encrypted) = migrate_encrypted_password(None, Some(&legacy));
        assert!(needs_migrate);
        assert_eq!(
            decrypt_password(&new_encrypted.unwrap()).as_deref(),
            Some("ancient-pass")
        );
    }

    #[test]
    fn test_tampered_v2_ciphertext_fails() {
        let encrypted = encrypt_password("tamper-me");
        let raw = encrypted.strip_prefix(CIPHERTEXT_V2_PREFIX).unwrap();
        let mut bytes = BASE64.decode(raw).unwrap();
        // 改动密文最后一个字节（GCM 认证应失败）
        let last = bytes.len() - 1;
        bytes[last] ^= 0x01;
        let tampered = format!("{}{}", CIPHERTEXT_V2_PREFIX, BASE64.encode(bytes));
        assert_eq!(decrypt_password(&tampered), None);

        // 只截掉前缀也不行：老密钥解不开 v2 密文
        assert_eq!(decrypt_password(raw), None);

        // 空 / 损坏的迁移输入不 panic，也不产生新密文
        assert_eq!(
            migrate_encrypted_password(None, Some(&tampered)),
            (false, None)
        );
        assert_eq!(migrate_encrypted_password(None, Some("")), (false, None));
        assert_eq!(migrate_encrypted_password(None, None), (false, None));
    }

    /// 钥匙串主密钥下的加解密与迁移。后端由参数显式传入，不依赖进程里有没有真的钥匙串
    mod keychain_backend {
        use super::*;

        const KEY: [u8; 32] = [9u8; 32];
        const OTHER: [u8; 32] = [8u8; 32];

        #[test]
        fn v3_ciphertext_decrypts_only_with_its_master_key() {
            let encrypted = encrypt_with_backend(Some(&KEY), "secret");
            assert!(encrypted.starts_with(CIPHERTEXT_V3_PREFIX));
            assert_eq!(ciphertext_version(&encrypted), CiphertextVersion::Keychain);
            assert_eq!(
                decrypt_with_backend(Some(&KEY), &encrypted).as_deref(),
                Some("secret")
            );
            // 换一把主密钥、或主密钥不可用：都解不开，也不会回退到机器标识密钥
            assert_eq!(decrypt_with_backend(Some(&OTHER), &encrypted), None);
            assert_eq!(decrypt_with_backend(None, &encrypted), None);
        }

        #[test]
        fn without_master_key_new_ciphertexts_stay_v2_and_old_ones_still_decrypt() {
            let encrypted = encrypt_with_backend(None, "secret");
            assert!(encrypted.starts_with(CIPHERTEXT_V2_PREFIX));
            assert_eq!(ciphertext_version(&encrypted), CiphertextVersion::MachineId);
            assert_eq!(
                decrypt_with_backend(None, &encrypted).as_deref(),
                Some("secret")
            );
            // 有主密钥时照样能解 v2 和更早的密文
            assert_eq!(
                decrypt_with_backend(Some(&KEY), &encrypted).as_deref(),
                Some("secret")
            );
            let legacy = encrypt_with_key(&ENCRYPTION_KEY_V1, "legacy-pass");
            assert_eq!(ciphertext_version(&legacy), CiphertextVersion::Legacy);
            assert_eq!(
                decrypt_with_backend(None, &legacy).as_deref(),
                Some("legacy-pass")
            );
            assert_eq!(
                decrypt_with_backend(Some(&KEY), &legacy).as_deref(),
                Some("legacy-pass")
            );
        }

        #[test]
        fn migration_reencrypts_v2_as_v3_when_the_master_key_is_available() {
            let v2 = encrypt_with_backend(None, "pass-1");
            let (needs, new) = migrate_encrypted_password(Some(&KEY), Some(&v2));
            assert!(needs);
            let new = new.expect("re-encrypted");
            assert_eq!(ciphertext_version(&new), CiphertextVersion::Keychain);
            assert_eq!(
                decrypt_with_backend(Some(&KEY), &new).as_deref(),
                Some("pass-1")
            );

            // 已经是 v3 的不再迁移；更早的 v1 密文也能一步迁到 v3
            let (needs, same) = migrate_encrypted_password(Some(&KEY), Some(&new));
            assert!(!needs);
            assert_eq!(same.as_deref(), Some(new.as_str()));
            let legacy = encrypt_with_key(&ENCRYPTION_KEY_V1, "legacy-pass");
            let (needs, new) = migrate_encrypted_password(Some(&KEY), Some(&legacy));
            assert!(needs);
            assert_eq!(
                ciphertext_version(&new.unwrap()),
                CiphertextVersion::Keychain
            );
        }

        #[test]
        fn migration_without_master_key_leaves_v3_alone_and_keeps_v2_as_is() {
            let v3 = encrypt_with_backend(Some(&KEY), "pass-1");
            // 钥匙串不可用：v3 解不开，但不能被改写成别的东西
            assert_eq!(migrate_encrypted_password(None, Some(&v3)), (false, None));

            let v2 = encrypt_with_backend(None, "pass-2");
            assert_eq!(
                migrate_encrypted_password(None, Some(&v2)),
                (false, Some(v2.clone()))
            );
        }

        #[test]
        fn tampered_v3_ciphertext_fails() {
            let encrypted = encrypt_with_backend(Some(&KEY), "tamper-me");
            let raw = encrypted.strip_prefix(CIPHERTEXT_V3_PREFIX).unwrap();
            let mut bytes = BASE64.decode(raw).unwrap();
            let last = bytes.len() - 1;
            bytes[last] ^= 0x01;
            let tampered = format!("{}{}", CIPHERTEXT_V3_PREFIX, BASE64.encode(bytes));
            assert_eq!(decrypt_with_backend(Some(&KEY), &tampered), None);
            assert_eq!(
                migrate_encrypted_password(Some(&KEY), Some(&tampered)),
                (false, None)
            );
        }

        #[test]
        fn empty_and_invalid_inputs_are_ignored_by_migration() {
            for backend in [None, Some(&KEY)] {
                assert_eq!(migrate_encrypted_password(backend, None), (false, None));
                assert_eq!(migrate_encrypted_password(backend, Some("")), (false, None));
                assert_eq!(
                    migrate_encrypted_password(backend, Some("not-a-ciphertext")),
                    (false, None)
                );
            }
        }
    }
}
