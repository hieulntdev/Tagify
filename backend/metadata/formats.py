"""Canonical tag adapters for supported Mutagen containers."""

from __future__ import annotations

import base64
import errno
from contextlib import contextmanager
import hashlib
import io
import os
import re
import shutil
import stat
import struct
import tempfile
from pathlib import Path
from typing import Any, Optional

from PIL import Image

from .integrity import IntegrityError, assert_integrity, integrity_snapshot
from .output import MetadataError, OutputPaths, output_error

try:
    import mutagen
    from mutagen.aiff import AIFF
    from mutagen.flac import FLAC, Picture
    from mutagen.id3 import APIC, COMM, TXXX, UFID, USLT
    from mutagen.mp3 import MP3
    from mutagen.mp4 import MP4, MP4Cover
    from mutagen.oggopus import OggOpus
    from mutagen.oggvorbis import OggVorbis
except ImportError:  # pragma: no cover - exercised through worker startup
    mutagen = None


SUPPORTED_EXTENSIONS = {".flac", ".mp3", ".m4a", ".mp4", ".ogg", ".oga", ".opus", ".aif", ".aiff", ".wav"}
ARRAY_FIELDS = {"artist", "albumArtist", "genre", "composer"}

VORBIS_KEYS = {
    "title": "title", "artist": "artist", "album": "album", "albumArtist": "albumartist",
    "genre": "genre", "date": "date", "trackNumber": "tracknumber", "trackTotal": "tracktotal",
    "discNumber": "discnumber", "discTotal": "disctotal", "composer": "composer", "comment": "comment",
    "lyrics": "lyrics", "syncedLyrics": "syncedlyrics", "musicBrainzRecordingId": "musicbrainz_trackid",
    "musicBrainzReleaseId": "musicbrainz_albumid", "musicBrainzArtistId": "musicbrainz_artistid",
}
ID3_TEXT = {
    "title": "TIT2", "artist": "TPE1", "album": "TALB", "albumArtist": "TPE2", "genre": "TCON",
    "date": "TDRC", "composer": "TCOM",
}
MP4_KEYS = {
    "title": "\xa9nam", "artist": "\xa9ART", "album": "\xa9alb", "albumArtist": "aART",
    "genre": "\xa9gen", "date": "\xa9day", "composer": "\xa9wrt", "comment": "\xa9cmt",
    "lyrics": "\xa9lyr", "musicBrainzRecordingId": "----:com.apple.iTunes:MusicBrainz Track Id",
    "musicBrainzReleaseId": "----:com.apple.iTunes:MusicBrainz Album Id",
    "musicBrainzArtistId": "----:com.apple.iTunes:MusicBrainz Artist Id",
}


def require_mutagen() -> None:
    if mutagen is None:
        raise MetadataError("DEPENDENCY_MISSING", "Mutagen is unavailable in the metadata worker.")


def split_pair(value: Any) -> tuple[str, str]:
    if not value:
        return "", ""
    text = str(value[0] if isinstance(value, list) else value)
    parts = text.split("/", 1)
    return parts[0], parts[1] if len(parts) > 1 else ""


