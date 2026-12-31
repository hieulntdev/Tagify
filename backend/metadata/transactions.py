"""Output write-ahead records. Discovery never consults a path from a record."""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import sys
import time
import uuid
from contextlib import ExitStack, contextmanager
from pathlib import Path

from .formats import MetadataError, SUPPORTED_EXTENSIONS
from .output import TRANSACTION_STAGE_PREFIX
from .profile import check_acl, private_file

MAX_RECORDS = 128
MAX_BYTES = 4 * 1024 * 1024
MAX_STORAGE = 16 * 1024 * 1024
RECORD_NAME = re.compile(r"([0-9a-f]{32})\.(json|next)")
NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
NONBLOCK = getattr(os, "O_NONBLOCK", 0)
DIRECTORY = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | NOFOLLOW


def require(condition):
    if not condition:
        raise ValueError("Invalid transaction evidence.")


def identity(info):
    return [info.st_dev, info.st_ino, getattr(info, "st_birthtime_ns", 0)]


def private_identity(info):
    require(stat.S_ISDIR(info.st_mode) and not getattr(info, "st_reparse_tag", 0))
    if os.name == "posix":
        require(info.st_uid == os.getuid() and info.st_mode & 0o077 == 0)
    return identity(info)


def sync_directory(path):
    if os.name == "posix":
        fd = os.open(path, DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


@contextmanager
def locked(folder):
    # One stable lock per profile. Replacing a JSON file must never replace its lock.
    try:
        folder.mkdir(mode=0o700, parents=True)
    except FileExistsError:
        pass
    else:
        sync_directory(folder.parent)
    folder_id = private_identity(folder.lstat())
    if os.name == "nt":
        import msvcrt
        fd = os.open(folder / ".lock", os.O_CREAT | os.O_RDWR, 0o600)
    else:
        import fcntl
        fd = os.open(folder, DIRECTORY)
    try:
        if os.name == "nt":
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        else:
            require(identity(os.fstat(fd)) == folder_id)
            check_acl(fd)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def inventory(folder):
    records = {}
    size = 0
    with os.scandir(folder) as entries:
        for entry in entries:
            if os.name == "nt" and entry.name == ".lock":
                continue
            match = RECORD_NAME.fullmatch(entry.name)
            require(match and (match[1] in records or len(records) < MAX_RECORDS))
            info = entry.stat(follow_symlinks=False)
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= MAX_BYTES)
            if os.name == "posix" and (sys.platform == "darwin" or info.st_uid != os.getuid() or info.st_mode & 0o077):
                with private_file(entry.path):
                    pass
            size += info.st_size
            require(size <= MAX_STORAGE)
            records.setdefault(match[1], set()).add(match[2])
    return records, size


def encode(record):
    return json.dumps(record, sort_keys=True, separators=(",", ":")).encode("ascii")


def valid_id(value):
    return (isinstance(value, list) and len(value) == 3
            and all(type(n) is int and n >= 0 for n in value) and value[1] != 0)


def validate(record, key):
    require(set(record) == {"v", "id", "op", "created", "root", "folder", "stage", "files", "state", "count", "audit"})
    require(type(record["v"]) is int and record["v"] == 1 and record["id"] == key)
    require(uuid.UUID(key).version == 4)
    require(type(record["created"]) is int and record["created"] > 0)
    root = record["root"]
    require(os.path.isabs(root) and os.path.normpath(root) == root and "\0" not in root)
    require(valid_id(record["folder"]) and (record["stage"] is None or valid_id(record["stage"])))
    files, state, count = record["files"], record["state"], record["count"]
    require(isinstance(files, list) and files and type(count) is int and 0 <= count <= len(files))
    require(record["op"] in ("save", "batch", "rename"))
    require(state in ("preparing", "publishing", "published", "complete", "aborted", "discarding"))
    require(record["audit"] in ("pending", "recorded", "failed", "unknown", "none"))
    require((record["audit"] == "none") == (record["op"] == "rename"))
    if state in ("preparing", "aborted", "discarding"):
        require(count == 0)
        if state == "discarding":
            require(record["stage"] is not None)
    else:
        require(record["stage"] is not None)
        require(count < len(files) if state == "publishing" else count == len(files))
    if record["op"] != "rename":
        require(len(files) <= 2)
        if len(files) == 2:
            require(files[1]["name"] == os.path.splitext(files[0]["name"])[0] + ".lrc")
        require((state == "complete") == (record["audit"] != "pending"))
    names = set()
    for index, entry in enumerate(files):
        name = entry["name"]
        require(name not in ("", ".", "..") and not re.search(r"[/\0]", name))
        require(os.name != "nt" or not re.search(r"[:\\]", name))
        require(name not in names)
        names.add(name)
        suffix = Path(name).suffix.lower()
        if index == 1 and record["op"] != "rename":
            require(suffix == ".lrc")
        else:
            require(suffix in SUPPORTED_EXTENSIONS)
        if state in ("preparing", "aborted"):
            require(set(entry) == {"name"})
        else:
            require(set(entry) == {"name", "id", "size", "mtime", "hash"} and valid_id(entry["id"]))
            require(type(entry["size"]) is int and entry["size"] >= 0 and type(entry["mtime"]) is int)
            require(re.fullmatch(r"[0-9a-f]{64}", entry["hash"]))


