//! 在线更新。
//!
//! 检查版本走 Tauri 官方更新器；成功拿到的 Update 元数据会记在内存里，下载和安装直接复用，
//! 不再重复请求 latest.json（GitHub 访问不稳定时这一步最容易失败）。
//! 下载自己实现：支持 Range 断点续传和失败重试，下完用公钥校验签名；
//! 安装走官方更新器的 install()，装之前再校验一次签名——它的 install() 不校验
//! （假定下载完立刻装），而这里的包要在磁盘上留到下次启动。
//! 历史版本的更新记录另外从 GitHub Releases 读。
//!
//! 流程：发现新版本 → 后台下载并缓存 → 用户点「立即更新」马上装并重启；
//! 没点的话下次启动自动装。

use base64::Engine as _;
use futures::StreamExt as _;
use minisign_verify::{PublicKey, Signature};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::io::AsyncWriteExt as _;

const GITHUB_REPO: &str = "iTophua/iterminal";
const CACHE_DIR_NAME: &str = "updates";
const CACHE_FILE_NAME: &str = "update.bin";
const CACHE_META_NAME: &str = "cached.json";
const AUTO_INSTALL_STATE_NAME: &str = "auto-install.json";
/// 更新过程的流水。更新失败时用户看不到控制台，排查全靠这份日志
const LOG_FILE_NAME: &str = "updater.log";
/// 日志超过这个大小就从头写
const LOG_MAX_BYTES: u64 = 256 * 1024;
/// 0.1.1 及之前的更新器留下的标记文件，见到就清掉
const LEGACY_PENDING_FILE_NAME: &str = "pending.json";
/// 启动时自动安装最多试这么多次。再不行就放弃并清掉缓存，免得每次启动都重启一遍
const MAX_AUTO_INSTALL_ATTEMPTS: u32 = 2;
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
/// 检查/下载元数据失败时最多试几次、两次之间等多久。GitHub 直连经常抽风，重试基本都能过去
const CHECK_ATTEMPTS: u32 = 3;
const CHECK_RETRY_DELAYS_MS: [u64; 2] = [800, 2000];
/// 更新包下载：断点续传 + 失败重试
const DOWNLOAD_ATTEMPTS: u32 = 4;
const DOWNLOAD_RETRY_DELAYS_MS: [u64; 3] = [1000, 2000, 4000];
/// 下载时多久没收到新数据就断开重试（不设总时长，慢网络慢慢下也能下完）
const DOWNLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(60);

/// 最近一次成功检查得到的 Update 元数据。下载和安装都直接复用它，不再重复请求
/// latest.json——那一步在 GitHub 访问不稳定时最容易失败，失败还会让用户重新下载
static REMEMBERED_UPDATE: Lazy<Mutex<Option<Update>>> = Lazy::new(|| Mutex::new(None));

fn remember_update(update: Option<&Update>) {
    if let Ok(mut slot) = REMEMBERED_UPDATE.lock() {
        *slot = update.cloned();
    }
}

fn remembered_update() -> Option<Update> {
    REMEMBERED_UPDATE.lock().ok().and_then(|slot| slot.clone())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_name: String,
    pub release_notes: String,
    pub published_at: String,
    pub html_url: String,
    /// 已经后台下载好、并且就是最新版本的那个更新包
    pub downloaded_file: Option<String>,
}

/// 后台下载好的更新包
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedUpdate {
    pub version: String,
    pub file_path: String,
    pub file_size: u64,
}

/// 启动时自动安装的尝试记录，按目标版本记。更新真正生效之后才清零，
/// 这样「装了却没生效」的情况不会每隔一次启动就重启一遍
#[derive(Debug, Clone, Serialize, Deserialize)]
struct AutoInstallState {
    version: String,
    attempts: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateDownloadProgress {
    pub version: String,
    pub downloaded: u64,
    pub total: u64,
    pub percent: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseNote {
    pub version: String,
    pub tag_name: String,
    pub name: String,
    pub body: String,
    pub published_at: String,
    pub html_url: String,
    pub is_prerelease: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseNotesPage {
    pub items: Vec<ReleaseNote>,
    pub page: u32,
    pub has_more: bool,
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    html_url: String,
    draft: bool,
    prerelease: bool,
}

fn normalize_version(v: &str) -> String {
    v.trim().trim_start_matches(['v', 'V']).to_string()
}

/// 只有正式构建才更新。开发构建跑的是 target/debug 下的裸二进制，更新器会把它所在的
/// 整个目录当成应用去替换，所以开发构建里下载和安装一律拒绝
fn updates_supported() -> bool {
    cfg!(not(debug_assertions))
}

fn ensure_supported() -> Result<(), String> {
    if updates_supported() {
        Ok(())
    } else {
        Err("开发构建不支持在线更新".to_string())
    }
}

fn updates_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .or_else(|_| {
            dirs::home_dir()
                .map(|h| h.join(".iterminal"))
                .ok_or_else(|| "无法定位应用数据目录".to_string())
        })
        .map_err(|e| format!("无法定位更新目录: {e}"))?;
    let dir = base.join(CACHE_DIR_NAME);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败: {e}"))?;
    Ok(dir)
}

/// 往更新日志里追加一行。写不进去也不影响更新本身
fn log_event(dir: &Path, event: impl std::fmt::Display) {
    use std::io::Write;
    let path = dir.join(LOG_FILE_NAME);
    if std::fs::metadata(&path).map(|m| m.len() > LOG_MAX_BYTES).unwrap_or(false) {
        let _ = std::fs::remove_file(&path);
    }
    let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) else {
        return;
    };
    let _ = writeln!(file, "{} {event}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"));
}

