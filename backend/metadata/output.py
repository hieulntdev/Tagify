"""Output filename validation and hard-link preflight."""

import errno
import os
import re
import stat
import sys
import unicodedata
import uuid
from contextlib import ExitStack
from pathlib import Path

from .profile import check_acl


class MetadataError(Exception):
    def __init__(self, code: str, message: str, details=None):
        super().__init__(message)
        self.code = code
        self.details = details


TRANSACTION_STAGE_PREFIX = ".tagify-transaction-"
DIRECTORY_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
WINDOWS_DEVICE = re.compile(r"(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])", re.I)
UNAVAILABLE = {errno.ENODEV, errno.ENXIO, errno.EIO, errno.ESTALE, errno.ENETDOWN,
               errno.ENETUNREACH, errno.EHOSTUNREACH, errno.ETIMEDOUT}
NAME_TOO_LONG = "The Output filename is too long for this filesystem. Shorten the filename or adjust the rename template."


def output_error(exc, *, linking=False):
    winerror = getattr(exc, "winerror", None)
    number = getattr(exc, "errno", None)
    if winerror in {80, 183} or isinstance(exc, FileExistsError) or number == errno.EEXIST:
        return MetadataError("OUTPUT_EXISTS", "The Output file already exists and was not overwritten.")
    if winerror == 17 or number == errno.EXDEV:
        return MetadataError("OUTPUT_CROSS_DEVICE", "Output could not link files across volumes. Choose a different Output Folder.")
    if linking and (winerror in {1, 50} or number in {errno.ENOSYS, errno.ENOTSUP, errno.EOPNOTSUPP}):
        return MetadataError("OUTPUT_LINK_UNSUPPORTED", "The Output filesystem does not support the hard links required for safe publishing. Choose a different Output Folder.")
    if winerror == 19 or number == errno.EROFS:
        return MetadataError("OUTPUT_READ_ONLY", "The Output filesystem is read-only. Choose a writable Output Folder.")
    if winerror in {15, 21, 53, 55, 64, 67, 1117, 1167} or number in UNAVAILABLE:
        return MetadataError("OUTPUT_UNAVAILABLE", "The Output volume is unavailable. Reconnect it and choose the Output Folder again.")
    if winerror in {5, 65, 1314} or isinstance(exc, PermissionError) or number in {errno.EACCES, errno.EPERM}:
        return MetadataError("OUTPUT_PERMISSION_DENIED", "Permission was denied in the Output Folder. Check its permissions or choose a different folder.")
    if winerror == 206 or number == errno.ENAMETOOLONG:
        return MetadataError("OUTPUT_PATH_TOO_LONG", "The Output path is too long. Shorten the filename or choose a shorter Output Folder path.")
    if winerror == 123 or number in {errno.EINVAL, errno.ENOTDIR, errno.ELOOP}:
        return MetadataError("INVALID_OUTPUT_PATH", "The Output path is invalid. Check the filename and choose the Output Folder again.")
    if isinstance(exc, FileNotFoundError) or number == errno.ENOENT:
        return MetadataError("OUTPUT_NOT_FOUND", "The Output location no longer exists. Choose the Output Folder again.")
    if number == errno.ENOSPC:
        return MetadataError("OUTPUT_NO_SPACE", "There is not enough free space in the Output Folder.")
    return MetadataError("PUBLISH_FAILED", "Could not safely publish files in the Output Folder. Check the folder before retrying.")


def name_key(name):
    return unicodedata.normalize("NFC", name).casefold()


def validate_name(name, windows):
    if not name or name in {".", ".."} or "/" in name or "\0" in name:
        raise MetadataError("INVALID_OUTPUT_NAME", "The Output filename is invalid. Adjust the filename or rename template.")
    if windows and (name.endswith((" ", ".")) or WINDOWS_DEVICE.fullmatch(name.split(".", 1)[0].rstrip())
                    or any(ord(char) < 32 or char in '<>:"\\|?*' for char in name)):
        raise MetadataError("INVALID_OUTPUT_NAME", "Windows reserves this Output filename or disallows one of its characters. Adjust the filename or rename template.")


