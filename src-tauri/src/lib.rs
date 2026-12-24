pub mod portable;
pub mod sidecar;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::{Manager, RunEvent, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::sidecar::{BackendConnectionInfo, SidecarManager, StartMode};

struct AppState {
    sidecar: SidecarManager,
    shutting_down: Arc<AtomicBool>,
}

#[tauri::command]
fn get_backend_config(state: tauri::State<'_, AppState>) -> BackendConnectionInfo {
    state.sidecar.current_info()
}

#[tauri::command]
fn resolve_lock_conflict(
    action: String,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<BackendConnectionInfo, String> {
    match action.as_str() {
        "readonly" => Ok(state.sidecar.start(StartMode::ReadOnly)),
        "force" => Ok(state.sidecar.start(StartMode::ForceLock)),
        "quit" => {
            if !state.shutting_down.swap(true, Ordering::SeqCst) {
                state.sidecar.prepare_and_stop();
            }
            app.exit(0);
            Ok(state.sidecar.current_info())
        }
        other => Err(format!("不支持的锁冲突处理操作：{other}")),
    }
}

#[tauri::command]
async fn pick_folder(
    app: tauri::AppHandle,
    default_path: Option<String>,
    title: Option<String>,
) -> Result<Option<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut builder = app.dialog().file();
    if let Some(t) = title.filter(|s| !s.trim().is_empty()) {
        builder = builder.set_title(t);
    }
    if let Some(dir) = default_path.filter(|s| !s.trim().is_empty()) {
        let p = PathBuf::from(dir);
        if p.is_dir() {
            builder = builder.set_directory(p);
        }
    }
    builder.pick_folder(move |folder| {
        let resolved = folder.and_then(|f| f.into_path().ok()).map(|p| p.to_string_lossy().to_string());
        let _ = tx.send(resolved);
    });
    rx.recv().map_err(|e| format!("文件夹选择对话框已关闭：{e}"))
}

#[tauri::command]
async fn pick_file(
    app: tauri::AppHandle,
    title: Option<String>,
    filter_name: Option<String>,
    extensions: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    let mut builder = app.dialog().file();
    if let Some(t) = title.filter(|s| !s.trim().is_empty()) {
        builder = builder.set_title(t);
    }
    if let Some(exts) = extensions.filter(|v| !v.is_empty()) {
        let refs: Vec<&str> = exts.iter().map(String::as_str).collect();
        let label = filter_name.unwrap_or_else(|| "文件".to_string());
        builder = builder.add_filter(&label, &refs);
    }
    builder.pick_file(move |file| {
        let resolved = file
            .and_then(|f| f.into_path().ok())
            .map(|p| p.to_string_lossy().to_string());
        let _ = tx.send(resolved);
    });
    rx.recv().map_err(|e| format!("文件选择对话框已关闭：{e}"))
}

#[tauri::command]
fn open_external_url(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("仅支持打开 http:// 或 https:// 链接".to_string());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| format!("无法在浏览器中打开链接：{e}"))
}

#[tauri::command]
fn open_in_file_manager(
    app: tauri::AppHandle,
    path: String,
    reveal: Option<bool>,
) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("路径不能为空".to_string());
    }
    if reveal.unwrap_or(false) {
        app.opener()
            .reveal_item_in_dir(trimmed)
            .map_err(|e| format!("无法在文件管理器中定位：{e}"))
    } else {
        app.opener()
            .open_path(trimmed, None::<&str>)
            .map_err(|e| format!("无法打开目录：{e}"))
    }
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle, state: tauri::State<'_, AppState>) {
    if !state.shutting_down.swap(true, Ordering::SeqCst) {
        state.sidecar.prepare_and_stop();
    }
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let resource_dir = app.path().resource_dir().ok();
            let sidecar = SidecarManager::new(resource_dir);
            let _ = sidecar.start(StartMode::Normal);
            app.manage(AppState {
                sidecar,
                shutting_down: Arc::new(AtomicBool::new(false)),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_backend_config,
            resolve_lock_conflict,
            pick_folder,
            pick_file,
            open_external_url,
            open_in_file_manager,
            quit_app,
        ]);

    let app = builder
        .build(tauri::generate_context!())
        .expect("error while building 阅格 Koma desktop application");

    app.run(|app_handle, event| match event {
        RunEvent::WindowEvent {
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } => {
            let state = app_handle.state::<AppState>();
            if !state.shutting_down.swap(true, Ordering::SeqCst) {
                api.prevent_close();
                let sidecar = state.sidecar.clone();
                let handle = app_handle.clone();
                std::thread::spawn(move || {
                    sidecar.prepare_and_stop();
                    handle.exit(0);
                });
            }
        }
        RunEvent::ExitRequested { .. } => {
            let state = app_handle.state::<AppState>();
            if !state.shutting_down.swap(true, Ordering::SeqCst) {
                state.sidecar.prepare_and_stop();
            }
        }
        RunEvent::Exit => {
            let state = app_handle.state::<AppState>();
            if !state.shutting_down.swap(true, Ordering::SeqCst) {
                state.sidecar.prepare_and_stop();
            }
        }
        _ => {}
    });
}
