//! 应用没启动时，由工具调用在后台把应用拉起来，等它的 MCP 服务就绪。
//!
//! 会话在应用进程里，MCP 只是本机 API 的客户端；应用没开，过去只能报连接被拒。
//! 只对工具调用生效（ApiClient::for_tool_calls），AI 工具一连上就做的资源列举不会触发；
//! 并且尊重设置里的 MCP 开关：应用在运行而服务没开时不启动，也不替用户打开开关。

use std::ffi::OsStr;
use std::future::Future;
use std::net::SocketAddr;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

use crate::app_instance::{self, InstanceState};
use crate::commands::api::api_server_port;

/// 等应用启动并开启 MCP 服务的上限
const READY_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_INTERVAL: Duration = Duration::from_millis(200);
/// 拉起过一次之后，这段时间内不再重复拉起（应用起来了但服务没开时，不至于每次调用都再拉）
const LAUNCH_COOLDOWN: Duration = Duration::from_secs(10);

/// 连不上应用、这次又没有拉起它：刚拉起过可能还在启动，或端点不是本机的默认端点
pub(super) const UNREACHABLE: &str =
    "连不上 iTerminal 的 MCP 服务。请确认 iTerminal 已启动，并在「设置 → MCP」里开启 MCP 服务";

const RUNNING_BUT_OFF: &str =
    "iTerminal 正在运行，但 MCP 服务未开启。请在 iTerminal 的「设置 → MCP」里打开 MCP 服务后重试";
const MANUAL_HINT: &str = "请手动打开 iTerminal，并确认「设置 → MCP」里 MCP 服务已开启";

fn not_ready() -> String {
    format!(
        "已后台启动 iTerminal，但 MCP 服务 {} 秒内没有就绪。请确认应用已打开，并在「设置 → MCP」里开启 MCP 服务后重试",
        READY_TIMEOUT.as_secs()
    )
}

/// 拉起节流：记上一次拉起的时间
struct LaunchGate {
    last_attempt: Option<Instant>,
}

impl LaunchGate {
    const fn new() -> Self {
        Self { last_attempt: None }
    }

    /// 距上一次拉起还在冷却期内时返回 false
    fn enter(&mut self) -> bool {
        if self
            .last_attempt
            .is_some_and(|at| at.elapsed() < LAUNCH_COOLDOWN)
        {
            return false;
        }
        self.last_attempt = Some(Instant::now());
        true
    }
}

/// 整个 MCP 进程共用：并发的工具调用排成一次拉起
static GATE: Mutex<LaunchGate> = Mutex::const_new(LaunchGate::new());

/// 确保应用在运行且 MCP 服务可连：调用方拿到 Ok 后重发请求，Err 是给调用方看的完整原因
pub async fn ensure_app() -> Result<(), String> {
    // 锁在整个拉起过程中都持有：并发的工具调用等这一次结束，再各自重试请求
    let mut gate = GATE.lock().await;
    ensure_app_with(
        &mut gate,
        app_instance::state,
        async {
            tokio::task::spawn_blocking(launch_app_blocking)
                .await
                .map_err(|join| join.to_string())?
        },
        wait_ready(api_addr()),
    )
    .await
}

/// 决策部分，不碰进程和文件：
/// - 应用在运行（或无法确认）：不启动，直接说明原因
/// - 没在运行且过了冷却期：拉起，再等服务就绪
async fn ensure_app_with(
    gate: &mut LaunchGate,
    state: impl FnOnce() -> InstanceState,
    launch: impl Future<Output = Result<(), String>>,
    ready: impl Future<Output = bool>,
) -> Result<(), String> {
    match state() {
        InstanceState::Running => return Err(RUNNING_BUT_OFF.to_string()),
        InstanceState::Unknown => {
            return Err(format!(
                "无法确认 iTerminal 是否在运行，所以没有自动启动。{MANUAL_HINT}"
            ))
        }
        InstanceState::NotRunning => {}
    }
    if !gate.enter() {
        // 刚拉起过（并发调用时它可能还在启动）：不重复拉起，让调用方直接重试
        return Ok(());
    }
    launch
        .await
        .map_err(|reason| format!("后台启动 iTerminal 失败：{reason}。{MANUAL_HINT}"))?;
    if ready.await {
        Ok(())
    } else {
        Err(not_ready())
    }
}

