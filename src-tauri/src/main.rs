#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod geometry;
#[cfg(all(debug_assertions, feature = "layout-smoke"))]
mod layout_smoke;

use backend::Backend;
use serde_json::{json, Value};
use tauri_plugin_opener::OpenerExt;
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{
    ipc::Channel, webview::NewWindowResponse, Manager, RunEvent, State, Theme,
    WebviewWindowBuilder, WindowEvent,
};

struct AppState {
    backend: Backend,
    data_dir: PathBuf,
    geometry: geometry::WindowGeometry,
    deciding: AtomicBool,
    closing: AtomicBool,
    finished: AtomicBool,
}

fn native_result(ok: bool, message: &str) -> Value {
    if ok {
        json!({"ok": true})
    } else {
        json!({"ok": false, "error": {"message": message}})
    }
}

#[tauri::command]
async fn music_request(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    channel: String,
    payload: Value,
) -> Result<Value, ()> {
    if state.closing.load(Ordering::Acquire) {
        return Err(());
    }
    if channel == "app:set-theme" {
        let theme = match payload.as_str() {
            Some("light") => Some(Theme::Light),
            Some("dark") => Some(Theme::Dark),
            Some("system") => None,
            _ => return Err(()),
        };
        let window = app.get_webview_window("main").ok_or(())?;
        return Ok(native_result(
            window.set_theme(theme).is_ok(),
            "Could not update the native window theme.",
        ));
    }
    if channel == "app:open-data-directory" {
        let path = state.data_dir.to_str().filter(|_| state.data_dir.is_dir());
        let opened = path.is_some_and(|path| app.opener().open_path(path, None::<&str>).is_ok());
        return Ok(native_result(opened, "Could not open the application data directory."));
    }
    if channel == "app:open-repository" {
        let result = app.opener().open_url(env!("CARGO_PKG_REPOSITORY"), None::<&str>);
        return Ok(native_result(result.is_ok(), "Could not open the GitHub repository."));
    }
    if channel == "app:quit-after-save" {
        request_close(&app);
        return Ok(json!({"ok": true}));
    }
    if channel == "app:close-response" {
        if state.deciding.load(Ordering::Acquire) && payload == true {
            let result = state.backend
                .invoke("app:can-close".into(), json!({"commit": true}))
                .await;
            if result["result"]["writing"] == true {
                state.deciding.store(false, Ordering::Release);
                return Ok(native_result(false, "Wait for the current write to finish before quitting."));
            }
            if result["ok"] == true || result["error"]["code"] == "WORKER_UNAVAILABLE" {
                begin_shutdown(&app);
            }
        }
        state.deciding.store(false, Ordering::Release);
        return Ok(json!({"ok": true}));
    }
    if channel == "app:can-close" && !payload.is_null() {
        return Err(());
    }
    let status = channel == "app:status";
    let diagnostics = channel == "app:diagnostics";
    let mut response = state.backend.invoke(channel, payload).await;
    if diagnostics && response["ok"] == true {
        response["result"]["dataDir"] = json!(state.data_dir.to_string_lossy());
    }
    if status && response["ok"] == true {
        response["result"]["application"]["name"] = json!(app.config().product_name);
        response["result"]["application"]["identifier"] = json!(app.config().identifier);
        response["result"]["application"]["runtime"] = json!(tauri::VERSION);
    }
    Ok(response)
}

#[tauri::command]
fn music_events(state: State<'_, AppState>, events: Channel<Value>) {
    state.backend.set_event_channel(events);
}

