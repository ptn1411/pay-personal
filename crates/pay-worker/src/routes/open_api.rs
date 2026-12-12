use axum::body::{to_bytes, Body};
use axum::extract::{Path, Query};
use http::{header, HeaderMap, HeaderName, HeaderValue, Method, Response, StatusCode, Uri};
use pay_core::banks::find_bank;
use pay_core::crypto::sha256_hex;
use pay_core::db::{
    cancel_payment_link, create_open_api_key, create_payment_link, delete_open_api_key,
    get_open_api_key_record, get_open_api_payment_link_by_slug_or_order, get_transaction_detail,
    list_bank_accounts, list_open_api_key_records, query_open_api_payment_links,
    query_open_api_transactions, update_open_api_key, CreatePaymentLinkInput,
};
use pay_core::open_api::{
    build_open_api_v1_spec, compute_effective_payment_link_status, format_stored_open_api_event_row,
    is_link_visible_to_key, is_tx_visible_to_key, matches_if_none_match, to_open_api_bank_account,
    to_open_api_payment_link, to_open_api_transaction, MAX_OPEN_API_JSON_BYTES,
    MAX_PAYMENT_LINK_AMOUNT, MAX_PAYMENT_LINK_EXPIRES_MINUTES, OPEN_API_SCOPES,
};
use pay_core::types::{
    OpenApiBankAccount, OpenApiErrorResponse, OpenApiEventEnvelope, OpenApiKeysMeta,
    OpenApiScope, OpenApiTransaction, PaymentLinkStatus, TransactionDirection, TransactionRecord,
};
use pay_core::vietqr::normalize_account_number;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use worker::{Headers, Request, RequestInit};

use crate::d1::D1Executor;
use crate::http_dispatch::{broadcast_realtime_payment_link, schedule_realtime_wakeup};
use crate::js_shims::{fill_random_bytes, now_iso, now_ms, now_sec};
use crate::middleware::{
    apply_security_headers, error_json, get_client_ip, json_response, read_bounded_json_body,
    request_origin, require_admin,
};
use crate::open_api_cache::{
    authenticate_open_api_key, invalidate_open_api_cache, OpenApiAuthResult,
};
use crate::router::{AppState, State};

fn attach_cors_and_security(
    headers: &mut HeaderMap,
    cors_origin: Option<&str>,
    extra: &[(&str, &str)],
) {
    apply_security_headers(headers);
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    if let Some(origin) = cors_origin {
        if let Ok(hv) = HeaderValue::from_str(origin) {
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, hv);
            headers.insert(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                HeaderValue::from_static("ETag, Retry-After, X-RateLimit-Remaining"),
            );
        }
    }
    for (k, v) in extra {
        if let (Ok(name), Ok(val)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            headers.insert(name, val);
        }
    }
}

fn v1_json_string(
    body_str: String,
    status: StatusCode,
    cors_origin: Option<&str>,
    cache_control: &str,
    extra: &[(&str, &str)],
) -> Response<Body> {
    let mut res = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, cache_control)
        .body(Body::from(body_str))
        .unwrap();
    attach_cors_and_security(res.headers_mut(), cors_origin, extra);
    res
}

fn v1_json<T: Serialize>(
    data: &T,
    status: StatusCode,
    cors_origin: Option<&str>,
    extra: &[(&str, &str)],
) -> Response<Body> {
    let body_str = serde_json::to_string(data).unwrap_or_else(|_| "{}".to_string());
    v1_json_string(body_str, status, cors_origin, "no-store", extra)
}

fn v1_auth_error_response(
    status: u16,
    body: &OpenApiErrorResponse,
    retry_after: Option<i64>,
    cors_origin: Option<&str>,
) -> Response<Body> {
    let st = StatusCode::from_u16(status).unwrap_or(StatusCode::UNAUTHORIZED);
    if let Some(ra) = retry_after {
        let ra_str = ra.to_string();
        v1_json(
            body,
            st,
            cors_origin,
            &[("Retry-After", ra_str.as_str())],
        )
    } else {
        v1_json(body, st, cors_origin, &[])
    }
}

fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    headers
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("websocket"))
}

async fn hub_fetch_json(
    state: &AppState,
    path: &str,
    method: worker::Method,
    body_json: Option<&str>,
) -> Option<Value> {
    let ns = state.env.raw.durable_object("REALTIME_HUB").ok()?;
    let stub = ns.get_by_name("default").ok()?;
    let mut init = RequestInit::new();
    init.with_method(method);
    if let Some(b) = body_json {
        let hdrs = Headers::new();
        let _ = hdrs.set("Content-Type", "application/json");
        init.with_headers(hdrs);
        init.with_body(Some(wasm_bindgen::JsValue::from_str(b)));
    }
    let req = Request::new_with_init(&format!("https://realtime-hub.internal{path}"), &init).ok()?;
    let mut res = stub.fetch_with_request(req).await.ok()?;
    if res.status_code() >= 400 {
        return None;
    }
    res.json::<Value>().await.ok()
}

pub async fn options_open_api_v1_cors() -> Response<Body> {
    let mut res = Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            "GET, POST, OPTIONS",
        )
        .header(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "Authorization, X-Api-Key, Content-Type, If-None-Match",
        )
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "ETag, Retry-After, X-RateLimit-Remaining",
        )
        .header(header::ACCESS_CONTROL_MAX_AGE, "86400")
        .header(header::VARY, "Origin")
        .body(Body::empty())
        .unwrap();
    apply_security_headers(res.headers_mut());
    res
}

#[worker::send]
pub async fn get_open_api_v1_spec(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let (origin, _) = request_origin(&uri, &headers);
    let app_title = state.env.app_title();
    let spec = build_open_api_v1_spec(&origin, &app_title);
    let body_str = serde_json::to_string(&spec).unwrap_or_else(|_| "{}".to_string());
    let etag_hash = sha256_hex(&body_str);
    let etag = format!("\"spec-{}\"", &etag_hash[..20]);

    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    if matches_if_none_match(if_none_match, &etag) {
        let mut res = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "ETag")
            .header(header::CACHE_CONTROL, "public, max-age=3600")
            .header(header::ETAG, &etag)
            .body(Body::empty())
            .unwrap();
        apply_security_headers(res.headers_mut());
        return res;
    }

    let mut res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "ETag")
        .header(header::CACHE_CONTROL, "public, max-age=3600")
        .header(header::ETAG, &etag)
        .body(Body::from(body_str))
        .unwrap();
    apply_security_headers(res.headers_mut());
    res
}