def text_list(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return [str(item) for item in value if str(item)]
    if hasattr(value, "text"):
        return [str(item) for item in value.text if str(item)]
    return [str(value)] if str(value) else []


def scalar(value: Any) -> str:
    values = text_list(value)
    return values[0] if values else ""


LRC_TIMESTAMP = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")
LRC_METADATA_TAG = re.compile(r"^\[(?:ar|al|ti|au|by|length|offset|re):", re.IGNORECASE)


def is_synced_lyrics(value: Any) -> bool:
    """Return whether text contains at least one valid LRC line timestamp."""
    for match in LRC_TIMESTAMP.finditer(str(value or "")):
        if int(match.group(2)) < 60:
            return True
    return False


def split_lyrics_values(values: Any) -> tuple[str, str]:
    """Select one plain and one raw LRC value without converting either one."""
    plain = ""
    synced = ""
    for value in text_list(values):
        if is_synced_lyrics(value):
            if not synced:
                synced = value
        elif not plain:
            plain = value
    return plain, synced


def file_signature(path: str, stream=None) -> dict[str, Any]:
    stat = os.fstat(stream.fileno()) if stream else os.stat(path, follow_symlinks=True)
    canonical = path if stream else os.path.realpath(path)
    state = f"{canonical}\0{stat.st_size}\0{stat.st_mtime_ns}".encode("utf-8", "surrogatepass")
    return {
        "fileSize": stat.st_size,
        "modifiedTime": stat.st_mtime * 1000,
        # String avoids precision loss when the value crosses the JSON/JavaScript boundary.
        "modifiedTimeNs": str(stat.st_mtime_ns),
        "fingerprintOfFileState": hashlib.sha256(state).hexdigest(),
    }


def classify(audio: Any, extension: str) -> str:
    if extension == ".wav":
        return "WAV"
    if isinstance(audio, FLAC): return "FLAC"
    if isinstance(audio, MP3): return "MP3"
    if isinstance(audio, MP4): return "M4A"
    if isinstance(audio, OggOpus): return "OPUS"
    if isinstance(audio, OggVorbis): return "OGG"
    if isinstance(audio, AIFF): return "AIFF"
    return extension.lstrip(".").upper() or "UNKNOWN"


def technical(audio: Any) -> dict[str, Any]:
    info = getattr(audio, "info", None)
    return {
        "codec": type(info).__name__.replace("Info", "") if info else "Unknown",
        "sampleRate": getattr(info, "sample_rate", None),
        "bitDepth": getattr(info, "bits_per_sample", None),
        "bitRate": getattr(info, "bitrate", None),
        "durationSeconds": round(float(getattr(info, "length", 0) or 0), 3),
        "channels": getattr(info, "channels", None),
    }


def read_vorbis(tags: Any) -> dict[str, Any]:
    result = {}
    for field, key in VORBIS_KEYS.items():
        value = text_list(tags.get(key, []))
        result[field] = value if field in ARRAY_FIELDS else (value[0] if value else "")
    # DATE is the canonical Vorbis field, but older taggers commonly emit YEAR.
    # Treat YEAR as a read alias without rewriting or deleting that original tag.
    if not result["date"]:
        result["date"] = scalar(tags.get("year", []))
    for prefix in ("track", "disc"):
        number, combined_total = split_pair(tags.get(prefix + "number"))
        result[prefix + "Number"] = number
        # A separate total takes precedence even when the number contains a slash.
        result[prefix + "Total"] = result[prefix + "Total"] or combined_total
    # Navidrome scans LYRICS/UNSYNCEDLYRICS and parses LRC timestamps itself.
    # Keep the editor's two values independent while accepting older files that
    # used only SYNCEDLYRICS.
    plain, compatible_synced = split_lyrics_values(tags.get("lyrics", []))
    alternate_plain, _ = split_lyrics_values(tags.get("unsyncedlyrics", []))
    _ignored_plain, legacy_synced = split_lyrics_values(tags.get("syncedlyrics", []))
    result["lyrics"] = alternate_plain or plain
    result["syncedLyrics"] = compatible_synced or legacy_synced
    return result


def read_id3(tags: Any) -> dict[str, Any]:
    result = {field: [] if field in ARRAY_FIELDS else "" for field in VORBIS_KEYS}
    if not tags: return result
    for field, frame_id in ID3_TEXT.items():
        values = text_list(tags.get(frame_id))
        result[field] = values if field in ARRAY_FIELDS else (values[0] if values else "")
    result["trackNumber"], result["trackTotal"] = split_pair(tags.get("TRCK"))
    result["discNumber"], result["discTotal"] = split_pair(tags.get("TPOS"))
    comments = tags.getall("COMM")
    lyrics = tags.getall("USLT")
    primary_comment = next((frame for frame in comments if frame.lang == "eng" and not frame.desc), comments[0] if comments else None)
    result["comment"] = scalar(primary_comment) if primary_comment else ""
    primary_plain = next((frame for frame in lyrics if not is_synced_lyrics(getattr(frame, "text", "")) and frame.lang == "eng" and not frame.desc), None)
    if primary_plain is None:
        primary_plain = next((frame for frame in lyrics if not is_synced_lyrics(getattr(frame, "text", ""))), None)
    primary_lrc = next((frame for frame in lyrics if is_synced_lyrics(getattr(frame, "text", ""))), None)
    result["lyrics"] = getattr(primary_plain, "text", "") if primary_plain else ""
    result["syncedLyrics"] = getattr(primary_lrc, "text", "") if primary_lrc else ""
    synced = tags.getall("SYLT")
    primary_synced = next((frame for frame in synced if frame.lang == "eng" and not frame.desc), synced[0] if synced else None)
    if primary_synced and not result["syncedLyrics"]:
        result["syncedLyrics"] = "\n".join(
            f"[{milliseconds // 60000:02d}:{(milliseconds % 60000) / 1000:06.3f}]{line}"
            for line, milliseconds in primary_synced.text
        )
    for frame in tags.getall("TXXX"):
        key = frame.desc.lower()
        if key == "musicbrainz album id": result["musicBrainzReleaseId"] = scalar(frame)
        elif key == "musicbrainz artist id": result["musicBrainzArtistId"] = scalar(frame)
    for frame in tags.getall("UFID"):
        if frame.owner == "http://musicbrainz.org": result["musicBrainzRecordingId"] = frame.data.decode("utf-8", "replace")
    return result


def decode_mp4_freeform(value: Any) -> str:
    if not value: return ""
    raw = value[0] if isinstance(value, list) else value
    return bytes(raw).decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)


def read_mp4(tags: Any) -> dict[str, Any]:
    result = {field: [] if field in ARRAY_FIELDS else "" for field in VORBIS_KEYS}
    if not tags: return result
    for field, key in MP4_KEYS.items():
        value = tags.get(key, [])
        if key.startswith("----"):
            result[field] = decode_mp4_freeform(value)
        elif field == "lyrics":
            plain, synced = split_lyrics_values(value)
            result["lyrics"] = plain
            result["syncedLyrics"] = synced
        else:
            values = text_list(value)
            result[field] = values if field in ARRAY_FIELDS else (values[0] if values else "")
    track = tags.get("trkn", [(0, 0)])[0]
    disc = tags.get("disk", [(0, 0)])[0]
    result["trackNumber"], result["trackTotal"] = str(track[0] or ""), str(track[1] or "")
    result["discNumber"], result["discTotal"] = str(disc[0] or ""), str(disc[1] or "")
    return result


