use axum::body::{to_bytes, Body};
use http::{header, HeaderMap, HeaderName, HeaderValue, Method, Response, StatusCode, Uri};
use pay_core::crypto::{timing_safe_equal_str, verify_admin_session_decoded};
use pay_core::db::{
    check_login_rate_limit, get_settings, mark_generated_admin_password_claimed,
    record_login_failure, resolve_runtime_secrets, touch_admin_session,
    validate_tracked_admin_session_with_touch, DbExecutor, RuntimeSecrets,
};
use pay_core::types::{AdminAuthMethod, AdminPasswordSource};
use serde::Serialize;

use crate::d1::D1Executor;
use crate::env::AppEnv;
use crate::js_shims::{fill_random_bytes, now_iso, now_ms, now_sec};
use crate::security::verify_cloudflare_access_jwt;

pub const SESSION_COOKIE: &str = "pp_session";
pub const ADMIN_SESSION_TTL_SEC: i64 = 7 * 86400;

pub const SECURITY_HEADERS: &[(&str, &str)] = &[
    ("x-content-type-options", "nosniff"),
    ("x-frame-options", "DENY"),
    ("referrer-policy", "strict-origin-when-cross-origin"),
    (
        "permissions-policy",
        "camera=(), microphone=(), geolocation=()",
    ),
    (
        "content-security-policy",
        "default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://accounts.google.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://cdn.vietqr.io https://img.vietqr.io https://vietqr.net https://lh3.googleusercontent.com; media-src 'self' blob: data:; connect-src 'self' ws: wss: https://challenges.cloudflare.com https://fonts.googleapis.com https://fonts.gstatic.com https://accounts.google.com; frame-src 'self' https://challenges.cloudflare.com https://accounts.google.com; frame-ancestors 'none'; manifest-src 'self'; worker-src 'self'; base-uri 'self'; form-action 'self'",
    ),
];

static STATIC_SECURITY_HEADERS: std::sync::OnceLock<[(HeaderName, HeaderValue); 5]> =
    std::sync::OnceLock::new();

pub fn apply_security_headers(headers: &mut HeaderMap) {
    let entries = STATIC_SECURITY_HEADERS.get_or_init(|| {
        [
            (
                HeaderName::from_static("x-content-type-options"),
                HeaderValue::from_static("nosniff"),
            ),
            (
                HeaderName::from_static("x-frame-options"),
                HeaderValue::from_static("DENY"),
            ),
            (
                HeaderName::from_static("referrer-policy"),
                HeaderValue::from_static("strict-origin-when-cross-origin"),
            ),
            (
                HeaderName::from_static("permissions-policy"),
                HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
            ),
            (
                HeaderName::from_static("content-security-policy"),
                HeaderValue::from_static(SECURITY_HEADERS[4].1),
            ),
        ]
    });
    for (hname, hval) in entries {
        if !headers.contains_key(hname) {
            headers.insert(hname.clone(), hval.clone());
        }
    }
}

pub fn json_response<T: Serialize>(
    data: &T,
    status: StatusCode,
    extra_headers: &[(&str, &str)],
) -> Response<Body> {
    let body = serde_json::to_string(data).unwrap_or_else(|_| "{}".to_string());
    let mut res = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .unwrap();
    apply_security_headers(res.headers_mut());
    for &(k, v) in extra_headers {
        if let (Ok(hk), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            res.headers_mut().insert(hk, hv);
        }
    }
    res
}

pub fn error_json(status: StatusCode, message: &str) -> Response<Body> {
    json_response(&serde_json::json!({ "error": message }), status, &[])
}

pub fn error_json_with_headers(
    status: StatusCode,
    message: &str,
    extra_headers: &[(&str, &str)],
) -> Response<Body> {
    json_response(
        &serde_json::json!({ "error": message }),
        status,
        extra_headers,
    )
}

