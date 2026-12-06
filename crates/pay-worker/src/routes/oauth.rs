use axum::body::{to_bytes, Body};
use axum::extract::Path;
use http::{header, HeaderMap, HeaderName, HeaderValue, Method, Response, StatusCode, Uri};
use pay_core::crypto::{generate_random_secret, sha256_hex, timing_safe_equal_str};
use pay_core::db::{
    check_login_rate_limit, clear_login_failures, consume_oauth_code_atomic,
    create_manual_mcp_oauth_client, delete_mcp_oauth_client, get_settings, insert_dcr_oauth_client,
    issue_oauth_code, issue_oauth_token_pair, list_mcp_oauth_clients, list_mcp_oauth_sessions,
    mark_generated_admin_password_claimed, record_login_failure, resolve_dcr_oauth_client,
    resolve_runtime_secrets, revoke_mcp_oauth_session, revoke_oauth_token,
    rotate_refresh_token_with_replay_detection, verify_admin_password_input, DbExecutor,
    RefreshRotationResult,
};
use pay_core::oauth::{
    build_authorization_server_metadata, build_protected_resource_metadata,
    build_redirect_location, compute_pkce_s256, consent_csp_header,
    extract_basic_client_credentials, is_redirect_uri_allowed, is_valid_code_challenge,
    is_valid_code_verifier, is_valid_resource, normalize_client_name, parse_cimd_metadata_json,
    render_consent_html, render_error_html, resolve_well_known_chatgpt_cimd_fallback,
    sign_authorize_csrf_token, validate_oauth_client_redirect_uri, verify_authorize_csrf_token,
    ConsentHtmlParams, ResolvedOauthClient, ACCESS_TOKEN_TTL_SEC, MAX_CIMD_BYTES,
    MAX_OAUTH_BODY_BYTES,
};
use pay_core::ssrf::assert_allowed_webhook_url;
use pay_core::types::TokenEndpointAuthMethod;
use serde_json::{json, Value};
use std::collections::HashMap;
use url::{form_urlencoded, Url};
use worker::{Headers, Request, RequestInit, RequestRedirect};

use crate::d1::D1Executor;
use crate::js_shims::{
    fetch_with_timeout, fill_random_bytes, now_iso, now_ms, now_sec, read_response_bytes_bounded,
};
use crate::middleware::{
    error_json, get_client_ip, json_response, read_bounded_json_body, request_origin,
    require_admin, resolve_admin_auth,
};
use crate::router::{AppState, State};

fn attach_oauth_cors(headers: &mut HeaderMap, extra: &[(&str, &str)]) {
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, Authorization, Accept"),
    );
    headers.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    for (k, v) in extra {
        if let (Ok(name), Ok(val)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v))
        {
            headers.insert(name, val);
        }
    }
}

fn oauth_json(data: &Value, status: StatusCode, extra: &[(&str, &str)]) -> Response<Body> {
    let body = serde_json::to_string(data).unwrap_or_else(|_| "{}".to_string());
    let mut res = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(Body::from(body))
        .unwrap();
    attach_oauth_cors(res.headers_mut(), extra);
    res
}

fn oauth_error(
    error: &str,
    description: &str,
    status: StatusCode,
    extra: &[(&str, &str)],
) -> Response<Body> {
    oauth_json(
        &json!({ "error": error, "error_description": description }),
        status,
        extra,
    )
}

pub async fn options_oauth_cors() -> Response<Body> {
    let mut res = Response::builder()
        .status(StatusCode::NO_CONTENT)
        .body(Body::empty())
        .unwrap();
    attach_oauth_cors(res.headers_mut(), &[]);
    res
}

fn oauth_html_response(
    html: String,
    status: StatusCode,
    redirect_origin: Option<&str>,
    referrer_policy: &str,
) -> Response<Body> {
    let csp = consent_csp_header(redirect_origin);
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_FRAME_OPTIONS, "DENY")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, referrer_policy)
        .header(header::CONTENT_SECURITY_POLICY, csp)
        .body(Body::from(html))
        .unwrap()
}

fn error_html_response(title: &str, message: &str, status: StatusCode) -> Response<Body> {
    oauth_html_response(
        render_error_html(title, message),
        status,
        None,
        "no-referrer",
    )
}

fn redirect_with_params(target_uri: &str, params: &[(&str, &str)]) -> Response<Body> {
    match build_redirect_location(target_uri, params) {
        Ok(loc) => Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, loc)
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::REFERRER_POLICY, "no-referrer")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .body(Body::empty())
            .unwrap(),
        Err(_) => error_html_response("Lỗi chuyển hướng", "redirect_uri không hợp lệ.", StatusCode::BAD_REQUEST),
    }
}

async fn read_bounded_oauth_body(headers: &HeaderMap, body: Body) -> Result<String, &'static str> {
    if let Some(cl) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
    {
        if cl > MAX_OAUTH_BODY_BYTES {
            return Err("PAYLOAD_TOO_LARGE");
        }
    }
    let Ok(bytes) = to_bytes(body, MAX_OAUTH_BODY_BYTES).await else {
        return Err("PAYLOAD_TOO_LARGE");
    };
    String::from_utf8(bytes.to_vec()).map_err(|_| "INVALID_BODY")
}

