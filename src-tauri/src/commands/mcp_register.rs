//! MCP server 安装指令生成。
//!
//! MCP server 内置于应用可执行文件：`iTerminal --mcp`（stdio）。不依赖 Node.js，不随包分发脚本。
//! 接入方式为"引导 agent 自安装"：把生成的指令文本发给任意 AI 客户端，
//! 由它自己写入 MCP 配置——不为各家配置格式做适配，天然覆盖所有客户端。

/// 当前运行的可执行文件：MCP server 就是它本身
fn mcp_executable() -> Result<String, String> {
    let path =
        std::env::current_exe().map_err(|e| format!("无法定位 iTerminal 可执行文件: {e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

/// 兼容旧版注册方式（`command: node`、args 指向 `~/.iterminal/bin/mcp-launcher.mjs`）：
/// 把已经存在的启动器改写成转调 `iterminal --mcp`，老配置不必重新注册就能继续用。
/// 只在启动器已存在时改写——新的安装指令直接指向可执行文件，不生成这个文件。
pub fn sync_legacy_launcher() -> Result<(), String> {
    if !maintains_legacy_launcher(cfg!(debug_assertions)) {
        return Ok(());
    }
    let Some(home) = dirs::home_dir() else {
        return Ok(());
    };
    let launcher = home.join(".iterminal").join("bin").join("mcp-launcher.mjs");
    sync_file(&launcher, || legacy_launcher_content(&mcp_executable()?))
}

/// 只有正式构建维护旧启动器：还在用旧注册的 AI 工具要连的是正式版。
/// 开发构建不碰它——否则 dev 实例一启动就把它指向 debug 二进制，
/// 那些 AI 工具会连到开发实例上，直到正式版下次启动才恢复
fn maintains_legacy_launcher(dev_build: bool) -> bool {
    !dev_build
}

/// 启动器已存在、且内容不同才改写
fn sync_file(
    launcher: &std::path::Path,
    content: impl FnOnce() -> Result<String, String>,
) -> Result<(), String> {
    if !launcher.exists() {
        return Ok(());
    }
    let content = content()?;

    // 幂等：内容没变不重写（避免每次启动都动 mtime）
    if std::fs::read_to_string(launcher).is_ok_and(|old| old == content) {
        return Ok(());
    }
    std::fs::write(launcher, content).map_err(|e| format!("更新 MCP 启动器失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(launcher, std::fs::Permissions::from_mode(0o755));
    }
    Ok(())
}

/// 旧版启动器的内容：用 Node 起一个子进程转调 `iterminal --mcp`，标准输入输出直接继承给子进程
/// （JSON-RPC 不经过这层转发；MCP 会话结束时 stdin 关闭，子进程随之退出）。
fn legacy_launcher_content(exe: &str) -> Result<String, String> {
    // 路径放进 JS 字符串字面量：反斜杠、引号等交给 JSON 的转义规则
    let exe_literal = serde_json::to_string(exe).map_err(|e| e.to_string())?;
    Ok(format!(
        r#"#!/usr/bin/env node
// 由 iTerminal 自动生成：兼容旧版 MCP 配置（node + 本文件）。
// 新配置不需要 Node：command 直接用 iTerminal 可执行文件，args 为 ["--mcp"]。
import {{ spawn }} from "node:child_process";

const child = spawn({exe_literal}, ["--mcp"], {{ stdio: "inherit", windowsHide: true }});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {{
  process.on(signal, () => child.kill(signal));
}}
child.on("error", (error) => {{
  console.error("[iterminal-mcp] 无法启动 iTerminal 内置 MCP server: " + error.message);
  process.exit(1);
}});
child.on("exit", (code) => {{
  process.exit(code ?? 1);
}});
"#
    ))
}

/// 组装"发给任意 AI agent 的安装指令"：由 agent 自己改自己的 MCP 配置。
#[tauri::command]
pub async fn get_mcp_install_instruction() -> Result<String, String> {
    Ok(install_instruction(&mcp_executable()?))
}

fn install_instruction(exe: &str) -> String {
    format!(
        "请帮我注册 iTerminal 的 MCP server：名称 `iterminal`，stdio 传输，command 用 `{exe}`，args 为 `[\"--mcp\"]`。\
MCP server 内置于 iTerminal 应用本身（Rust 原生，不需要 Node.js），与本机应用的通信和鉴权全自动完成，无需配置环境变量。\
前提：在 iTerminal 的设置里开启 MCP 服务；应用没打开时，调用工具会在后台自动启动它。\
请把它写入你的 MCP 配置并启用，之后重启 MCP 会话即可使用 iter_* 系列工具。"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 从启动器脚本里取出 spawn 的第一个参数（JS 字符串字面量），按 JSON 规则还原
    fn spawned_executable(script: &str) -> String {
        let start = script
            .find("const child = spawn(")
            .expect("没有 spawn 调用")
            + "const child = spawn(".len();
        let end = start
            + script[start..]
                .find(", [\"--mcp\"]")
                .expect("spawn 的参数不是 --mcp");
        serde_json::from_str(&script[start..end]).expect("可执行文件路径不是合法的 JS 字符串字面量")
    }

    #[test]
    fn legacy_launcher_spawns_the_native_server() {
        let script =
            legacy_launcher_content("/Applications/iTerminal.app/Contents/MacOS/iterminal")
                .unwrap();
        assert!(script.starts_with("#!/usr/bin/env node\n"));
        assert_eq!(
            spawned_executable(&script),
            "/Applications/iTerminal.app/Contents/MacOS/iterminal"
        );
        assert!(script.contains("stdio: \"inherit\""));
        assert!(
            !script.contains("mcp-bundle"),
            "旧启动器不能再指向已移除的 Node 运行包"
        );
    }

    #[test]
    fn legacy_launcher_escapes_paths_for_the_js_literal() {
        // Windows 路径的反斜杠、带引号的目录名：转义错了拼出来的 JS 字面量就会被吃掉分隔符
        let exe = r#"C:\Program Files\iTerminal "beta"\iterminal.exe"#;
        let script = legacy_launcher_content(exe).unwrap();
        assert_eq!(spawned_executable(&script), exe);
    }

    #[test]
    fn only_release_builds_maintain_the_legacy_launcher() {
        // 还在用旧注册的 AI 工具要连的是正式版，开发构建不能把启动器指向自己
        assert!(maintains_legacy_launcher(false));
        assert!(!maintains_legacy_launcher(true));
    }

    fn launcher_path(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "iterminal-launcher-test-{tag}-{}",
            std::process::id()
        ))
    }

    #[test]
    fn legacy_launcher_is_never_created() {
        let launcher = launcher_path("absent");
        sync_file(&launcher, || Ok("new".to_string())).unwrap();
        assert!(!launcher.exists());
    }

    #[test]
    fn stale_legacy_launcher_is_rewritten() {
        let launcher = launcher_path("stale");
        std::fs::write(&launcher, "old").unwrap();
        sync_file(&launcher, || Ok("new".to_string())).unwrap();
        assert_eq!(std::fs::read_to_string(&launcher).unwrap(), "new");
        let _ = std::fs::remove_file(&launcher);
    }

    #[test]
    fn unchanged_legacy_launcher_is_left_alone() {
        let launcher = launcher_path("same");
        std::fs::write(&launcher, "same").unwrap();
        let modified =
            |path: &std::path::Path| std::fs::metadata(path).unwrap().modified().unwrap();
        let before = modified(&launcher);
        std::thread::sleep(std::time::Duration::from_millis(20));
        sync_file(&launcher, || Ok("same".to_string())).unwrap();
        assert_eq!(
            modified(&launcher),
            before,
            "内容没变时不该重写（每次启动都动 mtime）"
        );
        let _ = std::fs::remove_file(&launcher);
    }

    #[test]
    fn install_instruction_points_directly_at_the_executable() {
        let text = install_instruction("/opt/iTerminal.app/Contents/MacOS/iterminal");
        assert!(text.contains("command 用 `/opt/iTerminal.app/Contents/MacOS/iterminal`"));
        assert!(text.contains("args 为 `[\"--mcp\"]`"));
        assert!(text.contains("无需配置环境变量"));
        assert!(text.contains("自动启动"), "应用没打开时会自动启动，不必再要求保持运行");
        assert!(!text.contains("mcp-launcher"), "新注册不该再经过启动器");
        assert!(!text.contains("127.0.0.1"), "内部 API 细节不必写进给 AI 工具的指令");
    }
}