fn api_addr() -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], api_server_port()))
}

/// 轮询到 API 端口开始监听为止
async fn wait_ready(addr: SocketAddr) -> bool {
    wait_ready_within(
        || async move { tokio::net::TcpStream::connect(addr).await.is_ok() },
        READY_TIMEOUT,
    )
    .await
}

/// 隔一会儿试一次 `probe`，通了返回 true，超过 `limit` 还不通返回 false
async fn wait_ready_within<F, Fut>(mut probe: F, limit: Duration) -> bool
where
    F: FnMut() -> Fut,
    Fut: Future<Output = bool>,
{
    let deadline = Instant::now() + limit;
    loop {
        if probe().await {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

/// 当前后台拉起 GUI：MCP 和应用是同一个可执行文件
fn launch_app_blocking() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法定位 iTerminal 可执行文件: {e}"))?;
    let mut command = launch_command(&exe);
    // stdio 必须切断：MCP 的 stdout 是 JSON-RPC 通道，应用启动时打的日志不能混进去
    command.stdin(Stdio::null());
    if command.get_program() == OsStr::new("open") {
        // `open` 自己很快退出，等它退出才知道有没有拉成功
        let output = command
            .output()
            .map_err(|e| format!("无法执行 open: {e}"))?;
        if output.status.success() {
            return Ok(());
        }
        let reason = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if reason.is_empty() {
            format!("open 退出码 {}", output.status.code().unwrap_or(-1))
        } else {
            reason
        });
    }
    command.stdout(Stdio::null()).stderr(Stdio::null());
    command
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法启动 {}: {e}", exe.display()))
}

/// 怎么启动应用
fn launch_command(exe: &Path) -> Command {
    // macOS 上在应用包里：把整个应用包交给 `open`（LaunchServices），-g 表示不切到前台——
    // 用户此刻在 AI 工具里，刚拉起的应用不该把焦点抢走。
    // 其余情况直接执行自身：不带参数启动就是应用
    match bundle_path(exe) {
        Some(bundle) if cfg!(target_os = "macos") => {
            let mut command = Command::new("open");
            command.arg("-g").arg(bundle);
            command
        }
        _ => {
            let mut command = Command::new(exe);
            detach(&mut command);
            command
        }
    }
}

/// `<...>/X.app/Contents/MacOS/<可执行文件>` → `<...>/X.app`；不是应用包里的布局返回 None
fn bundle_path(exe: &Path) -> Option<&Path> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    if macos.file_name() != Some(OsStr::new("MacOS"))
        || contents.file_name() != Some(OsStr::new("Contents"))
    {
        return None;
    }
    let bundle = contents.parent()?;
    bundle
        .file_name()?
        .to_str()?
        .ends_with(".app")
        .then_some(bundle)
}

/// 让应用不随 MCP 进程一起被收掉
#[cfg(unix)]
fn detach(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    // 放进独立的进程组：AI 工具按进程组结束 MCP 时不会带上它
    command.process_group(0);
}

