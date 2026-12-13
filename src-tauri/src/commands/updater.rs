use chrono::Utc;
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncWriteExt;

const GITHUB_REPO: &str = "iTophua/iterminal";
const PENDING_FILE_NAME: &str = "pending.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateAsset {
    pub name: String,
    pub download_url: String,
    pub size: u64,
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
    pub asset: Option<UpdateAsset>,
    pub downloaded_file: Option<String>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingUpdate {
    pub version: String,
    pub file_path: String,
    pub file_size: u64,
    pub downloaded_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateDownloadProgress {
    pub version: String,
    pub downloaded: u64,
    pub total: u64,
    pub percent: u8,
}

#[derive(Debug, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
    size: u64,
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
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

fn current_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

fn normalize_version(v: &str) -> String {
    v.trim().trim_start_matches(['v', 'V']).to_string()
}

/// 解析主.次.修订版本号（忽略 pre-release / build metadata 后缀，仅用于基础比较）
fn parse_semver(v: &str) -> Option<(u64, u64, u64)> {
    let clean = normalize_version(v);
    let core = clean.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().unwrap_or("0").parse().ok()?;
    let patch = parts.next().unwrap_or("0").parse().ok()?;
    Some((major, minor, patch))
}

/// 判断 candidate 是否严格高于 current
pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    match (parse_semver(current), parse_semver(candidate)) {
        (Some(cur), Some(cand)) => cand > cur,
        _ => normalize_version(candidate) != normalize_version(current),
    }
}