#[worker::send]
pub async fn get_open_api_stream(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(&uri, &headers);
    let ip = get_client_ip(&headers);
    let ms = now_ms();
    let iso = now_iso();
    let sec = now_sec();

    let (key, cors_origin, used_subprotocol) = match authenticate_open_api_key(
        &db,
        &headers,
        &uri,
        &origin,
        &ip,
        true,
        &[
            OpenApiScope::EventsStream,
            OpenApiScope::TransactionsRead,
            OpenApiScope::LinksRead,
        ],
        ms,
        &iso,
        sec,
    )
    .await
    {
        OpenApiAuthResult::Ok {
            key,
            cors_origin,
            used_subprotocol,
            ..
        } => (key, cors_origin, used_subprotocol),
        OpenApiAuthResult::Err {
            status,
            body,
            retry_after,
            cors_origin,
        } => return v1_auth_error_response(status, &body, retry_after, cors_origin.as_deref()),
    };

    if !is_websocket_upgrade(&headers) {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Expected Upgrade: websocket".to_string(),
                code: "UPGRADE_REQUIRED".to_string(),
                status: 426,
                retry_after: None,
            },
            StatusCode::UPGRADE_REQUIRED,
            cors_origin.as_deref(),
            &[],
        );
    }

    let Ok(ns) = state.env.raw.durable_object("REALTIME_HUB") else {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Chưa gắn Durable Object REALTIME_HUB trong cấu hình Worker".to_string(),
                code: "SERVICE_UNAVAILABLE".to_string(),
                status: 503,
                retry_after: None,
            },
            StatusCode::SERVICE_UNAVAILABLE,
            cors_origin.as_deref(),
            &[],
        );
    };
    let Ok(stub) = ns.get_by_name("default") else {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Không thể kết nối Realtime Hub".to_string(),
                code: "SERVICE_UNAVAILABLE".to_string(),
                status: 503,
                retry_after: None,
            },
            StatusCode::SERVICE_UNAVAILABLE,
            cors_origin.as_deref(),
            &[],
        );
    };

    let internal_auth = json!({
        "key_id": key.id,
        "key_name": key.name,
        "scopes": key.scopes.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
        "allowed_banks": key.allowed_banks,
        "order_prefixes": key.order_prefixes,
        "allow_sensitive": key.allow_sensitive,
        "subprotocol": if used_subprotocol { Some("pay-v1") } else { None },
    });
    let auth_json = internal_auth.to_string();

    let ws_headers = Headers::new();
    let _ = ws_headers.set("Upgrade", "websocket");
    let _ = ws_headers.set("Connection", "Upgrade");
    let _ = ws_headers.set("X-Internal-Hub-Auth", &auth_json);
    if let Some(proto) = headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
    {
        let _ = ws_headers.set("Sec-WebSocket-Protocol", proto);
    }

    let since_qs = q
        .get("since_id")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|&n| n >= 0)
        .map(|n| format!("&since_id={n}"))
        .unwrap_or_default();
    let hub_url = format!("https://realtime-hub.internal/ws?role=apikey{since_qs}");

    let mut init = RequestInit::new();
    init.with_method(worker::Method::Get);
    init.with_headers(ws_headers);
    let Ok(do_req) = Request::new_with_init(&hub_url, &init) else {
        return error_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Không thể khởi tạo yêu cầu WebSocket",
        );
    };
    match stub.fetch_with_request(do_req).await {
        Ok(do_res) => do_res.into(),
        Err(_) => error_json(
            StatusCode::BAD_GATEWAY,
            "Không thể kết nối tới Realtime Hub",
        ),
    }
}

#[worker::send]
pub async fn get_open_api_events(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(&uri, &headers);
    let ip = get_client_ip(&headers);

    let (key, cors_origin, rate_remaining) = match authenticate_open_api_key(
        &db,
        &headers,
        &uri,
        &origin,
        &ip,
        false,
        &[
            OpenApiScope::EventsStream,
            OpenApiScope::TransactionsRead,
            OpenApiScope::LinksRead,
        ],
        now_ms(),
        &now_iso(),
        now_sec(),
    )
    .await
    {
        OpenApiAuthResult::Ok {
            key,
            cors_origin,
            rate_remaining,
            ..
        } => (key, cors_origin, rate_remaining),
        OpenApiAuthResult::Err {
            status,
            body,
            retry_after,
            cors_origin,
        } => return v1_auth_error_response(status, &body, retry_after, cors_origin.as_deref()),
    };

    let since_id = q
        .get("since_id")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);
    let limit = q
        .get("limit")
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(50)
        .clamp(1, 100);

    let hub_val = hub_fetch_json(
        &state,
        &format!("/_internal/openapi-events?since_id={since_id}&limit=100"),
        worker::Method::Get,
        None,
    )
    .await
    .unwrap_or_else(|| json!({ "rows": [], "latest_event_id": 0, "min_event_id": 0 }));

    let latest_event_id = hub_val
        .get("latest_event_id")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let min_event_id = hub_val
        .get("min_event_id")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let missed_events = since_id > 0 && min_event_id > 0 && min_event_id > since_id + 1;

    let filter = key.filter_config();
    let mut filtered = Vec::new();
    if let Some(rows) = hub_val.get("rows").and_then(Value::as_array) {
        for r in rows {
            let id = r.get("id").and_then(Value::as_i64).unwrap_or(0);
            let event_type = r.get("event_type").and_then(Value::as_str).unwrap_or("");
            let payload_str = r.get("payload").and_then(Value::as_str).unwrap_or("{}");
            let created_at = r.get("created_at").and_then(Value::as_str).unwrap_or("");
            if let Some(env) =
                format_stored_open_api_event_row(id, event_type, payload_str, created_at, &filter)
            {
                filtered.push(env);
                if filtered.len() >= limit {
                    break;
                }
            }
        }
    }

    let body_str = serde_json::to_string(&json!({
        "data": filtered,
        "meta": {
            "latest_event_id": latest_event_id,
            "min_event_id": min_event_id,
            "missed_events": missed_events,
            "count": filtered.len(),
        }
    }))
    .unwrap_or_else(|_| "{}".to_string());

    let etag = format!("\"events-{}\"", &sha256_hex(&body_str)[..24]);
    let rem_str = rate_remaining.to_string();
    let extra = [
        ("ETag", etag.as_str()),
        ("X-RateLimit-Remaining", rem_str.as_str()),
    ];
    if matches_if_none_match(
        headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()),
        &etag,
    ) {
        let mut res = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::CACHE_CONTROL, "private, no-cache")
            .body(Body::empty())
            .unwrap();
        attach_cors_and_security(res.headers_mut(), cors_origin.as_deref(), &extra);
        return res;
    }

    v1_json_string(
        body_str,
        StatusCode::OK,
        cors_origin.as_deref(),
        "private, no-cache",
        &extra,
    )
}

