use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use pbkdf2::pbkdf2_hmac;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

pub const PBKDF2_MIN_ITERATIONS: u32 = 10_000;
pub const PBKDF2_MAX_ITERATIONS: u32 = 500_000;
pub const PBKDF2_DEFAULT_ITERATIONS: u32 = 100_000;

pub fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    hex::encode(digest)
}

pub fn sha256_bytes_hex(input: &[u8]) -> String {
    let digest = Sha256::digest(input);
    hex::encode(digest)
}

pub fn hmac_sha256_hex(secret: &str, message: &str) -> Result<String, String> {
    if secret.trim().is_empty() {
        return Err("HMAC secret must not be empty".to_string());
    }
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).map_err(|e| format!("HMAC init error: {e}"))?;
    mac.update(message.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

/// Constant-time string comparison via SHA-256 digest XOR + length check (never leaks prefix or length).
pub fn timing_safe_equal_str(a: &str, b: &str) -> bool {
    let da = Sha256::digest(a.as_bytes());
    let db = Sha256::digest(b.as_bytes());
    let len_eq = a.len().ct_eq(&b.len());
    let digest_eq = da.ct_eq(&db);
    bool::from(len_eq & digest_eq)
}

pub fn hash_password_pbkdf2(
    password: &str,
    iterations: u32,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<String, String> {
    if password.is_empty() {
        return Err("Password must not be empty".to_string());
    }
    if !(PBKDF2_MIN_ITERATIONS..=PBKDF2_MAX_ITERATIONS).contains(&iterations) {
        return Err(format!(
            "PBKDF2 iterations must be between {PBKDF2_MIN_ITERATIONS} and {PBKDF2_MAX_ITERATIONS}"
        ));
    }
    let mut salt = [0u8; 16];
    rng(&mut salt);
    let mut derived = [0u8; 32];
    pbkdf2_hmac::<Sha256>(password.as_bytes(), &salt, iterations, &mut derived);
    Ok(format!(
        "pbkdf2${iterations}${}${}",
        hex::encode(salt),
        hex::encode(derived)
    ))
}

pub fn parse_pbkdf2_stored_hash(stored: &str) -> Option<(u32, [u8; 16], String)> {
    let trimmed = stored.trim();
    let mut parts = trimmed.split('$');
    let scheme = parts.next()?;
    if !scheme.eq_ignore_ascii_case("pbkdf2") {
        return None;
    }
    let iter_str = parts.next()?;
    let salt_hex = parts.next()?;
    let hash_hex = parts.next()?;
    if parts.next().is_some() || iter_str.is_empty() || !iter_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let iterations = iter_str.parse::<u32>().ok()?;
    if !(PBKDF2_MIN_ITERATIONS..=PBKDF2_MAX_ITERATIONS).contains(&iterations) {
        return None;
    }
    if salt_hex.len() != 32 || !salt_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    if hash_hex.len() != 64 || !hash_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let salt_vec = hex::decode(salt_hex).ok()?;
    let salt: [u8; 16] = salt_vec.try_into().ok()?;
    Some((iterations, salt, hash_hex.to_ascii_lowercase()))
}

pub fn verify_password_pbkdf2(password: &str, stored: &str) -> bool {
    if password.is_empty() {
        return false;
    }
    let Some((iterations, salt, expected_hex)) = parse_pbkdf2_stored_hash(stored) else {
        return false;
    };
    let mut derived = [0u8; 32];
    pbkdf2_hmac::<Sha256>(password.as_bytes(), &salt, iterations, &mut derived);
    let computed_hex = hex::encode(derived);
    timing_safe_equal_str(&computed_hex, &expected_hex)
}

pub fn verify_webhook_signature(
    secret: &str,
    raw_body: &str,
    signature_header: Option<&str>,
    timestamp_header: Option<&str>,
    now_epoch_sec: i64,
) -> bool {
    let Some(sig_hdr) = signature_header else {
        return false;
    };
    if secret.is_empty() {
        return false;
    }
    let trimmed = sig_hdr.trim();
    let cleaned = crate::strip_ascii_prefix_ci(trimmed, "sha256=")
        .unwrap_or(trimmed)
        .to_ascii_lowercase();

    if cleaned.len() != 64 || !cleaned.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }

    if let Some(ts_raw) = timestamp_header.filter(|s| !s.is_empty()) {
        if let Ok(ts_num) = ts_raw.trim().parse::<f64>() {
            if ts_num.is_finite() && ((now_epoch_sec as f64) - ts_num).abs() <= 600.0 {
                if let Ok(expected_sepay) = hmac_sha256_hex(secret, &format!("{ts_raw}.{raw_body}")) {
                    if timing_safe_equal_str(&cleaned, &expected_sepay) {
                        return true;
                    }
                }
            }
        }
    }

    if let Ok(expected_raw) = hmac_sha256_hex(secret, raw_body) {
        return timing_safe_equal_str(&cleaned, &expected_raw);
    }
    false
}

#[derive(Debug, Clone, Default)]
pub struct AdminSessionMeta {
    pub jti: Option<String>,
    pub email: Option<String>,
    pub method: Option<String>, // "password" | "google" | "passkey"
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedAdminSession {
    pub valid: bool,
    pub jti: Option<String>,
    pub email: Option<String>,
    pub method: Option<String>,
    pub exp: Option<i64>,
}

#[derive(Serialize, Deserialize)]
struct AdminSessionClaims {
    sub: String,
    iat: i64,
    exp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    jti: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    method: Option<String>,
}

pub fn sign_admin_session(
    secret: &str,
    ttl_seconds: i64,
    meta: Option<&AdminSessionMeta>,
    now_epoch_sec: i64,
) -> Result<String, String> {
    if secret.trim().is_empty() {
        return Err("Session secret must not be empty".to_string());
    }
    let claims = AdminSessionClaims {
        sub: "owner".to_string(),
        iat: now_epoch_sec,
        exp: now_epoch_sec + ttl_seconds,
        jti: meta.and_then(|m| m.jti.clone()).filter(|s| !s.is_empty()),
        email: meta.and_then(|m| m.email.clone()).filter(|s| !s.is_empty()),
        method: meta.and_then(|m| m.method.clone()).filter(|s| !s.is_empty()),
    };
    let json_bytes = serde_json::to_vec(&claims).map_err(|e| format!("JSON serialize error: {e}"))?;
    let encoded_payload = URL_SAFE_NO_PAD.encode(json_bytes);
    let sig = hmac_sha256_hex(&format!("session:{secret}"), &encoded_payload)?;
    Ok(format!("{encoded_payload}.{sig}"))
}

pub fn verify_admin_session_decoded(
    token: Option<&str>,
    secret: Option<&str>,
    now_epoch_sec: i64,
) -> DecodedAdminSession {
    let invalid = DecodedAdminSession {
        valid: false,
        jti: None,
        email: None,
        method: None,
        exp: None,
    };
    let (Some(token), Some(secret)) = (token, secret) else {
        return invalid;
    };
    if token.is_empty() || secret.trim().is_empty() {
        return invalid;
    }
    let Some(dot_idx) = token.find('.') else {
        return invalid;
    };
    if dot_idx == 0 {
        return invalid;
    }
    let encoded_payload = &token[..dot_idx];
    let supplied_sig = &token[dot_idx + 1..];
    if supplied_sig.len() != 64 || !supplied_sig.bytes().all(|b| b.is_ascii_hexdigit()) {
        return invalid;
    }
    let Ok(expected_sig) = hmac_sha256_hex(&format!("session:{secret}"), encoded_payload) else {
        return invalid;
    };
    if !timing_safe_equal_str(&supplied_sig.to_ascii_lowercase(), &expected_sig) {
        return invalid;
    }

    let Ok(decoded_bytes) = URL_SAFE_NO_PAD.decode(encoded_payload) else {
        return invalid;
    };
    let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&decoded_bytes) else {
        return invalid;
    };
    let Some(obj) = parsed.as_object() else {
        return invalid;
    };
    if obj.get("sub").and_then(|v| v.as_str()) != Some("owner") {
        return invalid;
    }
    let Some(exp) = obj.get("exp").and_then(|v| v.as_i64()) else {
        return invalid;
    };
    if exp <= now_epoch_sec {
        return invalid;
    }

    let jti = obj
        .get("jti")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let email = obj
        .get("email")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let method = obj
        .get("method")
        .and_then(|v| v.as_str())
        .filter(|s| matches!(*s, "password" | "google" | "passkey"))
        .map(ToString::to_string);

    DecodedAdminSession {
        valid: true,
        jti,
        email,
        method,
        exp: Some(exp),
    }
}

pub fn verify_admin_session(token: Option<&str>, secret: Option<&str>, now_epoch_sec: i64) -> bool {
    verify_admin_session_decoded(token, secret, now_epoch_sec).valid
}

pub fn generate_random_secret(prefix: &str, byte_count: usize, rng: &mut dyn FnMut(&mut [u8])) -> String {
    let mut bytes = vec![0u8; byte_count];
    rng(&mut bytes);
    format!("{prefix}{}", hex::encode(bytes))
}
