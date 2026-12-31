use super::StoreError;
use std::{ffi::c_void, io, ptr, slice};

#[repr(C)]
struct Credential {
    flags: u32,
    kind: u32,
    target: *mut u16,
    comment: *mut u16,
    last_written: [u32; 2], // FILETIME
    blob_size: u32,
    blob: *mut u8,
    persist: u32,
    attribute_count: u32,
    attributes: *mut c_void,
    alias: *mut u16,
    user: *mut u16,
}

const GENERIC: u32 = 1;
const LOCAL_MACHINE: u32 = 2;
const NOT_FOUND: i32 = 1168;

#[link(name = "Advapi32")]
extern "system" {
    fn CredReadW(target: *const u16, kind: u32, flags: u32, credential: *mut *mut Credential) -> i32;
    fn CredWriteW(credential: *const Credential, flags: u32) -> i32;
    fn CredFree(credential: *mut c_void);
    #[cfg(test)]
    fn CredDeleteW(target: *const u16, kind: u32, flags: u32) -> i32;
}

struct Item(*mut Credential);
impl Drop for Item {
    fn drop(&mut self) {
        unsafe { CredFree(self.0.cast()) };
    }
}

fn target(namespace: &str, account: &str) -> Vec<u16> {
    format!("{namespace}/{account}").encode_utf16().chain([0]).collect()
}

fn error(code: Option<i32>) -> StoreError {
    match code {
        Some(5) => StoreError::Denied,
        Some(1223) => StoreError::Cancelled,
        _ => StoreError::Unavailable,
    }
}

fn read(target: &[u16]) -> Result<Option<Item>, StoreError> {
    let mut item = ptr::null_mut();
    if unsafe { CredReadW(target.as_ptr(), GENERIC, 0, &mut item) } != 0 {
        return Ok(Some(Item(item)));
    }
    let code = io::Error::last_os_error().raw_os_error();
    if code == Some(NOT_FOUND) {
        return Ok(None);
    }
    Err(error(code))
}

pub fn check(namespace: &str, account: &str) -> Result<bool, StoreError> {
    Ok(read(&target(namespace, account))?.is_some())
}

pub fn get(namespace: &str, account: &str) -> Result<Option<String>, StoreError> {
    let Some(item) = read(&target(namespace, account))? else { return Ok(None) };
    let credential = unsafe { &*item.0 };
    if credential.blob_size == 0 || credential.blob.is_null() {
        return Err(StoreError::Invalid);
    }
    let bytes = unsafe { slice::from_raw_parts(credential.blob, credential.blob_size as usize) };
    String::from_utf8(bytes.to_vec()).map(Some).map_err(|_| StoreError::Invalid)
}

pub fn put(namespace: &str, account: &str, value: &str, create_only: bool) -> Result<(), StoreError> {
    let mut target = target(namespace, account);
    // The host holds the interprocess settings lock across this check and write.
    // CredWriteW provides no generic create-if-absent flag.
    if create_only && read(&target)?.is_some() {
        return Err(StoreError::Duplicate);
    }
    let mut user: Vec<u16> = account.encode_utf16().chain([0]).collect();
    let credential = Credential {
        flags: 0, kind: GENERIC, target: target.as_mut_ptr(), comment: ptr::null_mut(),
        last_written: [0; 2], blob_size: value.len() as u32, blob: value.as_ptr().cast_mut(),
        persist: LOCAL_MACHINE, attribute_count: 0, attributes: ptr::null_mut(),
        alias: ptr::null_mut(), user: user.as_mut_ptr(),
    };
    if unsafe { CredWriteW(&credential, 0) } == 0 {
        return Err(error(io::Error::last_os_error().raw_os_error()));
    }
    Ok(())
}

#[cfg(test)]
pub fn delete(namespace: &str, account: &str) -> Result<(), StoreError> {
    if unsafe { CredDeleteW(target(namespace, account).as_ptr(), GENERIC, 0) } == 0 {
        let code = io::Error::last_os_error().raw_os_error();
        if code != Some(NOT_FOUND) {
            return Err(error(code));
        }
    }
    Ok(())
}
