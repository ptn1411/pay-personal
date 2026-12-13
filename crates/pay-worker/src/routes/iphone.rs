//! iPhone Shortcut keys authorize only the review inbox. This module never
//! falls back to an admin cookie, the shared ingest secret or webhook HMAC.
use axum::body::Body;
use axum::extract::Path;
use http::{header, HeaderMap, Method, Response, StatusCode, Uri};
use pay_core::db::{
    consume_action_rate_limit, iphone::{self, CreateDevice, DeviceError, Notification},
};
use serde_json::json;

use crate::d1::D1Executor;
use crate::js_shims::{fill_random_bytes, now_iso, now_sec};
use crate::middleware::{
    error_json, error_json_with_headers, get_client_ip, json_response,
    read_bounded_json_body, require_admin,
};
use crate::router::{AppState, State};

fn failure(error: DeviceError) -> Response<Body> {
    let (status, message) = match error {
        DeviceError::Invalid => (StatusCode::BAD_REQUEST, "Thông tin thiết bị hoặc dữ liệu gửi không hợp lệ."),
        DeviceError::Unauthorized => (StatusCode::UNAUTHORIZED, "Khóa thiết bị không hợp lệ hoặc đã bị thu hồi."),
        DeviceError::Throttled => (StatusCode::TOO_MANY_REQUESTS, "Thiết bị gửi quá nhiều thông báo, vui lòng chờ một phút."),
        DeviceError::NotFound => (StatusCode::NOT_FOUND, "Không tìm thấy thiết bị."),
        DeviceError::Mismatch => (StatusCode::UNPROCESSABLE_ENTITY, "Cần một thông báo tiền vào đúng ngân hàng và số tài khoản."),
        DeviceError::Conflict => (StatusCode::CONFLICT, "Thông báo trùng mã nhưng khác dữ liệu."),
        DeviceError::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "Chưa thể xử lý thông báo iPhone."),
    };
    error_json(status, message)
}

#[worker::send]
pub async fn list(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(response) => return response,
    };
    match iphone::list(&ctx.db, &now_iso()).await {
        Ok(inbox) => json_response(&inbox, StatusCode::OK, &[]),
        Err(error) => failure(error),
    }
}

#[worker::send]
pub async fn create(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(response) => return response,
    };
    let input: CreateDevice = match read_bounded_json_body(&headers, body, 2048).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    match iphone::create(&ctx.db, input, &now_iso(), &mut fill_random_bytes).await {
        Ok((id, key)) => json_response(&json!({"id":id, "key":key}), StatusCode::CREATED, &[]),
        Err(error) => failure(error),
    }
}

#[worker::send]
pub async fn revoke(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(response) => return response,
    };
    match iphone::revoke(&ctx.db, id, &now_iso()).await {
        Ok(()) => json_response(&json!({"ok":true}), StatusCode::OK, &[]),
        Err(error) => failure(error),
    }
}

#[worker::send]
pub async fn observe(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if uri.query().is_some() {
        return error_json(StatusCode::BAD_REQUEST, "Không dùng tham số URL.");
    }
    let mut values = headers.get_all("x-pp-device-key").iter();
    let key = values.next().and_then(|v| v.to_str().ok())
        .filter(|_| values.next().is_none()).unwrap_or("");
    let content_type = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next()).unwrap_or("").trim();
    if !content_type.eq_ignore_ascii_case("application/json") {
        return error_json(StatusCode::UNSUPPORTED_MEDIA_TYPE, "Cần nội dung application/json.");
    }
    let Ok(raw) = state.env.d1() else {
        return failure(DeviceError::Unavailable);
    };
    let db = D1Executor::new(raw);
    let now = now_iso();
    let grant = match iphone::authorize(&db, key, &now).await {
        Ok(grant) => grant,
        Err(DeviceError::Unauthorized) => {
            // A lost/revoked phone must not throttle valid devices behind the same NAT.
            let bucket = format!("iphone:bad:{}", get_client_ip(&headers));
            if let Ok((false, retry)) =
                consume_action_rate_limit(&db, &bucket, 8, 60, now_sec(), &now).await
            {
                return error_json_with_headers(
                    StatusCode::TOO_MANY_REQUESTS, "Quá nhiều yêu cầu không hợp lệ.",
                    &[("Retry-After", &retry.to_string())],
                );
            }
            return failure(DeviceError::Unauthorized);
        }
        Err(error) => return failure(error),
    };
    let input: Notification = match read_bounded_json_body(&headers, body, 24 * 1024).await {
        Ok(value) => value,
        Err(response) => return response,
    };
    match iphone::observe(&db, grant, input, &now).await {
        Ok(status) => json_response(&json!({"status":status}), StatusCode::ACCEPTED, &[]),
        Err(error) => failure(error),
    }
}
