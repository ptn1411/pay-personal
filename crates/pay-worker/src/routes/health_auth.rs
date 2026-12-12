use axum::body::Body;
use axum::extract::Path;
use http::{HeaderMap, Method, Response, StatusCode, Uri};
use pay_core::crypto::{generate_random_secret, sign_admin_session, AdminSessionMeta, PBKDF2_DEFAULT_ITERATIONS};
use pay_core::db::{
    check_login_rate_limit, clear_login_failures, create_admin_session_record,
    delete_all_other_admin_push_subscriptions, delete_push_subscriptions_for_sessions,
    get_settings, list_active_admin_sessions, mark_generated_admin_password_claimed,
    record_login_failure, resolve_google_client_id, resolve_runtime_secrets,
    revoke_admin_session_by_id_with_info, revoke_admin_session_by_session_id,
    revoke_other_admin_sessions, update_custom_admin_password_with_hash, CreateAdminSessionInput,
};
use pay_core::types::AdminAuthMethod;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::d1::D1Executor;
use crate::http_dispatch::revoke_admin_realtime_sockets;
use crate::js_shims::{
    fill_random_bytes, hash_password_pbkdf2_webcrypto, now_iso, now_ms, now_sec,
    verify_admin_password_input_fast,
};
use crate::middleware::{
    build_session_cookie, error_json, error_json_with_headers, get_client_ip,
    is_same_origin_mutation, json_response, read_bounded_json_body, read_cookie,
    request_origin, resolve_admin_auth, ADMIN_SESSION_TTL_SEC, SESSION_COOKIE,
};
use crate::router::{AppState, State};
use crate::security::enforce_turnstile_if_configured;

#[worker::send]
pub async fn get_health(State(state): State<AppState>) -> Response<Body> {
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

    json_response(
        &serde_json::json!({
            "ok": true,
            "service": "pay-personal",
            "app_title": env.app_title(),
            "password_configured": !secrets.admin_password.is_empty(),
        }),
        StatusCode::OK,
        &[],
    )
}

#[worker::send]
pub async fn get_auth_me(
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
    let Ok(settings) = get_settings(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };

    let google_client_id = resolve_google_client_id(&settings, &env_cfg);
    let preferences = if auth.authenticated {
        match super::data_management::preferences(&state).await {
            Some(prefs) => Some(prefs),
            None => return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Không đọc được cấu hình giao diện."),
        }
    } else {
        None
    };
    let generated_pw = if !auth.authenticated
        && secrets.admin_password_generated
        && !secrets.admin_password_claimed
    {
        Some(secrets.admin_password.clone())
    } else {
        None
    };

    json_response(
        &serde_json::json!({
            "authenticated": auth.authenticated,
            "preferences": preferences,
            "access_email": auth.access_email,
            "auth_method": auth.auth_method,
            "user_email": auth.access_email,
            "password_source": auth.password_source,
            "google_auth_enabled": settings.google_auth_enabled && !google_client_id.is_empty(),
            "google_client_id": if google_client_id.is_empty() { None } else { Some(google_client_id) },
            "app_title": env.app_title(),
            "password_configured": !secrets.admin_password.is_empty(),
            "generated_admin_password": generated_pw,
            "turnstile_site_key": env.str_opt("TURNSTILE_SITE_KEY"),
            "edge_capabilities": env.edge_capabilities(),
        }),
        StatusCode::OK,
        &[],
    )
}

#[worker::send]
pub async fn post_claim_bootstrap(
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
    if secrets.admin_password_generated && !secrets.admin_password_claimed {
        let _ = mark_generated_admin_password_claimed(&db, &now).await;
    }
    json_response(
        &serde_json::json!({ "ok": true, "claimed": true }),
        StatusCode::OK,
        &[],
    )
}

#[worker::send]
pub async fn manage_passkeys(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let ctx = match crate::middleware::require_admin(&state, &method, &uri, &headers).await {
        Ok(ctx) => ctx,
        Err(resp) => return resp,
    };
    let session = ctx.auth.current_session_id.or_else(|| {
        ctx.auth.access_email.map(|email| format!("access:{email}"))
    });
    let data = if method == Method::POST {
        match read_bounded_json_body::<Value>(&headers, body, 65536).await {
            Ok(data) => data,
            Err(resp) => return resp,
        }
    } else {
        json!({})
    };
    let input = json!({
        "method": method.as_str(), "path": uri.path(), "body": data,
        "sessionId": session, "origin": request_origin(&uri, &headers).0,
        "appTitle": state.env.app_title(),
    });
    match super::shared::invoke(&state.env.raw, "runPasskeys", &input).await {
        Some((status, result)) => json_response(&result, status, &[]),
        None => error_json(StatusCode::INTERNAL_SERVER_ERROR, "Không thể quản lý passkey"),
    }
}

