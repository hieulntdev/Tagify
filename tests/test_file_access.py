import os
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import worker
from metadata.file_access import ImportAccess, list_audio
from metadata.formats import MetadataError


class ImportScopeTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve() / "root"
        self.root.mkdir()
        self.nested = self.root / "nested"
        self.nested.mkdir()
        self.first = self.audio(self.root / "Mùa hè.wav")
        self.second = self.audio(self.nested / "other.wav")
        self.outside = self.audio(self.root.parent / "outside.wav")
        self.access = ImportAccess()
        for name, value in (("import_access", self.access), ("respond", lambda _: None)):
            patcher = patch.object(worker, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    @staticmethod
    def audio(path):
        with wave.open(str(path), "wb") as audio:
            audio.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
            audio.writeframes(bytes(1600))
        return str(path)

    def scan(self, path, directory=False, recursive=False):
        self.access.authorize([str(path)], directory, recursive)
        return worker.scan({"paths": [str(path)], "recursive": True})

    def test_exact_grant_is_consumed_and_reset_revokes_reads(self):
        self.assertEqual(len(self.scan(self.first)["records"]), 1)
        for unauthorized in (self.second, self.outside, str(self.root), self.first + "/../"):
            with self.assertRaises(MetadataError):
                worker.read_source({"path": unauthorized})
        with self.assertRaises(MetadataError):
            worker.scan({"paths": [self.first]})
        self.access.clear()
        with self.assertRaises(MetadataError):
            worker.read_source({"path": self.first})

    def test_recursive_setting_and_cache_exclude_external_file(self):
        if os.name == "posix":
            (self.root / "link.wav").symlink_to(self.outside)
        with patch.object(worker, "cache_record") as cache:
            nonrecursive = self.scan(self.root, True)
            recursive = self.scan(self.root, True, True)
        self.assertEqual([r["absolutePath"] for r in nonrecursive["records"]], [self.first])
        self.assertEqual({r["absolutePath"] for r in recursive["records"]}, {self.first, self.second})
        self.assertNotIn(self.outside, [call.args[0]["absolutePath"] for call in cache.call_args_list])

    def test_replacement_between_discovery_and_read_is_rejected(self):
        original = Path(self.first)
        def replace_after_discovery(*args):
            yield from list_audio(*args)
            original.rename(original.with_suffix(".old"))
            if os.name == "posix":
                original.symlink_to(self.outside)
            else:
                self.audio(original)

        with patch("metadata.file_access.list_audio", replace_after_discovery), patch.object(worker, "cache_record") as cache:
            result = self.scan(self.root, True)
        self.assertEqual(result["records"], [])
        self.assertEqual(result["errors"][0]["error"]["code"], "INVALID_PATH")
        cache.assert_not_called()

    def test_replaced_track_is_rejected_on_later_access(self):
        self.scan(self.first)
        original = Path(self.first)
        original.rename(original.with_suffix(".old"))
        self.audio(original)
        with self.assertRaises(MetadataError):
            worker.read_source({"path": self.first})
