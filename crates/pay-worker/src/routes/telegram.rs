use axum::body::Body;
use axum::response::Response;
use http::{HeaderMap, Method, StatusCode, Uri};
use js_sys::{futures::JsFuture, Function, Promise, Reflect};
use serde_json::{json, Value};
use wasm_bindgen::JsCast;

use super::ledger_admin::require_admin;
use crate::middleware::{error_json, json_response, read_bounded_json_body, request_origin};
use crate::router::{AppState, State};

#[worker::send]
pub async fn handle(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if uri.path() != "/api/telegram/webhook" {
        if let Err(response) = require_admin(&state, &method, &uri, &headers).await {
            return response;
        }
    }
    let body = if method == Method::POST {
        match read_bounded_json_body::<serde_json::Map<String, Value>>(&headers, body, 65536).await
        {
            Ok(data) => Value::Object(data),
            Err(response) => return response,
        }
    } else {
        json!({})
    };
    let input = json!({
        "origin": request_origin(&uri, &headers).0,
        "path": uri.path(),
        "secret": headers.get("x-telegram-bot-api-secret-token").and_then(|s| s.to_str().ok()),
        "body": body
    });
    let result = invoke(&state.env.raw, &input).await;
    if uri.path() == "/api/telegram/webhook" && matches!(result, Some((StatusCode::OK, _))) {
        use pay_core::db::DbExecutor;
        if let Ok(db) = state.env.d1() {
            crate::d1::D1Executor::new(db).invalidate_dashboard();
        }
    }
    match result {
        Some((status, data)) => json_response(&data, status, &[]),
        None => error_json(StatusCode::INTERNAL_SERVER_ERROR, "Telegram unavailable"),
    }
}

pub(crate) async fn invoke(env: &worker::Env, input: &Value) -> Option<(StatusCode, Value)> {
    let callback = Reflect::get(env.as_ref(), &"runTelegram".into())
        .ok()?
        .dyn_into::<Function>()
        .ok()?;
    let promise = callback
        .call1(&wasm_bindgen::JsValue::NULL, &input.to_string().into())
        .ok()?
        .dyn_into::<Promise>()
        .ok()?;
    let output = JsFuture::from(promise).await.ok()?.as_string()?;
    let (code, data): (u16, Value) = serde_json::from_str(&output).ok()?;
    Some((StatusCode::from_u16(code).ok()?, data))
}
