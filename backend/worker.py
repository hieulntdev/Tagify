#!/usr/bin/env python3
"""Long-lived JSON Lines metadata worker. Stdout is protocol-only."""

from __future__ import annotations

import hashlib
import atexit
import json
import os
import re
import socket
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import unicodedata
import uuid
from contextlib import ExitStack, contextmanager
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Optional

from metadata.formats import (
    MetadataError, SUPPORTED_EXTENSIONS, file_signature, read_metadata,
    artwork_thumbnail, staged_artwork, write_metadata, validate_lrc, text_list,
    cleanup_temporary, publish_outputs,
)
from metadata.transactions import discover_transactions, recover, transaction
from metadata.file_access import ImportAccess, invalid_source, read_selected
from metadata.output import OutputPaths, name_key, probe_links
from metadata.profile import secure_database, secure_database_side_files
from metadata.provider_http import acoustid_response

WORKER_VERSION = "1.4.0"
DB_PATH = os.environ.get("MUSIC_METADATA_DB")
db: Optional[sqlite3.Connection] = None
pending_audits: dict[str, tuple[str, list[str]]] = {}
retried_audits: set[str] = set()
import_access: Optional[ImportAccess] = None


def cleanup() -> None:
    global db
    if db is not None:
        db.close()
        db = None


def handle_termination(_signum: int, _frame: Any) -> None:
    cleanup()
    raise SystemExit(0)


atexit.register(cleanup)
for termination_signal in (signal.SIGINT, signal.SIGTERM):
    signal.signal(termination_signal, handle_termination)


def respond(message: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def diagnostic(message: str) -> None:
    sys.stderr.write(message.rstrip() + "\n")
    sys.stderr.flush()


def database() -> Optional[sqlite3.Connection]:
    global db
    if not DB_PATH:
        return None
    if db is None:
        secure_database(Path(DB_PATH))
        db = sqlite3.connect(DB_PATH)
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)")
        db.execute("""CREATE TABLE IF NOT EXISTS library_cache (
            path TEXT PRIMARY KEY, file_size INTEGER NOT NULL, modified_ns INTEGER NOT NULL,
            record_json TEXT NOT NULL, scanned_at TEXT NOT NULL
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, action TEXT NOT NULL,
            path_hash TEXT, fields TEXT, result TEXT NOT NULL, error_code TEXT
        )""")
        db.execute("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (1, datetime('now'))")
        db.commit()
        secure_database_side_files(Path(DB_PATH))
    return db


def clear_cache(payload: dict[str, Any]) -> dict[str, int]:
    conn = database()
    if conn is None:
        raise MetadataError("CACHE_UNAVAILABLE", "The library cache is unavailable.")
    with conn:
        count = conn.execute("DELETE FROM library_cache").rowcount
    return {"records": count}


def fpcalc_status(payload: dict[str, Any]) -> dict[str, bool]:
    try:
        resolve_fpcalc(payload.get("configuredPath"))
    except MetadataError:
        return {"available": False}
    return {"available": True}


def cache_record(record: dict[str, Any]) -> None:
    conn = database()
    if conn is None: return
    conn.execute(
        "INSERT OR REPLACE INTO library_cache(path,file_size,modified_ns,record_json,scanned_at) VALUES(?,?,?,?,datetime('now'))",
        (record["absolutePath"], record["fileSize"], record["modifiedTimeNs"], json.dumps(record, ensure_ascii=False)),
    )
    conn.commit()


def audit(action: str, path: str, fields: list[str], result: str, error_code: Optional[str] = None) -> None:
    conn = database()
    if conn is None:
        raise MetadataError("AUDIT_UNAVAILABLE", "Audit database unavailable.")
    path_hash = hashlib.sha256(os.path.realpath(path).encode("utf-8", "surrogatepass")).hexdigest()
    with conn:
        conn.execute(
            "INSERT INTO audit_log(created_at,action,path_hash,fields,result,error_code) VALUES(datetime('now'),?,?,?,?,?)",
            (action, path_hash, json.dumps(fields), result, error_code),
        )


