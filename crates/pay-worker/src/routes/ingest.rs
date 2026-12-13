use axum::body::{to_bytes, Body};
use axum::response::Response;
use http::{header, HeaderMap, StatusCode};
use pay_core::crypto::{timing_safe_equal_str, verify_webhook_signature};
use pay_core::db::{check_login_rate_limit, get_settings, record_login_failure, DbExecutor};
use pay_core::pipeline::{
    ingest_json_email, ingest_raw_mime_email, ingest_webhook_json, parse_inbound_webhook_body,
    JsonEmailInput,
};
use pay_core::types::AppSettings;
use serde::Deserialize;

use crate::ai::WorkerAiRefineHook;

use crate::d1::D1Executor;
use crate::env::AppEnv;
use crate::js_shims::{fill_random_bytes, now_iso, now_ms, now_sec};
use crate::middleware::{error_json, error_json_with_headers, get_client_ip, json_response};
use crate::router::{AppState, State};

const MAX_WEBHOOK_BYTES: usize = 256 * 1024;
const MAX_EMAIL_BYTES: usize = 2 * 1024 * 1024;

pub(crate) async fn read_bounded_bytes(
    headers: &HeaderMap,
    body: Body,
    max_bytes: usize,
) -> Result<Vec<u8>, Response<Body>> {
    if let Some(cl) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
    {
        if cl > max_bytes {
            return Err(error_json(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Kích thước dữ liệu gửi lên vượt quá giới hạn cho phép",
            ));
        }
    }
    let bytes = to_bytes(body, max_bytes).await.map_err(|_| {
        error_json(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Kích thước dữ liệu gửi lên vượt quá giới hạn cho phép",
        )
    })?;
    Ok(bytes.to_vec())
}

fn extract_bearer_or_apikey(headers: &HeaderMap) -> Option<&str> {
    if let Some(k) = headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(k);
    }
    if let Some(k) = headers
        .get("x-webhook-secret")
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
    for prefix in ["Bearer ", "Apikey "] {
        if let Some(rest) = pay_core::strip_ascii_prefix_ci(auth, prefix) {
            let t = rest.trim();
            if !t.is_empty() {
                return Some(t);
            }
        }
    }
    None
}

