use aes_gcm::{Aes256Gcm, KeyInit, Nonce, aead::Aead};
use axum::http::{HeaderMap, HeaderValue, header};
use rand::{RngCore, rngs::OsRng};
use sha2::{Digest, Sha256};

pub const SESSION_COOKIE: &str = "moq_guest";

pub fn new_session_token() -> String {
    let mut bytes = [0_u8; 32];
    OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

pub fn hash_session_token(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

pub fn session_token_from_headers(headers: &HeaderMap) -> Option<String> {
    let cookie = headers.get(header::COOKIE)?.to_str().ok()?;
    let token = cookie.split(';').find_map(|part| {
        let (name, value) = part.trim().split_once('=')?;
        (name == SESSION_COOKIE).then(|| value.to_owned())
    })?;
    if token.len() != 64 || hex::decode(&token).is_err() {
        return None;
    }
    Some(token)
}

pub fn session_cookie(
    token: &str,
    max_age_seconds: u64,
    secure: bool,
) -> Result<HeaderValue, String> {
    let secure_flag = if secure { "; Secure" } else { "" };
    let value = format!(
        "{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age_seconds}{secure_flag}"
    );
    HeaderValue::from_str(&value)
        .map_err(|_| "Could not create the guest session cookie".to_owned())
}

pub fn encrypt_secret(key: &[u8; 32], secret: &str) -> Result<Vec<u8>, String> {
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|_| "Invalid token encryption key".to_owned())?;
    let mut nonce_bytes = [0_u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let encrypted = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), secret.as_bytes())
        .map_err(|_| "Could not encrypt a relay token".to_owned())?;
    let mut output = nonce_bytes.to_vec();
    output.extend_from_slice(&encrypted);
    Ok(output)
}

pub fn decrypt_secret(key: &[u8; 32], encrypted: &[u8]) -> Result<String, String> {
    if encrypted.len() <= 12 {
        return Err("Stored relay token is invalid".to_owned());
    }
    let (nonce, ciphertext) = encrypted.split_at(12);
    let cipher =
        Aes256Gcm::new_from_slice(key).map_err(|_| "Invalid token encryption key".to_owned())?;
    let decrypted = cipher
        .decrypt(Nonce::from_slice(nonce), ciphertext)
        .map_err(|_| "Could not decrypt a relay token".to_owned())?;
    String::from_utf8(decrypted).map_err(|_| "Stored relay token is not valid text".to_owned())
}
