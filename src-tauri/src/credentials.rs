use crate::profile;
use serde_json::{json, Value};
use std::{fs::File, io, path::PathBuf};

#[cfg(target_os = "macos")]
#[path = "credentials/keychain.rs"]
mod native;
#[cfg(windows)]
#[path = "credentials/windows.rs"]
mod native;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StoreError {
    Denied,
    Cancelled,
    Duplicate,
    Unavailable,
    Invalid,
}

impl StoreError {
    fn code(self) -> &'static str {
        match self {
            Self::Denied => "CREDENTIAL_DENIED",
            Self::Cancelled => "CREDENTIAL_CANCELLED",
            Self::Duplicate => "CREDENTIAL_CONFLICT",
            Self::Unavailable => "CREDENTIAL_UNAVAILABLE",
            Self::Invalid => "CREDENTIAL_INVALID",
        }
    }
}

pub struct Credentials {
    namespace: Option<String>,
    profile: PathBuf,
    lock: Option<File>,
}

impl Credentials {
    pub fn new(identifier: &str, profile: PathBuf, ephemeral: bool, test: Option<&str>) -> Self {
        let namespace = if ephemeral {
            test.filter(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()))
                .map(|id| format!("{identifier}.test.{}", id.to_ascii_lowercase()))
        } else {
            Some(identifier.to_owned())
        };
        Self { namespace, profile, lock: None }
    }

    pub fn request(&mut self, payload: Value) -> Value {
        let operation = payload["operation"].as_str();
        match operation {
            Some("lock") if self.lock.is_none() => match profile::try_settings_lock(&self.profile) {
                Ok(lock) => {
                    self.lock = Some(lock);
                    json!({"ok": true})
                }
                Err(error) => {
                    let busy = error.kind() == io::ErrorKind::WouldBlock
                        || (cfg!(windows) && error.raw_os_error() == Some(32));
                    json!({"code": if busy { "SETTINGS_BUSY" } else { "SETTINGS_PERMISSION" }})
                }
            },
            Some("lock") => json!({"code": "SETTINGS_BUSY"}),
            Some("unlock") => {
                self.lock = None;
                json!({"ok": true})
            }
            Some(operation) => match self.store_request(operation, &payload) {
                Ok(value) => value,
                Err(error) => json!({"code": error.code()}),
            },
            None => json!({"code": StoreError::Invalid.code()}),
        }
    }

    fn store_request(&self, operation: &str, payload: &Value) -> Result<Value, StoreError> {
        let (account, max) = match payload["key"].as_str() {
            Some("discogsToken") => ("discogs", 500),
            Some("acoustIdApiKey") => ("acoustid", 200),
            _ => return Err(StoreError::Invalid),
        };
        let Some(namespace) = self.namespace.as_deref() else {
            return match operation {
                "check" => Ok(json!({"configured": false})),
                "get" => Ok(json!({"value": null})),
                _ => Err(StoreError::Unavailable),
            };
        };
        match operation {
            "check" => Ok(json!({"configured": native::check(namespace, account)?})),
            "get" => Ok(json!({"value": native::get(namespace, account)?})),
            "create" | "set" if self.lock.is_some() => {
                let value = payload["value"].as_str().filter(|value| {
                    !value.is_empty() && value.encode_utf16().count() <= max
                        && !value.chars().any(|c| c.is_whitespace() || c.is_ascii_control())
                }).ok_or(StoreError::Invalid)?;
                native::put(namespace, account, value, operation == "create")?;
                Ok(json!({"ok": true}))
            }
            _ => Err(StoreError::Invalid),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ephemeral_credentials_can_never_resolve_production() {
        let make = |ephemeral, id| Credentials::new("com.tagify.tauri", PathBuf::new(), ephemeral, id);
        assert!(make(true, None).namespace.is_none());
        assert!(make(true, Some("com.tagify.tauri")).namespace.is_none());
        let test = make(true, Some("BA000000000000000000000000000042"));
        assert_eq!(test.namespace.as_deref(), Some("com.tagify.tauri.test.ba000000000000000000000000000042"));
        assert_eq!(make(false, None).namespace.as_deref(), Some("com.tagify.tauri"));
    }

    #[test]
    fn settings_lock_releases_without_unlinking() {
        let dir = std::env::temp_dir().join(format!("tagify-settings-lock-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let lock = profile::try_settings_lock(&dir).unwrap();
        assert!(profile::try_settings_lock(&dir).is_err());
        drop(lock);
        assert!(profile::try_settings_lock(&dir).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[ignore = "uses the interactive user's OS credential store with an isolated test namespace"]
    fn native_credential_lifecycle() {
        let test = std::env::var("MUSIC_METADATA_CREDENTIAL_TEST_NAMESPACE").unwrap();
        let namespace = Credentials::new("com.tagify.tauri", PathBuf::new(), true, Some(&test))
            .namespace.unwrap();
        let account = "acoustid";
        assert_eq!(native::get(&namespace, account), Ok(None));
        assert_eq!(native::check(&namespace, account), Ok(false));
        native::put(&namespace, account, "Tagify-fixture-á", true).unwrap();
        struct Cleanup<'a>(&'a str, &'a str);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                native::delete(self.0, self.1).expect("remove the credential created by this test");
            }
        }
        let cleanup = Cleanup(&namespace, account);
        assert_eq!(native::check(&namespace, account), Ok(true));
        assert_eq!(native::get(&namespace, account).unwrap().as_deref(), Some("Tagify-fixture-á"));
        assert_eq!(native::put(&namespace, account, "conflict", true), Err(StoreError::Duplicate));
        native::put(&namespace, account, "updated-fixture", false).unwrap();
        assert_eq!(native::get(&namespace, account).unwrap().as_deref(), Some("updated-fixture"));
        drop(cleanup);
        assert_eq!(native::get(&namespace, account), Ok(None));
    }
}
