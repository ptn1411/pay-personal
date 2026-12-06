use axum::body::Body;
use axum::extract::{Path, State};
use http::{header, HeaderMap, Method, Response, StatusCode, Uri};
use pay_core::crypto::{generate_random_secret, sign_admin_session, AdminSessionMeta};
use pay_core::db::{
    check_login_rate_limit, clear_login_failures, consume_action_rate_limit,
    create_admin_session_record, delete_push_subscription, get_public_payment_link_by_slug,
    get_settings, mark_generated_admin_password_claimed, record_login_failure,
    redact_settings_for_client, resolve_allowed_admin_emails, resolve_google_client_id,
    resolve_runtime_secrets, update_settings, upsert_push_subscription, CreateAdminSessionInput,
};
use pay_core::push_security::validate_push_subscription_input;
use pay_core::types::AdminAuthMethod;
use serde::Deserialize;
use worker::{Headers, Request, RequestInit};

use crate::d1::D1Executor;
use crate::email_routing::{auto_bind_cloudflare_email_domain, AutoBindEmailDomainInput};
use crate::js_shims::{fill_random_bytes, now_iso, now_ms, now_sec};
use crate::middleware::{
    build_session_cookie, error_json, error_json_with_headers, get_client_ip,
    is_same_origin_mutation, json_response, read_bounded_json_body, request_origin,
    resolve_admin_auth, verify_staff_token, ADMIN_SESSION_TTL_SEC,
};
use crate::router::AppState;
use crate::security::{enforce_turnstile_if_configured, verify_google_id_token};
use crate::web_push::{get_or_create_vapid_keys, send_test_web_push};

fn is_same_origin_websocket(headers: &HeaderMap, expected_origin: &str) -> bool {
    if let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if origin != expected_origin {
            return false;
        }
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

fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    headers
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"))
}

fn extract_hostname(uri: &Uri, headers: &HeaderMap) -> String {
    if let Some(h) = uri.host() {
        return h.to_string();
    }
    headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().split(':').next().unwrap_or("").to_string())
        .unwrap_or_default()
}

async fn forward_ws_to_realtime_hub(
    env: &crate::env::AppEnv,
    query: &str,
) -> Response<Body> {
    let Ok(ns) = env.raw.durable_object("REALTIME_HUB") else {
        return error_json(
            StatusCode::SERVICE_UNAVAILABLE,
            "Realtime Hub chưa được cấu hình",
        );
    };
    let Ok(stub) = ns.get_by_name("default") else {
        return error_json(
            StatusCode::SERVICE_UNAVAILABLE,
            "Không thể kết nối Realtime Hub",
        );
    };
    let ws_headers = Headers::new();
    let _ = ws_headers.set("Upgrade", "websocket");
    let _ = ws_headers.set("Connection", "Upgrade");
    let mut init = RequestInit::new();
    init.with_method(worker::Method::Get);
    init.with_headers(ws_headers);
    let url = format!("https://realtime-hub.internal/ws?{query}");
    let Ok(do_req) = Request::new_with_init(&url, &init) else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let Ok(do_resp) = stub.fetch_with_request(do_req).await else {
        return error_json(
            StatusCode::BAD_GATEWAY,
            "Không thể thiết lập kết nối WebSocket với Realtime Hub",
        );
    };
    if do_resp.status_code() == 101 {
        return Response::<Body>::from(do_resp);
    }
    let status = StatusCode::from_u16(do_resp.status_code()).unwrap_or(StatusCode::BAD_GATEWAY);
    error_json(status, "Không thể nâng cấp kết nối WebSocket")
}

#[worker::send]
pub async fn get_realtime_ws(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let env = &state.env;
    if !env.realtime_bound() {
        return error_json(
            StatusCode::SERVICE_UNAVAILABLE,
            "Realtime Hub chưa được cấu hình",
        );
    }
    if !is_websocket_upgrade(&headers) {
        return error_json(StatusCode::UPGRADE_REQUIRED, "Expected Upgrade: websocket");
    }
    let (origin, _) = request_origin(&uri, &headers);
    if !is_same_origin_websocket(&headers, &origin) {
        return error_json(
            StatusCode::FORBIDDEN,
            "Yêu cầu WebSocket chéo nguồn bị từ chối",
        );
    }

    let Ok(d1_raw) = env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = env.runtime_env_config();
    let now = now_iso();
    let mut rng = fill_random_bytes;
    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };

    let auth = resolve_admin_auth(&method, &headers, &origin, &db, env, &secrets, None).await;
    if auth.authenticated {
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        ser.append_pair("role", "admin");
        if let Some(ref sid) = auth.current_session_id {
            if !sid.is_empty() {
                ser.append_pair("sid", sid);
            }
        }
        let query = ser.finish();
        return forward_ws_to_realtime_hub(env, &query).await;
    }

    let staff = verify_staff_token(&headers, &uri, &db, env, false).await;
    if let Some(rl_resp) = staff.rate_limited_response {
        return rl_resp;
    }
    if staff.ok {
        let mut ser = url::form_urlencoded::Serializer::new(String::new());
        ser.append_pair("role", "staff");
        if !staff.allowed_banks.is_empty() {
            ser.append_pair("banks", &staff.allowed_banks.join(","));
        }
        let query = ser.finish();
        return forward_ws_to_realtime_hub(env, &query).await;
    }

    error_json(StatusCode::UNAUTHORIZED, "Chưa xác thực kết nối realtime")
}

