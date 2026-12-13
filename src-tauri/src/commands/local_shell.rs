use once_cell::sync::Lazy;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

struct LocalShellSession {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
}

static LOCAL_SHELLS: Lazy<Mutex<HashMap<String, Arc<Mutex<LocalShellSession>>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn default_shell_program() -> String {
    #[cfg(target_os = "windows")]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string())
    }
}

/// 启动本地 PTY Shell，返回以 `local-` 开头的 shell_id，输出通过 `shell-output-{shell_id}` 推送
#[tauri::command]
pub async fn open_local_shell(
    cols: Option<u16>,
    rows: Option<u16>,
    app: AppHandle,
) -> Result<String, String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.unwrap_or(24),
            cols: cols.unwrap_or(80),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("创建本地终端 PTY 失败: {e}"))?;

    let program = default_shell_program();
    let mut cmd = CommandBuilder::new(&program);
    #[cfg(not(target_os = "windows"))]
    {
        cmd.arg("-l");
    }
    if let Some(home) = dirs::home_dir() {
        cmd.cwd(home);
    }
    cmd.env("TERM", "xterm-256color");

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("启动本地 Shell ({program}) 失败: {e}"))?;

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("获取本地终端输出流失败: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("获取本地终端输入流失败: {e}"))?;

    let shell_id = format!("local-{}", chrono::Utc::now().timestamp_millis());
    let session = Arc::new(Mutex::new(LocalShellSession {
        master: pair.master,
        writer,
        child,
    }));

    LOCAL_SHELLS
        .lock()
        .map_err(|e| format!("锁定本地终端会话表失败: {e}"))?
        .insert(shell_id.clone(), session);

    let event_name = format!("shell-output-{shell_id}");
    let read_shell_id = shell_id.clone();

    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let text = String::from_utf8_lossy(&buf[..n]).to_string();
                    let _ = app.emit(&event_name, text);
                }
                Err(_) => break,
            }
        }
        if let Ok(mut map) = LOCAL_SHELLS.lock() {
            map.remove(&read_shell_id);
        }
    });

    Ok(shell_id)
}

#[tauri::command]
pub async fn write_local_shell(id: String, data: String) -> Result<(), String> {
    let session = LOCAL_SHELLS
        .lock()
        .map_err(|e| format!("锁定本地终端会话表失败: {e}"))?
        .get(&id)
        .cloned()
        .ok_or_else(|| format!("本地终端会话不存在: {id}"))?;

    let mut guard = session
        .lock()
        .map_err(|e| format!("锁定本地终端失败: {e}"))?;
    guard
        .writer
        .write_all(data.as_bytes())
        .map_err(|e| format!("写入本地终端失败: {e}"))?;
    let _ = guard.writer.flush();
    Ok(())
}

#[tauri::command]
pub async fn resize_local_shell(id: String, cols: u16, rows: u16) -> Result<(), String> {
    let session = LOCAL_SHELLS
        .lock()
        .map_err(|e| format!("锁定本地终端会话表失败: {e}"))?
        .get(&id)
        .cloned()
        .ok_or_else(|| format!("本地终端会话不存在: {id}"))?;

    let guard = session
        .lock()
        .map_err(|e| format!("锁定本地终端失败: {e}"))?;
    guard
        .master
        .resize(PtySize {
            rows: rows.max(1),
            cols: cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("调整本地终端尺寸失败: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn close_local_shell(id: String) -> Result<(), String> {
    let session = LOCAL_SHELLS
        .lock()
        .map_err(|e| format!("锁定本地终端会话表失败: {e}"))?
        .remove(&id);

    if let Some(session) = session {
        if let Ok(mut guard) = session.lock() {
            let _ = guard.child.kill();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_default_shell_program_non_empty() {
        assert!(!default_shell_program().trim().is_empty());
    }
}