def retry_audit(payload: dict[str, Any]) -> dict[str, Any]:
    audit_id = payload.get("auditId")
    if audit_id in retried_audits:
        return {"auditId": audit_id, "state": "recorded"}
    if audit_id not in pending_audits:
        raise MetadataError("AUDIT_EXPIRED", "No pending audit with this ID in this session.")
    path, fields = pending_audits[audit_id]
    audit("save", path, fields, "saved")
    del pending_audits[audit_id]
    retried_audits.add(audit_id)
    return {"auditId": audit_id, "state": "recorded"}


def stable_id(path: str) -> str:
    return hashlib.sha256(path.encode("utf-8", "surrogatepass")).hexdigest()[:24]


def validate_regular_file(path: str, allowed_roots: Optional[list[str]] = None) -> str:
    if not isinstance(path, str) or "\x00" in path:
        raise MetadataError("INVALID_PATH", "The file path is invalid.")
    real_path = os.path.realpath(path)
    if allowed_roots:
        roots = [os.path.realpath(root) for root in allowed_roots]
        if not any(os.path.commonpath([real_path, root]) == root for root in roots):
            raise MetadataError("INVALID_PATH", "The file is outside the selected import location.")
    if not os.path.isfile(real_path):
        raise MetadataError("FILE_NOT_FOUND", "The file no longer exists or is not a regular file.")
    return real_path


def output_overlap(first, second):
    first, second = os.path.normcase(first), os.path.normcase(second)
    try:
        return os.path.commonpath([first, second]) in {first, second}
    except ValueError:
        return False  # Different Windows drives cannot overlap.


def validate_output_destination(source_path, output, path, index):
    source_folder = os.path.dirname(os.path.realpath(source_path))
    if output_overlap(output.folder, source_folder):
        raise MetadataError("OUTPUT_OVERLAPS_SOURCE", "Output Folder must be separate from the source location.")
    destination = output.check(path, index if DB_PATH else None)
    if Path(destination).suffix.lower() != Path(source_path).suffix.lower():
        raise MetadataError("INVALID_OUTPUT_PATH", "Output must keep the source file extension.")
    return destination


def check_output_names(payload):
    output = OutputPaths(payload.get("outputFolder"))
    errors = []
    for entry_index, paths in enumerate(payload["entries"]):
        try:
            for index, path in enumerate(paths):
                output.check(path, entry_index if payload.get("rename") else index)
        except MetadataError as exc:
            errors.append(error_object(exc))
        else:
            errors.append(None)
    return errors


def preflight_output(output):
    if DB_PATH and output_overlap(output.folder, str(Path(DB_PATH).parent.resolve())):
        raise MetadataError("INVALID_OUTPUT_PATH", "Choose an Output Folder outside the application profile.")
    probe_links(output)


def authorize_import(payload):
    paths = payload.get("paths")
    if not isinstance(paths, list) or not paths or len(paths) > 2000:
        raise invalid_source()
    return import_access.authorize(paths, payload.get("directory") is True, payload.get("recursive") is True)


def reset_import(payload):
    import_access.clear(keep_pending=payload.get("keepPending") is True)


@contextmanager
def source_access(path):
    if import_access is None:
        yield validate_regular_file(path), None
    else:
        with import_access.read(path) as stream:
            yield path, stream


def read_source(payload):
    with source_access(payload.get("path")) as (path, stream):
        return {**read_metadata(path, stream=stream), "fileId": stable_id(path)}


def source_thumbnail(payload):
    with source_access(payload.get("path")) as (path, stream):
        return artwork_thumbnail(path, payload["imageHash"], stream=stream)


def scan(payload: dict[str, Any]) -> dict[str, Any]:
    paths = payload.get("paths") or []
    if not isinstance(paths, list) or not all(isinstance(item, str) for item in paths):
        raise MetadataError("INVALID_REQUEST", "paths must be a list of selected locations.")
    discovered = import_access.discover(paths, payload.get("recursive") is not False)
    files = sorted(discovered, key=str.casefold)
    records, errors = [], []
    for index, path in enumerate(files):
        try:
            with read_selected(path, *discovered[path]) as stream:
                import_access.active[path] = discovered[path]
                record = read_metadata(path, include_artwork=False, stream=stream)
                record["fileId"] = stable_id(path)
                cache_record(record)
                records.append(record)
        except Exception as exc:
            errors.append({"path": os.path.basename(path), "error": error_object(exc)})
        progress = {"event": "scan-progress", "processed": index + 1, "total": len(files), "path": os.path.basename(path)}
        if "scanId" in payload:
            progress["scanId"] = payload["scanId"]
        respond(progress)
    return {"records": records, "errors": errors, "discovered": len(files)}


