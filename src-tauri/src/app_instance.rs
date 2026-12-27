//! 应用实例锁：GUI 进程启动时占住，退出时由系统释放；MCP 据此判断应用是否在运行。
//!
//! 只是存在标记，不阻止第二个实例启动（占不到就照常运行）。
//! 按本构建的 API 端口区分（debug 27150 / release 27149），开发实例和正式应用各占各的。

use std::fs::{File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use crate::commands::api::api_server_port;

/// GUI 进程持有的锁句柄：放进静态变量，活到进程退出
static HELD: OnceLock<File> = OnceLock::new();

/// 锁文件：~/.iterminal/app-<API 端口>.lock
fn lock_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| {
        home.join(".iterminal")
            .join(format!("app-{}.lock", api_server_port()))
    })
}

/// 打开（必要时创建）锁文件并独占上锁。已被别的进程 / 句柄占住时返回 Ok(None)。
/// 凭据主密钥的「取或建」也用它做跨进程互斥（见 db/keychain.rs）
pub(crate) fn try_hold(path: &Path) -> std::io::Result<Option<File>> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

/// GUI 进程启动时调用：占住锁直到进程退出。占不到说明已有实例在运行，不报错，照常启动
pub fn hold() {
    let Some(path) = lock_path() else {
        return;
    };
    if let Ok(Some(file)) = try_hold(&path) {
        let _ = HELD.set(file);
    }
}

/// 应用实例是否在运行
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstanceState {
    Running,
    NotRunning,
    /// 锁文件用不了（建不出、平台不支持文件锁）：宁可不自动启动，交给用户
    Unknown,
}

pub fn state() -> InstanceState {
    lock_path()
        .map(|path| state_of(&path))
        .unwrap_or(InstanceState::Unknown)
}

fn state_of(path: &Path) -> InstanceState {
    match try_hold(path) {
        // 占得到说明没有实例持有；句柄随即丢弃、锁跟着释放（空文件留在磁盘上无害）
        Ok(Some(_file)) => InstanceState::NotRunning,
        Ok(None) => InstanceState::Running,
        Err(_) => InstanceState::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lock_file(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "iterminal-instance-test-{tag}-{}",
            std::process::id()
        ))
    }

    #[test]
    fn lock_is_exclusive_and_released_with_the_handle() {
        let path = lock_file("lock");
        let held = try_hold(&path).unwrap().expect("第一个实例应能占住锁");
        assert_eq!(state_of(&path), InstanceState::Running);
        assert!(
            try_hold(&path).unwrap().is_none(),
            "已有实例占着时第二个占不到"
        );
        drop(held);
        assert_eq!(state_of(&path), InstanceState::NotRunning);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn unusable_lock_file_reads_as_unknown() {
        // 父路径是个文件：锁文件建不出来
        let file = lock_file("file");
        std::fs::write(&file, b"").unwrap();
        assert_eq!(state_of(&file.join("app.lock")), InstanceState::Unknown);
        let _ = std::fs::remove_file(&file);
    }
}