async fn parse_form_or_json_params(
    headers: &HeaderMap,
    body: Body,
) -> Result<HashMap<String, String>, &'static str> {
    let raw = read_bounded_oauth_body(headers, body).await?;
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut out = HashMap::new();
    if ct.contains("application/json") {
        let parsed: Value = if raw.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&raw).map_err(|_| "INVALID_BODY")?
        };
        let Some(obj) = parsed.as_object() else {
            return Err("INVALID_BODY");
        };
        for (k, v) in obj {
            match v {
                Value::Null => {}
                Value::String(s) => {
                    out.insert(k.clone(), s.clone());
                }
                other => {
                    out.insert(k.clone(), other.to_string());
                }
            }
        }
        return Ok(out);
    }

    for (k, v) in form_urlencoded::parse(raw.as_bytes()) {
        out.insert(k.into_owned(), v.into_owned());
    }
    Ok(out)
}

async fn resolve_oauth_client(
    db: &dyn DbExecutor,
    client_id: &str,
    allow_local: bool,
    now_iso: &str,
) -> Option<ResolvedOauthClient> {
    let trimmed = client_id.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return None;
    }

    if trimmed.starts_with("https://") {
        if trimmed.contains('#') {
            return None;
        }
        let parsed_url = assert_allowed_webhook_url(trimmed, allow_local).ok()?;
        let fallback_host = parsed_url.host_str().unwrap_or("oauth-client");

        let req_headers = Headers::new();
        let _ = req_headers.set("Accept", "application/json");
        let _ = req_headers.set("User-Agent", "PayPersonal-OAuth/1.0");
        let mut init = RequestInit::new();
        init.with_method(worker::Method::Get);
        init.with_headers(req_headers);
        init.with_redirect(RequestRedirect::Manual);

        let Ok(req) = Request::new_with_init(trimmed, &init) else {
            return resolve_well_known_chatgpt_cimd_fallback(trimmed);
        };
        match fetch_with_timeout(req, 5_000).await {
            Ok(mut resp) => {
                let st = resp.status_code();
                if !(200..300).contains(&st) {
                    if (300..400).contains(&st) {
                        return None;
                    }
                    if st == 403 || st == 429 || st >= 500 {
                        return resolve_well_known_chatgpt_cimd_fallback(trimmed);
                    }
                    return None;
                }
                let Ok(bytes) =
                    read_response_bytes_bounded(&mut resp, MAX_CIMD_BYTES, "CIMD metadata > 32KB")
                        .await
                else {
                    return None;
                };
                return parse_cimd_metadata_json(trimmed, fallback_host, &bytes).ok();
            }
            Err(_) => {
                return resolve_well_known_chatgpt_cimd_fallback(trimmed);
            }
        }
    }

    resolve_dcr_oauth_client(db, trimmed, now_iso)
        .await
        .ok()
        .flatten()
}

fn extract_request_client_credentials(
    headers: &HeaderMap,
    params: &HashMap<String, String>,
) -> Result<(String, Option<String>), Response<Body>> {
    let auth_hdr = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    let basic = match extract_basic_client_credentials(auth_hdr) {
        Some(Ok(b)) => Some(b),
        Some(Err(())) => {
            return Err(oauth_error(
                "invalid_client",
                "Header Authorization Basic không hợp lệ",
                StatusCode::UNAUTHORIZED,
                &[("WWW-Authenticate", "Basic realm=\"oauth\"")],
            ));
        }
        None => None,
    };
    let post_id = params
        .get("client_id")
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if let Some(ref b) = basic {
        if !post_id.is_empty() && b.client_id != post_id {
            return Err(oauth_error(
                "invalid_client",
                "client_id trong Authorization Basic và body không khớp",
                StatusCode::UNAUTHORIZED,
                &[],
            ));
        }
        if let Some(post_secret) = params.get("client_secret") {
            if post_secret != &b.client_secret {
                return Err(oauth_error(
                    "invalid_client",
                    "client_secret trong Authorization Basic và body không khớp",
                    StatusCode::UNAUTHORIZED,
                    &[],
                ));
            }
        }
        return Ok((b.client_id.clone(), Some(b.client_secret.clone())));
    }
    Ok((post_id, params.get("client_secret").cloned()))
}

async fn verify_dcr_client_credentials(
    db: &dyn DbExecutor,
    client_id: &str,
    client_secret: Option<&str>,
    allow_local: bool,
    now_iso: &str,
) -> Result<(), Response<Body>> {
    if client_id.starts_with("https://") {
        return Ok(());
    }
    let Some(client) = resolve_oauth_client(db, client_id, allow_local, now_iso).await else {
        return Err(oauth_error(
            "invalid_client",
            "client_id không tồn tại",
            StatusCode::UNAUTHORIZED,
            &[],
        ));
    };
    let is_confidential = matches!(
        client.token_endpoint_auth_method,
        TokenEndpointAuthMethod::ClientSecretPost | TokenEndpointAuthMethod::ClientSecretBasic
    ) || client.client_secret_hash.is_some();
    if is_confidential {
        let (Some(secret), Some(expected_hash)) =
            (client_secret.filter(|s| !s.is_empty()), client.client_secret_hash.as_deref())
        else {
            return Err(oauth_error(
                "invalid_client",
                "Thiếu client_secret hợp lệ",
                StatusCode::UNAUTHORIZED,
                &[],
            ));
        };
        let supplied_hash = sha256_hex(secret);
        if !timing_safe_equal_str(&supplied_hash, expected_hash) {
            return Err(oauth_error(
                "invalid_client",
                "client_secret không chính xác",
                StatusCode::UNAUTHORIZED,
                &[],
            ));
        }
    }
    Ok(())
}