fn cache_file(dir: &Path) -> PathBuf {
    dir.join(CACHE_FILE_NAME)
}

fn cache_meta(dir: &Path) -> PathBuf {
    dir.join(CACHE_META_NAME)
}

/// 没下完的更新包和它对应的版本（版本对不上就不能拿来续传）
fn part_file(dir: &Path) -> PathBuf {
    dir.join(format!("{CACHE_FILE_NAME}.part"))
}

fn part_meta_file(dir: &Path) -> PathBuf {
    dir.join(format!("{CACHE_FILE_NAME}.part.json"))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PartialDownloadMeta {
    version: String,
}

/// 准备续传文件：版本相同就保留已有进度，否则清掉从头下
fn prepare_part_file(dir: &Path, version: &str) -> Result<(), String> {
    let same_version = std::fs::read_to_string(part_meta_file(dir))
        .ok()
        .and_then(|raw| serde_json::from_str::<PartialDownloadMeta>(&raw).ok())
        .is_some_and(|meta| meta.version == version);
    if !same_version {
        let _ = std::fs::remove_file(part_file(dir));
    }
    let meta = PartialDownloadMeta { version: version.to_string() };
    let json = serde_json::to_string(&meta).map_err(|e| e.to_string())?;
    std::fs::write(part_meta_file(dir), json).map_err(|e| format!("写入下载记录失败: {e}"))
}

/// 读缓存的更新包。文件被删过或没下完整，都当作没有
fn read_cached(dir: &Path) -> Option<CachedUpdate> {
    let meta: CachedUpdate = serde_json::from_str(&std::fs::read_to_string(cache_meta(dir)).ok()?).ok()?;
    let size = std::fs::metadata(cache_file(dir)).ok()?.len();
    (meta.file_size > 0 && size == meta.file_size).then(|| CachedUpdate {
        // 路径不信元数据里的，一律按固定位置找
        file_path: cache_file(dir).to_string_lossy().to_string(),
        ..meta
    })
}

fn write_cached_meta(dir: &Path, version: &str, size: u64) -> Result<CachedUpdate, String> {
    let cached = CachedUpdate {
        version: version.to_string(),
        file_path: cache_file(dir).to_string_lossy().to_string(),
        file_size: size,
    };
    let json = serde_json::to_string_pretty(&cached).map_err(|e| e.to_string())?;
    std::fs::write(cache_meta(dir), json).map_err(|e| format!("写入更新记录失败: {e}"))?;
    Ok(cached)
}

/// 写入缓存：先写临时文件再改名，中途断电也不会留下半个包
#[cfg(test)]
fn write_cached(dir: &Path, bytes: &[u8], version: &str) -> Result<CachedUpdate, String> {
    let part = part_file(dir);
    std::fs::write(&part, bytes).map_err(|e| format!("写入更新包失败: {e}"))?;
    std::fs::rename(&part, cache_file(dir)).map_err(|e| format!("保存更新包失败: {e}"))?;
    write_cached_meta(dir, version, bytes.len() as u64)
}

/// 只清已经下完整的包和元数据，不动正在下载的 .part（后台检查可能在下载途中跑）
fn clear_complete_cached(dir: &Path) {
    let _ = std::fs::remove_file(cache_file(dir));
    let _ = std::fs::remove_file(cache_meta(dir));
}

/// 只清缓存的包。自动安装的尝试记录留着，否则「装了却没生效」时计数会被自己绕过去
fn clear_cached(dir: &Path) {
    clear_complete_cached(dir);
    let _ = std::fs::remove_file(part_file(dir));
    let _ = std::fs::remove_file(part_meta_file(dir));
}

fn auto_install_state_file(dir: &Path) -> PathBuf {
    dir.join(AUTO_INSTALL_STATE_NAME)
}

fn read_auto_install_state(dir: &Path) -> Option<AutoInstallState> {
    serde_json::from_str(&std::fs::read_to_string(auto_install_state_file(dir)).ok()?).ok()
}

/// 记一次启动时的自动安装尝试，返回这次是否还在允许的次数内。
/// 目标版本变了（或者记录丢了）就从头数
fn count_auto_install_attempt(dir: &Path, version: &str) -> bool {
    let mut state = read_auto_install_state(dir)
        .filter(|s| s.version == version)
        .unwrap_or(AutoInstallState {
            version: version.to_string(),
            attempts: 0,
        });
    state.attempts += 1;
    if let Ok(json) = serde_json::to_string(&state) {
        let _ = std::fs::write(auto_install_state_file(dir), json);
    }
    state.attempts <= MAX_AUTO_INSTALL_ATTEMPTS
}

/// 清掉旧版更新器留下的东西：pending.json 和当时下载的安装包
fn clean_legacy_files(dir: &Path) {
    let _ = std::fs::remove_file(dir.join(LEGACY_PENDING_FILE_NAME));
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let is_ours = matches!(&*name, CACHE_META_NAME | AUTO_INSTALL_STATE_NAME | LOG_FILE_NAME)
            || name.starts_with(CACHE_FILE_NAME);
        if !is_ours && entry.file_type().map(|t| !t.is_dir()).unwrap_or(false) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// 把错误链完整拼出来写进日志，排查网络失败到底是 DNS、TLS 还是连接被重置
fn error_chain(err: &dyn std::error::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut source = err.source();
    while let Some(cause) = source {
        let text = cause.to_string();
        if !parts.iter().any(|p| p == &text) {
            parts.push(text);
        }
        source = cause.source();
    }
    parts.join(": ")
}

/// 把更新器的错误翻译成给用户看的话
fn updater_err(err: tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error as E;
    match err {
        E::Io(ref e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            "没有权限替换应用。请把 iTerminal 放进「应用程序」文件夹后再试".to_string()
        }
        E::Minisign(_) => "更新包签名校验失败，已拒绝安装".to_string(),
        E::TargetNotFound(target) => format!("这个平台（{target}）还没有对应的更新包"),
        E::TargetsNotFound(targets) => format!("这个平台（{}）还没有对应的更新包", targets.join(" / ")),
        E::ReleaseNotFound => "更新服务器没有返回版本信息".to_string(),
        E::BinaryNotFoundInArchive => "更新包里找不到应用".to_string(),
        E::Network(m) => format!("网络错误：{m}"),
        E::Reqwest(ref e) if e.is_timeout() => "连接更新服务器超时".to_string(),
        E::Reqwest(_) => "连接更新服务器失败，请检查网络后重试".to_string(),
        e => format!("更新失败：{e}"),
    }
}

async fn fetch_update_once(app: &AppHandle) -> Result<Option<Update>, tauri_plugin_updater::Error> {
    app.updater_builder()
        .timeout(CHECK_TIMEOUT)
        .build()?
        .check()
        .await
}

/// 请求 latest.json，失败自动重试几次。GitHub 直连不稳定，重试比直接报错让用户手点强
async fn fetch_update(app: &AppHandle, dir: &Path) -> Result<Option<Update>, String> {
    let mut last_err = String::new();
    for attempt in 1..=CHECK_ATTEMPTS {
        match fetch_update_once(app).await {
            Ok(update) => return Ok(update),
            Err(err) => {
                let detail = error_chain(&err);
                let message = updater_err(err);
                log_event(
                    dir,
                    format!("检查更新请求失败（第 {attempt}/{CHECK_ATTEMPTS} 次）：{message}（{detail}）"),
                );
                last_err = message;
                if attempt < CHECK_ATTEMPTS {
                    let delay = CHECK_RETRY_DELAYS_MS
                        .get(attempt as usize - 1)
                        .copied()
                        .unwrap_or(2000);
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                }
            }
        }
    }
    Err(last_err)
}

fn percent_of(done: u64, total: u64) -> u8 {
    if total == 0 {
        0
    } else {
        (done.saturating_mul(100) / total).min(100) as u8
    }
}

/// 解析 Content-Range：`bytes 100-199/200` → (起点 100, 总大小 Some(200))
fn parse_content_range(value: &str) -> Option<(u64, Option<u64>)> {
    let rest = value.trim().strip_prefix("bytes ")?;
    let (range, total) = rest.split_once('/')?;
    let (start, _end) = range.split_once('-')?;
    let start = start.trim().parse().ok()?;
    let total = match total.trim() {
        "*" => None,
        n => Some(n.parse().ok()?),
    };
    Some((start, total))
}

/// 单次下载尝试：已有 .part 就带 Range 续传，中途失败保留已下载内容给下一次重试
async fn fetch_to_part(
    client: &reqwest::Client,
    url: &str,
    part: &Path,
    on_progress: &mut impl FnMut(u64, u64),
) -> Result<(), String> {
    let existing = std::fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    let mut request = client.get(url);
    if existing > 0 {
        request = request.header(reqwest::header::RANGE, format!("bytes={existing}-"));
    }
    let response = tokio::time::timeout(Duration::from_secs(30), request.send())
        .await
        .map_err(|_| "连接下载服务器超时".to_string())?
        .map_err(|e| format!("请求下载地址失败：{}", error_chain(&e)))?;

    let status = response.status();
    let (append, total) = if status == reqwest::StatusCode::PARTIAL_CONTENT {
        let header = response
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range);
        match header {
            Some((start, total)) if start == existing => (
                existing > 0,
                total.or_else(|| response.content_length().map(|len| existing.saturating_add(len))),
            ),
            Some((start, _)) => {
                let _ = std::fs::remove_file(part);
                return Err(format!(
                    "续传位置不一致（服务器从 {start} 开始，本地已有 {existing} 字节），重新下载"
                ));
            }
            None => (
                existing > 0,
                response.content_length().map(|len| existing.saturating_add(len)),
            ),
        }
    } else if status == reqwest::StatusCode::OK {
        (false, response.content_length())
    } else if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        let _ = std::fs::remove_file(part);
        return Err("续传位置失效，重新从头下载".to_string());
    } else {
        return Err(format!("下载服务器返回 HTTP {}", status.as_u16()));
    };

    let mut file = if append {
        tokio::fs::OpenOptions::new().append(true).open(part).await
    } else {
        tokio::fs::File::create(part).await
    }
    .map_err(|e| format!("写入更新包失败: {e}"))?;

    let mut done = if append { existing } else { 0 };
    let reported_total = total.unwrap_or(0);
    on_progress(done, reported_total);
    let mut stream = response.bytes_stream();
    loop {
        let next = tokio::time::timeout(DOWNLOAD_IDLE_TIMEOUT, stream.next()).await;
        let chunk = match next {
            Err(_) => return Err("下载超时（长时间没有收到数据）".to_string()),
            Ok(None) => break,
            Ok(Some(Err(e))) => return Err(format!("下载中断：{}", error_chain(&e))),
            Ok(Some(Ok(chunk))) => chunk,
        };
        if chunk.is_empty() {
            continue;
        }
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("写入更新包失败: {e}"))?;
        done += chunk.len() as u64;
        on_progress(done, reported_total);
    }
    file.flush()
        .await
        .map_err(|e| format!("写入更新包失败: {e}"))?;
    if let Some(expected) = total {
        if done != expected {
            return Err(format!("下载不完整（{done}/{expected} 字节）"));
        }
    }
    Ok(())
}

