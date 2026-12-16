fn main() {
    const COMMANDS: &[&str] = &["music_request", "music_events", "initial_column_widths"];
    const SMOKE_COMMANDS: &[&str] = &[
        "music_request",
        "music_events",
        "initial_column_widths",
        "layout_smoke_result",
    ];
    let commands = if std::env::var_os("CARGO_FEATURE_LAYOUT_SMOKE").is_some() {
        SMOKE_COMMANDS
    } else {
        COMMANDS
    };
    let attributes = tauri_build::Attributes::new()
        .app_manifest(tauri_build::AppManifest::new().commands(commands));
    tauri_build::try_build(attributes).expect("prepare Tauri application");
}
