//! 凭据主密钥的存放处：系统钥匙串（macOS Keychain / Windows 凭据管理器 / Linux Secret Service）。
//!
//! 以前的密钥是从机器标识派生的（主机名、用户名、HOME、硬件 UUID），这些信息在机器上公开可得，
//! 拿到数据库文件的人在同一台机器上就能解密。现在改为随机生成的主密钥存放在系统钥匙串里，
//! 数据库文件本身不再含有足以解密的信息（密文带 `v3:` 前缀）。
//!
//! 这次改动提升的是**机密性**：数据库文件单独泄露解不开。它不提供凭据的完整性——只要还接受 v2 / 无前缀的
//! 旧密文（为了兼容老数据），能写数据库却拿不到钥匙串的人，仍然可以用公开的机器标识派生 v2 密钥去伪造凭据。
//!
//! 以下情况不用钥匙串，加解密退回按机器标识派生的 v2 密钥（行为与以前完全一致，诊断信息里写明原因）：
//! - 环境变量 `ITERMINAL_KEYCHAIN=off`：排障用的退路；
//! - 开发构建默认不用：ad-hoc 签名的二进制每次重编签名都会变，macOS 会为每一次重编弹一次授权框。
//!   要联调钥匙串路径时设 `ITERMINAL_KEYCHAIN=on`；
//! - 系统钥匙串不可用（没有桌面会话的 Linux、用户拒绝了授权等）。
//!
//! 主密钥在每个进程里只解析一次，首次解析发生在 `init_database`（启动迁移要用它）：启用钥匙串时每次启动都会读
//! 钥匙串，即使库里一条凭据都没有；解析期间可能弹系统授权框。
//!
//! 「取或建主密钥」要跨进程互斥。应用不阻止开第二个实例（`app_instance::hold`），MCP 的自动拉起也可能同时
//! 起多个，它们会在各自启动时并发地第一次用到主密钥；而钥匙串的写入不是「不存在才能加」——各平台后端都是
//! 「有就覆盖、没有才新增」。实测不加锁时同时启动的 6 个进程里 5 个拿不到主密钥（后到的写入报「已存在」），
//! 在「双方都读到没有、后写的直接覆盖」的交错下还会各拿到一把不同的密钥，把凭据永久劈成两半。所以：
//! - 临界区放在 `~/.iterminal/credential-master-key.lock` 的文件锁里，读取也在锁内；
//! - 拿不到锁（超时、建不了锁文件、没有 HOME）时**只读不建**：读到已有密钥照常使用，读不到就退回 v2。
//!   少一个进程用上钥匙串，也好过两把密钥分叉。

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use keyring::Entry;
use rand::Rng;
use std::ffi::OsString;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// 与 tauri.conf.json 的 identifier 一致
const SERVICE: &str = "com.iterminal.ssh";

/// 等创建锁的最长时间。要盖住 macOS 授权框：持有锁的进程可能正等用户点「允许」，实测约 15 秒
const CREATION_LOCK_WAIT: Duration = Duration::from_secs(20);

/// 开发构建与正式构建用不同的条目（两边的数据库本来就是分开的）
fn account_name() -> &'static str {
    if cfg!(debug_assertions) {
        "credential-master-key-dev"
    } else {
        "credential-master-key"
    }
}

/// 主密钥的存取抽象：正式实现是系统钥匙串，测试用内存实现
pub trait MasterKeyStore: Send + Sync {
    /// 取主密钥；从未创建过时返回 `Ok(None)`
    fn load(&self) -> Result<Option<String>, String>;
    fn store(&self, secret: &str) -> Result<(), String>;
}

struct SystemKeychain {
    service: &'static str,
    account: &'static str,
}

