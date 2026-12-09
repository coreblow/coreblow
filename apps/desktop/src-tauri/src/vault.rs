use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::{Aead, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;

pub const VAULT_PREFIX: &str = "t2:";
const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;
const MIN_CIPHER_PAYLOAD_LEN: usize = NONCE_LEN + 16; // 12-byte nonce + 16-byte GCM tag

/// Resolve `~/.coreblow` (or `$COREBLOW_STATE_DIR`) without external home-dir crates.
pub fn resolve_state_dir() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("COREBLOW_STATE_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    home_dir().map(|home| home.join(".coreblow"))
}

pub fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

/// Resolve the per-user Tauri vault key file path (`~/.coreblow/security/desktop-tauri.key`).
pub fn default_vault_key_path() -> Option<PathBuf> {
    resolve_state_dir().map(|dir| dir.join("security").join("desktop-tauri.key"))
}

fn load_or_create_key(key_path: &Path) -> Result<[u8; KEY_LEN], String> {
    if key_path.exists() {
        let bytes = fs::read(key_path).map_err(|e| format!("failed to read vault key: {e}"))?;
        if bytes.len() == KEY_LEN {
            let mut key = [0u8; KEY_LEN];
            key.copy_from_slice(&bytes);
            return Ok(key);
        }
        // Support hex-encoded 64-byte key files if manually provisioned
        if bytes.len() == KEY_LEN * 2 {
            if let Ok(text) = std::str::from_utf8(&bytes) {
                if let Some(decoded) = decode_hex_key(text) {
                    return Ok(decoded);
                }
            }
        }
        return Err("existing vault key has invalid length".to_string());
    }

    if let Some(parent) = key_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("failed to create vault key dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }

    let mut key = [0u8; KEY_LEN];
    OsRng.fill_bytes(&mut key);

    write_key_file_secure(key_path, &key)?;
    Ok(key)
}

fn decode_hex_key(hex: &str) -> Option<[u8; KEY_LEN]> {
    if hex.len() != KEY_LEN * 2 {
        return None;
    }
    let (chunks, remainder) = hex.as_bytes().as_chunks::<2>();
    if !remainder.is_empty() {
        return None;
    }
    let mut out = [0u8; KEY_LEN];
    for (idx, chunk) in chunks.iter().enumerate() {
        let hi = hex_nibble(chunk[0])?;
        let lo = hex_nibble(chunk[1])?;
        out[idx] = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn write_key_file_secure(key_path: &Path, key: &[u8; KEY_LEN]) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(key_path)
            .map_err(|e| format!("failed to create vault key file: {e}"))?;
        file.write_all(key)
            .map_err(|e| format!("failed to write vault key file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("failed to sync vault key file: {e}"))?;
        let _ = fs::set_permissions(key_path, fs::Permissions::from_mode(0o600));
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(key_path)
            .map_err(|e| format!("failed to create vault key file: {e}"))?;
        file.write_all(key)
            .map_err(|e| format!("failed to write vault key file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("failed to sync vault key file: {e}"))?;
        Ok(())
    }
}

pub fn is_available_at(key_path: &Path) -> bool {
    load_or_create_key(key_path).is_ok()
}

pub fn encrypt_with_key_path(plain: &str, key_path: &Path) -> Result<String, String> {
    if plain.is_empty() {
        return Ok(String::new());
    }
    let key_bytes = load_or_create_key(key_path)?;
    let key = Key::<Aes256Gcm>::from_slice(&key_bytes);
    let cipher = Aes256Gcm::new(key);

    let mut nonce_bytes = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, plain.as_bytes())
        .map_err(|_| "AES-256-GCM encryption failed".to_string())?;

    let mut payload = Vec::with_capacity(NONCE_LEN + ciphertext.len());
    payload.extend_from_slice(&nonce_bytes);
    payload.extend_from_slice(&ciphertext);

    Ok(format!("{VAULT_PREFIX}{}", BASE64_STANDARD.encode(payload)))
}

/// Decrypts a `t2:`-prefixed AES-256-GCM ciphertext.
///
/// If the input does NOT start with `t2:` (for example, legacy Electron `safeStorage`
/// ciphertext) or fails authentication/decoding, returns `""` cleanly so the UI falls back
/// to Gateway SSOT credentials instead of echoing raw garbage ciphertext.
pub fn decrypt_with_key_path(cipher_b64: &str, key_path: &Path) -> String {
    let Some(encoded) = cipher_b64.strip_prefix(VAULT_PREFIX) else {
        return String::new();
    };
    if encoded.is_empty() {
        return String::new();
    }
    let Ok(payload) = BASE64_STANDARD.decode(encoded) else {
        return String::new();
    };
    if payload.len() < MIN_CIPHER_PAYLOAD_LEN {
        return String::new();
    }
    let Ok(key_bytes) = load_or_create_key(key_path) else {
        return String::new();
    };

    let (nonce_bytes, ciphertext) = payload.split_at(NONCE_LEN);
    let key = Key::<Aes256Gcm>::from_slice(&key_bytes);
    let cipher = Aes256Gcm::new(key);
    let nonce = Nonce::from_slice(nonce_bytes);

    match cipher.decrypt(nonce, ciphertext) {
        Ok(plaintext) => String::from_utf8(plaintext).unwrap_or_default(),
        Err(_) => String::new(),
    }
}

pub fn is_available() -> bool {
    default_vault_key_path()
        .map(|p| is_available_at(&p))
        .unwrap_or(false)
}

pub fn encrypt(plain: &str) -> String {
    if plain.is_empty() {
        return String::new();
    }
    match default_vault_key_path() {
        Some(path) => encrypt_with_key_path(plain, &path).unwrap_or_default(),
        None => String::new(),
    }
}

pub fn decrypt(cipher_b64: &str) -> String {
    match default_vault_key_path() {
        Some(path) => decrypt_with_key_path(cipher_b64, &path),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_key_path(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("coreblow-tauri-vault-test-{label}-{nanos}"))
            .join("security")
            .join("desktop-tauri.key")
    }

    #[test]
    fn round_trip_encrypt_and_decrypt() {
        let key_path = unique_temp_key_path("roundtrip");
        let secret = "sk-coreblow-test-secret-🚀-line1\nline2";

        assert!(is_available_at(&key_path));
        let encrypted = encrypt_with_key_path(secret, &key_path).expect("encrypt should succeed");
        assert!(encrypted.starts_with(VAULT_PREFIX));
        assert_ne!(encrypted, secret);

        let decrypted = decrypt_with_key_path(&encrypted, &key_path);
        assert_eq!(decrypted, secret);

        let _ = fs::remove_dir_all(key_path.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn unique_nonces_produce_distinct_ciphertexts() {
        let key_path = unique_temp_key_path("nonces");
        let c1 = encrypt_with_key_path("same-secret", &key_path).expect("encrypt 1");
        let c2 = encrypt_with_key_path("same-secret", &key_path).expect("encrypt 2");
        assert_ne!(c1, c2);
        assert_eq!(decrypt_with_key_path(&c1, &key_path), "same-secret");
        assert_eq!(decrypt_with_key_path(&c2, &key_path), "same-secret");

        let _ = fs::remove_dir_all(key_path.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn legacy_electron_ciphertext_returns_empty_string_cleanly() {
        let key_path = unique_temp_key_path("legacy");
        let _ = is_available_at(&key_path);

        // Typical base64 output from Electron safeStorage (no `t2:` prefix)
        let legacy_electron = "djEw2N0eXBlX2VsZWN0cm9uX3NhZmVzdG9yYWdlX2Jsb2I=";
        assert_eq!(decrypt_with_key_path(legacy_electron, &key_path), "");
        assert_eq!(decrypt_with_key_path("", &key_path), "");
        assert_eq!(decrypt_with_key_path("t2:", &key_path), "");
        assert_eq!(decrypt_with_key_path("t2:not-valid-base64!!!", &key_path), "");
        assert_eq!(decrypt_with_key_path("t2:AAAA", &key_path), "");

        let _ = fs::remove_dir_all(key_path.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn tampered_ciphertext_returns_empty_string() {
        let key_path = unique_temp_key_path("tamper");
        let encrypted = encrypt_with_key_path("sensitive-token", &key_path).expect("encrypt");
        let mut raw = BASE64_STANDARD
            .decode(encrypted.strip_prefix(VAULT_PREFIX).unwrap())
            .unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 0xFF;
        let tampered = format!("{VAULT_PREFIX}{}", BASE64_STANDARD.encode(raw));

        assert_eq!(decrypt_with_key_path(&tampered, &key_path), "");

        let _ = fs::remove_dir_all(key_path.parent().unwrap().parent().unwrap());
    }

    #[test]
    fn empty_plaintext_returns_empty_string() {
        let key_path = unique_temp_key_path("empty");
        assert_eq!(encrypt_with_key_path("", &key_path).unwrap(), "");
    }

    #[cfg(unix)]
    #[test]
    fn creates_key_file_with_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let key_path = unique_temp_key_path("perms");
        assert!(is_available_at(&key_path));

        let mode = fs::metadata(&key_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let _ = fs::remove_dir_all(key_path.parent().unwrap().parent().unwrap());
    }
}