def preview_changes(payload: dict[str, Any]) -> dict[str, Any]:
    with source_access(payload.get("path")) as (path, stream):
        current = file_signature(path, stream)
        record = read_metadata(path, include_artwork=False, stream=stream)
    expected = payload.get("signature") or {}
    conflict = expected.get("fileSize") != current["fileSize"] or str(expected.get("modifiedTimeNs")) != current["modifiedTimeNs"]
    patch = payload.get("patch")
    if patch is None:
        patch = {}
    elif not isinstance(patch, dict):
        raise MetadataError("INVALID_REQUEST", "patch must be an object.")
    artwork_operation = payload.get("artworkOperation")
    if artwork_operation is not None and not isinstance(artwork_operation, dict):
        raise MetadataError("INVALID_REQUEST", "artworkOperation must be an object or null.")
    changes = []
    for field, after in patch.items():
        before = record["metadata"].get(field, "")
        if before != after:
            changes.append({"field": field, "before": before, "after": after})
    if artwork_operation and artwork_operation.get("mode") in {"replace", "remove"}:
        changes.append({"field": "artwork", "before": f"{len(record['artwork'])} embedded image(s)", "after": artwork_operation["mode"]})
    return {"path": path, "changes": changes, "conflict": conflict, "writable": record["capabilities"]["writeTags"], "readOnlyReason": record["capabilities"].get("readOnlyReason")}


def save(payload: dict[str, Any]) -> dict[str, Any]:
    with ExitStack() as stack:
        return save_with_audit(payload, stack)


