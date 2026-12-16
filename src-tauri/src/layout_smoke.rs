// Compiled only into the explicitly requested debug smoke binary.
use serde_json::{json, Value};
use std::{io, thread};
use tauri::{LogicalSize, WebviewWindow};

#[tauri::command]
pub fn layout_smoke_result(id: u64, result: Value, error: Option<String>) {
    output(json!({ "id": id, "result": result, "error": error }));
}

fn output(message: Value) {
    println!("NATIVE_SMOKE {message}");
}

pub fn start(window: WebviewWindow) {
    if std::env::var_os("MUSIC_METADATA_LAYOUT_SMOKE").is_none() {
        return;
    }
    thread::spawn(move || {
        for line in io::stdin().lines().map_while(Result::ok) {
            let Ok(request) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let id = request["id"].as_u64().unwrap_or_default();
            match request["action"].as_str() {
                Some("eval") => {
                    let Some(script) = request["script"].as_str() else {
                        continue;
                    };
                    let eval = format!(
                        "(async () => {{\n\
                          let result = null; let error = null;\n\
                          try {{ result = (await ({script})) ?? null; }}\n\
                          catch (exception) {{ error = exception.stack || String(exception); }}\n\
                          await window.__TAURI_INTERNALS__.invoke('layout_smoke_result', {{id: {id}, result, error}});\n\
                        }})()"
                    );
                    if let Err(error) = window.eval(eval) {
                        output(json!({ "id": id, "error": error.to_string() }));
                    }
                }
                Some("resize") => {
                    let width = request["width"].as_f64().unwrap_or(1180.0);
                    let height = request["height"].as_f64().unwrap_or(780.0);
                    let result = window.set_size(LogicalSize::new(width, height));
                    output(
                        json!({ "id": id, "error": result.err().map(|error| error.to_string()) }),
                    );
                }
                Some("close") => {
                    let _ = window.close();
                    break;
                }
                _ => {}
            }
        }
    });
}