def validate_lrc(value: str) -> int:
    """Validate timestamps without rewriting user-provided LRC text."""
    previous = -1.0
    timed_lines = 0
    for line_number, line in enumerate(str(value).splitlines(), 1):
        stripped = line.strip()
        if not stripped or LRC_METADATA_TAG.match(stripped):
            continue
        matches = list(LRC_TIMESTAMP.finditer(line))
        if not matches:
            raise MetadataError("LRC_INVALID", f"Synced lyrics line {line_number} has no valid timestamp.")
        timed_lines += 1
        for match in matches:
            seconds = int(match.group(1)) * 60 + int(match.group(2)) + float(f"0.{match.group(3) or '0'}")
            if int(match.group(2)) >= 60:
                raise MetadataError("LRC_INVALID", f"Synced lyrics line {line_number} has an invalid timestamp.")
            if seconds < previous:
                raise MetadataError("LRC_INVALID", f"Synced lyrics line {line_number} is earlier than the previous timestamp.")
            previous = seconds
    if str(value).strip() and not timed_lines:
        raise MetadataError("LRC_INVALID", "Synced lyrics do not contain a timestamped line.")
    return timed_lines


def image_dimensions(data: bytes) -> tuple[Optional[int], Optional[int]]:
    try:
        if data.startswith(b"\x89PNG") and len(data) >= 24:
            return struct.unpack(">II", data[16:24])
        if data.startswith(b"\xff\xd8"):
            index = 2
            while index + 9 < len(data):
                if data[index] != 0xFF: index += 1; continue
                marker = data[index + 1]
                length = int.from_bytes(data[index + 2:index + 4], "big")
                if marker in range(0xC0, 0xC4):
                    return int.from_bytes(data[index + 7:index + 9], "big"), int.from_bytes(data[index + 5:index + 7], "big")
                index += max(2, length + 2)
    except (ValueError, struct.error):
        pass
    return None, None


def thumbnail_data_url(data: bytes) -> Optional[str]:
    """Decode only in the worker and bound the image passed to the grid."""
    try:
        with Image.open(io.BytesIO(data), formats=("JPEG", "PNG", "GIF", "WEBP", "BMP")) as image:
            if image.width * image.height > 64_000_000:
                return None
            image.thumbnail((64, 64), Image.Resampling.LANCZOS)
            thumbnail = image.convert("RGBA")
            thumbnail.info.clear()
            output = io.BytesIO()
            thumbnail.save(output, format="PNG")
            return "data:image/png;base64," + base64.b64encode(output.getvalue()).decode("ascii")
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        return None


def embedded_pictures(audio: Any, family: str) -> list[tuple[int, str, bytes, str]]:
    raw_items: list[tuple[int, str, bytes, str]] = []
    if family == "FLAC":
        raw_items = [(pic.type, pic.mime, pic.data, pic.desc) for pic in audio.pictures]
    elif family in {"MP3", "AIFF"} and audio.tags:
        raw_items = [(pic.type, pic.mime, pic.data, pic.desc) for pic in audio.tags.getall("APIC")]
    elif family == "M4A" and audio.tags:
        for cover in audio.tags.get("covr", []):
            mime = "image/png" if getattr(cover, "imageformat", None) == MP4Cover.FORMAT_PNG else "image/jpeg"
            raw_items.append((3, mime, bytes(cover), "Front cover"))
    elif family in {"OGG", "OPUS"} and audio.tags:
        for encoded in audio.tags.get("metadata_block_picture", []):
            try:
                pic = Picture(base64.b64decode(encoded))
                raw_items.append((pic.type, pic.mime, pic.data, pic.desc))
            except Exception:
                continue
    return sorted(raw_items, key=lambda item: item[0] != 3)


def artwork_thumbnail(path: str, image_hash: str, stream=None) -> Optional[str]:
    require_mutagen()
    audio = mutagen.File(fileobj=stream, filename=path) if stream else mutagen.File(path)
    if audio is None:
        return None
    pictures = embedded_pictures(audio, classify(audio, Path(path).suffix.lower()))
    if not pictures:
        return None
    data = pictures[0][2]
    if hashlib.sha256(data).hexdigest() != image_hash:
        return None
    return thumbnail_data_url(data)


def artwork_from_audio(audio: Any, family: str, include_preview: bool) -> list[dict[str, Any]]:
    result = []
    for pic_type, mime, data, description in embedded_pictures(audio, family):
        width, height = image_dimensions(data)
        item = {
            "type": pic_type, "mime": mime or "application/octet-stream", "dimensions": [width, height],
            "bytesSize": len(data), "imageHash": hashlib.sha256(data).hexdigest(), "description": description or "",
        }
        if include_preview and len(data) <= 15 * 1024 * 1024:
            item["previewDataUrl"] = f"data:{item['mime']};base64,{base64.b64encode(data).decode('ascii')}"
        result.append(item)
    return result


def read_metadata(path: str, include_artwork: bool = True, stream=None) -> dict[str, Any]:
    require_mutagen()
    real_path = path if stream else os.path.realpath(path)
    extension = Path(real_path).suffix.lower()
    if extension not in SUPPORTED_EXTENSIONS:
        raise MetadataError("UNSUPPORTED_FORMAT", "This audio format is not supported.")
    try:
        audio = mutagen.File(fileobj=stream, filename=real_path) if stream else mutagen.File(real_path)
    except Exception as exc:
        raise MetadataError("READ_FAILED", "Could not read metadata from this audio file.") from exc
    if audio is None:
        raise MetadataError("READ_FAILED", "The file is not a recognized audio container.")
    family = classify(audio, extension)
    if family in {"FLAC", "OGG", "OPUS"}: metadata = read_vorbis(audio.tags or {})
    elif family in {"MP3", "AIFF"}: metadata = read_id3(audio.tags)
    elif family == "M4A": metadata = read_mp4(audio.tags)
    else: metadata = {field: [] if field in ARRAY_FIELDS else "" for field in VORBIS_KEYS}
    signature = file_signature(real_path, stream)
    writable = family in {"FLAC", "MP3", "M4A", "OGG", "OPUS", "AIFF"}
    return {
        "absolutePath": real_path, **signature, "format": family, **technical(audio), "metadata": metadata,
        "artwork": artwork_from_audio(audio, family, include_artwork),
        "capabilities": {
            "readTags": True, "writeTags": writable, "embeddedArtwork": writable,
            "supportedFields": list(VORBIS_KEYS) if writable else [],
            "readOnlyReason": "WAV tagging is disabled because interoperable write behavior is not proven." if family == "WAV" else None,
        },
        "status": {"dirty": False, "conflict": False},
    }


