# Tagify

A local-first Tauri v2 desktop utility for reviewing and editing audio metadata. It uses the system WebView, an HTML/CSS/JavaScript frontend, and a Python/Mutagen worker. MusicBrainz, iTunes, Deezer, optional Discogs, and AcoustID fingerprint results are suggestion sources only. Changes reach audio files only through the explicit Preview & Save flow.

Tagify is a free community open source project. [GitHub Releases](https://github.com/hieulntdev/Tagify/releases) is the only official desktop distribution channel. See [contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md).

- `src/renderer` contains the UI and browser state.
- `src/tauri/bridge.js` connects `window.musicApp` to Tauri commands and events.
- `src-tauri` owns the window, WebView security, native dialogs, clipboard, Finder/Explorer reveal, backend lifecycle, and installer configuration.
- `src/main` and `backend` build into the `music-backend` and `metadata-worker` sidecars. They run workflows and process metadata over JSON pipes.
- `scripts/prepare-desktop.js` stages the frontend and builds both sidecars for the host architecture.
- `src-tauri/icons` contains the Tagify app icon in PNG, ICNS, and ICO formats.

## Tagify 1.5.0 for Apple Silicon

The macOS ARM64 app uses ad-hoc signing. It has no Apple Developer ID signature or Apple notarization. Gatekeeper rejected the local assessment and may block the first launch after a GitHub download. Keep macOS security controls enabled.

Live Auto Match with production providers is **NOT_TESTED**. Tests used mock responses and confirmed that the installed app skips searches for tracks with complete metadata. Live provider responses and rate limits remain unverified.

## Using Tagify

### Getting started and importing music

Use Import files or Import folder to scan audio. Settings → Library controls recursive scans and the replacement prompt. Replacing a library discards pending drafts. Search the library or use the list and status filters to narrow results.

### Editing metadata and artwork

Open a track to edit fields in the inspector. Check multiple tracks and use Batch Edit to apply changes to selected fields. In Artwork, replace or remove the cover. These changes stay in the session until you save them.

### Auto Match and lyrics

Check tracks and open Auto Match. Manual Match Review lets you select candidates and fields. Auto Apply Best Match stages eligible suggestions. Check Jobs, Logs and Issues for results. In Lyrics, edit Plain and Synced text separately or search LRCLIB. Review ambiguous results and correct invalid timestamps before saving.

### Output Folder, Preview & Save and Rename

Choose an Output Folder outside the imported folders. Choose it again after restarting. Preview & Save reviews edits for checked tracks, or the active track when none are checked. Confirm Save writes verified copies. Rename previews a filename template for checked tracks and creates separate copies. Existing files and sources are protected. WAV metadata is read-only.

### Providers and troubleshooting

MusicBrainz, iTunes, Deezer and LRCLIB require network access. Configure optional Discogs and AcoustID credentials in Settings → Providers & fingerprinting. Fingerprinting also needs Chromaprint fpcalc. If detection fails, enter its executable path and confirm it. For unavailable workers, check Diagnostics. If settings cannot be read, check permissions and the JSON file in the application data directory.

### Keyboard shortcuts

Press Ctrl or ⌘ K to open Commands and Enter to run the first available result. Shift+F10 opens a track menu. Use arrows, Home and End to navigate and Escape to close. Use Ctrl or ⌘ click and Shift-click to select tracks.

### Application settings

Settings → Application offers Light, Dark and System themes. Restore Default Settings resets preferences while retaining credentials and fpcalc. Clear Cache removes reusable artwork thumbnails, provider lookups and the SQLite scan cache. Diagnostics previews local status and lets you copy a filtered summary. About shows the running version and offline release history.

## Auto Match

- Check tracks with the checkboxes, Cmd/Ctrl-click, or Shift-click, then open **Auto Match**.
- **Manual Match Review** supports 1–50 tracks. Choose candidates and fields individually, then use **Apply Current to Draft** or **Apply Reviewed to Draft**.
- **Auto Apply Best Match** supports 1–500 checked tracks. It checks track identity and version, then ranks eligible candidates by valid field count, latest release date, Match Score, and stable candidate identity. Jobs shows the counts, Logs shows the winner and applied fields, and Issues records tracks that need attention. Edits made during the batch take priority for that track.
- Searches run asynchronously with bounded concurrency. Provider timeouts, rate limits, and unavailable credentials are isolated per provider and per track.
- **Metadata Match Review** keeps a separate Pending, Searching, Matched, No Match, Skip, Failed, or Cancelled state for every track. Candidates retain their source provenance and are scored on a 0–100 application match scale.
- Both modes skip searches for tracks with Title, Artist, Album and Year in the source metadata. Candidates must match at least two of Title, Artist, Album, Year, Genre and Track number. Vietnamese names can match across accented and unaccented spellings.
- After a match job finishes, **All tracks** shows only tracks marked **No Match Found**. Check **Show all imported tracks** to see the entire library.
- Both modes update in-memory drafts. Use **Preview & Save** and a safe Output Folder to create verified copies, up to 50 checked tracks at a time.
- MusicBrainz, iTunes, and Deezer metadata search work without credentials. Discogs is reported as unavailable until a token is saved in Settings. AcoustID remains an explicit fingerprint action and requires its own key plus Chromaprint.

## Lyrics (LRCLIB)

- The Lyrics tab sits between Artwork and Technical. It reads embedded Plain/Synced lyrics, keeps edits as per-file drafts, validates LRC timestamps without rewriting them, and searches LRCLIB manually or after reviewed metadata is applied.
- Lookup uses precise `/api/get`, structured `/api/search`, then keyword/filename fallbacks. Ambiguous versions, close scores, and filename guesses require review; existing lyrics are preserved by default.
- Plain and Synced lyrics remain separate drafts and round-trip independently. For Navidrome compatibility, raw timestamped LRC is embedded in the field its scanner actually reads: `USLT` for MP3/AIFF, `LYRICS` for FLAC/Ogg/Opus, and `©lyr` for M4A/MP4. When both forms exist, the synced value is stored first and the plain value uses a second `USLT`, `UNSYNCEDLYRICS`, or `©lyr` value. Vorbis-family files also retain `SYNCEDLYRICS` as a compatibility mirror for other readers.
- **Export External LRC** is an optional Settings choice. It writes a UTF-8 `.lrc` beside the new Output copy with the exact same basename, never beside the source and never over an existing sidecar. Current Navidrome versions prefer sidecars by default through `LyricsPriority`; set the priority deliberately if embedded and external lyrics differ.
- LRCLIB lookup is read-only. It is serialized with a delay, honors `Retry-After`, supports cancellation, and never publishes lyrics back to the service. Lyrics may be copyrighted; users are responsible for lawful use.

### Chromaprint / fingerprint matching

Chromaprint creates the fingerprint locally; AcoustID uses that fingerprint to
identify MusicBrainz recordings. On macOS, install Chromaprint with Homebrew:

```sh
brew install chromaprint
which fpcalc
fpcalc -version
```

The app looks for `fpcalc` in this order: the executable path saved in Settings,
`FPCALC_PATH` or `CHROMAPRINT_FPCALC`, the backend process `PATH`, and common
system locations (including `/opt/homebrew/bin/fpcalc` and
`/usr/local/bin/fpcalc` on macOS). If automatic detection fails, enter the full
executable path in Settings. An AcoustID API key must also be saved in Settings;
the app checks for it before running `fpcalc` and never includes it in logs. Confirm the native prompt when you enter a new executable path.

## Development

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

The desktop build installs the SHA-256-locked Python wheels into a fresh build environment. To build offline, populate a wheel directory with `python -m pip download --require-hashes --only-binary=:all: -r requirements-build.txt -d <directory>` on the target and set `MUSIC_METADATA_PYTHON_WHEELHOUSE` to its absolute path. Build provenance is recorded at `.desktop-build/provenance-<target>.json`.

For macOS ARM64 Security Verification TEST and RELEASE, set `MUSIC_METADATA_BUILD_CATEGORY` to `security-test` or `release`. Set `MUSIC_METADATA_NODE_ARCHIVE` and `MUSIC_METADATA_CPYTHON_ARCHIVE` to the absolute paths of the locked archives. Use the matching standalone Node executable for npm and SEA. The build checks the archives, executables, Python library, Rust tools, manifests and installed wheels against `scripts/build-inputs.lock.json`. Cargo and the bundle hook check the provenance and sidecar digests again. Update the reviewed manifest digests when changing pinned inputs or release metadata.

Packaging defaults to verified inputs. For an ordinary personal TEST with the default Tauri configuration, set `MUSIC_METADATA_BUILD_CATEGORY=test` for that command. The report records `local-test` when using local inputs. Development preparation can record `local-development`. The legacy flag `MUSIC_METADATA_VERIFY_BUILD_INPUTS=1` still requires verification. A release configuration or security build requires the verified policy even when that flag is unset. Targets without an input lock can run local tests only.

If your macOS Node distribution links Homebrew libraries, set `MUSIC_METADATA_SEA_NODE` to the official Node executable of the same version and architecture. This produces the standalone backend. No development web server is required. Development and packaged builds share the Tagify profile. Use a separate test profile for isolated testing.

## Build and distribution

Build on the target operating system and architecture so that Tagify and both sidecars use the same architecture.

| Native target | Verification filesystem | Installer | Status |
| --- | --- | --- | --- |
| macOS arm64 (Apple Silicon) | APFS | DMG containing `Tagify.app` | First target, pending license and runtime checks |
| Windows x64 | NTFS | NSIS `*-setup.exe` | Deferred |
| macOS x64 (Intel) | APFS | DMG containing `Tagify.app` | Deferred |

The strict input lock and artifact verifier currently cover macOS ARM64. Both x64 targets need native inputs, a reviewed target lock and matching verification before release packaging. The commands below describe the intended bundles.

### Test builds

Set `MUSIC_METADATA_BUILD_CATEGORY=test` for an ordinary personal test.

```sh
# macOS, from the native architecture
npm run build -- --bundles app,dmg -- --locked
# Windows x64, in PowerShell
npm run build -- --bundles nsis -- --locked
```

Tauri creates packages under `src-tauri/target/release/bundle`. The default macOS configuration uses ad-hoc signing for local tests. Place verified test packages in `build/test/<os>/<arch>/<version>/` and retain the original bundle names.

The packages ship both backend executables. Verify macOS 13.5 or later with WKWebView and Windows 10/11 with Evergreen WebView2 on the corresponding native targets. Check the NSIS installer’s WebView2 bootstrapper when the runtime is missing. `fpcalc` remains optional.

### Release versioning

Tagify uses [Semantic Versioning 2.0.0](https://semver.org/spec/v2.0.0.html). Keep the current version during development and test builds. Record pending changes under `Unreleased` in CHANGELOG.md.

For a new release, compare all changes with the latest published release. Increment MAJOR for incompatible changes, MINOR for compatible features or substantial improvements, or PATCH for compatible fixes and maintenance. Use the highest applicable increment and reset the components to its right to zero. Keep the same target on retries. See [AGENTS.md](AGENTS.md) for the version checks and release workflow.

### Community release

1. **Open source preparation.** Confirm rights for the code, assets, dependencies and vendor sources. Review previous distributions and retain third-party terms. Check current runtime advisories and refresh the [input lock](scripts/build-inputs.lock.json) with verified inputs. See the [Node build instructions](#node-runtime) for the OpenSSL fix.
2. **Build release.** Use the native Apple Silicon Mac with APFS, the locked archives and a fresh absolute `CARGO_TARGET_DIR` under `build/release/.staging/`. Set `MUSIC_METADATA_BUILD_CATEGORY=release` and run the command below. The default Tauri configuration uses ad-hoc signing for macOS ARM64. The DMG has no Developer ID signature and is not notarized. Gatekeeper may block installation. Keep macOS security controls enabled.
3. **Basic release test.** Copy the app, DMG and matching `.desktop-build/artifact-aarch64-apple-darwin.json` as `provenance.json` to a staging directory. Run `node scripts/verify-artifact.js <directory>` before and after copying to `build/release/macos/arm64/<version>/`. Install from that DMG and test startup, both sidecars, metadata, artwork, lyrics, Auto Match, settings, cache, credentials, upgrade, recovery and data integrity using isolated test data. Reuse prior results for unaffected areas.
4. **GitHub release.** Review the source diff and obtain owner approval for the exact public source before committing, pushing and tagging. Prepare release notes and the matching corresponding source, build instructions, vendor sources, patches, licenses, notices and candidate SBOM. Verify the hashes and attach the tested DMG and matching assets to a draft. Wait for owner approval of the final hashes before publication.

```sh
APPLE_SIGNING_IDENTITY=- npm run build -- --bundles app,dmg -- --locked
```

The [manual workflow](.github/workflows/native-release.yml) is optional. It requires the approved commit in both `TAGIFY_SOURCE_APPROVED_SHA` and `TAGIFY_WAVE1_BUILD_SHA`, a protected `tagify-wave-1` environment and a native `tagify-release` runner. It verifies the build locally with read-only repository access.

Before a release build, stage the reviewed project files. Prepare a directory containing the reviewed `vendor/` sources and a CycloneDX 1.6 inventory for the target. Include the normal Cargo graph, Node and V8 vendors, Node's Rust crates, Rust std, Python, native codecs, assets and system dependencies. Record the evidence and notice sections for each component. For the eight Apple SDK binding crates, use the pinned Cargo.lock entries and fetch the sources with Cargo.

Use absolute paths. Create a fresh source snapshot outside the checkout and set the reviewed inventory and vendor manifest hashes before invoking the release build.

```sh
node scripts/release-evidence.js "$vendor_root" "$TAGIFY_RELEASE_SOURCE"
export TAGIFY_RELEASE_SOURCE TAGIFY_RELEASE_INVENTORY
export TAGIFY_RELEASE_INVENTORY_SHA256 TAGIFY_VENDOR_MANIFEST_SHA256
```

The vendor manifest hash covers the lines containing `  vendor/` in the snapshot's SHA256SUMS, including their line endings. The build checks source files, locked inputs, component coverage and notices. It writes the corresponding source archive, linker map, compiled library evidence and installer SBOM under `CARGO_TARGET_DIR`. Keep the raw map and local build records private. The inventory includes possible static inputs and build tools. Thin LTO can inline or discard code, so the inventory records uncertainty about final symbol inclusion.

Retain the locked Node executable, staging directory, sidecars and provenance. Set `TAGIFY_CORRESPONDING_SOURCE_SHA256` and `TAGIFY_SBOM_SHA256` to the reviewed output hashes. Use the archive and SBOM from that build and a fresh asset directory outside the checkout.

```sh
node scripts/prepare-release-assets.js "$candidate" "$CARGO_TARGET_DIR/corresponding-source.tar.gz" "$CARGO_TARGET_DIR/THIRD_PARTY_COMPONENTS.json" "$assets"
```

### Node runtime

The macOS ARM64 release uses a local build of Node 26.15.1 with the upstream [OpenSSL fix](https://github.com/openssl/openssl/commit/7b8b76968ed09e0d9b9e4a920f269c4b639953f9) for CVE-2026-120664. The source patch leaves the OpenSSL version string at 3.5.10. The release lock identifies the exact patched executable and archive. The unmodified Node distribution is unsuitable for release.

To rebuild the runtime, start in a fresh directory with Python 3.12 and the macOS Command Line Tools. Set `TAGIFY_ROOT` to the absolute path of the extracted corresponding source. Verify its `SHA256SUMS` from that directory. Check `vendor/node-v26.15.1.tar.xz` and `scripts/openssl-CVE-2026-120664.patch` against `sourceSha256` and `patch.sha256` in the input lock.

```sh
tar -xf "$TAGIFY_ROOT/vendor/node-v26.15.1.tar.xz"
cd node-v26.15.1
git apply --directory=deps/openssl/openssl "$TAGIFY_ROOT/scripts/openssl-CVE-2026-120664.patch"
export MACOSX_DEPLOYMENT_TARGET=13.5
python3 ./configure --dest-cpu=arm64 --dest-os=mac
make -j8
mkdir -p node-v26.15.1-darwin-arm64/bin
cp out/Release/node node-v26.15.1-darwin-arm64/bin/
cp LICENSE node-v26.15.1-darwin-arm64/
tar -cJf node-v26.15.1-darwin-arm64.tar.xz node-v26.15.1-darwin-arm64
```

Use the executable from the locked archive on `PATH` for npm, Tauri and SEA. A local rebuild can have different hashes. Review the resulting binary and update the lock before packaging. Install the Apple SDK locally and use `cargo fetch --locked --target aarch64-apple-darwin` to obtain the SDK bindings from their pinned upstream crates.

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

Keep internal reports and temporary test evidence in the ignored `archive/tagify-normalization/` directory. Keep the archive local and exclude it from GitHub, including Actions uploads and release assets. Retain the regression fixtures, `THIRD_PARTY_LICENSES/` and `THIRD_PARTY_COMPONENTS.json` with the source. The local archive index records the original paths and checksums.

Keep source, `tests/`, manifests, lockfiles, app icons, and build scripts in Git. `.gitignore` excludes installed dependencies, generated frontend files, native build output, test and release packages, and local profiles. `.desktop-build/` is the working directory for sidecar bundling. If a portable Python installation lives there, recreate `.venv` after cleaning that installation.

## License

Tagify code authored by Hieu LNT is licensed under GPL-3.0-or-later. See [COPYING.md](COPYING.md) and [LICENSE](LICENSE). Third-party components retain their own terms. See [notices](THIRD_PARTY_LICENSES/NOTICES.txt).

This software is based in part on the work of the Independent JPEG Group.

## Third-party assets

The renderer bundles Hugeicons Free Stroke Rounded 4.5.0 as inline SVGs for offline use. The MIT notice and attribution are in `src/renderer/components/icons.js`.

The original `logo.png` was generated with ChatGPT for Tagify. It retains the original C2PA metadata. The app and installer icons are resized derivatives. The project owner permits use, modification and redistribution of these assets to the extent of the owner's rights.

## Safety model

- Scanning, remote matching, and draft edits never write audio files.
- Output Folder is in-memory session state. Every app launch starts with no selection; changing it invalidates stale previews, and it is never restored from Settings or browser storage.
- Save requires a user-selected Output Folder, validates the scanned source size and modification time, and writes only selected fields to an Output copy.
- Every write copies the source to a temporary file inside Output. The app verifies the saved fields/artwork, encoded audio SHA-256, codec, sample rate, bit depth, bitrate, duration, and channels before atomically publishing a new Output file without overwriting anything.
- Audio hashes exclude mutable metadata: FLAC frames, MP3 frame region, MP4 `mdat`, Ogg codec/audio packets, or AIFF sound data are compared as appropriate for the container.
- Source files are read-only inputs. The app never replaces, renames, moves, deletes, or writes metadata to them.
- WAV is intentionally read-only because writable tag behavior varies by application and container.
- Canceling a metadata-save batch stops queued files and allows its current atomic write to finish. Canceling Auto Match also aborts active provider requests and marks queued tracks Cancelled.
- Imported paths are validated in the local workflow backend and resolved to previously scanned file IDs before any write.
- Output is canonicalized in both the workflow backend and the metadata worker. It cannot overlap a source/import tree, follow a symlink back into one, contain a processed source, or overwrite an existing destination. Duplicate basenames are reported as conflicts during Preview.

Supported writable families are FLAC, MP3, M4A/ALAC, OGG Vorbis, Opus, and AIFF, subject to the specific file being readable by Mutagen. Unknown/custom tags and unrelated artwork are retained because writes patch named fields instead of replacing the complete tag container.

## Troubleshooting

- If the worker reports that Python is unavailable during development, rerun the installation
  steps and verify `.venv/bin/python --version` (macOS) or
  `.venv\Scripts\python.exe --version` (Windows).
- If `npm ci` reports a Node.js engine error, install standalone Node.js 26.15.1 and
  retry.
- Fingerprint matching requires both `fpcalc` and an AcoustID API key. Verify
  the executable with `fpcalc -version`, then configure the key in Settings.
- Provider searches need network access. Only AcoustID and Discogs require
  optional credentials; ordinary editing and local metadata reads do not.