// ---------- Discovery Endpoints ----------

#[worker::send]
pub async fn get_oauth_protected_resource(uri: Uri, headers: HeaderMap) -> Response<Body> {
    let (origin, _) = request_origin(&uri, &headers);
    oauth_json(&build_protected_resource_metadata(&origin), StatusCode::OK, &[])
}

#[worker::send]
pub async fn get_oauth_authorization_server(uri: Uri, headers: HeaderMap) -> Response<Body> {
    let (origin, _) = request_origin(&uri, &headers);
    oauth_json(
        &build_authorization_server_metadata(&origin),
        StatusCode::OK,
        &[],
    )
}

// ---------- DCR POST /oauth/register ----------

#[worker::send]
pub async fn post_oauth_register(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return oauth_error(
            "server_error",
            "Lỗi máy chủ nội bộ",
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        );
    };
    let db = D1Executor::new(d1);
    let ip = get_client_ip(&headers);
    let rate_key = format!("dcr:{ip}");
    let sec = now_sec();
    let iso = now_iso();

    if let Ok((allowed, retry_after_sec)) = check_login_rate_limit(&db, &rate_key, sec, &iso).await {
        if !allowed {
            let ra = retry_after_sec.to_string();
            return oauth_error(
                "too_many_requests",
                &format!(
                    "Quá nhiều yêu cầu đăng ký client. Vui lòng thử lại sau {retry_after_sec} giây."
                ),
                StatusCode::TOO_MANY_REQUESTS,
                &[("Retry-After", &ra)],
            );
        }
    }
    let _ = record_login_failure(&db, &rate_key, sec, &iso).await;

    let raw = match read_bounded_oauth_body(&headers, body).await {
        Ok(s) => s,
        Err("PAYLOAD_TOO_LARGE") => {
            return oauth_error(
                "invalid_client_metadata",
                "Payload đăng ký vượt quá 32KB",
                StatusCode::PAYLOAD_TOO_LARGE,
                &[],
            );
        }
        Err(_) => {
            return oauth_error(
                "invalid_client_metadata",
                "Payload JSON không hợp lệ",
                StatusCode::BAD_REQUEST,
                &[],
            );
        }
    };
    let parsed: Value = if raw.trim().is_empty() {
        Value::Null
    } else {
        match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(_) => {
                return oauth_error(
                    "invalid_client_metadata",
                    "Payload JSON không hợp lệ",
                    StatusCode::BAD_REQUEST,
                    &[],
                );
            }
        }
    };
    let Some(obj) = parsed.as_object() else {
        return oauth_error(
            "invalid_client_metadata",
            "Payload JSON không hợp lệ",
            StatusCode::BAD_REQUEST,
            &[],
        );
    };

    let Some(raw_uris) = obj.get("redirect_uris").and_then(Value::as_array) else {
        return oauth_error(
            "invalid_redirect_uri",
            "redirect_uris phải là mảng gồm 1 đến 10 đường dẫn hợp lệ",
            StatusCode::BAD_REQUEST,
            &[],
        );
    };
    if raw_uris.is_empty() || raw_uris.len() > 10 {
        return oauth_error(
            "invalid_redirect_uri",
            "redirect_uris phải là mảng gồm 1 đến 10 đường dẫn hợp lệ",
            StatusCode::BAD_REQUEST,
            &[],
        );
    }
    let mut validated_uris = Vec::with_capacity(raw_uris.len());
    for item in raw_uris {
        let raw_s = match item {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        match validate_oauth_client_redirect_uri(&raw_s) {
            Ok(u) => validated_uris.push(u),
            Err(msg) => {
                return oauth_error(
                    "invalid_redirect_uri",
                    &msg,
                    StatusCode::BAD_REQUEST,
                    &[],
                );
            }
        }
    }

    let auth_method_str = obj
        .get("token_endpoint_auth_method")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("none");
    let Some(auth_method) = TokenEndpointAuthMethod::parse(auth_method_str) else {
        return oauth_error(
            "invalid_client_metadata",
            "token_endpoint_auth_method chỉ hỗ trợ none, client_secret_post hoặc client_secret_basic",
            StatusCode::BAD_REQUEST,
            &[],
        );
    };

    let client_name = normalize_client_name(
        obj.get("client_name").and_then(Value::as_str),
        "MCP Client",
    );
    let client_id = generate_random_secret("dcr_", 12, &mut fill_random_bytes);
    let is_confidential = auth_method != TokenEndpointAuthMethod::None;
    let client_secret = if is_confidential {
        Some(generate_random_secret("dcs_", 24, &mut fill_random_bytes))
    } else {
        None
    };
    let client_secret_hash = client_secret.as_deref().map(sha256_hex);

    if let Err(e) = insert_dcr_oauth_client(
        &db,
        &client_id,
        client_secret_hash.as_deref(),
        &client_name,
        &validated_uris,
        auth_method,
        &iso,
    )
    .await
    {
        return oauth_error(
            "server_error",
            &e.0,
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        );
    }

    let mut out = json!({
        "client_id": client_id,
        "client_id_issued_at": sec,
        "client_name": client_name,
        "redirect_uris": validated_uris,
        "token_endpoint_auth_method": auth_method.as_str(),
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
    });
    if let Some(sec_val) = client_secret {
        if let Some(m) = out.as_object_mut() {
            m.insert("client_secret".into(), json!(sec_val));
            m.insert("client_secret_expires_at".into(), json!(0));
        }
    }
    oauth_json(&out, StatusCode::CREATED, &[])
}