def save_with_audit(payload: dict[str, Any], stack: ExitStack) -> dict[str, Any]:
    path, source_stream = stack.enter_context(source_access(payload.get("path")))
    output = OutputPaths(payload.get("outputFolder"))
    output_path = validate_output_destination(path, output, payload.get("outputPath"), 0)
    expected = payload.get("signature") or {}
    patch = payload.get("patch") or {}
    artwork_operation = payload.get("artworkOperation")
    try:
        # Close the gap between the initial conflict check and the
        # copy writer's own in-flight identity check.
        current = file_signature(path, source_stream)
        if current["fileSize"] != expected.get("fileSize") or current["modifiedTimeNs"] != str(expected.get("modifiedTimeNs")):
            raise MetadataError("FILE_CHANGED", "The file changed while the save was being prepared. Re-read it before saving.")
        plain = patch.get("lyrics") if "lyrics" in patch else None
        synced = patch.get("syncedLyrics") if "syncedLyrics" in patch else None
        synced_lines = 0
        if synced:
            synced_lines = validate_lrc(str(synced))
        if "lyrics" in patch or "syncedLyrics" in patch:
            diagnostic("[Lyrics] Source: editor/LRCLIB draft")
            diagnostic(f"[Lyrics] Plain: {'Available' if plain else 'Empty' if plain == '' else 'Unchanged'}")
            diagnostic(f"[Lyrics] Synced: {'Available' if synced else 'Empty' if synced == '' else 'Unchanged'}")
            diagnostic(f"[Lyrics] Synced lines: {synced_lines}")
        export_lrc = bool(payload.get("exportLrcSidecar"))
        destinations = [output_path]
        if synced and export_lrc:
            destinations.append(output.check(os.path.splitext(output_path)[0] + ".lrc", 1 if DB_PATH else None))
        if not payload.get("batchSave"):
            preflight_output(output)
        tx = None
        if DB_PATH:
            operation = "batch" if payload.get("batchSave") else "save"
            tx = stack.enter_context(transaction(Path(DB_PATH).parent, destinations, operation))
        record = write_metadata(path, output_path, patch, artwork_operation, export_lrc, tx, source_stream=source_stream)
        record["fileId"] = hashlib.sha256(output_path.encode("utf-8", "surrogatepass")).hexdigest()[:24]
        if "lyrics" in patch or "syncedLyrics" in patch:
            family = record.get("format", "UNKNOWN")
            fields = {"FLAC": "LYRICS/UNSYNCEDLYRICS (+SYNCEDLYRICS compatibility)", "OGG": "LYRICS/UNSYNCEDLYRICS (+SYNCEDLYRICS compatibility)", "OPUS": "LYRICS/UNSYNCEDLYRICS (+SYNCEDLYRICS compatibility)", "MP3": "USLT", "AIFF": "USLT", "M4A": "©lyr"}
            diagnostic(f"[Lyrics] Output format: {family}")
            diagnostic(f"[Lyrics] Embedded field/frame: {fields.get(family, 'Unsupported')}")
        if "lyrics" in patch or "syncedLyrics" in patch:
            diagnostic("[Lyrics] Embedded write: Success")
            diagnostic("[Lyrics] Read-back verification: Passed")
            diagnostic(f"[Lyrics] External LRC: {'Written and verified' if record.get('lyricsSidecarPath') else 'Not requested'}")
    except Exception as exc:
        if "lyrics" in patch or "syncedLyrics" in patch:
            diagnostic(f"[Lyrics] Save/read-back verification: Failed ({getattr(exc, 'code', 'WRITE_FAILED')})")
        try:
            code = getattr(exc, "code", "WRITE_FAILED")
            audit("save", path, list(patch), "conflict" if code == "FILE_CHANGED" else "failed", code)
        except (sqlite3.Error, OSError, MetadataError):
            diagnostic("Could not record failed save.")
        raise

    publication = record["publication"]
    result = {"record": record, "outputPath": output_path, "sidecarPath": record.get("lyricsSidecarPath"),
              "publication": publication, "audit": {"state": "recorded"}}
    try:
        audit("save", path, list(patch), "saved")
    except (sqlite3.Error, OSError, MetadataError) as exc:
        audit_id = uuid.uuid4().hex
        pending_audits[audit_id] = (path, list(patch))
        result["audit"] = {"state": "failed", "auditId": audit_id}
        publication["warnings"].append("Output saved and verified. Audit log failed.")
    if tx:
        finish_publication(tx, publication, result["audit"]["state"])
    return result


def finish_publication(tx, publication, audit_state="none"):
    try:
        tx.finish(audit_state)
    except (OSError, ValueError):
        publication["warnings"].append("Output was published. Final verification or cleanup needs review. Select Output again.")


INVALID_FILENAME = '<>:"/\\|?*\x00'


def sanitize_filename(value: str) -> str:
    cleaned = "".join("_" if char in INVALID_FILENAME or ord(char) < 32 else char for char in value)
    cleaned = cleaned.strip().rstrip(".")
    return cleaned or "Untitled"


VIETNAMESE_MARKS = set("\u0300\u0301\u0302\u0303\u0309\u031b\u0323\u0306")


def fold_vietnamese(value: str) -> str:
    # Keep one character per NFC position so matches map back to the original spelling.
    def base(char: str) -> str:
        if char in "đĐ":
            return "d"
        lower = char.lower()
        parts = unicodedata.normalize("NFD", lower)
        if parts[0] in "aeiouy" and VIETNAMESE_MARKS.issuperset(parts[1:]):
            return parts[0]
        return lower if len(lower) == 1 else char

    return "".join(base(char) for char in value)


def restore_filename_accents(value: str, stem: str, folded_stem: str) -> str:
    value = unicodedata.normalize("NFC", value)
    if not value:
        return value
    pattern = r"(?<!\w)" + re.escape(fold_vietnamese(value)) + r"(?!\w)"
    spellings = set()
    for match in re.finditer(pattern, folded_stem):
        original = stem[match.start():match.end()]
        if any(not char.isascii() and char.lower() != source.lower()
               for char, source in zip(value, original)):
            continue
        spellings.add("".join(source.upper() if char.isupper() else source.lower()
                              for char, source in zip(value, original)))
    return spellings.pop() if len(spellings) == 1 else value