def set_or_delete(tags: Any, key: str, value: Any) -> None:
    if value is None or value == "" or value == []:
        try: del tags[key]
        except KeyError: pass
    else:
        tags[key] = [str(item) for item in value] if isinstance(value, list) else [str(value)]


def write_vorbis_pair(tags: Any, prefix: str, patch: dict[str, Any]) -> None:
    number_field, total_field = prefix + "Number", prefix + "Total"
    if number_field not in patch and total_field not in patch:
        return
    number_key, total_key = prefix + "number", prefix + "total"
    old_number, combined = split_pair(tags.get(number_key))
    separate = scalar(tags.get(total_key))
    number = patch.get(number_field, old_number) or ""
    total = patch.get(total_field, separate or combined) or ""
    if number_field in patch or combined:
        # A separate total edit must leave every original number value intact.
        suffix = patch.get(total_field, combined)
        value = f"{number}/{suffix}" if combined and number and suffix else number
        if total_field in patch and number_field not in patch and combined:
            values = tags.get(number_key, [])
            value = [value, *values[1:]] if value else values[1:]
        set_or_delete(tags, number_key, value)
    if total_field in patch and (separate or not combined or not number):
        set_or_delete(tags, total_key, total)
    elif not number and combined and not separate:
        set_or_delete(tags, total_key, total)


def write_vorbis(audio: Any, patch: dict[str, Any]) -> None:
    if audio.tags is None: audio.add_tags()
    if "lyrics" in patch or "syncedLyrics" in patch:
        existing = read_vorbis(audio.tags)
        plain = patch.get("lyrics", existing.get("lyrics", ""))
        synced = patch.get("syncedLyrics", existing.get("syncedLyrics", ""))
        # Navidrome's scanner recognizes LYRICS and UNSYNCEDLYRICS, then parses
        # raw LRC in those values. Put synced first in LYRICS so clients that
        # choose the first structured entry prefer the timed version.
        set_or_delete(audio.tags, "lyrics", synced or plain)
        set_or_delete(audio.tags, "unsyncedlyrics", plain if synced and plain else "")
        # Retain the conventional field for non-Navidrome readers. Navidrome's
        # current mapping ignores it, so LYRICS above is the compatibility key.
        set_or_delete(audio.tags, "syncedlyrics", synced)
    for prefix in ("track", "disc"):
        write_vorbis_pair(audio.tags, prefix, patch)
    for field, value in patch.items():
        if field in {"lyrics", "syncedLyrics", "trackNumber", "trackTotal", "discNumber", "discTotal"}:
            continue
        if field in VORBIS_KEYS: set_or_delete(audio.tags, VORBIS_KEYS[field], value)


def write_id3(audio: Any, patch: dict[str, Any]) -> None:
    from mutagen.id3 import Frames
    if audio.tags is None: audio.add_tags()
    tags = audio.tags
    if "lyrics" in patch or "syncedLyrics" in patch:
        existing = read_id3(tags)
        plain = patch.get("lyrics", existing.get("lyrics", ""))
        synced = patch.get("syncedLyrics", existing.get("syncedLyrics", ""))
        for frame in list(tags.getall("USLT")):
            if frame.lang == "eng" and frame.desc in {"", "synced", "unsynced"}:
                tags.delall(frame.HashKey)
        # Raw LRC in USLT is deliberate: Navidrome maps USLT to its canonical
        # lyrics property and parses the timestamps. SYLT is preserved but not
        # authored because it cannot round-trip the original LRC text exactly.
        if synced:
            tags.add(USLT(encoding=3, lang="eng", desc="", text=str(synced)))
        if plain:
            tags.add(USLT(encoding=3, lang="eng", desc="unsynced" if synced else "", text=str(plain)))
    for field, value in patch.items():
        if field in ID3_TEXT:
            tags.delall(ID3_TEXT[field])
            if value not in (None, "", []): tags.add(Frames[ID3_TEXT[field]](encoding=3, text=value if isinstance(value, list) else [str(value)]))
        elif field in {"trackNumber", "trackTotal"}:
            number = patch.get("trackNumber", split_pair(tags.get("TRCK"))[0])
            total = patch.get("trackTotal", split_pair(tags.get("TRCK"))[1])
            tags.delall("TRCK")
            if number not in (None, "") or total not in (None, ""):
                tags.add(Frames["TRCK"](encoding=3, text=[f"{number or ''}/{total}" if total else str(number or "")]))
        elif field in {"discNumber", "discTotal"}:
            number = patch.get("discNumber", split_pair(tags.get("TPOS"))[0])
            total = patch.get("discTotal", split_pair(tags.get("TPOS"))[1])
            tags.delall("TPOS")
            if number not in (None, "") or total not in (None, ""):
                tags.add(Frames["TPOS"](encoding=3, text=[f"{number or ''}/{total}" if total else str(number or "")]))
        elif field == "comment":
            for frame in list(tags.getall("COMM")):
                if frame.lang == "eng" and not frame.desc: tags.delall(frame.HashKey)
            if value not in (None, ""): tags.add(COMM(encoding=3, lang="eng", desc="", text=[str(value)]))
        elif field in {"lyrics", "syncedLyrics"}:
            continue
        elif field == "musicBrainzRecordingId":
            for frame in list(tags.getall("UFID")):
                if frame.owner == "http://musicbrainz.org": tags.delall(frame.HashKey)
            if value not in (None, ""): tags.add(UFID(owner="http://musicbrainz.org", data=str(value).encode()))
        elif field in {"musicBrainzReleaseId", "musicBrainzArtistId"}:
            desc = "MusicBrainz Album Id" if field == "musicBrainzReleaseId" else "MusicBrainz Artist Id"
            for frame in list(tags.getall("TXXX")):
                if frame.desc.lower() == desc.lower(): tags.delall(frame.HashKey)
            if value not in (None, ""): tags.add(TXXX(encoding=3, desc=desc, text=[str(value)]))


