use crate::crypto::{hmac_sha256_hex, sha256_bytes_hex, timing_safe_equal_str};
use crate::ssrf::assert_allowed_webhook_url;
use crate::types::TokenEndpointAuthMethod;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use url::Url;

pub const CODE_TTL_MS: i64 = 5 * 60 * 1000;
pub const ACCESS_TOKEN_TTL_SEC: i64 = 30 * 24 * 3600;
pub const REFRESH_TOKEN_TTL_SEC: i64 = 90 * 24 * 3600;
pub const CSRF_TTL_SEC: i64 = 15 * 60;
pub const MAX_OAUTH_BODY_BYTES: usize = 32 * 1024;
pub const MAX_CIMD_BYTES: usize = 32 * 1024;
pub const OAUTH_SUPPORTED_SCOPES: &[&str] = &["mcp:read", "mcp:write"];

const CHATGPT_GPT_CALLBACK_WILDCARDS: &[&str] = &[
    "https://chatgpt.com/aip/*",
    "https://chat.openai.com/aip/*",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedOauthClient {
    pub client_id: String,
    pub client_name: String,
    pub redirect_uris: Vec<String>,
    pub token_endpoint_auth_method: TokenEndpointAuthMethod,
    pub client_secret_hash: Option<String>,
    pub is_cimd: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BasicClientCredentials {
    pub client_id: String,
    pub client_secret: String,
}

pub struct ConsentHtmlParams<'a> {
    pub app_title: &'a str,
    pub client_name: &'a str,
    pub client_id: &'a str,
    pub is_cimd: bool,
    pub redirect_uri: &'a str,
    pub redirect_host: &'a str,
    pub code_challenge: &'a str,
    pub state: &'a str,
    pub resource: &'a str,
    pub default_scope: &'a str,
    pub is_admin_authenticated: bool,
    pub csrf_token: &'a str,
    pub error_message: Option<&'a str>,
}

pub fn build_protected_resource_metadata(origin: &str) -> Value {
    let origin = origin.trim_end_matches('/');
    json!({
        "resource": origin,
        "authorization_servers": [origin],
        "scopes_supported": OAUTH_SUPPORTED_SCOPES,
        "bearer_methods_supported": ["header"],
        "resource_documentation": format!("{origin}/#mcp"),
    })
}

pub fn build_authorization_server_metadata(origin: &str) -> Value {
    let origin = origin.trim_end_matches('/');
    json!({
        "issuer": origin,
        "authorization_endpoint": format!("{origin}/oauth/authorize"),
        "token_endpoint": format!("{origin}/oauth/token"),
        "registration_endpoint": format!("{origin}/oauth/register"),
        "revocation_endpoint": format!("{origin}/oauth/revoke"),
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none", "client_secret_post", "client_secret_basic"],
        "client_id_metadata_document_supported": true,
        "authorization_response_iss_parameter_supported": true,
        "scopes_supported": OAUTH_SUPPORTED_SCOPES,
    })
}

pub fn escape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn is_loopback_host(hostname: &str) -> bool {
    let h = hostname.trim().to_ascii_lowercase();
    h == "127.0.0.1" || h == "localhost" || h == "[::1]" || h == "::1"
}

pub fn validate_client_redirect_uri(raw_uri: &str) -> Result<String, String> {
    let trimmed = raw_uri.trim();
    if trimmed.is_empty() || trimmed.len() > 512 || trimmed.contains('#') || trimmed.contains('*') {
        return Err("redirect_uri không hợp lệ hoặc chứa fragment/wildcard".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "redirect_uri không đúng định dạng URL".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.fragment().is_some() {
        return Err("redirect_uri không được chứa thông tin đăng nhập hoặc fragment".to_string());
    }
    match parsed.scheme() {
        "https" => {
            assert_allowed_webhook_url(trimmed, false).map_err(|e| e.to_string())?;
            Ok(parsed.to_string())
        }
        "http" => {
            let host = parsed.host_str().unwrap_or("");
            if is_loopback_host(host) {
                Ok(parsed.to_string())
            } else {
                Err("redirect_uri chỉ hỗ trợ https:// công khai hoặc loopback http://127.0.0.1 / http://localhost".to_string())
            }
        }
        _ => Err("redirect_uri chỉ hỗ trợ https:// công khai hoặc loopback http://127.0.0.1 / http://localhost".to_string()),
    }
}

pub fn validate_oauth_client_redirect_uri(raw_uri: &str) -> Result<String, String> {
    let trimmed = raw_uri.trim();
    if CHATGPT_GPT_CALLBACK_WILDCARDS.contains(&trimmed) {
        return Ok(trimmed.to_string());
    }
    validate_client_redirect_uri(trimmed)
}

fn is_chatgpt_gpt_callback(uri: &str) -> bool {
    let rest = if let Some(r) = uri.strip_prefix("https://chatgpt.com/aip/") {
        r
    } else if let Some(r) = uri.strip_prefix("https://chat.openai.com/aip/") {
        r
    } else {
        return false;
    };
    let Some(id_part) = rest.strip_suffix("/oauth/callback") else {
        return false;
    };
    (4..=128).contains(&id_part.len())
        && id_part
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_redirect_uri_allowed(requested_uri: &str, registered_uris: &[String]) -> bool {
    if validate_client_redirect_uri(requested_uri).is_err() {
        return false;
    }
    let Ok(req_url) = Url::parse(requested_uri) else {
        return false;
    };

    for reg in registered_uris {
        if CHATGPT_GPT_CALLBACK_WILDCARDS.contains(&reg.as_str()) {
            if let Ok(reg_url) = Url::parse(reg) {
                let req_host = req_url.host_str().unwrap_or("").to_ascii_lowercase();
                let reg_host = reg_url.host_str().unwrap_or("").to_ascii_lowercase();
                if is_chatgpt_gpt_callback(requested_uri)
                    && req_url.username().is_empty()
                    && req_url.password().is_none()
                    && req_url.query().is_none()
                    && req_url.fragment().is_none()
                    && req_host == reg_host
                {
                    return true;
                }
            }
            continue;
        }
        if requested_uri == reg {
            return true;
        }
        let Ok(reg_url) = Url::parse(reg) else {
            continue;
        };
        if reg_url.scheme() == "http"
            && req_url.scheme() == "http"
            && is_loopback_host(reg_url.host_str().unwrap_or(""))
            && reg_url
                .host_str()
                .unwrap_or("")
                .eq_ignore_ascii_case(req_url.host_str().unwrap_or(""))
            && reg_url.query() == req_url.query()
        {
            if req_url.path() == reg_url.path() {
                return true;
            }
            if reg_url.path() == "/callback" && req_url.path().starts_with("/callback/") {
                return true;
            }
        }
    }
    false
}

pub fn normalize_client_name(raw: Option<&str>, fallback: &str) -> String {
    let Some(s) = raw else {
        return fallback.to_string();
    };
    let cleaned: String = s
        .chars()
        .map(|c| {
            let code = c as u32;
            if code <= 0x1F || code == 0x7F {
                ' '
            } else {
                c
            }
        })
        .collect();
    let trimmed: String = cleaned.trim().chars().take(100).collect();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed
    }
}

pub fn is_valid_resource(raw_resource: Option<&str>, origin: &str) -> bool {
    let Some(raw) = raw_resource else {
        return true;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let normalized = trimmed.trim_end_matches('/');
    let origin_norm = origin.trim_end_matches('/');
    normalized == origin_norm || normalized == format!("{origin_norm}/mcp")
}

fn match_chatgpt_scoped_cimd(client_id: &str) -> Option<&str> {
    let rest = client_id.strip_prefix("https://chatgpt.com/oauth/")?;
    let id_part = rest.strip_suffix("/client.json")?;
    if (4..=128).contains(&id_part.len())
        && id_part
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        Some(id_part)
    } else {
        None
    }
}

pub fn resolve_well_known_chatgpt_cimd_fallback(client_id: &str) -> Option<ResolvedOauthClient> {
    if client_id == "https://chatgpt.com/oauth/client.json" {
        return Some(ResolvedOauthClient {
            client_id: client_id.to_string(),
            client_name: "ChatGPT".to_string(),
            redirect_uris: vec!["https://chatgpt.com/connector_platform_oauth_redirect".to_string()],
            token_endpoint_auth_method: TokenEndpointAuthMethod::None,
            client_secret_hash: None,
            is_cimd: true,
        });
    }
    if client_id == "https://chatgpt.com/oauth/codex/client.json" {
        return Some(ResolvedOauthClient {
            client_id: client_id.to_string(),
            client_name: "Codex".to_string(),
            redirect_uris: vec![
                "http://127.0.0.1/callback".to_string(),
                "http://localhost/callback".to_string(),
            ],
            token_endpoint_auth_method: TokenEndpointAuthMethod::None,
            client_secret_hash: None,
            is_cimd: true,
        });
    }
    if let Some(scoped) = match_chatgpt_scoped_cimd(client_id) {
        return Some(ResolvedOauthClient {
            client_id: client_id.to_string(),
            client_name: "ChatGPT".to_string(),
            redirect_uris: vec![
                format!("https://chatgpt.com/connector/oauth/{scoped}"),
                "https://chatgpt.com/connector_platform_oauth_redirect".to_string(),
            ],
            token_endpoint_auth_method: TokenEndpointAuthMethod::None,
            client_secret_hash: None,
            is_cimd: true,
        });
    }
    None
}

pub fn parse_cimd_metadata_json(
    client_id: &str,
    fallback_host: &str,
    bytes: &[u8],
) -> Result<ResolvedOauthClient, String> {
    if bytes.len() > MAX_CIMD_BYTES {
        return Err("CIMD metadata vượt quá 32KB".to_string());
    }
    let val: Value =
        serde_json::from_slice(bytes).map_err(|_| "CIMD JSON không hợp lệ".to_string())?;
    let Some(obj) = val.as_object() else {
        return Err("CIMD metadata phải là JSON object".to_string());
    };
    if obj.get("client_id").and_then(Value::as_str) != Some(client_id) {
        return Err("CIMD client_id không khớp".to_string());
    }
    let Some(raw_uris) = obj.get("redirect_uris").and_then(Value::as_array) else {
        return Err("CIMD redirect_uris không hợp lệ".to_string());
    };
    if raw_uris.is_empty() || raw_uris.len() > 20 {
        return Err("CIMD redirect_uris phải có từ 1 đến 20 phần tử".to_string());
    }
    let mut valid_uris = Vec::with_capacity(raw_uris.len());
    for item in raw_uris {
        let Some(s) = item.as_str() else {
            return Err("CIMD redirect_uri phải là chuỗi".to_string());
        };
        valid_uris.push(validate_client_redirect_uri(s)?);
    }
    let client_name = normalize_client_name(
        obj.get("client_name").and_then(Value::as_str),
        fallback_host,
    );
    Ok(ResolvedOauthClient {
        client_id: client_id.to_string(),
        client_name,
        redirect_uris: valid_uris,
        token_endpoint_auth_method: TokenEndpointAuthMethod::None,
        client_secret_hash: None,
        is_cimd: true,
    })
}

pub fn is_valid_code_challenge(challenge: &str) -> bool {
    (43..=128).contains(&challenge.len())
        && challenge
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_code_verifier(verifier: &str) -> bool {
    (43..=128).contains(&verifier.len())
        && verifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

pub fn base64url_encode_no_pad(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i];
        let b1 = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };
        let b2 = if i + 2 < bytes.len() { bytes[i + 2] } else { 0 };
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < bytes.len() {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        }
        if i + 2 < bytes.len() {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        }
        i += 3;
    }
    out
}

pub fn base64_decode(input: &str) -> Option<Vec<u8>> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.is_empty() || !clean.len().is_multiple_of(4) {
        // Handle unpadded base64 cleanly as well only if length % 4 != 1
        if clean.is_empty() || clean.len() % 4 == 1 {
            return None;
        }
    }
    let mut padded = clean;
    while !padded.len().is_multiple_of(4) {
        padded.push(b'=');
    }
    let mut out = Vec::with_capacity((padded.len() / 4) * 3);
    for chunk in padded.as_chunks::<4>().0 {
        let v0 = val(chunk[0])?;
        let v1 = val(chunk[1])?;
        out.push((v0 << 2) | (v1 >> 4));
        if chunk[2] != b'=' {
            let v2 = val(chunk[2])?;
            out.push((v1 << 4) | (v2 >> 2));
            if chunk[3] != b'=' {
                let v3 = val(chunk[3])?;
                out.push((v2 << 6) | v3);
            }
        } else if chunk[3] != b'=' {
            return None;
        }
    }
    Some(out)
}

pub fn compute_pkce_s256(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64url_encode_no_pad(&digest)
}

pub fn sign_authorize_csrf_token(
    session_secret: &str,
    client_id: &str,
    redirect_uri: &str,
    code_challenge: &str,
    now_sec: i64,
) -> String {
    let exp = now_sec + CSRF_TTL_SEC;
    let key = format!("oauth-csrf:{session_secret}");
    let payload = format!("{exp}|{client_id}|{redirect_uri}|{code_challenge}");
    let sig = hmac_sha256_hex(&key, &payload).unwrap_or_default();
    format!("{exp}.{sig}")
}

pub fn verify_authorize_csrf_token(
    token: &str,
    session_secret: &str,
    client_id: &str,
    redirect_uri: &str,
    code_challenge: &str,
    now_sec: i64,
) -> bool {
    if token.is_empty() || session_secret.is_empty() {
        return false;
    }
    let Some((exp_str, sig)) = token.split_once('.') else {
        return false;
    };
    if exp_str.is_empty()
        || !exp_str.bytes().all(|b| b.is_ascii_digit())
        || sig.len() != 64
        || !sig.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return false;
    }
    let Ok(exp) = exp_str.parse::<i64>() else {
        return false;
    };
    if exp <= now_sec {
        return false;
    }
    let key = format!("oauth-csrf:{session_secret}");
    let payload = format!("{exp_str}|{client_id}|{redirect_uri}|{code_challenge}");
    let Ok(expected) = hmac_sha256_hex(&key, &payload) else {
        return false;
    };
    timing_safe_equal_str(sig, &expected)
}