def windows_component_limit(folder):
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    volume = ctypes.create_unicode_buffer(32768)
    kernel.GetVolumePathNameW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
    if not kernel.GetVolumePathNameW(folder, volume, len(volume)):
        raise ctypes.WinError(ctypes.get_last_error())
    limit = wintypes.DWORD()
    kernel.GetVolumeInformationW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD,
        wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPDWORD, wintypes.LPWSTR, wintypes.DWORD]
    if not kernel.GetVolumeInformationW(volume, None, 0, None, ctypes.byref(limit), None, None, 0):
        raise ctypes.WinError(ctypes.get_last_error())
    return limit.value


def utf16_units(value):
    return len(value.encode("utf-16-le")) // 2


class OutputPaths:
    def __init__(self, folder):
        if not isinstance(folder, str) or not folder:
            raise MetadataError("OUTPUT_NOT_SELECTED", "Choose an Output Folder before previewing or saving.")
        if not os.path.isabs(folder) or "\0" in folder:
            raise MetadataError("INVALID_OUTPUT_PATH", "The Output path is invalid. Choose the Output Folder again.")
        self.folder = folder
        self.windows = os.name == "nt"
        try:
            self.info = os.lstat(folder)
            canonical = os.path.realpath(folder, strict=True)
            if os.path.normcase(canonical) != os.path.normcase(folder):
                raise MetadataError("OUTPUT_FOLDER_CHANGED", "The Output Folder changed. Choose it again.")
            if not stat.S_ISDIR(self.info.st_mode) or getattr(self.info, "st_reparse_tag", 0):
                raise MetadataError("INVALID_OUTPUT_PATH", "The Output location is not a directory. Choose the Output Folder again.")
            self.name_max = windows_component_limit(folder) if self.windows else os.pathconf(folder, "PC_NAME_MAX")
            self.path_max = 32767 if self.windows else os.pathconf(folder, "PC_PATH_MAX")
        except OSError as exc:
            raise output_error(exc) from exc

    def check_length(self, path):
        try:
            units = utf16_units(path) if self.windows else len(os.fsencode(path))
        except UnicodeError as exc:
            raise MetadataError("INVALID_OUTPUT_NAME", "The Output filename contains invalid Unicode.") from exc
        if self.path_max > 0 and units >= self.path_max:
            raise MetadataError("OUTPUT_PATH_TOO_LONG", "The Output path is too long. Shorten the filename or choose a shorter Output Folder path.")

    def check(self, path, stage_index=None):
        if not isinstance(path, str) or os.path.normcase(os.path.dirname(path)) != os.path.normcase(self.folder):
            raise MetadataError("OUTPUT_FOLDER_CHANGED", "The Output path is outside the selected Output Folder. Choose the folder again.")
        name = os.path.basename(path)
        validate_name(name, self.windows)
        self.check_length(path)
        # On macOS, NAME_MAX is not a UTF-8 byte limit on APFS. The native
        # lookup below applies the mounted filesystem's own component rule.
        if sys.platform != "darwin":
            units = utf16_units(name) if self.windows else len(os.fsencode(name))
            if self.name_max > 0 and units > self.name_max:
                raise MetadataError("OUTPUT_NAME_TOO_LONG", NAME_TOO_LONG)
        try:
            os.lstat(path)
        except FileNotFoundError:
            pass
        except OSError as exc:
            error = output_error(exc)
            if error.code == "OUTPUT_PATH_TOO_LONG" and not self.windows:
                error = MetadataError("OUTPUT_NAME_TOO_LONG", NAME_TOO_LONG)
            raise error from exc
        else:
            raise output_error(FileExistsError())
        if stage_index is not None:
            stage = os.path.join(self.folder, TRANSACTION_STAGE_PREFIX + "0" * 32)
            if 0 < self.name_max < len(os.path.basename(stage)):
                raise MetadataError("OUTPUT_NAME_TOO_LONG", "This Output filesystem cannot hold Tagify's temporary filenames. Choose a different Output Folder.")
            candidate = os.path.join(stage, str(stage_index) + Path(name).suffix)
            self.check_length(candidate)
            if self.windows:
                try:
                    os.lstat(candidate)
                except FileNotFoundError:
                    pass
                except OSError as exc:
                    raise output_error(exc) from exc
        return path


