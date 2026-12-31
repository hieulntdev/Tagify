use crate::credentials::Credentials;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{async_runtime::channel, ipc::Channel, AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, FilePath, MessageDialogButtons};
use tauri_plugin_opener::OpenerExt;

type Reply = tauri::async_runtime::Sender<Value>;
type InFlight = Arc<Mutex<HashMap<u64, Reply>>>;

#[derive(Clone)]
struct Transport {
    input: Arc<Mutex<Option<ChildStdin>>>,
    pending: InFlight,
    events: Arc<Mutex<Option<Channel<Value>>>>,
}

pub struct Backend {
    transport: Transport,
    next_id: AtomicU64,
    child: Mutex<Child>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Message {
    Result {
        id: u64,
        payload: Value,
    },
    Event {
        channel: String,
        payload: Value,
    },
    Native {
        id: u64,
        action: String,
        payload: Value,
    },
}

fn unavailable() -> Value {
    json!({ "ok": false, "error": {
        "code": "WORKER_UNAVAILABLE", "message": "The metadata backend is unavailable."
    }})
}

impl Transport {
    fn write(&self, message: &Value) -> std::io::Result<()> {
        let mut input = self.input.lock().unwrap();
        let input = input.as_mut().ok_or(std::io::ErrorKind::BrokenPipe)?;
        writeln!(input, "{message}")
    }

    fn reply_native(&self, id: u64, result: Result<Value, String>) {
        let message = match result {
            Ok(payload) => json!({ "kind": "native-result", "id": id, "payload": payload }),
            Err(error) => json!({ "kind": "native-result", "id": id, "error": error }),
        };
        let _ = self.write(&message);
    }

    fn close(&self) {
        self.input.lock().unwrap().take();
        for (_, reply) in self.pending.lock().unwrap().drain() {
            let _ = reply.try_send(unavailable());
        }
    }
}

impl Backend {
    pub fn launch(app: &AppHandle, data_dir: &Path, ephemeral: bool) -> Result<Self, Box<dyn std::error::Error>> {
        let executable = app.path().resolve_external_bin("music-backend")?;
        let worker = app.path().resolve_external_bin("metadata-worker")?;
        let mut command = Command::new(executable);
        command
            .env("MUSIC_METADATA_DATA_DIR", data_dir)
            .env("MUSIC_METADATA_WORKER_EXECUTABLE", worker)
            .env(
                "MUSIC_METADATA_APP_VERSION",
                app.package_info().version.to_string(),
            )
            .env_remove("NODE_OPTIONS")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command.spawn()?;
        let output = child.stdout.take().unwrap();
        let transport = Transport {
            input: Arc::new(Mutex::new(child.stdin.take())),
            pending: Arc::default(),
            events: Arc::default(),
        };
        let reader = transport.clone();
        let (credential_requests, requests) = mpsc::channel::<(u64, Value)>();
        let credential_transport = transport.clone();
        let test_namespace = std::env::var("MUSIC_METADATA_CREDENTIAL_TEST_NAMESPACE").ok();
        let mut credentials = Credentials::new(
            &app.config().identifier, data_dir.to_owned(), ephemeral, test_namespace.as_deref(),
        );
        // Keychain may display an authorization prompt. Keep the window and
        // the sidecar reader responsive while the OS resolves that request.
        thread::spawn(move || {
            for (id, payload) in requests {
                credential_transport.reply_native(id, Ok(credentials.request(payload)));
            }
        });
        let app = app.clone();
        thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                let Ok(message) = serde_json::from_str::<Message>(&line) else {
                    continue;
                };
                match message {
                    Message::Result { id, payload } => {
                        if let Some(reply) = reader.pending.lock().unwrap().remove(&id) {
                            let _ = reply.try_send(payload);
                        }
                    }
                    Message::Event { channel, payload } => {
                        if let Some(events) = &*reader.events.lock().unwrap() {
                            let _ = events.send(json!({ "channel": channel, "payload": payload }));
                        }
                    }
                    Message::Native {
                        id,
                        action,
                        payload,
                    } => {
                        if action == "credential-store" {
                            if credential_requests.send((id, payload)).is_err() {
                                reader.reply_native(id, Err("Credential storage unavailable.".into()));
                            }
                            continue;
                        }
                        let transport = reader.clone();
                        let host = app.clone();
                        if app.run_on_main_thread(move || {
                            handle_native(&host, transport, id, &action, payload);
                        }).is_err() {
                            reader.reply_native(id, Err("Native operation unavailable.".to_string()));
                        }
                    }
                }
            }
            reader.close();
        });
        Ok(Self {
            transport,
            next_id: AtomicU64::new(1),
            child: Mutex::new(child),
        })
    }

    pub async fn invoke(&self, channel_name: String, payload: Value) -> Value {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (send, mut receive) = channel(1);
        self.transport.pending.lock().unwrap().insert(id, send);
        let message =
            json!({ "kind": "invoke", "id": id, "channel": channel_name, "payload": payload });
        let transport = self.transport.clone();
        let written = tauri::async_runtime::spawn_blocking(move || transport.write(&message)).await;
        if !matches!(written, Ok(Ok(()))) {
            self.transport.pending.lock().unwrap().remove(&id);
            return unavailable();
        }
        receive.recv().await.unwrap_or_else(unavailable)
    }

    pub fn request_close(&self) -> bool {
        self.transport.events.lock().unwrap().as_ref().is_some_and(|events| {
            events.send(json!({ "channel": "app:close-requested", "payload": null })).is_ok()
        })
    }

    pub fn set_event_channel(&self, events: Channel<Value>) {
        *self.transport.events.lock().unwrap() = Some(events);
    }

    pub fn shutdown(&self) {
        // EOF starts the backend's existing cancel/wait/worker shutdown sequence.
        self.transport.close();
        let mut child = self.child.lock().unwrap();
        let deadline = Instant::now() + Duration::from_secs(8);
        while matches!(child.try_wait(), Ok(None)) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(25));
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn paths_result(paths: Vec<FilePath>) -> Value {
    let file_paths: Vec<_> = paths
        .into_iter()
        .filter_map(|path| path.into_path().ok())
        .collect();
    json!({ "canceled": file_paths.is_empty(), "filePaths": file_paths })
}