#[worker::send]
pub async fn get_open_api_transactions(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(&uri, &headers);
    let ip = get_client_ip(&headers);
    let iso = now_iso();

    let (key, cors_origin, rate_remaining) = match authenticate_open_api_key(
        &db,
        &headers,
        &uri,
        &origin,
        &ip,
        false,
        &[OpenApiScope::TransactionsRead],
        now_ms(),
        &iso,
        now_sec(),
    )
    .await
    {
        OpenApiAuthResult::Ok {
            key,
            cors_origin,
            rate_remaining,
            ..
        } => (key, cors_origin, rate_remaining),
        OpenApiAuthResult::Err {
            status,
            body,
            retry_after,
            cors_origin,
        } => return v1_auth_error_response(status, &body, retry_after, cors_origin.as_deref()),
    };

    let since_id = q
        .get("since_id")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);
    let limit = q
        .get("limit")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(50)
        .clamp(1, 100);
    let bank_code_param = q.get("bank_code").map(|s| s.as_str());
    let order_code_param = q.get("order_code").map(|s| s.as_str());
    let type_param = q.get("type").map(|s| s.as_str());

    let txs = match query_open_api_transactions(
        &db,
        &key.filter_config(),
        since_id,
        bank_code_param,
        order_code_param,
        type_param,
        limit,
        &iso,
    )
    .await
    {
        Ok(list) => list,
        Err(e) => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: e.0,
                    code: "INTERNAL_ERROR".to_string(),
                    status: 500,
                    retry_after: None,
                },
                StatusCode::INTERNAL_SERVER_ERROR,
                cors_origin.as_deref(),
                &[],
            );
        }
    };

    let dtos: Vec<OpenApiTransaction> = txs
        .iter()
        .map(|t| to_open_api_transaction(t, key.allow_sensitive))
        .collect();
    let latest_id = dtos.iter().map(|t| t.id).max().unwrap_or(since_id);
    let body_str = serde_json::to_string(&json!({
        "data": dtos,
        "meta": {
            "count": dtos.len(),
            "latest_id": latest_id,
        }
    }))
    .unwrap_or_else(|_| "{}".to_string());

    let etag = format!("\"txs-{}\"", &sha256_hex(&body_str)[..24]);
    let rem_str = rate_remaining.to_string();
    let extra = [
        ("ETag", etag.as_str()),
        ("X-RateLimit-Remaining", rem_str.as_str()),
    ];
    if matches_if_none_match(
        headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()),
        &etag,
    ) {
        let mut res = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::CACHE_CONTROL, "private, no-cache")
            .body(Body::empty())
            .unwrap();
        attach_cors_and_security(res.headers_mut(), cors_origin.as_deref(), &extra);
        return res;
    }

    v1_json_string(
        body_str,
        StatusCode::OK,
        cors_origin.as_deref(),
        "private, no-cache",
        &extra,
    )
}

#[worker::send]
pub async fn get_open_api_transaction_detail(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Path(id_raw): Path<String>,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(&uri, &headers);
    let ip = get_client_ip(&headers);
    let iso = now_iso();

    let (key, cors_origin, rate_remaining) = match authenticate_open_api_key(
        &db,
        &headers,
        &uri,
        &origin,
        &ip,
        false,
        &[OpenApiScope::TransactionsRead],
        now_ms(),
        &iso,
        now_sec(),
    )
    .await
    {
        OpenApiAuthResult::Ok {
            key,
            cors_origin,
            rate_remaining,
            ..
        } => (key, cors_origin, rate_remaining),
        OpenApiAuthResult::Err {
            status,
            body,
            retry_after,
            cors_origin,
        } => return v1_auth_error_response(status, &body, retry_after, cors_origin.as_deref()),
    };

    let rem_str = rate_remaining.to_string();
    let rem_hdr = [("X-RateLimit-Remaining", rem_str.as_str())];

    let Ok(id) = id_raw.trim().parse::<i64>() else {
        return v1_json(
            &OpenApiErrorResponse {
                error: "ID giao dịch không hợp lệ".to_string(),
                code: "BAD_REQUEST".to_string(),
                status: 400,
                retry_after: None,
            },
            StatusCode::BAD_REQUEST,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    };
    if id <= 0 {
        return v1_json(
            &OpenApiErrorResponse {
                error: "ID giao dịch không hợp lệ".to_string(),
                code: "BAD_REQUEST".to_string(),
                status: 400,
                retry_after: None,
            },
            StatusCode::BAD_REQUEST,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    }

    let detail = match get_transaction_detail(&db, id, &iso).await {
        Ok(d) => d,
        Err(e) => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: e.0,
                    code: "INTERNAL_ERROR".to_string(),
                    status: 500,
                    retry_after: None,
                },
                StatusCode::INTERNAL_SERVER_ERROR,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
    };

    let Some(tx) = detail else {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Không tìm thấy giao dịch".to_string(),
                code: "NOT_FOUND".to_string(),
                status: 404,
                retry_after: None,
            },
            StatusCode::NOT_FOUND,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    };

    if !is_tx_visible_to_key(&tx, &key.filter_config()) {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Không tìm thấy giao dịch".to_string(),
                code: "NOT_FOUND".to_string(),
                status: 404,
                retry_after: None,
            },
            StatusCode::NOT_FOUND,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    }

    v1_json(
        &json!({ "data": to_open_api_transaction(&tx, key.allow_sensitive) }),
        StatusCode::OK,
        cors_origin.as_deref(),
        &rem_hdr,
    )
}

