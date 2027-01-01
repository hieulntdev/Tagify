# Tagify

<img src="src/renderer/assets/logo.png" alt="Tagify logo" width="80">

**Organize your music. Preserve your originals.**

Tagify is a local-first, open-source desktop editor for music metadata.
Edit tags, covers and lyrics, then review your changes and save new copies in a separate folder.

[![Community Preview v1.5.0](https://img.shields.io/badge/Community%20Preview-v1.5.0-blue)](https://github.com/hieulntdev/Tagify/releases/tag/v1.5.0)
[![GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-green)](COPYING.md)

## Key features

- **Edit one track or a batch.** Change tags in the inspector or apply selected fields across checked tracks with Batch Edit.
- **Find missing metadata.** Auto Match offers Manual Match Review for up to 50 tracks and Auto Apply Best Match for up to 500. Both stage drafts.
- **Match Vietnamese names** across accented and unaccented spellings.
- **Manage artwork and lyrics.** Replace or remove covers, edit plain and synchronized lyrics separately, and optionally export a matching LRC file.
- **Organize filenames.** Preview a naming template and create renamed copies.
- **Verify output.** Tagify reads back the edits and checks the encoded audio hash and technical properties before publishing each metadata copy.
- **Choose your appearance.** Use Light, Dark or System themes.

## Download and installation

[Download Tagify v1.5.0 Community Preview](https://github.com/hieulntdev/Tagify/releases/tag/v1.5.0) for Apple Silicon.
[GitHub Releases](https://github.com/hieulntdev/Tagify/releases) is the only official download channel.

1. Download `Tagify_1.5.0_aarch64.dmg` and `SHA256SUMS` from the same release.
2. In Terminal, run this command in the download folder.

   ```sh
   shasum -a 256 Tagify_1.5.0_aarch64.dmg
   ```

3. Compare the full hash with the DMG entry in `SHA256SUMS`. Stop if it differs.
4. Open the verified DMG and drag Tagify into Applications.

**macOS security.** The app uses ad-hoc signing without an Apple Developer ID signature or Apple notarization.
Gatekeeper rejected the local assessment and may block launch after download. Keep macOS security controls enabled.

## Platform support

| Platform | Architecture | Development | Verified public binary |
| --- | --- | --- | --- |
| macOS 13.5+ | Apple Silicon ARM64 | Native build with locked inputs | v1.5.0 Community Preview |
| Windows | x64 | Native development and local tests | Deferred |
| macOS | Intel x64 | Native development and local tests | Deferred |

The source includes packaging configuration for both x64 targets. Each needs its own reviewed inputs and verification before release.

## Supported audio formats

Editing writes a new copy. Support depends on whether the file is readable by Mutagen.

| Format | Read | Edit |
| --- | --- | --- |
| FLAC | Yes | Yes |
| MP3 | Yes | Yes |
| M4A / ALAC or AAC, including MP4 audio | Yes | Yes |
| Ogg Vorbis | Yes | Yes |
| Opus | Yes | Yes |
| AIFF | Yes | Yes |
| WAV | Yes | Read-only |

See [format details and lyrics compatibility](docs/SUPPORTED_FORMATS.md).

## Metadata providers

MusicBrainz, iTunes and Deezer search for tags. Cover Art Archive supplies release artwork.
Discogs requires a token. AcoustID fingerprint lookup requires a key and Chromaprint. LRCLIB supplies lyrics.

**Preview limitation.** The release tests used mock responses and verified that matching skips complete tracks.
Live Auto Match with production providers and their rate limits remain unverified.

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

## Data safety and privacy

Your source files stay in place. Tagify checks for changed sources, overlapping folders and filename conflicts.
Use a separate Output Folder and review up to 50 checked tracks per save.

Local editing works offline. Online lookups can send track details, including text inferred from filenames.
Fingerprint lookup sends a locally generated fingerprint. Tagify stores provider credentials in the system credential store.

See [Privacy and data handling](docs/PRIVACY.md) for the data each service receives.

## Documentation

- [User guide](docs/USER_GUIDE.md) · [Metadata providers](docs/METADATA_PROVIDERS.md) · [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Architecture](docs/ARCHITECTURE.md) · [Development and tests](docs/DEVELOPMENT.md) · [Native builds](docs/BUILD.md)
- [Release process](docs/RELEASE_PROCESS.md) · [Changelog](CHANGELOG.md) · [v1.5.0 corresponding source](https://github.com/hieulntdev/Tagify/releases/download/v1.5.0/corresponding-source.tar.gz)

### Node runtime

For the patched Node 26.15.1 runtime and pinned Apple SDK bindings, see the [rebuild instructions](docs/BUILD.md#node-runtime).

## Contributing

See [Contributing](CONTRIBUTING.md) for development, tests and pull requests.
Follow the [security policy](SECURITY.md) for sensitive reports.

## License and credits

Copyright © 2026 Hieu LNT. Tagify code is licensed under GPL-3.0-or-later.
See [COPYING](COPYING.md), [GNU GPL](LICENSE) and [third-party notices](THIRD_PARTY_LICENSES/NOTICES.txt).

This software is based in part on the work of the Independent JPEG Group.

The renderer bundles Hugeicons Free Stroke Rounded 4.5.0 as inline SVGs for offline use. The MIT notice and attribution are in `src/renderer/components/icons.js`.

The original `logo.png` was generated with ChatGPT for Tagify. It retains the original C2PA metadata. The app and installer icons are resized derivatives. The project owner permits use, modification and redistribution of these assets to the extent of the owner's rights.
