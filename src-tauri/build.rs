fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let object = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap())
            .join("macos_quit.o");
        let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
            "aarch64" => "arm64",
            "x86_64" => "x86_64",
            _ => panic!("Unsupported macOS architecture"),
        };
        let status = std::process::Command::new("xcrun")
            .args([
                "clang", "-arch", arch, "-mmacosx-version-min=13.5", "-c", "src/macos_quit.m", "-o",
            ])
            .arg(&object)
            .status()
            .expect("compile AppKit quit handler");
        assert!(status.success(), "AppKit quit handler failed to compile");
        println!("cargo:rerun-if-changed=src/macos_quit.m");
        println!("cargo:rustc-link-arg={}", object.display());
        println!("cargo:rustc-link-lib=framework=AppKit");
    }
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