impl MasterKeyStore for SystemKeychain {
    fn load(&self) -> Result<Option<String>, String> {
        let entry = Entry::new(self.service, self.account)
            .map_err(|e| format!("无法打开系统钥匙串: {e}"))?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("读取系统钥匙串失败: {e}")),
        }
    }

    fn store(&self, secret: &str) -> Result<(), String> {
        let entry = Entry::new(self.service, self.account)
            .map_err(|e| format!("无法打开系统钥匙串: {e}"))?;
        entry
            .set_password(secret)
            .map_err(|e| format!("写入系统钥匙串失败: {e}"))
    }
}

#[derive(Debug)]
enum Mode {
    Enabled,
    /// 不用钥匙串的原因，进诊断信息
    Disabled(String),
}

/// 环境变量 `ITERMINAL_KEYCHAIN` 的取值 → 是否使用系统钥匙串。
/// on / true / yes / 1 打开；off / false / no / 0 以及任何认不出的值关闭（忽略大小写与首尾空白）。
/// 关闭时带上原因——用户把值拼错时，诊断信息里要能看出来，而不是笼统地写成 off
fn parse_keychain_env(value: Option<&str>) -> Mode {
    let Some(raw) = value else {
        return if cfg!(debug_assertions) {
            Mode::Disabled("开发构建默认不用钥匙串，需要时设 ITERMINAL_KEYCHAIN=on".to_string())
        } else {
            Mode::Enabled
        };
    };
    let normalized = raw.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "on" | "true" | "yes" | "1" => Mode::Enabled,
        "" => Mode::Disabled("环境变量 ITERMINAL_KEYCHAIN 是空值，按 off 处理".to_string()),
        other => Mode::Disabled(if matches!(other, "off" | "false" | "no" | "0") {
            format!("环境变量 ITERMINAL_KEYCHAIN={other}")
        } else {
            format!("环境变量 ITERMINAL_KEYCHAIN=「{other}」无法识别，按 off 处理")
        }),
    }
}

fn current_keychain_env() -> Option<Result<String, OsString>> {
    std::env::var_os("ITERMINAL_KEYCHAIN").map(|v| v.into_string())
}

/// 是否使用系统钥匙串：环境变量优先；没设时正式构建用、开发构建不用
fn decide_mode() -> Mode {
    // 单元测试不访问系统钥匙串（哪怕环境里设了 ITERMINAL_KEYCHAIN=on）
    if cfg!(test) {
        return Mode::Disabled("单元测试不访问系统钥匙串".to_string());
    }

    let mode = match current_keychain_env() {
        None => parse_keychain_env(None),
        Some(Ok(value)) => parse_keychain_env(Some(&value)),
        Some(Err(_)) => {
            Mode::Disabled("环境变量 ITERMINAL_KEYCHAIN 不是合法的文本，按 off 处理".to_string())
        }
    };
    if let Mode::Disabled(reason) = &mode {
        if current_keychain_env().is_some() {
            // 被环境变量关掉是一种降级（新写入退回机器标识密钥），留一行日志
            eprintln!("[Keychain] 未使用系统钥匙串：{reason}");
        }
    }
    mode
}

fn decode_key(secret: &str) -> Option<[u8; 32]> {
    let bytes = BASE64.decode(secret.trim()).ok()?;
    let key: [u8; 32] = bytes.try_into().ok()?;
    Some(key)
}