// ---------- GET/POST /oauth/authorize ----------

#[worker::send]
pub async fn handle_oauth_authorize(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if method != Method::GET && method != Method::POST {
        return error_html_response(
            "Phương thức không hỗ trợ",
            "Chỉ hỗ trợ GET và POST cho /oauth/authorize.",
            StatusCode::METHOD_NOT_ALLOWED,
        );
    }

    let Ok(d1) = state.env.d1() else {
        return error_html_response("Lỗi máy chủ", "Không thể kết nối D1.", StatusCode::INTERNAL_SERVER_ERROR);
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(&uri, &headers);
    let env_cfg = state.env.runtime_env_config();
    let iso = now_iso();
    let sec = now_sec();
    let ms = now_ms();

    let settings = match get_settings(&db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(_) => {
            return error_html_response("Lỗi máy chủ", "Không đọc được cấu hình.", StatusCode::INTERNAL_SERVER_ERROR);
        }
    };
    if !settings.mcp_enabled {
        return error_html_response(
            "Cổng MCP đang tạm tắt",
            "Chủ cửa hàng hiện đang tắt cổng MCP trong phần Cài đặt. Vui lòng bật MCP trước khi kết nối.",
            StatusCode::FORBIDDEN,
        );
    }

    let params: HashMap<String, String> = if method == Method::GET {
        uri.query()
            .map(|q| {
                form_urlencoded::parse(q.as_bytes())
                    .map(|(k, v)| (k.into_owned(), v.into_owned()))
                    .collect()
            })
            .unwrap_or_default()
    } else {
        let origin_header = headers
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok());
        let fetch_site = headers
            .get("sec-fetch-site")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_ascii_lowercase());
        if let Some(ref fs) = fetch_site {
            if fs != "same-origin" && fs != "none" {
                return error_html_response(
                    "Từ chối yêu cầu chéo nguồn",
                    "Sec-Fetch-Site không hợp lệ.",
                    StatusCode::FORBIDDEN,
                );
            }
        }
        let is_same_origin_null =
            origin_header == Some("null") && fetch_site.as_deref() == Some("same-origin");
        if let Some(oh) = origin_header {
            if oh != origin && !is_same_origin_null {
                return error_html_response(
                    "Từ chối yêu cầu chéo nguồn",
                    "Origin của yêu cầu POST không khớp với máy chủ.",
                    StatusCode::FORBIDDEN,
                );
            }
        }
        match parse_form_or_json_params(&headers, body).await {
            Ok(p) => p,
            Err(_) => {
                return error_html_response(
                    "Dữ liệu không hợp lệ",
                    "Không thể đọc dữ liệu biểu mẫu cấp quyền.",
                    StatusCode::BAD_REQUEST,
                );
            }
        }
    };

    let response_type = params.get("response_type").map(|s| s.trim()).unwrap_or("");
    let client_id = params.get("client_id").map(|s| s.trim()).unwrap_or("");
    let redirect_uri = params.get("redirect_uri").map(|s| s.trim()).unwrap_or("");
    let code_challenge = params.get("code_challenge").map(|s| s.trim()).unwrap_or("");
    let code_challenge_method = params
        .get("code_challenge_method")
        .map(|s| s.trim())
        .unwrap_or("");
    let state_param: String = params
        .get("state")
        .map(|s| s.chars().take(512).collect())
        .unwrap_or_default();
    let resource = params.get("resource").map(|s| s.trim()).unwrap_or("");
    let requested_scope = params.get("scope").map(|s| s.trim()).unwrap_or("");

    if response_type != "code" {
        return error_html_response(
            "Thiếu hoặc sai response_type",
            "OAuth 2.1 chỉ hỗ trợ response_type=code.",
            StatusCode::BAD_REQUEST,
        );
    }
    if client_id.is_empty() || redirect_uri.is_empty() {
        return error_html_response(
            "Thiếu thông tin ứng dụng",
            "Thiếu client_id hoặc redirect_uri.",
            StatusCode::BAD_REQUEST,
        );
    }
    if code_challenge_method != "S256" || !is_valid_code_challenge(code_challenge) {
        return error_html_response(
            "PKCE S256 bắt buộc",
            "Yêu cầu phải có code_challenge_method=S256 và code_challenge hợp lệ (43-128 ký tự base64url).",
            StatusCode::BAD_REQUEST,
        );
    }
    if !is_valid_resource(Some(resource), &origin) {
        return error_html_response(
            "Resource không hợp lệ",
            &format!("Tham số resource phải là {origin} hoặc {origin}/mcp."),
            StatusCode::BAD_REQUEST,
        );
    }

    let allow_local = state.env.allow_local_webhooks();
    let Some(client) = resolve_oauth_client(&db, client_id, allow_local, &iso).await else {
        return error_html_response(
            "Không nhận diện được ứng dụng MCP",
            "client_id chưa được đăng ký (DCR) hoặc không tải được tài liệu CIMD hợp lệ.",
            StatusCode::BAD_REQUEST,
        );
    };
    if !is_redirect_uri_allowed(redirect_uri, &client.redirect_uris) {
        return error_html_response(
            "redirect_uri không khớp",
            "Đường dẫn chuyển hướng redirect_uri không nằm trong danh sách cho phép của ứng dụng.",
            StatusCode::BAD_REQUEST,
        );
    }

    let Ok(secrets) =
        resolve_runtime_secrets(&db, &env_cfg, &iso, &mut fill_random_bytes).await
    else {
        return error_html_response(
            "Lỗi máy chủ",
            "Không thể khởi tạo khóa bảo mật.",
            StatusCode::INTERNAL_SERVER_ERROR,
        );
    };
    let admin_auth = resolve_admin_auth(
        &method,
        &headers,
        &origin,
        &db,
        &state.env,
        &secrets,
        state.ctx.as_deref(),
    )
    .await;
    let is_admin_authenticated = admin_auth.authenticated;

    let app_title = if settings.shop_name.trim().is_empty() {
        state.env.app_title()
    } else {
        settings.shop_name.trim().to_string()
    };
    let parsed_redirect = Url::parse(redirect_uri).ok();
    let redirect_host = parsed_redirect
        .as_ref()
        .map(|u| {
            let h = u.host_str().unwrap_or("");
            if let Some(p) = u.port() {
                format!("{h}:{p}")
            } else {
                h.to_string()
            }
        })
        .unwrap_or_default();
    let redirect_origin = parsed_redirect
        .as_ref()
        .map(|u| u.origin().ascii_serialization());

    let normalized_resource = resource.trim_end_matches('/').to_string();
    let default_scope = if requested_scope.split_whitespace().any(|s| s == "mcp:write") {
        "mcp:read mcp:write"
    } else {
        "mcp:read"
    };

    if method == Method::GET {
        let csrf = sign_authorize_csrf_token(
            &secrets.session_secret,
            &client.client_id,
            redirect_uri,
            code_challenge,
            sec,
        );
        let html = render_consent_html(&ConsentHtmlParams {
            app_title: &app_title,
            client_name: &client.client_name,
            client_id: &client.client_id,
            is_cimd: client.is_cimd,
            redirect_uri,
            redirect_host: &redirect_host,
            code_challenge,
            state: &state_param,
            resource: &normalized_resource,
            default_scope,
            is_admin_authenticated,
            csrf_token: &csrf,
            error_message: None,
        });
        return oauth_html_response(
            html,
            StatusCode::OK,
            redirect_origin.as_deref(),
            "same-origin",
        );
    }

    // POST /oauth/authorize
    let decision = params
        .get("decision")
        .map(|s| s.trim())
        .unwrap_or("allow");
    if decision == "deny" {
        return redirect_with_params(
            redirect_uri,
            &[
                ("error", "access_denied"),
                ("error_description", "Người dùng đã từ chối cấp quyền"),
                ("state", &state_param),
                ("iss", &origin),
            ],
        );
    }

    let submitted_scope = if params.get("scope").map(String::as_str) == Some("mcp:read mcp:write") {
        "mcp:read mcp:write"
    } else {
        "mcp:read"
    };
    let submitted_csrf = params.get("csrf_token").map(|s| s.trim()).unwrap_or("");
    let submitted_password = params.get("password").map(String::as_str).unwrap_or("");

    if is_admin_authenticated {
        let ok = verify_authorize_csrf_token(
            submitted_csrf,
            &secrets.session_secret,
            &client.client_id,
            redirect_uri,
            code_challenge,
            sec,
        );
        if !ok {
            let fresh_csrf = sign_authorize_csrf_token(
                &secrets.session_secret,
                &client.client_id,
                redirect_uri,
                code_challenge,
                sec,
            );
            let html = render_consent_html(&ConsentHtmlParams {
                app_title: &app_title,
                client_name: &client.client_name,
                client_id: &client.client_id,
                is_cimd: client.is_cimd,
                redirect_uri,
                redirect_host: &redirect_host,
                code_challenge,
                state: &state_param,
                resource: &normalized_resource,
                default_scope: submitted_scope,
                is_admin_authenticated,
                csrf_token: &fresh_csrf,
                error_message: Some(
                    "Phiên xác nhận đã hết hạn hoặc thiếu CSRF token hợp lệ. Vui lòng thử lại.",
                ),
            });
            return oauth_html_response(
                html,
                StatusCode::UNAUTHORIZED,
                redirect_origin.as_deref(),
                "same-origin",
            );
        }
    } else {
        let client_ip = get_client_ip(&headers);
        if let Ok((allowed, retry_after_sec)) =
            check_login_rate_limit(&db, &client_ip, sec, &iso).await
        {
            if !allowed {
                return error_html_response(
                    "Quá nhiều lần nhập sai",
                    &format!(
                        "Bạn đã nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau {retry_after_sec} giây."
                    ),
                    StatusCode::TOO_MANY_REQUESTS,
                );
            }
        }
        if submitted_password.is_empty()
            || !verify_admin_password_input(submitted_password, &secrets)
        {
            let _ = record_login_failure(&db, &client_ip, sec, &iso).await;
            let fresh_csrf = sign_authorize_csrf_token(
                &secrets.session_secret,
                &client.client_id,
                redirect_uri,
                code_challenge,
                sec,
            );
            let html = render_consent_html(&ConsentHtmlParams {
                app_title: &app_title,
                client_name: &client.client_name,
                client_id: &client.client_id,
                is_cimd: client.is_cimd,
                redirect_uri,
                redirect_host: &redirect_host,
                code_challenge,
                state: &state_param,
                resource: &normalized_resource,
                default_scope: submitted_scope,
                is_admin_authenticated: false,
                csrf_token: &fresh_csrf,
                error_message: Some("Mật khẩu quản trị viên không chính xác."),
            });
            return oauth_html_response(
                html,
                StatusCode::UNAUTHORIZED,
                redirect_origin.as_deref(),
                "same-origin",
            );
        }
        let _ = clear_login_failures(&db, &client_ip, &iso).await;
        if secrets.admin_password_generated && !secrets.admin_password_claimed {
            let _ = mark_generated_admin_password_claimed(&db, &iso).await;
        }
    }

    let Ok(code) = issue_oauth_code(
        &db,
        &client.client_id,
        &client.client_name,
        redirect_uri,
        submitted_scope,
        code_challenge,
        if normalized_resource.is_empty() {
            None
        } else {
            Some(&normalized_resource)
        },
        ms,
        &mut fill_random_bytes,
    )
    .await
    else {
        return error_html_response(
            "Lỗi máy chủ",
            "Không thể cấp mã authorization_code.",
            StatusCode::INTERNAL_SERVER_ERROR,
        );
    };

    redirect_with_params(
        redirect_uri,
        &[
            ("code", &code),
            ("state", &state_param),
            ("iss", &origin),
        ],
    )
}