#[tauri::command]
fn initial_column_widths(state: State<'_, AppState>) -> Option<Value> {
    let bytes = fs::read(state.data_dir.join("import-column-widths.json")).ok()?;
    serde_json::from_slice(&bytes).ok()
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{request_close, AppState};
    use std::sync::{atomic::Ordering, OnceLock};
    use tauri::{AppHandle, Manager};

    static APP: OnceLock<AppHandle> = OnceLock::new();

    extern "C" {
        fn tagify_install_quit_handler() -> bool;
    }

    pub fn install(app: &AppHandle) -> Result<(), &'static str> {
        APP.set(app.clone()).map_err(|_| "Duplicate quit handler")?;
        // Setup runs on the main thread after Tao installs its AppKit delegate.
        if unsafe { tagify_install_quit_handler() } {
            Ok(())
        } else {
            Err("Could not install the AppKit quit handler")
        }
    }

    #[no_mangle]
    extern "C" fn tagify_request_quit() -> bool {
        let Some(app) = APP.get() else {
            return false;
        };
        if app.state::<AppState>().finished.load(Ordering::Acquire) {
            return true;
        }
        request_close(app);
        false
    }
}

fn request_close(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    if state.closing.load(Ordering::Acquire) || state.deciding.swap(true, Ordering::AcqRel) {
        return;
    }
    // Before the bridge subscribes the editor cannot yet accept changes.
    if !state.backend.request_close() {
        begin_shutdown(app);
    }
}

fn begin_shutdown(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    if state.closing.swap(true, Ordering::AcqRel) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        state.geometry.save(&window, &state.data_dir);
        let _ = window.hide();
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.backend.shutdown();
        state.finished.store(true, Ordering::Release);
        app.exit(0);
    });
}

fn data_dir(app: &tauri::AppHandle, ephemeral: bool) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if !ephemeral {
        return Ok(app.path().app_data_dir()?);
    }
    if let Some(overridden) = std::env::var_os("MUSIC_METADATA_DATA_DIR") {
        let path = PathBuf::from(overridden);
        if !path.is_absolute() {
            return Err("MUSIC_METADATA_DATA_DIR must be absolute".into());
        }
        return Ok(path);
    }
    Err("An ephemeral WebView requires a separate MUSIC_METADATA_DATA_DIR".into())
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![
            music_request,
            music_events,
            initial_column_widths,
            #[cfg(all(debug_assertions, feature = "layout-smoke"))]
            layout_smoke::layout_smoke_result
        ])
        .setup(|app| {
            let ephemeral = std::env::var_os("MUSIC_METADATA_WEBVIEW_EPHEMERAL")
                .is_some_and(|flag| flag == "1");
            let data_dir = data_dir(app.handle(), ephemeral)?;
            let theme = fs::read(data_dir.join("settings.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .map(|settings| match settings["theme"].as_str() {
                    Some("light") => Some(Theme::Light),
                    Some("system") => None,
                    _ => Some(Theme::Dark),
                })
                .unwrap_or(Some(Theme::Dark));
            let backend = Backend::launch(app.handle(), &data_dir)?;
            let webview_data = data_dir.join("webview");
            app.manage(AppState {
                backend,
                geometry: geometry::WindowGeometry::default(),
                data_dir,
                deciding: AtomicBool::new(false),
                closing: AtomicBool::new(false),
                finished: AtomicBool::new(false),
            });
            #[cfg(target_os = "macos")]
            macos::install(app.handle())?;
            let config = &app.config().app.windows[0];
            let window = WebviewWindowBuilder::from_config(app, config)?
                .data_directory(webview_data)
                .incognito(ephemeral)
                .theme(theme)
                .background_color(if theme == Some(Theme::Light) {
                    (245, 245, 247, 255).into()
                } else {
                    (29, 29, 31, 255).into()
                })
                .on_navigation(|url| {
                    let local = matches!(
                        (url.scheme(), url.host_str()),
                        ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
                    );
                    local && matches!(url.path(), "/" | "/index.html") && url.port().is_none()
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            let state = app.state::<AppState>();
            state.geometry.restore(&window, &state.data_dir, config)?;
            window.show()?;
            #[cfg(all(debug_assertions, feature = "layout-smoke"))]
            layout_smoke::start(window);
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_)) {
                if let Some(webview) = window.app_handle().get_webview_window("main") {
                    window.state::<AppState>().geometry.capture(&webview);
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                request_close(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("start Tagify");

    app.run(|app, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            if !app.state::<AppState>().finished.load(Ordering::Acquire) {
                api.prevent_exit();
                request_close(app);
            }
        }
    });
}
