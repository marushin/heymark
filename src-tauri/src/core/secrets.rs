//! API keys, kept in the OS credential store (Windows Credential Manager, macOS Keychain).

use keyring::{Entry, Error};

/// The only names the frontend may use.
const NAMES: [&str; 4] = ["local", "openai", "claude", "gemini"];

fn entry(service: &str, name: &str) -> Result<Entry, String> {
    if !NAMES.contains(&name) {
        return Err(format!("unknown secret: {name}"));
    }
    Entry::new(service, &format!("{name}-api-key")).map_err(|e| e.to_string())
}

pub fn get(service: &str, name: &str) -> Result<Option<String>, String> {
    match entry(service, name)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// An empty value removes the entry.
pub fn set(service: &str, name: &str, value: &str) -> Result<(), String> {
    let entry = entry(service, name)?;
    if !value.is_empty() {
        return entry.set_password(value).map_err(|e| e.to_string());
    }
    match entry.delete_credential() {
        Ok(()) | Err(Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stores_reads_and_removes_a_key() {
        let service = format!("heymark-test-{}", std::process::id());
        assert_eq!(get(&service, "openai").unwrap(), None);
        set(&service, "openai", "키-123").unwrap();
        assert_eq!(get(&service, "openai").unwrap().as_deref(), Some("키-123"));
        set(&service, "openai", "").unwrap();
        assert_eq!(get(&service, "openai").unwrap(), None);
        set(&service, "openai", "").unwrap(); // removing twice is fine
        assert!(get(&service, "password").is_err());
    }
}