#[worker::send]
pub async fn get_public_pay_ws(
    State(state): State<AppState>,
    Path(slug_raw): Path<String>,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let env = &state.env;
    if !env.realtime_bound() {
        return error_json(
            StatusCode::SERVICE_UNAVAILABLE,
            "Realtime Hub chưa được cấu hình",
        );
    }
    if !is_websocket_upgrade(&headers) {
        return error_json(StatusCode::UPGRADE_REQUIRED, "Expected Upgrade: websocket");
    }
    let (origin, _) = request_origin(&uri, &headers);
    if !is_same_origin_websocket(&headers, &origin) {
        return error_json(
            StatusCode::FORBIDDEN,
            "Yêu cầu WebSocket chéo nguồn bị từ chối",
        );
    }

    let Ok(d1_raw) = env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let now = now_iso();
    let sec = now_sec();
    let ip = get_client_ip(&headers);
    let rl_key = format!("pub_ws:{ip}");
    if let Ok((allowed, retry_after)) = consume_action_rate_limit(&db, &rl_key, 20, 60, sec, &now).await {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                "Quá nhiều kết nối checkout. Vui lòng thử lại sau.",
                &[("retry-after", &retry_s)],
            );
        }
    }

    let slug = slug_raw.trim().to_ascii_lowercase();
    if slug.is_empty() {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy liên kết thanh toán");
    }
    match get_public_payment_link_by_slug(&db, &slug, &env.app_title(), None, &now).await {
        Ok(Some(_)) => {}
        Ok(None) => {
            return error_json(StatusCode::NOT_FOUND, "Không tìm thấy liên kết thanh toán");
        }
        Err(_) => {
            return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
        }
    }

    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    ser.append_pair("role", "checkout");
    ser.append_pair("slug", &slug);
    let query = ser.finish();
    forward_ws_to_realtime_hub(env, &query).await
}

#[derive(Deserialize, Default)]
struct GoogleLoginBody {
    #[serde(default)]
    credential: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
    #[serde(default)]
    turnstile_token: Option<String>,
}