#[cfg(windows)]
fn detach(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// 跑一次决策；`launches` 记下拉起次数，`launch_result` / `ready` 是拉起和就绪两个步骤的结果
    async fn ensure(
        gate: &mut LaunchGate,
        state: InstanceState,
        launches: &Arc<AtomicUsize>,
        launch_result: Result<(), String>,
        ready: bool,
    ) -> Result<(), String> {
        let launches = Arc::clone(launches);
        ensure_app_with(
            gate,
            || state,
            async move {
                launches.fetch_add(1, Ordering::SeqCst);
                launch_result
            },
            std::future::ready(ready),
        )
        .await
    }

    fn fresh() -> (LaunchGate, Arc<AtomicUsize>) {
        (LaunchGate::new(), Arc::new(AtomicUsize::new(0)))
    }

    #[tokio::test]
    async fn running_app_with_mcp_off_is_left_alone() {
        let (mut gate, launches) = fresh();
        let result = ensure(&mut gate, InstanceState::Running, &launches, Ok(()), true).await;
        assert_eq!(result.unwrap_err(), RUNNING_BUT_OFF);
        assert_eq!(
            launches.load(Ordering::SeqCst),
            0,
            "应用在运行时不该再拉一个"
        );
    }

    #[tokio::test]
    async fn unknown_state_does_not_launch() {
        let (mut gate, launches) = fresh();
        let result = ensure(&mut gate, InstanceState::Unknown, &launches, Ok(()), true).await;
        let error = result.unwrap_err();
        assert!(error.contains("没有自动启动"), "{error}");
        assert!(error.contains("设置 → MCP"), "{error}");
        assert_eq!(launches.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn app_not_running_is_launched_once_service_is_ready() {
        let (mut gate, launches) = fresh();
        let result = ensure(
            &mut gate,
            InstanceState::NotRunning,
            &launches,
            Ok(()),
            true,
        )
        .await;
        assert_eq!(result, Ok(()));
        assert_eq!(launches.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn service_never_ready_points_at_the_mcp_switch() {
        let (mut gate, launches) = fresh();
        let result = ensure(
            &mut gate,
            InstanceState::NotRunning,
            &launches,
            Ok(()),
            false,
        )
        .await;
        let error = result.unwrap_err();
        assert!(
            error.contains(&format!("{} 秒内没有就绪", READY_TIMEOUT.as_secs())),
            "{error}"
        );
        assert!(error.contains("设置 → MCP"), "{error}");
    }

    #[tokio::test]
    async fn launch_failure_keeps_the_reason() {
        let (mut gate, launches) = fresh();
        let result = ensure(
            &mut gate,
            InstanceState::NotRunning,
            &launches,
            Err("open: 应用不存在".to_string()),
            true,
        )
        .await;
        let error = result.unwrap_err();
        assert!(
            error.contains("后台启动 iTerminal 失败：open: 应用不存在"),
            "{error}"
        );
        assert!(error.contains("手动打开"), "{error}");
    }

    #[tokio::test]
    async fn launch_is_not_repeated_within_the_cooldown() {
        let (mut gate, launches) = fresh();
        ensure(
            &mut gate,
            InstanceState::NotRunning,
            &launches,
            Ok(()),
            false,
        )
        .await
        .unwrap_err();
        // 第二次调用（比如应用起来了但服务没开）：不再拉起，直接放行让调用方重试
        let again = ensure(
            &mut gate,
            InstanceState::NotRunning,
            &launches,
            Ok(()),
            true,
        )
        .await;
        assert_eq!(again, Ok(()));
        assert_eq!(launches.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn bundle_layout_resolves_to_the_app_bundle() {
        assert_eq!(
            bundle_path(Path::new(
                "/Applications/iTerminal.app/Contents/MacOS/iterminal"
            )),
            Some(Path::new("/Applications/iTerminal.app"))
        );
        // 裸二进制（cargo build 的产物、Windows、Linux）：不在应用包里
        assert_eq!(
            bundle_path(Path::new("/Users/me/target/debug/iterminal")),
            None
        );
        // 目录名对不上应用包的布局
        assert_eq!(
            bundle_path(Path::new("/opt/iTerminal.app/MacOS/Contents/iterminal")),
            None
        );
    }

    #[test]
    fn bare_executable_is_spawned_directly_with_no_arguments() {
        let exe = Path::new("/Users/me/target/debug/iterminal");
        let command = launch_command(exe);
        assert_eq!(command.get_program(), exe.as_os_str());
        assert_eq!(command.get_args().count(), 0, "带参数会被当成 MCP 模式");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn app_bundle_is_opened_in_the_background() {
        let command = launch_command(Path::new(
            "/Applications/iTerminal.app/Contents/MacOS/iterminal",
        ));
        assert_eq!(command.get_program(), "open");
        let args: Vec<_> = command
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args, ["-g", "/Applications/iTerminal.app"]);
    }

    /// 前 `refusals` 次探测不通，之后通
    fn probe(refusals: usize) -> impl FnMut() -> std::future::Ready<bool> {
        let attempts = Cell::new(0usize);
        move || {
            attempts.set(attempts.get() + 1);
            std::future::ready(attempts.get() > refusals)
        }
    }

    #[tokio::test]
    async fn ready_once_the_port_accepts_connections() {
        // 前 2 次连不上（应用还在启动），第 3 次连上
        assert!(wait_ready_within(probe(2), Duration::from_secs(2)).await);
    }

    #[tokio::test]
    async fn not_ready_while_nobody_listens() {
        assert!(!wait_ready_within(probe(usize::MAX), Duration::from_millis(300)).await);
    }
}
