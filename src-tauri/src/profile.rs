use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::Path,
};

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "The application profile is not private.")
}

#[cfg(target_os = "macos")]
fn check_acl(file: &File) -> io::Result<()> {
    use std::{ffi::c_void, os::fd::AsRawFd};
    extern "C" {
        fn acl_get_fd_np(fd: i32, kind: i32) -> *mut c_void;
        fn acl_get_entry(acl: *mut c_void, index: i32, entry: *mut *mut c_void) -> i32;
        fn acl_get_tag_type(entry: *mut c_void, tag: *mut i32) -> i32;
        fn acl_free(acl: *mut c_void) -> i32;
    }
    // macOS extended ACLs can grant access even when mode is 0700 or 0600.
    // Refuse an ACL we cannot prove private, without rewriting its entries.
    let acl = unsafe { acl_get_fd_np(file.as_raw_fd(), 0x100) };
    if acl.is_null() {
        let error = io::Error::last_os_error();
        return if error.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(error) };
    }
    let mut entry = std::ptr::null_mut();
    let mut index = 0; // ACL_FIRST_ENTRY
    let result = loop {
        if unsafe { acl_get_entry(acl, index, &mut entry) } != 0 {
            let error = io::Error::last_os_error();
            // Darwin returns EINVAL after the last entry.
            break if index == -1 && error.kind() == io::ErrorKind::InvalidInput { Ok(()) } else { Err(error) };
        }
        let mut tag = 0;
        if unsafe { acl_get_tag_type(entry, &mut tag) } != 0 || tag != 2 { // ACL_EXTENDED_DENY
            break Err(invalid());
        }
        index = -1; // ACL_NEXT_ENTRY
    };
    unsafe { acl_free(acl) };
    result
}

#[cfg(unix)]
fn verify(file: &File, before: &Metadata, allowed: u32) -> io::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    extern "C" {
        fn geteuid() -> u32;
    }
    let actual = file.metadata()?;
    #[cfg(target_os = "macos")]
    check_acl(file)?;
    // geteuid has no preconditions and returns the current process identity.
    if actual.uid() != unsafe { geteuid() }
        || actual.dev() != before.dev()
        || actual.ino() != before.ino()
        || (!actual.is_dir() && actual.nlink() != 1)
    {
        return Err(invalid());
    }
    let mode = actual.mode() & allowed;
    if actual.is_dir() && mode != allowed {
        return Err(invalid());
    }
    if mode != actual.mode() & 0o7777 {
        file.set_permissions(fs::Permissions::from_mode(mode))?;
    }
    if file.metadata()?.mode() & 0o7777 != mode {
        return Err(invalid());
    }
    Ok(())
}

fn is_link(details: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        details.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    details.file_type().is_symlink()
}

pub fn private_directory(dir: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;
    let details = fs::symlink_metadata(dir)?;
    if is_link(&details) || !details.is_dir() {
        return Err(invalid());
    }
    #[cfg(unix)]
    verify(&File::open(dir)?, &details, 0o700)?;
    Ok(())
}

pub fn read_private(path: &Path) -> io::Result<Vec<u8>> {
    let details = fs::symlink_metadata(path)?;
    if is_link(&details) || !details.is_file() {
        return Err(invalid());
    }
    let mut file = File::open(path)?;
    #[cfg(unix)]
    verify(&file, &details, 0o600)?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(bytes)
}

// Keep the lock file in place. Closing the handle releases the OS lock even
// when the backend exits during a migration.
pub fn try_settings_lock(dir: &Path) -> io::Result<File> {
    private_directory(dir)?;
    let path = dir.join("settings.lock");
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(target_os = "macos")]
    {
        use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
        extern "C" {
            fn flock(fd: i32, operation: i32) -> i32;
        }
        const O_NOFOLLOW: i32 = 0x100;
        const O_NONBLOCK: i32 = 0x4;
        const LOCK_EX_NB: i32 = 2 | 4;
        let file = options.mode(0o600).custom_flags(O_NOFOLLOW | O_NONBLOCK).open(&path)?;
        let details = fs::symlink_metadata(&path)?;
        if !details.is_file() {
            return Err(invalid());
        }
        verify(&file, &details, 0o600)?;
        if unsafe { flock(file.as_raw_fd(), LOCK_EX_NB) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(file)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
        let file = options.share_mode(0).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(path)?;
        let details = file.metadata()?;
        if !details.is_file() || is_link(&details) {
            return Err(invalid());
        }
        Ok(file)
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    Err(io::ErrorKind::Unsupported.into())
}

pub fn write_geometry(dir: &Path, bytes: &[u8]) -> io::Result<()> {
    private_directory(dir)?;
    let dest = dir.join("window.json");
    match read_private(&dest) {
        Ok(_) => (),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error),
    }
    let temp = dir.join(format!(".window.{}.tmp", std::process::id()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let result = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = result.and_then(|_| fs::rename(&temp, dest));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}