pub fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)? as u8;
            let lo = (bytes[i + 2] as char).to_digit(16)? as u8;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub fn extract_basic_client_credentials(
    auth_header: Option<&str>,
) -> Option<Result<BasicClientCredentials, ()>> {
    let auth = auth_header?.trim();
    if auth.is_empty() {
        return None;
    }
    let mut parts = auth.splitn(2, char::is_whitespace);
    let scheme = parts.next()?;
    if !scheme.eq_ignore_ascii_case("basic") {
        return None;
    }
    let b64 = parts.next()?.trim();
    if b64.is_empty() || b64.contains(char::is_whitespace) {
        return Some(Err(()));
    }
    let Some(raw) = base64_decode(b64) else {
        return Some(Err(()));
    };
    let Ok(decoded) = String::from_utf8(raw) else {
        return Some(Err(()));
    };
    let Some((raw_id, raw_secret)) = decoded.split_once(':') else {
        return Some(Err(()));
    };
    if raw_id.is_empty() {
        return Some(Err(()));
    }
    let Some(client_id) = percent_decode_utf8(raw_id) else {
        return Some(Err(()));
    };
    let Some(client_secret) = percent_decode_utf8(raw_secret) else {
        return Some(Err(()));
    };
    let trimmed_id = client_id.trim().to_string();
    if trimmed_id.is_empty() {
        return Some(Err(()));
    }
    Some(Ok(BasicClientCredentials {
        client_id: trimmed_id,
        client_secret,
    }))
}

