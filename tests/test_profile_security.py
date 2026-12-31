import os
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import worker


@unittest.skipUnless(os.name == "posix", "POSIX mode verification")
class ProfileSecurityTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "darwin", "macOS extended ACL")
    def test_deny_only_acl_is_preserved(self):
        from metadata.profile import private_file
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "settings.json"
            file.touch(mode=0o600)
            subprocess.run(["chmod", "+a", "everyone deny write", file], check=True)
            with private_file(file):
                self.assertIn(b" deny ", subprocess.check_output(["ls", "-le", file]))

    @unittest.skipUnless(sys.platform == "darwin", "macOS extended ACL")
    def test_granting_acl_is_rejected_without_rewriting_permissions(self):
        from metadata.profile import private_profile, private_file
        with tempfile.TemporaryDirectory() as folder:
            profile = Path(folder) / "profile"
            private_profile(profile)
            subprocess.run(["chmod", "+a", "everyone allow list,search,file_inherit,directory_inherit", profile], check=True)
            inherited = profile / "settings.json"
            inherited.touch(mode=0o600)
            for path in (profile, inherited):
                self.assertIn(b" allow ", subprocess.check_output(["ls", "-lde", path]))
            with self.assertRaises(PermissionError):
                private_profile(profile)
            with self.assertRaises(PermissionError):
                with private_file(inherited):
                    self.fail("unexpected access")
            self.assertIn(b"inherited", subprocess.check_output(["ls", "-lde", inherited]))

    def test_legacy_database_and_live_sqlite_side_files_are_private(self):
        with tempfile.TemporaryDirectory() as folder:
            profile = Path(folder) / "profile"
            profile.mkdir(mode=0o755)
            path = profile / "library.sqlite3"
            with sqlite3.connect(path) as existing:
                existing.execute("CREATE TABLE preserved (item TEXT)")
                existing.execute("INSERT INTO preserved VALUES ('legacy')")
            path.chmod(0o644)
            with patch.object(worker, "DB_PATH", str(path)), patch.object(worker, "db", None):
                try:
                    db = worker.database()
                    self.assertEqual(db.execute("SELECT item FROM preserved").fetchone(), ("legacy",))
                    for name in ("library.sqlite3", "library.sqlite3-wal", "library.sqlite3-shm"):
                        info = (profile / name).stat()
                        self.assertEqual(stat.S_IMODE(info.st_mode), 0o600, name)
                        self.assertEqual(info.st_uid, os.getuid(), name)
                    self.assertEqual(stat.S_IMODE(profile.stat().st_mode), 0o700)
                finally:
                    worker.cleanup()

    def test_symlink_is_refused_without_opening_external_db(self):
        with tempfile.TemporaryDirectory() as folder:
            profile = Path(folder) / "profile"
            profile.mkdir()
            real = Path(folder) / "outside.sqlite3"
            real.write_bytes(b"outside")
            real.chmod(0o644)
            path = profile / "library.sqlite3"
            path.symlink_to(real)
            with patch.object(worker, "DB_PATH", str(path)), patch.object(worker, "db", None):
                with self.assertRaises(OSError):
                    worker.database()
            self.assertEqual(real.read_bytes(), b"outside")
            self.assertEqual(stat.S_IMODE(real.stat().st_mode), 0o644)