def write_mp4(audio: Any, patch: dict[str, Any]) -> None:
    if audio.tags is None: audio.add_tags()
    tags = audio.tags
    if "lyrics" in patch or "syncedLyrics" in patch:
        existing = read_mp4(tags)
        plain = patch.get("lyrics", existing.get("lyrics", ""))
        synced = patch.get("syncedLyrics", existing.get("syncedLyrics", ""))
        values = [str(value) for value in (synced, plain) if value]
        if values: tags["\xa9lyr"] = values
        else: tags.pop("\xa9lyr", None)
    for field, value in patch.items():
        if field in {"lyrics", "syncedLyrics"}:
            continue
        if field in MP4_KEYS:
            key = MP4_KEYS[field]
            if value in (None, "", []): tags.pop(key, None)
            elif key.startswith("----"): tags[key] = [str(value).encode("utf-8")]
            else: tags[key] = value if isinstance(value, list) else [str(value)]
    if "trackNumber" in patch or "trackTotal" in patch:
        old = tags.get("trkn", [(0, 0)])[0]
        number = patch.get("trackNumber", old[0]) or 0; total = patch.get("trackTotal", old[1]) or 0
        if not number and not total: tags.pop("trkn", None)
        else: tags["trkn"] = [(int(number), int(total))]
    if "discNumber" in patch or "discTotal" in patch:
        old = tags.get("disk", [(0, 0)])[0]
        number = patch.get("discNumber", old[0]) or 0; total = patch.get("discTotal", old[1]) or 0
        if not number and not total: tags.pop("disk", None)
        else: tags["disk"] = [(int(number), int(total))]


def read_image(path: str, expected_hash: Optional[str] = None) -> tuple[bytes, str]:
    limit = 15 * 1024 * 1024
    with open(path, "rb") as stream:
        if os.fstat(stream.fileno()).st_size > limit:
            raise MetadataError("ARTWORK_TOO_LARGE", "Artwork must be 15 MB or smaller.")
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise MetadataError("ARTWORK_TOO_LARGE", "Artwork must be 15 MB or smaller.")
    if expected_hash is not None and hashlib.sha256(data).hexdigest() != expected_hash:
        raise MetadataError("ARTWORK_CHANGED", "Artwork changed after staging. Choose it again and review the preview.")
    extension = Path(path).suffix.lower()
    expected = {".png": "PNG", ".jpg": "JPEG", ".jpeg": "JPEG"}.get(extension)
    if not expected:
        raise MetadataError("UNSUPPORTED_ARTWORK", "Artwork must be a PNG or JPEG image.")
    try:
        with Image.open(io.BytesIO(data), formats=("JPEG", "PNG")) as image:
            if image.format != expected or image.width * image.height > 64_000_000:
                raise ValueError("Unexpected format or pixel count")
            if expected == "PNG" and not data.endswith(b"\x00\x00\x00\x00IEND\xaeB\x60\x82"):
                raise ValueError("Missing PNG end marker")
            image.verify()
        with Image.open(io.BytesIO(data), formats=(expected,)) as image:
            image.load()
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError, struct.error, IndexError) as exc:
        raise MetadataError("INVALID_ARTWORK", "Artwork is damaged, mislabeled or exceeds 64 million pixels.") from exc
    return data, "image/png" if expected == "PNG" else "image/jpeg"


