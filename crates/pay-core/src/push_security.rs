use crate::ssrf::assert_allowed_webhook_url;
use crate::types::{TransactionDirection, TransactionRecord};
use crate::vietqr::format_vnd;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::OnceLock;

const ALLOWED_PUSH_EXACT_HOSTS: &[&str] = &[
    "fcm.googleapis.com",
    "android.googleapis.com",
    "updates.push.services.mozilla.com",
    "web.push.apple.com",
];

const ALLOWED_PUSH_HOST_SUFFIXES: &[&str] = &[
    ".fcm.googleapis.com",
    ".push.googleapis.com",
    ".push.services.mozilla.com",
    ".push.apple.com",
    ".notify.windows.com",
];

pub fn is_allowed_web_push_host(hostname: &str) -> bool {
    let clean = hostname.trim().to_ascii_lowercase();
    let clean = clean.trim_end_matches('.');
    if clean.is_empty() {
        return false;
    }
    if ALLOWED_PUSH_EXACT_HOSTS.contains(&clean) {
        return true;
    }
    ALLOWED_PUSH_HOST_SUFFIXES
        .iter()
        .any(|suffix| clean.ends_with(suffix) && clean.len() > suffix.len())
}

pub fn decode_base64url_strict(input: &str) -> Result<Vec<u8>, String> {
    let clean = input.trim();
    if clean.is_empty()
        || !clean
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Dữ liệu khoá base64url không hợp lệ".to_string());
    }
    URL_SAFE_NO_PAD
        .decode(clean)
        .map_err(|_| "Dữ liệu khoá base64url không hợp lệ".to_string())
}

pub fn encode_base64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedPushSubscription {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
}