/// 下载更新包到 .part 并校验签名，失败会重试（接着上次的断点续传），全部失败后保留断点
async fn download_update_file(
    app: &AppHandle,
    dir: &Path,
    update: &Update,
    version: &str,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<CachedUpdate, String> {
    prepare_part_file(dir, version)?;
    let part = part_file(dir);
    let resumed = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if resumed > 0 {
        log_event(dir, format!("继续下载 v{version}：本地已有 {resumed} 字节"));
    }
    let pubkey = updater_pubkey(app)?;
    let client = reqwest::Client::builder()
        .user_agent(format!("iTerminal/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("初始化下载客户端失败: {e}"))?;

    let url = update.download_url.as_str();
    let mut last_err = String::new();
    for attempt in 1..=DOWNLOAD_ATTEMPTS {
        match fetch_to_part(&client, url, &part, &mut on_progress).await {
            Ok(()) => {
                last_err.clear();
                break;
            }
            Err(err) => {
                log_event(
                    dir,
                    format!("下载 v{version} 第 {attempt}/{DOWNLOAD_ATTEMPTS} 次失败：{err}"),
                );
                last_err = err;
                if attempt < DOWNLOAD_ATTEMPTS {
                    let delay = DOWNLOAD_RETRY_DELAYS_MS
                        .get(attempt as usize - 1)
                        .copied()
                        .unwrap_or(4000);
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                }
            }
        }
    }
    if !last_err.is_empty() {
        let kept = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0) > 0;
        return Err(if kept {
            format!("{last_err}（已保留下载进度，再点「立即更新」会接着下）")
        } else {
            last_err
        });
    }

    let bytes = std::fs::read(&part).map_err(|e| format!("读取更新包失败: {e}"))?;
    if let Err(err) = verify_signature(&pubkey, &update.signature, &bytes) {
        let _ = std::fs::remove_file(&part);
        let _ = std::fs::remove_file(part_meta_file(dir));
        log_event(dir, format!("下载 v{version} 校验失败：{err}"));
        return Err(err);
    }
    std::fs::rename(&part, cache_file(dir)).map_err(|e| format!("保存更新包失败: {e}"))?;
    let _ = std::fs::remove_file(part_meta_file(dir));
    write_cached_meta(dir, version, bytes.len() as u64)
}

/// 更新公钥，写在 tauri.conf.json 的 plugins.updater.pubkey
fn updater_pubkey(app: &AppHandle) -> Result<String, String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| "更新配置里缺少公钥".to_string())
}

