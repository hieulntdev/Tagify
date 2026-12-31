import base64
import errno
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

try:
    import metadata.formats as formats
    from metadata.formats import MetadataError, read_metadata, write_metadata
    from metadata.integrity import IntegrityError, audio_payload_digest
    from mutagen.flac import FLAC, Picture
    from mutagen.id3 import COMM, USLT
    from mutagen.mp3 import MP3
    from worker import preview_changes, save as worker_save
except Exception:
    formats = None
    read_metadata = write_metadata = preview_changes = worker_save = audio_payload_digest = None


PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


def full_digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


@unittest.skipUnless(shutil.which("ffmpeg") and read_metadata, "ffmpeg and Mutagen are required")
class FormatRegressionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.encoders = subprocess.run(
            ["ffmpeg", "-hide_banner", "-encoders"], check=True, capture_output=True, text=True
        ).stdout

    def require_encoder(self, encoder):
        if not any(line.split()[1:2] == [encoder] for line in self.encoders.splitlines()):
            self.skipTest(f"ffmpeg encoder {encoder} is unavailable")

    def generate(self, target, codec, extra=None, duration=0.3):
        self.require_encoder(codec)
        subprocess.run([
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration}",
            "-c:a", codec, *(extra or []), "-y", str(target)
        ], check=True)

    def decoded_hash(self, target):
        result = subprocess.run([
            "ffmpeg", "-v", "error", "-i", str(target), "-map", "0:a:0",
            "-f", "s16le", "-acodec", "pcm_s16le", "-"
        ], check=True, capture_output=True)
        return hashlib.sha256(result.stdout).hexdigest()

    def ffprobe(self, target):
        return json.loads(subprocess.run([
            "ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", str(target)
        ], check=True, capture_output=True, text=True).stdout)

    def output_path(self, folder, source, name=None):
        output = Path(folder).resolve() / "output"
        output.mkdir(exist_ok=True)
        return output / (name or Path(source).name)

    def assert_patch_preserves_audio(self, extension, codec, expected_format, extra=None):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / f"fixture{extension}"
            source.parent.mkdir()
            self.generate(source, codec, extra)
            output = self.output_path(folder, source)
            original = read_metadata(str(source))
            source_full_hash = full_digest(source)
            before_payload = audio_payload_digest(str(source), expected_format)
            before_pcm = self.decoded_hash(source)
            technical_keys = ("codec", "sampleRate", "bitDepth", "bitRate", "durationSeconds", "channels")
            before_technical = {key: original[key] for key in technical_keys}

            import worker
            with mock.patch.multiple(worker, DB_PATH=str(Path(folder) / "profile" / "library.sqlite3"), db=None):
                try:
                    worker_save({
                        "path": str(source), "outputPath": str(output), "outputFolder": str(output.parent),
                        "signature": formats.file_signature(str(source)),
                        "patch": {"title": "Synthetic fixture", "artist": ["Test Artist"], "date": "2026-10-11"},
                    })
                finally:
                    worker.cleanup()

            after = read_metadata(str(output))
            self.assertEqual(after["metadata"]["title"], "Synthetic fixture")
            self.assertEqual(after["metadata"]["artist"], ["Test Artist"])
            self.assertEqual(after["metadata"]["date"], "2026-10-11")
            self.assertEqual(source_full_hash, full_digest(source))
            self.assertEqual(before_payload, audio_payload_digest(str(output), expected_format))
            self.assertEqual(before_pcm, self.decoded_hash(output))
            self.assertEqual(before_technical, {key: after[key] for key in technical_keys})

    def test_writable_formats_create_verified_copies_without_touching_sources(self):
        cases = [
            (".flac", "flac", "FLAC", []), (".mp3", "libmp3lame", "MP3", []),
            (".m4a", "alac", "M4A", []), (".m4a", "aac", "M4A", []),
            (".mp4", "aac", "M4A", []),
            (".ogg", "vorbis", "OGG", ["-strict", "experimental", "-ac", "2"]),
            (".opus", "libopus", "OPUS", []), (".aiff", "pcm_s16be", "AIFF", []),
        ]
        for extension, codec, family, extra in cases:
            with self.subTest(extension=extension, codec=codec):
                self.assert_patch_preserves_audio(extension, codec, family, extra)

    def test_vorbis_number_pairs(self):
        for ext, codec, extra in (("flac", "flac", []), ("ogg", "vorbis", ["-strict", "experimental", "-ac", "2"]),
                                  ("opus", "libopus", [])):
            with self.subTest(format=ext), tempfile.TemporaryDirectory() as folder:
                source = Path(folder) / "source" / f"test.{ext}"
                source.parent.mkdir()
                self.generate(source, codec, extra)
                for layout in ("combined", "separate", "conflicting", "missing"):
                    audio = formats.mutagen.File(source)
                    audio["artist"] = ["Hà", "Thúy"]
                    audio["custom"] = ["một", "hai"]
                    for prefix, number, total in (("track", "3", "12"), ("disc", "1", "2")):
                        formats.set_or_delete(audio.tags, prefix + "number", "" if layout == "missing" else
                                              number if layout == "separate" else f"{number}/{total}")
                        formats.set_or_delete(audio.tags, prefix + "total", "9" if layout == "conflicting"
                                              else total if layout == "separate" else "")
                    audio.save()
                    original = read_metadata(str(source))
                    digest = full_digest(source)
                    encoded = audio_payload_digest(str(source), original["format"])
                    for field, value in (("trackNumber", "4"), ("trackTotal", "15"), ("discNumber", "2"),
                                         ("discTotal", "3"), ("trackNumber", ""), ("trackTotal", ""),
                                         ("discNumber", ""), ("discTotal", "")):
                        with self.subTest(layout=layout, field=field, value=value):
                            output = self.output_path(folder, source, f"{layout}-{field}-{value}.{ext}")
                            result = write_metadata(str(source), str(output), {field: value})
                            expected = {**original["metadata"], field: value}
                            self.assertEqual(result["metadata"], expected)
                            tags = formats.mutagen.File(output).tags
                            self.assertEqual(tags["custom"], ["một", "hai"])
                            self.assertEqual(tags["artist"], ["Hà", "Thúy"])
                            for prefix in ("track", "disc"):
                                number, total = formats.split_pair(tags.get(prefix + "number"))
                                self.assertEqual(number, expected[prefix + "Number"])
                                self.assertEqual(formats.scalar(tags.get(prefix + "total")) or total,
                                                 expected[prefix + "Total"])
                            self.assertEqual(full_digest(source), digest)
                            self.assertEqual(audio_payload_digest(str(output), original["format"]), encoded)

    def test_vorbis_total_edit_retains_all_number_values(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "fixture.flac"
            source.parent.mkdir()
            self.generate(source, "flac")
            for number in ("3", "3/12"):
                tags = FLAC(source)
                tags["tracknumber"] = [number, "4"]
                tags["tracktotal"] = ["12"]
                tags["discnumber"] = ["1", "2"]
                tags["disctotal"] = ["2"]
                tags.save()
                digest = full_digest(source)
                output = self.output_path(folder, source, f"result-{number.replace('/', '-')}.flac")
                write_metadata(str(source), str(output), {"trackTotal": "15", "discTotal": "3"})
                saved = FLAC(output)
                self.assertEqual(saved["tracknumber"], ["3/15" if "/" in number else "3", "4"])
                self.assertEqual(saved["discnumber"], ["1", "2"])
                self.assertEqual(saved["tracktotal"], ["15"])
                self.assertEqual(saved["disctotal"], ["3"])
                self.assertEqual(full_digest(source), digest)

    def test_every_canonical_field_and_repeated_saves_preserve_flac_frames(self):
        values = {
            "title": "Title", "artist": ["Artist", "Guest"], "album": "Album",
            "albumArtist": ["Album Artist"], "genre": ["Rock", "Indie"], "date": "2026-10-11",
            "trackNumber": "2", "trackTotal": "12", "discNumber": "1", "discTotal": "2",
            "composer": ["Composer"], "comment": "Comment", "lyrics": "Lyrics",
            "musicBrainzRecordingId": "recording-id", "musicBrainzReleaseId": "release-id",
            "musicBrainzArtistId": "artist-id",
        }
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "source.flac"; source.parent.mkdir()
            self.generate(source, "flac")
            source_hash = full_digest(source)
            original_audio = audio_payload_digest(str(source), "FLAC")
            for index, (field, value) in enumerate(values.items()):
                output = self.output_path(folder, source, f"field-{index}.flac")
                write_metadata(str(source), str(output), {field: value})
                self.assertEqual(read_metadata(str(output))["metadata"][field], value)
                self.assertEqual(audio_payload_digest(str(output), "FLAC"), original_audio)
            first = self.output_path(folder, source, "all-fields.flac")
            second = self.output_path(folder, source, "repeated.flac")
            write_metadata(str(source), str(first), values)
            write_metadata(str(source), str(second), values)
            self.assertEqual(audio_payload_digest(str(second), "FLAC"), original_audio)
            self.assertEqual(full_digest(source), source_hash)

    def test_unknown_tags_and_unmanaged_artwork_survive_copy(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "source.flac"; source.parent.mkdir()
            self.generate(source, "flac")
            audio = FLAC(str(source))
            audio["X-CUSTOM-PRIVATE-TAG"] = ["keep me"]
            for picture_type, description in ((3, "front"), (4, "back")):
                picture = Picture(); picture.type = picture_type; picture.mime = "image/png"; picture.desc = description; picture.data = PNG_1X1
                audio.add_picture(picture)
            audio.save()
            source_hash = full_digest(source)
            output = self.output_path(folder, source)
            write_metadata(str(source), str(output), {"title": "Pictures remain"})
            updated = FLAC(str(output))
            self.assertEqual(updated["X-CUSTOM-PRIVATE-TAG"], ["keep me"])
            self.assertEqual({picture.desc for picture in updated.pictures}, {"front", "back"})
            self.assertEqual(full_digest(source), source_hash)

    def test_flac_add_album_and_year_preserves_existing_metadata_and_external_readability(self):
        if not shutil.which("ffprobe"):
            self.skipTest("ffprobe is required for independent metadata verification")
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "bai hat goc.flac"; source.parent.mkdir()
            self.generate(source, "flac")
            audio = FLAC(str(source))
            audio["TITLE"] = ["Bài hát gốc"]
            audio["ARTIST"] = ["Nghệ sĩ Việt"]
            audio["X-CUSTOM-PRIVATE-TAG"] = ["giữ nguyên", "second value"]
            audio["EMPTY-OPTIONAL"] = [""]
            picture = Picture(); picture.type = 3; picture.mime = "image/png"; picture.desc = "front"; picture.data = PNG_1X1
            audio.add_picture(picture)
            audio.save()

            original_hash = full_digest(source)
            original_stat = source.stat()
            original_payload = audio_payload_digest(str(source), "FLAC")
            original_probe = self.ffprobe(source)
            output = self.output_path(folder, source)

            write_metadata(str(source), str(output), {"album": "Tuyển tập", "date": "2026"})

            updated = FLAC(str(output))
            self.assertEqual(updated["TITLE"], ["Bài hát gốc"])
            self.assertEqual(updated["ARTIST"], ["Nghệ sĩ Việt"])
            self.assertEqual(updated["ALBUM"], ["Tuyển tập"])
            self.assertEqual(updated["DATE"], ["2026"])
            self.assertEqual(updated["X-CUSTOM-PRIVATE-TAG"], ["giữ nguyên", "second value"])
            self.assertEqual(updated["EMPTY-OPTIONAL"], [""])
            self.assertEqual(len(updated.pictures), 1)
            self.assertEqual(updated.pictures[0].data, PNG_1X1)

            # ffprobe is independent of the Mutagen writer used by the app.
            output_probe = self.ffprobe(output)
            tags = {key.casefold(): value for key, value in output_probe["format"].get("tags", {}).items()}
            self.assertEqual(tags["title"], "Bài hát gốc")
            self.assertEqual(tags["artist"], "Nghệ sĩ Việt")
            self.assertEqual(tags["album"], "Tuyển tập")
            self.assertEqual(tags["date"], "2026")
            technical_keys = ("codec_name", "sample_rate", "channels", "bits_per_raw_sample")
            original_stream = next(stream for stream in original_probe["streams"] if stream.get("codec_type") == "audio")
            output_stream = next(stream for stream in output_probe["streams"] if stream.get("codec_type") == "audio")
            self.assertEqual(
                {key: original_stream.get(key) for key in technical_keys},
                {key: output_stream.get(key) for key in technical_keys},
            )
            self.assertEqual(full_digest(source), original_hash)
            self.assertEqual(source.stat().st_size, original_stat.st_size)
            self.assertEqual(source.stat().st_mtime_ns, original_stat.st_mtime_ns)
            self.assertEqual(audio_payload_digest(str(output), "FLAC"), original_payload)

    def test_flac_year_alias_is_read_without_destroying_the_original_comment(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "legacy-year.flac"; source.parent.mkdir()
            self.generate(source, "flac")
            audio = FLAC(str(source)); audio["YEAR"] = ["1999"]; audio.save()
            self.assertEqual(read_metadata(str(source))["metadata"]["date"], "1999")
            output = self.output_path(folder, source)
            write_metadata(str(source), str(output), {"album": "Archive"})
            self.assertEqual(FLAC(str(output))["YEAR"], ["1999"])

    def test_id3_unmanaged_comment_and_lyrics_survive_copy(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "source.mp3"; source.parent.mkdir()
            self.generate(source, "libmp3lame")
            audio = MP3(str(source))
            if audio.tags is None: audio.add_tags()
            audio.tags.add(COMM(encoding=3, lang="fra", desc="review", text=["conserver"]))
            audio.tags.add(USLT(encoding=3, lang="fra", desc="alternate", text="paroles"))
            audio.save()
            output = self.output_path(folder, source)
            write_metadata(str(source), str(output), {"comment": "primary", "lyrics": "main lyrics"})
            updated = MP3(str(output)).tags
            self.assertTrue(any(frame.lang == "fra" and frame.desc == "review" for frame in updated.getall("COMM")))
            self.assertTrue(any(frame.lang == "fra" and frame.desc == "alternate" for frame in updated.getall("USLT")))

    def test_plain_and_synced_lyrics_round_trip_in_every_writable_tag_family(self):
        synced = "[ar:Nghệ sĩ]\n[00:01.20] Dòng một\n[00:02.40] Dòng hai"
        cases = [
            (".flac", "flac", "FLAC", []),
            (".mp3", "libmp3lame", "MP3", []),
            (".m4a", "alac", "M4A", []),
            (".ogg", "vorbis", "OGG", ["-strict", "experimental", "-ac", "2"]),
            (".opus", "libopus", "OPUS", []),
            (".aiff", "pcm_s16be", "AIFF", []),
        ]
        for index, (extension, codec, family, extra) in enumerate(cases):
            with self.subTest(family=family):
                with tempfile.TemporaryDirectory() as folder:
                    source = Path(folder) / "source" / f"lyrics-{index}{extension}"; source.parent.mkdir()
                    self.generate(source, codec, extra)
                    source_hash = full_digest(source)
                    source_payload = audio_payload_digest(str(source), family)
                    output = self.output_path(folder, source)
                    result = write_metadata(str(source), str(output), {"lyrics": "Plain UTF-8 lời bài hát", "syncedLyrics": synced})
                    updated = read_metadata(str(output))
                    self.assertEqual(updated["metadata"]["lyrics"], "Plain UTF-8 lời bài hát")
                    self.assertEqual(updated["metadata"]["syncedLyrics"], synced)
                    self.assertIsNone(result["lyricsSidecarPath"])
                    self.assertEqual(full_digest(source), source_hash)
                    self.assertEqual(audio_payload_digest(str(output), family), source_payload)

    def test_plain_and_synced_lyrics_are_independent_for_flac_and_mp3(self):
        synced = "[00:01.20] Dòng một\n[00:02.40] Dòng hai"
        edited = "[00:01.25] Dòng một\n[00:03.005] Dòng hai"
        for extension, codec in ((".flac", "flac"), (".mp3", "libmp3lame")):
            with self.subTest(extension=extension):
                with tempfile.TemporaryDirectory() as folder:
                    source = Path(folder) / "source" / f"source{extension}"; source.parent.mkdir()
                    self.generate(source, codec)
                    outputs = Path(folder) / "output"; outputs.mkdir()
                    cases = [
                        ("both", {"lyrics": "Plain", "syncedLyrics": synced}, "Plain", synced),
                        ("synced-only", {"lyrics": "", "syncedLyrics": synced}, "", synced),
                        ("plain-only", {"lyrics": "Plain", "syncedLyrics": ""}, "Plain", ""),
                        ("neither", {"lyrics": "", "syncedLyrics": ""}, "", ""),
                        ("edited", {"lyrics": "Plain", "syncedLyrics": edited}, "Plain", edited),
                    ]
                    for name, patch, expected_plain, expected_synced in cases:
                        output = outputs / f"{name}{extension}"
                        write_metadata(str(source), str(output), patch)
                        actual = read_metadata(str(output))["metadata"]
                        self.assertEqual(actual["lyrics"], expected_plain)
                        self.assertEqual(actual["syncedLyrics"], expected_synced)

                    first = outputs / f"first{extension}"
                    second_folder = Path(folder) / "output-second"; second_folder.mkdir()
                    second = second_folder / f"clear-plain{extension}"
                    write_metadata(str(source), str(first), {"lyrics": "Plain", "syncedLyrics": synced})
                    write_metadata(str(first), str(second), {"lyrics": ""})
                    actual = read_metadata(str(second))["metadata"]
                    self.assertEqual(actual["lyrics"], "")
                    self.assertEqual(actual["syncedLyrics"], synced)

    def test_navidrome_compatible_fields_contain_raw_lrc(self):
        synced = "[00:01.20] Dòng một\n[00:02.40] Dòng hai"
        with tempfile.TemporaryDirectory() as folder:
            sources = Path(folder) / "source"; sources.mkdir()
            outputs = Path(folder) / "output"; outputs.mkdir()
            flac_source = sources / "source.flac"; self.generate(flac_source, "flac")
            mp3_source = sources / "source.mp3"; self.generate(mp3_source, "libmp3lame")
            flac_output = outputs / "source.flac"
            mp3_output = outputs / "source.mp3"
            patch = {"lyrics": "Plain", "syncedLyrics": synced}
            write_metadata(str(flac_source), str(flac_output), patch)
            write_metadata(str(mp3_source), str(mp3_output), patch)

            # Navidrome's official mapping scans LYRICS/UNSYNCEDLYRICS for
            # Vorbis comments and USLT for ID3, then parses raw LRC itself.
            flac_tags = FLAC(str(flac_output)).tags
            self.assertEqual(flac_tags["LYRICS"], [synced])
            self.assertEqual(flac_tags["UNSYNCEDLYRICS"], ["Plain"])
            uslt = MP3(str(mp3_output)).tags.getall("USLT")
            self.assertTrue(any(frame.text == synced for frame in uslt))
            self.assertTrue(any(frame.text == "Plain" for frame in uslt))

    def test_optional_lrc_sidecar_and_collision_are_atomic(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "source.mp3"; source.parent.mkdir()
            self.generate(source, "libmp3lame")
            output = self.output_path(folder, source)
            with self.assertRaises(MetadataError) as invalid:
                write_metadata(str(source), str(output), {"syncedLyrics": "not an LRC line"})
            self.assertEqual(invalid.exception.code, "LRC_INVALID")
            self.assertFalse(output.exists())
            with self.assertRaises(MetadataError) as metadata_only:
                write_metadata(str(source), str(output), {"syncedLyrics": "[ar:Artist]\n[offset:10]"})
            self.assertEqual(metadata_only.exception.code, "LRC_INVALID")
            self.assertFalse(output.exists())
            sidecar = output.with_suffix(".lrc"); sidecar.write_text("existing", encoding="utf-8")
            with self.assertRaises(MetadataError) as collision:
                write_metadata(str(source), str(output), {"syncedLyrics": "[00:01.00] valid"}, export_lrc_sidecar=True)
            self.assertEqual(collision.exception.code, "OUTPUT_EXISTS")
            self.assertFalse(output.exists())
            self.assertEqual(sidecar.read_text(encoding="utf-8"), "existing")

            sidecar.unlink()
            result = write_metadata(str(source), str(output), {"syncedLyrics": "[00:01.00] valid"}, export_lrc_sidecar=True)
            self.assertEqual(sidecar.read_text(encoding="utf-8"), "[00:01.00] valid")
            self.assertEqual(os.path.realpath(result["lyricsSidecarPath"]), os.path.realpath(sidecar))

    def test_fifty_lyrics_writes_do_not_mix_per_file_state(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "source.flac"; source.parent.mkdir()
            self.generate(source, "flac", duration=0.05)
            outputs = Path(folder) / "output"; outputs.mkdir()
            original_payload = audio_payload_digest(str(source), "FLAC")
            for index in range(50):
                synced = f"[00:00.{index:02d}] Synced {index}"
                output = outputs / f"track-{index:02d}.flac"
                write_metadata(str(source), str(output), {"lyrics": f"Plain {index}", "syncedLyrics": synced})
                actual = read_metadata(str(output))["metadata"]
                self.assertEqual(actual["lyrics"], f"Plain {index}")
                self.assertEqual(actual["syncedLyrics"], synced)
                self.assertEqual(audio_payload_digest(str(output), "FLAC"), original_payload)

    def test_grid_thumbnail_is_small_and_rejects_corrupt_images(self):
        data = io.BytesIO()
        Image.new("RGB", (2400, 1200), "red").save(data, format="JPEG")
        url = formats.thumbnail_data_url(data.getvalue())
        with Image.open(io.BytesIO(base64.b64decode(url.split(",")[1]))) as thumbnail:
            self.assertEqual(thumbnail.size, (64, 32))
        self.assertIsNone(formats.thumbnail_data_url(b"\x89PNG\r\n\x1a\ninvalid"))

    def test_artwork_validation_at_stage_and_save(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "a.flac"
            source.parent.mkdir()
            self.generate(source, "flac")
            output = self.output_path(folder, source)
            image = Path(folder) / "cover.jpg"
            Image.new("RGB", (128, 80)).save(image)
            jpeg = image.read_bytes()
            self.assertEqual(formats.staged_artwork(str(image))["mime"], "image/jpeg")
            self.assertEqual(formats.staged_artwork(str(image))["dimensions"], [128, 80])
            png = image.with_suffix(".png")
            png.write_bytes(PNG_1X1)
            self.assertTrue(formats.staged_artwork(str(png))["thumbnailDataUrl"].startswith("data:image/png"))
            huge = io.BytesIO()
            Image.new("1", (8001, 8000)).save(huge, format="PNG")
            for path, data in ((image, jpeg[:-2]), (image, b"\xff\xd8\xffbroken"), (image, PNG_1X1),
                               (png, PNG_1X1[:-1]), (png, b"\x89PNG\r\n\x1a\ninvalid"), (png, jpeg),
                               (png, huge.getvalue()), (png, base64.b64decode(
                                   "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lTcAAAAASUVORK5CYII="))):
                path.write_bytes(data)
                with self.assertRaises(MetadataError):
                    formats.staged_artwork(str(path))
                with self.assertRaises(MetadataError):
                    write_metadata(str(source), str(output), {}, {"mode": "replace", "path": str(path)})
                self.assertFalse(output.exists())
            with png.open("wb") as stream:
                stream.truncate(15 * 1024 * 1024 + 1)
            with self.assertRaisesRegex(MetadataError, "15 MB"):
                formats.staged_artwork(str(png))
            with self.assertRaisesRegex(MetadataError, "15 MB"):
                write_metadata(str(source), str(output), {}, {"mode": "replace", "path": str(png)})
            self.assertEqual(list(output.parent.iterdir()), [])

    def test_artwork_snapshot_rejects_swap_and_verifies_written_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "a.flac"
            source.parent.mkdir()
            self.generate(source, "flac")
            output = self.output_path(folder, source)
            image = Path(folder) / "cover.png"
            image.write_bytes(PNG_1X1)
            staged = formats.staged_artwork(str(image))
            operation = {"mode": "replace", "path": str(image), "imageHash": staged["imageHash"]}
            Image.new("RGB", (2, 2)).save(image)
            with self.assertRaises(MetadataError) as error:
                write_metadata(str(source), str(output), {}, operation)
            self.assertEqual(error.exception.code, "ARTWORK_CHANGED")
            self.assertFalse(output.exists())
            image.write_bytes(PNG_1X1)
            read = formats.read_image

            def swap_after_read(*args):
                snapshot = read(*args)
                Image.new("RGB", (2, 2)).save(image)
                return snapshot

            with mock.patch.object(formats, "read_image", side_effect=swap_after_read) as reader:
                result = write_metadata(str(source), str(output), {}, operation)
            self.assertEqual(reader.call_count, 1)
            self.assertEqual(result["artwork"][0]["imageHash"], staged["imageHash"])
            self.assertEqual(FLAC(output).pictures[0].data, PNG_1X1)

    def test_replace_preserves_supplementary_artwork(self):
        cases = [("flac", "flac", []), ("ogg", "vorbis", ["-strict", "experimental", "-ac", "2"]),
                 ("opus", "libopus", []), ("mp3", "libmp3lame", []), ("aiff", "pcm_s16be", []),
                 ("m4a", "alac", [])]
        for ext, codec, extra in cases:
            with self.subTest(ext=ext), tempfile.TemporaryDirectory() as folder:
                source = Path(folder) / "source" / f"a.{ext}"
                source.parent.mkdir()
                self.generate(source, codec, extra)
                cover = Path(folder) / "new.png"
                Image.new("RGB", (8, 8), "red").save(cover)
                operation = {"mode": "replace", "path": str(cover)}
                for front_count in (0, 1, 2):
                    audio = formats.mutagen.File(source)
                    if audio.tags is None:
                        audio.add_tags()
                    pictures = []
                    for index, kind in enumerate([3] * front_count + [4, 5, 8]):
                        pic = Picture()
                        pic.type = kind
                        pic.mime = "image/png"
                        pic.desc = "Front cover" if kind == 4 else f"Ảnh {index}"
                        pic.data = PNG_1X1
                        pictures.append(pic)
                    if ext == "flac":
                        audio.clear_pictures()
                        for pic in pictures:
                            audio.add_picture(pic)
                    elif ext in ("ogg", "opus"):
                        audio["metadata_block_picture"] = [base64.b64encode(pic.write()).decode() for pic in pictures]
                    elif ext == "m4a":
                        audio["covr"] = [formats.MP4Cover(pic.data, imageformat=formats.MP4Cover.FORMAT_PNG)
                                         for pic in pictures]
                    else:
                        audio.tags.delall("APIC")
                        for pic in pictures:
                            audio.tags.add(formats.APIC(type=pic.type, mime=pic.mime, desc=pic.desc, data=pic.data))
                    audio.save()
                    digest = full_digest(source)
                    original = read_metadata(str(source))
                    dest = self.output_path(folder, source, f"{front_count}.{ext}")
                    if ext == "m4a" or front_count > 1:
                        with self.assertRaises(MetadataError) as error:
                            write_metadata(str(source), str(dest), {}, operation)
                        self.assertEqual(error.exception.code, "AMBIGUOUS_ARTWORK")
                        self.assertFalse(dest.exists())
                    else:
                        result = write_metadata(str(source), str(dest), {}, operation)
                        self.assertEqual(result["artwork"][0]["imageHash"], full_digest(cover))
                        self.assertEqual(result["artwork"][1:], [pic for pic in original["artwork"] if pic["type"] != 3])
                        self.assertEqual(audio_payload_digest(str(source), original["format"]),
                                         audio_payload_digest(str(dest), original["format"]))
                    kept = self.output_path(folder, source, f"keep{front_count}.{ext}")
                    self.assertEqual(write_metadata(str(source), str(kept), {"title": "Keep"})["artwork"],
                                     original["artwork"])
                    removed = self.output_path(folder, source, f"remove{front_count}.{ext}")
                    self.assertEqual(write_metadata(str(source), str(removed), {}, {"mode": "remove"})["artwork"], [])
                    self.assertEqual(full_digest(source), digest)

    def test_artwork_replace_and_remove_preserve_every_writable_family(self):
        with tempfile.TemporaryDirectory() as folder:
            artwork = Path(folder) / "cover.png"
            artwork.write_bytes(PNG_1X1)
            cases = [
                (".flac", "flac", "FLAC", []), (".mp3", "libmp3lame", "MP3", []),
                (".m4a", "alac", "M4A", []),
                (".ogg", "vorbis", "OGG", ["-strict", "experimental", "-ac", "2"]),
                (".opus", "libopus", "OPUS", []), (".aiff", "pcm_s16be", "AIFF", []),
            ]
            for index, (extension, codec, family, extra) in enumerate(cases):
                with self.subTest(family=family):
                    source = Path(folder) / f"source-{index}" / f"source{extension}"; source.parent.mkdir()
                    self.generate(source, codec, extra)
                    formats._write_metadata_in_place(str(source), {}, {"mode": "replace", "path": str(artwork)})
                    scanned = read_metadata(str(source), include_artwork=False)["artwork"][0]
                    self.assertNotIn("previewDataUrl", scanned)
                    thumbnail = formats.artwork_thumbnail(str(source), scanned["imageHash"])
                    self.assertTrue(thumbnail.startswith("data:image/png;base64,"))
                    self.assertIsNone(formats.artwork_thumbnail(str(source), "stale"))
                    before = audio_payload_digest(str(source), family)
                    replaced_path = self.output_path(folder, source, f"replaced-{index}{extension}")
                    replaced = write_metadata(str(source), str(replaced_path), {}, {"mode": "replace", "path": str(artwork)})
                    self.assertEqual(len(replaced["artwork"]), 1)
                    removed_path = self.output_path(folder, source, f"removed-{index}{extension}")
                    removed = write_metadata(str(source), str(removed_path), {}, {"mode": "remove"})
                    self.assertEqual(removed["artwork"], [])
                    self.assertIsNone(formats.artwork_thumbnail(str(removed_path), scanned["imageHash"]))
                    self.assertEqual(audio_payload_digest(str(removed_path), family), before)

    def test_rename_rollback_preserves_replaced_destination(self):
        from worker import rename_apply
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "a.flac"
            source.parent.mkdir()
            self.generate(source, "flac")
            digest = full_digest(source)
            first = self.output_path(folder, source, "first.flac").resolve()
            second = first.with_name("second.flac")
            items = [{"from": str(source), "to": str(path), "outputFolder": str(first.parent),
                      "signature": formats.file_signature(str(source))} for path in (first, second)]
            link = os.link

            def interfere(temp, dest, **kwargs):
                if dest == str(second):
                    first.unlink()
                    first.write_bytes(b"another writer")
                    raise PermissionError("denied")
                link(temp, dest, **kwargs)

            with mock.patch.object(os, "link", side_effect=interfere), self.assertRaises(MetadataError) as error:
                rename_apply({"items": items})
            self.assertEqual(error.exception.code, "PARTIAL_PUBLISH")
            self.assertEqual(error.exception.details["targets"][0]["state"], "replaced")
            self.assertEqual(first.read_bytes(), b"another writer")
            self.assertFalse(second.exists())
            self.assertEqual(list(first.parent.iterdir()), [first])
            self.assertEqual(full_digest(source), digest)

    def test_publish_faults_report_each_destination(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "a.flac"
            source.parent.mkdir()
            self.generate(source, "flac")
            source_hash = full_digest(source)
            output = self.output_path(folder, source).resolve()
            lrc = output.with_suffix(".lrc")
            link, unlink = os.link, os.unlink
            for fault in ("space", "permission", "collision", "rollback", "replaced", "cleanup"):
                with self.subTest(fault=fault):
                    def publish(temp, dest):
                        if fault == "space":
                            raise OSError(errno.ENOSPC, "disk full")
                        if dest == str(lrc) and fault != "cleanup":
                            if fault == "collision":
                                lrc.write_bytes(b"other lyrics")
                                raise FileExistsError()
                            if fault == "replaced":
                                unlink(output)
                                output.write_bytes(b"other audio")
                            raise PermissionError("LRC denied")
                        link(temp, dest)

                    def remove(path):
                        if fault == "rollback" and path == str(output):
                            raise PermissionError("rollback denied")
                        if fault == "cleanup" and ".metadata-" in str(path):
                            raise PermissionError("temp denied")
                        unlink(path)

                    with mock.patch.object(os, "link", side_effect=publish), mock.patch.object(os, "unlink", side_effect=remove):
                        args = (str(source), str(output), {"syncedLyrics": "[00:00] test"})
                        if fault == "cleanup":
                            result = write_metadata(*args, export_lrc_sidecar=True)
                            self.assertEqual(result["publication"]["state"], "published")
                            self.assertTrue(result["publication"]["warnings"])
                            self.assertTrue(lrc.exists())
                        else:
                            with self.assertRaises(MetadataError) as error:
                                write_metadata(*args, export_lrc_sidecar=True)
                            details = error.exception.details
                            self.assertEqual(len(details["targets"]), 2)
                            self.assertEqual(details["targets"][0]["state"], {
                                "space": "not_published", "permission": "rolled_back", "collision": "rolled_back",
                                "rollback": "rollback_failed", "replaced": "replaced"}[fault])
                            self.assertEqual(output.exists(), fault in {"rollback", "replaced"})
                            self.assertEqual(lrc.exists(), fault == "collision")
                            if fault == "collision":
                                self.assertEqual(lrc.read_bytes(), b"other lyrics")
                            if fault == "replaced":
                                self.assertEqual(output.read_bytes(), b"other audio")
                    self.assertEqual(full_digest(source), source_hash)
                    if output.exists() and fault != "replaced":
                        self.assertEqual(audio_payload_digest(str(output), "FLAC"), audio_payload_digest(str(source), "FLAC"))
                    for path in output.parent.iterdir():
                        path.unlink()

    @unittest.skipUnless(os.name == "posix", "SIGKILL requires POSIX")
    def test_kill_between_links_and_restart(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "a.flac"
            source.parent.mkdir()
            self.generate(source, "flac")
            output = self.output_path(folder, source)
            digest = full_digest(source)
            script = """
import os, signal, sys
from metadata.formats import write_metadata
link = os.link
def interrupt(temp, target):
    link(temp, target)
    os.kill(os.getpid(), signal.SIGKILL)
os.link = interrupt
write_metadata(sys.argv[1], sys.argv[2], {"syncedLyrics": "[00:00] test"}, export_lrc_sidecar=True)
"""
            child = subprocess.run([sys.executable, "-c", script, str(source), str(output)], cwd=ROOT / "backend")
            self.assertEqual(child.returncode, -9)
            self.assertTrue(output.exists())
            self.assertFalse(output.with_suffix(".lrc").exists())
            self.assertEqual(full_digest(source), digest)
            self.assertEqual(audio_payload_digest(str(source), "FLAC"), audio_payload_digest(str(output), "FLAC"))
            with self.assertRaises(MetadataError) as error:
                write_metadata(str(source), str(output), {"title": "retry"})
            self.assertEqual(error.exception.code, "OUTPUT_EXISTS")
            self.assertTrue(list(output.parent.glob(".lyrics-*")))

    def test_failures_leave_source_and_output_untouched_and_clean_temporary_files(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "source.flac"; source.parent.mkdir()
            self.generate(source, "flac")
            source_hash = full_digest(source)
            output = self.output_path(folder, source)

            with mock.patch.object(formats, "_write_metadata_in_place", side_effect=MetadataError("WRITE_FAILED", "injected interruption")):
                with self.assertRaisesRegex(MetadataError, "injected interruption"):
                    write_metadata(str(source), str(output), {"title": "must not commit"})
            self.assertFalse(output.exists())
            self.assertFalse(list(output.parent.glob(".metadata-*")))
            self.assertEqual(full_digest(source), source_hash)

            with mock.patch.object(formats, "assert_integrity", side_effect=IntegrityError("injected mismatch")):
                with self.assertRaises(MetadataError) as caught:
                    write_metadata(str(source), str(output), {"title": "must not commit"})
            self.assertEqual(caught.exception.code, "AUDIO_INTEGRITY_FAILED")
            self.assertFalse(output.exists())
            self.assertEqual(full_digest(source), source_hash)

            with mock.patch.object(
                formats, "_verify_flac_preservation",
                side_effect=MetadataError("VERIFY_FAILED", "injected metadata loss"),
            ):
                with self.assertRaises(MetadataError) as caught:
                    write_metadata(str(source), str(output), {"album": "must not commit"})
            self.assertEqual(caught.exception.code, "VERIFY_FAILED")
            self.assertFalse(output.exists())
            self.assertEqual(full_digest(source), source_hash)

            with mock.patch.object(formats.shutil, "copy2", side_effect=OSError("injected copy failure")):
                with self.assertRaises(MetadataError) as caught:
                    write_metadata(str(source), str(output), {"title": "must not commit"})
            self.assertEqual(caught.exception.code, "COPY_FAILED")
            self.assertFalse(output.exists())
            self.assertEqual(full_digest(source), source_hash)

            with mock.patch.object(formats.shutil, "copy2", side_effect=OSError(errno.ENOSPC, "no space")):
                with self.assertRaises(MetadataError) as caught:
                    write_metadata(str(source), str(output), {"title": "must not commit"})
            self.assertEqual(caught.exception.code, "OUTPUT_NO_SPACE")

    def test_invalid_audio_is_rejected_without_output(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "invalid.flac"; source.parent.mkdir()
            source.write_bytes(b"not an audio file")
            output = self.output_path(folder, source)
            with self.assertRaises(MetadataError) as caught:
                write_metadata(str(source), str(output), {"title": "blocked"})
            self.assertEqual(caught.exception.code, "READ_FAILED")
            self.assertFalse(output.exists())

    def test_existing_output_is_never_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "source.flac"; source.parent.mkdir()
            self.generate(source, "flac")
            output = self.output_path(folder, source)
            output.write_bytes(b"pre-existing")
            with self.assertRaises(MetadataError) as caught:
                write_metadata(str(source), str(output), {"title": "blocked"})
            self.assertEqual(caught.exception.code, "OUTPUT_EXISTS")
            self.assertEqual(output.read_bytes(), b"pre-existing")
            with self.assertRaises(MetadataError) as overlap:
                write_metadata(str(source), str(source.parent / "another.flac"), {"title": "blocked"})
            self.assertEqual(overlap.exception.code, "OUTPUT_OVERLAPS_SOURCE")

    @unittest.skipIf(os.name == "nt", "POSIX mode-bit behavior differs on Windows")
    def test_read_only_source_can_be_copied_without_modification(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "source.flac"; source.parent.mkdir()
            self.generate(source, "flac")
            source_hash = full_digest(source)
            source.chmod(0o444)
            try:
                output = self.output_path(folder, source)
                write_metadata(str(source), str(output), {"title": "copied"})
                self.assertEqual(read_metadata(str(output))["metadata"]["title"], "copied")
                self.assertEqual(full_digest(source), source_hash)
            finally:
                source.chmod(0o644)

    def test_batch_and_parallel_writes_preserve_every_source(self):
        with tempfile.TemporaryDirectory() as folder:
            sources = []
            for index in range(6):
                source = Path(folder) / "source" / f"batch-{index}.flac"
                source.parent.mkdir(exist_ok=True)
                self.generate(source, "flac")
                sources.append(source)
            source_hashes = {source: full_digest(source) for source in sources}
            outputs = Path(folder) / "output"; outputs.mkdir()

            def save_one(source):
                return write_metadata(str(source), str(outputs / source.name), {"album": "Concurrent"})

            with ThreadPoolExecutor(max_workers=4) as executor:
                for future in [executor.submit(save_one, source) for source in sources]: future.result()
            for source in sources:
                self.assertEqual(full_digest(source), source_hashes[source])
                self.assertEqual(read_metadata(str(outputs / source.name))["metadata"]["album"], "Concurrent")

    def test_worker_save_requires_output_and_accepts_lossless_signature(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "source.flac"
            source.parent.mkdir()
            self.generate(source, "flac")
            record = read_metadata(str(source))
            payload = {
                "path": str(source),
                "signature": {"fileSize": record["fileSize"], "modifiedTimeNs": record["modifiedTimeNs"]},
                "patch": {"title": "Worker round trip"},
            }
            with self.assertRaises(MetadataError) as caught:
                worker_save(payload)
            self.assertEqual(caught.exception.code, "OUTPUT_NOT_SELECTED")
            output = self.output_path(folder, source)
            result = worker_save({**payload, "outputPath": str(output), "outputFolder": str(output.parent)})
            self.assertEqual(result["record"]["metadata"]["title"], "Worker round trip")
            self.assertEqual(result["outputPath"], os.path.realpath(output))

    def test_untagged_audio_previews_and_saves_new_metadata_without_touching_source(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "source" / "no metadata.flac"
            source.parent.mkdir()
            self.generate(source, "flac")
            audio = FLAC(str(source))
            audio.clear()
            audio.clear_pictures()
            audio.save()
            original = read_metadata(str(source))
            self.assertGreater(original["durationSeconds"], 0)
            self.assertEqual(original["metadata"]["title"], "")
            self.assertEqual(original["metadata"]["artist"], [])
            source_hash = full_digest(source)
            source_audio_hash = audio_payload_digest(str(source), "FLAC")
            signature = {"fileSize": original["fileSize"], "modifiedTimeNs": original["modifiedTimeNs"]}
            patch = {
                "title": "New title", "artist": ["New artist"], "album": "New album",
                "date": "2026", "genre": ["Electronic"],
            }

            preview = preview_changes({
                "path": str(source), "signature": signature, "patch": patch,
                "artworkOperation": None,
            })
            self.assertFalse(preview["conflict"])
            self.assertEqual({change["field"] for change in preview["changes"]}, set(patch))
            self.assertTrue(all(change["before"] in ("", []) for change in preview["changes"]))

            output = self.output_path(folder, source)
            result = worker_save({
                "path": str(source), "outputPath": str(output), "outputFolder": str(output.parent),
                "signature": signature, "patch": patch, "artworkOperation": None,
            })
            for field, value in patch.items():
                self.assertEqual(result["record"]["metadata"][field], value)
            self.assertEqual(result["record"]["artwork"], [])
            self.assertEqual(full_digest(source), source_hash)
            self.assertEqual(audio_payload_digest(str(output), "FLAC"), source_audio_hash)


if __name__ == "__main__":
    unittest.main()