def update_artwork(audio: Any, family: str, operation: dict[str, Any]) -> None:
    mode = operation.get("mode")
    if mode in (None, "keep"):
        return
    if mode not in ("replace", "remove"):
        raise MetadataError("INVALID_ARTWORK", "Unknown artwork operation.")
    if mode == "replace":
        data, mime = read_image(operation["path"], operation.get("imageHash"))
        operation["imageHash"] = hashlib.sha256(data).hexdigest()
        front = Picture()
        front.type = 3
        front.mime = mime
        front.desc = "Front cover"
        front.data = data
    if audio.tags is None:
        audio.add_tags()
    tags = audio.tags
    if family == "M4A":
        if mode == "remove":
            tags.pop("covr", None)
        else:
            if len(tags.get("covr", [])) > 1:
                raise MetadataError("AMBIGUOUS_ARTWORK", "Multiple MP4 images have no cover roles. Replacement blocked.")
            fmt = MP4Cover.FORMAT_PNG if mime == "image/png" else MP4Cover.FORMAT_JPEG
            tags["covr"] = [MP4Cover(data, imageformat=fmt)]
        return

    if family == "FLAC":
        pictures = audio.pictures
    elif family in {"MP3", "AIFF"}:
        pictures = tags.getall("APIC")
    elif family in {"OGG", "OPUS"}:
        encoded = tags.get("metadata_block_picture", [])
        pictures = [Picture(base64.b64decode(item, validate=True)) for item in encoded] if mode == "replace" else []
    else:
        raise MetadataError("UNSUPPORTED_FORMAT", f"Artwork writing is not supported for {family}.")

    if mode == "replace" and sum(pic.type == 3 for pic in pictures) > 1:
        raise MetadataError("AMBIGUOUS_ARTWORK", "Multiple front covers found. Replacement blocked.")
    keep = [i for i, pic in enumerate(pictures) if pic.type != 3] if mode == "replace" else []
    if family == "FLAC":
        audio.clear_pictures()
        if mode == "replace":
            audio.add_picture(front)
        for index in keep:
            audio.add_picture(pictures[index])
    elif family in {"MP3", "AIFF"}:
        tags.delall("APIC")
        for index in keep:
            tags.add(pictures[index])
        if mode == "replace":
            descriptions = {pictures[index].desc for index in keep}
            while front.desc in descriptions:
                front.desc += " "
            tags.add(APIC(encoding=3, mime=mime, type=3, desc=front.desc, data=data))
    elif mode == "replace":
        tags["metadata_block_picture"] = [base64.b64encode(front.write()).decode("ascii")] + [
            encoded[index] for index in keep
        ]
    else:
        set_or_delete(tags, "metadata_block_picture", "")


def _write_metadata_in_place(path: str, patch: dict[str, Any], artwork_operation: Optional[dict[str, Any]], stream=None) -> None:
    require_mutagen()
    extension = Path(path).suffix.lower()
    audio = mutagen.File(fileobj=stream, filename=path) if stream else mutagen.File(path)
    if audio is None: raise MetadataError("READ_FAILED", "The file is not a recognized audio container.")
    family = classify(audio, extension)
    if family not in {"FLAC", "MP3", "M4A", "OGG", "OPUS", "AIFF"}:
        raise MetadataError("READ_ONLY", f"{family} is read-only in this application.")
    try:
        if family in {"FLAC", "OGG", "OPUS"}: write_vorbis(audio, patch)
        elif family in {"MP3", "AIFF"}: write_id3(audio, patch)
        else: write_mp4(audio, patch)
        if artwork_operation: update_artwork(audio, family, artwork_operation)
        if stream:
            stream.seek(0)
            audio.save(fileobj=stream)
        else:
            audio.save()
    except MetadataError: raise
    except Exception as exc:
        raise MetadataError("WRITE_FAILED", "Could not save metadata to the Output copy.") from exc


def _verify_written_fields(record: dict[str, Any], patch: dict[str, Any]) -> None:
    for field, expected_value in patch.items():
        if expected_value is None:
            expected_value = [] if field in ARRAY_FIELDS else ""
        if record["metadata"].get(field) != expected_value:
            raise MetadataError("VERIFY_FAILED", f"Saved field did not read back correctly: {field}")


def _verify_written_artwork(original: dict[str, Any], record: dict[str, Any],
                            operation: Optional[dict[str, Any]]) -> None:
    mode = (operation or {}).get("mode")
    before = original["artwork"]
    after = record["artwork"]
    if mode == "remove":
        if after:
            raise MetadataError("VERIFY_FAILED", "Embedded artwork was not removed correctly.")
        return
    if mode == "replace":
        covers = [pic for pic in after if pic["type"] == 3]
        if len(covers) != 1 or covers[0]["imageHash"] != operation["imageHash"]:
            raise MetadataError("VERIFY_FAILED", "Embedded artwork did not read back correctly.")
        before = [pic for pic in before if pic["type"] != 3]
        after = [pic for pic in after if pic["type"] != 3]

    def snapshot(items):
        return sorted((pic["type"], pic["description"], pic["mime"], pic["imageHash"]) for pic in items)

    if snapshot(before) != snapshot(after):
        raise MetadataError("VERIFY_FAILED", "Artwork outside the selected operation changed.")


def _flac_preservation_snapshot(path: str) -> tuple[dict[str, tuple[str, ...]], tuple[str, ...]]:
    """Capture every FLAC comment and picture, including fields the UI does not manage."""
    if hasattr(path, "read"):
        path.seek(0)
    audio = FLAC(path)
    tags = {
        str(key).casefold(): tuple(str(value) for value in values)
        for key, values in (audio.tags or {}).items()
    }
    pictures = tuple(hashlib.sha256(picture.write()).hexdigest() for picture in audio.pictures)
    return tags, pictures


def _verify_flac_preservation(
    source_path: str,
    candidate_path: str,
    patch: dict[str, Any],
    artwork_operation: Optional[dict[str, Any]],
) -> None:
    before_tags, before_pictures = _flac_preservation_snapshot(source_path)
    after_tags, after_pictures = _flac_preservation_snapshot(candidate_path)
    changed_keys = {
        VORBIS_KEYS[field].casefold()
        for field in patch
        if field in VORBIS_KEYS
    }
    for prefix in ("track", "disc"):
        if prefix + "Number" in patch or prefix + "Total" in patch:
            changed_keys.update({prefix + "number", prefix + "total"})
    if "lyrics" in patch or "syncedLyrics" in patch:
        changed_keys.update({"lyrics", "unsyncedlyrics", "syncedlyrics"})
    for key, values in before_tags.items():
        if key not in changed_keys and after_tags.get(key) != values:
            raise MetadataError("VERIFY_FAILED", "An untouched FLAC metadata field changed.")
    if not artwork_operation or artwork_operation.get("mode") in {None, "keep"}:
        if after_pictures != before_pictures:
            raise MetadataError("VERIFY_FAILED", "Untouched FLAC artwork changed during metadata writing.")