def read_record(path):
    fd = os.open(path, os.O_RDONLY | NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        raw = stream.read(MAX_BYTES + 1)
    require(len(raw) <= MAX_BYTES)
    envelope = json.loads(raw)
    record = envelope["data"]
    require(set(envelope) == {"data", "checksum"} and envelope["checksum"] == hashlib.sha256(encode(record)).hexdigest())
    validate(record, path.stem)
    return record


def stat_at(path, directory):
    if directory is not None:
        return os.stat(path.name, dir_fd=directory, follow_symlinks=False)
    return path.lstat()


def evidence(path, directory=None):
    info = stat_at(path, directory)
    require(stat.S_ISREG(info.st_mode) and not getattr(info, "st_reparse_tag", 0))
    fd = os.open(path if directory is None else path.name, os.O_RDONLY | NOFOLLOW | NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as stream:
        opened = os.fstat(fd)
        require(stat.S_ISREG(opened.st_mode) and identity(info) == identity(opened))
        require((info.st_size, info.st_mtime_ns, info.st_ctime_ns) ==
                (opened.st_size, opened.st_mtime_ns, opened.st_ctime_ns))
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
        after = os.fstat(fd)
        require((after.st_size, after.st_mtime_ns, after.st_ctime_ns) ==
                (opened.st_size, opened.st_mtime_ns, opened.st_ctime_ns))
        return {"id": identity(info), "size": info.st_size, "mtime": info.st_mtime_ns, "hash": digest}


def matches(path, entry, directory=None):
    try:
        info = stat_at(path, directory)
    except FileNotFoundError:
        return False
    require(stat.S_ISREG(info.st_mode) and identity(info) == entry["id"])
    require(info.st_size == entry["size"] and info.st_mtime_ns == entry["mtime"])
    require(evidence(path, directory) == {k: entry[k] for k in ("id", "size", "mtime", "hash")})
    return True


class Transaction:
    def __init__(self, folder, record):
        self.folder = folder
        self.record = record
        self.path = folder / (record["id"] + ".json")
        self.root = Path(record["root"])
        self.stage = self.root / (TRANSACTION_STAGE_PREFIX + record["id"])
        self.files = record["files"]
        self.temporary = [self.stage / (str(i) + Path(item["name"]).suffix) for i, item in enumerate(self.files)]
        self.destinations = [self.root / item["name"] for item in self.files]
        self.created = {}
        self.broken = False

    def write(self):
        self.broken = True
        validate(self.record, self.path.stem)
        raw = encode({"data": self.record, "checksum": hashlib.sha256(encode(self.record)).hexdigest()})
        require(len(raw) <= MAX_BYTES)
        pending = self.path.with_suffix(".next")
        fd = os.open(pending, os.O_CREAT | os.O_EXCL | os.O_WRONLY | NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(pending, self.path)
        sync_directory(self.folder)
        self.broken = False

    def check_scope(self):
        require(os.path.realpath(self.root) == str(self.root))
        info = self.root.lstat()
        require(stat.S_ISDIR(info.st_mode) and not getattr(info, "st_reparse_tag", 0))
        require(identity(info) == self.record["folder"])
        require(os.access(self.root, os.R_OK | os.W_OK | os.X_OK))
        require(not self.root.is_relative_to(self.folder.parent) and not self.folder.parent.is_relative_to(self.root))

    @contextmanager
    def directories(self, with_stage=False):
        self.check_scope()
        stage_fd = None
        if os.name != "posix":
            if with_stage:
                require(private_identity(self.stage.lstat()) == self.record["stage"])
            yield None, None
            return
        with ExitStack() as stack:
            output_fd = os.open(self.root, DIRECTORY)
            stack.callback(os.close, output_fd)
            require(identity(os.fstat(output_fd)) == self.record["folder"])
            if with_stage:
                stage_fd = os.open(self.stage.name, DIRECTORY, dir_fd=output_fd)
                stack.callback(os.close, stage_fd)
                require(private_identity(os.fstat(stage_fd)) == self.record["stage"])
                check_acl(stage_fd)
            yield output_fd, stage_fd

    def begin(self, destinations):
        self.check_scope()
        require(all(str(path) == dst for path, dst in zip(self.destinations, destinations)))
        if any(os.path.lexists(path) for path in self.destinations):
            raise MetadataError("OUTPUT_EXISTS", "The Output file already exists and was not overwritten.")
        self.write()
        self.stage.mkdir(mode=0o700)
        self.record["stage"] = private_identity(self.stage.lstat())
        sync_directory(self.root)
        self.write()

    def create(self, index):
        path = self.temporary[index]
        flags = os.O_CREAT | os.O_EXCL | os.O_RDWR | NOFOLLOW
        with self.directories(with_stage=True) as (_, stage_fd):
            fd = os.open(path if stage_fd is None else path.name, flags, 0o600, dir_fd=stage_fd)
        self.created[path] = identity(os.fstat(fd))
        return fd, str(path)

    def prepare(self):
        prepared = []
        with self.directories(with_stage=True) as (_, stage_fd):
            for item, temp in zip(self.files, self.temporary):
                require(identity(stat_at(temp, stage_fd)) == self.created[temp])
                proof = evidence(temp, stage_fd)
                require(proof["id"] == self.created[temp])
                prepared.append({**item, **proof})
            if stage_fd is not None:
                os.fsync(stage_fd)
        self.files = self.record["files"] = prepared
        self.record["state"] = "publishing"
        self.write()

    def link(self, index):
        temp, dest = self.temporary[index], self.destinations[index]
        with self.directories(with_stage=True) as (output_fd, stage_fd):
            info = stat_at(temp, stage_fd)
            require(identity(info) == self.files[index]["id"] and info.st_nlink == 1)
            require(info.st_size == self.files[index]["size"] and info.st_mtime_ns == self.files[index]["mtime"])
            if stage_fd is None:
                os.link(temp, dest)
            else:
                os.link(temp.name, dest.name, src_dir_fd=stage_fd, dst_dir_fd=output_fd, follow_symlinks=False)

    def advance(self):
        self.record["count"] += 1
        if self.record["count"] == len(self.files):
            self.record["state"] = "published"
        self.write()

    def cleanup(self):
        with self.directories() as (output_fd, _):
            try:
                stage_id = private_identity(stat_at(self.stage, output_fd))
            except FileNotFoundError:
                return
            require(stage_id == self.record["stage"])
        with self.directories(with_stage=True) as (output_fd, stage_fd):
            self.remove_staged_files(stage_fd)
            require(private_identity(stat_at(self.stage, output_fd)) == stage_id)
            if output_fd is None:
                self.stage.rmdir()
            else:
                os.rmdir(self.stage.name, dir_fd=output_fd)

    def remove_staged_files(self, stage_fd):
        # Only the private staging directory is eligible. Never unlink an Output name.
        expected = {path.name for path in self.temporary}
        with os.scandir(self.stage if stage_fd is None else stage_fd) as entries:
            require(all(entry.name in expected for entry in entries))
        verified = []
        for index, path in enumerate(self.temporary):
            try:
                info = stat_at(path, stage_fd)
            except FileNotFoundError:
                continue
            require(stat.S_ISREG(info.st_mode))
            if self.created:
                require(identity(info) == self.created.get(path))
            else:
                require("id" in self.files[index])
                require(matches(path, self.files[index], stage_fd))
            require(info.st_nlink == (2 if self.record["state"] == "complete" else 1))
            verified.append((path, identity(info)))
        for path, expected_id in verified:
            require(identity(stat_at(path, stage_fd)) == expected_id)
            os.unlink(path if stage_fd is None else path.name, dir_fd=stage_fd)

    def finish(self, audit="none"):
        self.check_scope()
        require(not self.broken)
        if self.record["state"] in ("preparing", "aborted"):
            self.record["state"] = "aborted"
        elif self.record["state"] != "discarding":
            require(self.record["state"] in ("published", "complete"))
            with self.directories() as (output_fd, _):
                require(all(matches(path, item, output_fd) for path, item in zip(self.destinations, self.files)))
            self.record.update(state="complete", audit=audit)
        self.write()
        self.cleanup()
        sync_directory(self.root)
        self.path.unlink()
        sync_directory(self.folder)

    def reconcile(self):
        self.check_scope()
        if self.record["state"] in ("preparing", "aborted", "discarding"):
            require(not any(os.path.lexists(path) for path in self.destinations))
            if self.record["state"] != "discarding":
                require(not any(os.path.lexists(path) for path in self.temporary))
            self.finish()
            return "aborted"
        with self.directories() as (output_fd, _):
            present = [matches(path, item, output_fd) for path, item in zip(self.destinations, self.files)]
        count = self.record["count"]
        require(all(present[:count]) and not any(present[count + 1:]))
        if not all(present):
            with self.directories(with_stage=True) as (_, stage_fd):
                for path, item, exists in zip(self.temporary, self.files, present):
                    require(matches(path, item, stage_fd) and stat_at(path, stage_fd).st_nlink == (2 if exists else 1))
            if any(present):
                return "partial"
            self.record["state"] = "discarding"
            self.finish()
            return "aborted"
        audit = self.record["audit"]
        if audit == "pending":
            audit = "unknown"
        self.record.update(state="published", count=len(self.files))
        self.finish(audit)
        return "auditUnknown" if audit == "unknown" else "auditFailed" if audit == "failed" else "completed"


@contextmanager
def transaction(profile, destinations, operation):
    folder = Path(profile).resolve() / "transactions"
    with ExitStack() as stack:
        try:
            root = Path(destinations[0]).parent
            require(not root.is_relative_to(folder.parent) and not folder.parent.is_relative_to(root))
            stack.enter_context(locked(folder))
            records, size = inventory(folder)
            require(len(records) < MAX_RECORDS and size + 2 * MAX_BYTES <= MAX_STORAGE)
            for key, extensions in records.items():
                if "json" not in extensions:
                    continue
                try:
                    previous = read_record(folder / (key + ".json"))
                except (ValueError, TypeError, KeyError, RecursionError):
                    continue
                if previous["root"] == str(root) and any(str(root / item["name"]) in destinations for item in previous["files"]):
                    raise MetadataError("RECOVERY_REQUIRED", "This Output has a pending operation. Select the folder again to review it.")
            record = {"v": 1, "id": uuid.uuid4().hex, "op": operation, "created": time.time_ns(),
                      "root": str(root), "folder": identity(root.lstat()), "stage": None,
                      "files": [{"name": Path(path).name} for path in destinations],
                      "state": "preparing", "count": 0, "audit": "none" if operation == "rename" else "pending"}
            tx = Transaction(folder, record)
            tx.begin(destinations)
        except (ValueError, OSError) as exc:
            raise MetadataError("JOURNAL_UNAVAILABLE", "Cannot safely start an Output transaction. Check the profile and pending recovery.") from exc
        try:
            yield tx
        except Exception:
            if tx.record["state"] == "preparing" and not tx.broken:
                try:
                    tx.finish()
                except (ValueError, OSError) as exc:
                    raise MetadataError("CLEANUP_FAILED", "Output preparation stopped. Select Output again to review pending cleanup.") from exc
            raise


def discover_transactions(profile):
    folder = Path(profile) / "transactions"
    try:
        private_identity(folder.lstat())
        with locked(folder):
            records, _ = inventory(folder)
            return {"pending": len(records)}
    except FileNotFoundError:
        return {"pending": 0}
    except (ValueError, OSError):
        return {"pending": 0, "unavailable": True}


def recover(profile, output):
    folder = Path(profile).resolve() / "transactions"
    result = {"pending": 0, "partial": 0, "unresolved": 0, "aborted": 0, "completed": 0, "auditUnknown": 0, "auditFailed": 0}
    try:
        if not os.path.lexists(folder):
            return result
        with locked(folder):
            records, _ = inventory(folder)
            for key, extensions in records.items():
                try:
                    require("json" in extensions)
                    record = read_record(folder / (key + ".json"))
                    if record["root"] != output:
                        result["pending"] += 1
                        continue
                    tx = Transaction(folder, record)
                    tx.check_scope()
                    if os.path.lexists(tx.stage):
                        require(private_identity(tx.stage.lstat()) == record["stage"])
                    if "next" in extensions:
                        # The unpublished update has no authority over Output.
                        tx.path.with_suffix(".next").unlink()
                    result[tx.reconcile()] += 1
                except (ValueError, OSError, TypeError, KeyError, RecursionError):
                    result["unresolved"] += 1
    except (ValueError, OSError):
        result["unavailable"] = True
    return result
