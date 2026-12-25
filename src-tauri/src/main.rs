#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
#[cfg(all(debug_assertions, feature = "layout-smoke"))]
mod layout_smoke;

use backend::Backend;
use serde_json::Value;
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{
    ipc::Channel, webview::NewWindowResponse, Manager, PhysicalSize, RunEvent, State,
    WebviewWindowBuilder, WindowEvent,
};

struct AppState {
    backend: Backend,
    data_dir: PathBuf,
    closing: AtomicBool,
    finished: AtomicBool,
}

#[tauri::command]
async fn music_request(
    state: State<'_, AppState>,
    channel: String,
    payload: Value,
) -> Result<Value, ()> {
    Ok(state.backend.invoke(channel, payload).await)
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

fn begin_shutdown(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    if state.closing.swap(true, Ordering::AcqRel) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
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
            let light = fs::read(data_dir.join("settings.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .is_some_and(|settings| settings["theme"] == "light");
            let backend = Backend::launch(app.handle(), &data_dir)?;
            let webview_data = data_dir.join("webview");
            app.manage(AppState {
                backend,
                data_dir,
                closing: AtomicBool::new(false),
                finished: AtomicBool::new(false),
            });
            let config = &app.config().app.windows[0];
            let window = WebviewWindowBuilder::from_config(app, config)?
                .data_directory(webview_data)
                .incognito(ephemeral)
                .background_color(if light {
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
            // Apply the configured dimensions to the full window, including the native frame.
            let scale = window.scale_factor()?;
            let inner = window.inner_size()?;
            let outer = window.outer_size()?;
            let frame_width = outer.width.saturating_sub(inner.width);
            let frame_height = outer.height.saturating_sub(inner.height);
            let inside = |width: f64, height: f64| {
                PhysicalSize::new(
                    ((width * scale).round() as u32).saturating_sub(frame_width),
                    ((height * scale).round() as u32).saturating_sub(frame_height),
                )
            };
            window.set_min_size(Some(inside(900.0, 650.0)))?;
            window.set_size(inside(1180.0, 780.0))?;
            window.show()?;
            #[cfg(all(debug_assertions, feature = "layout-smoke"))]
            layout_smoke::start(window);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                begin_shutdown(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("start Tagify");

    app.run(|app, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            if !app.state::<AppState>().finished.load(Ordering::Acquire) {
                api.prevent_exit();
                begin_shutdown(app);
            }
        }
    });
}