def _identity(path: str) -> tuple[int, int, int, int]:
    info = os.stat(path, follow_symlinks=False)
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def cleanup_temporary(paths: list[str]) -> list[str]:
    warnings = []
    for path in paths:
        try:
            os.unlink(path)
        except FileNotFoundError:
            continue
        except OSError as exc:
            warnings.append("Temporary file cleanup failed. Check the Output Folder.")
    return warnings


def publish_outputs(pairs: list[tuple[str, str]], transaction=None) -> dict[str, Any]:
    """Link verified files without clobbering. Keep the temporary links as identity anchors."""
    targets = [{"path": dst, "state": "pending"} for _, dst in pairs]
    published = []
    failure = None
    warnings = []
    linking = False
    if transaction:
        transaction.prepare()
    try:
        for index, ((temporary, destination), target) in enumerate(zip(pairs, targets)):
            identity = _identity(temporary)
            linking = True
            if transaction:
                transaction.link(index)
            else:
                os.link(temporary, destination)
            linking = False
            target["state"] = "published"
            published.append((temporary, target, identity))
            if transaction:
                try:
                    transaction.advance()
                except (OSError, ValueError):
                    if len(published) != len(pairs):
                        raise
                    warnings.append("All copies were published. Journal update failed. Select Output again to verify them.")
        for _, target, identity in published:
            if _identity(target["path"]) != identity:
                raise OSError("Output changed during publication.")
    except (OSError, ValueError) as exc:
        failure = exc
        for temporary, target, identity in reversed(published):
            path = target["path"]
            try:
                if _identity(temporary) != identity or _identity(path) != identity:
                    target["state"] = "replaced"
                    continue
                if transaction:
                    # No conditional unlink by inode exists for a shared destination.
                    continue
                os.unlink(path)
                target["state"] = "rolled_back"
            except FileNotFoundError:
                target["state"] = "missing"
            except OSError:
                target["state"] = "rollback_failed"

    if not transaction:
        warnings = cleanup_temporary([temporary for temporary, _ in pairs])
    if failure:
        if transaction:
            warnings.append("Output needs review. Select the Output Folder again to reconcile the interrupted operation.")
        for target in targets:
            if target["state"] == "pending":
                target["state"] = "existing" if os.path.lexists(target["path"]) else "not_published"
        partial = any(t["state"] in {"published", "replaced", "rollback_failed", "missing"} for t in targets)
        state = "partial" if partial else "rolled_back" if published else "not_published"
        error = output_error(failure, linking=linking)
        code = "PARTIAL_PUBLISH" if partial else error.code
        message = str(error)
        if partial:
            message = "Could not publish all Output files. " + message
        if warnings:
            message += " " + " ".join(warnings)
        raise MetadataError(code, message, {"state": state, "targets": targets, "warnings": warnings})
    return {"state": "published", "targets": targets, "warnings": warnings}


@contextmanager
def _copy_source(path, source):
    if source:
        source.seek(0)
        yield source
    else:
        with open(path, "rb") as stream:
            yield stream


