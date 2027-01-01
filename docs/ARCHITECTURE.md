# Architecture

Tagify runs locally in a system WebView. The [Tauri configuration](../src-tauri/tauri.conf.json) packages the frontend, two native sidecars and license resources.

```mermaid
flowchart TD
    UI["Renderer and drafts"] --> Bridge["Tauri bridge"]
    Bridge --> Host["Tauri and Rust"]
    Host -->|JSON pipes| Backend["Node.js music-backend"]
    Backend -->|JSON pipes| Worker["Python metadata-worker"]
    Host --> Store["System credential store"]
    Backend --> Settings["JSON settings"]
    Backend --> Providers["Online services"]
    Worker --> Database["SQLite cache and audit"]
    Worker --> Audio["Source reads and output copies"]
    Worker --> AcoustID["AcoustID lookup"]
```

## Responsibilities

- [Renderer](../src/renderer/) handles the track grid, inspector, activity panels, selection and drafts in HTML, CSS and JavaScript.
- [Bridge](../src/tauri/bridge.js) exposes `window.musicApp` and maps calls and events to Tauri. [Shared code](../src/shared/) defines schemas and constants.
- [Rust host](../src-tauri/src/) owns the window, WebView security, native dialogs, clipboard, file reveal, profile, credential access and backend lifecycle. The native credential store is Apple Keychain or Windows Credential Manager.
- [Node.js backend](../src/main/) validates requests, coordinates jobs, manages the library, settings, provider lookups and output previews, and forwards worker requests.
- [Python worker](../backend/worker.py) uses Mutagen to read and patch tags. [Metadata modules](../backend/metadata/) handle file access, integrity checks and output transactions.

## Metadata flow

Import establishes a selection of source paths. The backend resolves scanned track IDs and requests metadata through the [Python bridge](../src/main/workers/python-bridge.js). The worker returns JSON records and maintains the SQLite scan cache. The frontend keeps edits in memory.

Preview compares draft fields against scanned values. On confirmation, the backend checks the destination and source identity. The worker writes a temporary copy, verifies it and publishes it atomically. Results and progress return through the backend to the UI. See the [safety model](USER_GUIDE.md#safety-model).

## Packaging and tests

[Desktop preparation](../scripts/prepare-desktop.js) stages the frontend and builds both sidecars for the host architecture. It extracts offline Help from the `## Using Tagify` section of [README](../README.md) and release history from [CHANGELOG](../CHANGELOG.md). Keep the heading and the next level-two section boundary intact. [Icons](../src-tauri/icons/) include PNG, ICNS and ICO formats. [Tests](../tests/) cover the renderer, workflows, worker and packaged backend.