/// 用公钥校验更新包。公钥和签名在配置、清单里都是 base64（Tauri CLI 写出来就是这样），
/// 解码一次才是 minisign 的内容——和更新器 download() 里的做法一致
fn verify_signature(pubkey: &str, signature: &str, bytes: &[u8]) -> Result<(), String> {
    let decode = |s: &str| {
        base64::engine::general_purpose::STANDARD
            .decode(s.trim())
            .ok()
            .and_then(|d| String::from_utf8(d).ok())
            .ok_or_else(|| "更新签名格式不对".to_string())
    };
    let public_key = PublicKey::decode(&decode(pubkey)?).map_err(|_| "更新公钥无效".to_string())?;
    let signature = Signature::decode(&decode(signature)?).map_err(|_| "更新签名无效".to_string())?;
    public_key
        .verify(bytes, &signature, true)
        .map_err(|_| "更新包签名校验失败，已拒绝安装".to_string())
}

/// 更新功能在当前构建里是否可用（前端据此决定要不要检查、要不要显示更新入口）
#[tauri::command]
pub fn updates_enabled() -> bool {
    updates_supported()
}

/// 检查最新版本
#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> Result<UpdateCheckResult, String> {
    ensure_supported()?;
    let dir = updates_dir(&app)?;
    clean_legacy_files(&dir);

    let current = app.package_info().version.to_string();
    let update = match fetch_update(&app, &dir).await {
        Ok(update) => update,
        Err(err) => {
            log_event(&dir, format!("检查更新失败：{err}"));
            return Err(err);
        }
    };
    let Some(update) = update else {
        remember_update(None);
        log_event(&dir, format!("检查更新：v{current} 已是最新"));
        // 已经是最新：清掉过期的缓存；自动安装的尝试记录也清零（说明上次更新真的生效了）
        clear_cached(&dir);
        let _ = std::fs::remove_file(auto_install_state_file(&dir));
        return Ok(UpdateCheckResult {
            release_name: format!("iTerminal v{current}"),
            current_version: current.clone(),
            latest_version: current,
            has_update: false,
            release_notes: String::new(),
            published_at: String::new(),
            html_url: format!("https://github.com/{GITHUB_REPO}/releases"),
            downloaded_file: None,
        });
    };

    // 缓存的不是最新那个版本（比如中间跳版本发布了）就不能再用。
    // 只清完整的旧包，正在下载的断点留给下载线程处理（后台检查可能在下载途中跑）
    let cached = read_cached(&dir).filter(|c| c.version == update.version);
    if cached.is_none() {
        clear_complete_cached(&dir);
    }
    log_event(
        &dir,
        format!(
            "检查更新：当前 v{}，发现 v{}，{}",
            update.current_version,
            update.version,
            if cached.is_some() { "更新包已经在缓存里" } else { "还没下载" }
        ),
    );
    // 之后下载、安装都直接复用这份元数据，不再重新请求 latest.json
    remember_update(Some(&update));

    Ok(UpdateCheckResult {
        current_version: update.current_version.clone(),
        latest_version: update.version.clone(),
        has_update: true,
        release_name: format!("iTerminal v{}", update.version),
        release_notes: update.body.clone().unwrap_or_default(),
        published_at: update
            .date
            .and_then(|d| chrono::DateTime::from_timestamp(d.unix_timestamp(), 0))
            .map(|d| d.to_rfc3339())
            .unwrap_or_default(),
        html_url: format!("https://github.com/{GITHUB_REPO}/releases/tag/v{}", update.version),
        downloaded_file: cached.map(|c| c.file_path),
    })
}