def render_template(template: str, metadata: dict[str, Any], original_stem: str = "",
                    *, fallback_to_stem: bool = False) -> str:
    values = dict(metadata)
    stem = unicodedata.normalize("NFC", original_stem)
    artists = values.get("artist") or []
    if not stem.isascii():
        folded_stem = fold_vietnamese(stem)
        values["title"] = restore_filename_accents(str(values.get("title") or ""), stem, folded_stem)
        artists = [restore_filename_accents(artist, stem, folded_stem) for artist in artists]
    values["artist"] = ", ".join(artists)
    values["albumArtist"] = ", ".join(values.get("albumArtist") or [])
    result = template
    tokens = re.findall(r"\{([A-Za-z]+)(?::(\d+))?\}", template)
    has_value = False
    for field, width in tokens:
        value = str(values.get(field, "") or "")
        has_value = has_value or bool(value.strip())
        if width and value.isdigit(): value = value.zfill(int(width))
        result = result.replace("{" + field + (":" + width if width else "") + "}", value)
    if "{" in result or "}" in result: raise MetadataError("INVALID_TEMPLATE", "Rename template contains an unknown token.")
    if fallback_to_stem and tokens and not has_value and not result.strip(" -_–—.,()[]"):
        return sanitize_filename(stem)
    return sanitize_filename(result)


def rename_preview(payload: dict[str, Any]) -> dict[str, Any]:
    template = payload.get("template", "")
    items, destinations = [], set()
    for entry in payload.get("files", []):
        with source_access(entry["path"]) as (path, _):
            source = Path(path)
        metadata = entry.get("metadata") or {}
        if any(text.strip() for value in metadata.values() for text in text_list(value)):
            name = render_template(template, metadata, source.stem,
                                   fallback_to_stem=source.suffix.lower() == ".wav")
            new_name = name + source.suffix
        else:
            new_name = source.name
        destination = os.path.join(os.path.dirname(path), new_name)
        destination_key = name_key(new_name)
        collision = destination_key in destinations
        destinations.add(destination_key)
        items.append({
            "fileId": entry["fileId"], "from": path, "to": destination,
            "signature": entry.get("signature") or {}, "collision": collision,
            "changed": path != destination,
        })
    return {"items": items, "blocked": any(item["collision"] for item in items)}


def rename_apply(payload: dict[str, Any]) -> dict[str, Any]:
    items = payload.get("items") or []
    if any(item.get("collision") for item in items): raise MetadataError("RENAME_COLLISION", "Rename preview contains a collision.")
    if not items:
        return rename_copies([], None)
    output = OutputPaths(items[0].get("outputFolder"))
    plan, destinations = [], set()
    for index, item in enumerate(items):
        if item.get("outputFolder") != output.folder:
            raise MetadataError("OUTPUT_FOLDER_CHANGED", "All renamed copies must use the selected Output Folder.")
        with source_access(item["from"]) as (source, stream):
            current = file_signature(source, stream)
        expected = item.get("signature") or {}
        if current["fileSize"] != expected.get("fileSize") or current["modifiedTimeNs"] != str(expected.get("modifiedTimeNs")):
            raise MetadataError("FILE_CHANGED", "A source file changed after the rename preview.")
        destination = validate_output_destination(source, output, item.get("to"), index)
        key = name_key(os.path.basename(destination))
        if key in destinations:
            raise MetadataError("RENAME_COLLISION", "Multiple sources map to the same Output filename.")
        destinations.add(key)
        plan.append((source, destination, current))
    preflight_output(output)
    with ExitStack() as stack:
        tx = None
        if DB_PATH and plan:
            tx = stack.enter_context(transaction(Path(DB_PATH).parent, [item[1] for item in plan], "rename"))
        return rename_copies(plan, tx)


