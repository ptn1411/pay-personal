use axum::body::Body;
use axum::extract::{Query, State};
use axum::response::Response;
use http::{header, HeaderMap, Method, StatusCode, Uri};
use pay_core::crypto::timing_safe_equal_str;
use pay_core::db::{
    check_login_rate_limit, get_settings, list_bank_accounts, list_staff_credit_transactions,
    record_login_failure, resolve_runtime_secrets,
};
use serde::Deserialize;

use crate::d1::D1Executor;
use crate::js_shims::{fill_random_bytes, now_iso, now_sec};
use crate::middleware::{
    error_json, error_json_with_headers, get_client_ip, json_response, request_origin,
    resolve_admin_auth,
};
use crate::router::AppState;

#[derive(Deserialize, Default)]
pub struct StaffFeedQuery {
    staff_token: Option<String>,
    limit: Option<i64>,
}

#[worker::send]
pub async fn get_staff_feed(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<StaffFeedQuery>,
) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "D1 binding missing");
    };
    let db = D1Executor::new(d1_raw);

    let ip = get_client_ip(&headers);
    let rl_key = format!("tok:{ip}");
    let sec = now_sec();
    let iso = now_iso();
    if let Ok((allowed, retry_after)) = check_login_rate_limit(&db, &rl_key, sec, &iso).await {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                "Quá nhiều yêu cầu xác thực không hợp lệ. Vui lòng thử lại sau.",
                &[("Retry-After", &retry_s)],
            );
        }
    }

    let env_cfg = state.env.runtime_env_config();
    let settings = match get_settings(&db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };

    let header_token = headers
        .get("x-staff-token")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let bearer_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .and_then(|s| {
            if s.len() > 7 && s[..7].eq_ignore_ascii_case("Bearer ") {
                let t = s[7..].trim();
                if !t.is_empty() {
                    return Some(t);
                }
            }
            None
        });
    let query_token = q
        .staff_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let supplied_staff_token = header_token.or(query_token).or(bearer_token);

    let mut authorized = false;
    if let Some(tok) = supplied_staff_token {
        if settings.staff_viewer_enabled
            && !settings.staff_viewer_token.is_empty()
            && timing_safe_equal_str(tok, &settings.staff_viewer_token)
        {
            authorized = true;
        }
    }

    // Fallback to Admin session auth when no explicit staff token failed (or Bearer is admin JWT)
    if !authorized && header_token.is_none() && query_token.is_none() {
        if let Ok(secrets) =
            resolve_runtime_secrets(&db, &env_cfg, &iso, &mut fill_random_bytes).await
        {
            let (origin, _) = request_origin(&uri, &headers);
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
            if admin_auth.authenticated {
                authorized = true;
            }
        }
    }

    if !authorized {
        let _ = record_login_failure(&db, &rl_key, sec, &iso).await;
        return error_json(
            StatusCode::UNAUTHORIZED,
            "Unauthorized: Staff token không hợp lệ hoặc đã bị tắt",
        );
    }

    let limit = q.limit.unwrap_or(50).clamp(1, 100);
    let transactions =
        match list_staff_credit_transactions(&db, &settings.staff_allowed_banks, limit, &iso).await
        {
            Ok(t) => t,
            Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
        };
    let all_accounts = list_bank_accounts(&db, &iso).await.unwrap_or_default();
    let allowed_banks: Vec<String> = settings
        .staff_allowed_banks
        .iter()
        .map(|b| b.trim().to_uppercase())
        .filter(|b| !b.is_empty())
        .collect();
    let bank_accounts: Vec<_> = if allowed_banks.is_empty() {
        all_accounts
    } else {
        all_accounts
            .into_iter()
            .filter(|a| allowed_banks.contains(&a.bank_code.to_uppercase()))
            .collect()
    };

    json_response(
        &serde_json::json!({
            "data": {
                "app_title": state.env.app_title(),
                "allowed_banks": allowed_banks,
                "bank_accounts": bank_accounts,
                "transactions": transactions,
            }
        }),
        StatusCode::OK,
        &[],
    )
}