#[worker::send]
pub async fn get_open_api_bank_accounts(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(&uri, &headers);
    let ip = get_client_ip(&headers);
    let iso = now_iso();

    let (key, cors_origin, rate_remaining) = match authenticate_open_api_key(
        &db,
        &headers,
        &uri,
        &origin,
        &ip,
        false,
        &[OpenApiScope::TransactionsRead, OpenApiScope::LinksRead],
        now_ms(),
        &iso,
        now_sec(),
    )
    .await
    {
        OpenApiAuthResult::Ok {
            key,
            cors_origin,
            rate_remaining,
            ..
        } => (key, cors_origin, rate_remaining),
        OpenApiAuthResult::Err {
            status,
            body,
            retry_after,
            cors_origin,
        } => return v1_auth_error_response(status, &body, retry_after, cors_origin.as_deref()),
    };

    let accounts = match list_bank_accounts(&db, &iso).await {
        Ok(list) => list,
        Err(e) => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: e.0,
                    code: "INTERNAL_ERROR".to_string(),
                    status: 500,
                    retry_after: None,
                },
                StatusCode::INTERNAL_SERVER_ERROR,
                cors_origin.as_deref(),
                &[],
            );
        }
    };

    let filtered: Vec<OpenApiBankAccount> = accounts
        .iter()
        .filter(|a| {
            key.allowed_banks.is_empty()
                || key
                    .allowed_banks
                    .iter()
                    .any(|b| b.eq_ignore_ascii_case(a.bank_code.trim()))
        })
        .map(|a| to_open_api_bank_account(a, &origin))
        .collect();

    let rem_str = rate_remaining.to_string();
    v1_json(
        &json!({ "data": filtered }),
        StatusCode::OK,
        cors_origin.as_deref(),
        &[("X-RateLimit-Remaining", rem_str.as_str())],
    )
}

#[worker::send]
pub async fn get_open_api_payment_links(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(&uri, &headers);
    let ip = get_client_ip(&headers);
    let iso = now_iso();

    let (key, cors_origin, rate_remaining) = match authenticate_open_api_key(
        &db,
        &headers,
        &uri,
        &origin,
        &ip,
        false,
        &[OpenApiScope::LinksRead],
        now_ms(),
        &iso,
        now_sec(),
    )
    .await
    {
        OpenApiAuthResult::Ok {
            key,
            cors_origin,
            rate_remaining,
            ..
        } => (key, cors_origin, rate_remaining),
        OpenApiAuthResult::Err {
            status,
            body,
            retry_after,
            cors_origin,
        } => return v1_auth_error_response(status, &body, retry_after, cors_origin.as_deref()),
    };

    let status_param = q.get("status").map(|s| s.as_str());
    let limit = q
        .get("limit")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(50)
        .clamp(1, 100);

    let links = match query_open_api_payment_links(
        &db,
        &key.filter_config(),
        status_param,
        limit,
        &iso,
    )
    .await
    {
        Ok(list) => list,
        Err(e) => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: e.0,
                    code: "INTERNAL_ERROR".to_string(),
                    status: 500,
                    retry_after: None,
                },
                StatusCode::INTERNAL_SERVER_ERROR,
                cors_origin.as_deref(),
                &[],
            );
        }
    };

    let dtos: Vec<_> = links
        .iter()
        .map(|l| to_open_api_payment_link(l, &origin, &iso))
        .collect();
    let rem_str = rate_remaining.to_string();
    v1_json(
        &json!({
            "data": dtos,
            "meta": { "count": dtos.len() },
        }),
        StatusCode::OK,
        cors_origin.as_deref(),
        &[("X-RateLimit-Remaining", rem_str.as_str())],
    )
}

