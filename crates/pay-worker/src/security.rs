use axum::body::Body;
use http::{HeaderMap, Response, StatusCode};
use pay_core::db::normalize_email_items;
use pay_core::push_security::{
    normalize_team_domain, parse_rs256_jwt, validate_cf_access_jwt_claims,
    validate_google_id_token_claims,
};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;
use wasm_bindgen::JsValue;
use worker::{Headers, Method, Request, RequestInit};

use crate::env::AppEnv;
use crate::js_shims::{
    fetch_with_timeout, now_ms, now_sec, read_response_bytes_bounded, verify_rs256_jwk_signature,
};
use crate::middleware::error_json;

const ACCESS_JWKS_CACHE_TTL_MS: i64 = 10 * 60 * 1000;
const GOOGLE_JWKS_URL: &str = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_JWKS_CACHE_TTL_MS: i64 = 5 * 60 * 1000;
const MAX_UPSTREAM_AUTH_BYTES: usize = 64 * 1024;

#[derive(Clone)]
struct CachedJwks {
    fetched_at_ms: i64,
    keys: Vec<Value>,
}

thread_local! {
    static ACCESS_JWKS_CACHE: RefCell<HashMap<String, CachedJwks>> = RefCell::new(HashMap::new());
    static GOOGLE_JWKS_CACHE: RefCell<Option<CachedJwks>> = const { RefCell::new(None) };
}

fn jwk_has_kid_rsa(keys: &[Value], kid: &str) -> bool {
    keys.iter().any(|k| {
        k.get("kid").and_then(|v| v.as_str()) == Some(kid)
            && k.get("kty").and_then(|v| v.as_str()) == Some("RSA")
    })
}

async fn fetch_jwks_json(url: &str, label: &str) -> Result<Vec<Value>, String> {
    let req = Request::new(url, Method::Get).map_err(|e| e.to_string())?;
    let mut resp = fetch_with_timeout(req, 6000).await?;
    let status = resp.status_code();
    if !(200..300).contains(&status) {
        return Err(format!("{label} HTTP {status}"));
    }
    let bytes =
        read_response_bytes_bounded(&mut resp, MAX_UPSTREAM_AUTH_BYTES, &format!("{label} response exceeded 64KB limit"))
            .await?;
    let val: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let keys = val
        .get("keys")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(keys)
}

async fn fetch_google_jwks(force_refresh: bool) -> Result<(Vec<Value>, bool), String> {
    let now = now_ms();
    if !force_refresh {
        if let Some(cached) = GOOGLE_JWKS_CACHE.with(|c| c.borrow().clone()) {
            if now - cached.fetched_at_ms < GOOGLE_JWKS_CACHE_TTL_MS {
                return Ok((cached.keys, true));
            }
        }
    }
    let keys = fetch_jwks_json(GOOGLE_JWKS_URL, "Google certs").await?;
    GOOGLE_JWKS_CACHE.with(|c| {
        *c.borrow_mut() = Some(CachedJwks {
            fetched_at_ms: now_ms(),
            keys: keys.clone(),
        });
    });
    Ok((keys, false))
}

async fn fetch_access_jwks(team_host: &str, force_refresh: bool) -> Result<(Vec<Value>, bool), String> {
    let now = now_ms();
    if !force_refresh {
        if let Some(cached) = ACCESS_JWKS_CACHE.with(|c| c.borrow().get(team_host).cloned()) {
            if now - cached.fetched_at_ms < ACCESS_JWKS_CACHE_TTL_MS {
                return Ok((cached.keys, true));
            }
        }
    }
    let url = format!("https://{team_host}/cdn-cgi/access/certs");
    let keys = fetch_jwks_json(&url, "Access certs").await?;
    ACCESS_JWKS_CACHE.with(|c| {
        c.borrow_mut().insert(
            team_host.to_string(),
            CachedJwks {
                fetched_at_ms: now_ms(),
                keys: keys.clone(),
            },
        );
    });
    Ok((keys, false))
}

