# User guide

Start with a small selection in **Import files** or **Import folder**. The library shows the current page. Select a row to inspect it and use checkboxes to choose batch targets. Sorting applies within the page. The header checkbox selects the page or clears its selection.

## Review a change

1. Edit a field in the inspector or check tracks and use **Batch Edit**. Choose only the fields you intend to change.
2. Choose an **Output Folder** outside the imported trees. Replacing the library discards drafts. Save them first if you need them.
3. Use **Preview & Save** to compare original and proposed values. Resolve conflicts before **Confirm Save**. With no checked tracks, the preview uses the active track.
4. Open the output copy to check the result. For a new filename, use **Rename Files** and preview the template on checked tracks. For example, `{artist} - {title}` uses artist and title. Rename creates separate copies.

## Auto Match

- Check tracks with the checkboxes, Cmd/Ctrl-click, or Shift-click, then open **Auto Match**.
- **Manual Match Review** supports 1–50 tracks. Choose candidates and fields individually, then use **Apply Current to Draft** or **Apply Reviewed to Draft**.
- **Auto Apply Best Match** supports 1–500 checked tracks. It checks track identity and version, then ranks eligible candidates by valid field count, latest release date, Match Score, and stable candidate identity. Jobs shows the counts, Logs shows the winner and applied fields, and Issues records tracks that need attention. Edits made during the batch take priority for that track.
- Searches run asynchronously with bounded concurrency. Provider timeouts, rate limits, and unavailable credentials are isolated per provider and per track.
- **Metadata Match Review** keeps a separate Pending, Searching, Matched, No Match, Skip, Failed, or Cancelled state for every track. Candidates retain their source provenance and are scored on a 0–100 application match scale.
- Both modes skip searches for tracks with Title, Artist, Album and Year in the source metadata. Candidates must match at least two of Title, Artist, Album, Year, Genre and Track number. Vietnamese names can match across accented and unaccented spellings.
- After a match job finishes, **All tracks** shows only tracks marked **No Match Found**. Check **Show all imported tracks** to see the entire library.
- Both modes update in-memory drafts. Use **Preview & Save** and a safe Output Folder to create verified copies, up to 50 checked tracks at a time.

See [provider setup](METADATA_PROVIDERS.md) and [privacy](PRIVACY.md) before searching. The Community Preview used mock provider responses. Live matching remains unverified.

## Lyrics

Open **Lyrics**, choose **Plain** or **Synced** and edit the text. Check timestamps before saving. **Look up lyrics after metadata review** is enabled by default. This setting also controls manual lookup. Turn it off in Settings → Lyrics to edit locally without lyric searches. Compare proposed lyrics with the existing text before applying them. See [embedded lyrics and LRC export](SUPPORTED_FORMATS.md#lyrics).

## Keyboard and settings

Press Ctrl or ⌘ K to open Commands and Enter to run the first available result. Shift+F10 opens a track menu. Use arrows, Home and End to navigate and Escape to close. Use Ctrl or ⌘ click and Shift-click to select tracks.

Settings → Application offers Light, Dark and System themes. Restore Default Settings resets preferences while retaining credentials and fpcalc. Clear Cache removes reusable artwork thumbnails, provider lookups and the SQLite scan cache. Diagnostics previews local status and lets you copy a filtered summary. About shows the running version and offline release history.

## Safety model

- Scanning, remote matching, and draft edits never write audio files.
- Output Folder is in-memory session state. Every app launch starts with no selection. Changing it invalidates stale previews. Tagify never restores it from Settings or browser storage.
- Save requires a user-selected Output Folder, validates the scanned source size and modification time, and writes only selected fields to an Output copy.
- For metadata saves, Tagify copies the source to a temporary file inside Output. It verifies the saved fields and artwork, encoded audio SHA-256, codec, sample rate, bit depth, bitrate, duration and channels before publishing a new file atomically.
- Audio hashes exclude mutable metadata. See [format-specific checks](SUPPORTED_FORMATS.md) for the encoded data used in each comparison.
- Source files are read-only inputs. The app never replaces, renames, moves, deletes, or writes metadata to them.
- WAV is intentionally read-only because writable tag behavior varies by application and container.
- Canceling a metadata-save batch stops queued files and allows its current atomic write to finish. Canceling Auto Match also aborts active provider requests and marks queued tracks Cancelled.
- Imported paths are validated in the local workflow backend and resolved to previously scanned file IDs before any write.
- Output is canonicalized in both the workflow backend and the metadata worker. It cannot overlap a source/import tree, follow a symlink back into one, contain a processed source, or overwrite an existing destination. Duplicate basenames are reported as conflicts during Preview.

See [troubleshooting](TROUBLESHOOTING.md) if a preview expires or a worker is unavailable.
