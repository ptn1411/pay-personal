use axum::body::{to_bytes, Body};
use axum::extract::{Path, Query};
use axum::response::Response;
use http::{header, HeaderMap, Method, StatusCode, Uri};
use pay_core::crypto::generate_random_secret;
use pay_core::db::{
    bulk_delete_transactions, cancel_payment_link, create_payment_link, create_webhook,
    delete_bank_account, delete_payment_link, delete_push_subscriptions_for_sessions,
    delete_staff_push_subscriptions, delete_transaction, delete_webhook, dismiss_inbound_event,
    epoch_ms_to_iso, export_transactions_csv, get_dashboard_summary, get_delivery_by_id,
    get_inbound_event, get_settings, get_transaction_detail, get_webhook_by_id,
    is_masked_secret_placeholder,
    links_accounts::{add_bank_account_with_aliases, update_account_aliases},
    list_bank_accounts, list_deliveries, list_inbound_events, list_payment_links,
    list_transactions, list_webhooks, mask_secret_preview, recompute_transaction_webhook_status,
    redact_settings_for_client, reset_deliveries_for_retry_lease, resolve_allowed_admin_emails,
    resolve_runtime_secrets, revoke_google_admin_sessions, set_default_bank_account,
    update_settings, update_transaction, update_webhook, CreatePaymentLinkInput,
    InboundEventFilters, TransactionQueryFilters, UpdateTransactionError, WebhookInput,
};
use pay_core::dispatcher::{
    dispatch_webhooks_for_transaction, execute_delivery_by_id, retry_transaction_deliveries,
    send_test_webhook,
};
use pay_core::halftone::sanitize_halftone_preset;
use pay_core::mail::parse_stored_mail;
use pay_core::mime::parse_mime_email;
use pay_core::parser::{parse_bank_email, parse_bank_notification, split_notification_batch};
use pay_core::pipeline::{
    ingest_json_email, ingest_raw_mime_email, ingest_webhook_json, parse_inbound_webhook_body,
    parse_webhook_payload, resolve_merged_order_prefixes, unwrap_nested_notification_json,
    AiRefineHook, JsonEmailInput,
};
use pay_core::ssrf::{assert_allowed_webhook_url, normalize_webhook_method};
use pay_core::types::{OrderLineItem, TransactionDirection, TransactionRecord, WebhookRule};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::ai::WorkerAiRefineHook;

use crate::d1::D1Executor;
use crate::http_dispatch::{
    broadcast_realtime_payment_link, broadcast_realtime_transaction_update,
    revoke_admin_realtime_sockets, revoke_staff_realtime_sockets, run_pending_dispatches,
    send_telegram_message, send_telegram_transaction_alert, sync_realtime_alarm_from_db,
    WorkerTelegramTransport, WorkerWebhookTransport,
};
use crate::js_shims::{fill_random_bytes, now_iso, now_ms};
use crate::middleware::{
    apply_security_headers, error_json, is_same_origin_mutation, json_response,
    read_bounded_json_body, request_origin, resolve_admin_auth, ResolvedAdminAuth,
};
use crate::router::{AppState, State};

const MAX_ADMIN_JSON_BYTES: usize = 512 * 1024;
const MAX_SANDBOX_RAW_BYTES: usize = 2 * 1024 * 1024;

pub(crate) struct AdminCtx {
    pub(crate) db: D1Executor,
    pub(crate) auth: ResolvedAdminAuth,
}

pub(crate) async fn require_admin(
    state: &AppState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
) -> Result<AdminCtx, Response<Body>> {
    let Ok(d1_raw) = state.env.d1() else {
        return Err(error_json(
            StatusCode::INTERNAL_SERVER_ERROR,
            "D1 binding missing",
        ));
    };
    let db = D1Executor::new(d1_raw);
    let (origin, _) = request_origin(uri, headers);
    if !is_same_origin_mutation(method, headers, &origin) {
        return Err(error_json(
            StatusCode::FORBIDDEN,
            "Yêu cầu cross-origin không được phép",
        ));
    }
    let env_cfg = state.env.runtime_env_config();
    let secrets = resolve_runtime_secrets(&db, &env_cfg, &now_iso(), &mut fill_random_bytes)
        .await
        .map_err(|e| error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0))?;
    let auth = resolve_admin_auth(
        method,
        headers,
        &origin,
        &db,
        &state.env,
        &secrets,
        state.ctx.as_deref(),
    )
    .await;
    if !auth.authenticated {
        return Err(error_json(
            StatusCode::UNAUTHORIZED,
            "Chưa đăng nhập hoặc phiên làm việc đã hết hạn",
        ));
    }
    Ok(AdminCtx { db, auth })
}

fn redact_webhook_rule(mut w: WebhookRule) -> WebhookRule {
    w.secret_key = w
        .secret_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(mask_secret_preview);
    w.api_key = w
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(mask_secret_preview);
    w
}