async fn verify_rs256_against_jwks(
    signing_input: &str,
    signature: &[u8],
    kid: Option<&str>,
    keys: &[Value],
) -> bool {
    let candidate_keys: Vec<&Value> = keys
        .iter()
        .filter(|k| k.get("kty").and_then(|v| v.as_str()) == Some("RSA"))
        .filter(|k| match kid {
            Some(expected_kid) => k.get("kid").and_then(|v| v.as_str()) == Some(expected_kid),
            None => true,
        })
        .collect();
    if candidate_keys.is_empty() {
        return false;
    }
    let signed_bytes = signing_input.as_bytes();
    for jwk in candidate_keys {
        if let Some(alg) = jwk.get("alg").and_then(|v| v.as_str()) {
            if alg != "RS256" {
                continue;
            }
        }
        if verify_rs256_jwk_signature(jwk, signed_bytes, signature)
            .await
            .unwrap_or(false)
        {
            return true;
        }
    }
    false
}

pub struct GoogleVerifyResult {
    pub ok: bool,
    pub email: Option<String>,
    pub name: Option<String>,
    pub picture: Option<String>,
    pub sub: Option<String>,
    pub error: Option<String>,
}

pub async fn verify_google_id_token(
    id_token: &str,
    expected_client_id: &str,
) -> GoogleVerifyResult {
    let err_res = |msg: &str| GoogleVerifyResult {
        ok: false,
        email: None,
        name: None,
        picture: None,
        sub: None,
        error: Some(msg.to_string()),
    };

    let token = id_token.trim();
    let expected_aud = expected_client_id.trim();
    if token.is_empty() || token.len() > 8192 || expected_aud.is_empty() {
        return err_res("Thiếu Google ID token hoặc Client ID");
    }

    let parsed = match parse_rs256_jwt(token) {
        Ok(p) => p,
        Err(msg) => {
            if msg.contains("RS256") {
                return err_res("Google ID token không sử dụng thuật toán RS256 hợp lệ");
            }
            return err_res("Google ID token không đúng định dạng JWT");
        }
    };

    let claims = match validate_google_id_token_claims(&parsed.payload, expected_aud, now_sec()) {
        Ok(c) => c,
        Err(msg) => return err_res(&msg),
    };

    let (mut keys, from_cache) = match fetch_google_jwks(false).await {
        Ok(res) => res,
        Err(_) => return err_res("Không thể tải khoá công khai từ Google OAuth"),
    };

    if from_cache {
        if let Some(ref kid) = parsed.kid {
            if !jwk_has_kid_rsa(&keys, kid) {
                if let Ok((refreshed, _)) = fetch_google_jwks(true).await {
                    keys = refreshed;
                }
            }
        }
    }

    if !verify_rs256_against_jwks(
        &parsed.signing_input,
        &parsed.signature,
        parsed.kid.as_deref(),
        &keys,
    )
    .await
    {
        return err_res("Chữ ký Google ID token không hợp lệ");
    }

    GoogleVerifyResult {
        ok: true,
        email: Some(claims.email),
        name: claims.name,
        picture: claims.picture,
        sub: claims.sub,
        error: None,
    }
}