fn select_asset_for_platform(assets: &[GithubAsset], os: &str, arch: &str) -> Option<UpdateAsset> {
    let pick = |pred: &dyn Fn(&GithubAsset) -> bool| -> Option<UpdateAsset> {
        assets.iter().find(|a| pred(a)).map(|a| UpdateAsset {
            name: a.name.clone(),
            download_url: a.browser_download_url.clone(),
            size: a.size,
        })
    };

    match os {
        "macos" => {
            if arch == "aarch64" {
                pick(&|a| {
                    let n = a.name.to_lowercase();
                    n.ends_with(".dmg") && (n.contains("aarch64") || n.contains("arm64"))
                })
                .or_else(|| pick(&|a| a.name.to_lowercase().ends_with(".dmg")))
            } else {
                pick(&|a| {
                    let n = a.name.to_lowercase();
                    n.ends_with(".dmg") && (n.contains("x64") || n.contains("x86_64"))
                })
                .or_else(|| pick(&|a| a.name.to_lowercase().ends_with(".dmg")))
            }
        }
        "windows" => pick(&|a| a.name.to_lowercase().ends_with("-setup.exe"))
            .or_else(|| pick(&|a| a.name.to_lowercase().ends_with(".exe")))
            .or_else(|| pick(&|a| a.name.to_lowercase().ends_with(".msi"))),
        "linux" => pick(&|a| a.name.to_lowercase().ends_with(".appimage"))
            .or_else(|| pick(&|a| a.name.to_lowercase().ends_with(".deb"))),
        _ => None,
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
    let dir = base.join("updates");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败: {e}"))?;
    Ok(dir)
}

fn pending_file_path(dir: &Path) -> PathBuf {
    dir.join(PENDING_FILE_NAME)
}

fn read_pending(dir: &Path) -> Option<PendingUpdate> {
    let path = pending_file_path(dir);
    let content = std::fs::read_to_string(&path).ok()?;
    let pending: PendingUpdate = serde_json::from_str(&content).ok()?;
    let file = Path::new(&pending.file_path);
    if !file.is_file() {
        let _ = std::fs::remove_file(&path);
        return None;
    }
    if pending.file_size > 0 {
        let actual_size = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
        if actual_size != pending.file_size {
            let _ = std::fs::remove_file(&path);
            return None;
        }
    }
    Some(pending)
}

fn write_pending(dir: &Path, pending: &PendingUpdate) -> Result<(), String> {
    let path = pending_file_path(dir);
    let json = serde_json::to_string_pretty(pending).map_err(|e| format!("序列化更新信息失败: {e}"))?;
    std::fs::write(&path, json).map_err(|e| format!("写入待更新记录失败: {e}"))
}

fn clear_pending_marker(dir: &Path) {
    let _ = std::fs::remove_file(pending_file_path(dir));
}

fn build_http_client(timeout_secs: Option<u64>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .user_agent(format!("iTerminal/{}", current_version()))
        .connect_timeout(Duration::from_secs(15));
    if let Some(secs) = timeout_secs {
        builder = builder.timeout(Duration::from_secs(secs));
    }
    builder
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

fn sanitize_file_name(name: &str) -> Result<String, String> {
    let file_name = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "无效的安装包文件名".to_string())?;
    if file_name.is_empty() || file_name == "." || file_name == ".." {
        return Err("无效的安装包文件名".to_string());
    }
    Ok(file_name.to_string())
}

/// 检查最新版本（GitHub Releases）
#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> Result<UpdateCheckResult, String> {
    let client = build_http_client(Some(20))?;
    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/latest");

    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("检查更新失败（网络请求异常）: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("检查更新失败（HTTP {}）", resp.status().as_u16()));
    }

    let release: GithubRelease = resp
        .json()
        .await
        .map_err(|e| format!("解析版本信息失败: {e}"))?;

    let cur = current_version();
    let latest = normalize_version(&release.tag_name);
    let has_update = is_newer_version(&cur, &latest);
    let asset = select_asset_for_platform(
        &release.assets,
        std::env::consts::OS,
        std::env::consts::ARCH,
    );

    let mut downloaded_file = None;
    if let Ok(dir) = updates_dir(&app) {
        if let Some(pending) = read_pending(&dir) {
            if !is_newer_version(&cur, &pending.version) {
                // 当前版本已经更新到 >= pending，清理旧记录与旧包
                let _ = std::fs::remove_file(&pending.file_path);
                clear_pending_marker(&dir);
            } else if normalize_version(&pending.version) == latest {
                downloaded_file = Some(pending.file_path);
            }
        }
    }

    Ok(UpdateCheckResult {
        current_version: cur,
        latest_version: latest,
        has_update,
        release_name: release.name.unwrap_or_else(|| release.tag_name.clone()),
        release_notes: release.body.unwrap_or_default(),
        published_at: release.published_at.unwrap_or_default(),
        html_url: release.html_url,
        asset,
        downloaded_file,
    })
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

/// 下载安装包到本地更新目录，并通过事件推送进度，完成后写入 pending.json
#[tauri::command]
pub async fn download_update(
    version: String,
    download_url: String,
    file_name: String,
    expected_size: Option<u64>,
    app: AppHandle,
) -> Result<String, String> {
    if !download_url.starts_with("https://") {
        return Err("仅允许从 HTTPS 地址下载更新包".to_string());
    }

    let safe_name = sanitize_file_name(&file_name)?;
    let dir = updates_dir(&app)?;
    let target_path = dir.join(&safe_name);
    let norm_version = normalize_version(&version);

    // 如果已完整下载，直接复用并更新 pending 记录
    if target_path.is_file() {
        let existing_size = std::fs::metadata(&target_path).map(|m| m.len()).unwrap_or(0);
        if expected_size.map_or(existing_size > 0, |exp| exp == 0 || existing_size == exp) {
            let path_str = target_path.to_string_lossy().to_string();
            write_pending(
                &dir,
                &PendingUpdate {
                    version: norm_version.clone(),
                    file_path: path_str.clone(),
                    file_size: existing_size,
                    downloaded_at: Utc::now().to_rfc3339(),
                },
            )?;
            let _ = app.emit(
                "update-download-progress",
                UpdateDownloadProgress {
                    version: norm_version,
                    downloaded: existing_size,
                    total: existing_size,
                    percent: 100,
                },
            );
            return Ok(path_str);
        }
    }

    let client = build_http_client(None)?;
    let resp = client
        .get(&download_url)
        .send()
        .await
        .map_err(|e| format!("下载更新包失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("下载更新包失败（HTTP {}）", resp.status().as_u16()));
    }

    let total = resp.content_length().or(expected_size).unwrap_or(0);
    let part_path = dir.join(format!("{safe_name}.part"));
    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("创建临时下载文件失败: {e}"))?;

    let mut stream = resp.bytes_stream();
    let mut downloaded: u64 = 0;
    let mut last_percent: u8 = 255;

    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| {
            let _ = std::fs::remove_file(&part_path);
            format!("下载流中断: {e}")
        })?;
        file.write_all(&bytes).await.map_err(|e| {
            let _ = std::fs::remove_file(&part_path);
            format!("写入下载文件失败: {e}")
        })?;
        downloaded += bytes.len() as u64;

        let percent = if total > 0 {
            ((downloaded.saturating_mul(100)) / total).min(100) as u8
        } else {
            0
        };
        if percent != last_percent {
            last_percent = percent;
            let _ = app.emit(
                "update-download-progress",
                UpdateDownloadProgress {
                    version: norm_version.clone(),
                    downloaded,
                    total,
                    percent,
                },
            );
        }
    }

    file.flush()
        .await
        .map_err(|e| format!("刷新下载文件失败: {e}"))?;
    drop(file);

    tokio::fs::rename(&part_path, &target_path)
        .await
        .map_err(|e| format!("保存下载文件失败: {e}"))?;

    let path_str = target_path.to_string_lossy().to_string();
    write_pending(
        &dir,
        &PendingUpdate {
            version: norm_version.clone(),
            file_path: path_str.clone(),
            file_size: downloaded,
            downloaded_at: Utc::now().to_rfc3339(),
        },
    )?;

    let _ = app.emit(
        "update-download-progress",
        UpdateDownloadProgress {
            version: norm_version,
            downloaded,
            total: total.max(downloaded),
            percent: 100,
        },
    );

    Ok(path_str)
}