/// 下载更新包并缓存，过程中通过 update-download-progress 事件推送进度。
/// 已经下载过就直接复用缓存；下载失败会断点续传重试，下完自校验签名
#[tauri::command]
pub async fn download_update(app: AppHandle) -> Result<CachedUpdate, String> {
    ensure_supported()?;
    let dir = updates_dir(&app)?;

    // 已经完整下载并校验过的包直接用：不再请求 latest.json，也不再重复下载
    if let Some(cached) = read_cached(&dir) {
        if remembered_update().map_or(true, |u| u.version == cached.version) {
            log_event(
                &dir,
                format!("使用已缓存的更新包 v{}（{} 字节）", cached.version, cached.file_size),
            );
            return Ok(cached);
        }
        clear_cached(&dir);
    }

    // 检查成功后拿到的元数据直接复用；应用刚启动、内存里还没有记录时才重新请求 latest.json
    let update = match remembered_update() {
        Some(update) => update,
        None => match fetch_update(&app, &dir).await {
            Ok(Some(update)) => update,
            Ok(None) => return Err("当前已是最新版本".to_string()),
            Err(err) => {
                log_event(&dir, format!("下载前检查更新失败：{err}"));
                return Err(err);
            }
        },
    };
    remember_update(Some(&update));

    let version = update.version.clone();
    let started = std::time::Instant::now();
    let progress_version = version.clone();
    let mut last_percent = u64::MAX;
    let mut on_progress = |done: u64, total: u64| {
        let percent = percent_of(done, total);
        if u64::from(percent) != last_percent {
            last_percent = u64::from(percent);
            let _ = app.emit(
                "update-download-progress",
                UpdateDownloadProgress {
                    version: progress_version.clone(),
                    downloaded: done,
                    total,
                    percent,
                },
            );
        }
    };

    let cached = download_update_file(&app, &dir, &update, &version, &mut on_progress).await?;
    log_event(
        &dir,
        format!(
            "下载 v{version} 完成：{} 字节，签名校验通过，用时 {:.1} 秒",
            cached.file_size,
            started.elapsed().as_secs_f32()
        ),
    );
    let _ = app.emit(
        "update-download-progress",
        UpdateDownloadProgress {
            version,
            downloaded: cached.file_size,
            total: cached.file_size,
            percent: 100,
        },
    );
    Ok(cached)
}