def write_metadata(
    source_path: str,
    output_path: str,
    patch: dict[str, Any],
    artwork_operation: Optional[dict[str, Any]] = None,
    export_lrc_sidecar: bool = False,
    transaction=None,
    source_stream=None,
) -> dict[str, Any]:
    """Copy a source, patch the copy, verify it, and publish only to Output."""
    require_mutagen()
    real_path = source_path if source_stream else os.path.realpath(source_path)
    source_stat = os.fstat(source_stream.fileno()) if source_stream else os.stat(real_path)
    if not stat.S_ISREG(source_stat.st_mode):
        raise MetadataError("INVALID_PATH", "The audio path is not a regular file.")

    output_parent = os.path.realpath(os.path.dirname(os.path.abspath(output_path)))
    destination = os.path.join(output_parent, os.path.basename(output_path))
    if not os.path.isdir(output_parent):
        raise MetadataError("OUTPUT_NOT_FOUND", "The Output Folder does not exist.")
    source_parent = os.path.dirname(real_path)
    try:
        overlaps = (
            os.path.commonpath([output_parent, source_parent]) == output_parent
            or os.path.commonpath([output_parent, source_parent]) == source_parent
        )
    except ValueError:
        overlaps = False
    if overlaps:
        raise MetadataError("OUTPUT_OVERLAPS_SOURCE", "Output Folder must be separate from the source location.")
    if os.path.splitext(destination)[1].lower() != os.path.splitext(real_path)[1].lower():
        raise MetadataError("INVALID_OUTPUT_PATH", "Output must keep the source file extension.")
    output = OutputPaths(output_parent)
    output.check(destination)

    original = read_metadata(real_path, include_artwork=False, stream=source_stream)
    family = original["format"]
    if family not in {"FLAC", "MP3", "M4A", "OGG", "OPUS", "AIFF"}:
        raise MetadataError("READ_ONLY", f"{family} is read-only in this application.")
    synced_value = patch.get("syncedLyrics") if "syncedLyrics" in patch else None
    sidecar_required = bool(synced_value) and export_lrc_sidecar
    sidecar_path = os.path.splitext(destination)[0] + ".lrc" if sidecar_required else None
    if sidecar_path:
        output.check(sidecar_path)
    if synced_value:
        validate_lrc(str(synced_value))
    artwork_operation = dict(artwork_operation) if artwork_operation else None
    embedded_patch = dict(patch)
    verification_patch = embedded_patch
    try:
        before = integrity_snapshot(source_stream or real_path, family, original)
    except IntegrityError as exc:
        raise MetadataError("INTEGRITY_CHECK_UNAVAILABLE", "Could not isolate the original audio payload.") from exc

    temporary_path = None
    sidecar_temporary_path = None
    try:
        if transaction:
            descriptor, temporary_path = transaction.create(0)
        else:
            descriptor, temporary_path = tempfile.mkstemp(
                prefix=".metadata-", suffix=Path(real_path).suffix,
                dir=output_parent,
            )
        try:
            if transaction or source_stream:
                with os.fdopen(descriptor, "r+b") as stream, _copy_source(real_path, source_stream) as source:
                    shutil.copyfileobj(source, stream)
                    stream.seek(0)
                    _write_metadata_in_place(temporary_path, embedded_patch, artwork_operation, stream)
                    if os.name == "posix":
                        os.fchmod(stream.fileno(), (source_stat.st_mode & 0o777) | stat.S_IWUSR)
                    stream.flush()
                    os.fsync(stream.fileno())
            else:
                os.close(descriptor)
                shutil.copy2(real_path, temporary_path)
                os.chmod(temporary_path, source_stat.st_mode | stat.S_IWUSR)
                _write_metadata_in_place(temporary_path, embedded_patch, artwork_operation)
        except OSError as exc:
            if exc.errno == errno.ENOSPC:
                raise MetadataError("OUTPUT_NO_SPACE", "There is not enough free space in the Output Folder.") from exc
            raise MetadataError("COPY_FAILED", "Could not copy the source file to Output.") from exc
        candidate = read_metadata(temporary_path, include_artwork=True)
        candidate.update(file_signature(temporary_path))
        _verify_written_fields(candidate, verification_patch)
        for field, value in original["metadata"].items():
            if field not in patch and candidate["metadata"].get(field) != value:
                raise MetadataError("VERIFY_FAILED", f"An untouched metadata field changed: {field}")
        _verify_written_artwork(original, candidate, artwork_operation)
        if family == "FLAC":
            _verify_flac_preservation(source_stream or real_path, temporary_path, embedded_patch, artwork_operation)
        try:
            after = integrity_snapshot(temporary_path, family, candidate)
            assert_integrity(before, after)
        except IntegrityError as exc:
            raise MetadataError("AUDIO_INTEGRITY_FAILED", str(exc)) from exc

        # Windows needs write access on the handle used to flush the file.
        if not transaction:
            with open(temporary_path, "r+b") as candidate_file:
                os.fsync(candidate_file.fileno())
        current_stat = os.stat(real_path)
        original_identity = (source_stat.st_dev, source_stat.st_ino, source_stat.st_size, source_stat.st_mtime_ns)
        current_identity = (current_stat.st_dev, current_stat.st_ino, current_stat.st_size, current_stat.st_mtime_ns)
        if current_identity != original_identity:
            raise MetadataError("FILE_CHANGED", "The file changed while metadata was being prepared. Re-read it before saving.")
        if sidecar_path:
            if transaction:
                descriptor, sidecar_temporary_path = transaction.create(1)
            else:
                descriptor, sidecar_temporary_path = tempfile.mkstemp(
                    prefix=".lyrics-", suffix=".lrc", dir=output_parent,
                )
            with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as sidecar_file:
                sidecar_file.write(str(synced_value))
                sidecar_file.flush()
                os.fsync(sidecar_file.fileno())
            if Path(sidecar_temporary_path).read_text(encoding="utf-8") != str(synced_value):
                raise MetadataError("VERIFY_FAILED", "The LRC sidecar did not read back correctly.")
        pairs = [(temporary_path, destination)]
        if sidecar_path:
            pairs.append((sidecar_temporary_path, sidecar_path))
        temporary_path = sidecar_temporary_path = None
        candidate["publication"] = publish_outputs(pairs, transaction)
        try:
            directory_fd = os.open(output_parent, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        except OSError:
            candidate["publication"]["warnings"].append("Output directory sync failed. Check the Output Folder.")
        candidate["absolutePath"] = destination
        candidate["lyricsSidecarPath"] = sidecar_path
        return candidate
    except OSError as exc:
        code = "OUTPUT_NO_SPACE" if exc.errno == errno.ENOSPC else "WRITE_FAILED"
        raise MetadataError(code, "Could not create the Output file.") from exc
    finally:
        warnings = [] if transaction else cleanup_temporary([path for path in (temporary_path, sidecar_temporary_path) if path])
        if warnings:
            raise MetadataError("CLEANUP_FAILED", " ".join(warnings), {"state": "not_published", "warnings": warnings})


def staged_artwork(path: str) -> dict[str, Any]:
    data, mime = read_image(path)
    width, height = image_dimensions(data)
    return {
        "mime": mime, "bytesSize": len(data), "dimensions": [width, height],
        "imageHash": hashlib.sha256(data).hexdigest(),
        "thumbnailDataUrl": thumbnail_data_url(data),
        "previewDataUrl": f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}",
    }