pub fn request_origin(uri: &Uri, headers: &HeaderMap) -> (String, bool) {
    if let (Some(scheme), Some(auth)) = (uri.scheme_str(), uri.authority()) {
        return (
            format!("{scheme}://{}", auth.as_str()),
            scheme.eq_ignore_ascii_case("https"),
        );
    }
    let proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("http");
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("localhost");
    (
        format!("{proto}://{host}"),
        proto.eq_ignore_ascii_case("https"),
    )
}

pub(crate) fn same_origin_referer(headers: &HeaderMap, expected_origin: &str) -> bool {
    let Some(value) = headers.get(header::REFERER) else {
        return true;
    };
    value
        .to_str()
        .ok()
        .and_then(|raw| url::Url::parse(raw).ok())
        .is_some_and(|url| url.origin().ascii_serialization() == expected_origin)
}

pub fn is_same_origin_mutation(method: &Method, headers: &HeaderMap, expected_origin: &str) -> bool {
    if matches!(method, &Method::GET | &Method::HEAD | &Method::OPTIONS) {
        return true;
    }
    if let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if origin != expected_origin {
            return false;
        }
    } else if !same_origin_referer(headers, expected_origin) {
        return false;
    }
    if let Some(fetch_site) = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_ascii_lowercase())
    {
        if fetch_site != "same-origin" && fetch_site != "none" {
            return false;
        }
    }
    true
}

/// Trust ONLY `cf-connecting-ip` (fallback `'local'`). Never trust `x-real-ip` or `x-forwarded-for`.
pub fn get_client_ip(headers: &HeaderMap) -> String {
    headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local")
        .to_string()
}

pub fn read_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = headers.get(header::COOKIE)?.to_str().ok()?;
    for part in raw.split(';') {
        if let Some(idx) = part.find('=') {
            if idx > 0 && part[..idx].trim() == name {
                let val = part[idx + 1..].trim();
                let decoded = url::form_urlencoded::parse(format!("v={val}").as_bytes())
                    .next()
                    .map(|(_, v)| v.into_owned())
                    .unwrap_or_else(|| val.to_string());
                return Some(decoded);
            }
        }
    }
    None
}

pub fn build_session_cookie(token: &str, is_https: bool, max_age_sec: i64) -> String {
    let encoded: String = url::form_urlencoded::byte_serialize(token.as_bytes())
        .collect::<String>()
        .replace('+', "%20");
    let secure_flag = if is_https { "; Secure" } else { "" };
    format!(
        "{SESSION_COOKIE}={encoded}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age_sec}{secure_flag}"
    )
}

pub async fn read_bounded_json_body<T: serde::de::DeserializeOwned>(
    headers: &HeaderMap,
    body: Body,
    max_bytes: usize,
) -> Result<T, Response<Body>> {
    if let Some(cl) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
    {
        if cl > max_bytes {
            return Err(error_json(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Kích thước dữ liệu gửi lên vượt quá giới hạn cho phép",
            ));
        }
    }
    let bytes = to_bytes(body, max_bytes).await.map_err(|_| {
        error_json(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Kích thước dữ liệu gửi lên vượt quá giới hạn cho phép",
        )
    })?;
    let raw = std::str::from_utf8(&bytes).map_err(|_| {
        error_json(StatusCode::BAD_REQUEST, "Dữ liệu JSON gửi lên không hợp lệ")
    })?;
    if raw.trim().is_empty() {
        return serde_json::from_str::<T>("{}").map_err(|_| {
            error_json(StatusCode::BAD_REQUEST, "Dữ liệu JSON gửi lên không hợp lệ")
        });
    }
    let val: serde_json::Value = serde_json::from_str(raw).map_err(|_| {
        error_json(StatusCode::BAD_REQUEST, "Dữ liệu JSON gửi lên không hợp lệ")
    })?;
    if !val.is_object() {
        return Err(error_json(
            StatusCode::BAD_REQUEST,
            "Dữ liệu JSON phải là một đối tượng hợp lệ",
        ));
    }
    serde_json::from_value::<T>(val).map_err(|_| {
        error_json(StatusCode::BAD_REQUEST, "Dữ liệu JSON gửi lên không hợp lệ")
    })
}