/// 安装已经下载好的更新包并重启应用。
///
/// `automatic` 为 true 表示是启动时的自动安装：同一个版本连续试的次数有上限，超了就放弃。
/// 装不上（签名不对、没有权限替换应用……）时会把缓存的包清掉，下次重新下载。
/// Windows 上安装程序会自己重启应用，这个命令不会返回
#[tauri::command]
pub async fn install_update(automatic: bool, app: AppHandle) -> Result<(), String> {
    ensure_supported()?;
    let dir = updates_dir(&app)?;

    let Some(cached) = read_cached(&dir) else {
        return Err("更新包还没下载好".to_string());
    };
    // 下载/检查时已经拿到并记住的元数据直接用，装的时候不再联网请求 latest.json；
    // 应用重启后内存里没有记录才去查（查失败也不清缓存，下次还能接着装）
    let update = match remembered_update().filter(|u| u.version == cached.version) {
        Some(update) => update,
        None => match fetch_update(&app, &dir).await {
            Ok(Some(update)) => update,
            Ok(None) => {
                clear_cached(&dir);
                remember_update(None);
                return Err("当前已是最新版本".to_string());
            }
            Err(err) => {
                log_event(&dir, format!("安装前检查更新失败：{err}"));
                return Err(err);
            }
        },
    };
    if update.version != cached.version {
        clear_cached(&dir);
        return Err(format!("有更新的版本 v{}，请重新下载", update.version));
    }
    remember_update(Some(&update));

    if automatic && !count_auto_install_attempt(&dir, &update.version) {
        clear_cached(&dir);
        log_event(&dir, format!("自动安装 v{}：连续失败次数已达上限，放弃", update.version));
        return Err(format!(
            "自动更新连续 {} 次没有成功，已放弃。请在「关于」里手动更新",
            MAX_AUTO_INSTALL_ATTEMPTS
        ));
    }

    log_event(
        &dir,
        format!(
            "安装 v{}（{}）",
            update.version,
            if automatic { "启动时自动" } else { "用户点的" }
        ),
    );
    let bytes = std::fs::read(&cached.file_path).map_err(|e| format!("读取更新包失败: {e}"))?;
    // 缓存的包在磁盘上留过一段时间，装之前用公钥重新校验，不信任下载时的结果
    if let Err(err) = verify_signature(&updater_pubkey(&app)?, &update.signature, &bytes) {
        clear_cached(&dir);
        log_event(&dir, format!("安装 v{} 失败：{err}", update.version));
        return Err(err);
    }
    if let Err(err) = update.install(&bytes) {
        let err = updater_err(err);
        clear_cached(&dir);
        log_event(&dir, format!("安装 v{} 失败：{err}", update.version));
        return Err(err);
    }

    clear_cached(&dir);
    log_event(&dir, format!("安装 v{} 完成，重启应用", update.version));
    app.restart()
}

