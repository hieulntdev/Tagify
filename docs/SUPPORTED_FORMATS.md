# Supported audio formats

Tagify reads the extensions below when Mutagen can parse the file. Editing produces a verified output copy. The [format tests](../tests/test_formats.py) exercise metadata writes, audio integrity, artwork and lyrics. The [worker tests](../tests/test_worker.py) cover WAV read-only behavior.

| Audio | Extensions | Metadata editing | Encoded audio checked |
| --- | --- | --- | --- |
| FLAC | .flac | Yes | FLAC frames |
| MP3 | .mp3 | Yes | MP3 frame region |
| MP4 audio, including AAC and ALAC | .m4a, .mp4 | Yes | MP4 `mdat` |
| Ogg Vorbis | .ogg, .oga | Yes | Ogg codec and audio packets |
| Opus | .opus | Yes | Ogg codec and audio packets |
| AIFF | .aif, .aiff | Yes | AIFF sound data |
| WAV | .wav | Read-only | No metadata write |

Tagify patches named fields and retains custom tags and unrelated artwork.

WAV tagging stays read-only because writable tag behavior varies by application and container. See the [safety model](USER_GUIDE.md#safety-model) for output checks.

## Lyrics

- Plain and Synced lyrics remain separate drafts and round-trip independently. For Navidrome compatibility, raw timestamped LRC is embedded in the field its scanner actually reads: `USLT` for MP3/AIFF, `LYRICS` for FLAC/Ogg/Opus, and `©lyr` for M4A/MP4. When both forms exist, the synced value is stored first and the plain value uses a second `USLT`, `UNSYNCEDLYRICS`, or `©lyr` value. Vorbis-family files also retain `SYNCEDLYRICS` as a compatibility mirror for other readers.
- In **Settings → Lyrics**, enable **Export a UTF-8 LRC sidecar** to export synchronized lyrics. The option is off by default. Tagify writes a matching `.lrc` beside the new output copy and protects existing sidecars. Navidrome can prefer sidecars through `LyricsPriority`. Check the priority if embedded and external lyrics differ.

See [LRCLIB](METADATA_PROVIDERS.md#lrclib) for lookup behavior.