#[worker::send]
pub async fn post_open_api_payment_links(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(&uri, &headers);
    let ip = get_client_ip(&headers);
    let ms = now_ms();
    let iso = now_iso();

    let (key, cors_origin, rate_remaining) = match authenticate_open_api_key(
        &db,
        &headers,
        &uri,
        &origin,
        &ip,
        false,
        &[OpenApiScope::LinksWrite],
        ms,
        &iso,
        now_sec(),
    )
    .await
    {
        OpenApiAuthResult::Ok {
            key,
            cors_origin,
            rate_remaining,
            ..
        } => (key, cors_origin, rate_remaining),
        OpenApiAuthResult::Err {
            status,
            body,
            retry_after,
            cors_origin,
        } => return v1_auth_error_response(status, &body, retry_after, cors_origin.as_deref()),
    };

    let rem_str = rate_remaining.to_string();
    let rem_hdr = [("X-RateLimit-Remaining", rem_str.as_str())];

    if let Some(cl) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
    {
        if cl > MAX_OPEN_API_JSON_BYTES {
            return v1_json(
                &OpenApiErrorResponse {
                    error: "Payload vượt quá giới hạn 16KB".to_string(),
                    code: "PAYLOAD_TOO_LARGE".to_string(),
                    status: 413,
                    retry_after: None,
                },
                StatusCode::PAYLOAD_TOO_LARGE,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
    }

    let Ok(raw_bytes) = to_bytes(body, MAX_OPEN_API_JSON_BYTES).await else {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Payload vượt quá giới hạn 16KB".to_string(),
                code: "PAYLOAD_TOO_LARGE".to_string(),
                status: 413,
                retry_after: None,
            },
            StatusCode::PAYLOAD_TOO_LARGE,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    };

    let parsed: Value = match serde_json::from_slice(&raw_bytes) {
        Ok(v) => v,
        Err(_) => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: "Payload JSON không hợp lệ".to_string(),
                    code: "BAD_REQUEST".to_string(),
                    status: 400,
                    retry_after: None,
                },
                StatusCode::BAD_REQUEST,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
    };
    let Some(obj) = parsed.as_object() else {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Payload JSON phải là object".to_string(),
                code: "BAD_REQUEST".to_string(),
                status: 400,
                retry_after: None,
            },
            StatusCode::BAD_REQUEST,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    };

    let exp_raw = obj
        .get("expected_amount")
        .or_else(|| obj.get("amount"))
        .and_then(Value::as_f64)
        .filter(|f| f.is_finite())
        .unwrap_or(-1.0);
    if exp_raw <= 0.0 || exp_raw.round() < 1.0 || exp_raw > MAX_PAYMENT_LINK_AMOUNT as f64 {
        return v1_json(
            &OpenApiErrorResponse {
                error: format!("expected_amount phải từ 1 đến {MAX_PAYMENT_LINK_AMOUNT} VND"),
                code: "VALIDATION_ERROR".to_string(),
                status: 400,
                retry_after: None,
            },
            StatusCode::BAD_REQUEST,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    }
    let expected_amount = exp_raw.round() as i64;

    let discount_raw = obj
        .get("discount")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    if !discount_raw.is_finite() || discount_raw < 0.0 || discount_raw > expected_amount as f64 {
        return v1_json(
            &OpenApiErrorResponse {
                error: "discount phải từ 0 đến expected_amount".to_string(),
                code: "VALIDATION_ERROR".to_string(),
                status: 400,
                retry_after: None,
            },
            StatusCode::BAD_REQUEST,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    }
    let discount = discount_raw.round() as i64;

    let expires_minutes = match obj.get("expires_in_minutes") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.trim().is_empty() => None,
        Some(v) => {
            let num = v.as_f64().filter(|f| f.is_finite()).unwrap_or(-1.0);
            if num.fract() != 0.0 || num < 1.0 || num > MAX_PAYMENT_LINK_EXPIRES_MINUTES as f64 {
                return v1_json(
                    &OpenApiErrorResponse {
                        error: format!("expires_in_minutes phải là số nguyên từ 1 đến {MAX_PAYMENT_LINK_EXPIRES_MINUTES}"),
                        code: "VALIDATION_ERROR".to_string(),
                        status: 400,
                        retry_after: None,
                    },
                    StatusCode::BAD_REQUEST,
                    cors_origin.as_deref(),
                    &rem_hdr,
                );
            }
            Some(num as i64)
        }
    };

    let safe_title: String = obj
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .chars()
        .take(160)
        .collect();
    let safe_customer: Option<String> = obj
        .get("customer_name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(120).collect());

    let all_accounts = match list_bank_accounts(&db, &iso).await {
        Ok(list) => list,
        Err(e) => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: e.0,
                    code: "INTERNAL_ERROR".to_string(),
                    status: 500,
                    retry_after: None,
                },
                StatusCode::INTERNAL_SERVER_ERROR,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
    };
    let allowed_accounts: Vec<_> = if key.allowed_banks.is_empty() {
        all_accounts
    } else {
        all_accounts
            .into_iter()
            .filter(|a| {
                key.allowed_banks
                    .iter()
                    .any(|b| b.eq_ignore_ascii_case(a.bank_code.trim()))
            })
            .collect()
    };
    if allowed_accounts.is_empty() {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Không có tài khoản ngân hàng nào khớp phạm vi của API Key".to_string(),
                code: "BANK_FORBIDDEN".to_string(),
                status: 403,
                retry_after: None,
            },
            StatusCode::FORBIDDEN,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    }

    let req_bank_code = obj
        .get("bank_code")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_uppercase())
        .unwrap_or_default();
    let req_acc_num =
        normalize_account_number(obj.get("account_number").and_then(Value::as_str));

    if !req_bank_code.is_empty() && !key.allowed_banks.is_empty() {
        let canonical = find_bank(Some(&req_bank_code))
            .map(|b| b.code.to_ascii_uppercase())
            .unwrap_or_else(|| req_bank_code.clone());
        if !key
            .allowed_banks
            .iter()
            .any(|b| b.eq_ignore_ascii_case(&canonical))
        {
            return v1_json(
                &OpenApiErrorResponse {
                    error: format!("Ngân hàng {canonical} không nằm trong danh sách cho phép của API Key"),
                    code: "BANK_FORBIDDEN".to_string(),
                    status: 403,
                    retry_after: None,
                },
                StatusCode::FORBIDDEN,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
    }

    let chosen_account = if !req_bank_code.is_empty() || !req_acc_num.is_empty() {
        let canonical_req = if !req_bank_code.is_empty() {
            find_bank(Some(&req_bank_code))
                .map(|b| b.code.to_ascii_uppercase())
                .unwrap_or_else(|| req_bank_code.clone())
        } else {
            String::new()
        };
        let Some(matched) = allowed_accounts.iter().find(|a| {
            let bank_match =
                canonical_req.is_empty() || a.bank_code.trim().eq_ignore_ascii_case(&canonical_req);
            let acc_match = req_acc_num.is_empty()
                || normalize_account_number(Some(&a.account_number)) == req_acc_num;
            bank_match && acc_match
        }) else {
            return v1_json(
                &OpenApiErrorResponse {
                    error: "Tài khoản ngân hàng không tồn tại trong danh sách nhận tiền của shop"
                        .to_string(),
                    code: "INVALID_BANK_ACCOUNT".to_string(),
                    status: 400,
                    retry_after: None,
                },
                StatusCode::BAD_REQUEST,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        };
        matched.clone()
    } else {
        allowed_accounts
            .iter()
            .find(|a| a.is_default)
            .cloned()
            .unwrap_or_else(|| allowed_accounts[0].clone())
    };

    let order_code = if let Some(raw_oc) = obj
        .get("order_code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let clean: String = raw_oc
            .to_ascii_uppercase()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if clean.is_empty() || clean.len() > 40 {
            return v1_json(
                &OpenApiErrorResponse {
                    error: "order_code không hợp lệ (1-40 ký tự A-Z, 0-9, _, -)".to_string(),
                    code: "VALIDATION_ERROR".to_string(),
                    status: 400,
                    retry_after: None,
                },
                StatusCode::BAD_REQUEST,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
        if !key.order_prefixes.is_empty()
            && !key
                .order_prefixes
                .iter()
                .any(|p| clean.starts_with(&p.to_ascii_uppercase()))
        {
            return v1_json(
                &OpenApiErrorResponse {
                    error: format!(
                        "order_code phải bắt đầu bằng một trong các tiền tố được phép: {}",
                        key.order_prefixes.join(", ")
                    ),
                    code: "ORDER_PREFIX_FORBIDDEN".to_string(),
                    status: 403,
                    retry_after: None,
                },
                StatusCode::FORBIDDEN,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
        clean
    } else {
        let mut rng_buf = [0u8; 3];
        fill_random_bytes(&mut rng_buf);
        let num = ((u32::from(rng_buf[0]) << 16)
            | (u32::from(rng_buf[1]) << 8)
            | u32::from(rng_buf[2]))
            % 900_000
            + 100_000;
        let prefix = key
            .order_prefixes
            .first()
            .map(|p| p.to_ascii_uppercase())
            .unwrap_or_else(|| "PAY".to_string());
        format!("{prefix}{num}")
    };

    match create_payment_link(
        &db,
        CreatePaymentLinkInput {
            title: safe_title,
            order_code: Some(order_code),
            customer_name: safe_customer,
            expected_amount: Some(expected_amount),
            discount: Some(discount),
            items: Vec::new(),
            bank_code: chosen_account.bank_code,
            account_number: chosen_account.account_number,
            account_holder: chosen_account.account_holder,
            expires_in_minutes: expires_minutes,
        },
        ms,
        &mut fill_random_bytes,
    )
    .await
    {
        Ok(created) => {
            if let Some(ref exp_iso) = created.expires_at {
                if let Some(exp_ms) = pay_core::db::parse_iso_to_epoch_ms(exp_iso) {
                    schedule_realtime_wakeup(&state.env, exp_ms).await;
                }
            }
            broadcast_realtime_payment_link(&state.env, &created).await;
            v1_json(
                &json!({ "data": to_open_api_payment_link(&created, &origin, &iso) }),
                StatusCode::CREATED,
                cors_origin.as_deref(),
                &rem_hdr,
            )
        }
        Err(msg) => {
            let lower = msg.to_ascii_lowercase();
            let is_conflict = lower.contains("tồn tại") || lower.contains("unique");
            let st = if is_conflict {
                StatusCode::CONFLICT
            } else {
                StatusCode::BAD_REQUEST
            };
            v1_json(
                &OpenApiErrorResponse {
                    error: msg,
                    code: if is_conflict { "CONFLICT" } else { "BAD_REQUEST" }.to_string(),
                    status: st.as_u16(),
                    retry_after: None,
                },
                st,
                cors_origin.as_deref(),
                &rem_hdr,
            )
        }
    }
}

#[worker::send]
pub async fn get_open_api_payment_link_detail(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Path(slug_or_order): Path<String>,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(&uri, &headers);
    let ip = get_client_ip(&headers);
    let iso = now_iso();

    let (key, cors_origin, rate_remaining) = match authenticate_open_api_key(
        &db,
        &headers,
        &uri,
        &origin,
        &ip,
        false,
        &[OpenApiScope::LinksRead],
        now_ms(),
        &iso,
        now_sec(),
    )
    .await
    {
        OpenApiAuthResult::Ok {
            key,
            cors_origin,
            rate_remaining,
            ..
        } => (key, cors_origin, rate_remaining),
        OpenApiAuthResult::Err {
            status,
            body,
            retry_after,
            cors_origin,
        } => return v1_auth_error_response(status, &body, retry_after, cors_origin.as_deref()),
    };

    let rem_str = rate_remaining.to_string();
    let key_param = slug_or_order.trim();
    if key_param.is_empty() {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Tham số slug hoặc order_code không hợp lệ".to_string(),
                code: "BAD_REQUEST".to_string(),
                status: 400,
                retry_after: None,
            },
            StatusCode::BAD_REQUEST,
            cors_origin.as_deref(),
            &[("X-RateLimit-Remaining", rem_str.as_str())],
        );
    }

    let existing = match get_open_api_payment_link_by_slug_or_order(&db, key_param, &iso).await {
        Ok(l) => l,
        Err(e) => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: e.0,
                    code: "INTERNAL_ERROR".to_string(),
                    status: 500,
                    retry_after: None,
                },
                StatusCode::INTERNAL_SERVER_ERROR,
                cors_origin.as_deref(),
                &[("X-RateLimit-Remaining", rem_str.as_str())],
            );
        }
    };
    let Some(link) = existing.filter(|l| is_link_visible_to_key(l, &key.filter_config())) else {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Không tìm thấy link thanh toán".to_string(),
                code: "NOT_FOUND".to_string(),
                status: 404,
                retry_after: None,
            },
            StatusCode::NOT_FOUND,
            cors_origin.as_deref(),
            &[("X-RateLimit-Remaining", rem_str.as_str())],
        );
    };

    let body_str = serde_json::to_string(&json!({
        "data": to_open_api_payment_link(&link, &origin, &iso),
    }))
    .unwrap_or_else(|_| "{}".to_string());
    let etag = format!("\"link-{}\"", &sha256_hex(&body_str)[..24]);
    let extra = [
        ("ETag", etag.as_str()),
        ("X-RateLimit-Remaining", rem_str.as_str()),
    ];
    if matches_if_none_match(
        headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()),
        &etag,
    ) {
        let mut res = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::CACHE_CONTROL, "private, no-cache")
            .body(Body::empty())
            .unwrap();
        attach_cors_and_security(res.headers_mut(), cors_origin.as_deref(), &extra);
        return res;
    }

    v1_json_string(
        body_str,
        StatusCode::OK,
        cors_origin.as_deref(),
        "private, no-cache",
        &extra,
    )
}