/// 从存放处取主密钥；没有就生成一把新的存进去。
///
/// 存放处里已经有东西但不是合法的主密钥时返回错误、**不覆盖**：那意味着以前用它加密过的凭据已经解不开，
/// 覆盖只会把问题藏起来。
///
/// 「读 → 没有 → 生成 → 写」整体在 `lock_path` 的文件锁里，读取也在锁内：等锁的进程拿到锁时，前一个进程已经
/// 把新密钥写好，读到的是同一把。没拿到锁（含没给路径）时只读不建，见模块说明。
fn resolve(store: &dyn MasterKeyStore, lock_path: Option<&Path>) -> Result<[u8; 32], String> {
    let lock = acquire_creation_lock(lock_path, CREATION_LOCK_WAIT);
    match store.load()? {
        Some(secret) => {
            decode_key(&secret).ok_or_else(|| "系统钥匙串里的主密钥格式不对".to_string())
        }
        None if lock.0.is_none() => Err(
            "钥匙串里还没有主密钥，但没拿到创建锁（另一个进程正在创建，或 ~/.iterminal 不可写）：本次不新建，退回机器标识密钥"
                .to_string(),
        ),
        None => {
            let mut key = [0u8; 32];
            rand::thread_rng().fill(&mut key);
            match store.store(&BASE64.encode(key)) {
                Ok(()) => Ok(key),
                // 写不进去时再读一次：可能有进程在拿到锁之前就已经建好了，读到合法的就用它
                Err(err) => match store.load()? {
                    Some(secret) => decode_key(&secret)
                        .ok_or_else(|| "系统钥匙串里的主密钥格式不对".to_string()),
                    None => Err(err),
                },
            }
        }
    }
}

/// 锁文件：~/.iterminal/credential-master-key.lock（开发构建与正式构建的条目不同，但共用这把锁无害）
fn creation_lock_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".iterminal").join("credential-master-key.lock"))
}

/// 「取或建主密钥」期间持有的独占锁；进程退出时由系统释放
struct CreationLock(Option<File>);

impl Drop for CreationLock {
    fn drop(&mut self) {
        // 句柄随即丢弃也会释放，这里显式解锁只为表明意图
        if let Some(file) = self.0.take() {
            let _ = file.unlock();
        }
    }
}

