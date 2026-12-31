"""Open picker-authorized sources without following links in the read path."""

import os
import stat
from collections import deque
from contextlib import contextmanager
from pathlib import Path

from metadata.formats import MetadataError, SUPPORTED_EXTENSIONS


def identity(info):
    return (info.st_dev, info.st_ino, getattr(info, "st_birthtime_ns", 0))


def regular(info, directory=False):
    return (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode) and not (
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def invalid_source():
    return MetadataError("INVALID_PATH", "The source is outside the current selection or has changed. Select it again.")


def windows_handle_path(descriptor):
    import ctypes
    import msvcrt
    from ctypes import wintypes

    get_path = ctypes.WinDLL("kernel32", use_last_error=True).GetFinalPathNameByHandleW
    get_path.argtypes = (wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD)
    get_path.restype = wintypes.DWORD
    handle = msvcrt.get_osfhandle(descriptor)
    size = get_path(handle, None, 0, 0)
    if not size:
        raise invalid_source()
    buffer = ctypes.create_unicode_buffer(size)
    written = get_path(handle, buffer, size, 0)
    if not 0 < written < size:
        raise invalid_source()
    return windows_path_key(buffer.value)


def windows_path_key(path):
    path = os.path.normcase(path)
    extended = "\\\\?\\"
    if path.startswith(extended + "unc\\"):
        return "\\\\" + path[len(extended + "unc\\"):]
    return path.removeprefix(extended)


@contextmanager
def open_selected(path, expected=None, directory=False, scope=None):
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
    descriptor = None
    parent = None
    try:
        try:
            parts = Path(path).parts
            if os.name == "posix":
                dir_flags = flags | os.O_DIRECTORY | os.O_NOFOLLOW
                parent = os.open(parts[0], dir_flags)
                for index, part in enumerate(parts[1:], 1):
                    if scope and index == len(scope[0].parts) and identity(os.fstat(parent)) != scope[1]:
                        raise invalid_source()
                    suffix_flags = dir_flags if directory or index < len(parts) - 1 else flags | os.O_NOFOLLOW
                    following = os.open(part, suffix_flags, dir_fd=parent)
                    os.close(parent)
                    parent = following
                descriptor, parent = parent, None
                info = os.fstat(descriptor)
            else:
                # Windows CPython cannot open directories with os.open. Check every
                # component and the identity of the opened file before consuming bytes.
                for ancestor in reversed(Path(path).parents):
                    info = os.lstat(ancestor)
                    if not regular(info, directory=True) or (
                        scope and ancestor == scope[0] and identity(info) != scope[1]
                    ):
                        raise invalid_source()
                info = os.lstat(path)
                if not regular(info, directory):
                    raise invalid_source()
                if not directory:
                    descriptor = os.open(path, flags)
                    if identity(info) != identity(os.fstat(descriptor)) or (
                        windows_handle_path(descriptor) != windows_path_key(path)
                    ):
                        raise invalid_source()
            if not regular(info, directory) or (expected is not None and identity(info) != expected):
                raise invalid_source()
        except OSError as exc:
            raise invalid_source() from exc
        yield descriptor, info
    finally:
        if descriptor is not None:
            os.close(descriptor)
        if parent is not None:
            os.close(parent)


@contextmanager
def read_selected(path, expected, scope=None):
    with open_selected(path, expected, scope=scope) as (descriptor, _):
        with os.fdopen(descriptor, "rb", closefd=False) as stream:
            yield stream


def list_audio(root, expected, recursive):
    """Snapshot identity at discovery. A later open checks both root and file."""
    scope = (Path(root), expected)
    folders = deque([(root, expected)])
    while folders:
        folder, folder_id = folders.popleft()
        try:
            with open_selected(folder, folder_id, directory=True, scope=scope) as (descriptor, _):
                for name in os.listdir(descriptor if descriptor is not None else folder):
                    path = os.path.join(folder, name)
                    try:
                        info = (os.stat(name, dir_fd=descriptor, follow_symlinks=False) if descriptor is not None
                                else os.lstat(path))
                    except OSError:
                        continue
                    if recursive and regular(info, directory=True):
                        folders.append((path, identity(info)))
                    if Path(name).suffix.lower() in SUPPORTED_EXTENSIONS and regular(info):
                        yield path, identity(info), scope
        except (OSError, MetadataError):
            if folder == root:
                raise invalid_source()


class ImportAccess:
    def __init__(self):
        self.pending = {}
        self.active = {}

    def authorize(self, paths, directory, recursive):
        self.pending.clear()
        locations = {}
        for raw in paths:
            if not isinstance(raw, str) or not os.path.isabs(raw) or "\x00" in raw:
                raise invalid_source()
            try:
                canonical = os.path.realpath(raw, strict=True)
            except OSError as exc:
                raise invalid_source() from exc
            with open_selected(canonical, directory=directory) as (_, info):
                locations[raw] = (canonical, identity(info), directory, recursive)
        self.pending = locations
        return [locations[path][0] for path in paths]

    def discover(self, paths, recursive):
        pending, self.pending = self.pending, {}
        found = {}
        for requested in paths:
            if requested not in pending:
                raise invalid_source()
            path, expected, directory, recursive_allowed = pending[requested]
            if directory:
                for child, child_id, scope in list_audio(path, expected, recursive and recursive_allowed):
                    found[child] = (child_id, scope)
            elif Path(path).suffix.lower() in SUPPORTED_EXTENSIONS:
                found[path] = (expected, None)
        return found

    def clear(self, keep_pending=False):
        self.active.clear()
        if not keep_pending:
            self.pending.clear()

    def read(self, path):
        if not isinstance(path, str) or path not in self.active:
            raise invalid_source()
        return read_selected(path, *self.active[path])