#[worker::send]
pub async fn post_login(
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

    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    if secrets.admin_password.is_empty() {
        return error_json(
            StatusCode::SERVICE_UNAVAILABLE,
            "Chưa cấu hình ADMIN_PASSWORD trên Worker (chạy wrangler secret put ADMIN_PASSWORD)",
        );
    }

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

    let parsed = match read_bounded_json_body::<Value>(&headers, body, 16 * 1024).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };

    let options = uri.path() == "/api/auth/passkeys/login/options";
    let passkey = uri.path() == "/api/auth/passkeys/login/verify";
    if options {
        let bucket = format!("passkey_options:{client_ip}");
        match pay_core::db::consume_action_rate_limit(&db, &bucket, 15, 60, sec, &now).await {
            Ok((true, _)) => {}
            Ok(_) => return error_json(StatusCode::TOO_MANY_REQUESTS, "Vui lòng thử lại sau một phút."),
            Err(_) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ"),
        }
    }
    let host = uri
        .host()
        .map(ToString::to_string)
        .unwrap_or_else(|| {
            headers
                .get(http::header::HOST)
                .and_then(|v| v.to_str().ok())
                .map(|s| s.trim().split(':').next().unwrap_or("").to_string())
                .unwrap_or_default()
        });
    if !options {
        let token = parsed["turnstile_token"].as_str();
        if let Some(resp) = enforce_turnstile_if_configured(env, token, &client_ip, &host).await {
            return resp;
        }
    }

    if options || passkey {
        let input = json!({
            "method": "POST", "path": uri.path(), "body": parsed,
            "origin": origin, "appTitle": env.app_title(),
        });
        let Some((status, data)) = super::shared::invoke(&env.raw, "runPasskeys", &input).await else {
            return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Không thể xử lý passkey");
        };
        if options {
            return json_response(&data, status, &[]);
        }
        if !status.is_success() || data["verified"] != true {
            let _ = record_login_failure(&db, &client_ip, sec, &now).await;
            return error_json(StatusCode::UNAUTHORIZED, "Passkey không hợp lệ hoặc đã hết hạn. Vui lòng thử lại.");
        }
    } else if !verify_admin_password_input_fast(parsed["password"].as_str().unwrap_or_default(), &secrets).await {
        let _ = record_login_failure(&db, &client_ip, sec, &now).await;
        return error_json(StatusCode::UNAUTHORIZED, "Mật khẩu quản trị không chính xác");
    }

    let _ = clear_login_failures(&db, &client_ip, &now).await;
    if secrets.admin_password_generated && !secrets.admin_password_claimed {
        let _ = mark_generated_admin_password_claimed(&db, &now).await;
    }

    let jti = generate_random_secret("adm_", 12, &mut rng);
    let meta = AdminSessionMeta {
        jti: Some(jti.clone()),
        email: None,
        method: Some(if passkey { "passkey" } else { "password" }.to_string()),
    };
    let Ok(token) = sign_admin_session(&secrets.session_secret, ADMIN_SESSION_TTL_SEC, Some(&meta), sec)
    else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let user_agent = headers
        .get(http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok());
    if create_admin_session_record(
        &db,
        CreateAdminSessionInput {
            session_id: &jti,
            raw_token: &token,
            auth_method: if passkey { AdminAuthMethod::Passkey } else { AdminAuthMethod::Password },
            user_email: None,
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
        &serde_json::json!({ "ok": true }),
        StatusCode::OK,
        &[("set-cookie", &cookie)],
    )
}

#[worker::send]
pub async fn post_logout(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let (origin, is_https) = request_origin(&uri, &headers);
    if !is_same_origin_mutation(&method, &headers, &origin) {
        return error_json(
            StatusCode::FORBIDDEN,
            "Yêu cầu đăng xuất chéo nguồn bị từ chối",
        );
    }

    if let Some(cookie_token) = read_cookie(&headers, SESSION_COOKIE) {
        if let Ok(d1_raw) = state.env.d1() {
            let db = D1Executor::new(d1_raw);
            let env_cfg = state.env.runtime_env_config();
            let now = now_iso();
            let mut rng = fill_random_bytes;
            if let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await {
                let decoded = pay_core::crypto::verify_admin_session_decoded(
                    Some(&cookie_token),
                    Some(&secrets.session_secret),
                    now_sec(),
                );
                if decoded.valid {
                    if let Some(jti) = decoded.jti {
                        let _ = revoke_admin_session_by_session_id(&db, &jti, &now).await;
                        let sids = [jti];
                        let _ = delete_push_subscriptions_for_sessions(&db, &sids, &now).await;
                        revoke_admin_realtime_sockets(&state.env, Some(&sids), None).await;
                    }
                }
            }
        }
    }

    let clear_cookie = build_session_cookie("", is_https, 0);
    json_response(
        &serde_json::json!({ "ok": true }),
        StatusCode::OK,
        &[("set-cookie", &clear_cookie)],
    )
}

