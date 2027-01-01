fn main() {
    println!("cargo:rerun-if-env-changed=TAGIFY_LINK_MAP");
    if let Some(map) = std::env::var_os("TAGIFY_LINK_MAP") {
        let path = std::path::PathBuf::from(map);
        assert!(path.is_absolute(), "Expected an absolute linker map path");
        println!("cargo:rustc-link-arg-bin=tagify=-Wl,-map,{}", path.display());
    }
    for key in ["MUSIC_METADATA_BUILD_CATEGORY", "MUSIC_METADATA_VERIFY_BUILD_INPUTS",
                "MUSIC_METADATA_CPYTHON_ARCHIVE", "TAURI_CONFIG"] {
        println!("cargo:rerun-if-env-changed={key}");
    }
    let category = std::env::var("MUSIC_METADATA_BUILD_CATEGORY").unwrap_or_default();
    if std::env::var("PROFILE").unwrap() == "release" || matches!(category.as_str(), "security-test" | "release") {
        let target = std::env::var("TARGET").unwrap();
        for path in ["../scripts", "../package.json", "../package-lock.json", "../requirements.txt",
                     "../requirements-build.txt", "Cargo.lock", "Cargo.toml", "tauri.conf.json",
                     "tauri.macos.release.conf.json", "binaries"] {
            println!("cargo:rerun-if-changed={path}");
        }
        println!("cargo:rerun-if-changed=../.desktop-build/provenance-{target}.json");
        let verification = std::process::Command::new("node")
            .args(["../scripts/verify-build-inputs.js", &target])
            .env_remove("TAURI_ENV_DEBUG")
            .output().expect("verify Tagify build inputs");
        assert!(verification.status.success(), "Build input verification failed: {}",
            String::from_utf8_lossy(&verification.stderr));
        let digest = String::from_utf8(verification.stdout).unwrap();
        println!("cargo:rustc-env=TAGIFY_PROVENANCE_SHA256={}", digest.trim());
    }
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
