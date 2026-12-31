"""D05. Only child processes created by this suite receive SIGKILL."""

import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
import worker
from metadata import transactions as journal
from metadata.formats import MetadataError, file_signature
from metadata.integrity import audio_payload_digest


# Patch the operation in the child, outside the production worker protocol.
CHILD = """
import json, os, signal, sys
import worker
from metadata import transactions as j
case, payload = sys.argv[1], json.loads(sys.argv[2])
def stop():
    os.kill(os.getpid(), signal.SIGKILL)
def around(obj, name, predicate, before=False):
    original = getattr(obj, name)
    def hook(*args, **kwargs):
        if before and predicate(*args):
            stop()
        result = original(*args, **kwargs)
        if not before and predicate(*args):
            stop()
        return result
    setattr(obj, name, hook)
if case == 'R02':
    around(j.Transaction, 'write', lambda tx: tx.record['stage'] is None)
elif case == 'R03':
    around(j.Transaction, 'create', lambda tx, index: index == 0)
elif case == 'R04':
    around(j.Transaction, 'prepare', lambda tx: True)
elif case in ('R05', 'R08'):
    around(j.Transaction, 'link', lambda tx, index: index == int(case == 'R08'), True)
elif case in ('R06', 'R09', 'R24'):
    around(os, 'link', lambda src, dst: dst != 'link' and dst.endswith('.lrc') == (case == 'R09'))
elif case == 'R07':
    around(j.Transaction, 'advance', lambda tx: tx.record['count'] == 0, True)
elif case == 'R10':
    around(worker, 'audit', lambda *args: True)
elif case == 'R11':
    around(os, 'replace', lambda src, dst: j.read_record(src)['count'] == 1, True)
elif case == 'R22':
    around(os, 'unlink', lambda name: str(name).endswith('.flac'))
    j.recover(worker.Path(worker.DB_PATH).parent, payload['outputFolder'])
    sys.exit(1)
elif case == 'R25':
    def fail(*args):
        raise worker.sqlite3.OperationalError('test audit failure')
    worker.audit = fail
    around(j.Transaction, 'write', lambda tx: tx.record['state'] == 'complete')
elif case in ('R28', 'R29'):
    def pause(*args):
        print('locked', flush=True)
        sys.stdin.readline()
    if case == 'R28':
        around(j.Transaction, 'prepare', lambda tx: pause() or False)
    else:
        around(j.Transaction, 'reconcile', lambda tx: pause() or False, True)
        print(json.dumps(j.recover(worker.Path(worker.DB_PATH).parent, payload['outputFolder'])))
        sys.exit(0)
if case == 'R24':
    worker.rename_apply(payload)
else:
    worker.save(payload)
"""