#[worker::send]
pub async fn post_auth_google(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let (origin, is_https) = request_origin(&uri, &headers);
    if !is_same_origin_mutation(&method, &headers, &origin) {
        return error_json(
            StatusCode::FORBIDDEN,
            "Yêu cầu đăng nhập chéo nguồn bị từ chối",
        );
    }

    let env = &state.env;
    let Ok(d1_raw) = env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = env.runtime_env_config();
    let now = now_iso();
    let sec = now_sec();
    let ms = now_ms();
    let mut rng = fill_random_bytes;

    let client_ip = get_client_ip(&headers);
    let Ok((allowed, retry_after)) = check_login_rate_limit(&db, &client_ip, sec, &now).await
    else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    if !allowed {
        let retry_str = retry_after.to_string();
        return error_json_with_headers(
            StatusCode::TOO_MANY_REQUESTS,
            &format!("Đăng nhập sai quá nhiều lần. Vui lòng thử lại sau {retry_after} giây."),
            &[("retry-after", &retry_str)],
        );
    }

    let parsed = match read_bounded_json_body::<GoogleLoginBody>(&headers, body, 16 * 1024).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };

    let host = extract_hostname(&uri, &headers);
    if let Some(turnstile_resp) =
        enforce_turnstile_if_configured(env, parsed.turnstile_token.as_deref(), &client_ip, &host)
            .await
    {
        return turnstile_resp;
    }

    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    if secrets.session_secret.is_empty() {
        return error_json(
            StatusCode::SERVICE_UNAVAILABLE,
            "Chưa cấu hình SESSION_SECRET trên Worker",
        );
    }

    let Ok(settings) = get_settings(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let google_client_id = resolve_google_client_id(&settings, &env_cfg);
    if !settings.google_auth_enabled || google_client_id.is_empty() {
        return error_json(
            StatusCode::FORBIDDEN,
            "Đăng nhập Google hiện chưa được bật hoặc thiếu Client ID",
        );
    }

    let raw_token = parsed
        .credential
        .or(parsed.id_token)
        .unwrap_or_default()
        .trim()
        .to_string();
    if raw_token.is_empty() {
        return error_json(StatusCode::BAD_REQUEST, "Thiếu Google ID token");
    }

    let verified = verify_google_id_token(&raw_token, &google_client_id).await;
    if !verified.ok {
        let _ = record_login_failure(&db, &client_ip, sec, &now).await;
        return error_json(
            StatusCode::UNAUTHORIZED,
            verified
                .error
                .as_deref()
                .unwrap_or("Xác thực Google thất bại"),
        );
    }

    let email = verified.email.unwrap_or_default();
    let allowed_emails = resolve_allowed_admin_emails(&settings, &env_cfg);
    if allowed_emails.is_empty() {
        return error_json(
            StatusCode::FORBIDDEN,
            "Chưa cấu hình danh sách email quản trị được phép đăng nhập Google",
        );
    }
    if !allowed_emails.contains(&email) {
        let _ = record_login_failure(&db, &client_ip, sec, &now).await;
        return error_json(
            StatusCode::FORBIDDEN,
            "Email Google này không nằm trong danh sách quản trị viên được phép",
        );
    }

    let _ = clear_login_failures(&db, &client_ip, &now).await;
    if secrets.admin_password_generated && !secrets.admin_password_claimed {
        let _ = mark_generated_admin_password_claimed(&db, &now).await;
    }

    let jti = generate_random_secret("adm_", 12, &mut rng);
    let meta = AdminSessionMeta {
        jti: Some(jti.clone()),
        email: Some(email.clone()),
        method: Some("google".to_string()),
    };
    let Ok(token) =
        sign_admin_session(&secrets.session_secret, ADMIN_SESSION_TTL_SEC, Some(&meta), sec)
    else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok());
    if create_admin_session_record(
        &db,
        CreateAdminSessionInput {
            session_id: &jti,
            raw_token: &token,
            auth_method: AdminAuthMethod::Google,
            user_email: Some(&email),
            ip_address: Some(&client_ip),
            user_agent,
            ttl_seconds: Some(ADMIN_SESSION_TTL_SEC),
            expires_at: None,
        },
        ms,
    )
    .await
    .is_err()
    {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    }

    let cookie = build_session_cookie(&token, is_https, ADMIN_SESSION_TTL_SEC);
    json_response(
        &serde_json::json!({
            "ok": true,
            "email": email,
            "name": verified.name,
            "picture": verified.picture,
        }),
        StatusCode::OK,
        &[("set-cookie", &cookie)],
    )
}

#[worker::send]
pub async fn get_vapid_public_key(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let env = &state.env;
    let Ok(d1_raw) = env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = env.runtime_env_config();
    let now = now_iso();
    let mut rng = fill_random_bytes;
    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let (origin, _) = request_origin(&uri, &headers);

    let auth = resolve_admin_auth(&method, &headers, &origin, &db, env, &secrets, None).await;
    if !auth.authenticated {
        let staff = verify_staff_token(&headers, &uri, &db, env, false).await;
        if let Some(rl) = staff.rate_limited_response {
            return rl;
        }
        if !staff.ok {
            return error_json(StatusCode::UNAUTHORIZED, "Chưa xác thực");
        }
    }

    match get_or_create_vapid_keys(&db).await {
        Ok(vapid) => json_response(
            &serde_json::json!({ "data": { "public_key": vapid.public_key } }),
            StatusCode::OK,
            &[],
        ),
        Err(_) => error_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Không thể khởi tạo khoá VAPID Web Push",
        ),
    }
}

#[derive(Deserialize, Default)]
struct PushKeysBody {
    #[serde(default)]
    p256dh: Option<String>,
    #[serde(default)]
    auth: Option<String>,
}

#[derive(Deserialize, Default)]
struct PushSubscribeBody {
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default)]
    p256dh: Option<String>,
    #[serde(default)]
    auth: Option<String>,
    #[serde(default)]
    keys: Option<PushKeysBody>,
}

