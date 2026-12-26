#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    Emitter, Manager,
};
use tauri_plugin_opener::OpenerExt;

static DEVTOOLS_OPEN: AtomicBool = AtomicBool::new(false);

fn main() {
    // `iterminal --mcp` / `iterminal --mcp-sse`：作为 MCP server 运行，不启动 GUI。
    // 必须早于 tauri::Builder——不能初始化窗口、菜单和数据库
    let args: Vec<std::ffi::OsString> = std::env::args_os().collect();
    if let Some(mode) = iterminal::mcp::Mode::from_args(&args[1..]) {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("创建 tokio 运行时失败");
        if let Err(e) = runtime.block_on(iterminal::mcp::run(mode)) {
            eprintln!("[iterminal-mcp] {e}");
            std::process::exit(1);
        }
        return;
    }

    // 占住实例锁（~/.iterminal/app-<端口>.lock）：MCP 连不上时靠它区分「应用没启动」和
    // 「应用在运行但 MCP 服务没开」，前者才会后台拉起应用（mcp/autostart.rs）。
    // 放在最前面，窗口和数据库初始化之前就生效
    iterminal::app_instance::hold();

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            iterminal::commands::ssh::connect_ssh,
            iterminal::commands::ssh::disconnect_ssh,
            iterminal::commands::ssh::execute_command,
            iterminal::commands::ssh::test_connection,
            iterminal::commands::ssh::get_shell,
            iterminal::commands::ssh::start_shell_reader,
            iterminal::commands::ssh::write_shell,
            iterminal::commands::ssh::close_shell,
            iterminal::commands::ssh::resize_shell,
            iterminal::commands::ssh::check_port_reachable,
            iterminal::commands::ssh::get_system_monitor,
            iterminal::commands::ssh::get_network_stats,
            iterminal::commands::ssh::list_processes,
            iterminal::commands::ssh::kill_process,
            iterminal::commands::auth_prompt::answer_auth_question,
            iterminal::commands::batch_exec::batch_execute_command,
            iterminal::commands::session_log::resolve_session_log_dir,
            iterminal::commands::session_log::append_session_log,
            iterminal::commands::host_key::get_known_hosts,
            iterminal::commands::host_key::trust_host_key,
            iterminal::commands::host_key::forget_host_key,
            iterminal::commands::ssh_config::preview_ssh_config,
            iterminal::commands::ssh_config::import_ssh_config,
            iterminal::commands::sftp::list_directory,
            iterminal::commands::sftp::create_file,
            iterminal::commands::sftp::create_directory,
            iterminal::commands::sftp::rename_file,
            iterminal::commands::sftp::copy_path,
            iterminal::commands::sftp::delete_file,
            iterminal::commands::sftp::delete_directory,
            iterminal::commands::sftp::chmod_file,
            iterminal::commands::sftp::file_exists,
            iterminal::commands::sftp::get_remote_home_dir,
            iterminal::commands::sftp::read_file_content,
            iterminal::commands::sftp::read_shell_history,
            iterminal::commands::sftp::write_file_content,
            iterminal::commands::sftp::upload_file,
            iterminal::commands::sftp::upload_file_sudo,
            iterminal::commands::sftp::download_file,
            iterminal::commands::sftp::download_folder,
            iterminal::commands::sftp::upload_folder,
            iterminal::commands::sftp::compress_file,
            iterminal::commands::sftp::open_folder,
            iterminal::commands::sftp::open_file_location,
            iterminal::commands::sftp::open_remote_file_in_external_editor,
            iterminal::commands::sftp::cancel_transfer,
            iterminal::commands::sftp::pause_transfer,
            iterminal::commands::sftp::resume_transfer,
            iterminal::commands::sftp::discard_transfer_partial,
            iterminal::commands::sftp::is_directory,
            iterminal::commands::sftp::is_local_directory,
            iterminal::commands::sftp::list_local_directory,
            iterminal::commands::sftp::search_files,
            iterminal::commands::sftp::extract_file,
            iterminal::commands::system::get_system_fonts,
            iterminal::commands::system::get_monospace_fonts,
            iterminal::commands::api::is_api_server_running,
            iterminal::commands::api::stop_api_server,
            iterminal::commands::api::start_api_server_command,
            iterminal::commands::api::get_mcp_token,
            iterminal::commands::api::get_mcp_token_file,
            iterminal::commands::api::reset_mcp_token,
            iterminal::commands::mcp_register::get_mcp_install_instruction,
            iterminal::commands::license::verify_license,
            iterminal::commands::license::get_license,
            iterminal::commands::license::is_feature_available,
            iterminal::commands::license::check_connection_limit,
            iterminal::commands::license::clear_license,
            iterminal::commands::ai::ai_analyze,
            iterminal::commands::ai::ai_chat,
            iterminal::commands::ai::ai_chat_stream,
            iterminal::commands::ai::stop_ai_chat,
            iterminal::commands::ai::confirm_agent_tool,
            iterminal::commands::ai::get_ai_config,
            iterminal::commands::ai::save_ai_config,
            iterminal::commands::ai::list_ai_models,
            iterminal::commands::ai::test_ai_connection,
            iterminal::commands::db::list_ai_conversations,
            iterminal::commands::db::create_ai_conversation,
            iterminal::commands::db::rename_ai_conversation,
            iterminal::commands::db::delete_ai_conversation,
            iterminal::commands::db::clear_ai_messages,
            iterminal::commands::db::get_ai_messages,
            iterminal::commands::db::save_ai_message,
            iterminal::commands::db::list_mcp_logs,
            iterminal::commands::db::count_mcp_logs,
            iterminal::commands::db::clear_mcp_logs,
            iterminal::commands::port_forward::start_port_forward,
            iterminal::commands::port_forward::stop_port_forward,
            iterminal::commands::port_forward::list_port_forwards,
            iterminal::commands::docker::list_containers,
            iterminal::commands::docker::list_container_stats,
            iterminal::commands::docker::container_action,
            iterminal::commands::docker::container_logs,
            iterminal::commands::docker::list_images,
            iterminal::commands::docker::remove_image,
            iterminal::commands::ssh::get_docker_shell,
            iterminal::commands::db::init_database,
            iterminal::commands::diagnostics::collect_diagnostics,
            iterminal::commands::db::get_connections,
            iterminal::commands::db::save_connection,
            iterminal::commands::db::delete_connection,
            iterminal::commands::db::get_setting,
            iterminal::commands::db::save_setting,
            iterminal::commands::db::export_connections,
            iterminal::commands::db::import_connections,
            iterminal::commands::db::export_all_data,
            iterminal::commands::db::import_all_data,
            iterminal::commands::db::migrate_from_localstorage,
            iterminal::commands::db::record_connection_history,
            iterminal::commands::db::get_recent_connections,
            iterminal::commands::db::update_connection_order,
            iterminal::commands::db::get_command_history,
            iterminal::commands::db::get_all_command_history,
            iterminal::commands::db::save_command,
            iterminal::commands::db::clear_command_history,
            iterminal::commands::db::cleanup_command_history,
            iterminal::commands::db::list_snippets,
            iterminal::commands::db::save_snippet,
            iterminal::commands::db::delete_snippet,
            iterminal::commands::window::create_terminal_window,
            iterminal::commands::window::close_terminal_window,
            iterminal::commands::window::get_terminal_window_data,
            iterminal::commands::window_theme::set_window_background_color,
            iterminal::commands::updater::updates_enabled,
            iterminal::commands::updater::check_for_updates,
            iterminal::commands::updater::get_release_notes,
            iterminal::commands::updater::download_update,
            iterminal::commands::updater::install_update,
            iterminal::commands::local_shell::open_local_shell,
            iterminal::commands::local_shell::write_local_shell,
            iterminal::commands::local_shell::resize_local_shell,
            iterminal::commands::local_shell::close_local_shell,
            iterminal::commands::sync::get_sync_config,
            iterminal::commands::sync::save_sync_config,
            iterminal::commands::sync::test_webdav_sync,
            iterminal::commands::sync::push_webdav_sync,
            iterminal::commands::sync::pull_webdav_sync,
            iterminal::commands::zmodem::zmodem_respond,
            iterminal::commands::zmodem::zmodem_cancel,
        ])
        .setup(|app| {
            if let Err(e) = iterminal::commands::db::init_database(app.handle().clone()) {
                eprintln!("Failed to initialize database: {}", e);
            }

            // 旧版 MCP 注册（node + ~/.iterminal/bin/mcp-launcher.mjs）改写成转调原生 `iterminal --mcp`：
            // 升级后老配置不必重新注册。启动器不存在时什么都不做；开发构建不维护它（dev 实例不该把它指向自己）
            if let Err(e) = iterminal::commands::mcp_register::sync_legacy_launcher() {
                eprintln!("[mcp] Failed to update legacy MCP launcher: {}", e);
            }

            // 从持久化文件加载已激活的 License（Pro 构建生效；Free stub 为空操作）
            tauri::async_runtime::spawn(async {
                iterminal::commands::license::init_from_storage().await;
            });

            let new_conn =
                MenuItem::with_id(app, "new_connection", "新建连接", true, Some("CmdOrCtrl+N"))?;
            let import_conn =
                MenuItem::with_id(app, "import_connections", "导入连接...", true, None::<&str>)?;
            let export_conn =
                MenuItem::with_id(app, "export_connections", "导出连接...", true, None::<&str>)?;
            let settings =
                MenuItem::with_id(app, "settings", "设置...", true, Some("CmdOrCtrl+,"))?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, Some("CmdOrCtrl+Q"))?;

            let file_menu = Submenu::with_items(
                app,
                "文件",
                true,
                &[
                    &new_conn,
                    &PredefinedMenuItem::separator(app)?,
                    &import_conn,
                    &export_conn,
                    &PredefinedMenuItem::separator(app)?,
                    &settings,
                    &PredefinedMenuItem::separator(app)?,
                    &quit,
                ],
            )?;

            let copy_item = MenuItem::with_id(app, "copy", "复制", true, Some("CmdOrCtrl+C"))?;
            let paste_item = MenuItem::with_id(app, "paste", "粘贴", true, Some("CmdOrCtrl+V"))?;
            let select_all =
                MenuItem::with_id(app, "select_all", "全选", true, Some("CmdOrCtrl+A"))?;

            let edit_menu =
                Submenu::with_items(app, "编辑", true, &[&copy_item, &paste_item, &select_all])?;

            let fullscreen =
                MenuItem::with_id(app, "fullscreen", "全屏", true, Some("CmdOrCtrl+Shift+F"))?;

            let toggle_devtools =
                MenuItem::with_id(app, "toggle_devtools", "开发者工具", true, Some("CmdOrCtrl+Shift+I"))?;

            let view_menu = Submenu::with_items(app, "视图", true, &[&fullscreen, &toggle_devtools])?;

            let about = MenuItem::with_id(app, "about", "关于 iTerminal", true, None::<&str>)?;
            let github = MenuItem::with_id(app, "github", "GitHub 仓库", true, None::<&str>)?;
            let report_issue =
                MenuItem::with_id(app, "report_issue", "问题反馈", true, None::<&str>)?;

            let help_menu = Submenu::with_items(
                app,
                "帮助",
                true,
                &[
                    &about,
                    &PredefinedMenuItem::separator(app)?,
                    &github,
                    &report_issue,
                ],
            )?;

            let menu = Menu::with_items(app, &[&file_menu, &edit_menu, &view_menu, &help_menu])?;
            app.set_menu(menu)?;

            app.on_menu_event(|app, event| {
                let event_id = event.id.as_ref();
                match event_id {
                    "new_connection" => {
                        if let Some(window) = app.webview_windows().get("main") {
                            let _ = window.emit("menu-action", "new-connection");
                        }
                    }
                    "import_connections" => {
                        if let Some(window) = app.webview_windows().get("main") {
                            let _ = window.emit("menu-action", "import-connections");
                        }
                    }
                    "export_connections" => {
                        if let Some(window) = app.webview_windows().get("main") {
                            let _ = window.emit("menu-action", "export-connections");
                        }
                    }
                    "settings" => {
                        if let Some(window) = app.webview_windows().get("main") {
                            let _ = window.emit("menu-action", "open-settings");
                        }
                    }
                    "copy" => {
                        if let Some(window) = app.webview_windows().get("main") {
                            let _ = window.emit("menu-action", "copy");
                        }
                    }
                    "paste" => {
                        if let Some(window) = app.webview_windows().get("main") {
                            let _ = window.emit("menu-action", "paste");
                        }
                    }
                    "select_all" => {
                        if let Some(window) = app.webview_windows().get("main") {
                            let _ = window.emit("menu-action", "select-all");
                        }
                    }
                    "fullscreen" => {
                        if let Some(window) = app.webview_windows().get("main") {
                            let _ = window.emit("menu-action", "toggle-fullscreen");
                        }
                    }
                    "toggle_devtools" => {
                        if let Some(window) = app.webview_windows().get("main") {
                            if DEVTOOLS_OPEN.load(Ordering::Relaxed) {
                                window.close_devtools();
                                DEVTOOLS_OPEN.store(false, Ordering::Relaxed);
                            } else {
                                window.open_devtools();
                                DEVTOOLS_OPEN.store(true, Ordering::Relaxed);
                            }
                        }
                    }
                    "about" => {
                        if let Some(window) = app.webview_windows().get("main") {
                            let _ = window.emit("menu-action", "show-about");
                        }
                    }
                    "github" => {
                        let _ = app
                            .opener()
                            .open_url("https://github.com/iTophua/iterminal", None::<&str>);
                    }
                    "report_issue" => {
                        let _ = app
                            .opener()
                            .open_url("https://github.com/iTophua/iterminal/issues", None::<&str>);
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
