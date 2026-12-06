use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::response::Response;
use http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode, Uri};
use pay_core::banks::find_bank;
use pay_core::crypto::timing_safe_equal_str;
use pay_core::db::{
    check_login_rate_limit, get_settings, get_transaction_detail, list_bank_accounts,
    list_sepay_api_transactions, record_login_failure, CachedApiKey, DbExecutor,
    SepayApiTxFilters,
};
use pay_core::dispatcher::format_vietnam_sql_datetime;
use pay_core::open_api::is_tx_visible_to_key;
use pay_core::types::{OpenApiScope, TransactionDirection, TransactionRecord};
use serde::Deserialize;

use crate::d1::D1Executor;
use crate::js_shims::{fill_random_bytes, now_iso, now_ms, now_sec};
use crate::middleware::{apply_security_headers, get_client_ip, request_origin};
use crate::open_api_cache::{authenticate_open_api_key, OpenApiAuthResult};
use crate::router::AppState;

fn build_sepay_cors_headers(
    cors_origin: Option<&str>,
    rate_remaining: Option<i64>,
) -> Vec<(&'static str, String)> {
    let mut out = Vec::new();
    if let Some(origin) = cors_origin.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(("access-control-allow-origin", origin.to_string()));
        out.push((
            "access-control-expose-headers",
            "X-RateLimit-Remaining".to_string(),
        ));
        out.push(("vary", "Origin".to_string()));
    }
    if let Some(rem) = rate_remaining {
        out.push(("x-ratelimit-remaining", rem.to_string()));
    }
    out
}

fn sepay_json<T: serde::Serialize>(
    cors_origin: Option<&str>,
    rate_remaining: Option<i64>,
    status: StatusCode,
    payload: &T,
    extra: &[(&str, &str)],
) -> Response<Body> {
    let body = serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string());
    let mut resp = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .unwrap();
    apply_security_headers(resp.headers_mut());
    for (k, v) in build_sepay_cors_headers(cors_origin, rate_remaining) {
        if let (Ok(hk), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(&v),
        ) {
            resp.headers_mut().insert(hk, hv);
        }
    }
    for &(k, v) in extra {
        if let (Ok(hk), Ok(hv)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            resp.headers_mut().insert(hk, hv);
        }
    }
    resp
}

#[worker::send]
pub async fn options_sepay_cors(headers: HeaderMap) -> Response<Body> {
    let req_origin = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("*");
    let mut resp = Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header("access-control-allow-origin", req_origin)
        .header("access-control-allow-methods", "GET, OPTIONS")
        .header(
            "access-control-allow-headers",
            "Authorization, X-Api-Key, Content-Type",
        )
        .header("access-control-max-age", "86400")
        .header("vary", "Origin")
        .body(Body::empty())
        .unwrap();
    apply_security_headers(resp.headers_mut());
    resp
}

fn has_forbidden_query_key(uri: &Uri) -> bool {
    let Some(q) = uri.query() else {
        return false;
    };
    for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
        let key_lower = k.to_ascii_lowercase();
        if matches!(
            key_lower.as_str(),
            "api_key" | "apikey" | "token" | "access_token" | "accesstoken" | "key"
        ) || v.starts_with("ppk_")
        {
            return true;
        }
    }
    false
}

fn extract_sepay_pull_token(headers: &HeaderMap) -> Option<&str> {
    if let Some(k) = headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(k);
    }
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)?;
    if auth.len() > 7 && auth[..7].eq_ignore_ascii_case("Bearer ") {
        let t = auth[7..].trim();
        if !t.is_empty() {
            return Some(t);
        }
    }
    if auth.len() > 7 && auth[..7].eq_ignore_ascii_case("Apikey ") {
        let t = auth[7..].trim();
        if !t.is_empty() {
            return Some(t);
        }
    }
    None
}

struct SepayAuthOk {
    api_key: Option<CachedApiKey>,
    cors_origin: Option<String>,
    rate_remaining: Option<i64>,
}