#[worker::send]
pub async fn post_open_api_payment_link_cancel(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Path(slug_or_order): Path<String>,
) -> Response<Body> {
    let Ok(d1) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi máy chủ nội bộ");
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(&uri, &headers);
    let ip = get_client_ip(&headers);
    let iso = now_iso();

    let (key, cors_origin, rate_remaining) = match authenticate_open_api_key(
        &db,
        &headers,
        &uri,
        &origin,
        &ip,
        false,
        &[OpenApiScope::LinksWrite],
        now_ms(),
        &iso,
        now_sec(),
    )
    .await
    {
        OpenApiAuthResult::Ok {
            key,
            cors_origin,
            rate_remaining,
            ..
        } => (key, cors_origin, rate_remaining),
        OpenApiAuthResult::Err {
            status,
            body,
            retry_after,
            cors_origin,
        } => return v1_auth_error_response(status, &body, retry_after, cors_origin.as_deref()),
    };

    let rem_str = rate_remaining.to_string();
    let rem_hdr = [("X-RateLimit-Remaining", rem_str.as_str())];
    let key_param = slug_or_order.trim();
    if key_param.is_empty() {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Tham số slug hoặc order_code không hợp lệ".to_string(),
                code: "BAD_REQUEST".to_string(),
                status: 400,
                retry_after: None,
            },
            StatusCode::BAD_REQUEST,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    }

    let existing = match get_open_api_payment_link_by_slug_or_order(&db, key_param, &iso).await {
        Ok(l) => l,
        Err(e) => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: e.0,
                    code: "INTERNAL_ERROR".to_string(),
                    status: 500,
                    retry_after: None,
                },
                StatusCode::INTERNAL_SERVER_ERROR,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
    };
    let Some(link) = existing.filter(|l| is_link_visible_to_key(l, &key.filter_config())) else {
        return v1_json(
            &OpenApiErrorResponse {
                error: "Không tìm thấy link thanh toán".to_string(),
                code: "NOT_FOUND".to_string(),
                status: 404,
                retry_after: None,
            },
            StatusCode::NOT_FOUND,
            cors_origin.as_deref(),
            &rem_hdr,
        );
    };

    let eff_status = compute_effective_payment_link_status(&link, &iso);
    match eff_status {
        PaymentLinkStatus::Paid | PaymentLinkStatus::Overpaid => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: "Không thể hủy link thanh toán đã hoàn tất".to_string(),
                    code: "ALREADY_PAID".to_string(),
                    status: 409,
                    retry_after: None,
                },
                StatusCode::CONFLICT,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
        PaymentLinkStatus::Cancelled => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: "Link thanh toán đã bị hủy trước đó".to_string(),
                    code: "ALREADY_CANCELLED".to_string(),
                    status: 409,
                    retry_after: None,
                },
                StatusCode::CONFLICT,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
        PaymentLinkStatus::Expired => {
            return v1_json(
                &OpenApiErrorResponse {
                    error: "Không thể hủy link thanh toán đã hết hạn".to_string(),
                    code: "LINK_EXPIRED".to_string(),
                    status: 409,
                    retry_after: None,
                },
                StatusCode::CONFLICT,
                cors_origin.as_deref(),
                &rem_hdr,
            );
        }
        PaymentLinkStatus::Pending | PaymentLinkStatus::Underpaid => {}
    }

    let updated = cancel_payment_link(&db, link.id, &iso)
        .await
        .ok()
        .flatten()
        .unwrap_or(link);
    broadcast_realtime_payment_link(&state.env, &updated).await;

    v1_json(
        &json!({ "data": to_open_api_payment_link(&updated, &origin, &iso) }),
        StatusCode::OK,
        cors_origin.as_deref(),
        &rem_hdr,
    )
}

