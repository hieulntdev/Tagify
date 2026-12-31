use super::StoreError;
use std::{ffi::c_void, ptr, slice};

type Ref = *mut c_void;
const NOT_FOUND: i32 = -25300;

#[link(name = "Security", kind = "framework")]
extern "C" {
    fn SecKeychainCopyDefault(keychain: *mut Ref) -> i32;
    fn SecKeychainFindGenericPassword(
        keychain: Ref, service_len: u32, service: *const u8, account_len: u32,
        account: *const u8, length: *mut u32, password: *mut Ref, item: *mut Ref,
    ) -> i32;
    fn SecKeychainAddGenericPassword(
        keychain: Ref, service_len: u32, service: *const u8, account_len: u32,
        account: *const u8, length: u32, password: *const u8, item: *mut Ref,
    ) -> i32;
    fn SecKeychainItemModifyAttributesAndData(item: Ref, attrs: Ref, length: u32, data: *const u8) -> i32;
    fn SecKeychainItemFreeContent(attrs: Ref, data: Ref) -> i32;
    #[cfg(test)]
    fn SecKeychainItemDelete(item: Ref) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(value: Ref);
}

struct Object(Ref);
impl Drop for Object {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) };
    }
}

fn status(code: i32) -> Result<(), StoreError> {
    match code {
        0 => Ok(()),
        -128 => Err(StoreError::Cancelled), // errSecUserCanceled
        -25293 | -25308 => Err(StoreError::Denied),
        -25299 => Err(StoreError::Duplicate),
        _ => Err(StoreError::Unavailable),
    }
}

fn keychain() -> Result<Object, StoreError> {
    let mut keychain = ptr::null_mut();
    status(unsafe { SecKeychainCopyDefault(&mut keychain) })?;
    Ok(Object(keychain))
}

fn find(
    keychain: &Object, service: &str, account: &str, secret: Option<&mut String>,
) -> Result<Option<Object>, StoreError> {
    let mut item = ptr::null_mut();
    let mut length = 0_u32;
    let mut password: Ref = ptr::null_mut();
    let (length_out, data_out) = if secret.is_some() {
        (&mut length as *mut u32, &mut password as *mut Ref)
    } else {
        (ptr::null_mut(), ptr::null_mut())
    };
    let code = unsafe {
        SecKeychainFindGenericPassword(
            keychain.0, service.len() as u32, service.as_ptr(), account.len() as u32,
            account.as_ptr(), length_out, data_out, &mut item,
        )
    };
    if code == NOT_FOUND {
        return Ok(None);
    }
    status(code)?;
    let item = Object(item);
    if let Some(secret) = secret {
        if password.is_null() {
            return Err(StoreError::Invalid);
        }
        let decoded = std::str::from_utf8(unsafe { slice::from_raw_parts(password.cast(), length as usize) })
            .map(str::to_owned);
        unsafe { SecKeychainItemFreeContent(ptr::null_mut(), password) };
        *secret = decoded.map_err(|_| StoreError::Invalid)?;
    }
    Ok(Some(item))
}

pub fn check(service: &str, account: &str) -> Result<bool, StoreError> {
    Ok(find(&keychain()?, service, account, None)?.is_some())
}

pub fn get(service: &str, account: &str) -> Result<Option<String>, StoreError> {
    let mut value = String::new();
    Ok(find(&keychain()?, service, account, Some(&mut value))?.map(|_| value))
}

pub fn put(service: &str, account: &str, value: &str, create_only: bool) -> Result<(), StoreError> {
    let keychain = keychain()?;
    if !create_only {
        if let Some(item) = find(&keychain, service, account, None)? {
            return status(unsafe {
                SecKeychainItemModifyAttributesAndData(item.0, ptr::null_mut(), value.len() as u32, value.as_ptr())
            });
        }
    }
    // Security.framework supplies the item's default access control for this app.
    status(unsafe {
        SecKeychainAddGenericPassword(
            keychain.0, service.len() as u32, service.as_ptr(), account.len() as u32,
            account.as_ptr(), value.len() as u32, value.as_ptr(), ptr::null_mut(),
        )
    })
}

#[cfg(test)]
pub fn delete(service: &str, account: &str) -> Result<(), StoreError> {
    if let Some(item) = find(&keychain()?, service, account, None)? {
        status(unsafe { SecKeychainItemDelete(item.0) })?;
    }
    Ok(())
}