async fn verify_sepay_pull_auth(
    db: &dyn DbExecutor,
    state: &AppState,
    uri: &Uri,
    headers: &HeaderMap,
) -> Result<SepayAuthOk, Response<Body>> {
    if has_forbidden_query_key(uri) {
        return Err(sepay_json(
            None,
            None,
            StatusCode::UNAUTHORIZED,
            &serde_json::json!({
                "status": 401,
                "error": "Không được truyền API key qua URL query string",
                "messages": { "success": false }
            }),
            &[],
        ));
    }

    if let Some(tok) = extract_sepay_pull_token(headers) {
        if tok.starts_with("ppk_") {
            let (origin, _) = request_origin(uri, headers);
            let ip = get_client_ip(headers);
            let iso = now_iso();
            match authenticate_open_api_key(
                db,
                headers,
                uri,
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
                } => {
                    return Ok(SepayAuthOk {
                        api_key: Some(key),
                        cors_origin,
                        rate_remaining: Some(rate_remaining),
                    })
                }
                OpenApiAuthResult::Err {
                    status,
                    body,
                    retry_after,
                    cors_origin,
                } => {
                    let st = StatusCode::from_u16(status).unwrap_or(StatusCode::UNAUTHORIZED);
                    let ra = retry_after.map(|r| r.to_string());
                    let extra: Vec<(&str, &str)> = ra
                        .as_deref()
                        .map(|s| vec![("Retry-After", s)])
                        .unwrap_or_default();
                    return Err(sepay_json(
                        cors_origin.as_deref(),
                        None,
                        st,
                        &serde_json::json!({
                            "status": status,
                            "error": body.error,
                            "code": body.code,
                            "messages": { "success": false }
                        }),
                        &extra,
                    ));
                }
            }
        }
    }

    let ip = get_client_ip(headers);
    let rl_key = format!("tok:{ip}");
    let sec = now_sec();
    let iso = now_iso();
    if let Ok((allowed, retry_after)) = check_login_rate_limit(db, &rl_key, sec, &iso).await {
        if !allowed {
            let retry_s = retry_after.to_string();
            return Err(sepay_json(
                None,
                None,
                StatusCode::TOO_MANY_REQUESTS,
                &serde_json::json!({
                    "status": 429,
                    "error": "Too Many Requests",
                    "messages": { "success": false }
                }),
                &[("Retry-After", &retry_s)],
            ));
        }
    }

    let env_cfg = state.env.runtime_env_config();
    let settings = get_settings(db, &env_cfg, &iso, &mut fill_random_bytes)
        .await
        .map_err(|e| {
            sepay_json(
                None,
                None,
                StatusCode::INTERNAL_SERVER_ERROR,
                &serde_json::json!({ "status": 500, "error": e.0, "messages": { "success": false } }),
                &[],
            )
        })?;

    if let Some(tok) = extract_sepay_pull_token(headers) {
        if !settings.ingest_api_key.is_empty()
            && timing_safe_equal_str(tok, &settings.ingest_api_key)
        {
            return Ok(SepayAuthOk {
                api_key: None,
                cors_origin: None,
                rate_remaining: None,
            });
        }
    }

    let _ = record_login_failure(db, &rl_key, sec, &iso).await;
    Err(sepay_json(
        None,
        None,
        StatusCode::UNAUTHORIZED,
        &serde_json::json!({
            "status": 401,
            "error": "Unauthorized",
            "messages": { "success": false }
        }),
        &[],
    ))
}

