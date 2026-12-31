import errno
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import worker
from metadata import output
from metadata.formats import file_signature, write_metadata
from metadata.integrity import audio_payload_digest


class OutputTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.destination = self.root / "output"
        self.destination.mkdir()
        self.profile = self.root / "profile"
        self.profile.mkdir(mode=0o700)

    def check_name(self, name, code=None):
        result = worker.check_output_names({"outputFolder": str(self.destination),
            "entries": [[str(self.destination / name)]]})[0]
        self.assertEqual(result and result["code"], code, result)

    def fixture(self):
        source = self.root / "source" / "track.flac"
        source.parent.mkdir()
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "anullsrc",
                        "-t", "0.05", str(source)], check=True)
        return source

    @unittest.skipUnless(sys.platform == "darwin", "Native macOS filename limits")
    def test_native_unicode_component_limits(self):
        for name in ("Normal.flac", "Tiếng Việt.flac", "Tiếng Việt.flac",
                     "a" * 250 + ".flac", "界" * 250 + ".flac", "ắ" * 250 + ".flac",
                     "😀" * 125 + ".flac", "e\u0301" * 125 + ".flac"):
            with self.subTest(name=name[:14]):
                self.check_name(name)
        for stem in ("a" * 251, "界" * 251, "ắ" * 251, "😀" * 126, "e\u0301" * 126):
            with self.subTest(stem=stem[:8]):
                self.check_name(stem + ".flac", "OUTPUT_NAME_TOO_LONG")
        existing = self.destination / "Tiếng Việt.flac"
        existing.write_bytes(b"external")
        self.check_name("Tiếng Việt.flac", "OUTPUT_EXISTS")
        self.assertEqual(existing.read_bytes(), b"external")

    @unittest.skipUnless(sys.platform == "darwin", "Native macOS path limits")
    def test_native_full_path_checks_actual_destination_and_staging(self):
        root = self.destination
        limit = os.pathconf(root, "PC_PATH_MAX")
        while limit - len(os.fsencode(root)) > 36:
            root /= "d" * min(150, limit - len(os.fsencode(root)) - 36)
            root.mkdir()
        target = root / "track.flac"
        output.OutputPaths(str(root)).check(str(target))
        for name, index in (("track.flac", 0), ("a" * 50 + ".flac", None)):
            with self.subTest(name=name), self.assertRaises(output.MetadataError) as caught:
                output.OutputPaths(str(root)).check(str(root / name), index)
            self.assertEqual(caught.exception.code, "OUTPUT_PATH_TOO_LONG")
        self.assertEqual(list(root.iterdir()), [])

    def test_windows_unit_rules(self):
        for name in ("NUL.flac", "lPt².aif", "COM1 .mp3", "trail.flac.", "trail.flac ", "a:b.mp3", "x\\y.flac", "x\x01.flac"):
            with self.subTest(name=name), self.assertRaises(output.MetadataError) as caught:
                output.validate_name(name, windows=True)
            self.assertEqual(caught.exception.code, "INVALID_OUTPUT_NAME")
        output.validate_name("Tiếng Việt 音楽 😀.flac", windows=True)
        self.assertEqual(output.utf16_units("😀" * 125 + ".flac"), 255)
        self.assertEqual(output.utf16_units("😀" * 126 + ".flac"), 257)

    def test_probe_native_and_link_faults(self):
        owned_by_user = self.destination / "existing"
        owned_by_user.write_bytes(b"external")
        folder = output.OutputPaths(str(self.destination))
        output.probe_links(folder)
        for number, code in ((errno.ENOTSUP, "OUTPUT_LINK_UNSUPPORTED"),
                             (errno.EXDEV, "OUTPUT_CROSS_DEVICE"),
                             (errno.EPERM, "OUTPUT_PERMISSION_DENIED"),
                             (errno.EROFS, "OUTPUT_READ_ONLY"),
                             (errno.ENODEV, "OUTPUT_UNAVAILABLE"),
                             (errno.EINVAL, "INVALID_OUTPUT_PATH")):
            with self.subTest(number=number), mock.patch.object(os, "link", side_effect=OSError(number, "injected")):
                with self.assertRaises(output.MetadataError) as caught:
                    output.probe_links(folder)
                self.assertEqual(caught.exception.code, code)
                self.assertEqual(list(self.destination.iterdir()), [owned_by_user])
        self.assertEqual(owned_by_user.read_bytes(), b"external")

    def test_probe_cleanup_preserves_unowned_entry(self):
        def competing_link(source, target, **kwargs):
            stage = next(self.destination.glob(".tagify-probe-*"))
            (stage / "link").write_bytes(b"external")
            raise FileExistsError(errno.EEXIST, "injected")

        with mock.patch.object(os, "link", side_effect=competing_link):
            with self.assertRaises(output.MetadataError) as caught:
                output.probe_links(output.OutputPaths(str(self.destination)))
        self.assertEqual(caught.exception.code, "OUTPUT_PROBE_CLEANUP_FAILED")
        stage = next(self.destination.iterdir())
        self.assertEqual(list(stage.iterdir()), [stage / "link"])
        self.assertEqual((stage / "link").read_bytes(), b"external")

    @unittest.skipUnless(os.name == "posix", "Native POSIX directory authorization")
    def test_native_permission_and_replaced_output(self):
        self.destination.chmod(0o500)
        try:
            if os.access(self.destination, os.W_OK):
                self.skipTest("Privileged user can write to this fixture")
            with self.assertRaises(output.MetadataError) as caught:
                output.probe_links(output.OutputPaths(str(self.destination)))
            self.assertEqual(caught.exception.code, "OUTPUT_PERMISSION_DENIED")
        finally:
            self.destination.chmod(0o700)
        outside = self.root / "other"
        outside.mkdir()
        self.destination.rmdir()
        self.destination.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(output.MetadataError) as caught:
            output.OutputPaths(str(self.destination))
        self.assertEqual(caught.exception.code, "OUTPUT_FOLDER_CHANGED")
        self.assertEqual(list(outside.iterdir()), [])

    def test_short_temporary_names_in_metadata_lrc_and_rename(self):
        source = self.fixture()
        original = source.read_bytes()
        audio = self.destination / ("a" * 249 + ".flac")
        lrc = audio.with_suffix(".lrc")
        with mock.patch.object(worker, "DB_PATH", None):
            record = write_metadata(str(source), str(audio), {"syncedLyrics": "[00:00] Test"}, export_lrc_sidecar=True)
            self.assertEqual(record["lyricsSidecarPath"], str(lrc))
            self.assertEqual(lrc.read_text(encoding="utf-8"), "[00:00] Test")
            self.assertEqual(audio_payload_digest(str(audio), "FLAC"), audio_payload_digest(str(source), "FLAC"))
            renamed = self.destination / ("b" * 250 + ".flac")
            worker.rename_apply({"items": [{"from": str(source), "to": str(renamed),
                "outputFolder": str(self.destination), "signature": file_signature(str(source))}]})
        self.assertEqual(renamed.read_bytes(), original)
        self.assertEqual(source.read_bytes(), original)
        self.assertEqual(set(self.destination.iterdir()), {audio, lrc, renamed})

    def test_preflight_failure_does_not_start_save_or_rename_transaction(self):
        source = self.fixture()
        original = source.read_bytes()
        destination = self.destination / source.name
        signature = file_signature(str(source))
        save = {"path": str(source), "outputPath": str(destination), "outputFolder": str(self.destination),
                "signature": signature, "patch": {"title": "Draft"}}
        rename = {"items": [{"from": str(source), "to": str(destination),
                             "outputFolder": str(self.destination), "signature": signature}]}
        with mock.patch.object(worker, "DB_PATH", str(self.profile / "library.sqlite3")), \
             mock.patch.object(worker, "audit"), \
             mock.patch.object(os, "link", side_effect=OSError(errno.ENOTSUP, "injected")):
            for action, payload in ((worker.save, save), (worker.rename_apply, rename)):
                with self.subTest(action=action.__name__), self.assertRaises(output.MetadataError) as caught:
                    action(payload)
                self.assertEqual(caught.exception.code, "OUTPUT_LINK_UNSUPPORTED")
                self.assertFalse((self.profile / "transactions").exists())
                self.assertEqual(list(self.destination.iterdir()), [])
        self.assertEqual(source.read_bytes(), original)

    def test_publish_rechecks_destination_after_probe(self):
        source = self.fixture()
        original = source.read_bytes()
        target = self.destination / source.name
        link = os.link

        def competing_link(stage, dest, **kwargs):
            if Path(dest).name == target.name:
                target.write_bytes(b"concurrent writer")
            return link(stage, dest, **kwargs)

        with mock.patch.object(worker, "DB_PATH", str(self.profile / "library.sqlite3")), \
             mock.patch.object(os, "link", side_effect=competing_link):
            with self.assertRaises(output.MetadataError) as caught:
                worker.rename_apply({"items": [{"from": str(source), "to": str(target),
                    "outputFolder": str(self.destination), "signature": file_signature(str(source))}]})
        self.assertEqual(caught.exception.code, "OUTPUT_EXISTS")
        self.assertEqual(target.read_bytes(), b"concurrent writer")
        self.assertEqual(source.read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
