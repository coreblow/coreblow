#![deny(clippy::all)]

pub mod gateway;
pub mod screen;
pub mod terminal;
pub mod tray;
pub mod vault;

use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::menu::MenuItem;
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, RunEvent, State,
    WebviewWindow, WindowEvent, Wry,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;

pub const COREBLOW_VERSION: &str = "2.6.1-beta.3";

pub const EVENT_WINDOW_FULLSCREEN: &str = "coreblow:window-fullscreen";
pub const EVENT_SESSION_HANDOFF: &str = "coreblow:session:handoff";
pub const EVENT_TRAY_NEW_CHAT: &str = "coreblow:tray:new-chat";
pub const EVENT_UPDATER_STATUS: &str = "coreblow:updater:status";
pub const EVENT_GATEWAY_RESTART_RESULT: &str = "coreblow:gateway:restart-result";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopVersions {
    pub node: String,
    pub chrome: String,
    pub electron: String,
    pub coreblow: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMeta {
    pub platform: String,
    pub versions: DesktopVersions,
    pub gateway_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenLogsResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub phase: String,
    pub current_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_percent: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub auto_check_enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<u64>,
    pub supported: bool,
}

#[derive(Debug, Default)]
struct HudState {
    is_hud: bool,
    saved_position: Option<PhysicalPosition<i32>>,
    saved_size: Option<PhysicalSize<u32>>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdaterPrefs {
    auto_check_enabled: bool,
}

pub struct AppState {
    pub gateway: Arc<Mutex<gateway::GatewayManager>>,
    hud: Mutex<HudState>,
    last_fullscreen: Mutex<bool>,
    initial_session_id: Mutex<Option<String>>,
    updater: Mutex<UpdateStatus>,
    is_quitting: AtomicBool,
    has_tray: AtomicBool,
    pub tray_status_item: Mutex<Option<MenuItem<Wry>>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

impl AppState {
    pub fn new() -> Self {
        let args: Vec<String> = std::env::args().collect();
        let initial_session_id = extract_session_id_from_args(&args).or_else(|| {
            std::env::var("COREBLOW_SESSION_ID")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });

        let auto_check_enabled = load_updater_auto_check();

        Self {
            gateway: Arc::new(Mutex::new(gateway::GatewayManager::default())),
            hud: Mutex::new(HudState::default()),
            last_fullscreen: Mutex::new(false),
            initial_session_id: Mutex::new(initial_session_id),
            updater: Mutex::new(UpdateStatus {
                phase: "idle".to_string(),
                current_version: COREBLOW_VERSION.to_string(),
                available_version: None,
                release_notes: None,
                progress_percent: None,
                error: None,
                auto_check_enabled,
                last_checked_at: None,
                supported: false,
            }),
            is_quitting: AtomicBool::new(false),
            has_tray: AtomicBool::new(false),
            tray_status_item: Mutex::new(None),
        }
    }

    pub fn mark_quitting(&self) {
        self.is_quitting.store(true, Ordering::SeqCst);
    }

    pub fn is_quitting(&self) -> bool {
        self.is_quitting.load(Ordering::SeqCst)
    }

    pub fn set_has_tray(&self, active: bool) {
        self.has_tray.store(active, Ordering::SeqCst);
    }

    pub fn has_tray(&self) -> bool {
        self.has_tray.load(Ordering::SeqCst)
    }

    pub fn get_updater_status(&self) -> UpdateStatus {
        self.updater
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_else(|_| UpdateStatus {
                phase: "idle".to_string(),
                current_version: COREBLOW_VERSION.to_string(),
                available_version: None,
                release_notes: None,
                progress_percent: None,
                error: None,
                auto_check_enabled: true,
                last_checked_at: None,
                supported: false,
            })
    }

    pub fn check_for_updates(&self) -> UpdateStatus {
        let now_ms = now_epoch_millis();
        if let Ok(mut guard) = self.updater.lock() {
            guard.phase = "not-available".to_string();
            guard.error = None;
            guard.last_checked_at = Some(now_ms);
            return guard.clone();
        }
        self.get_updater_status()
    }

    pub fn set_updater_auto_check(&self, enabled: bool) -> UpdateStatus {
        save_updater_auto_check(enabled);
        if let Ok(mut guard) = self.updater.lock() {
            guard.auto_check_enabled = enabled;
            return guard.clone();
        }
        self.get_updater_status()
    }
}

fn now_epoch_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn updater_prefs_path() -> Option<PathBuf> {
    vault::resolve_state_dir().map(|dir| dir.join("desktop-updater-prefs.json"))
}

fn load_updater_auto_check() -> bool {
    let Some(path) = updater_prefs_path() else {
        return true;
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return true;
    };
    serde_json::from_str::<UpdaterPrefs>(&raw)
        .map(|prefs| prefs.auto_check_enabled)
        .unwrap_or(true)
}

fn save_updater_auto_check(enabled: bool) {
    let Some(path) = updater_prefs_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(body) = serde_json::to_string_pretty(&UpdaterPrefs {
        auto_check_enabled: enabled,
    }) {
        let _ = fs::write(path, body);
    }
}

pub fn extract_session_id_from_args(args: &[String]) -> Option<String> {
    for (idx, arg) in args.iter().enumerate() {
        if arg == "--session" {
            if let Some(next) = args.get(idx + 1) {
                let trimmed = next.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
        if let Some(rest) = arg.strip_prefix("--session=") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn webview_engine_label() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "webkit"
    }
    #[cfg(target_os = "windows")]
    {
        "webview2"
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        "webkitgtk"
    }
}

pub fn show_and_focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

// ─── Tauri Commands ────────────────────────────────────────────────────────

#[tauri::command]
fn coreblow_get_meta() -> DesktopMeta {
    DesktopMeta {
        platform: terminal::node_platform().to_string(),
        versions: DesktopVersions {
            node: String::new(),
            chrome: webview_engine_label().to_string(),
            electron: "tauri-2".to_string(),
            coreblow: COREBLOW_VERSION.to_string(),
        },
        gateway_url: gateway::resolve_gateway_target().base_url,
    }
}

#[tauri::command]
async fn coreblow_dialog_select_directory(app: AppHandle) -> Option<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("Select CoreBlow Project Directory")
        .pick_folder(move |folder| {
            let path = folder
                .and_then(|f| f.into_path().ok())
                .map(|p| p.to_string_lossy().into_owned());
            let _ = tx.send(path);
        });
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .ok()
        .flatten()
}

#[tauri::command]
async fn coreblow_dialog_select_files(
    app: AppHandle,
    title: Option<String>,
    extensions: Option<Vec<String>>,
) -> Vec<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let dialog_title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Attach Files");

    let mut builder = app.dialog().file().set_title(dialog_title);

    let cleaned_exts: Vec<String> = extensions
        .unwrap_or_default()
        .into_iter()
        .map(|ext| ext.trim().trim_start_matches('.').to_string())
        .filter(|ext| !ext.is_empty())
        .collect();

    if !cleaned_exts.is_empty() {
        let ext_refs: Vec<&str> = cleaned_exts.iter().map(String::as_str).collect();
        builder = builder.add_filter("Allowed Files", &ext_refs);
    }

    builder.pick_files(move |files| {
        let paths = files
            .unwrap_or_default()
            .into_iter()
            .filter_map(|f| f.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        let _ = tx.send(paths);
    });

    tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or_default())
        .await
        .unwrap_or_default()
}

#[tauri::command]
fn coreblow_clipboard_read_text(app: AppHandle) -> String {
    app.clipboard().read_text().unwrap_or_default()
}

#[tauri::command]
fn coreblow_clipboard_write_text(app: AppHandle, text: String) -> bool {
    app.clipboard().write_text(text).is_ok()
}

#[tauri::command]
async fn coreblow_gateway_health() -> bool {
    tauri::async_runtime::spawn_blocking(gateway::probe_gateway_health)
        .await
        .unwrap_or(false)
}

#[tauri::command]
async fn coreblow_gateway_ensure(app: AppHandle) -> bool {
    let manager = app.state::<AppState>().gateway.clone();
    let online = tauri::async_runtime::spawn_blocking(move || {
        gateway::ensure_gateway_blocking(&manager)
    })
    .await
    .unwrap_or(false);
    tray::update_tray_gateway_status(&app, online);
    online
}

#[tauri::command]
async fn coreblow_gateway_restart(app: AppHandle) -> gateway::GatewayRestartResult {
    let manager = app.state::<AppState>().gateway.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        gateway::restart_gateway_blocking(&manager)
    })
    .await
    .unwrap_or_else(|_| gateway::GatewayRestartResult {
        ok: false,
        managed_by_desktop: false,
        message: "Failed to restart CoreBlow Gateway.".to_string(),
    });
    tray::update_tray_gateway_status(&app, result.ok);
    let _ = app.emit(EVENT_GATEWAY_RESTART_RESULT, &result);
    result
}

#[tauri::command]
fn coreblow_gateway_get_url() -> String {
    gateway::resolve_gateway_target().base_url
}

#[tauri::command]
fn coreblow_gateway_get_auth_token() -> Option<String> {
    gateway::resolve_gateway_auth_token()
}

#[tauri::command]
fn coreblow_vault_is_available() -> bool {
    vault::is_available()
}

#[tauri::command]
fn coreblow_vault_encrypt(plain: String) -> String {
    vault::encrypt(&plain)
}

#[tauri::command]
fn coreblow_vault_decrypt(cipher_b64: String) -> String {
    vault::decrypt(&cipher_b64)
}

#[tauri::command]
fn coreblow_window_minimize(window: WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
fn coreblow_window_maximize(window: WebviewWindow) {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

#[tauri::command]
fn coreblow_window_close(window: WebviewWindow) {
    let _ = window.close();
}

#[tauri::command]
fn coreblow_window_is_maximized(window: WebviewWindow) -> bool {
    window.is_maximized().unwrap_or(false)
}

#[tauri::command]
fn coreblow_window_toggle_hud(window: WebviewWindow, state: State<'_, AppState>) -> bool {
    let Ok(mut hud) = state.hud.lock() else {
        return false;
    };

    if !hud.is_hud {
        if window.is_fullscreen().unwrap_or(false) {
            let _ = window.set_fullscreen(false);
        }
        if window.is_maximized().unwrap_or(false) {
            let _ = window.unmaximize();
        }
        hud.saved_position = window.outer_position().ok();
        hud.saved_size = window.inner_size().ok();

        let _ = window.set_always_on_top(true);
        let _ = window.set_min_size(Some(LogicalSize::new(320.0_f64, 480.0_f64)));
        let _ = window.set_size(LogicalSize::new(460.0_f64, 640.0_f64));
        let _ = window.center();
        hud.is_hud = true;
    } else {
        let _ = window.set_always_on_top(false);
        let _ = window.set_min_size(Some(LogicalSize::new(520.0_f64, 600.0_f64)));
        if let Some(size) = hud.saved_size {
            let _ = window.set_size(size);
        } else {
            let _ = window.set_size(LogicalSize::new(1280.0_f64, 820.0_f64));
        }
        if let Some(pos) = hud.saved_position {
            let _ = window.set_position(pos);
        } else {
            let _ = window.center();
        }
        hud.is_hud = false;
    }

    hud.is_hud
}

#[tauri::command]
fn coreblow_session_get_initial_session_id(state: State<'_, AppState>) -> Option<String> {
    state
        .initial_session_id
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

#[tauri::command]
async fn coreblow_screen_capture_active() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(screen::capture_active_screen)
        .await
        .map_err(|e| format!("Screen capture task failed: {e}"))?
}

#[tauri::command]
async fn coreblow_terminal_exec(
    command: String,
    cwd: Option<String>,
) -> terminal::TerminalExecResult {
    tauri::async_runtime::spawn_blocking(move || terminal::exec_command(&command, cwd.as_deref()))
        .await
        .unwrap_or_else(|e| terminal::TerminalExecResult {
            stdout: String::new(),
            stderr: format!("Terminal execution task failed: {e}"),
            exit_code: 1,
        })
}

#[tauri::command]
async fn coreblow_terminal_open_external(cwd: Option<String>) -> bool {
    tauri::async_runtime::spawn_blocking(move || terminal::open_external_terminal(cwd.as_deref()))
        .await
        .unwrap_or(false)
}

#[tauri::command]
fn coreblow_terminal_get_info(cwd: Option<String>) -> terminal::TerminalInfo {
    terminal::get_terminal_info(cwd.as_deref())
}

fn reveal_path_in_file_manager(target: &std::path::Path, reveal_file: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        if reveal_file {
            cmd.arg("-R");
        }
        let status = cmd
            .arg(target)
            .status()
            .map_err(|e| format!("Failed to invoke open: {e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err(format!("open exited with status {status}"))
        }
    }

    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("explorer");
        if reveal_file {
            cmd.arg(format!("/select,{}", target.display()));
        } else {
            cmd.arg(target);
        }
        cmd.spawn()
            .map(|_| ())
            .map_err(|e| format!("Failed to invoke explorer: {e}"))
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let open_target = if reveal_file {
            target.parent().unwrap_or(target)
        } else {
            target
        };
        let status = Command::new("xdg-open")
            .arg(open_target)
            .status()
            .map_err(|e| format!("Failed to invoke xdg-open: {e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err(format!("xdg-open exited with status {status}"))
        }
    }
}

#[tauri::command]
fn coreblow_diagnostics_open_logs(app: AppHandle) -> OpenLogsResult {
    let logs_dir = app
        .path()
        .app_log_dir()
        .ok()
        .or_else(|| vault::resolve_state_dir().map(|d| d.join("logs")))
        .unwrap_or_else(|| std::env::temp_dir().join("coreblow-logs"));

    if let Err(err) = fs::create_dir_all(&logs_dir) {
        return OpenLogsResult {
            ok: false,
            path: None,
            error: Some(format!("Failed to create logs directory: {err}")),
        };
    }

    let log_file = logs_dir.join("desktop.log");
    let (target, reveal_file) = if log_file.exists() {
        (log_file, true)
    } else {
        (logs_dir, false)
    };

    match reveal_path_in_file_manager(&target, reveal_file) {
        Ok(()) => OpenLogsResult {
            ok: true,
            path: Some(target.to_string_lossy().into_owned()),
            error: None,
        },
        Err(err) => OpenLogsResult {
            ok: false,
            path: Some(target.to_string_lossy().into_owned()),
            error: Some(err),
        },
    }
}

#[tauri::command]
fn coreblow_updater_get_status(state: State<'_, AppState>) -> UpdateStatus {
    state.get_updater_status()
}

#[tauri::command]
fn coreblow_updater_check(app: AppHandle, state: State<'_, AppState>) -> UpdateStatus {
    let next = state.check_for_updates();
    let _ = app.emit(EVENT_UPDATER_STATUS, &next);
    next
}

#[tauri::command]
fn coreblow_updater_download(state: State<'_, AppState>) -> UpdateStatus {
    state.get_updater_status()
}

#[tauri::command]
fn coreblow_updater_install(state: State<'_, AppState>) -> bool {
    let status = state.get_updater_status();
    status.supported && status.phase == "downloaded"
}

#[tauri::command]
fn coreblow_updater_set_auto_check(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> UpdateStatus {
    let next = state.set_updater_auto_check(enabled);
    let _ = app.emit(EVENT_UPDATER_STATUS, &next);
    next
}

pub fn run() {
    let app = tauri::Builder::default()
        .manage(AppState::new())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let initial_online = gateway::probe_gateway_health();

            if tray::setup_tray(&handle, initial_online).is_ok() {
                handle.state::<AppState>().set_has_tray(true);
            }

            // Ensure Gateway daemon in background without blocking initial window paint
            let ensure_handle = handle.clone();
            let manager = ensure_handle.state::<AppState>().gateway.clone();
            tauri::async_runtime::spawn(async move {
                let online = tauri::async_runtime::spawn_blocking(move || {
                    gateway::ensure_gateway_blocking(&manager)
                })
                .await
                .unwrap_or(false);
                tray::update_tray_gateway_status(&ensure_handle, online);
            });

            // Periodic 8s Gateway health refresh for tray status
            let poll_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio_sleep_secs(8).await;
                    let online =
                        tauri::async_runtime::spawn_blocking(gateway::probe_gateway_health)
                            .await
                            .unwrap_or(false);
                    tray::update_tray_gateway_status(&poll_handle, online);
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let state = window.state::<AppState>();
                if !state.is_quitting() && state.has_tray() {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            WindowEvent::Resized(_) => {
                if let Ok(is_fs) = window.is_fullscreen() {
                    let state = window.state::<AppState>();
                    let changed = if let Ok(mut guard) = state.last_fullscreen.lock() {
                        if *guard != is_fs {
                            *guard = is_fs;
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    };
                    if changed {
                        let _ = window.emit(EVENT_WINDOW_FULLSCREEN, is_fs);
                    }
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            coreblow_get_meta,
            coreblow_dialog_select_directory,
            coreblow_dialog_select_files,
            coreblow_clipboard_read_text,
            coreblow_clipboard_write_text,
            coreblow_gateway_health,
            coreblow_gateway_ensure,
            coreblow_gateway_restart,
            coreblow_gateway_get_url,
            coreblow_gateway_get_auth_token,
            coreblow_vault_is_available,
            coreblow_vault_encrypt,
            coreblow_vault_decrypt,
            coreblow_window_minimize,
            coreblow_window_maximize,
            coreblow_window_close,
            coreblow_window_is_maximized,
            coreblow_window_toggle_hud,
            coreblow_session_get_initial_session_id,
            coreblow_screen_capture_active,
            coreblow_terminal_exec,
            coreblow_terminal_open_external,
            coreblow_terminal_get_info,
            coreblow_diagnostics_open_logs,
            coreblow_updater_get_status,
            coreblow_updater_check,
            coreblow_updater_download,
            coreblow_updater_install,
            coreblow_updater_set_auto_check,
        ])
        .build(tauri::generate_context!())
        .expect("error while building CoreBlow Tauri application");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            let state = app_handle.state::<AppState>();
            state.mark_quitting();
            let manager = state.gateway.clone();
            if let Ok(mut guard) = manager.lock() {
                guard.kill_and_clear();
            };
        }
    });
}

async fn tokio_sleep_secs(secs: u64) {
    let _ = tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(std::time::Duration::from_secs(secs));
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_session_id_from_cli_args() {
        let args_split = vec![
            "coreblow-desktop".to_string(),
            "--session".to_string(),
            "sess-123".to_string(),
        ];
        assert_eq!(
            extract_session_id_from_args(&args_split),
            Some("sess-123".to_string())
        );

        let args_eq = vec![
            "coreblow-desktop".to_string(),
            "--session=sess-456".to_string(),
        ];
        assert_eq!(
            extract_session_id_from_args(&args_eq),
            Some("sess-456".to_string())
        );

        let args_empty = vec!["coreblow-desktop".to_string()];
        assert_eq!(extract_session_id_from_args(&args_empty), None);
    }

    #[test]
    fn desktop_meta_matches_tauri_contract() {
        let meta = coreblow_get_meta();
        assert_eq!(meta.versions.electron, "tauri-2");
        assert_eq!(meta.versions.coreblow, COREBLOW_VERSION);
        assert!(matches!(
            meta.platform.as_str(),
            "darwin" | "linux" | "win32"
        ));
        assert!(meta.gateway_url.starts_with("http"));
    }
}