fn handle_native(app: &AppHandle, transport: Transport, id: u64, action: &str, payload: Value) {
    if action == "reveal-file" {
        let result = payload
            .as_str()
            .ok_or_else(|| "Missing file path.".to_string())
            .and_then(|path| {
                app.opener()
                    .reveal_item_in_dir(path)
                    .map_err(|_| "The selected file could not be revealed.".to_string())
            });
        transport.reply_native(id, result.map(|()| Value::Null));
        return;
    }

    let Some(window) = app.get_webview_window("main") else {
        transport.reply_native(id, Err("The editor window is unavailable.".into()));
        return;
    };
    let dialog = app.dialog();
    let picker = dialog.file().set_parent(&window);
    let single = {
        let transport = transport.clone();
        move |path: Option<FilePath>| {
            transport.reply_native(id, Ok(paths_result(path.into_iter().collect())))
        }
    };
    match action {
        "pick-output" => {
            let picker = picker
                .set_title("Choose Output Folder")
                .set_can_create_directories(true);
            let picker = match payload.as_str() {
                Some(path) => picker.set_directory(path),
                None => picker,
            };
            picker.pick_folder(single);
        }
        "pick-folder" => picker
            .set_title("Import music folder")
            .set_can_create_directories(true)
            .pick_folder(single),
        "pick-artwork" => picker
            .set_title("Choose cover artwork")
            .add_filter("Images", &["jpg", "jpeg", "png"])
            .pick_file(single),
        "pick-files" => {
            let extensions: Vec<&str> = payload
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            picker
                .set_title("Import audio files")
                .add_filter("Audio files", &extensions)
                .pick_files(move |paths| {
                    transport.reply_native(id, Ok(paths_result(paths.unwrap_or_default())));
                });
        }
        "confirm-fpcalc" => {
            let path = payload.as_str().unwrap_or_default();
            dialog
                .message(format!("Allow this Chromaprint executable?\n\n{path}"))
                .buttons(MessageDialogButtons::OkCancel)
                .parent(&window)
                .show(move |accepted| transport.reply_native(id, Ok(Value::Bool(accepted))));
        }
        _ => transport.reply_native(id, Err("Unknown native request.".into())),
    }
}
