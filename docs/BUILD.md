# Native builds

Start with the [development prerequisites](DEVELOPMENT.md#setup). Use the [release process](RELEASE_PROCESS.md) for distribution.

## Build inputs

The desktop build installs the SHA-256-locked Python wheels into a fresh build environment. To build offline, populate a wheel directory with `python -m pip download --require-hashes --only-binary=:all: -r requirements-build.txt -d <directory>` on the target and set `MUSIC_METADATA_PYTHON_WHEELHOUSE` to its absolute path. Build provenance is recorded at `.desktop-build/provenance-<target>.json`.

For macOS ARM64 Security Verification TEST and RELEASE, set `MUSIC_METADATA_BUILD_CATEGORY` to `security-test` or `release`. Set `MUSIC_METADATA_NODE_ARCHIVE` and `MUSIC_METADATA_CPYTHON_ARCHIVE` to the absolute paths of the locked archives. Use the matching standalone Node executable for npm and SEA. The build checks the archives, executables, Python library, Rust tools, manifests and installed wheels against `scripts/build-inputs.lock.json`. Cargo and the bundle hook check the provenance and sidecar digests again. Update the reviewed manifest digests when changing pinned inputs or release metadata.

Packaging defaults to verified inputs. For an ordinary personal TEST with the default Tauri configuration, set `MUSIC_METADATA_BUILD_CATEGORY=test` for that command. The report records `local-test` when using local inputs. Development preparation can record `local-development`. The legacy flag `MUSIC_METADATA_VERIFY_BUILD_INPUTS=1` still requires verification. A release configuration or security build requires the verified policy even when that flag is unset. Targets without an input lock can run local tests only.

If your macOS Node distribution links Homebrew libraries, set `MUSIC_METADATA_SEA_NODE` to the official Node executable of the same version and architecture. This produces the standalone backend.

The [input lock](../scripts/build-inputs.lock.json) pins the ARM64 release to patched Node 26.15.1, CPython 3.12.16 and Rust 1.100.1. Use the exact locked inputs for verified packaging.

Build on the target operating system and architecture so that Tagify and both sidecars use the same architecture.

| Native target | Verification filesystem | Installer | Status |
| --- | --- | --- | --- |
| macOS arm64 (Apple Silicon) | APFS | DMG containing `Tagify.app` | v1.5.0 Community Preview |
| Windows x64 | NTFS | NSIS `*-setup.exe` | Deferred |
| macOS x64 (Intel) | APFS | DMG containing `Tagify.app` | Deferred |

The strict input lock and artifact verifier currently cover macOS ARM64. Both x64 targets need native inputs, a reviewed target lock and matching verification before release packaging. The commands below describe the intended bundles.

## Test builds

Set `MUSIC_METADATA_BUILD_CATEGORY=test` for an ordinary personal test.

```sh
# macOS, from the native architecture
npm run build -- --bundles app,dmg -- --locked
# Windows x64, in PowerShell
npm run build -- --bundles nsis -- --locked
```

Tauri creates packages under `src-tauri/target/release/bundle`. The default macOS configuration uses ad-hoc signing for local tests. Place verified test packages in `build/test/<os>/<arch>/<version>/` and retain the original bundle names.

The packages ship both backend executables. Verify macOS 13.5 or later with WKWebView and Windows 10/11 with Evergreen WebView2 on the corresponding native targets. Check the NSIS installer’s WebView2 bootstrapper when the runtime is missing. `fpcalc` remains optional.

## Node runtime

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