#[worker::send]
pub async fn open_api_v1_not_found() -> Response<Body> {
    v1_json(
        &OpenApiErrorResponse {
            error: "Open API v1 endpoint không tồn tại".to_string(),
            code: "NOT_FOUND".to_string(),
            status: 404,
            retry_after: None,
        },
        StatusCode::NOT_FOUND,
        None,
        &[],
    )
}

// ---------- Admin /api/open-api/keys* ----------

#[worker::send]
pub async fn get_admin_open_api_keys(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let (origin, _) = request_origin(&uri, &headers);
    let stats = hub_fetch_json(&state, "/_internal/openapi-stats", worker::Method::Get, None)
        .await
        .unwrap_or_else(|| json!({}));

    let mut sockets_by_key = HashMap::new();
    if let Some(obj) = stats.get("sockets_by_key").and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(cnt) = v.as_u64() {
                sockets_by_key.insert(k.clone(), cnt as usize);
            }
        }
    }
    let total_online_sockets = stats
        .get("total_online_sockets")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let latest_event_id = stats
        .get("latest_event_id")
        .and_then(Value::as_i64)
        .unwrap_or(0);

    let keys = match list_open_api_key_records(&ctx.db, &sockets_by_key, &now_iso()).await {
        Ok(list) => list,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };

    let ws_origin = origin
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    let meta = OpenApiKeysMeta {
        total_online_sockets,
        latest_event_id,
        stream_url: format!("{ws_origin}/api/v1/stream"),
        openapi_url: format!("{origin}/api/v1/openapi.json"),
        docs_url: format!("{origin}/#open-api"),
    };
    let scope_strings: Vec<&str> = OPEN_API_SCOPES.iter().map(|s| s.as_str()).collect();

    json_response(
        &json!({
            "data": keys,
            "meta": meta,
            "scopes": scope_strings,
        }),
        StatusCode::OK,
        &[],
    )
}