pub struct ResolvedAdminAuth {
    pub authenticated: bool,
    pub access_email: Option<String>,
    pub auth_method: Option<AdminAuthMethod>,
    pub current_session_id: Option<String>,
    pub password_source: AdminPasswordSource,
}

async fn validate_admin_token(
    db: &dyn DbExecutor,
    token: &str,
    secrets: &RuntimeSecrets,
    ctx: Option<&worker::Context>,
) -> Option<ResolvedAdminAuth> {
    let decoded =
        verify_admin_session_decoded(Some(token), Some(&secrets.session_secret), now_sec());
    if !decoded.valid {
        return None;
    }
    if let Some(jti) = decoded.jti.as_deref() {
        let (active, needs_touch) =
            validate_tracked_admin_session_with_touch(db, jti, token, now_ms())
                .await
                .ok()?;
        if !active {
            return None;
        }
        if needs_touch {
            let jti_owned = jti.to_string();
            let now_str = now_iso();
            if let Some(c) = ctx {
                // Note: touch in background or inline if ctx not holding db; here we run inline safely because D1Database isn't 'static without clone
                let _ = touch_admin_session(db, &jti_owned, &now_str).await;
                let _ = c;
            } else {
                let _ = touch_admin_session(db, &jti_owned, &now_str).await;
            }
        }
    }
    let auth_method = match decoded.method.as_deref() {
        Some("google") => AdminAuthMethod::Google,
        Some("passkey") => AdminAuthMethod::Passkey,
        _ => AdminAuthMethod::Password,
    };
    Some(ResolvedAdminAuth {
        authenticated: true,
        access_email: decoded.email,
        auth_method: Some(auth_method),
        current_session_id: decoded.jti,
        password_source: secrets.password_source,
    })
}

pub async fn resolve_admin_auth(
    method: &Method,
    headers: &HeaderMap,
    expected_origin: &str,
    db: &dyn DbExecutor,
    env: &AppEnv,
    secrets: &RuntimeSecrets,
    ctx: Option<&worker::Context>,
) -> ResolvedAdminAuth {
    let unauth = ResolvedAdminAuth {
        authenticated: false,
        access_email: None,
        auth_method: None,
        current_session_id: None,
        password_source: secrets.password_source,
    };

    if env.str_opt("CF_ACCESS_TEAM_DOMAIN").is_some() && env.str_opt("CF_ACCESS_AUD").is_some() {
        let (access_ok, access_email) = verify_cloudflare_access_jwt(headers, env).await;
        if access_ok {
            if !is_same_origin_mutation(method, headers, expected_origin) {
                return unauth;
            }
            if secrets.admin_password_generated && !secrets.admin_password_claimed {
                let _ = mark_generated_admin_password_claimed(db, &now_iso()).await;
            }
            return ResolvedAdminAuth {
                authenticated: true,
                access_email,
                auth_method: Some(AdminAuthMethod::CfAccess),
                current_session_id: None,
                password_source: secrets.password_source,
            };
        }
    }

    if secrets.session_secret.is_empty() || secrets.admin_password.is_empty() {
        return unauth;
    }

    if let Some(auth_hdr) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        if let Some(rest) = pay_core::strip_ascii_prefix_ci(auth_hdr, "Bearer ") {
            let bearer = rest.trim();
            if let Some(res) = validate_admin_token(db, bearer, secrets, ctx).await {
                return res;
            }
        }
    }

    if let Some(cookie_token) = read_cookie(headers, SESSION_COOKIE) {
        if !is_same_origin_mutation(method, headers, expected_origin) {
            return unauth;
        }
        if let Some(res) = validate_admin_token(db, &cookie_token, secrets, ctx).await {
            return res;
        }
    }

    unauth
}

pub struct AdminCtx {
    pub db: D1Executor,
    pub auth: ResolvedAdminAuth,
}