def rename_copies(plan, tx):
    pairs = []
    renamed = []
    try:
        for index, (source, destination, current) in enumerate(plan):
            if tx:
                descriptor, temporary_path = tx.create(index)
            else:
                descriptor, temporary_path = tempfile.mkstemp(prefix=".copy-",
                    suffix=Path(destination).suffix, dir=os.path.dirname(destination))
            pairs.append((temporary_path, destination))
            if tx or import_access:
                with os.fdopen(descriptor, "wb") as candidate_file, source_access(source) as (_, checked_stream), _open_copy_input(source, checked_stream) as source_file:
                    shutil.copyfileobj(source_file, candidate_file)
                    candidate_file.flush()
                    if os.name == "posix":
                        info = os.fstat(source_file.fileno())
                        os.fchmod(candidate_file.fileno(), info.st_mode & 0o777)
                        os.utime(candidate_file.fileno(), ns=(info.st_atime_ns, info.st_mtime_ns))
                    os.fsync(candidate_file.fileno())
                    source_digest = _stream_digest(source_file)
                    if file_signature(source, source_file) != current:
                        raise MetadataError("FILE_CHANGED", "A source file changed while it was being copied.")
            else:
                os.close(descriptor)
                shutil.copy2(source, temporary_path)
                with open(temporary_path, "rb") as candidate_file:
                    os.fsync(candidate_file.fileno())
                source_digest = _file_digest(source)
            if source_digest != _file_digest(temporary_path):
                raise MetadataError("COPY_VERIFY_FAILED", "The renamed copy did not match its source.")
            with source_access(source) as (_, check):
                if file_signature(source, check) != current:
                    raise MetadataError("FILE_CHANGED", "A source file changed while it was being copied.")
            renamed.append({"from": source, "to": destination, "fileId": stable_id(destination)})
    except BaseException as exc:
        warnings = [] if tx else cleanup_temporary([temporary for temporary, _ in pairs])
        if warnings:
            raise MetadataError("CLEANUP_FAILED", " ".join(warnings)) from exc
        raise
    publication = publish_outputs(pairs, tx)
    if tx:
        finish_publication(tx, publication)
    return {"renamed": renamed, "publication": publication}


@contextmanager
def _open_copy_input(path, stream):
    if stream:
        yield stream
    else:
        with open(path, "rb") as source:
            yield source


def _stream_digest(source):
    source.seek(0)
    digest = hashlib.sha256()
    for chunk in iter(lambda: source.read(1024 * 1024), b""):
        digest.update(chunk)
    return digest.hexdigest()


def _file_digest(path: str) -> str:
    with open(path, "rb") as source:
        return _stream_digest(source)


def common_fpcalc_paths() -> list[str]:
    if sys.platform == "darwin":
        return ["/opt/homebrew/bin/fpcalc", "/usr/local/bin/fpcalc", "/usr/bin/fpcalc"]
    if os.name == "nt":
        candidates = []
        for variable in ("ProgramFiles", "ProgramFiles(x86)"):
            root = os.environ.get(variable)
            if root:
                candidates.append(os.path.join(root, "Chromaprint", "fpcalc.exe"))
        user_profile = os.environ.get("USERPROFILE")
        if user_profile:
            candidates.append(os.path.join(user_profile, "scoop", "shims", "fpcalc.exe"))
        chocolatey = os.environ.get("ChocolateyInstall")
        if chocolatey:
            candidates.append(os.path.join(chocolatey, "bin", "fpcalc.exe"))
        return candidates
    return ["/usr/local/bin/fpcalc", "/usr/bin/fpcalc", "/snap/bin/fpcalc"]


def _executable_file(candidate: Any) -> Optional[str]:
    if not isinstance(candidate, str) or not candidate.strip() or "\x00" in candidate:
        return None
    expanded = os.path.abspath(os.path.expanduser(candidate.strip()))
    if os.path.isfile(expanded) and os.access(expanded, os.X_OK):
        return os.path.realpath(expanded)
    return None


def resolve_fpcalc(configured_path: Any = None) -> str:
    """Resolve fpcalc without relying on the often-minimal desktop PATH."""
    candidates = [configured_path]
    candidates.extend(os.environ.get(name) for name in ("FPCALC_PATH", "CHROMAPRINT_FPCALC"))
    path_match = shutil.which("fpcalc")
    if path_match:
        candidates.append(path_match)
    candidates.extend(common_fpcalc_paths())
    for candidate in candidates:
        resolved = _executable_file(candidate)
        if resolved:
            return resolved
    raise MetadataError(
        "DEPENDENCY_MISSING",
        "Chromaprint fpcalc was not found. Install it with 'brew install chromaprint' on macOS, "
        "or set the fpcalc executable path in Settings.",
    )


