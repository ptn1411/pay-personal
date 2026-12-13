use axum::{body::Body, response::Response};
use http::{header, HeaderMap, Method, StatusCode, Uri};
use pay_core::db::DbExecutor;
use serde_json::{json, Map, Value};

use super::{ledger_admin::require_admin, shared::invoke};
use crate::middleware::{
    apply_security_headers, error_json, json_response, read_bounded_json_body,
};
use crate::router::{AppState, State};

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
        Err(r) => return r,
    };
    let body = if matches!(method, Method::POST | Method::PUT | Method::PATCH) {
        match read_bounded_json_body::<Map<String, Value>>(&headers, body, 65536).await {
            Ok(data) => Value::Object(data),
            Err(r) => return r,
        }
    } else {
        json!({})
    };
    let input = json!({
        "path": uri.path(),
        "query": uri.query().unwrap_or_default(),
        "method": method.as_str(),
        "body": body,
    });
    let binding = if matches!(uri.path(), "/api/transactions" | "/api/known-accounts") {
        "runManualLedger"
    } else if matches!(uri.path(), "/api/closeout" | "/api/closeout/export.csv") {
        "runCloseout"
    } else if uri.path().starts_with("/api/debts") {
        "runDebts"
    } else if uri.path().starts_with("/api/inbound-events") {
        "runMailbox"
    } else {
        "runTags"
    };
    let Some((status, data)) = invoke(&state.env.raw, binding, &input).await else {
        return error_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Không thể xử lý yêu cầu",
        );
    };
    if status.is_success() && method != Method::GET {
        ctx.db.invalidate_dashboard();
    }
    if let Value::String(csv) = data {
        let mut response = Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "text/csv; charset=utf-8")
            .header(
                header::CONTENT_DISPOSITION,
                if binding == "runCloseout" {
                    "attachment; filename=\"closeout.csv\""
                } else {
                    "attachment; filename=\"debts.csv\""
                },
            )
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::from(csv))
            .unwrap();
        apply_security_headers(response.headers_mut());
        return response;
    }
    json_response(&data, status, &[])
}
