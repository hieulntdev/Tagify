import json
import os
import subprocess
import sys
import tempfile
import unittest
import wave
import hashlib
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class WorkerTests(unittest.TestCase):
    def request(self, action, payload=None, selected=()):
        process = subprocess.Popen(
            [sys.executable, "-u", str(ROOT / "backend" / "worker.py")],
            cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, env={**os.environ, "MUSIC_METADATA_DB": ""},
        )
        messages = []
        if selected:
            paths = [str(Path(path).resolve()) for path in selected]
            messages.extend([
                {"requestId": "pick", "action": "authorize_import", "payload": {"paths": paths}},
                {"requestId": "scan", "action": "scan", "payload": {"paths": paths}},
            ])
        messages.append({"requestId": "test", "action": action, "payload": payload or {}})
        output, errors = process.communicate("".join(json.dumps(message) + "\n" for message in messages))
        self.assertTrue(output, errors)
        return json.loads(output.splitlines()[-1])

    def test_ping(self):
        response = self.request("ping")
        self.assertTrue(response["ok"])
        version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
        self.assertEqual(response["result"]["workerVersion"], version)

    def test_generated_wav_is_read_only(self):
        with tempfile.TemporaryDirectory() as folder:
            source_folder = Path(folder) / "source"; source_folder.mkdir()
            output_folder = Path(folder).resolve() / "output"; output_folder.mkdir()
            target = source_folder / "fixture.wav"
            with wave.open(str(target), "wb") as audio:
                audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(8000); audio.writeframes(b"\0\0" * 800)
            original = target.read_bytes()
            response = self.request("read_metadata", {"path": str(target.resolve())}, selected=[target])
            if response["ok"]:
                self.assertEqual(response["result"]["format"], "WAV")
                self.assertFalse(response["result"]["capabilities"]["writeTags"])
                save_response = self.request("save_metadata", {
                    "path": str(target.resolve()),
                    "outputPath": str(output_folder / "output.wav"),
                    "outputFolder": str(output_folder),
                    "signature": {
                        "fileSize": response["result"]["fileSize"],
                        "modifiedTimeNs": response["result"]["modifiedTimeNs"],
                    },
                    "patch": {"title": "must stay read-only"},
                }, selected=[target])
                self.assertFalse(save_response["ok"])
                self.assertEqual(save_response["error"]["code"], "READ_ONLY")
                self.assertEqual(target.read_bytes(), original)
            else:
                self.assertEqual(response["error"]["code"], "DEPENDENCY_MISSING")

    def test_rename_preview_restores_vietnamese_accents_from_original_filename(self):
        cases = [
            ("Anh Cha\u0306\u0309ng Sao Mà - Khang Viet", "Anh Chang Sao Ma", "Khang Viet",
             "Anh Chẳng Sao Mà - Khang Viet"),
            ("Đặng Thái - Mùa Hè", "Mùa He", "Dang Thai", "Mùa Hè - Đặng Thái"),
            ("Mà - Mã", "Ma", "Mã", "Ma - Mã"),
            ("Mà - Đạt", "Má", "Dat", "Má - Đạt"),
            ("Màu - Đạt", "Ma", "Other", "Ma - Other"),
        ]
        with tempfile.TemporaryDirectory() as folder:
            files = []
            for index, (stem, title, artist, _) in enumerate(cases):
                source = Path(folder) / f"{stem}.flac"
                source.touch()
                files.append({"fileId": str(index), "path": str(source.resolve()),
                              "metadata": {"title": title, "artist": [artist]}})
            response = self.request("rename_preview", {"template": "{title} - {artist}", "files": files}, selected=[file["path"] for file in files])
            self.assertTrue(response["ok"], response)
            self.assertEqual([Path(item["to"]).name for item in response["result"]["items"]],
                             [f"{expected}.flac" for *_, expected in cases])

    def test_rename_preview_preserves_exact_names_only_for_empty_metadata(self):
        cases = [
            ("01 Mo\u031b (feat. Ha\u0323\u0302u Vi).WAV", {}, None),
            ("02 [Live].FLAC", {"title": "", "artist": [], "album": None}, None),
            ("03 {Demo}.mp3", {"title": "  ", "artist": ["", "  "]}, None),
            ("04.m4a", {"title": "Mùa Hè"}, "Copy - Mùa Hè.m4a"),
            ("05.ogg", {"album": "Album"}, "Copy - Album.ogg"),
        ]
        with tempfile.TemporaryDirectory() as folder:
            files = []
            for index, (name, metadata, _) in enumerate(cases):
                source = Path(folder) / name
                source.touch()
                files.append({"fileId": str(index), "path": str(source.resolve()), "metadata": metadata})
            response = self.request("rename_preview", {"template": "Copy - {title}{album}", "files": files}, selected=[file["path"] for file in files])
            self.assertTrue(response["ok"], response)
            self.assertFalse(response["result"]["blocked"])
            for item, (_, _, expected) in zip(response["result"]["items"], cases, strict=True):
                self.assertEqual(Path(item["to"]).name, expected or Path(item["from"]).name)

    def test_rename_apply_creates_verified_output_copy_and_keeps_source(self):
        with tempfile.TemporaryDirectory() as folder:
            source_folder = Path(folder) / "source"; source_folder.mkdir()
            output_folder = Path(folder).resolve() / "output"; output_folder.mkdir()
            source = source_folder / "track.flac"
            source.write_bytes(b"read-only source bytes")
            before = hashlib.sha256(source.read_bytes()).hexdigest()
            details = source.stat()
            destination = output_folder / "01 - Track.flac"
            response = self.request("rename_apply", {"items": [{
                "from": str(source.resolve()), "to": str(destination), "outputFolder": str(output_folder),
                "signature": {"fileSize": details.st_size, "modifiedTimeNs": str(details.st_mtime_ns)},
                "collision": False,
            }]}, selected=[source])
            self.assertTrue(response["ok"])
            self.assertEqual(destination.read_bytes(), source.read_bytes())
            self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), before)
            other_folder = Path(folder).resolve() / "other-output"; other_folder.mkdir()
            changed = self.request("rename_apply", {"items": [{
                "from": str(source.resolve()), "to": str(output_folder / "second.flac"), "outputFolder": str(other_folder),
                "signature": {"fileSize": details.st_size, "modifiedTimeNs": str(details.st_mtime_ns)},
                "collision": False,
            }]}, selected=[source])
            self.assertFalse(changed["ok"])
            self.assertEqual(changed["error"]["code"], "OUTPUT_FOLDER_CHANGED")


if __name__ == "__main__":
    unittest.main()