/// 获取已下载待安装的新版本（若当前版本已 >= pending，自动清理并返回 None）
#[tauri::command]
pub async fn get_pending_update(app: AppHandle) -> Result<Option<PendingUpdate>, String> {
    let dir = updates_dir(&app)?;
    let Some(pending) = read_pending(&dir) else {
        return Ok(None);
    };

    if !is_newer_version(&current_version(), &pending.version) {
        let _ = std::fs::remove_file(&pending.file_path);
        clear_pending_marker(&dir);
        return Ok(None);
    }

    Ok(Some(pending))
}

/// 清除待自动更新标记（保留已下载文件，避免下次启动重复弹出）
#[tauri::command]
pub async fn dismiss_pending_update(app: AppHandle) -> Result<(), String> {
    let dir = updates_dir(&app)?;
    clear_pending_marker(&dir);
    Ok(())
}

/// 打开已下载的安装包以执行更新
#[tauri::command]
pub async fn install_downloaded_update(
    file_path: Option<String>,
    app: AppHandle,
) -> Result<(), String> {
    let dir = updates_dir(&app)?;
    let target = match file_path {
        Some(p) if !p.trim().is_empty() => PathBuf::from(p),
        _ => read_pending(&dir)
            .map(|p| PathBuf::from(p.file_path))
            .ok_or_else(|| "未找到已下载的安装包".to_string())?,
    };

    if !target.is_file() {
        clear_pending_marker(&dir);
        return Err("安装包文件不存在，请重新下载".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("无法打开安装包: {e}"))?;
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &target.to_string_lossy()])
            .spawn()
            .map_err(|e| format!("无法启动安装程序: {e}"))?;
    }

    #[cfg(target_os = "linux")]
    {
        if target
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("appimage"))
            .unwrap_or(false)
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = std::fs::metadata(&target) {
                let mut perms = meta.permissions();
                perms.set_mode(perms.mode() | 0o111);
                let _ = std::fs::set_permissions(&target, perms);
            }
        }
        let open_target = target.parent().unwrap_or(&target);
        std::process::Command::new("xdg-open")
            .arg(open_target)
            .spawn()
            .map_err(|e| format!("无法打开安装包目录: {e}"))?;
    }

    // 消费自动更新标记，防止下次启动重复触发
    clear_pending_marker(&dir);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_newer_version() {
        assert!(is_newer_version("2.3.3", "2.3.4"));
        assert!(is_newer_version("2.3.3", "v2.4.0"));
        assert!(is_newer_version("2.3.3", "3.0.0"));
        assert!(!is_newer_version("2.3.3", "2.3.3"));
        assert!(!is_newer_version("2.3.3", "v2.3.2"));
        assert!(!is_newer_version("2.10.0", "2.9.9"));
    }

    #[test]
    fn test_select_asset_macos_arm64() {
        let assets = vec![
            GithubAsset {
                name: "iTerminal_2.4.0_x64.dmg".into(),
                browser_download_url: "https://example.com/x64.dmg".into(),
                size: 100,
            },
            GithubAsset {
                name: "iTerminal_2.4.0_aarch64.dmg".into(),
                browser_download_url: "https://example.com/arm64.dmg".into(),
                size: 200,
            },
        ];
        let picked = select_asset_for_platform(&assets, "macos", "aarch64").unwrap();
        assert_eq!(picked.name, "iTerminal_2.4.0_aarch64.dmg");
    }

    #[test]
    fn test_select_asset_windows_and_linux() {
        let assets = vec![
            GithubAsset {
                name: "iTerminal_2.4.0_x64-setup.exe".into(),
                browser_download_url: "https://example.com/setup.exe".into(),
                size: 300,
            },
            GithubAsset {
                name: "iTerminal_2.4.0_amd64.AppImage".into(),
                browser_download_url: "https://example.com/appimage".into(),
                size: 400,
            },
        ];
        assert_eq!(
            select_asset_for_platform(&assets, "windows", "x86_64").unwrap().name,
            "iTerminal_2.4.0_x64-setup.exe"
        );
        assert_eq!(
            select_asset_for_platform(&assets, "linux", "x86_64").unwrap().name,
            "iTerminal_2.4.0_amd64.AppImage"
        );
    }

    #[test]
    fn test_sanitize_file_name() {
        assert_eq!(
            sanitize_file_name("iTerminal_2.4.0_aarch64.dmg").unwrap(),
            "iTerminal_2.4.0_aarch64.dmg"
        );
        assert_eq!(
            sanitize_file_name("../evil/iTerminal.dmg").unwrap(),
            "iTerminal.dmg"
        );
        assert!(sanitize_file_name("").is_err());
    }
}