/// 给 `lock_path` 上独占锁，最多等 `wait`。拿不到（超时、建不了锁文件、没给路径）时返回不含锁的句柄；
/// 调用方据此决定只读不建——互斥失败不能让已有的凭据读不出来，但也不能在没有互斥的情况下新建
fn acquire_creation_lock(lock_path: Option<&Path>, wait: Duration) -> CreationLock {
    let Some(path) = lock_path else {
        return CreationLock(None);
    };
    let started = Instant::now();
    let deadline = started + wait;
    let lock = loop {
        match crate::app_instance::try_hold(path) {
            Ok(Some(file)) => break CreationLock(Some(file)),
            Ok(None) => {
                if Instant::now() >= deadline {
                    break CreationLock(None);
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => break CreationLock(None),
        }
    };
    // 持锁的进程可能正停在系统授权框上等用户；等得久就留一行日志，方便解释「第二个实例为什么启动慢」
    let waited = started.elapsed();
    if waited > Duration::from_secs(1) {
        eprintln!(
            "[Keychain] 等待主密钥创建锁 {:.1} 秒{}",
            waited.as_secs_f64(),
            if lock.0.is_some() {
                ""
            } else {
                "，仍未拿到：本次只读不建"
            }
        );
    }
    lock
}

struct Resolved {
    key: Option<[u8; 32]>,
    /// 没用钥匙串的原因（用了就是 None）
    reason: Option<String>,
}

static RESOLVED: OnceLock<Resolved> = OnceLock::new();

fn resolve_once() -> Resolved {
    match decide_mode() {
        Mode::Disabled(reason) => Resolved {
            key: None,
            reason: Some(reason.to_string()),
        },
        Mode::Enabled => {
            let store = SystemKeychain {
                service: SERVICE,
                account: account_name(),
            };
            match resolve(&store, creation_lock_path().as_deref()) {
                Ok(key) => Resolved {
                    key: Some(key),
                    reason: None,
                },
                Err(e) => Resolved {
                    key: None,
                    reason: Some(e),
                },
            }
        }
    }
}

/// 主密钥；不用或用不了系统钥匙串时为 `None`，此时加解密退回 v2
pub fn master_key() -> Option<&'static [u8; 32]> {
    RESOLVED.get_or_init(resolve_once).key.as_ref()
}

pub fn keychain_active() -> bool {
    master_key().is_some()
}

/// 诊断信息：没用系统钥匙串的原因
pub fn unavailable_reason() -> Option<&'static str> {
    RESOLVED.get_or_init(resolve_once).reason.as_deref()
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::sync::atomic::AtomicUsize;
    use std::sync::Mutex;

    /// 内存实现：可在测试里预置、损坏，或模拟读写失败
    pub struct MemoryStore {
        pub secret: Mutex<Option<String>>,
        pub fail_load: bool,
        pub fail_store: bool,
    }

    impl MemoryStore {
        pub fn new() -> Self {
            Self {
                secret: Mutex::new(None),
                fail_load: false,
                fail_store: false,
            }
        }
    }

    impl Default for MemoryStore {
        fn default() -> Self {
            Self::new()
        }
    }

    impl super::MasterKeyStore for MemoryStore {
        fn load(&self) -> Result<Option<String>, String> {
            if self.fail_load {
                return Err("模拟：钥匙串不可用".into());
            }
            Ok(self.secret.lock().unwrap().clone())
        }

        fn store(&self, secret: &str) -> Result<(), String> {
            if self.fail_store {
                return Err("模拟：写入被拒绝".into());
            }
            *self.secret.lock().unwrap() = Some(secret.to_string());
            Ok(())
        }
    }

    /// 像真实的钥匙串后端一样「有就覆盖、没有才新增」，并统计写入次数
    pub struct OverwritingStore {
        pub secret: Mutex<Option<String>>,
        pub writes: AtomicUsize,
    }

    impl OverwritingStore {
        pub fn new() -> Self {
            Self {
                secret: Mutex::new(None),
                writes: 0.into(),
            }
        }
    }

    impl super::MasterKeyStore for OverwritingStore {
        fn load(&self) -> Result<Option<String>, String> {
            Ok(self.secret.lock().unwrap().clone())
        }

        fn store(&self, secret: &str) -> Result<(), String> {
            self.writes
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            *self.secret.lock().unwrap() = Some(secret.to_string());
            Ok(())
        }
    }

    /// 写入很慢的「有就覆盖」存放处：把并发窗口拉长到足以让没加锁的调用方交错
    pub struct SlowStore {
        pub inner: OverwritingStore,
        pub delay: std::time::Duration,
    }

    impl SlowStore {
        pub fn new(delay: std::time::Duration) -> Self {
            Self {
                inner: OverwritingStore::new(),
                delay,
            }
        }
    }

    impl super::MasterKeyStore for SlowStore {
        fn load(&self) -> Result<Option<String>, String> {
            self.inner.load()
        }

        fn store(&self, secret: &str) -> Result<(), String> {
            std::thread::sleep(self.delay);
            self.inner.store(secret)
        }
    }

    /// 模拟输掉创建竞争：第一次读的时候还没有密钥，写入失败，再读时别的进程已经建好了一把
    pub struct LostRaceStore {
        pub winner: String,
        pub writes: AtomicUsize,
        pub loads: AtomicUsize,
    }

    impl super::MasterKeyStore for LostRaceStore {
        fn load(&self) -> Result<Option<String>, String> {
            // 第一次读还没有；之后读得到赢家写的那把
            if self.loads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                Ok(None)
            } else {
                Ok(Some(self.winner.clone()))
            }
        }

        fn store(&self, _secret: &str) -> Result<(), String> {
            self.writes
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Err("模拟：条目已被别的进程创建".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{LostRaceStore, MemoryStore, OverwritingStore, SlowStore};
    use super::*;
    use std::sync::atomic::Ordering;
    use std::sync::Arc;

    fn temp_lock_path(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "iterminal-keychain-{tag}-{}.lock",
            std::process::id()
        ))
    }

    /// 用一个临时锁文件跑一段测试，结束后删掉锁文件
    fn with_temp_lock<T>(tag: &str, f: impl FnOnce(&Path) -> T) -> T {
        let path = temp_lock_path(tag);
        let _ = std::fs::remove_file(&path);
        let out = f(&path);
        let _ = std::fs::remove_file(&path);
        out
    }

    // ---------- 取或建 ----------

    #[test]
    fn creates_and_persists_a_random_key_when_the_store_is_empty() {
        with_temp_lock("create", |path| {
            let store = MemoryStore::new();
            let key = resolve(&store, Some(path)).expect("should create a key");
            let stored = store
                .secret
                .lock()
                .unwrap()
                .clone()
                .expect("key should be persisted");
            assert_eq!(decode_key(&stored), Some(key));

            // 之后有没有锁都读到同一把
            assert_eq!(resolve(&store, Some(path)), Ok(key));
            assert_eq!(resolve(&store, None), Ok(key));
        });
    }

    #[test]
    fn two_empty_stores_get_different_keys() {
        with_temp_lock("random-a", |a| {
            with_temp_lock("random-b", |b| {
                let key_a = resolve(&MemoryStore::new(), Some(a)).unwrap();
                let key_b = resolve(&MemoryStore::new(), Some(b)).unwrap();
                assert_ne!(key_a, key_b);
            })
        });
    }

    #[test]
    fn store_failure_means_no_key() {
        with_temp_lock("store-fail", |path| {
            let store = MemoryStore {
                fail_store: true,
                ..MemoryStore::new()
            };
            assert!(resolve(&store, Some(path)).is_err());
            let store = MemoryStore {
                fail_load: true,
                ..MemoryStore::new()
            };
            assert!(resolve(&store, Some(path)).is_err());
        });
    }

    #[test]
    fn corrupted_stored_key_is_an_error_and_is_not_overwritten() {
        let short = BASE64.encode([1u8; 16]);
        let long = format!("{}x", BASE64.encode([7u8; 32]));
        for bad in [String::new(), "not base64!!".to_string(), short, long] {
            let store = MemoryStore::new();
            *store.secret.lock().unwrap() = Some(bad.clone());
            let err = resolve(&store, None).expect_err("corrupted key must be reported");
            assert!(err.contains("格式不对"), "{bad}: {err}");
            // 坏值原样保留，不被新密钥覆盖
            assert_eq!(store.secret.lock().unwrap().as_deref(), Some(bad.as_str()));
        }
    }

    #[test]
    fn stored_key_round_trips_through_base64() {
        let key = [42u8; 32];
        assert_eq!(decode_key(&BASE64.encode(key)), Some(key));
        assert_eq!(
            decode_key(&format!("  {}  ", BASE64.encode(key))),
            Some(key)
        );
    }

    // ---------- 没拿到锁：只读不建 ----------

    #[test]
    fn without_the_lock_an_empty_store_is_never_created() {
        // 真实后端都是「有就覆盖」：没锁也允许新建的话，两个进程会各写一把、各返回自己的那把
        let store = OverwritingStore::new();
        let err = resolve(&store, None).expect_err("must not create without the lock");
        assert!(err.contains("没拿到创建锁"), "{err}");
        assert!(
            store.secret.lock().unwrap().is_none(),
            "store must stay empty"
        );
        assert_eq!(store.writes.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn without_the_lock_an_existing_key_is_still_used() {
        // 没锁的进程读到了持锁进程刚建好的密钥：照常使用，不会再写一把
        with_temp_lock("existing", |path| {
            let store = OverwritingStore::new();
            let created = resolve(&store, Some(path)).unwrap();
            assert_eq!(resolve(&store, None), Ok(created));
            assert_eq!(
                store.writes.load(Ordering::SeqCst),
                1,
                "the second caller must not write a key of its own"
            );
        });
    }

    #[test]
    fn losing_the_creation_race_reuses_the_key_the_other_process_created() {
        let winner = [77u8; 32];
        with_temp_lock("lost-race", |path| {
            let store = LostRaceStore {
                winner: BASE64.encode(winner),
                writes: 0.into(),
                loads: 0.into(),
            };
            // 写入失败（后到的进程得到「已存在」）：改用已经建好的那把，而不是报「钥匙串不可用」
            assert_eq!(resolve(&store, Some(path)), Ok(winner));
            assert_eq!(store.writes.load(Ordering::SeqCst), 1);
            assert_eq!(store.loads.load(Ordering::SeqCst), 2);
        });
    }

    // ---------- 并发 ----------

    #[test]
    fn concurrent_first_use_yields_one_shared_key() {
        // 4 个调用方同时第一次取主密钥，存放处写入很慢：必须拿到同一把，且只写一次
        with_temp_lock("concurrent", |path| {
            let store = Arc::new(SlowStore::new(Duration::from_millis(300)));
            let handles: Vec<_> = (0..4)
                .map(|_| {
                    let store = Arc::clone(&store);
                    let path = path.to_path_buf();
                    std::thread::spawn(move || resolve(&*store, Some(&path)))
                })
                .collect();
            let keys: Vec<[u8; 32]> = handles
                .into_iter()
                .map(|handle| handle.join().unwrap().expect("every caller gets a key"))
                .collect();
            assert!(
                keys.windows(2).all(|pair| pair[0] == pair[1]),
                "all callers must see the same key"
            );
            assert_eq!(store.inner.writes.load(Ordering::SeqCst), 1);
        });
    }

    #[test]
    fn without_the_lock_concurrent_first_use_really_does_fork() {
        // 对照：同样的并发不加锁，各调用方会拿到不同的密钥（说明上面的锁不是多余的）
        let store = Arc::new(SlowStore::new(Duration::from_millis(300)));
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let store = Arc::clone(&store);
                std::thread::spawn(move || {
                    // 绕过「没锁不新建」的检查，直接模拟没有互斥时的读-生成-写
                    match store.load() {
                        Ok(Some(secret)) => decode_key(&secret).unwrap(),
                        _ => {
                            let mut key = [0u8; 32];
                            rand::thread_rng().fill(&mut key);
                            store.store(&BASE64.encode(key)).unwrap();
                            key
                        }
                    }
                })
            })
            .collect();
        let keys: Vec<[u8; 32]> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let distinct: std::collections::HashSet<[u8; 32]> = keys.into_iter().collect();
        assert!(
            distinct.len() > 1,
            "unlocked read-generate-write forks the key"
        );
    }

    // ---------- 锁本身 ----------

    #[test]
    fn creation_lock_lets_only_one_holder_at_a_time() {
        use std::sync::mpsc;

        with_temp_lock("mutual", |path| {
            let first = acquire_creation_lock(Some(path), Duration::from_secs(5));
            assert!(first.0.is_some(), "an uncontended lock must be acquired");

            let (tx, rx) = mpsc::channel();
            let waiter_path = path.to_path_buf();
            let waiter = std::thread::spawn(move || {
                let _second = acquire_creation_lock(Some(&waiter_path), Duration::from_secs(10));
                tx.send(()).expect("report acquisition");
            });

            // 第一个还拿着锁：第二个不该拿到
            assert!(
                rx.recv_timeout(Duration::from_millis(300)).is_err(),
                "second holder must wait while the first one holds the lock"
            );
            drop(first);
            rx.recv_timeout(Duration::from_secs(10))
                .expect("second holder acquires right after the first releases");
            waiter.join().unwrap();
        });
    }

    #[test]
    fn creation_lock_gives_up_after_the_timeout_and_without_a_path() {
        use std::sync::mpsc;

        with_temp_lock("timeout", |path| {
            let holder = acquire_creation_lock(Some(path), Duration::from_secs(1));
            assert!(holder.0.is_some());

            let (tx, rx) = mpsc::channel();
            let waiter_path = path.to_path_buf();
            std::thread::spawn(move || {
                let gave_up = acquire_creation_lock(Some(&waiter_path), Duration::from_millis(200));
                tx.send(gave_up.0.is_none()).expect("report");
            });
            assert_eq!(
                rx.recv_timeout(Duration::from_secs(5)).ok(),
                Some(true),
                "must give up (no lock) once the wait budget is spent"
            );
            drop(holder);
        });

        // 没给路径、或建不了锁文件：不阻塞，直接返回不含锁的句柄
        assert!(acquire_creation_lock(None, Duration::from_secs(1))
            .0
            .is_none());
        let impossible = std::env::temp_dir().join("iterminal-no-such-dir\u{0}/x.lock");
        let started = Instant::now();
        assert!(
            acquire_creation_lock(Some(&impossible), Duration::from_secs(5))
                .0
                .is_none()
        );
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    // ---------- 环境变量 ----------

    #[test]
    fn keychain_env_values_are_parsed_and_explained() {
        for on in ["on", "ON", " true ", "Yes", "1"] {
            assert!(
                matches!(parse_keychain_env(Some(on)), Mode::Enabled),
                "{on}"
            );
        }
        for off in ["off", "OFF", " false ", "no", "0"] {
            match parse_keychain_env(Some(off)) {
                Mode::Disabled(reason) => {
                    assert!(reason.contains("ITERMINAL_KEYCHAIN="), "{off}: {reason}")
                }
                Mode::Enabled => panic!("{off} must disable the keychain"),
            }
        }
        // 拼错的值要说清楚是「无法识别」，不能笼统地说成 off
        match parse_keychain_env(Some("onn")) {
            Mode::Disabled(reason) => assert!(reason.contains("无法识别"), "{reason}"),
            Mode::Enabled => panic!("a typo must not enable the keychain"),
        }
        match parse_keychain_env(Some("  ")) {
            Mode::Disabled(reason) => assert!(reason.contains("空值"), "{reason}"),
            Mode::Enabled => panic!("blank must disable the keychain"),
        }
        // 没设：开发构建默认不用（说明原因），正式构建默认用
        match (cfg!(debug_assertions), parse_keychain_env(None)) {
            (true, Mode::Disabled(reason)) => assert!(reason.contains("开发构建"), "{reason}"),
            (false, Mode::Enabled) => {}
            (debug, other) => panic!("unexpected default for debug_assertions={debug}: {other:?}"),
        }
    }

    #[test]
    fn test_process_never_touches_the_system_keychain() {
        // 本进程是测试进程：即使环境里设了 on，也按「不用」处理
        assert!(matches!(decide_mode(), Mode::Disabled(_)));
    }

    /// 真钥匙串联调：默认跳过；设 ITERMINAL_TEST_REAL_KEYCHAIN=1 时在真机上跑。
    /// 用独立的测试条目，跑完删掉，不碰应用自己的主密钥
    #[test]
    fn real_system_keychain_roundtrip_when_opted_in() {
        if std::env::var("ITERMINAL_TEST_REAL_KEYCHAIN")
            .ok()
            .as_deref()
            != Some("1")
        {
            return;
        }
        let service: &'static str =
            Box::leak(format!("com.iterminal.ssh.test.{}", std::process::id()).into_boxed_str());
        let store = SystemKeychain {
            service,
            account: "roundtrip",
        };
        // 先清掉上次可能残留的条目
        let _ = Entry::new(service, "roundtrip").and_then(|e| e.delete_credential());

        with_temp_lock("real", |path| {
            let key = resolve(&store, Some(path)).expect("real keychain should create a key");
            // 没有锁的后来者读到同一把
            assert_eq!(resolve(&store, None), Ok(key));
        });

        Entry::new(service, "roundtrip")
            .expect("entry")
            .delete_credential()
            .expect("cleanup");
        assert_eq!(store.load(), Ok(None));
    }
}
