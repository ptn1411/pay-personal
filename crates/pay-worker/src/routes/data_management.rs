//! Axum authorizes ledger changes before invoking the common D1/R2 implementation.
use super::{ledger_admin::require_admin, shared};
use crate::js_shims::{fill_random_bytes, now_iso, now_sec, verify_admin_password_input_fast};
use crate::middleware::{error_json, get_client_ip, json_response, request_origin};
use crate::router::{AppState, State};
use axum::body::{to_bytes, Body};
use axum::response::Response;
use http::{HeaderMap, Method, StatusCode, Uri};
use pay_core::db::{consume_action_rate_limit, resolve_runtime_secrets, DbExecutor};
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};

pub(super) async fn preferences(state: &AppState) -> Option<Value> {
    match shared::invoke(&state.env.raw, "readUiPreferences", &Value::Null).await {
        Some((StatusCode::OK, prefs)) => Some(prefs),
        _ => None,
    }
}

pub(super) async fn module_enabled(state: &AppState, name: &str) -> bool {
    preferences(state).await.is_some_and(|prefs| {
        prefs["enabled_modules"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| id == name))
    })
}

#[derive(Deserialize)]
struct Confirmation {
    #[serde(default)]
    password: String,
}

#[worker::send]
pub async fn handle(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(ctx) => ctx,
        Err(response) => return response,
    };
    let path = uri.path();
    let limit = match path {
        "/api/preferences" | "/api/precious" => 8192,
        "/api/credit-cards" => 16_384,
        "/api/transactions/import" => 1_500_000,
        _ => 2_500_000,
    };
    // Preserve the exact JSON object order in both directions. Parsing the
    // tables as serde_json::Value would reorder keys and change the checksum.
    let raw = if method == Method::GET {
        "{}".to_string()
    } else {
        let Ok(bytes) = to_bytes(body, limit).await else {
            return error_json(StatusCode::PAYLOAD_TOO_LARGE, "Dữ liệu vượt giới hạn.");
        };
        let Ok(raw) = String::from_utf8(bytes.to_vec()) else {
            return error_json(StatusCode::BAD_REQUEST, "Dữ liệu không hợp lệ.");
        };
        raw
    };
    if method == Method::POST && matches!(path, "/api/data/apply" | "/api/data/domains") {
        let now = now_iso();
        let key = format!("maintenance:{}", get_client_ip(&headers));
        match consume_action_rate_limit(&ctx.db, &key, 8, 300, now_sec(), &now).await {
            Ok((true, _)) => {}
            Ok(_) => {
                return error_json(
                    StatusCode::TOO_MANY_REQUESTS,
                    "Vui lòng thử lại sau ít phút.",
                )
            }
            Err(_) => {
                return error_json(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Không kiểm tra được giới hạn.",
                )
            }
        }
        let Ok(input) = serde_json::from_str::<Confirmation>(&raw) else {
            return error_json(StatusCode::BAD_REQUEST, "Xác nhận không hợp lệ.");
        };
        let config = state.env.runtime_env_config();
        let Ok(secrets) =
            resolve_runtime_secrets(&ctx.db, &config, &now, &mut fill_random_bytes).await
        else {
            return error_json(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Không đọc được cấu hình.",
            );
        };
        if !verify_admin_password_input_fast(&input.password, &secrets).await {
            return error_json(StatusCode::FORBIDDEN, "Mật khẩu quản trị không chính xác.");
        }
    }
    let (origin, _) = request_origin(&uri, &headers);
    let Ok(url) = url::Url::parse(&origin) else {
        return error_json(StatusCode::BAD_REQUEST, "Tên miền không hợp lệ.");
    };
    let input = json!({"path":path, "host":url.host_str(), "method":method.as_str(), "raw":raw});
    let Some((status, data)) =
        shared::invoke_json::<Box<RawValue>>(&state.env.raw, "runDataManagement", &input).await
    else {
        return error_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Không xử lý được dữ liệu.",
        );
    };
    if status.is_success() {
        if path == "/api/data/apply" {
            if let Some(cache) = ctx.db.isolate_cache() {
                cache.clear_all();
            }
        } else if path == "/api/transactions/import" {
            ctx.db.invalidate_dashboard();
        }
    }
    json_response(&data, status, &[])
}