#[worker::send]
pub async fn post_push_subscribe(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let (origin, _) = request_origin(&uri, &headers);
    if !is_same_origin_mutation(&method, &headers, &origin) {
        return error_json(StatusCode::FORBIDDEN, "Yêu cầu chéo nguồn bị từ chối");
    }

    let env = &state.env;
    let Ok(d1_raw) = env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = env.runtime_env_config();
    let now = now_iso();
    let sec = now_sec();
    let mut rng = fill_random_bytes;
    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };

    let auth = resolve_admin_auth(&method, &headers, &origin, &db, env, &secrets, None).await;
    let (role, session_id) = if auth.authenticated {
        ("admin", auth.current_session_id)
    } else {
        let staff = verify_staff_token(&headers, &uri, &db, env, false).await;
        if let Some(rl) = staff.rate_limited_response {
            return rl;
        }
        if !staff.ok {
            return error_json(StatusCode::UNAUTHORIZED, "Chưa xác thực");
        }
        ("staff", None)
    };

    let ip = get_client_ip(&headers);
    let rl_key = format!("push_sub:{ip}");
    if let Ok((allowed, retry_after)) = consume_action_rate_limit(&db, &rl_key, 15, 60, sec, &now).await {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                "Thao tác đăng ký Web Push quá nhanh. Vui lòng thử lại sau.",
                &[("retry-after", &retry_s)],
            );
        }
    }

    let parsed = match read_bounded_json_body::<PushSubscribeBody>(&headers, body, 16 * 1024).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };

    let endpoint = parsed.endpoint.unwrap_or_default();
    let keys = parsed.keys.unwrap_or_default();
    let p256dh = parsed.p256dh.or(keys.p256dh).unwrap_or_default();
    let auth_key = parsed.auth.or(keys.auth).unwrap_or_default();

    let validated = match validate_push_subscription_input(
        &endpoint,
        &p256dh,
        &auth_key,
        env.allow_local_webhooks(),
    ) {
        Ok(v) => v,
        Err(msg) => return error_json(StatusCode::BAD_REQUEST, &msg),
    };

    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok());
    if let Err(msg) = upsert_push_subscription(
        &db,
        &validated.endpoint,
        &validated.p256dh,
        &validated.auth,
        role,
        session_id.as_deref(),
        user_agent,
        &now,
    )
    .await
    {
        let status = if msg.contains("vai trò khác") {
            StatusCode::CONFLICT
        } else {
            StatusCode::BAD_REQUEST
        };
        return error_json(status, &msg);
    }

    let public_key = get_or_create_vapid_keys(&db)
        .await
        .ok()
        .map(|v| v.public_key);

    json_response(
        &serde_json::json!({
            "ok": true,
            "role": role,
            "public_key": public_key,
        }),
        StatusCode::OK,
        &[],
    )
}

#[derive(Deserialize, Default)]
struct PushUnsubscribeBody {
    #[serde(default)]
    endpoint: Option<String>,
}

#[worker::send]
pub async fn post_push_unsubscribe(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let (origin, _) = request_origin(&uri, &headers);
    if !is_same_origin_mutation(&method, &headers, &origin) {
        return error_json(StatusCode::FORBIDDEN, "Yêu cầu chéo nguồn bị từ chối");
    }

    let env = &state.env;
    let Ok(d1_raw) = env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = env.runtime_env_config();
    let now = now_iso();
    let sec = now_sec();
    let mut rng = fill_random_bytes;
    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };

    let auth = resolve_admin_auth(&method, &headers, &origin, &db, env, &secrets, None).await;
    let role = if auth.authenticated {
        "admin"
    } else {
        let staff = verify_staff_token(&headers, &uri, &db, env, false).await;
        if let Some(rl) = staff.rate_limited_response {
            return rl;
        }
        if !staff.ok {
            return error_json(StatusCode::UNAUTHORIZED, "Chưa xác thực");
        }
        "staff"
    };

    let ip = get_client_ip(&headers);
    let rl_key = format!("push_sub:{ip}");
    if let Ok((allowed, retry_after)) = consume_action_rate_limit(&db, &rl_key, 15, 60, sec, &now).await {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                "Thao tác huỷ Web Push quá nhanh. Vui lòng thử lại sau.",
                &[("retry-after", &retry_s)],
            );
        }
    }

    let parsed = match read_bounded_json_body::<PushUnsubscribeBody>(&headers, body, 8 * 1024).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let endpoint = parsed.endpoint.unwrap_or_default().trim().to_string();
    if endpoint.is_empty() || endpoint.len() > 2048 {
        return error_json(StatusCode::BAD_REQUEST, "Endpoint Web Push không hợp lệ");
    }

    match delete_push_subscription(&db, &endpoint, Some(role), &now).await {
        Ok(removed) => json_response(
            &serde_json::json!({ "ok": true, "removed": removed }),
            StatusCode::OK,
            &[],
        ),
        Err(_) => error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ"),
    }
}