#[worker::send]
pub async fn get_sessions(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = state.env.runtime_env_config();
    let now = now_iso();
    let mut rng = fill_random_bytes;
    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let (origin, _) = request_origin(&uri, &headers);
    let auth = resolve_admin_auth(&method, &headers, &origin, &db, &state.env, &secrets, None).await;
    if !auth.authenticated {
        return error_json(
            StatusCode::UNAUTHORIZED,
            "Phiên đăng nhập hết hạn hoặc chưa xác thực",
        );
    }
    match list_active_admin_sessions(&db, auth.current_session_id.as_deref(), &now).await {
        Ok(list) => json_response(&serde_json::json!({ "data": list }), StatusCode::OK, &[]),
        Err(_) => error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ"),
    }
}

#[worker::send]
pub async fn post_revoke_other_sessions(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = state.env.runtime_env_config();
    let now = now_iso();
    let mut rng = fill_random_bytes;
    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let (origin, _) = request_origin(&uri, &headers);
    if !is_same_origin_mutation(&method, &headers, &origin) {
        return error_json(StatusCode::FORBIDDEN, "Yêu cầu chéo nguồn bị từ chối");
    }
    let auth = resolve_admin_auth(&method, &headers, &origin, &db, &state.env, &secrets, None).await;
    if !auth.authenticated {
        return error_json(
            StatusCode::UNAUTHORIZED,
            "Phiên đăng nhập hết hạn hoặc chưa xác thực",
        );
    }
    match revoke_other_admin_sessions(&db, auth.current_session_id.as_deref(), &now).await {
        Ok(revoked) => {
            let _ = delete_all_other_admin_push_subscriptions(
                &db,
                auth.current_session_id.as_deref(),
                &now,
            )
            .await;
            revoke_admin_realtime_sockets(&state.env, None, auth.current_session_id.as_deref())
                .await;
            json_response(
                &serde_json::json!({ "ok": true, "revoked": revoked }),
                StatusCode::OK,
                &[],
            )
        }
        Err(_) => error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ"),
    }
}

#[worker::send]
pub async fn delete_session_by_id(
    State(state): State<AppState>,
    Path(id_str): Path<String>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = state.env.runtime_env_config();
    let now = now_iso();
    let mut rng = fill_random_bytes;
    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let (origin, _) = request_origin(&uri, &headers);
    if !is_same_origin_mutation(&method, &headers, &origin) {
        return error_json(StatusCode::FORBIDDEN, "Yêu cầu chéo nguồn bị từ chối");
    }
    let auth = resolve_admin_auth(&method, &headers, &origin, &db, &state.env, &secrets, None).await;
    if !auth.authenticated {
        return error_json(
            StatusCode::UNAUTHORIZED,
            "Phiên đăng nhập hết hạn hoặc chưa xác thực",
        );
    }
    let Ok(id) = id_str.parse::<i64>() else {
        return error_json(
            StatusCode::NOT_FOUND,
            "Không tìm thấy phiên đăng nhập hoặc đã bị thu hồi",
        );
    };
    let Ok((revoked, sid_opt)) = revoke_admin_session_by_id_with_info(&db, id, &now).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    if !revoked {
        return error_json(
            StatusCode::NOT_FOUND,
            "Không tìm thấy phiên đăng nhập hoặc đã bị thu hồi",
        );
    }
    if let Some(sid) = sid_opt {
        let sids = [sid];
        let _ = delete_push_subscriptions_for_sessions(&db, &sids, &now).await;
        revoke_admin_realtime_sockets(&state.env, Some(&sids), None).await;
    }
    match list_active_admin_sessions(&db, auth.current_session_id.as_deref(), &now).await {
        Ok(list) => json_response(
            &serde_json::json!({ "ok": true, "data": list }),
            StatusCode::OK,
            &[],
        ),
        Err(_) => error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ"),
    }
}

#[derive(Deserialize, Default)]
struct ChangePasswordBody {
    #[serde(default)]
    current_password: Option<String>,
    #[serde(default)]
    new_password: Option<String>,
}

