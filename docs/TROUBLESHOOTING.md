# Troubleshooting

## Installation and launch

Check the [download instructions](../README.md#download-and-installation) and [platform table](../README.md#platform-support). If the hash differs, stop and download the files again from the same release. Gatekeeper may block this ad-hoc signed preview. Keep macOS security controls enabled.

## Local settings and workers

Open **Settings → Application → Diagnostics** to check worker availability. If Settings cannot be read, check permissions and the JSON file in the [application profile](PRIVACY.md#local-storage). Preserve the original file. Review copied diagnostics before sharing.

## Saving and matching

Choose a separate Output Folder after each launch. If a preview expires or the folder changes, generate a new preview. For a duplicate name, choose another destination or adjust the rename template. If a source changed since scanning, review pending edits before importing it again.

If Auto Match skips a track, check the source Title, Artist, Album and Year. To see all tracks after matching, enable **Show all imported tracks**. Check Issues for provider failures and [provider setup](METADATA_PROVIDERS.md) for optional credentials.

## Development

- If the worker reports that Python is unavailable during development, rerun the [installation steps](DEVELOPMENT.md#setup) and verify `.venv/bin/python --version` (macOS) or
  `.venv\Scripts\python.exe --version` (Windows).
- If `npm ci` reports a Node.js engine error, install standalone Node.js 26.15.1 and
  retry.
- Fingerprint matching requires both `fpcalc` and an AcoustID API key. Verify
  the executable with `fpcalc -version`, then configure the key in Settings.
- Provider searches need network access. Only AcoustID and Discogs require
  optional credentials. Ordinary editing and local metadata reads work without them.
