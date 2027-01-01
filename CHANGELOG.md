# Changelog

## [Unreleased]

## [1.5.0] - 2027-01-01

### Added

- Store Discogs and AcoustID credentials in the system credential store. Tagify verifies each migration before removing the old value from Settings.
- View the GPL-3.0-or-later license offline in About.

### Changed

- Report each credential update separately and limit audio reads to the current import selection.
- Protect private profile files and diagnostics. Reject macOS profile ACLs that grant access to other users.
- Limit provider responses and verify locked inputs for security and release builds.

### Fixed

- Apply the OpenSSL fix for CVE-2026-120664 to the macOS ARM64 Node runtime.
- Use PyInstaller's default ad-hoc signing so the worker can load its embedded Python library.

## [1.4.0] - 2026-12-28

### Added

- Open About and offline Help from Commands or Settings. About includes the freeware license, copyright notice, release history and a link to the project repository.
- Review local diagnostics, copy a summary and open the application data directory from Settings → Application.
- Clear thumbnails, cached searches and scan records while keeping the current library, drafts and audit history.
- Restore default preferences while keeping provider credentials and the configured fpcalc path.
- Follow the system appearance and restore window size and position on restart.

### Changed

- Choose whether to save or discard pending edits when quitting. Tagify waits for active writes before closing.
- Confirm before replacing or removing staged artwork, restoring embedded lyrics or clearing the activity log.

### Fixed

- Preserve settings and credentials after read or write failures. Validate complete settings changes before replacing the file.
- Use the running application version in the footer and provider User-Agent headers.

## [1.3.0] - 2026-12-28

### Added

- Import files and Import folder now ask before replacing the current library and discarding unsaved changes. You can remember your choice and restore the prompt in Settings → Library.
- Rename previews restore Vietnamese accents in titles and artist names when the source filename provides an unambiguous spelling.

### Changed

- Replacing the library stops active jobs and keeps the selected page size. Cancelling the import or closing the file picker preserves the current library and drafts.
- Keep the original filename when all metadata is empty. For WAV files, use the original name when the template would produce only separators.
- Use consistent dropdown arrows in Batch Edit and keep the column headers visible while scrolling through rename previews.

### Fixed

- Ignore late scan results, progress updates and metadata reads from the previous library after an import.

## [1.2.0] - 2026-12-28

### Added

- Match Vietnamese names with or without accents while distinguishing different accented spellings.
- Filter the library by Skipped and see separate counts for skipped and unmatched tracks in metadata jobs.
- Use Show all imported tracks to see every import after Auto Apply or Manual Match Review. By default, All tracks shows only tracks marked No Match Found after these jobs finish.

### Changed

- Require candidates to match at least two of Title, Artist, Album, Year, Genre and Track number in Auto Apply, Manual Match and fingerprint searches.
- Skip searches for tracks that already have Title, Artist, Album and Year in the source metadata. Skipped tracks are removed from batch selection and retain their drafts.
- Show the Track inspector only when a track is open in the library. Its collapse button now matches the Activity button.
- Use the same primary status for each grid row, filter and count.

### Fixed

- Keep individual provider errors in match results when another provider responds successfully. Mark the track as failed when every available provider fails.
- Update track status when Auto Apply fails or is cancelled.

## [1.1.0] - 2026-12-27

### Changed

- Show the workspace and library while the metadata worker starts. The status indicator shows when the worker is starting, ready, or unavailable.
- Use the same dropdown arrow for the page size selector as for other controls.
- Use Semantic Versioning for releases and check that the package and Tauri versions agree before building.

### Fixed

- Keep the latest worker status when a startup event arrives before the initial status request finishes.

## [1.0.4] - 2026-12-25

### Changed

- Use dark mode by default and apply the saved theme before showing the workspace.
- Sort tracks within the current page using the values shown in the grid. Draft edits keep tracks on their original pages.
- Select all tracks on the current page with the header checkbox, or clear the page selection when any track is checked.
- Open Jobs automatically when a batch starts and preserve the track list scroll position in the match dialog.

### Fixed

- Preserve match and review status when a metadata read finishes after a match or review.
- Clear the track's match error after manual review while retaining the provider errors in the match results.

## [1.0.3] - 2026-12-24

### Changed

- Use the `com.tagify.tauri` profile for both development and packaged builds. Existing data stays in the previous profile.
- Require a separate absolute data directory for ephemeral WebView sessions. Honor the data directory override only in those sessions.

## [1.0.2] - 2026-12-24

### Added

- Added Auto Apply Best Match for up to 500 checked tracks. The batch preserves edits made while matching is in progress.

### Changed

- Prioritize artwork for visible tracks and load the rest of the page in the background.
- Report batch progress in Jobs, selected matches in Logs, and tracks that need review in Issues.

## [1.0.1] - 2026-12-17

### Added

- Added a workspace command palette and keyboard-accessible track actions for inspecting, selecting, and revealing files.

### Changed

- Reworked the Track Desk with a sortable status column, a collapsible metadata inspector, and a collapsible activity panel.
- Grouped settings into tabs and made the Output Folder easier to choose from the workspace, settings, and rename preview.
- Expanded desktop layout checks for keyboard interactions, dialogs, and compact window sizes.

## [1.0.0] - 2026-12-16

### Added

- Established the initial Tagify version for the Tauri desktop app and its two bundled sidecars.
- Added the Tagify logo from `logo.png` to the app header and macOS and Windows bundle icons.

### Changed

- Renamed the desktop app and its packages to Tagify while preserving access to existing profiles and column widths.
- Documented the native build matrix, package verification, and files to include in the source repository.

### Fixed

- Fixed saving metadata to the Output Folder on Windows.