fn format_sepay_tx(
    tx: &TransactionRecord,
    fallback_ms: i64,
    allow_sensitive: bool,
) -> serde_json::Value {
    let is_debit = tx.transaction_type == TransactionDirection::Debit;
    let amount_in = if is_debit {
        "0".to_string()
    } else {
        tx.amount.to_string()
    };
    let amount_out = if is_debit {
        tx.amount.to_string()
    } else {
        "0".to_string()
    };
    let accumulated = if allow_sensitive {
        tx.balance_after
            .map(|b| b.to_string())
            .unwrap_or_else(|| "0".to_string())
    } else {
        "0".to_string()
    };
    serde_json::json!({
        "id": tx.id.to_string(),
        "bank_brand_name": tx.bank_name,
        "account_number": tx.account_number.clone().unwrap_or_default(),
        "transaction_date": format_vietnam_sql_datetime(Some(&tx.transaction_date), fallback_ms),
        "amount_out": amount_out,
        "amount_in": amount_in,
        "accumulated": accumulated,
        "transaction_content": tx.description.clone().unwrap_or_default(),
        "reference_number": tx.reference_code.clone().unwrap_or_default(),
        "code": tx.order_id,
        "sub_account": serde_json::Value::Null,
        "bank_account_id": tx.bank_code,
    })
}

#[derive(Deserialize, Default)]
pub struct SepayListQuery {
    account_number: Option<String>,
    transaction_date_min: Option<String>,
    transaction_date_max: Option<String>,
    since_id: Option<i64>,
    limit: Option<i64>,
    reference_number: Option<String>,
    amount_in: Option<i64>,
    amount_out: Option<i64>,
}

#[worker::send]
pub async fn get_sepay_transactions_list(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<SepayListQuery>,
) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return sepay_json(
            None,
            None,
            StatusCode::INTERNAL_SERVER_ERROR,
            &serde_json::json!({ "status": 500, "error": "D1 binding missing", "messages": { "success": false } }),
            &[],
        );
    };
    let db = D1Executor::new(d1_raw);
    let auth = match verify_sepay_pull_auth(&db, &state, &uri, &headers).await {
        Ok(k) => k,
        Err(r) => return r,
    };

    let req_limit = q.limit.unwrap_or(50).clamp(1, 200);
    let fetch_limit = if auth.api_key.is_some() {
        (req_limit * 4).clamp(req_limit, 200)
    } else {
        req_limit
    };
    let filters = SepayApiTxFilters {
        account_number: q.account_number.as_deref(),
        transaction_date_min: q.transaction_date_min.as_deref(),
        transaction_date_max: q.transaction_date_max.as_deref(),
        since_id: q.since_id,
        limit: Some(fetch_limit),
        reference_number: q.reference_number.as_deref(),
        amount_in: q.amount_in,
        amount_out: q.amount_out,
    };
    let now = now_ms();
    match list_sepay_api_transactions(&db, filters, &now_iso()).await {
        Ok(rows) => {
            let allow_sensitive = auth.api_key.as_ref().is_none_or(|k| k.allow_sensitive);
            let txs: Vec<_> = rows
                .iter()
                .filter(|t| {
                    auth.api_key
                        .as_ref()
                        .is_none_or(|k| is_tx_visible_to_key(t, &k.filter_config()))
                })
                .take(req_limit as usize)
                .map(|t| format_sepay_tx(t, now, allow_sensitive))
                .collect();
            sepay_json(
                auth.cors_origin.as_deref(),
                auth.rate_remaining,
                StatusCode::OK,
                &serde_json::json!({
                    "status": 200,
                    "error": serde_json::Value::Null,
                    "messages": { "success": true },
                    "transactions": txs,
                }),
                &[],
            )
        }
        Err(e) => sepay_json(
            auth.cors_origin.as_deref(),
            auth.rate_remaining,
            StatusCode::INTERNAL_SERVER_ERROR,
            &serde_json::json!({ "status": 500, "error": e.0, "messages": { "success": false } }),
            &[],
        ),
    }
}