#[worker::send]
pub async fn get_dashboard(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    match get_dashboard_summary(&ctx.db, now_ms()).await {
        Ok(summary) => json_response(&serde_json::json!({ "data": summary }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[derive(Deserialize, Default)]
pub struct TxListQuery {
    page: Option<i64>,
    limit: Option<i64>,
    search: Option<String>,
    bank_code: Option<String>,
    #[serde(rename = "type")]
    tx_type: Option<String>,
    source: Option<String>,
    webhook_status: Option<String>,
    from: Option<String>,
    to: Option<String>,
    date_from: Option<String>,
    date_to: Option<String>,
    tag_id: Option<i64>,
    report_visibility: Option<String>,
}

impl TxListQuery {
    fn into_filters(self) -> TransactionQueryFilters {
        TransactionQueryFilters {
            page: self.page,
            limit: self.limit,
            search: self.search,
            bank_code: self.bank_code,
            tx_type: self.tx_type,
            source: self.source,
            webhook_status: self.webhook_status,
            date_from: self.from.or(self.date_from),
            date_to: self.to.or(self.date_to),
            tag_id: self.tag_id,
            report_visibility: self.report_visibility,
        }
    }
}

#[worker::send]
pub async fn get_transactions(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<TxListQuery>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let filters = q.into_filters();
    match list_transactions(&ctx.db, &filters, &now_iso()).await {
        Ok(res) => {
            let total_pages = if res.limit > 0 {
                ((res.total + res.limit - 1) / res.limit).max(1)
            } else {
                1
            };
            json_response(
                &serde_json::json!({
                    "data": res.data,
                    "total": res.total,
                    "page": res.page,
                    "limit": res.limit,
                    "total_pages": total_pages,
                }),
                StatusCode::OK,
                &[],
            )
        }
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn get_transactions_export_csv(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<TxListQuery>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let filters = q.into_filters();
    match export_transactions_csv(&ctx.db, &filters, &now_iso()).await {
        Ok(csv) => {
            let mut resp = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/csv; charset=utf-8")
                .header(
                    header::CONTENT_DISPOSITION,
                    "attachment; filename=\"transactions_export.csv\"",
                )
                .header(header::CACHE_CONTROL, "no-store")
                .body(Body::from(csv))
                .unwrap();
            apply_security_headers(resp.headers_mut());
            resp
        }
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[derive(Deserialize)]
pub struct BulkDeleteBody {
    ids: Vec<i64>,
}

#[worker::send]
pub async fn post_transactions_bulk_delete(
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
    let payload: BulkDeleteBody =
        match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
            Ok(p) => p,
            Err(r) => return r,
        };
    match bulk_delete_transactions(&ctx.db, &payload.ids, &now_iso()).await {
        Ok(deleted) => json_response(
            &serde_json::json!({ "ok": true, "deleted": deleted }),
            StatusCode::OK,
            &[],
        ),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn get_transaction_by_id(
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
        return error_json(StatusCode::BAD_REQUEST, "ID giao dịch không hợp lệ");
    }
    match get_transaction_detail(&ctx.db, id, &now_iso()).await {
        Ok(Some(tx)) => {
            let mut data = serde_json::json!(tx);
            if let Some((StatusCode::OK, link)) = super::shared::invoke(
                &state.env.raw,
                "runDebts",
                &serde_json::json!({"transactionId": id}),
            ).await {
                data["linked_debt"] = link;
            }
            json_response(&serde_json::json!({ "data": data }), StatusCode::OK, &[])
        }
        Ok(None) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy giao dịch"),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn patch_transaction_by_id(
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
        return error_json(StatusCode::BAD_REQUEST, "ID giao dịch không hợp lệ");
    }
    let patch: Map<String, Value> =
        match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
            Ok(p) => p,
            Err(r) => return r,
        };
    let resend_webhooks = patch.get("resend_webhooks").and_then(|v| v.as_bool()) == Some(true);
    let iso = now_iso();
    let update_res = match update_transaction(&ctx.db, id, &patch, resend_webhooks, &iso).await {
        Ok(r) => r,
        Err(UpdateTransactionError::NotFound) => {
            return error_json(StatusCode::NOT_FOUND, "Không tìm thấy giao dịch");
        }
        Err(UpdateTransactionError::Validation(msg)) => {
            return error_json(StatusCode::BAD_REQUEST, &msg);
        }
        Err(UpdateTransactionError::Db(e)) if e.0.contains("debt_link_invalid") => {
            return error_json(StatusCode::BAD_REQUEST, "Không thể đổi số tiền hoặc chiều thu chi khi đã gắn với sổ vay nợ");
        }
        Err(UpdateTransactionError::Db(e)) => {
            return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0);
        }
    };

    for link in &update_res.updated_payment_links {
        broadcast_realtime_payment_link(&state.env, link).await;
    }

    if resend_webhooks {
        let env_cfg = state.env.runtime_env_config();
        let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
            Ok(s) => s,
            Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
        };
        if let Ok(Some(fresh_for_dispatch)) = get_transaction_detail(&ctx.db, id, &iso).await {
            if let Err(e) = dispatch_webhooks_for_transaction(
                &ctx.db,
                &WorkerWebhookTransport,
                &WorkerTelegramTransport,
                &fresh_for_dispatch,
                &settings,
                state.env.allow_local_webhooks(),
                &now_ms,
            )
            .await
            {
                return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0);
            }
        }
        sync_realtime_alarm_from_db(&state.env, &ctx.db).await;
    }

    let final_detail = match get_transaction_detail(&ctx.db, id, &now_iso()).await {
        Ok(Some(t)) => t,
        Ok(None) => update_res.transaction,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let mut realtime_tx = final_detail.clone();
    realtime_tx.raw_data = None;
    realtime_tx.deliveries = None;
    broadcast_realtime_transaction_update(&state.env, &realtime_tx).await;

    json_response(
        &serde_json::json!({ "ok": true, "data": final_detail }),
        StatusCode::OK,
        &[],
    )
}

#[worker::send]
pub async fn delete_transaction_by_id(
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
        return error_json(StatusCode::BAD_REQUEST, "ID giao dịch không hợp lệ");
    }
    match delete_transaction(&ctx.db, id, &now_iso()).await {
        Ok(()) => json_response(&serde_json::json!({ "ok": true }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_transaction_retry(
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
        return error_json(StatusCode::BAD_REQUEST, "ID giao dịch không hợp lệ");
    }
    let iso = now_iso();
    let Some(tx) = (match get_transaction_detail(&ctx.db, id, &iso).await {
        Ok(t) => t,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }) else {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy giao dịch");
    };
    let env_cfg = state.env.runtime_env_config();
    let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    if let Err(e) = retry_transaction_deliveries(
        &ctx.db,
        &WorkerWebhookTransport,
        &WorkerTelegramTransport,
        &tx,
        &settings,
        state.env.allow_local_webhooks(),
        &now_ms,
    )
    .await
    {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0);
    }
    sync_realtime_alarm_from_db(&state.env, &ctx.db).await;
    let updated = match get_transaction_detail(&ctx.db, id, &now_iso()).await {
        Ok(Some(t)) => t,
        Ok(None) => return error_json(StatusCode::NOT_FOUND, "Không tìm thấy giao dịch"),
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    broadcast_realtime_transaction_update(&state.env, &updated).await;
    json_response(
        &serde_json::json!({ "ok": true, "data": updated }),
        StatusCode::OK,
        &[],
    )
}

#[derive(Deserialize, Default)]
pub struct InboundListQuery {
    channel: Option<String>,
    status: Option<String>,
    limit: Option<i64>,
    include_payload: Option<String>,
}

#[worker::send]
pub async fn get_inbound_events(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<InboundListQuery>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let include_payload = matches!(
        q.include_payload.as_deref(),
        Some("1") | Some("true") | Some("yes")
    );
    let filters = InboundEventFilters {
        channel: q.channel.as_deref(),
        status: q.status.as_deref(),
        limit: q.limit,
        include_payload,
    };
    match list_inbound_events(&ctx.db, filters, &now_iso()).await {
        Ok(rows) => json_response(&serde_json::json!({ "data": rows }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn get_inbound_event_by_id(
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
        return error_json(StatusCode::BAD_REQUEST, "ID sự kiện không hợp lệ");
    }
    match get_inbound_event(&ctx.db, id, &now_iso()).await {
        Ok(Some(ev)) => {
            let parsed_mail = parse_stored_mail(ev.payload_json.as_deref());
            json_response(
                &serde_json::json!({ "data": ev, "mail": parsed_mail }),
                StatusCode::OK,
                &[],
            )
        }
        Ok(None) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy sự kiện"),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_inbound_event_dismiss(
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
        return error_json(StatusCode::BAD_REQUEST, "ID sự kiện không hợp lệ");
    }
    match dismiss_inbound_event(&ctx.db, id, &now_iso()).await {
        Ok(()) => json_response(&serde_json::json!({ "ok": true }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn get_webhooks(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    match list_webhooks(&ctx.db, false, &now_iso()).await {
        Ok(list) => {
            let redacted: Vec<WebhookRule> = list.into_iter().map(redact_webhook_rule).collect();
            json_response(&serde_json::json!({ "data": redacted }), StatusCode::OK, &[])
        }
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_webhook(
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
    let mut input: WebhookInput =
        match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
            Ok(p) => p,
            Err(r) => return r,
        };
    let raw_url = input.url.as_deref().unwrap_or("").trim();
    if let Err(err) = assert_allowed_webhook_url(raw_url, state.env.allow_local_webhooks()) {
        return error_json(StatusCode::BAD_REQUEST, &err);
    }
    let norm_method = match normalize_webhook_method(input.http_method.as_deref()) {
        Ok(m) => m,
        Err(err) => return error_json(StatusCode::BAD_REQUEST, &err),
    };
    input.http_method = Some(norm_method.to_string());
    if input.auth_type.as_deref().unwrap_or("hmac") == "hmac"
        && input
            .secret_key
            .as_deref()
            .is_none_or(|s| s.trim().is_empty())
    {
        input.secret_key = Some(generate_random_secret("", 16, &mut fill_random_bytes));
    }
    match create_webhook(&ctx.db, &input, &now_iso()).await {
        Ok(rule) => json_response(
            &serde_json::json!({ "data": redact_webhook_rule(rule) }),
            StatusCode::CREATED,
            &[],
        ),
        Err(e) => error_json(StatusCode::BAD_REQUEST, &e),
    }
}

#[worker::send]
pub async fn put_webhook(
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
        return error_json(StatusCode::BAD_REQUEST, "ID webhook không hợp lệ");
    }
    let mut patch: WebhookInput =
        match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
            Ok(p) => p,
            Err(r) => return r,
        };
    if let Some(ref url) = patch.url {
        if let Err(err) = assert_allowed_webhook_url(url, state.env.allow_local_webhooks()) {
            return error_json(StatusCode::BAD_REQUEST, &err);
        }
    }
    if patch.http_method.is_some() {
        match normalize_webhook_method(patch.http_method.as_deref()) {
            Ok(m) => patch.http_method = Some(m.to_string()),
            Err(err) => return error_json(StatusCode::BAD_REQUEST, &err),
        }
    }
    if patch
        .secret_key
        .as_deref()
        .is_some_and(is_masked_secret_placeholder)
    {
        patch.secret_key = None;
    }
    if patch
        .api_key
        .as_deref()
        .is_some_and(is_masked_secret_placeholder)
    {
        patch.api_key = None;
    }

    match update_webhook(&ctx.db, id, &patch, &now_iso(), state.env.allow_local_webhooks()).await {
        Ok(Some(rule)) => json_response(
            &serde_json::json!({ "data": redact_webhook_rule(rule) }),
            StatusCode::OK,
            &[],
        ),
        Ok(None) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy webhook"),
        Err(e) => error_json(StatusCode::BAD_REQUEST, &e),
    }
}

#[worker::send]
pub async fn delete_webhook_by_id(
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
        return error_json(StatusCode::BAD_REQUEST, "ID webhook không hợp lệ");
    }
    match delete_webhook(&ctx.db, id, &now_iso()).await {
        Ok(()) => json_response(&serde_json::json!({ "ok": true }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_webhook_test(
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
        return error_json(StatusCode::BAD_REQUEST, "ID webhook không hợp lệ");
    }
    let overrides: Map<String, Value> =
        match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
            Ok(p) => p,
            Err(r) => return r,
        };
    let Some(rule) = (match get_webhook_by_id(&ctx.db, id, &now_iso()).await {
        Ok(r) => r,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }) else {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy webhook");
    };
    let result = send_test_webhook(
        &WorkerWebhookTransport,
        &rule,
        &overrides,
        state.env.allow_local_webhooks(),
        &now_ms,
        &mut fill_random_bytes,
    )
    .await;
    json_response(&serde_json::json!({ "data": result }), StatusCode::OK, &[])
}

#[derive(Deserialize, Default)]
pub struct DeliveryListQuery {
    limit: Option<i64>,
    status: Option<String>,
}

#[worker::send]
pub async fn get_deliveries(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<DeliveryListQuery>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    match list_deliveries(
        &ctx.db,
        q.limit.unwrap_or(50),
        q.status.as_deref(),
        &now_iso(),
    )
    .await
    {
        Ok(rows) => json_response(&serde_json::json!({ "data": rows }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_delivery_retry(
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
        return error_json(StatusCode::BAD_REQUEST, "ID delivery không hợp lệ");
    }
    let now = now_ms();
    let iso = epoch_ms_to_iso(now);
    let Some(existing) = (match get_delivery_by_id(&ctx.db, id, &iso).await {
        Ok(d) => d,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }) else {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy lịch sử gửi webhook");
    };
    if existing.status == "pending"
        && existing.attempt_number == 0
        && existing.next_attempt_at.as_str() > iso.as_str()
    {
        return json_response(&serde_json::json!({ "data": existing }), StatusCode::OK, &[]);
    }
    let lease_iso = epoch_ms_to_iso(now + 30_000);
    if let Err(e) = reset_deliveries_for_retry_lease(&ctx.db, &[id], &lease_iso).await {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0);
    }
    let updated = match execute_delivery_by_id(
        &ctx.db,
        &WorkerWebhookTransport,
        id,
        state.env.allow_local_webhooks(),
        &now_ms,
    )
    .await
    {
        Ok(Some(d)) => d,
        Ok(None) => existing.clone(),
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    if let Some(tx_id) = updated.transaction_id.or(existing.transaction_id) {
        let _ = recompute_transaction_webhook_status(&ctx.db, tx_id).await;
        if let Ok(Some(tx)) = get_transaction_detail(&ctx.db, tx_id, &now_iso()).await {
            broadcast_realtime_transaction_update(&state.env, &tx).await;
        }
    }
    sync_realtime_alarm_from_db(&state.env, &ctx.db).await;
    json_response(&serde_json::json!({ "data": updated }), StatusCode::OK, &[])
}

#[worker::send]
pub async fn get_bank_accounts(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    match list_bank_accounts(&ctx.db, &now_iso()).await {
        Ok(rows) => json_response(&serde_json::json!({ "data": rows }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[derive(Deserialize)]
pub struct AddBankAccountBody {
    aliases: Option<Value>,
    bank_code: String,
    account_number: String,
    account_holder: String,
    default_prefix: Option<String>,
    is_default: Option<bool>,
}

#[worker::send]
pub async fn post_bank_account(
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
    let payload: AddBankAccountBody =
        match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
            Ok(p) => p,
            Err(r) => return r,
        };
    match add_bank_account_with_aliases(
        &ctx.db,
        &payload.bank_code,
        &payload.account_number,
        &payload.account_holder,
        payload.default_prefix.as_deref(),
        payload.is_default.unwrap_or(false),
        payload.aliases.as_ref(),
        &now_iso(),
    )
    .await
    {
        Ok(rows) => json_response(
            &serde_json::json!({ "data": rows }),
            StatusCode::CREATED,
            &[],
        ),
        Err(e) => error_json(StatusCode::BAD_REQUEST, &e),
    }
}

#[worker::send]
pub async fn put_bank_account(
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
    let payload: Value = match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
        Ok(p) => p,
        Err(r) => return r,
    };
    match update_account_aliases(&ctx.db, id, &payload["aliases"], &now_iso()).await {
        Ok(Some(rows)) => json_response(&serde_json::json!({ "data": rows }), StatusCode::OK, &[]),
        Ok(None) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy tài khoản"),
        Err(e) => error_json(StatusCode::BAD_REQUEST, &e),
    }
}

#[worker::send]
pub async fn post_bank_account_default(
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
        return error_json(StatusCode::BAD_REQUEST, "ID tài khoản không hợp lệ");
    }
    match set_default_bank_account(&ctx.db, id, &now_iso()).await {
        Ok(Some(rows)) => json_response(&serde_json::json!({ "data": rows }), StatusCode::OK, &[]),
        Ok(None) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy tài khoản ngân hàng"),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn delete_bank_account_by_id(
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
        return error_json(StatusCode::BAD_REQUEST, "ID tài khoản không hợp lệ");
    }
    let iso = now_iso();
    if let Err(e) = delete_bank_account(&ctx.db, id, &iso).await {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0);
    }
    match list_bank_accounts(&ctx.db, &iso).await {
        Ok(rows) => json_response(
            &serde_json::json!({ "ok": true, "data": rows }),
            StatusCode::OK,
            &[],
        ),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[derive(Deserialize, Default)]
pub struct PaymentLinksQuery {
    status: Option<String>,
    limit: Option<i64>,
}

#[worker::send]
pub async fn get_payment_links(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<PaymentLinksQuery>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    match list_payment_links(
        &ctx.db,
        q.status.as_deref(),
        q.limit.unwrap_or(100),
        &now_iso(),
    )
    .await
    {
        Ok(rows) => json_response(&serde_json::json!({ "data": rows }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[derive(Deserialize, Default)]
pub struct CreateLinkBody {
    title: Option<String>,
    order_code: Option<String>,
    customer_name: Option<String>,
    expected_amount: Option<i64>,
    discount: Option<i64>,
    items: Option<Vec<OrderLineItem>>,
    bank_code: Option<String>,
    account_number: Option<String>,
    account_holder: Option<String>,
    expires_in_minutes: Option<i64>,
}

#[worker::send]
pub async fn post_payment_link(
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
    let payload: CreateLinkBody =
        match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
            Ok(p) => p,
            Err(r) => return r,
        };
    let input = CreatePaymentLinkInput {
        title: payload.title.unwrap_or_default(),
        order_code: payload.order_code,
        customer_name: payload.customer_name,
        expected_amount: payload.expected_amount,
        discount: payload.discount,
        items: payload.items.unwrap_or_default(),
        bank_code: payload.bank_code.unwrap_or_default(),
        account_number: payload.account_number.unwrap_or_default(),
        account_holder: payload.account_holder.unwrap_or_default(),
        expires_in_minutes: payload.expires_in_minutes,
    };
    match create_payment_link(&ctx.db, input, now_ms(), &mut fill_random_bytes).await {
        Ok(link) => {
            if link.expires_at.is_some() {
                sync_realtime_alarm_from_db(&state.env, &ctx.db).await;
            }
            json_response(
                &serde_json::json!({ "data": link }),
                StatusCode::CREATED,
                &[],
            )
        }
        Err(e) => error_json(StatusCode::BAD_REQUEST, &e),
    }
}

#[worker::send]
pub async fn post_payment_link_cancel(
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
        return error_json(StatusCode::BAD_REQUEST, "ID link thanh toán không hợp lệ");
    }
    match cancel_payment_link(&ctx.db, id, &now_iso()).await {
        Ok(Some(link)) => {
            broadcast_realtime_payment_link(&state.env, &link).await;
            json_response(&serde_json::json!({ "data": link }), StatusCode::OK, &[])
        }
        Ok(None) => error_json(StatusCode::NOT_FOUND, "Không tìm thấy link thanh toán"),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn delete_payment_link_by_id(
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
        return error_json(StatusCode::BAD_REQUEST, "ID link thanh toán không hợp lệ");
    }
    match delete_payment_link(&ctx.db, id, &now_iso()).await {
        Ok(()) => json_response(&serde_json::json!({ "ok": true }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn get_halftone_presets(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let env_cfg = state.env.runtime_env_config();
    match get_settings(&ctx.db, &env_cfg, &now_iso(), &mut fill_random_bytes).await {
        Ok(settings) => json_response(
            &serde_json::json!({ "data": settings.halftone_presets }),
            StatusCode::OK,
            &[],
        ),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_halftone_preset(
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
    let val: Value = match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let env_cfg = state.env.runtime_env_config();
    let iso = now_iso();
    let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let Some(preset) = sanitize_halftone_preset(&val, &iso) else {
        return error_json(StatusCode::BAD_REQUEST, "Cấu hình halftone preset không hợp lệ");
    };
    let mut next_presets = settings.halftone_presets;
    next_presets.retain(|p| p.preset_id != preset.preset_id);
    next_presets.insert(0, preset.clone());
    next_presets.truncate(20);

    let mut patch = Map::new();
    patch.insert(
        "halftone_presets".to_string(),
        serde_json::to_value(&next_presets).unwrap_or(Value::Array(Vec::new())),
    );
    match update_settings(&ctx.db, &patch, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(updated) => json_response(
            &serde_json::json!({
                "ok": true,
                "preset": preset,
                "presets": updated.halftone_presets,
                "data": updated.halftone_presets,
            }),
            StatusCode::OK,
            &[],
        ),
        Err(e) => error_json(StatusCode::BAD_REQUEST, &e),
    }
}

#[worker::send]
pub async fn delete_halftone_preset_by_id(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let env_cfg = state.env.runtime_env_config();
    let iso = now_iso();
    let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let clean_id = id.trim();
    let next_presets: Vec<_> = settings
        .halftone_presets
        .into_iter()
        .filter(|p| p.preset_id != clean_id)
        .collect();
    let mut patch = Map::new();
    patch.insert(
        "halftone_presets".to_string(),
        serde_json::to_value(&next_presets).unwrap_or(Value::Array(Vec::new())),
    );
    match update_settings(&ctx.db, &patch, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(updated) => json_response(
            &serde_json::json!({ "data": updated.halftone_presets }),
            StatusCode::OK,
            &[],
        ),
        Err(e) => error_json(StatusCode::BAD_REQUEST, &e),
    }
}

#[worker::send]
pub async fn get_settings_route(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let env_cfg = state.env.runtime_env_config();
    match get_settings(&ctx.db, &env_cfg, &now_iso(), &mut fill_random_bytes).await {
        Ok(settings) => json_response(
            &serde_json::json!({
                "data": redact_settings_for_client(settings),
                "capabilities": state.env.edge_capabilities(),
                "auth": {
                    "method": ctx.auth.auth_method,
                    "email": ctx.auth.access_email,
                    "password_source": ctx.auth.password_source,
                }
            }),
            StatusCode::OK,
            &[],
        ),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn put_settings_route(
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
    let mut patch: Map<String, Value> =
        match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
            Ok(p) => p,
            Err(r) => return r,
        };
    if let Some(rules) = patch.get_mut("report_exclude_rules") {
        let Some((_, normalized)) = super::shared::invoke(&state.env.raw, "normalizeReportRules", rules).await else {
            return error_json(StatusCode::BAD_REQUEST, "Quy tắc ẩn không hợp lệ");
        };
        *rules = normalized;
    }
    let env_cfg = state.env.runtime_env_config();
    let iso = now_iso();
    let prev = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let updated = match update_settings(&ctx.db, &patch, &env_cfg, &iso, &mut fill_random_bytes).await
    {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::BAD_REQUEST, &e),
    };

    if (!updated.staff_viewer_enabled && prev.staff_viewer_enabled)
        || updated.staff_viewer_token != prev.staff_viewer_token
        || updated.staff_allowed_banks != prev.staff_allowed_banks
    {
        revoke_staff_realtime_sockets(&state.env).await;
        let _ = delete_staff_push_subscriptions(&ctx.db, &iso).await;
    }

    let google_turned_off =
        patch.get("google_auth_enabled").and_then(|v| v.as_bool()) == Some(false)
            || (prev.google_auth_enabled && !updated.google_auth_enabled);
    let next_emails = resolve_allowed_admin_emails(&updated, &env_cfg);
    let emails_updated = (patch.contains_key("admin_allowed_emails")
        || resolve_allowed_admin_emails(&prev, &env_cfg) != next_emails)
        && updated.google_auth_enabled;
    if google_turned_off || emails_updated {
        let allowed_opt = if google_turned_off {
            None
        } else {
            Some(next_emails.as_slice())
        };
        if let Ok(revoked_sids) = revoke_google_admin_sessions(&ctx.db, allowed_opt, &iso).await {
            if !revoked_sids.is_empty() {
                let _ = delete_push_subscriptions_for_sessions(&ctx.db, &revoked_sids, &iso).await;
                revoke_admin_realtime_sockets(&state.env, Some(&revoked_sids), None).await;
            }
        }
    }

    json_response(
        &serde_json::json!({ "data": redact_settings_for_client(updated) }),
        StatusCode::OK,
        &[],
    )
}

#[derive(Deserialize, Default)]
pub struct RotateKeysBody {
    target: Option<String>,
}

#[worker::send]
pub async fn post_settings_rotate_keys(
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
    let req: RotateKeysBody =
        match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
            Ok(p) => p,
            Err(r) => return r,
        };
    let target = req
        .target
        .as_deref()
        .unwrap_or("both")
        .trim()
        .to_ascii_lowercase();
    let mut patch = Map::new();
    let mut rotated = Map::new();

    if matches!(
        target.as_str(),
        "both" | "all" | "ingest" | "api_key" | "ingest_api_key"
    ) {
        let new_api = generate_random_secret("pp_live_", 16, &mut fill_random_bytes);
        patch.insert("ingest_api_key".to_string(), Value::String(new_api.clone()));
        rotated.insert("ingest_api_key".to_string(), Value::String(new_api));
    }
    if matches!(
        target.as_str(),
        "both" | "all" | "ingest" | "hmac" | "hmac_secret" | "ingest_hmac_secret"
    ) {
        let new_hmac = generate_random_secret("whsec_", 16, &mut fill_random_bytes);
        patch.insert(
            "ingest_hmac_secret".to_string(),
            Value::String(new_hmac.clone()),
        );
        rotated.insert("ingest_hmac_secret".to_string(), Value::String(new_hmac));
    }
    if matches!(target.as_str(), "staff" | "staff_token" | "staff_viewer_token") {
        let new_staff = generate_random_secret("stf_", 16, &mut fill_random_bytes);
        patch.insert(
            "staff_viewer_token".to_string(),
            Value::String(new_staff.clone()),
        );
        rotated.insert("staff_viewer_token".to_string(), Value::String(new_staff));
    }
    if matches!(target.as_str(), "mcp" | "mcp_key" | "mcp_api_key") {
        let new_mcp = generate_random_secret("mcp_live_", 16, &mut fill_random_bytes);
        patch.insert("mcp_api_key".to_string(), Value::String(new_mcp.clone()));
        rotated.insert("mcp_api_key".to_string(), Value::String(new_mcp));
    }

    if patch.is_empty() {
        return error_json(StatusCode::BAD_REQUEST, "Loại khoá cần xoay vòng không hợp lệ");
    }

    let env_cfg = state.env.runtime_env_config();
    let iso = now_iso();
    let updated = match update_settings(&ctx.db, &patch, &env_cfg, &iso, &mut fill_random_bytes).await
    {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::BAD_REQUEST, &e),
    };
    if patch.contains_key("staff_viewer_token") {
        revoke_staff_realtime_sockets(&state.env).await;
        let _ = delete_staff_push_subscriptions(&ctx.db, &iso).await;
    }

    json_response(
        &serde_json::json!({
            "data": redact_settings_for_client(updated),
            "rotated": rotated,
        }),
        StatusCode::OK,
        &[],
    )
}

#[derive(Deserialize, Default)]
pub struct TestTelegramBody {
    bot_token: Option<String>,
    chat_id: Option<String>,
    message: Option<String>,
}

#[worker::send]
pub async fn post_settings_test_telegram(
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
    let req: TestTelegramBody =
        match read_bounded_json_body(&headers, body, MAX_ADMIN_JSON_BYTES).await {
            Ok(p) => p,
            Err(r) => return r,
        };
    let env_cfg = state.env.runtime_env_config();
    let settings = match get_settings(&ctx.db, &env_cfg, &now_iso(), &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let has_custom_override = req
        .bot_token
        .as_deref()
        .map(str::trim)
        .is_some_and(|t| !t.is_empty() && !is_masked_secret_placeholder(t))
        || req
            .chat_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|c| !c.is_empty())
        || req
            .message
            .as_deref()
            .map(str::trim)
            .is_some_and(|m| !m.is_empty());

    let (ok, desc) = if has_custom_override {
        let bot_token = match req.bot_token.as_deref().map(str::trim) {
            Some(t) if !t.is_empty() && !is_masked_secret_placeholder(t) => t.to_string(),
            _ => settings.telegram_bot_token.clone(),
        };
        let chat_id = match req.chat_id.as_deref().map(str::trim) {
            Some(c) if !c.is_empty() => c.to_string(),
            _ => settings.telegram_chat_id.clone(),
        };
        let text = req
            .message
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("✅ <b>Pay Personal</b>: Kết nối Telegram Bot hoạt động bình thường!");
        send_telegram_message(&bot_token, &chat_id, text).await
    } else {
        let prefix = settings
            .order_prefixes
            .first()
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("DH");
        let iso = now_iso();
        let sample_tx = TransactionRecord {
            id: 999_999,
            order_id: Some(format!("{prefix}8888")),
            reference_code: Some("FT260000111222".to_string()),
            amount: 150_000,
            bank_code: "ACB".to_string(),
            bank_name: "ACB".to_string(),
            account_number: Some("1234567890".to_string()),
            sender_name: Some("TEST PAY PERSONAL".to_string()),
            transaction_type: TransactionDirection::Credit,
            transaction_date: iso.clone(),
            description: Some(format!("{prefix}8888 kiem tra ket noi Telegram")),
            balance_after: Some(5_000_000),
            source: "webhook".to_string(),
            webhook_status: "success".to_string(),
            raw_data: None,
            created_at: iso,
            tags: None,
            exclude_from_report: false,
            deliveries: None,
        };
        send_telegram_transaction_alert(&settings, &sample_tx).await
    };
    json_response(
        &serde_json::json!({ "data": { "ok": ok, "description": desc } }),
        if ok { StatusCode::OK } else { StatusCode::BAD_REQUEST },
        &[],
    )
}

#[derive(Deserialize, Default)]
pub struct SandboxQuery {
    commit: Option<String>,
}

#[worker::send]
pub async fn post_sandbox_simulate(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<SandboxQuery>,
    body: Body,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    if let Some(cl) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
    {
        if cl > MAX_SANDBOX_RAW_BYTES {
            return error_json(StatusCode::PAYLOAD_TOO_LARGE, "Payload vượt quá giới hạn 2 MiB");
        }
    }
    let Ok(bytes) = to_bytes(body, MAX_SANDBOX_RAW_BYTES).await else {
        return error_json(StatusCode::PAYLOAD_TOO_LARGE, "Payload vượt quá giới hạn 2 MiB");
    };
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let raw_str = String::from_utf8_lossy(&bytes);
    let trimmed = raw_str.trim_start();
    let env_cfg = state.env.runtime_env_config();
    let now = now_ms();
    let iso = epoch_ms_to_iso(now);
    let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let prefixes = resolve_merged_order_prefixes(&ctx.db, &settings).await;
    let query_commit = matches!(q.commit.as_deref(), Some("1") | Some("true"));

    let is_raw_mime = ct.contains("message/rfc822")
        || (!ct.contains("application/json") && !trimmed.starts_with('{'));
    let ai_hook = WorkerAiRefineHook::new(state.env.clone());

    if is_raw_mime {
        if query_commit {
            match ingest_raw_mime_email(
                &ctx.db,
                &env_cfg,
                &bytes,
                None,
                None,
                None,
                false,
                &ai_hook,
                now,
                &mut fill_random_bytes,
            )
            .await
            {
                Ok(res) => {
                    run_pending_dispatches(state.env.clone(), res.pending_dispatches).await;
                    return json_response(&serde_json::json!({ "data": res.outcome }), StatusCode::OK, &[]);
                }
                Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
            }
        } else {
            let mime = parse_mime_email(&bytes);
            let parsed = parse_bank_email(
                &mime.from_address,
                &mime.subject,
                Some(&mime.text),
                Some(&mime.html),
                Some(&prefixes),
            );
            return json_response(
                &serde_json::json!({
                    "data": {
                        "dry_run": true,
                        "mode": "email_mime",
                        "from": mime.from_address,
                        "subject": mime.subject,
                        "parsed": parsed,
                    }
                }),
                StatusCode::OK,
                &[],
            );
        }
    }

    let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
        return error_json(StatusCode::BAD_REQUEST, "Payload JSON sandbox không hợp lệ");
    };
    let Some(obj) = val.as_object() else {
        return error_json(StatusCode::BAD_REQUEST, "Payload JSON phải là object");
    };

    let commit = query_commit
        || obj
            .get("commit")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
    let mode = obj
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("webhook");

    if let Some(raw_eml) = obj.get("raw_email").and_then(|v| v.as_str()) {
        if commit {
            match ingest_raw_mime_email(
                &ctx.db,
                &env_cfg,
                raw_eml.as_bytes(),
                None,
                None,
                None,
                false,
                &ai_hook,
                now,
                &mut fill_random_bytes,
            )
            .await
            {
                Ok(res) => {
                    run_pending_dispatches(state.env.clone(), res.pending_dispatches).await;
                    return json_response(&serde_json::json!({ "data": res.outcome }), StatusCode::OK, &[]);
                }
                Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
            }
        }
        let mime = parse_mime_email(raw_eml.as_bytes());
        let parsed = parse_bank_email(
            &mime.from_address,
            &mime.subject,
            Some(&mime.text),
            Some(&mime.html),
            Some(&prefixes),
        );
        return json_response(
            &serde_json::json!({
                "data": { "dry_run": true, "mode": "email_mime", "from": mime.from_address, "subject": mime.subject, "parsed": parsed }
            }),
            StatusCode::OK,
            &[],
        );
    }

    if mode == "email" {
        let from = obj.get("from").and_then(|v| v.as_str()).unwrap_or("");
        let to = obj.get("to").and_then(|v| v.as_str()).unwrap_or("");
        let subject = obj.get("subject").and_then(|v| v.as_str()).unwrap_or("");
        let text = obj.get("text").and_then(|v| v.as_str()).unwrap_or("");
        let html = obj.get("html").and_then(|v| v.as_str()).unwrap_or("");
        let msg_id = obj.get("message_id").and_then(|v| v.as_str());
        if commit {
            match ingest_json_email(
                &ctx.db,
                &env_cfg,
                JsonEmailInput {
                    from: Some(from),
                    to: Some(to),
                    subject: Some(subject),
                    text: Some(text),
                    html: Some(html),
                    message_id: msg_id,
                },
                &ai_hook,
                now,
                &mut fill_random_bytes,
            )
            .await
            {
                Ok(res) => {
                    run_pending_dispatches(state.env.clone(), res.pending_dispatches).await;
                    return json_response(&serde_json::json!({ "data": res.outcome }), StatusCode::OK, &[]);
                }
                Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
            }
        }
        let parsed = parse_bank_email(from, subject, Some(text), Some(html), Some(&prefixes));
        return json_response(
            &serde_json::json!({
                "data": { "status": "dry_run", "parsed": parsed }
            }),
            StatusCode::OK,
            &[],
        );
    }

    // Webhook simulation (JSON object or nested string)
    let raw_payload_map: Map<String, Value> = match obj.get("webhook_payload") {
        Some(Value::Object(m)) => m.clone(),
        Some(Value::String(s)) => {
            parse_inbound_webhook_body(s, "text/plain").unwrap_or_else(|| obj.clone())
        }
        _ => obj.clone(),
    };
    let raw_payload_str = serde_json::to_string(&raw_payload_map).unwrap_or_else(|_| "{}".into());

    if commit {
        match ingest_webhook_json(
            &ctx.db,
            &env_cfg,
            &raw_payload_str,
            &raw_payload_map,
            &ai_hook,
            now,
            &mut fill_random_bytes,
        )
        .await
        {
            Ok(res) => {
                run_pending_dispatches(state.env.clone(), res.pending_dispatches).await;
                return json_response(&serde_json::json!({ "data": res.outcome }), StatusCode::OK, &[]);
            }
            Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
        }
    }

    let unwrapped = unwrap_nested_notification_json(&raw_payload_map);
    let free_text = unwrapped
        .get("message")
        .or_else(|| unwrapped.get("text"))
        .or_else(|| unwrapped.get("body"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let segments = split_notification_batch(free_text);
    if segments.len() > 1 {
        let sender = unwrapped
            .get("sender")
            .and_then(|v| v.as_str())
            .unwrap_or("Webhook");
        let title = unwrapped.get("title").and_then(|v| v.as_str());
        let mut batch = Vec::with_capacity(segments.len());
        for seg in &segments {
            let initial = parse_bank_notification(sender, title, seg, Some(&prefixes));
            let refined = ai_hook
                .maybe_refine(
                    &settings,
                    sender,
                    title.unwrap_or(""),
                    seg,
                    initial,
                    &prefixes,
                )
                .await;
            batch.push(refined);
        }
        let msg = format!("Tách được {} thông báo từ chuỗi gộp", batch.len());
        return json_response(
            &serde_json::json!({
                "data": {
                    "status": "dry_run",
                    "message": msg,
                    "parsed": batch.first(),
                    "batch_count": batch.len(),
                    "batch_parsed": batch,
                }
            }),
            StatusCode::OK,
            &[],
        );
    }

    let envelope = parse_webhook_payload(&unwrapped, &prefixes);
    let is_batch_candidate = !unwrapped.contains_key("transaction")
        && !unwrapped.contains_key("transferAmount")
        && !unwrapped.contains_key("gateway")
        && !unwrapped.contains_key("amount");
    let refined_parsed = if is_batch_candidate {
        ai_hook
            .maybe_refine(
                &settings,
                &envelope.sender,
                envelope.subject.as_deref().unwrap_or(""),
                free_text,
                envelope.parsed,
                &prefixes,
            )
            .await
    } else {
        envelope.parsed
    };
    json_response(
        &serde_json::json!({
            "data": {
                "status": "dry_run",
                "parsed": refined_parsed,
                "batch_count": 1,
            }
        }),
        StatusCode::OK,
        &[],
    )
}
