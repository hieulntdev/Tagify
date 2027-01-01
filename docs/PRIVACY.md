# Privacy and data handling

Tagify keeps the library and editing workflow on your computer. Import, local editing and saving work offline. Matching, online artwork, fingerprint lookup and lyrics searches contact external services.

## Local storage

Open the application data directory from **Settings → Application**.

| Platform | Profile |
| --- | --- |
| macOS | `~/Library/Application Support/com.tagify.tauri` |
| Windows | `%APPDATA%\com.tagify.tauri` |

Development and packaged builds share the profile. The earlier `com.musicmetadataeditor.tauri` profile stays separate.

- `settings.json` stores preferences, including the configured fingerprint executable path. `window.json` stores window geometry. The WebView can retain column widths.
- `library.sqlite3` caches scan records with full paths, file size, modification time and metadata. Its audit log records actions, path hashes, changed fields, outcomes and error codes.
- The profile can hold staged artwork and transaction records for output recovery. Treat the profile as private.
- Provider and lyrics searches and grid thumbnails use in-memory caches. **Clear Cache** clears these and the SQLite scan cache while retaining settings, drafts, staged artwork and audit history.
- Output Folder and pending edits are session state. Choose the folder again after restarting.

## Network requests

Search terms can come from tags or from text parsed from a filename when metadata is incomplete. The services can see the connection IP address. Some requests include the Tagify version in the User-Agent.

| Service | Data sent |
| --- | --- |
| MusicBrainz | Recording title, artist and release title when available |
| iTunes and Deezer | Search text combining available title, artist and album |
| Discogs | Track, artist and release title, plus the token in the authorization header |
| Cover Art Archive | Release ID in the cover URL. Requests may follow redirects to Internet Archive |
| AcoustID | Locally calculated Chromaprint fingerprint, duration in seconds and API key in a POST body |
| LRCLIB | Title, artist, album and, for exact lookup when available, rounded duration. Keyword fallback uses title and artist |

The lookup code sends search fields or a fingerprint. Audio stays on your computer. AcoustID requires an explicit fingerprint action. The default lyrics setting allows searches after metadata review. Disable **Look up lyrics after metadata review** in Settings → Lyrics to stop these searches and manual lookup. See [provider setup](METADATA_PROVIDERS.md).

## Credentials and diagnostics

Tagify stores Discogs and AcoustID credentials in Apple Keychain or Windows Credential Manager. It verifies migrated values before removing them from active Settings. An interrupted migration can retry on the next Settings load.

Diagnostics displays local status and lets you copy a filtered summary. Review it before sharing. Remove identifying details, paths and credentials. The application code has no analytics or telemetry integration.

## Original files and output

Tagify reads imported audio and writes edited copies only after confirmation. It checks the source, destination and audio integrity before publishing. Rename creates separate copies. Optional external lyrics go beside the new copy. See [output safeguards](USER_GUIDE.md#safety-model).