#[worker::send]
pub async fn get_sepay_transaction_details(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<i64>,
) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return sepay_json(
            None,
            None,
            StatusCode::INTERNAL_SERVER_ERROR,
            &serde_json::json!({ "status": 500, "error": "D1 binding missing", "messages": { "success": false } }),
            &[],
        );
    };
    let db = D1Executor::new(d1_raw);
    let auth = match verify_sepay_pull_auth(&db, &state, &uri, &headers).await {
        Ok(k) => k,
        Err(r) => return r,
    };
    let now = now_ms();
    let allow_sensitive = auth.api_key.as_ref().is_none_or(|k| k.allow_sensitive);
    match get_transaction_detail(&db, id, &now_iso()).await {
        Ok(Some(tx))
            if auth
                .api_key
                .as_ref()
                .is_none_or(|k| is_tx_visible_to_key(&tx, &k.filter_config())) =>
        {
            sepay_json(
                auth.cors_origin.as_deref(),
                auth.rate_remaining,
                StatusCode::OK,
                &serde_json::json!({
                    "status": 200,
                    "error": serde_json::Value::Null,
                    "messages": { "success": true },
                    "transaction": format_sepay_tx(&tx, now, allow_sensitive),
                }),
                &[],
            )
        }
        Ok(Some(_)) | Ok(None) => sepay_json(
            auth.cors_origin.as_deref(),
            auth.rate_remaining,
            StatusCode::NOT_FOUND,
            &serde_json::json!({
                "status": 404,
                "error": "Transaction not found",
                "messages": { "success": false },
            }),
            &[],
        ),
        Err(e) => sepay_json(
            auth.cors_origin.as_deref(),
            auth.rate_remaining,
            StatusCode::INTERNAL_SERVER_ERROR,
            &serde_json::json!({ "status": 500, "error": e.0, "messages": { "success": false } }),
            &[],
        ),
    }
}

#[worker::send]
pub async fn get_sepay_bankaccounts_list(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return sepay_json(
            None,
            None,
            StatusCode::INTERNAL_SERVER_ERROR,
            &serde_json::json!({ "status": 500, "error": "D1 binding missing", "messages": { "success": false } }),
            &[],
        );
    };
    let db = D1Executor::new(d1_raw);
    let auth = match verify_sepay_pull_auth(&db, &state, &uri, &headers).await {
        Ok(k) => k,
        Err(r) => return r,
    };

    match list_bank_accounts(&db, &now_iso()).await {
        Ok(accounts) => {
            let formatted: Vec<_> = accounts
                .into_iter()
                .filter(|acc| {
                    auth.api_key.as_ref().is_none_or(|k| {
                        k.allowed_banks.is_empty()
                            || k.allowed_banks
                                .iter()
                                .any(|b| b.eq_ignore_ascii_case(acc.bank_code.trim()))
                    })
                })
                .map(|acc| {
                    let bank = find_bank(Some(&acc.bank_code));
                    serde_json::json!({
                        "id": acc.id.to_string(),
                        "account_holder_name": acc.account_holder,
                        "account_number": acc.account_number,
                        "accumulated": "0",
                        "last_transaction": serde_json::Value::Null,
                        "label": format!("{} ({})", acc.bank_name, acc.account_number),
                        "active": "1",
                        "created_at": acc.created_at,
                        "bank_short_name": bank.map(|b| b.short_name).unwrap_or(&acc.bank_name),
                        "bank_full_name": bank.map(|b| b.name).unwrap_or(&acc.bank_name),
                        "bank_bin": acc.bank_bin,
                        "bank_code": acc.bank_code,
                    })
                })
                .collect();
            sepay_json(
                auth.cors_origin.as_deref(),
                auth.rate_remaining,
                StatusCode::OK,
                &serde_json::json!({
                    "status": 200,
                    "error": serde_json::Value::Null,
                    "messages": { "success": true },
                    "bankaccounts": formatted,
                }),
                &[],
            )
        }
        Err(e) => sepay_json(
            auth.cors_origin.as_deref(),
            auth.rate_remaining,
            StatusCode::INTERNAL_SERVER_ERROR,
            &serde_json::json!({ "status": 500, "error": e.0, "messages": { "success": false } }),
            &[],
        ),
    }
}