// ---------- POST /oauth/token ----------

#[worker::send]
pub async fn post_oauth_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return oauth_error(
            "server_error",
            "Lỗi máy chủ nội bộ",
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        );
    };
    let db = D1Executor::new(d1);
    let env_cfg = state.env.runtime_env_config();
    let allow_local = state.env.allow_local_webhooks();
    let ms = now_ms();
    let sec = now_sec();
    let iso = now_iso();

    let Ok(settings) = get_settings(&db, &env_cfg, &iso, &mut fill_random_bytes).await else {
        return oauth_error(
            "server_error",
            "Không đọc được cấu hình",
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        );
    };
    if !settings.mcp_enabled {
        return oauth_error(
            "access_denied",
            "Cổng MCP đang tạm tắt trong cài đặt",
            StatusCode::FORBIDDEN,
            &[],
        );
    }

    let rate_key = format!("oauth_tok:{}", get_client_ip(&headers));
    if let Ok((allowed, retry_after_sec)) = check_login_rate_limit(&db, &rate_key, sec, &iso).await {
        if !allowed {
            let ra = retry_after_sec.to_string();
            return oauth_error(
                "too_many_requests",
                &format!(
                    "Quá nhiều yêu cầu xác thực token thất bại. Vui lòng thử lại sau {retry_after_sec} giây."
                ),
                StatusCode::TOO_MANY_REQUESTS,
                &[("Retry-After", &ra)],
            );
        }
    }

    let params = match parse_form_or_json_params(&headers, body).await {
        Ok(p) => p,
        Err("PAYLOAD_TOO_LARGE") => {
            return oauth_error(
                "invalid_request",
                "Payload vượt quá giới hạn 32KB",
                StatusCode::PAYLOAD_TOO_LARGE,
                &[],
            );
        }
        Err(_) => {
            return oauth_error(
                "invalid_request",
                "Nội dung yêu cầu token không hợp lệ",
                StatusCode::BAD_REQUEST,
                &[],
            );
        }
    };

    let (client_id, client_secret) = match extract_request_client_credentials(&headers, &params) {
        Ok(c) => c,
        Err(resp) => {
            let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
            return resp;
        }
    };
    if client_id.is_empty() {
        let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
        return oauth_error(
            "invalid_client",
            "Thiếu client_id",
            StatusCode::UNAUTHORIZED,
            &[],
        );
    }
    if let Err(resp) = verify_dcr_client_credentials(
        &db,
        &client_id,
        client_secret.as_deref(),
        allow_local,
        &iso,
    )
    .await
    {
        let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
        return resp;
    }

    let grant_type = params.get("grant_type").map(|s| s.trim()).unwrap_or("");
    if grant_type == "authorization_code" {
        let code = params.get("code").map(|s| s.trim()).unwrap_or("");
        let redirect_uri = params.get("redirect_uri").map(|s| s.trim()).unwrap_or("");
        let code_verifier = params.get("code_verifier").map(|s| s.trim()).unwrap_or("");
        if code.is_empty() || redirect_uri.is_empty() || code_verifier.is_empty() {
            return oauth_error(
                "invalid_request",
                "Thiếu code, redirect_uri hoặc code_verifier",
                StatusCode::BAD_REQUEST,
                &[],
            );
        }
        if !is_valid_code_verifier(code_verifier) {
            let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
            return oauth_error(
                "invalid_grant",
                "code_verifier không đúng định dạng RFC 7636",
                StatusCode::BAD_REQUEST,
                &[],
            );
        }

        // Single-use atomic burn BEFORE validating expiry/client/PKCE.
        let code_row = match consume_oauth_code_atomic(&db, code, &iso).await {
            Ok(Some(r)) => r,
            Ok(None) => {
                let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
                return oauth_error(
                    "invalid_grant",
                    "Mã authorization_code không tồn tại hoặc đã được sử dụng",
                    StatusCode::BAD_REQUEST,
                    &[],
                );
            }
            Err(e) => {
                return oauth_error(
                    "server_error",
                    &e.0,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &[],
                );
            }
        };

        if code_row.expires_at <= iso {
            let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
            return oauth_error(
                "invalid_grant",
                "Mã authorization_code đã hết hạn",
                StatusCode::BAD_REQUEST,
                &[],
            );
        }
        if code_row.client_id != client_id || code_row.redirect_uri != redirect_uri {
            let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
            return oauth_error(
                "invalid_grant",
                "client_id hoặc redirect_uri không khớp với mã cấp quyền",
                StatusCode::BAD_REQUEST,
                &[],
            );
        }

        let expected_challenge = compute_pkce_s256(code_verifier);
        if !timing_safe_equal_str(&expected_challenge, &code_row.code_challenge) {
            let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
            return oauth_error(
                "invalid_grant",
                "Xác minh PKCE S256 thất bại",
                StatusCode::BAD_REQUEST,
                &[],
            );
        }

        let req_resource = params
            .get("resource")
            .map(|s| s.trim().trim_end_matches('/'))
            .unwrap_or("");
        if !req_resource.is_empty() {
            if let Some(ref code_res) = code_row.resource {
                if req_resource != code_res.as_str() {
                    return oauth_error(
                        "invalid_target",
                        "Tham số resource không khớp",
                        StatusCode::BAD_REQUEST,
                        &[],
                    );
                }
            }
        }

        let Ok((access_token, refresh_token)) = issue_oauth_token_pair(
            &db,
            &code_row.client_id,
            &code_row.client_name,
            &code_row.scope,
            code_row.resource.as_deref(),
            ms,
            &mut fill_random_bytes,
        )
        .await
        else {
            return oauth_error(
                "server_error",
                "Không thể tạo access_token",
                StatusCode::INTERNAL_SERVER_ERROR,
                &[],
            );
        };

        let _ = clear_login_failures(&db, &rate_key, &iso).await;
        return oauth_json(
            &json!({
                "access_token": access_token,
                "token_type": "Bearer",
                "expires_in": ACCESS_TOKEN_TTL_SEC,
                "refresh_token": refresh_token,
                "scope": code_row.scope,
            }),
            StatusCode::OK,
            &[],
        );
    }

    if grant_type == "refresh_token" {
        let refresh_token = params
            .get("refresh_token")
            .map(|s| s.trim())
            .unwrap_or("");
        if refresh_token.is_empty() {
            return oauth_error(
                "invalid_request",
                "Thiếu refresh_token",
                StatusCode::BAD_REQUEST,
                &[],
            );
        }
        match rotate_refresh_token_with_replay_detection(
            &db,
            refresh_token,
            &client_id,
            ms,
            &mut fill_random_bytes,
        )
        .await
        {
            Ok(RefreshRotationResult::Rotated {
                access_token,
                refresh_token,
                scope,
                expires_in,
            }) => {
                let _ = clear_login_failures(&db, &rate_key, &iso).await;
                return oauth_json(
                    &json!({
                        "access_token": access_token,
                        "token_type": "Bearer",
                        "expires_in": expires_in,
                        "refresh_token": refresh_token,
                        "scope": scope,
                    }),
                    StatusCode::OK,
                    &[],
                );
            }
            Ok(RefreshRotationResult::NotFoundOrReplayed { .. }) => {
                let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
                return oauth_error(
                    "invalid_grant",
                    "refresh_token không hợp lệ hoặc đã bị thu hồi",
                    StatusCode::BAD_REQUEST,
                    &[],
                );
            }
            Ok(RefreshRotationResult::ClientMismatch) => {
                let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
                return oauth_error(
                    "invalid_grant",
                    "client_id không khớp với refresh_token",
                    StatusCode::BAD_REQUEST,
                    &[],
                );
            }
            Ok(RefreshRotationResult::Expired) => {
                let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
                return oauth_error(
                    "invalid_grant",
                    "refresh_token đã hết hạn",
                    StatusCode::BAD_REQUEST,
                    &[],
                );
            }
            Err(e) => {
                return oauth_error(
                    "server_error",
                    &e.0,
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &[],
                );
            }
        }
    }

    oauth_error(
        "unsupported_grant_type",
        "Chỉ hỗ trợ authorization_code và refresh_token",
        StatusCode::BAD_REQUEST,
        &[],
    )
}