@unittest.skipUnless(os.name == "posix", "Isolated SIGKILL and POSIX descriptor tests")
class PersistentRecovery(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixture = tempfile.TemporaryDirectory()
        cls.addClassCleanup(fixture.cleanup)
        cls.original = Path(fixture.name) / "test.flac"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "anullsrc", "-t", "0.1",
                        "-c:a", "flac", str(cls.original)], check=True)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.profile = self.root / "profile"
        self.profile.mkdir()
        self.output = self.root / "output"
        self.output.mkdir()
        self.source = self.root / "source" / "a.flac"
        self.source.parent.mkdir()
        self.source.write_bytes(self.original.read_bytes())
        self.audio = self.output / "a.flac"
        self.lrc = self.output / "a.lrc"
        self.database = str(self.profile / "library.sqlite3")
        self.payload = {"path": str(self.source), "outputPath": str(self.audio), "outputFolder": str(self.output),
                        "signature": file_signature(str(self.source)), "exportLrcSidecar": True,
                        "patch": {"syncedLyrics": "[00:00] test", "title": "Modified"}}
        self.env = {**os.environ, "MUSIC_METADATA_DB": self.database, "MUSIC_METADATA_DATA_DIR": str(self.profile)}
        patch = mock.patch.multiple(worker, DB_PATH=self.database, db=None)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(worker.cleanup)

    def tearDown(self):
        self.assertEqual(self.source.read_bytes(), self.original.read_bytes())
        if self.audio.exists() and not self.audio.is_symlink() and self.audio.read_bytes() != b"other":
            self.assertEqual(audio_payload_digest(str(self.source), "FLAC"), audio_payload_digest(str(self.audio), "FLAC"))

    def child(self, case, payload=None):
        return [sys.executable, "-c", CHILD, case, json.dumps(payload or self.payload)]

    def kill(self, case, payload=None):
        run = subprocess.run(self.child(case, payload), cwd=ROOT / "backend", env=self.env, timeout=10,
                             capture_output=True, text=True)
        self.assertEqual(run.returncode, -signal.SIGKILL, run.stderr)
        self.assertEqual(journal.discover_transactions(self.profile)["pending"], 1)

    def recover(self, key, remaining=1):
        result = journal.recover(self.profile, str(self.output))
        self.assertEqual(result[key], 1, result)
        self.assertEqual(journal.discover_transactions(self.profile)["pending"], remaining)

    def record(self):
        return next((self.profile / "transactions").glob("*.json"))

    def stage(self):
        return next(self.output.glob(".tagify-transaction-*"))

    def test_R01_creation_failure(self):
        (self.profile / "transactions").mkdir(mode=0o700)
        with mock.patch.object(os, "fsync", side_effect=OSError("journal disk full")):
            with self.assertRaises(MetadataError) as error:
                worker.save(self.payload)
        self.assertEqual(error.exception.code, "JOURNAL_UNAVAILABLE")
        self.assertEqual(list(self.output.iterdir()), [])
        self.recover("unresolved")

    def test_R02_creation_R04_prepared_R05_before_audio(self):
        for case in ("R02", "R04", "R05"):
            with self.subTest(case=case):
                self.kill(case)
                self.recover("aborted", 0)
                self.assertEqual(list(self.output.iterdir()), [])

    def test_R03_unverified_temporary(self):
        self.kill("R03")
        self.recover("unresolved")
        self.assertTrue((self.stage() / "0.flac").exists())
        self.assertFalse(self.audio.exists())

    def test_R06_audio_R07_intent_R08_before_lrc_R11_update_R21_repeat(self):
        for case in ("R06", "R07", "R08", "R11"):
            with self.subTest(case=case):
                self.kill(case)
                digest = hashlib.sha256(self.audio.read_bytes()).digest()
                for _ in range(2):
                    self.recover("partial")
                    self.assertEqual(hashlib.sha256(self.audio.read_bytes()).digest(), digest)
                    self.assertFalse(self.lrc.exists())
                    self.assertTrue((self.stage() / "1.lrc").exists())
                with self.assertRaises(MetadataError) as error:
                    worker.save(self.payload)
                self.assertEqual(error.exception.code, "OUTPUT_EXISTS")
                # Each subcase has an independent output and profile.
                self.output.rename(self.root / case)
                self.profile.rename(self.root / (case + "-profile"))
                self.profile.mkdir()
                self.output.mkdir()

    def test_R09_lrc_R10_after_audit(self):
        for case in ("R09", "R10"):
            with self.subTest(case=case):
                self.kill(case)
                self.recover("auditUnknown", 0)
                self.assertEqual(self.lrc.read_text(), "[00:00] test")
                self.assertEqual(set(self.output.iterdir()), {self.audio, self.lrc})
                self.assertEqual(journal.recover(self.profile, str(self.output))["auditUnknown"], 0)
                worker.cleanup()
                self.assertEqual(worker.database().execute("SELECT count(*) FROM audit_log").fetchone()[0], int(case == "R10"))
                worker.cleanup()
                self.output.rename(self.root / case)
                self.profile.rename(self.root / (case + "-profile"))
                self.profile.mkdir()
                self.output.mkdir()

    def test_R12_write_failure_after_link(self):
        original = journal.Transaction.write
        def fail(tx):
            if tx.record["count"] == 1:
                raise OSError("journal failure")
            original(tx)
        with mock.patch.object(journal.Transaction, "write", fail):
            with self.assertRaises(MetadataError) as error:
                worker.save(self.payload)
        self.assertEqual(error.exception.code, "PARTIAL_PUBLISH")
        self.recover("partial")
        self.assertFalse(self.lrc.exists())

    def test_R13_corrupt_R14_missing_fields(self):
        self.kill("R04")
        path = self.record()
        original = journal.read_record(path)
        for field in ("count", "root", "id", "files", "stage"):
            data = original.copy()
            del data[field]
            path.write_bytes(journal.encode({"data": data, "checksum": hashlib.sha256(journal.encode(data)).hexdigest()}))
            self.recover("unresolved")
            self.assertTrue((self.stage() / "0.flac").exists())
        path.write_bytes(b"{")
        self.recover("unresolved")

    def test_torn_update_uses_last_durable_intent(self):
        self.kill("R06")
        self.record().with_suffix(".next").write_bytes(b'{"data":')
        self.recover("partial")
        self.assertTrue(self.audio.exists())
        self.assertFalse(self.lrc.exists())

    def test_R15_cleanup_failure(self):
        original_link = os.link
        def deny_lrc(src, dst, **kwargs):
            if str(dst).endswith(".lrc"):
                raise PermissionError("destination denied")
            return original_link(src, dst, **kwargs)
        with mock.patch.object(os, "link", deny_lrc), mock.patch.object(os, "unlink", wraps=os.unlink) as unlink:
            with self.assertRaises(MetadataError) as error:
                worker.save(self.payload)
            self.assertTrue(all(call.args[0] in {"source", "link"} for call in unlink.call_args_list))
        self.assertEqual(error.exception.code, "PARTIAL_PUBLISH")
        self.recover("partial")
        self.assertTrue(self.audio.exists())
        self.assertFalse(self.lrc.exists())

    def test_completed_cleanup_failure_is_recoverable(self):
        unlink = os.unlink

        def deny_cleanup(path, **kwargs):
            if path not in {"source", "link"}:
                raise PermissionError("denied")
            return unlink(path, **kwargs)

        with mock.patch.object(os, "unlink", side_effect=deny_cleanup):
            saved = worker.save(self.payload)
        self.assertEqual(saved["publication"]["state"], "published")
        self.assertTrue(saved["publication"]["warnings"])
        self.recover("completed", 0)
        self.assertEqual(set(self.output.iterdir()), {self.audio, self.lrc})

    def test_R16_destination_replaced(self):
        self.kill("R06")
        self.audio.unlink()
        self.audio.write_bytes(b"other")
        self.recover("unresolved")
        self.assertEqual(self.audio.read_bytes(), b"other")
        self.assertFalse(self.lrc.exists())

    def test_R17_identity_mismatch_and_missing_temp(self):
        self.kill("R04")
        temp = self.stage() / "1.lrc"
        temp.unlink()
        self.recover("unresolved")
        temp.write_bytes(b"other")
        self.recover("unresolved")
        self.assertEqual(temp.read_bytes(), b"other")
        self.assertTrue((self.stage() / "0.flac").exists())

    def test_R18_symlink_and_path_replacement(self):
        self.kill("R04")
        stage = self.stage()
        old = self.root / "backup"
        stage.rename(old)
        stage.symlink_to(old, target_is_directory=True)
        self.recover("unresolved")
        self.assertTrue((old / "0.flac").exists())
        stage.unlink()
        old.rename(stage)
        self.audio.symlink_to(self.source)
        self.recover("unresolved")
        self.assertTrue(self.audio.is_symlink())

    def test_R19_missing_or_moved_output_R20_permission(self):
        self.kill("R04")
        moved = self.output.rename(self.root / "moved")
        self.recover("unresolved")
        self.output.mkdir()
        self.recover("unresolved")
        self.output.rmdir()
        moved.rename(self.output)
        with mock.patch.object(os, "access", return_value=False):
            self.recover("unresolved")
        self.recover("aborted", 0)

    def test_R22_recovery_interruption(self):
        self.kill("R04")
        self.kill("R22")
        self.recover("aborted", 0)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_R23_batch_partial_success(self):
        worker.save({**self.payload, "batchSave": True})
        original = self.audio.read_bytes()
        self.kill("R06", {**self.payload, "batchSave": True, "outputPath": str(self.output / "second.flac")})
        self.recover("partial")
        self.assertEqual(self.audio.read_bytes(), original)
        self.assertEqual(journal.read_record(self.record())["op"], "batch")
        self.assertFalse((self.output / "second.lrc").exists())

    def test_R24_rename(self):
        items = [{"from": str(self.source), "to": str(self.output / name), "outputFolder": str(self.output),
                  "signature": self.payload["signature"]} for name in ("one.flac", "two.flac")]
        self.kill("R24", {"items": items})
        self.recover("partial")
        self.assertEqual((self.output / "one.flac").read_bytes(), self.original.read_bytes())
        self.assertFalse((self.output / "two.flac").exists())

    def test_R25_audit_failure(self):
        self.kill("R25")
        self.recover("auditFailed", 0)
        self.assertTrue(self.audio.exists() and self.lrc.exists())
        self.assertEqual(worker.database().execute("SELECT count(*) FROM audit_log").fetchone()[0], 0)

    def test_R26_restart_without_output(self):
        self.kill("R04")
        before = self.record().read_bytes()
        run = subprocess.run([sys.executable, "backend/worker.py"], cwd=ROOT, env=self.env,
                             input='{"action":"ping"}\n', capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(run.stdout)["result"]["recovery"], {"pending": 1})
        self.assertEqual(self.record().read_bytes(), before)
        self.assertTrue((self.stage() / "0.flac").exists())
        self.assertEqual(journal.recover(self.profile, str(self.root / "unrelated"))["pending"], 1)
        self.recover("aborted", 0)

    def test_R27_cleanup(self):
        saved = worker.save(self.payload)
        self.assertEqual(saved["audit"]["state"], "recorded")
        self.assertEqual(saved["publication"]["warnings"], [])
        self.assertEqual(set(self.output.iterdir()), {self.audio, self.lrc})
        self.assertEqual(list((self.profile / "transactions").iterdir()), [])

    def test_R28_active_writer_R29_parallel_recovery(self):
        for case in ("R28", "R29"):
            with self.subTest(case=case):
                if case == "R29":
                    self.audio.unlink()
                    self.lrc.unlink()
                    self.kill("R04")
                with subprocess.Popen(self.child(case), cwd=ROOT / "backend", env=self.env, stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as proc:
                    try:
                        self.assertEqual(proc.stdout.readline().strip(), "locked")
                        self.assertTrue(journal.recover(self.profile, str(self.output))["unavailable"])
                        with self.assertRaises(MetadataError):
                            worker.save({**self.payload, "outputPath": str(self.output / "other.flac")})
                    finally:
                        out, err = proc.communicate(timeout=10)
                    self.assertEqual(proc.returncode, 0, err)
                    if case == "R29":
                        self.assertEqual(json.loads(out)["aborted"], 1)
                self.assertEqual(journal.discover_transactions(self.profile)["pending"], 0)