pub fn consent_csp_header(redirect_origin: Option<&str>) -> String {
    consent_csp_with_turnstile(redirect_origin, false)
}

pub fn consent_csp_with_turnstile(redirect_origin: Option<&str>, enabled: bool) -> String {
    let form_action = match redirect_origin {
        Some(o) if !o.is_empty() => format!("'self' {o}"),
        _ => "'self'".to_string(),
    };
    let challenge = if enabled {
        "script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com"
    } else {
        "script-src 'none'"
    };
    format!(
        "default-src 'none'; style-src 'unsafe-inline'; {challenge}; img-src 'self' data:; form-action {form_action}; base-uri 'none'; frame-ancestors 'none'"
    )
}

pub fn render_error_html(title: &str, message: &str) -> String {
    let t = escape_html(title);
    let m = escape_html(message);
    format!(
        r#"<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>{t}</title>
  <style>
    * {{ box-sizing: border-box; }}
    body {{ margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b1426; color: #e2e8f0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }}
    .card {{ width: 100%; max-width: 440px; background: #111c33; border: 1px solid #233354; border-radius: 16px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }}
    .badge {{ display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: rgba(239,68,68,0.16); color: #fca5a5; border: 1px solid rgba(239,68,68,0.35); margin-bottom: 14px; }}
    h1 {{ margin: 0 0 10px; font-size: 20px; color: #f8fafc; }}
    p {{ margin: 0; font-size: 14px; line-height: 1.6; color: #cbd5e1; }}
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">OAuth 2.1 · Lỗi yêu cầu</span>
    <h1>{t}</h1>
    <p>{m}</p>
  </main>
</body>
</html>"#
    )
}

pub fn render_consent_html(opts: &ConsentHtmlParams<'_>) -> String {
    render_consent_with_turnstile(opts, None)
}

pub fn render_consent_with_turnstile(
    opts: &ConsentHtmlParams<'_>,
    site_key: Option<&str>,
) -> String {
    let (script, widget) = match site_key.filter(|key| !opts.is_admin_authenticated && !key.is_empty()) {
        Some(key) => (
            r#"<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>"#,
            format!(
                r#"<div class="field"><div class="cf-turnstile" data-sitekey="{}" data-action="login" data-theme="dark"></div></div>"#,
                escape_html(key),
            ),
        ),
        None => ("", String::new()),
    };
    let read_checked = if opts.default_scope == "mcp:read" {
        "checked"
    } else {
        ""
    };
    let write_checked = if opts.default_scope == "mcp:read mcp:write" {
        "checked"
    } else {
        ""
    };
    let auth_section = if opts.is_admin_authenticated {
        r#"<div class="session-pill">
         <span class="dot"></span>
         <span>Phiên Quản trị viên đang hoạt động</span>
       </div>"#
            .to_string()
    } else {
        r#"<div class="field">
         <label for="admin-password">Mật khẩu quản trị viên</label>
         <input id="admin-password" type="password" name="password" placeholder="Nhập mật khẩu quản trị Pay Personal" autocomplete="current-password" required />
       </div>"#
            .to_string()
    };
    let error_banner = match opts.error_message {
        Some(msg) if !msg.is_empty() => {
            format!(r#"<div class="error-box" role="alert">{}</div>"#, escape_html(msg))
        }
        _ => String::new(),
    };
    let client_type_badge = if opts.is_cimd {
        "CIMD (HTTPS Metadata)"
    } else {
        "DCR (Đã đăng ký)"
    };
    let app_title = escape_html(opts.app_title);
    let client_name = escape_html(opts.client_name);
    let redirect_host = escape_html(opts.redirect_host);
    let client_id = escape_html(opts.client_id);
    let redirect_uri = escape_html(opts.redirect_uri);
    let code_challenge = escape_html(opts.code_challenge);
    let state = escape_html(opts.state);
    let resource = escape_html(opts.resource);
    let csrf_token = escape_html(opts.csrf_token);

    format!(
        r#"<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Cấp quyền MCP · {app_title}</title>{script}
  <style>
    * {{ box-sizing: border-box; }}
    body {{ margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b1426; color: #e2e8f0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }}
    .card {{ width: 100%; max-width: 480px; background: #111c33; border: 1px solid #233354; border-radius: 18px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,0.5); }}
    .header {{ display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }}
    .brand {{ font-size: 13px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: #34d399; }}
    .pkce-pill {{ font-size: 11px; font-weight: 600; padding: 4px 10px; border-radius: 999px; background: rgba(5,150,105,0.18); color: #6ee7b7; border: 1px solid rgba(5,150,105,0.4); }}
    h1 {{ margin: 0 0 8px; font-size: 21px; line-height: 1.3; color: #f8fafc; }}
    .subtitle {{ margin: 0 0 18px; font-size: 14px; line-height: 1.5; color: #94a3b8; }}
    .client-box {{ background: #0d1629; border: 1px solid #1e2d4d; border-radius: 12px; padding: 14px; margin-bottom: 18px; }}
    .client-name {{ font-size: 15px; font-weight: 700; color: #f8fafc; margin-bottom: 8px; word-break: break-word; }}
    .badges {{ display: flex; flex-wrap: wrap; gap: 8px; }}
    .badge {{ font-size: 12px; padding: 4px 10px; border-radius: 999px; background: #172542; color: #cbd5e1; border: 1px solid #283c66; }}
    .badge-host {{ color: #93c5fd; border-color: rgba(59,130,246,0.35); background: rgba(59,130,246,0.12); }}
    .section-label {{ font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #94a3b8; margin-bottom: 10px; }}
    .scope-list {{ display: flex; flex-direction: column; gap: 10px; margin-bottom: 18px; }}
    .scope-option {{ display: flex; align-items: flex-start; gap: 10px; padding: 12px 14px; border-radius: 12px; background: #0d1629; border: 1px solid #1e2d4d; cursor: pointer; }}
    .scope-option input {{ margin-top: 3px; accent-color: #059669; }}
    .scope-title {{ font-size: 14px; font-weight: 600; color: #f1f5f9; line-height: 1.45; }}
    .session-pill {{ display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-radius: 12px; background: rgba(5,150,105,0.14); border: 1px solid rgba(5,150,105,0.38); color: #a7f3d0; font-size: 13px; font-weight: 600; margin-bottom: 18px; }}
    .dot {{ width: 8px; height: 8px; border-radius: 999px; background: #10b981; flex-shrink: 0; }}
    .field {{ margin-bottom: 18px; }}
    .field label {{ display: block; font-size: 13px; font-weight: 600; color: #cbd5e1; margin-bottom: 8px; }}
    .field input {{ width: 100%; padding: 11px 13px; border-radius: 10px; border: 1px solid #2b3f6b; background: #091120; color: #f8fafc; font-size: 14px; }}
    .field input:focus {{ outline: 2px solid #059669; border-color: #059669; }}
    .error-box {{ background: rgba(239,68,68,0.14); border: 1px solid rgba(239,68,68,0.4); color: #fecaca; padding: 11px 14px; border-radius: 10px; font-size: 13px; margin-bottom: 16px; }}
    .actions {{ display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }}
    button {{ border: 0; border-radius: 10px; padding: 12px 16px; font-size: 14px; font-weight: 700; cursor: pointer; }}
    .btn-allow {{ background: #059669; color: #ffffff; }}
    .btn-deny {{ background: #1e293b; color: #cbd5e1; border: 1px solid #334155; }}
    .footnote {{ margin-top: 14px; font-size: 12px; color: #64748b; line-height: 1.5; }}
  </style>
</head>
<body>
  <main class="card">
    <div class="header">
      <span class="brand">{app_title} · MCP</span>
      <span class="pkce-pill">OAuth 2.1 + PKCE</span>
    </div>
    <h1>Cho phép ứng dụng kết nối MCP?</h1>
    <p class="subtitle">Ứng dụng bên dưới đang yêu cầu quyền truy cập vào cổng MCP của cửa hàng bạn.</p>

    <div class="client-box">
      <div class="client-name">{client_name}</div>
      <div class="badges">
        <span class="badge badge-host">Chuyển hướng: {redirect_host}</span>
        <span class="badge">{client_type_badge}</span>
      </div>
    </div>

    {error_banner}

    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="response_type" value="code" />
      <input type="hidden" name="client_id" value="{client_id}" />
      <input type="hidden" name="redirect_uri" value="{redirect_uri}" />
      <input type="hidden" name="code_challenge" value="{code_challenge}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <input type="hidden" name="state" value="{state}" />
      <input type="hidden" name="resource" value="{resource}" />
      <input type="hidden" name="csrf_token" value="{csrf_token}" />

      <div class="section-label">Phạm vi quyền hạn</div>
      <div class="scope-list">
        <label class="scope-option">
          <input type="radio" name="scope" value="mcp:read" {read_checked} />
          <span class="scope-title">Chỉ đọc — Xem doanh thu, giao dịch &amp; tạo mã QR (mcp:read)</span>
        </label>
        <label class="scope-option">
          <input type="radio" name="scope" value="mcp:read mcp:write" {write_checked} />
          <span class="scope-title">Đọc &amp; Cấu hình — Tạo link thu tiền, sửa cài đặt &amp; mẫu hoá đơn (mcp:read mcp:write)</span>
        </label>
      </div>

      {auth_section}{widget}

      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn-deny" formnovalidate>Từ chối</button>
        <button type="submit" name="decision" value="allow" class="btn-allow">Cho phép kết nối</button>
      </div>
    </form>

    <p class="footnote">Bạn có thể thu hồi phiên kết nối này bất kỳ lúc nào trong trang Quản trị → MCP &amp; AI Agent.</p>
  </main>
</body>
</html>"#
    )
}

pub fn build_redirect_location(target_uri: &str, params: &[(&str, &str)]) -> Result<String, String> {
    let mut url = Url::parse(target_uri).map_err(|_| "redirect_uri không hợp lệ".to_string())?;
    {
        let mut pairs = url.query_pairs_mut();
        for (k, v) in params {
            if !v.is_empty() {
                pairs.append_pair(k, v);
            }
        }
    }
    Ok(url.to_string())
}

pub fn hash_oauth_secret(raw: &str) -> String {
    sha256_bytes_hex(raw.as_bytes())
}

#[cfg(test)]
mod consent_widget_tests {
    use super::*;

    #[test]
    fn turnstile_only_renders_for_configured_password_consent() {
        let mut form = ConsentHtmlParams {
            app_title: "Demo",
            client_name: "Test shop",
            client_id: "fixture",
            is_cimd: false,
            redirect_uri: "https://shop.invalid/callback",
            redirect_host: "shop.invalid",
            code_challenge: "fixture-challenge",
            state: "fixture-state",
            resource: "",
            default_scope: "mcp:read",
            is_admin_authenticated: false,
            csrf_token: "fixture-form",
            error_message: None,
        };
        assert!(!render_consent_html(&form).contains("cf-turnstile"));
        let page = render_consent_with_turnstile(&form, Some("demo-site"));
        assert!(page.contains(r#"data-sitekey="demo-site" data-action="login""#));
        assert!(page.contains(r#"name="csrf_token" value="fixture-form""#));
        assert!(consent_csp_header(None).contains("script-src 'none'"));
        let policy = consent_csp_with_turnstile(None, true);
        assert!(policy.contains("script-src https://challenges.cloudflare.com;"));
        assert!(policy.contains("frame-src https://challenges.cloudflare.com;"));
        form.is_admin_authenticated = true;
        let signed_in = render_consent_with_turnstile(&form, Some("demo-site"));
        assert!(!signed_in.contains("challenges.cloudflare.com"));
        assert!(signed_in.contains("session-pill"));
    }
}