#[worker::send]
pub async fn post_push_test(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let (origin, _) = request_origin(&uri, &headers);
    if !is_same_origin_mutation(&method, &headers, &origin) {
        return error_json(StatusCode::FORBIDDEN, "Yêu cầu chéo nguồn bị từ chối");
    }

    let env = &state.env;
    let Ok(d1_raw) = env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = env.runtime_env_config();
    let now = now_iso();
    let mut rng = fill_random_bytes;
    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };

    let auth = resolve_admin_auth(&method, &headers, &origin, &db, env, &secrets, None).await;
    if !auth.authenticated {
        return error_json(
            StatusCode::UNAUTHORIZED,
            "Phiên đăng nhập hết hạn hoặc chưa xác thực",
        );
    }

    let Ok(settings) = get_settings(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };

    let summary = send_test_web_push(&db, &settings, env.allow_local_webhooks()).await;
    json_response(
        &serde_json::json!({ "ok": true, "data": summary }),
        StatusCode::OK,
        &[],
    )
}

#[derive(Deserialize, Default)]
struct EmailRoutingAutoBindBody {
    #[serde(default)]
    domain: Option<String>,
    #[serde(default)]
    local_part: Option<String>,
    #[serde(default)]
    catch_all: Option<bool>,
    #[serde(default)]
    worker_name: Option<String>,
    #[serde(default)]
    cf_api_token: Option<String>,
    #[serde(default)]
    api_token: Option<String>,
    #[serde(default)]
    backup_forward_to: Option<String>,
}

#[worker::send]
pub async fn post_email_routing_auto_bind(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let (origin, _) = request_origin(&uri, &headers);
    if !is_same_origin_mutation(&method, &headers, &origin) {
        return error_json(StatusCode::FORBIDDEN, "Yêu cầu chéo nguồn bị từ chối");
    }

    let env = &state.env;
    let Ok(d1_raw) = env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = env.runtime_env_config();
    let now = now_iso();
    let mut rng = fill_random_bytes;
    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };

    let auth = resolve_admin_auth(&method, &headers, &origin, &db, env, &secrets, None).await;
    if !auth.authenticated {
        return error_json(
            StatusCode::UNAUTHORIZED,
            "Phiên đăng nhập hết hạn hoặc chưa xác thực",
        );
    }

    let parsed =
        match read_bounded_json_body::<EmailRoutingAutoBindBody>(&headers, body, 16 * 1024).await {
            Ok(b) => b,
            Err(resp) => return resp,
        };

    let api_token = parsed
        .cf_api_token
        .or(parsed.api_token)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| env.str_opt("CF_API_TOKEN"))
        .unwrap_or_default();

    let worker_name = parsed
        .worker_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| env.str_opt("WORKER_NAME"))
        .or_else(|| env.str_opt("CF_WORKER_NAME"));

    let input = AutoBindEmailDomainInput {
        domain: parsed.domain.unwrap_or_default(),
        local_part: parsed.local_part,
        catch_all: parsed.catch_all.unwrap_or(false),
        worker_name,
        api_token,
    };

    match auto_bind_cloudflare_email_domain(input).await {
        Ok(res) => {
            let mut patch = serde_json::Map::new();
            patch.insert(
                "inbound_email_address".to_string(),
                serde_json::Value::String(res.email_address.clone()),
            );
            if let Some(backup) = parsed.backup_forward_to {
                patch.insert(
                    "email_backup_forward_to".to_string(),
                    serde_json::Value::String(backup.trim().to_string()),
                );
            }
            let updated_settings =
                match update_settings(&db, &patch, &env_cfg, &now, &mut rng).await {
                    Ok(s) => s,
                    Err(msg) => return error_json(StatusCode::BAD_REQUEST, &msg),
                };
            let mut out = serde_json::to_value(&res).unwrap_or_else(|_| serde_json::json!({}));
            if let Some(obj) = out.as_object_mut() {
                obj.insert(
                    "settings".to_string(),
                    serde_json::to_value(redact_settings_for_client(updated_settings))
                        .unwrap_or(serde_json::Value::Null),
                );
            }
            json_response(
                &serde_json::json!({ "ok": true, "data": out }),
                StatusCode::OK,
                &[],
            )
        }
        Err(msg) => error_json(StatusCode::BAD_REQUEST, &msg),
    }
}