#[worker::send]
pub async fn post_change_password(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = state.env.runtime_env_config();
    let now = now_iso();
    let sec = now_sec();
    let ms = now_ms();
    let mut rng = fill_random_bytes;
    let Ok(secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let (origin, is_https) = request_origin(&uri, &headers);
    if !is_same_origin_mutation(&method, &headers, &origin) {
        return error_json(StatusCode::FORBIDDEN, "Yêu cầu chéo nguồn bị từ chối");
    }
    let auth = resolve_admin_auth(&method, &headers, &origin, &db, &state.env, &secrets, None).await;
    if !auth.authenticated {
        return error_json(
            StatusCode::UNAUTHORIZED,
            "Phiên đăng nhập hết hạn hoặc chưa xác thực",
        );
    }

    let pwd_rate_key = format!("pwd:{}", get_client_ip(&headers));
    let Ok((allowed, retry_after)) = check_login_rate_limit(&db, &pwd_rate_key, sec, &now).await
    else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    if !allowed {
        let retry_str = retry_after.to_string();
        return error_json_with_headers(
            StatusCode::TOO_MANY_REQUESTS,
            &format!(
                "Quá nhiều yêu cầu xác thực mật khẩu sai. Vui lòng thử lại sau {retry_after} giây."
            ),
            &[("retry-after", &retry_str)],
        );
    }

    let parsed = match read_bounded_json_body::<ChangePasswordBody>(&headers, body, 8 * 1024).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let current_password = parsed.current_password.unwrap_or_default();
    let new_password = parsed.new_password.unwrap_or_default();

    if !verify_admin_password_input_fast(&current_password, &secrets).await {
        let _ = record_login_failure(&db, &pwd_rate_key, sec, &now).await;
        return error_json(StatusCode::UNAUTHORIZED, "Mật khẩu hiện tại không chính xác");
    }
    let _ = clear_login_failures(&db, &pwd_rate_key, &now).await;

    let char_len = new_password.chars().count();
    if !(8..=128).contains(&char_len) {
        return error_json(
            StatusCode::BAD_REQUEST,
            "Mật khẩu mới phải có độ dài từ 8 đến 128 ký tự",
        );
    }
    if !env_cfg.admin_password.trim().is_empty() {
        return error_json(
            StatusCode::BAD_REQUEST,
            "Mật khẩu quản trị đang được khoá bởi biến môi trường ADMIN_PASSWORD",
        );
    }
    let hashed = match hash_password_pbkdf2_webcrypto(&new_password, PBKDF2_DEFAULT_ITERATIONS).await {
        Ok(h) => h,
        Err(msg) => return error_json(StatusCode::BAD_REQUEST, &msg),
    };
    if let Err(msg) =
        update_custom_admin_password_with_hash(&db, &env_cfg, char_len, hashed, &now).await
    {
        return error_json(StatusCode::BAD_REQUEST, &msg);
    }

    let Ok(next_secrets) = resolve_runtime_secrets(&db, &env_cfg, &now, &mut rng).await else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let _ = revoke_other_admin_sessions(&db, None, &now).await;
    let _ = delete_all_other_admin_push_subscriptions(&db, None, &now).await;

    let jti = generate_random_secret("adm_", 12, &mut rng);
    let (auth_method, method_str) = match auth.auth_method {
        Some(AdminAuthMethod::Google) => (AdminAuthMethod::Google, "google"),
        Some(AdminAuthMethod::Passkey) => (AdminAuthMethod::Passkey, "passkey"),
        _ => (AdminAuthMethod::Password, "password"),
    };
    let meta = AdminSessionMeta {
        jti: Some(jti.clone()),
        email: auth.access_email.clone(),
        method: Some(method_str.to_string()),
    };
    let Ok(token) =
        sign_admin_session(&next_secrets.session_secret, ADMIN_SESSION_TTL_SEC, Some(&meta), sec)
    else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let user_agent = headers
        .get(http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok());
    let _ = create_admin_session_record(
        &db,
        CreateAdminSessionInput {
            session_id: &jti,
            raw_token: &token,
            auth_method,
            user_email: auth.access_email.as_deref(),
            ip_address: Some(&get_client_ip(&headers)),
            user_agent,
            ttl_seconds: Some(ADMIN_SESSION_TTL_SEC),
            expires_at: None,
        },
        ms,
    )
    .await;
    revoke_admin_realtime_sockets(&state.env, None, Some(&jti)).await;

    let cookie = build_session_cookie(&token, is_https, ADMIN_SESSION_TTL_SEC);
    json_response(
        &serde_json::json!({ "ok": true }),
        StatusCode::OK,
        &[("set-cookie", &cookie)],
    )
}
