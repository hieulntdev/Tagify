# Development

Run commands from the repository root. See [architecture](ARCHITECTURE.md) for the source layout and [native builds](BUILD.md) for verified inputs.

## Setup

Install standalone Node.js 26.15.1 with npm, native Python 3.12, and Rust 1.94 or later. The locked Tauri dependency graph requires Rust 1.94. Verified packaging uses the exact Rust toolchain in `scripts/build-inputs.lock.json`. Use Xcode Command Line Tools on macOS. On Windows, install the Visual Studio C++ build tools, Windows SDK, and Microsoft Edge WebView2. See [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

On macOS, use a portable Python 3.12 build targeting macOS 13.5 or earlier, such as [Python Build Standalone](https://docs.astral.sh/python-build-standalone/). The build checks the architecture and deployment target of the Python library that will be embedded in the worker. From the Tauri repository:

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements-build.txt
npm ci
npm start
```

On Windows PowerShell:

```powershell
py -3.12 -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements-build.txt
npm ci
npm start
```

No development web server is required. The Tauri development command prepares the frontend and sidecars. Development and packaged builds share the Tagify profile. Use a separate profile for tests.

## Profiles

Tagify uses `~/Library/Application Support/com.tagify.tauri` on macOS and `%APPDATA%\com.tagify.tauri` on Windows. Data in the previous `com.musicmetadataeditor.tauri` profile stays there. Tagify stores optional Discogs and AcoustID credentials in Apple Keychain or Windows Credential Manager. Legacy credentials in the active profile are removed from Settings after the system store returns matching values. An interrupted migration retries on the next Settings load. If Keychain prompts after an ad-hoc rebuild, authorize the current Tagify application to continue using the credential. Output Folder and pending drafts remain session state.

An existing profile can provide initial column widths through its `import-column-widths.json` file. Tagify uses those widths when the WebView has no saved widths.

For local launch tests, use a dedicated profile outside `build/`. Set `MUSIC_METADATA_WEBVIEW_EPHEMERAL=1` and pass the absolute test profile path in `MUSIC_METADATA_DATA_DIR`. Tauri honors this override only in ephemeral mode.

To test native credentials in an ephemeral profile, also set `MUSIC_METADATA_CREDENTIAL_TEST_NAMESPACE` to a unique 32-character hexadecimal value and reuse it only for restarts of that test. Ephemeral runs without an identifier cannot write to the credential store. Use synthetic values and remove only items created by the test.

## Tests

```sh
npm test
npm run test:python
npm run tauri -- build --debug --no-bundle --features layout-smoke --config src-tauri/tauri.smoke.conf.json
npm run test:packaged
npm run test:layout
```

The packaged backend test requires `ffmpeg` and `ffprobe` and runs after preparing the desktop executables. It verifies Unicode metadata, artwork, audio integrity, Output, batch events, and persistence with temporary data. The layout test runs the existing browser-side checks in a real native WebView using a dedicated debug build.

For a packaged macOS app, set `MUSIC_METADATA_BUNDLE_DIR` to the absolute `Tagify.app/Contents/MacOS` path before running `npm run test:packaged`. For Windows, use the absolute `src-tauri/target/release/` path containing both `.exe` sidecars.

## Source checkout

Keep internal reports, test evidence, runtime profiles and build records local. Exclude them from Git, Actions uploads and release assets. Retain regression fixtures, [third-party licenses](../THIRD_PARTY_LICENSES/NOTICES.txt) and the component inventory (`THIRD_PARTY_COMPONENTS.json`) with the source.

Keep source, `tests/`, manifests, lockfiles, app icons, and build scripts in Git. `.gitignore` excludes installed dependencies, generated frontend files, native build output, test and release packages, and local profiles. `.desktop-build/` is the working directory for sidecar bundling. If a portable Python installation lives there, recreate `.venv` after cleaning that installation.

See [contributing](../CONTRIBUTING.md) and [troubleshooting](TROUBLESHOOTING.md).