pub fn validate_push_subscription_input(
    endpoint: &str,
    p256dh: &str,
    auth: &str,
    allow_local: bool,
) -> Result<ValidatedPushSubscription, String> {
    let endpoint_raw = endpoint.trim();
    if endpoint_raw.is_empty() || endpoint_raw.len() > 2048 {
        return Err("Endpoint Web Push không hợp lệ".to_string());
    }
    let parsed_url = assert_allowed_webhook_url(endpoint_raw, allow_local)?;
    let host = parsed_url.host_str().unwrap_or("");
    if !allow_local && !is_allowed_web_push_host(host) {
        return Err(
            "Máy chủ Web Push không nằm trong danh sách nhà cung cấp trình duyệt hợp lệ"
                .to_string(),
        );
    }

    let p256dh_raw = p256dh.trim();
    let auth_raw = auth.trim();
    if p256dh_raw.is_empty() || auth_raw.is_empty() {
        return Err("Thiếu khoá p256dh hoặc auth của Web Push".to_string());
    }
    let p256dh_bytes = decode_base64url_strict(p256dh_raw)?;
    let auth_bytes = decode_base64url_strict(auth_raw)?;
    if p256dh_bytes.len() != 65 || p256dh_bytes[0] != 0x04 {
        return Err(
            "Khoá công khai p256dh không đúng chuẩn P-256 uncompressed (65 bytes)".to_string(),
        );
    }
    if auth_bytes.len() != 16 {
        return Err("Khoá auth Web Push phải dài đúng 16 bytes".to_string());
    }

    Ok(ValidatedPushSubscription {
        endpoint: parsed_url.to_string(),
        p256dh: p256dh_raw.to_string(),
        auth: auth_raw.to_string(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushNotificationPayload {
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

pub fn build_lock_screen_push_payload(
    tx: &TransactionRecord,
    url: &str,
) -> PushNotificationPayload {
    let sign = if tx.transaction_type == TransactionDirection::Debit {
        "-"
    } else {
        "+"
    };
    let bank_label = if tx.bank_name.is_empty() {
        tx.bank_code.as_str()
    } else {
        tx.bank_name.as_str()
    };
    let title = format!("{sign}{} · {bank_label}", format_vnd(tx.amount as f64));
    let mut parts = Vec::new();
    if let Some(ref oid) = tx.order_id {
        if !oid.is_empty() {
            parts.push(format!("Đơn {oid}"));
        }
    }
    let raw_detail = tx
        .description
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| tx.sender_name.as_deref().filter(|s| !s.is_empty()))
        .unwrap_or("Biến động số dư mới");
    let snippet: String = raw_detail.chars().take(90).collect();
    parts.push(snippet);

    PushNotificationPayload {
        title,
        body: parts.join(" · "),
        tag: Some(format!("tx-{}", tx.id)),
        url: Some(url.to_string()),
    }
}

// ─── Email Routing Helpers ───────────────────────────────────────────────────

pub fn normalize_domain_host(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    let no_scheme = if let Some(rest) = lower.strip_prefix("https://") {
        rest
    } else if let Some(rest) = lower.strip_prefix("http://") {
        rest
    } else {
        lower.as_str()
    };
    let no_path = no_scheme.split('/').next().unwrap_or("");
    no_path.trim_end_matches('.').to_string()
}

pub fn is_valid_email_routing_domain(domain: &str) -> bool {
    static DOMAIN_RE: OnceLock<Regex> = OnceLock::new();
    let re = DOMAIN_RE
        .get_or_init(|| Regex::new(r"^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$").unwrap());
    !domain.is_empty() && re.is_match(domain)
}

pub fn sanitize_email_local_part(raw: Option<&str>) -> String {
    let base = raw.unwrap_or("pay").trim().to_ascii_lowercase();
    let before_at = base.split('@').next().unwrap_or("");
    before_at
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'))
        .collect()
}

pub fn build_zone_candidates(domain: &str) -> Vec<String> {
    let parts: Vec<&str> = domain.split('.').filter(|p| !p.is_empty()).collect();
    if parts.len() < 2 {
        return vec![domain.to_string()];
    }
    let max_i = parts.len().saturating_sub(2);
    (0..=max_i).map(|i| parts[i..].join(".")).collect()
}

// ─── JWT & Cloud Access / Google ID Token Helpers ────────────────────────────

pub fn normalize_team_domain(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    let no_scheme = if let Some(rest) = lower.strip_prefix("https://") {
        rest
    } else if let Some(rest) = lower.strip_prefix("http://") {
        rest
    } else {
        lower.as_str()
    };
    let cleaned = no_scheme.split('/').next().unwrap_or("");
    if cleaned.is_empty() {
        return String::new();
    }
    let host = if cleaned.contains('.') {
        cleaned.to_string()
    } else {
        format!("{cleaned}.cloudflareaccess.com")
    };
    static TEAM_HOST_RE: OnceLock<Regex> = OnceLock::new();
    let re = TEAM_HOST_RE.get_or_init(|| Regex::new(r"^[a-z0-9-]+(?:\.[a-z0-9-]+)+$").unwrap());
    if re.is_match(&host) {
        host
    } else {
        String::new()
    }
}

#[derive(Debug, Clone)]
pub struct ParsedJwt {
    pub alg: String,
    pub kid: Option<String>,
    pub payload: Value,
    pub signing_input: String,
    pub signature: Vec<u8>,
}

pub fn decode_base64url_lenient(input: &str) -> Result<Vec<u8>, String> {
    let trimmed = input.trim().trim_end_matches('=');
    URL_SAFE_NO_PAD
        .decode(trimmed)
        .map_err(|_| "Invalid base64url segment".to_string())
}

pub fn parse_rs256_jwt(token: &str) -> Result<ParsedJwt, String> {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 {
        return Err("JWT không đúng định dạng 3 phần".to_string());
    }
    let header_bytes = decode_base64url_lenient(parts[0])?;
    let payload_bytes = decode_base64url_lenient(parts[1])?;
    let sig_bytes = decode_base64url_lenient(parts[2])?;

    let header: Value =
        serde_json::from_slice(&header_bytes).map_err(|_| "JWT header không hợp lệ".to_string())?;
    let payload: Value = serde_json::from_slice(&payload_bytes)
        .map_err(|_| "JWT payload không hợp lệ".to_string())?;

    let alg = header
        .get("alg")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if alg != "RS256" {
        return Err("JWT không sử dụng thuật toán RS256 hợp lệ".to_string());
    }
    let kid = header
        .get("kid")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    Ok(ParsedJwt {
        alg,
        kid,
        payload,
        signing_input: format!("{}.{}", parts[0], parts[1]),
        signature: sig_bytes,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoogleIdClaims {
    pub email: String,
    pub name: Option<String>,
    pub picture: Option<String>,
    pub sub: Option<String>,
}

pub fn validate_google_id_token_claims(
    payload: &Value,
    expected_client_id: &str,
    now_sec: i64,
) -> Result<GoogleIdClaims, String> {
    let iss = payload.get("iss").and_then(|v| v.as_str()).unwrap_or("");
    if iss != "https://accounts.google.com" && iss != "accounts.google.com" {
        return Err("Google ID token có issuer không hợp lệ".to_string());
    }
    let aud = payload.get("aud").and_then(|v| v.as_str()).unwrap_or("");
    if aud != expected_client_id {
        return Err("Google ID token không khớp Client ID".to_string());
    }
    let exp = payload.get("exp").and_then(|v| v.as_f64());
    if !exp.is_some_and(|e| e.is_finite() && e > now_sec as f64) {
        return Err("Google ID token đã hết hạn".to_string());
    }
    let iat = payload.get("iat").and_then(|v| v.as_f64());
    if !iat.is_some_and(|i| i.is_finite() && i <= (now_sec + 300) as f64) {
        return Err("Google ID token có thời gian phát hành không hợp lệ".to_string());
    }
    if payload.get("email_verified").and_then(|v| v.as_bool()) != Some(true) {
        return Err("Tài khoản Google chưa xác minh email".to_string());
    }
    let email = payload
        .get("email")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    static EMAIL_RE: OnceLock<Regex> = OnceLock::new();
    let re = EMAIL_RE.get_or_init(|| Regex::new(r"^[^\s@]+@[^\s@]+\.[^\s@]{2,}$").unwrap());
    if email.is_empty() || !re.is_match(&email) {
        return Err("Google ID token không chứa địa chỉ email hợp lệ".to_string());
    }
    let opt_str = |k: &str| -> Option<String> {
        payload
            .get(k)
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
    };
    Ok(GoogleIdClaims {
        email,
        name: opt_str("name"),
        picture: opt_str("picture"),
        sub: opt_str("sub"),
    })
}

#[allow(clippy::result_unit_err)]
pub fn validate_cf_access_jwt_claims(
    payload: &Value,
    team_host: &str,
    expected_aud: &str,
    now_sec: i64,
) -> Result<Option<String>, ()> {
    let iss = payload.get("iss").and_then(|v| v.as_str()).unwrap_or("");
    let expected_iss = format!("https://{team_host}");
    if normalize_team_domain(iss) != team_host && iss != expected_iss {
        return Err(());
    }

    let aud_ok = match payload.get("aud") {
        Some(Value::String(s)) => s == expected_aud,
        Some(Value::Array(arr)) => arr.iter().any(|v| match v {
            Value::String(s) => s == expected_aud,
            Value::Number(n) => n.to_string() == expected_aud,
            _ => false,
        }),
        _ => false,
    };
    if !aud_ok {
        return Err(());
    }

    let exp = payload.get("exp").and_then(|v| v.as_f64());
    if !exp.is_some_and(|e| e.is_finite() && e >= (now_sec - 30) as f64) {
        return Err(());
    }
    if let Some(nbf) = payload.get("nbf").and_then(|v| v.as_f64()) {
        if !nbf.is_finite() || nbf > (now_sec + 30) as f64 {
            return Err(());
        }
    }
    let email = payload
        .get("email")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Ok(email)
}