fn build_http_client(timeout_secs: Option<u64>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .user_agent(format!("iTerminal/{}", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15));
    if let Some(secs) = timeout_secs {
        builder = builder.timeout(Duration::from_secs(secs));
    }
    builder
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

/// 分页获取历史版本更新记录
#[tauri::command]
pub async fn get_release_notes(
    page: Option<u32>,
    per_page: Option<u32>,
) -> Result<ReleaseNotesPage, String> {
    let page = page.unwrap_or(1).max(1);
    let per_page = per_page.unwrap_or(5).clamp(1, 20);

    let client = build_http_client(Some(20))?;
    let url = format!(
        "https://api.github.com/repos/{GITHUB_REPO}/releases?page={page}&per_page={per_page}"
    );

    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("获取更新记录失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("获取更新记录失败（HTTP {}）", resp.status().as_u16()));
    }

    let releases: Vec<GithubRelease> = resp
        .json()
        .await
        .map_err(|e| format!("解析更新记录失败: {e}"))?;

    let raw_count = releases.len();
    let items: Vec<ReleaseNote> = releases
        .into_iter()
        .filter(|r| !r.draft)
        .map(|r| ReleaseNote {
            version: normalize_version(&r.tag_name),
            tag_name: r.tag_name.clone(),
            name: r.name.unwrap_or(r.tag_name),
            body: r.body.unwrap_or_default(),
            published_at: r.published_at.unwrap_or_default(),
            html_url: r.html_url,
            is_prerelease: r.prerelease,
        })
        .collect();

    Ok(ReleaseNotesPage {
        items,
        page,
        has_more: raw_count >= per_page as usize,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "iterminal-updater-test-{}-{tag}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn cached_update_round_trips() {
        let dir = temp_dir("roundtrip");
        let cached = write_cached(&dir, b"update-bytes", "9.9.9").unwrap();

        let read = read_cached(&dir).unwrap();
        assert_eq!(read.version, "9.9.9");
        assert_eq!(read.file_size, b"update-bytes".len() as u64);
        assert_eq!(std::fs::read(&cached.file_path).unwrap(), b"update-bytes");
        // 写完不留临时文件
        assert!(!dir.join("update.bin.part").exists());

        clear_cached(&dir);
        assert!(read_cached(&dir).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn tampered_or_truncated_cache_is_not_used() {
        let dir = temp_dir("tampered");
        write_cached(&dir, b"0123456789", "9.9.9").unwrap();

        // 少一个字节
        std::fs::write(cache_file(&dir), b"012345678").unwrap();
        assert!(read_cached(&dir).is_none());

        // 长度没变但内容被换过：长度校验看不出来，靠安装时的签名校验兜底
        std::fs::write(cache_file(&dir), b"9876543210").unwrap();
        assert!(read_cached(&dir).is_some());

        // 文件被删
        std::fs::remove_file(cache_file(&dir)).unwrap();
        assert!(read_cached(&dir).is_none());

        // 元数据坏了
        std::fs::write(cache_file(&dir), b"0123456789").unwrap();
        std::fs::write(cache_meta(&dir), "not json").unwrap();
        assert!(read_cached(&dir).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn cached_path_comes_from_dir_not_from_metadata() {
        let dir = temp_dir("path");
        write_cached(&dir, b"0123456789", "9.9.9").unwrap();
        // 元数据里的路径被人改到别处，读出来仍然指向缓存目录里的文件
        std::fs::write(
            cache_meta(&dir),
            r#"{"version":"9.9.9","file_path":"/etc/hosts","file_size":10}"#,
        )
        .unwrap();

        assert_eq!(read_cached(&dir).unwrap().file_path, cache_file(&dir).to_string_lossy());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn auto_install_gives_up_after_too_many_tries_of_the_same_version() {
        let dir = temp_dir("attempts");
        for allowed in 1..=MAX_AUTO_INSTALL_ATTEMPTS {
            assert!(count_auto_install_attempt(&dir, "9.9.9"), "第 {allowed} 次应该放行");
        }
        assert!(!count_auto_install_attempt(&dir, "9.9.9"));

        // 清缓存不会把计数一起清掉，否则每次都从头数、上限就没用了
        clear_cached(&dir);
        assert!(!count_auto_install_attempt(&dir, "9.9.9"));

        // 换了目标版本（或者更新已经生效、记录被清）从头数
        assert!(count_auto_install_attempt(&dir, "9.9.10"));
        std::fs::remove_file(auto_install_state_file(&dir)).unwrap();
        assert!(count_auto_install_attempt(&dir, "9.9.9"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn legacy_updater_files_are_cleaned_but_cache_is_kept() {
        let dir = temp_dir("legacy");
        std::fs::write(dir.join("pending.json"), "{}").unwrap();
        std::fs::write(dir.join("iTerminal_0.1.1_aarch64.dmg"), "old").unwrap();
        std::fs::write(dir.join("iTerminal_0.1.1_x64-setup.exe.part"), "old").unwrap();
        write_cached(&dir, b"0123456789", "9.9.9").unwrap();
        assert!(count_auto_install_attempt(&dir, "9.9.9"));

        clean_legacy_files(&dir);

        assert!(!dir.join("pending.json").exists());
        assert!(!dir.join("iTerminal_0.1.1_aarch64.dmg").exists());
        assert!(!dir.join("iTerminal_0.1.1_x64-setup.exe.part").exists());
        assert!(read_cached(&dir).is_some());
        assert!(auto_install_state_file(&dir).exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn percent_never_exceeds_100_and_handles_unknown_total() {
        assert_eq!(percent_of(0, 0), 0);
        assert_eq!(percent_of(50, 200), 25);
        assert_eq!(percent_of(200, 200), 100);
        assert_eq!(percent_of(300, 200), 100);
    }

    // 夹具用一次性的测试密钥对生成，和正式签名密钥无关：
    //   pnpm exec tauri signer generate -w test.key --ci
    //   pnpm exec tauri signer sign --private-key-path test.key --password "" body.txt
    const FIXTURE_PUBKEY: &str = include_str!("../../tests/fixtures/updater/pubkey.txt");
    const FIXTURE_SIGNATURE: &str = include_str!("../../tests/fixtures/updater/body.txt.sig");
    const FIXTURE_BODY: &str = include_str!("../../tests/fixtures/updater/body.txt");

    #[test]
    fn signature_is_verified_against_the_public_key() {
        assert_eq!(verify_signature(FIXTURE_PUBKEY, FIXTURE_SIGNATURE, FIXTURE_BODY.as_bytes()), Ok(()));
    }

    #[test]
    fn tampered_package_is_rejected_before_install() {
        // 长度不变，只改了一个字符
        let tampered = FIXTURE_BODY.replace("line two", "line twp");
        assert_eq!(tampered.len(), FIXTURE_BODY.len());
        assert_eq!(
            verify_signature(FIXTURE_PUBKEY, FIXTURE_SIGNATURE, tampered.as_bytes()),
            Err("更新包签名校验失败，已拒绝安装".to_string())
        );
        // 少一个字节
        assert!(verify_signature(FIXTURE_PUBKEY, FIXTURE_SIGNATURE, &FIXTURE_BODY.as_bytes()[..70]).is_err());
    }

    #[test]
    fn wrong_signature_or_key_is_rejected() {
        // 换一段别的 base64 当签名
        assert_eq!(
            verify_signature(FIXTURE_PUBKEY, FIXTURE_PUBKEY, FIXTURE_BODY.as_bytes()),
            Err("更新签名无效".to_string())
        );
        // 签名被多编码一次（发版清单脚本最初的错误）
        let twice = base64::engine::general_purpose::STANDARD.encode(FIXTURE_SIGNATURE.trim());
        assert_eq!(
            verify_signature(FIXTURE_PUBKEY, &twice, FIXTURE_BODY.as_bytes()),
            Err("更新签名无效".to_string())
        );
        // 公钥不对：拿签名当公钥用
        assert_eq!(
            verify_signature(FIXTURE_SIGNATURE, FIXTURE_SIGNATURE, FIXTURE_BODY.as_bytes()),
            Err("更新公钥无效".to_string())
        );
        // 根本不是 base64
        assert_eq!(
            verify_signature("not base64 !!", FIXTURE_SIGNATURE, FIXTURE_BODY.as_bytes()),
            Err("更新签名格式不对".to_string())
        );
    }

    #[test]
    fn never_updates_in_a_dev_build() {
        // 测试跑在 debug profile 下，正好就是「开发构建」
        assert!(!updates_supported());
        assert!(ensure_supported().is_err());
    }

    #[test]
    fn content_range_parses_start_and_total() {
        assert_eq!(parse_content_range("bytes 100-199/200"), Some((100, Some(200))));
        assert_eq!(parse_content_range("bytes 0-0/1"), Some((0, Some(1))));
        assert_eq!(parse_content_range("bytes 100-199/*"), Some((100, None)));
        assert_eq!(parse_content_range("garbage"), None);
        assert_eq!(parse_content_range("bytes abc-def/200"), None);
    }

    #[test]
    fn partial_download_is_kept_only_for_the_same_version() {
        let dir = temp_dir("part");
        prepare_part_file(&dir, "9.9.9").unwrap();
        std::fs::write(part_file(&dir), b"0123456789").unwrap();

        prepare_part_file(&dir, "9.9.9").unwrap();
        assert_eq!(std::fs::read(part_file(&dir)).unwrap(), b"0123456789");

        // 目标版本变了，旧断点不能接着用
        prepare_part_file(&dir, "9.9.10").unwrap();
        assert!(!part_file(&dir).exists());

        std::fs::write(part_file(&dir), b"half").unwrap();
        clear_cached(&dir);
        assert!(!part_file(&dir).exists());
        assert!(!part_meta_file(&dir).exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    async fn serve_asset(
        handler: impl Fn(Option<&str>) -> axum::response::Response + Clone + Send + Sync + 'static,
    ) -> String {
        use axum::{http::HeaderMap, routing::get, Router};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route(
            "/asset",
            get(move |headers: HeaderMap| {
                let range = headers
                    .get("range")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string);
                let response = handler(range.as_deref());
                async move { response }
            }),
        );
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}/asset")
    }

    #[tokio::test]
    async fn download_resumes_from_partial_file_with_range() {
        use axum::body::Body;
        use axum::response::Response;

        const PAYLOAD: &[u8] = b"0123456789abcdefghij";
        let url = serve_asset(|range| {
            if range == Some("bytes=7-") {
                Response::builder()
                    .status(206)
                    .header("content-range", "bytes 7-19/20")
                    .header("content-length", "13")
                    .body(Body::from(&PAYLOAD[7..]))
                    .unwrap()
            } else {
                Response::builder()
                    .status(200)
                    .header("content-length", "20")
                    .body(Body::from(PAYLOAD))
                    .unwrap()
            }
        })
        .await;

        let dir = temp_dir("resume");
        let part = part_file(&dir);
        std::fs::write(&part, &PAYLOAD[..7]).unwrap();
        let mut progress = Vec::new();
        let client = reqwest::Client::builder().build().unwrap();
        fetch_to_part(&client, &url, &part, &mut |done, total| progress.push((done, total)))
            .await
            .unwrap();

        assert_eq!(std::fs::read(&part).unwrap(), PAYLOAD);
        assert_eq!(progress.first(), Some(&(7, 20)));
        assert_eq!(progress.last(), Some(&(20, 20)));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn download_restarts_when_server_ignores_range() {
        use axum::body::Body;
        use axum::response::Response;

        const PAYLOAD: &[u8] = b"0123456789abcdefghij";
        let url = serve_asset(|range| {
            // 不管有没有 Range 都返回完整内容（200），客户端必须清掉旧的半截文件重新写
            let _ = range;
            Response::builder()
                .status(200)
                .header("content-length", "20")
                .body(Body::from(PAYLOAD))
                .unwrap()
        })
        .await;

        let dir = temp_dir("ignore-range");
        let part = part_file(&dir);
        std::fs::write(&part, b"stale").unwrap();
        let client = reqwest::Client::builder().build().unwrap();
        fetch_to_part(&client, &url, &part, &mut |_, _| {}).await.unwrap();

        assert_eq!(std::fs::read(&part).unwrap(), PAYLOAD);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn download_reset_part_when_range_is_rejected() {
        let url = serve_asset(|range| {
            let _ = range;
            axum::response::Response::builder()
                .status(416)
                .body(axum::body::Body::empty())
                .unwrap()
        })
        .await;

        let dir = temp_dir("range-416");
        let part = part_file(&dir);
        std::fs::write(&part, b"too-many-bytes").unwrap();
        let client = reqwest::Client::builder().build().unwrap();
        let err = fetch_to_part(&client, &url, &part, &mut |_, _| {})
            .await
            .unwrap_err();

        assert!(err.contains("续传位置失效"), "unexpected error: {err}");
        assert!(!part.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
