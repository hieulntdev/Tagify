"""Private files used by SQLite and the transaction journal."""

import os
import stat
import sys
from contextlib import contextmanager


if sys.platform == "darwin":
    import ctypes
    import errno

    _libc = ctypes.CDLL(None, use_errno=True)
    _libc.acl_get_fd_np.restype = ctypes.c_void_p
    _libc.acl_free.argtypes = [ctypes.c_void_p]
    _libc.acl_get_entry.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)]
    _libc.acl_get_tag_type.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)]


def check_acl(fd):
    if sys.platform != "darwin":
        return
    acl = _libc.acl_get_fd_np(fd, 0x100)  # ACL_TYPE_EXTENDED
    if not acl and ctypes.get_errno() == errno.ENOENT:
        return
    if not acl:
        raise PermissionError("Cannot verify private profile ACL.")
    try:
        index = 0  # ACL_FIRST_ENTRY
        entry = ctypes.c_void_p()
        while _libc.acl_get_entry(acl, index, ctypes.byref(entry)) == 0:
            tag = ctypes.c_int()
            if _libc.acl_get_tag_type(entry, ctypes.byref(tag)) or tag.value != 2:  # ACL_EXTENDED_DENY
                raise PermissionError("Cannot verify private profile ACL.")
            index = -1  # ACL_NEXT_ENTRY
        if index != -1 or ctypes.get_errno() != errno.EINVAL:  # Darwin end of ACL
            raise PermissionError("Cannot verify private profile ACL.")
    finally:
        _libc.acl_free(acl)


@contextmanager
def private_file(path, create=False):
    flags = os.O_RDWR if create else os.O_RDONLY
    if create:
        flags |= os.O_CREAT
    flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    if os.name == "nt" and os.path.lexists(path):
        info = os.lstat(path)
        if getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise PermissionError("Invalid profile file.")
    fd = os.open(path, flags, 0o600)
    try:
        info = os.fstat(fd)
        check_acl(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise PermissionError("Invalid profile file.")
        if os.name == "posix":
            if info.st_uid != os.getuid():
                raise PermissionError("Invalid profile file owner.")
            mode = stat.S_IMODE(info.st_mode) & 0o600
            if stat.S_IMODE(info.st_mode) != mode:
                os.fchmod(fd, mode)
            if stat.S_IMODE(os.fstat(fd).st_mode) != mode:
                raise PermissionError("Invalid profile file permissions.")
        yield fd
    finally:
        os.close(fd)


def private_profile(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_reparse_tag", 0):
        raise PermissionError("Invalid application profile.")
    if os.name == "posix":
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            check_acl(fd)
            if info.st_uid != os.getuid() or info.st_mode & 0o700 != 0o700:
                raise PermissionError("The application profile is not accessible to its owner.")
            if stat.S_IMODE(info.st_mode) != 0o700:
                os.fchmod(fd, 0o700)
            if stat.S_IMODE(os.fstat(fd).st_mode) != 0o700:
                raise PermissionError("The application profile is not private.")
        finally:
            os.close(fd)


def secure_database(path):
    private_profile(path.parent)
    with private_file(path, create=True):
        pass
    secure_database_side_files(path)


def secure_database_side_files(path):
    for suffix in ("-wal", "-shm", "-journal"):
        try:
            with private_file(str(path) + suffix):
                pass
        except FileNotFoundError:
            continue