pub async fn verify_cloudflare_access_jwt(
    headers: &HeaderMap,
    env: &AppEnv,
) -> (bool, Option<String>) {
    let team_host = normalize_team_domain(
        env.str_opt("CF_ACCESS_TEAM_DOMAIN").as_deref().unwrap_or(""),
    );
    let expected_aud = env.str_opt("CF_ACCESS_AUD").unwrap_or_default();
    if team_host.is_empty() || expected_aud.is_empty() {
        return (false, None);
    }

    let Some(token) = headers
        .get("cf-access-jwt-assertion")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return (false, None);
    };

    let Ok(parsed) = parse_rs256_jwt(token) else {
        return (false, None);
    };

    let Ok(email) =
        validate_cf_access_jwt_claims(&parsed.payload, &team_host, &expected_aud, now_sec())
    else {
        return (false, None);
    };

    if let Some(allowed_raw) = env.str_opt("ADMIN_ALLOWED_EMAILS") {
        let items: Vec<String> = allowed_raw
            .split(|c: char| c.is_whitespace() || c == ',' || c == ';')
            .map(ToString::to_string)
            .collect();
        let (allowed_list, _) = normalize_email_items(&items);
        if !allowed_list.is_empty() {
            let clean_email = email
                .as_deref()
                .map(|s| s.trim().to_ascii_lowercase())
                .unwrap_or_default();
            if clean_email.is_empty() || !allowed_list.contains(&clean_email) {
                return (false, None);
            }
        }
    }

    let Ok((mut keys, from_cache)) = fetch_access_jwks(&team_host, false).await else {
        return (false, None);
    };

    if from_cache {
        if let Some(ref kid) = parsed.kid {
            if !jwk_has_kid_rsa(&keys, kid) {
                if let Ok((refreshed, _)) = fetch_access_jwks(&team_host, true).await {
                    keys = refreshed;
                }
            }
        }
    }

    if verify_rs256_against_jwks(
        &parsed.signing_input,
        &parsed.signature,
        parsed.kid.as_deref(),
        &keys,
    )
    .await
    {
        (true, email)
    } else {
        (false, None)
    }
}

pub async fn verify_turnstile_token(
    token: &str,
    remote_ip: &str,
    expected_hostname: &str,
    secret_key: &str,
) -> Result<(), String> {
    let clean_token = token.trim();
    if clean_token.is_empty() || clean_token.len() > 2048 {
        return Err("Vui lòng hoàn tất xác minh bảo mật Turnstile".to_string());
    }

    let form_body: String = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("secret", secret_key.trim())
        .append_pair("response", clean_token)
        .append_pair("remoteip", remote_ip)
        .finish();

    let headers = Headers::new();
    let _ = headers.set("Content-Type", "application/x-www-form-urlencoded");
    let mut init = RequestInit::new();
    init.with_method(Method::Post);
    init.with_headers(headers);
    init.with_body(Some(JsValue::from_str(&form_body)));

    let req = Request::new_with_init(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        &init,
    )
    .map_err(|_| "Lỗi kết nối khi xác minh Cloudflare Turnstile".to_string())?;

    let mut resp = fetch_with_timeout(req, 8000)
        .await
        .map_err(|_| "Lỗi kết nối khi xác minh Cloudflare Turnstile".to_string())?;
    let status = resp.status_code();
    if !(200..300).contains(&status) {
        return Err("Không thể xác minh Turnstile với Cloudflare".to_string());
    }

    let bytes = read_response_bytes_bounded(
        &mut resp,
        MAX_UPSTREAM_AUTH_BYTES,
        "Turnstile verify response exceeded 64KB limit",
    )
    .await
    .map_err(|_| "Lỗi kết nối khi xác minh Cloudflare Turnstile".to_string())?;

    let val: Value = serde_json::from_slice(&bytes)
        .map_err(|_| "Lỗi kết nối khi xác minh Cloudflare Turnstile".to_string())?;
    if val.get("success").and_then(|v| v.as_bool()) != Some(true) {
        return Err("Xác minh Turnstile không hợp lệ hoặc đã hết hạn".to_string());
    }
    if let Some(action) = val
        .get("action")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        if action != "login" {
            return Err("Turnstile action không khớp".to_string());
        }
    }
    if let Some(hostname) = val
        .get("hostname")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        if !expected_hostname.is_empty() && !hostname.eq_ignore_ascii_case(expected_hostname) {
            return Err("Turnstile hostname không khớp".to_string());
        }
    }

    Ok(())
}

pub async fn enforce_turnstile_if_configured(
    env: &AppEnv,
    turnstile_token: Option<&str>,
    client_ip: &str,
    hostname: &str,
) -> Option<Response<Body>> {
    let secret = env.str_opt("TURNSTILE_SECRET_KEY")?;
    let tok = turnstile_token.unwrap_or("");
    if let Err(msg) = verify_turnstile_token(tok, client_ip, hostname, &secret).await {
        return Some(error_json(StatusCode::FORBIDDEN, &msg));
    }
    None
}