// ---------- POST /oauth/revoke ----------

#[worker::send]
pub async fn post_oauth_revoke(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return oauth_error(
            "server_error",
            "Lỗi máy chủ nội bộ",
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        );
    };
    let db = D1Executor::new(d1);
    let allow_local = state.env.allow_local_webhooks();
    let sec = now_sec();
    let iso = now_iso();
    let rate_key = format!("oauth_tok:{}", get_client_ip(&headers));

    if let Ok((allowed, retry_after_sec)) = check_login_rate_limit(&db, &rate_key, sec, &iso).await {
        if !allowed {
            let ra = retry_after_sec.to_string();
            return oauth_error(
                "too_many_requests",
                &format!(
                    "Quá nhiều yêu cầu xác thực OAuth thất bại. Vui lòng thử lại sau {retry_after_sec} giây."
                ),
                StatusCode::TOO_MANY_REQUESTS,
                &[("Retry-After", &ra)],
            );
        }
    }

    let Ok(params) = parse_form_or_json_params(&headers, body).await else {
        return oauth_error(
            "invalid_request",
            "Dữ liệu thu hồi token không hợp lệ",
            StatusCode::BAD_REQUEST,
            &[],
        );
    };

    let (client_id, client_secret) = match extract_request_client_credentials(&headers, &params) {
        Ok(c) => c,
        Err(resp) => {
            let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
            return resp;
        }
    };
    if !client_id.is_empty() {
        if let Err(resp) = verify_dcr_client_credentials(
            &db,
            &client_id,
            client_secret.as_deref(),
            allow_local,
            &iso,
        )
        .await
        {
            let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
            return resp;
        }
        let _ = clear_login_failures(&db, &rate_key, &iso).await;
    }

    if let Some(token) = params.get("token").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let _ = revoke_oauth_token(
            &db,
            token,
            if client_id.is_empty() {
                None
            } else {
                Some(&client_id)
            },
            &iso,
        )
        .await;
    }

    oauth_json(&json!({ "ok": true }), StatusCode::OK, &[])
}