pub async fn require_admin(
    state: &crate::router::AppState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
) -> Result<AdminCtx, Response<Body>> {
    let Ok(d1_raw) = state.env.d1() else {
        return Err(error_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "D1 binding missing",
        ));
    };
    let db = D1Executor::new(d1_raw);
    let (origin, _) = request_origin(uri, headers);
    if !is_same_origin_mutation(method, headers, &origin) {
        return Err(error_json(
            StatusCode::FORBIDDEN,
            "Yêu cầu cross-origin không được phép",
        ));
    }
    let env_cfg = state.env.runtime_env_config();
    let secrets = resolve_runtime_secrets(&db, &env_cfg, &now_iso(), &mut fill_random_bytes)
        .await
        .map_err(|e| error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0))?;
    let auth = resolve_admin_auth(
        method,
        headers,
        &origin,
        &db,
        &state.env,
        &secrets,
        state.ctx.as_deref(),
    )
    .await;
    if !auth.authenticated {
        return Err(error_json(
            StatusCode::UNAUTHORIZED,
            "Chưa đăng nhập hoặc phiên làm việc đã hết hạn",
        ));
    }
    Ok(AdminCtx { db, auth })
}

pub struct StaffAuthOutcome {
    pub ok: bool,
    pub allowed_banks: Vec<String>,
    pub rate_limited_response: Option<Response<Body>>,
}

pub async fn verify_staff_token(
    headers: &HeaderMap,
    uri: &Uri,
    db: &dyn DbExecutor,
    env: &AppEnv,
    record_empty: bool,
) -> StaffAuthOutcome {
    let header_token = headers
        .get("x-staff-token")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let bearer_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .and_then(|s| {
            pay_core::strip_ascii_prefix_ci(s, "Bearer ")
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(ToString::to_string)
        });
    let query_token = uri.query().and_then(|q| {
        url::form_urlencoded::parse(q.as_bytes()).find_map(|(k, v)| {
            if k == "staff_token" {
                let t = v.trim().to_string();
                if !t.is_empty() {
                    return Some(t);
                }
            }
            None
        })
    });

    let supplied = header_token.or(bearer_token).or(query_token);
    if supplied.is_none() && !record_empty {
        return StaffAuthOutcome {
            ok: false,
            allowed_banks: Vec::new(),
            rate_limited_response: None,
        };
    }

    let ip = get_client_ip(headers);
    let rl_key = format!("tok:{ip}");
    let sec = now_sec();
    let iso = now_iso();
    if let Ok((allowed, retry_after)) = check_login_rate_limit(db, &rl_key, sec, &iso).await {
        if !allowed {
            let retry_s = retry_after.to_string();
            return StaffAuthOutcome {
                ok: false,
                allowed_banks: Vec::new(),
                rate_limited_response: Some(error_json_with_headers(
                    StatusCode::TOO_MANY_REQUESTS,
                    &format!(
                        "Quá nhiều yêu cầu sai khoá xác thực. Vui lòng thử lại sau {retry_after} giây."
                    ),
                    &[("Retry-After", &retry_s)],
                )),
            };
        }
    }

    let env_cfg = env.runtime_env_config();
    let Ok(settings) = get_settings(db, &env_cfg, &iso, &mut fill_random_bytes).await else {
        return StaffAuthOutcome {
            ok: false,
            allowed_banks: Vec::new(),
            rate_limited_response: None,
        };
    };

    let matched = supplied.as_deref().is_some_and(|tok| {
        settings.staff_viewer_enabled
            && !settings.staff_viewer_token.is_empty()
            && timing_safe_equal_str(tok, &settings.staff_viewer_token)
    });

    if !matched {
        let _ = record_login_failure(db, &rl_key, sec, &iso).await;
        return StaffAuthOutcome {
            ok: false,
            allowed_banks: Vec::new(),
            rate_limited_response: None,
        };
    }

    StaffAuthOutcome {
        ok: true,
        allowed_banks: settings.staff_allowed_banks,
        rate_limited_response: None,
    }
}