def fingerprint(payload: dict[str, Any]) -> dict[str, Any]:
    with source_access(payload.get("path")) as (path, stream):
        return generate_fingerprint(path, stream, payload.get("configuredPath"))


def generate_fingerprint(path, stream, configured_path):
    binary = resolve_fpcalc(configured_path)
    try:
        with ExitStack() as stack:
            options = {}
            if stream and os.name == "posix":
                path = f"/dev/fd/{stream.fileno()}"
                options["pass_fds"] = (stream.fileno(),)
            elif stream:
                folder = stack.enter_context(tempfile.TemporaryDirectory(dir=Path(DB_PATH).parent if DB_PATH else None))
                path = os.path.join(folder, "source" + Path(path).suffix)
                with open(path, "xb") as copy:
                    shutil.copyfileobj(stream, copy)
            result = subprocess.run([binary, "-json", path], capture_output=True, text=True, timeout=120, check=True, **options)
        output = json.loads(result.stdout)
    except subprocess.TimeoutExpired as exc:
        raise MetadataError("FINGERPRINT_TIMEOUT", "Fingerprint generation timed out after 120 seconds.") from exc
    except subprocess.CalledProcessError as exc:
        raise MetadataError("FINGERPRINT_FAILED", "fpcalc could not process this audio file.") from exc
    except (OSError, UnicodeError) as exc:
        raise MetadataError("FINGERPRINT_FAILED", "fpcalc could not be started.") from exc
    except (json.JSONDecodeError, TypeError) as exc:
        raise MetadataError("FINGERPRINT_INVALID", "fpcalc returned invalid JSON output.") from exc
    duration = output.get("duration") if isinstance(output, dict) else None
    fingerprint_value = output.get("fingerprint") if isinstance(output, dict) else None
    if not isinstance(duration, (int, float)) or duration <= 0 or not isinstance(fingerprint_value, str) or not fingerprint_value:
        raise MetadataError("FINGERPRINT_INVALID", "fpcalc did not return a valid duration and fingerprint.")
    return {"duration": int(round(duration)), "fingerprint": fingerprint_value, "executable": binary}


def acoustid(payload: dict[str, Any]) -> dict[str, Any]:
    api_key = payload.get("apiKey")
    if not api_key: raise MetadataError("API_KEY_MISSING", "Add an AcoustID API key in Settings first.")
    duration = payload.get("duration")
    fingerprint_value = payload.get("fingerprint")
    if not isinstance(duration, (int, float)) or duration <= 0 or not isinstance(fingerprint_value, str) or not fingerprint_value:
        raise MetadataError("FINGERPRINT_INVALID", "A valid fingerprint and duration are required for AcoustID lookup.")
    # POST keeps the API key out of URLs, proxy logs, and exception messages.
    params = urllib.parse.urlencode({"client": api_key, "meta": "recordings+releasegroups+compress", "duration": int(round(duration)), "fingerprint": fingerprint_value}).encode("ascii")
    request = urllib.request.Request(
        "https://api.acoustid.org/v2/lookup", data=params, method="POST",
        headers={"User-Agent": f"Tagify/{WORKER_VERSION}", "Content-Type": "application/x-www-form-urlencoded"},
    )
    try:
        result = json.loads(acoustid_response(request))
    except urllib.error.HTTPError as exc:
        if exc.code == 429:
            raise MetadataError("RATE_LIMITED", "AcoustID rate limit reached. Wait and try again.") from exc
        if exc.code in {401, 403}:
            raise MetadataError("API_KEY_INVALID", "AcoustID rejected the configured API key.") from exc
        raise MetadataError("NETWORK_ERROR", f"AcoustID returned HTTP {exc.code}.") from exc
    except (TimeoutError, socket.timeout) as exc:
        raise MetadataError("NETWORK_TIMEOUT", "AcoustID lookup timed out.") from exc
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, (TimeoutError, socket.timeout)):
            raise MetadataError("NETWORK_TIMEOUT", "AcoustID lookup timed out.") from exc
        raise MetadataError("NETWORK_ERROR", "AcoustID lookup failed.") from exc
    except (json.JSONDecodeError, UnicodeError, ValueError, EOFError, OSError) as exc:
        raise MetadataError("SERVICE_RESPONSE_INVALID", "AcoustID returned an invalid response.") from exc
    if not isinstance(result, dict):
        raise MetadataError("SERVICE_RESPONSE_INVALID", "AcoustID returned an invalid response.")
    if result.get("status") != "ok":
        raise MetadataError("ACOUSTID_ERROR", "AcoustID rejected the lookup request.")
    if not isinstance(result.get("results", []), list):
        raise MetadataError("SERVICE_RESPONSE_INVALID", "AcoustID returned invalid match results.")
    return result