// ---------- Admin /api/mcp/oauth/* ----------

#[worker::send]
pub async fn get_admin_mcp_oauth_sessions(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    match list_mcp_oauth_sessions(&ctx.db, &now_iso()).await {
        Ok(data) => json_response(&json!({ "data": data }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn delete_admin_mcp_oauth_session(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    if id <= 0 {
        return error_json(StatusCode::BAD_REQUEST, "ID phiên OAuth không hợp lệ");
    }
    match revoke_mcp_oauth_session(&ctx.db, id, &now_iso()).await {
        Ok(true) => json_response(&json!({ "ok": true }), StatusCode::OK, &[]),
        Ok(false) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy phiên OAuth"),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn get_admin_mcp_oauth_clients(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    match list_mcp_oauth_clients(&ctx.db, &now_iso()).await {
        Ok(data) => json_response(&json!({ "data": data }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_admin_mcp_oauth_client(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let val: Value = match read_bounded_json_body(&headers, body, 32 * 1024).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(obj) = val.as_object() else {
        return error_json(StatusCode::BAD_REQUEST, "Payload JSON không hợp lệ");
    };
    let client_name = obj
        .get("client_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    let redirect_uris: Vec<String> = obj
        .get("redirect_uris")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(ToString::to_string))
                .collect()
        })
        .unwrap_or_default();
    let method_str = obj
        .get("token_endpoint_auth_method")
        .and_then(Value::as_str)
        .unwrap_or("none");
    let Some(auth_method) = TokenEndpointAuthMethod::parse(method_str) else {
        return error_json(
            StatusCode::BAD_REQUEST,
            "token_endpoint_auth_method không hợp lệ",
        );
    };

    match create_manual_mcp_oauth_client(
        &ctx.db,
        client_name,
        &redirect_uris,
        auth_method,
        &now_iso(),
        &mut fill_random_bytes,
    )
    .await
    {
        Ok((client, client_secret)) => {
            let mut out = json!({ "data": client });
            if let Some(sec_val) = client_secret {
                if let Some(m) = out.as_object_mut() {
                    m.insert("client_secret".into(), json!(sec_val));
                }
            }
            json_response(&out, StatusCode::CREATED, &[])
        }
        Err(msg) => error_json(StatusCode::BAD_REQUEST, &msg),
    }
}

#[worker::send]
pub async fn delete_admin_mcp_oauth_client(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(client_id): Path<String>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    match delete_mcp_oauth_client(&ctx.db, &client_id, &now_iso()).await {
        Ok(true) => json_response(&json!({ "ok": true }), StatusCode::OK, &[]),
        Ok(false) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy OAuth Client"),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}