#[worker::send]
pub async fn post_admin_open_api_key(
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
    let val: Value = match read_bounded_json_body(&headers, body, 64 * 1024).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(obj) = val.as_object() else {
        return error_json(StatusCode::BAD_REQUEST, "Payload JSON không hợp lệ");
    };
    match create_open_api_key(&ctx.db, obj, &now_iso(), &mut fill_random_bytes).await {
        Ok((record, raw_key)) => {
            invalidate_open_api_cache();
            json_response(
                &json!({
                    "data": record,
                    "raw_key": raw_key,
                }),
                StatusCode::CREATED,
                &[],
            )
        }
        Err(msg) => error_json(StatusCode::BAD_REQUEST, &msg),
    }
}

#[worker::send]
pub async fn patch_admin_open_api_key(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<i64>,
    body: Body,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    if id <= 0 {
        return error_json(StatusCode::BAD_REQUEST, "ID API Key không hợp lệ");
    }
    let val: Value = match read_bounded_json_body(&headers, body, 64 * 1024).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(obj) = val.as_object() else {
        return error_json(StatusCode::BAD_REQUEST, "Payload JSON không hợp lệ");
    };

    match update_open_api_key(&ctx.db, id, obj, &now_iso()).await {
        Ok(Some(outcome)) => {
            invalidate_open_api_cache();
            if outcome.should_disconnect {
                let dis_body = json!({
                    "role": "apikey",
                    "key_id": id,
                    "reason": "API Key đã bị cập nhật hoặc vô hiệu hóa",
                })
                .to_string();
                let _ = hub_fetch_json(
                    &state,
                    "/_internal/disconnect",
                    worker::Method::Post,
                    Some(&dis_body),
                )
                .await;
            }
            json_response(&json!({ "data": outcome.record }), StatusCode::OK, &[])
        }
        Ok(None) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy API Key"),
        Err(msg) => error_json(StatusCode::BAD_REQUEST, &msg),
    }
}

#[worker::send]
pub async fn delete_admin_open_api_key(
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
        return error_json(StatusCode::BAD_REQUEST, "ID API Key không hợp lệ");
    }
    match delete_open_api_key(&ctx.db, id, &now_iso()).await {
        Ok(true) => {
            invalidate_open_api_cache();
            let dis_body = json!({
                "role": "apikey",
                "key_id": id,
                "reason": "API Key đã bị xóa",
            })
            .to_string();
            let _ = hub_fetch_json(
                &state,
                "/_internal/disconnect",
                worker::Method::Post,
                Some(&dis_body),
            )
            .await;
            json_response(&json!({ "ok": true }), StatusCode::OK, &[])
        }
        Ok(false) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy API Key"),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_admin_open_api_key_test_event(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<i64>,
    body: Body,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    if id <= 0 {
        return error_json(StatusCode::BAD_REQUEST, "ID API Key không hợp lệ");
    }
    let key = match get_open_api_key_record(&ctx.db, id, &now_iso()).await {
        Ok(Some(k)) => k,
        Ok(None) => return error_json(StatusCode::NOT_FOUND, "Không tìm thấy API Key"),
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };

    let body_obj: Map<String, Value> = match to_bytes(body, 16 * 1024).await {
        Ok(bytes) if !bytes.is_empty() => serde_json::from_slice(&bytes).unwrap_or_default(),
        _ => Map::new(),
    };

    let amount = body_obj
        .get("amount")
        .and_then(Value::as_f64)
        .filter(|f| f.is_finite() && *f > 0.0)
        .map(|f| f.round() as i64)
        .unwrap_or(150_000);
    let bank_code = key
        .allowed_banks
        .first()
        .cloned()
        .unwrap_or_else(|| "TPB".to_string());
    let bank_info = find_bank(Some(&bank_code));
    let order_code = body_obj
        .get("order_code")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            key.order_prefixes
                .first()
                .map(|p| format!("{p}TEST01"))
                .unwrap_or_else(|| "DHTEST01".to_string())
        });
    let iso = now_iso();
    let suffix = (now_ms().unsigned_abs() % 1_000_000) as u64;

    let synthetic_tx = TransactionRecord {
        id: 0,
        order_id: Some(order_code.clone()),
        reference_code: Some(format!("TEST{suffix:06}")),
        amount,
        bank_code: bank_info.map(|b| b.code.to_string()).unwrap_or_else(|| bank_code.clone()),
        bank_name: bank_info
            .map(|b| b.short_name.to_string())
            .unwrap_or(bank_code),
        account_number: Some("0000000000".to_string()),
        sender_name: Some("NGUYEN VAN TEST".to_string()),
        transaction_type: TransactionDirection::Credit,
        transaction_date: iso.clone(),
        description: Some(format!("{order_code} Giao dich mo phong Open API")),
        balance_after: if key.allow_sensitive {
            Some(5_000_000 + amount)
        } else {
            None
        },
        source: "test".to_string(),
        webhook_status: "success".to_string(),
        raw_data: None,
        created_at: iso.clone(),
        tags: None,
        exclude_from_report: false,
        deliveries: None,
    };

    let dto = to_open_api_transaction(&synthetic_tx, key.allow_sensitive);
    let envelope = OpenApiEventEnvelope {
        event_id: 0,
        event_type: "transaction.created".to_string(),
        test: true,
        timestamp: iso,
        data: serde_json::to_value(&dto).unwrap_or_else(|_| json!({})),
    };

    let push_body = serde_json::to_string(&json!({
        "key_id": id,
        "envelope": envelope,
    }))
    .unwrap_or_else(|_| "{}".to_string());
    let hub_res = hub_fetch_json(
        &state,
        "/_internal/push-openapi-test",
        worker::Method::Post,
        Some(&push_body),
    )
    .await;
    let delivered_sockets = hub_res
        .as_ref()
        .and_then(|v| v.get("delivered").and_then(Value::as_u64))
        .unwrap_or(0);

    json_response(
        &json!({
            "ok": true,
            "delivered_sockets": delivered_sockets,
            "event": envelope,
        }),
        StatusCode::OK,
        &[],
    )
}