def clean_probe(location, stage, owned, root_fd, stage_fd):
    failure = None
    try:
        if not os.path.samestat(os.stat(location, dir_fd=root_fd, follow_symlinks=False), stage):
            raise OSError("Probe directory changed.")
        for entry, info in owned.items():
            try:
                if not os.path.samestat(os.stat(entry, dir_fd=stage_fd, follow_symlinks=False), info):
                    raise OSError("Probe file changed.")
                os.unlink(entry, dir_fd=stage_fd)
            except OSError as exc:
                failure = exc
        if not os.path.samestat(os.stat(location, dir_fd=root_fd, follow_symlinks=False), stage):
            raise OSError("Probe directory changed.")
        os.rmdir(location, dir_fd=root_fd)
    except OSError as exc:
        failure = exc
    if failure:
        raise MetadataError("OUTPUT_PROBE_CLEANUP_FAILED",
                            "Output capability testing stopped during cleanup. Check the Output Folder before retrying.") from failure


def probe_links(output):
    """Check hard links in a private directory on the selected volume."""
    name = ".tagify-probe-" + uuid.uuid4().hex
    folder = Path(output.folder) / name
    output.check_length(str(folder / "source"))
    linking = False
    with ExitStack() as stack:
        root_fd = None
        try:
            if os.name == "posix":
                root_fd = os.open(output.folder, DIRECTORY_FLAGS)
                stack.callback(os.close, root_fd)
            current = os.fstat(root_fd) if root_fd is not None else os.lstat(output.folder)
            if not os.path.samestat(current, output.info):
                raise MetadataError("OUTPUT_FOLDER_CHANGED", "The Output Folder changed. Choose it again.")
            location = name if root_fd is not None else folder
            os.mkdir(location, mode=0o700, dir_fd=root_fd)
            stage = os.stat(location, dir_fd=root_fd, follow_symlinks=False)
            owned = {}
            stage_fd = None
            try:
                if root_fd is not None:
                    stage_fd = os.open(location, DIRECTORY_FLAGS, dir_fd=root_fd)
                    stack.callback(os.close, stage_fd)
                    if (not os.path.samestat(stage, os.fstat(stage_fd))
                            or stage.st_uid != os.getuid() or stage.st_mode & 0o077):
                        raise PermissionError(errno.EACCES, "Cannot verify the probe directory.")
                    check_acl(stage_fd)
                elif getattr(stage, "st_reparse_tag", 0) or not stat.S_ISDIR(stage.st_mode):
                    raise PermissionError(errno.EACCES, "Cannot verify the probe directory.")
                source = "source" if stage_fd is not None else folder / "source"
                target = "link" if stage_fd is not None else folder / "link"
                fd = os.open(source, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=stage_fd)
                with os.fdopen(fd, "wb") as stream:
                    owned[source] = os.fstat(stream.fileno())
                    stream.write(b"Tagify")
                linking = True
                if stage_fd is None:
                    os.link(source, target)
                else:
                    os.link(source, target, src_dir_fd=stage_fd, dst_dir_fd=stage_fd, follow_symlinks=False)
                owned[target] = owned[source]
            finally:
                clean_probe(location, stage, owned, root_fd, stage_fd)
        except OSError as exc:
            raise output_error(exc, linking=linking) from exc
