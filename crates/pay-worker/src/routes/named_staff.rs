use axum::{body::Body, response::Response};
use http::{header, HeaderMap, Method, StatusCode, Uri};
use pay_core::db::ensure_schema;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::{ledger_admin::require_admin, shared};
use crate::d1::D1Executor;
use crate::js_shims::now_iso;
use crate::middleware::{
    error_json, get_client_ip, is_same_origin_mutation, json_response, read_bounded_json_body,
    read_cookie, request_origin,
};
use crate::router::{AppState, State};

const COOKIE: &str = "pp_staff_sid";

fn disabled() -> Response<Body> {
    error_json(StatusCode::NOT_FOUND, "Cổng cá nhân chưa bật.")
}

fn unavailable() -> Response<Body> {
    error_json(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Không thể xử lý yêu cầu thu ngân.",
    )
}

async fn payload(
    method: &Method,
    headers: &HeaderMap,
    body: Body,
) -> Result<Value, Response<Body>> {
    if method != Method::POST {
        return Ok(json!({}));
    }
    let mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|h| h.to_str().ok())
        .and_then(|s| s.split(';').next());
    if !mime.is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json")) {
        return Err(error_json(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Yêu cầu JSON.",
        ));
    }
    read_bounded_json_body::<Map<String, Value>>(headers, body, 8192)
        .await
        .map(Value::Object)
}

#[worker::send]
pub async fn admin(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if let Err(response) = require_admin(&state, &method, &uri, &headers).await {
        return response;
    }
    if !state.env.named_staff_enabled() {
        return disabled();
    }
    let body = match payload(&method, &headers, body).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    let input = json!({"path":uri.path(), "method":method.as_str(), "body":body});
    match shared::invoke(&state.env.raw, "runStaffAdmin", &input).await {
        Some((status, data)) => json_response(&data, status, &[]),
        None => unavailable(),
    }
}

// Keep the session secret strictly out of the response JSON.
#[derive(Deserialize)]
struct StaffReply {
    data: Value,
    cookie: Option<String>,
}

#[worker::send]
pub async fn session(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if !state.env.named_staff_enabled() {
        return disabled();
    }
    let (origin, secure) = request_origin(&uri, &headers);
    if !is_same_origin_mutation(&method, &headers, &origin) {
        return error_json(StatusCode::FORBIDDEN, "Yêu cầu khác nguồn.");
    }
    let body = match payload(&method, &headers, body).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    let Ok(raw) = state.env.d1() else {
        return unavailable();
    };
    if ensure_schema(&D1Executor::new(raw), &now_iso())
        .await
        .is_err()
    {
        return unavailable();
    }
    let before = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .find(|(name, _)| name == "before")
        .map(|(_, value)| value.into_owned());
    let input = json!({
        "method": method.as_str(), "path":uri.path(), "body":body, "before":before,
        "token":read_cookie(&headers, COOKIE), "ip":get_client_ip(&headers),
    });
    let Some((status, reply)) =
        shared::invoke_json::<StaffReply>(&state.env.raw, "runNamedStaff", &input).await
    else {
        return unavailable();
    };
    let Some(value) = reply.cookie else {
        return json_response(&reply.data, status, &[]);
    };
    let ttl = if value.is_empty() {
        0
    } else if reply.data["must_change"] == true {
        900
    } else {
        43200
    };
    let suffix = if secure { "; Secure" } else { "" };
    let cookie = format!(
        "{COOKIE}={value}; Path=/api/staff; HttpOnly; SameSite=Strict; Max-Age={ttl}{suffix}"
    );
    json_response(&reply.data, status, &[("Set-Cookie", &cookie)])
}