pub(crate) async fn verify_ingest_auth(
    db: &dyn DbExecutor,
    env: &AppEnv,
    headers: &HeaderMap,
    raw_body: &str,
) -> Result<AppSettings, Response<Body>> {
    let ip = get_client_ip(headers);
    let rl_key = format!("tok:{ip}");
    let sec = now_sec();
    let iso = now_iso();
    if let Ok((allowed, retry_after)) = check_login_rate_limit(db, &rl_key, sec, &iso).await {
        if !allowed {
            let retry_s = retry_after.to_string();
            return Err(error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                "Quá nhiều yêu cầu xác thực không hợp lệ. Vui lòng thử lại sau.",
                &[("Retry-After", &retry_s)],
            ));
        }
    }

    let env_cfg = env.runtime_env_config();
    let settings = get_settings(db, &env_cfg, &iso, &mut fill_random_bytes)
        .await
        .map_err(|e| error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0))?;

    if let Some(cand) = extract_bearer_or_apikey(headers) {
        if !settings.ingest_api_key.is_empty()
            && timing_safe_equal_str(cand, &settings.ingest_api_key)
        {
            return Ok(settings);
        }
    }

    let sig_hdr = headers
        .get("x-sepay-signature")
        .or_else(|| headers.get("x-webhook-signature"))
        .or_else(|| headers.get("x-signature"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let ts_hdr = headers
        .get("x-sepay-timestamp")
        .or_else(|| headers.get("x-timestamp"))
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(sig) = sig_hdr {
        if !settings.ingest_hmac_secret.is_empty()
            && verify_webhook_signature(&settings.ingest_hmac_secret, raw_body, Some(sig), ts_hdr, sec)
        {
            return Ok(settings);
        }
    }

    let _ = record_login_failure(db, &rl_key, sec, &iso).await;
    Err(error_json(
        StatusCode::UNAUTHORIZED,
        "Unauthorized: API key hoặc chữ ký HMAC không hợp lệ",
    ))
}

#[worker::send]
pub async fn post_ingest_webhook(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let bytes = match read_bounded_bytes(&headers, body, MAX_WEBHOOK_BYTES).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let raw_body = match std::str::from_utf8(&bytes) {
        Ok(s) => s,
        Err(_) => return error_json(StatusCode::BAD_REQUEST, "Payload UTF-8 không hợp lệ"),
    };

    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "D1 binding missing");
    };
    let db = D1Executor::new(d1_raw);

    if let Err(resp) = verify_ingest_auth(&db, &state.env, &headers, raw_body).await {
        return resp;
    }

    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    // Shortcuts can send Form fields using either URL encoding or multipart.
    // Verify the original request above before decoding either representation.
    let parsed = if ct.split(';').next().is_some_and(|mime| {
        mime.trim().eq_ignore_ascii_case("multipart/form-data")
    }) {
        let input = serde_json::json!({ "raw": raw_body, "contentType": ct });
        match super::shared::invoke(&state.env.raw, "readShortcutForm", &input).await {
            Some((StatusCode::OK, serde_json::Value::Object(fields))) => Some(fields),
            _ => None,
        }
    } else {
        parse_inbound_webhook_body(raw_body, ct)
    };
    let Some(raw_map) = parsed else {
        return error_json(StatusCode::BAD_REQUEST, "Payload webhook không hợp lệ");
    };

    let env_cfg = state.env.bank_ingress_config();
    let ai_hook = WorkerAiRefineHook::new(state.env.clone());
    match ingest_webhook_json(
        &db,
        &env_cfg,
        raw_body,
        &raw_map,
        &ai_hook,
        now_ms(),
        &mut fill_random_bytes,
    )
    .await
    {
        Ok(res) => {
            state.spawn_pending_dispatches(res.pending_dispatches);
            let mut val = serde_json::to_value(&res.outcome)
                .unwrap_or_else(|_| serde_json::json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("success".to_string(), serde_json::Value::Bool(true));
            }
            json_response(&val, StatusCode::OK, &[])
        }
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[derive(Deserialize)]
struct JsonEmailBody {
    from: Option<String>,
    to: Option<String>,
    subject: Option<String>,
    text: Option<String>,
    html: Option<String>,
    message_id: Option<String>,
}

#[worker::send]
pub async fn post_ingest_email(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let bytes = match read_bounded_bytes(&headers, body, MAX_EMAIL_BYTES).await {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let raw_str = String::from_utf8_lossy(&bytes);

    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "D1 binding missing");
    };
    let db = D1Executor::new(d1_raw);

    if let Err(resp) = verify_ingest_auth(&db, &state.env, &headers, &raw_str).await {
        return resp;
    }

    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let trimmed = raw_str.trim_start();
    let treat_as_mime = ct.contains("message/rfc822")
        || ct.contains("text/plain")
        || (!ct.contains("application/json") && !trimmed.starts_with('{'));

    let env_cfg = state.env.bank_ingress_config();
    let now = now_ms();
    let ai_hook = WorkerAiRefineHook::new(state.env.clone());
    let result = if treat_as_mime {
        ingest_raw_mime_email(
            &db,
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
    } else {
        let Ok(parsed) = serde_json::from_slice::<JsonEmailBody>(&bytes) else {
            return error_json(StatusCode::BAD_REQUEST, "Payload email JSON không hợp lệ");
        };
        ingest_json_email(
            &db,
            &env_cfg,
            JsonEmailInput {
                from: parsed.from.as_deref(),
                to: parsed.to.as_deref(),
                subject: parsed.subject.as_deref(),
                text: parsed.text.as_deref(),
                html: parsed.html.as_deref(),
                message_id: parsed.message_id.as_deref(),
            },
            &ai_hook,
            now,
            &mut fill_random_bytes,
        )
        .await
    };

    match result {
        Ok(res) => {
            state.spawn_pending_dispatches(res.pending_dispatches);
            let mut val = serde_json::to_value(&res.outcome)
                .unwrap_or_else(|_| serde_json::json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("success".to_string(), serde_json::Value::Bool(true));
            }
            json_response(&val, StatusCode::OK, &[])
        }
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}
