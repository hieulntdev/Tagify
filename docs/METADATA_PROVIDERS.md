# Metadata providers

Use **Auto Match** to request suggestions for checked tracks. Review the source, version and fields before applying a candidate. See the [matching workflow](USER_GUIDE.md#auto-match) and [data sent to each service](PRIVACY.md#network-requests).

| Service | Function | Setup |
| --- | --- | --- |
| MusicBrainz | Recording and release search | Network access |
| Cover Art Archive | Front cover for a MusicBrainz release | Release ID |
| iTunes and Deezer | Track search | Network access |
| Discogs | Release search | Discogs token |
| AcoustID | Explicit fingerprint lookup | AcoustID API key and Chromaprint |
| LRCLIB | Plain and synchronized lyrics | Network access |

Enter optional credentials in **Settings → Providers & fingerprinting**. Discogs is unavailable until you save a token. In Manual Match Review, choose **Use Fingerprint for Current Track** to request an AcoustID lookup. Check provider status and Issues for errors.

## LRCLIB

- The Lyrics tab reads embedded Plain and Synced lyrics and validates LRC timestamps without rewriting them. See the [lyrics workflow](USER_GUIDE.md#lyrics) for lookup settings.
- Lookup uses precise `/api/get`, structured `/api/search`, then keyword or filename fallbacks. Ambiguous versions, close scores and filename guesses require review. Tagify preserves existing lyrics by default.
- LRCLIB lookup is read-only. Tagify serializes requests with a delay, honors `Retry-After` and supports cancellation. Lyrics may be copyrighted. Use lyrics you have permission to use.

## Chromaprint and fingerprint matching

Chromaprint creates the fingerprint locally. AcoustID uses that fingerprint to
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
executable path in Settings. Save an AcoustID API key in Settings. Tagify checks
for it before running `fpcalc` and keeps it out of logs. Confirm the native prompt when you enter a new executable path.