def error_object(exc: Exception) -> dict[str, Any]:
    if not isinstance(exc, MetadataError):
        return {"code": "INTERNAL_ERROR", "message": "The metadata worker encountered an unexpected error."}
    result = {"code": exc.code, "message": str(exc)}
    if isinstance(exc.details, dict) and "state" in exc.details:
        result["details"] = {"state": exc.details["state"], "targets": [
            {"state": target["state"]} for target in exc.details.get("targets", [])
        ]}
    return result


ACTIONS = {
    "check_output_names": check_output_names,
    "preflight_output": lambda payload: preflight_output(OutputPaths(payload.get("outputFolder"))),
    "recover_output": lambda payload: recover(Path(DB_PATH).parent, payload["outputFolder"]) if DB_PATH else {},
    "scan": scan,
    "clear_cache": clear_cache,
    "fpcalc_status": fpcalc_status,
    "authorize_import": authorize_import,
    "cancel_import": lambda _: import_access.pending.clear(),
    "reset_import": reset_import,
    "artwork_thumbnail": source_thumbnail,
    "read_metadata": read_source,
    "preview_changes": preview_changes,
    "save_metadata": save,
    "retry_audit": retry_audit,
    "stage_artwork": lambda payload: staged_artwork(validate_regular_file(payload.get("path", ""))),
    "rename_preview": rename_preview,
    "rename_apply": rename_apply,
    "fingerprint": fingerprint,
    "acoustid": acoustid,
}


def main() -> None:
    global import_access
    import_access = ImportAccess()
    database()
    for line in sys.stdin:
        try:
            message = json.loads(line)
            request_id = message.get("requestId")
            action = message.get("action")
            payload = message.get("payload") or {}
            if action == "ping":
                from metadata.formats import mutagen
                result = {"workerVersion": WORKER_VERSION, "mutagenAvailable": _mutagen_available(),
                          "mutagenVersion": getattr(mutagen, "version_string", None)}
                if DB_PATH:
                    result["recovery"] = discover_transactions(Path(DB_PATH).parent)
            elif action == "shutdown":
                respond({"requestId": request_id, "ok": True, "result": {"stopped": True}}); break
            elif action in ACTIONS: result = ACTIONS[action](payload)
            else: raise MetadataError("UNKNOWN_ACTION", "Unknown worker action.")
            respond({"requestId": request_id, "ok": True, "result": result})
        except json.JSONDecodeError:
            diagnostic("Ignored malformed JSON request.")
        except Exception as exc:
            request_id = locals().get("request_id")
            if isinstance(exc, MetadataError):
                diagnostic(f"Worker error [{exc.code}].")
            else:
                diagnostic("Unexpected worker error.")
            respond({"requestId": request_id, "ok": False, "error": error_object(exc)})
    cleanup()


def _mutagen_available() -> bool:
    try:
        from metadata.formats import mutagen
        return mutagen is not None
    except Exception:
        return False


if __name__ == "__main__":
    # Piped JSONL must retain Unicode when launched on Windows without a console.
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    try:
        main()
    except (OSError, sqlite3.Error):
        diagnostic("The metadata worker could not open the application profile.")
        raise SystemExit(1)
