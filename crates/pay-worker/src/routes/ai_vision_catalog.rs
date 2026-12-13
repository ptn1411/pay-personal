use axum::body::Body;
use axum::extract::Query;
use axum::response::Response;
use http::{header, HeaderMap, Method, StatusCode, Uri};
use pay_core::catalog::{inspect_catalog_payload, sanitize_catalog_mapping};
use pay_core::crypto::sha256_hex;
use pay_core::db::{
    consume_action_rate_limit, ensure_schema, epoch_ms_to_iso, get_settings,
    get_universal_parser_config, resolve_runtime_secrets, DbError, DbExecutor, DbValue,
};
use pay_core::matches_if_none_match;
use pay_core::openai_compat::{
    resolve_open_ai_endpoints, resolve_origin_bound_secret, resolve_submitted_ai_api_key,
};
use pay_core::parser::parse_bank_notification;
use pay_core::types::{AiProviderMode, AppSettings};
use pay_core::version::{normalize_upstream_repo, APP_VERSION};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

use crate::ai::{
    classify_with_workers_ai, fetch_openai_compatible_models, is_ai_runtime_available,
};
use crate::catalog_fetcher::{
    fetch_remote_catalog_payload, fetch_remote_logo_data_url, load_merged_catalog,
};
use crate::d1::D1Executor;
use crate::js_shims::{fill_random_bytes, get_edge_cache, now_iso, now_ms, now_sec};
use crate::middleware::{
    apply_security_headers, error_json, error_json_with_headers, get_client_ip,
    is_same_origin_mutation, json_response, read_bounded_json_body, request_origin,
    resolve_admin_auth, verify_staff_token,
};
use crate::router::{AppState, State};
use crate::tts::synthesize_vietnamese_speech;
use crate::updater::check_system_version;
use crate::vision::{scan_menu_image_with_vision, verify_transfer_receipt_image};

const MAX_VISION_JSON_BYTES: usize = 2_306_867; // Math.floor(2.2 * 1024 * 1024)

struct AdminReqCtx {
    db: D1Executor,
    ip: String,
    allow_local: bool,
}

async fn require_admin(
    state: &AppState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
) -> Result<AdminReqCtx, Response<Body>> {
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
            "Yêu cầu chéo nguồn bị từ chối",
        ));
    }
    let env_cfg = state.env.runtime_env_config();
    let iso = now_iso();
    let secrets = resolve_runtime_secrets(&db, &env_cfg, &iso, &mut fill_random_bytes)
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
            "Phiên đăng nhập hết hạn hoặc chưa xác thực",
        ));
    }
    let _ = ensure_schema(&db, &iso).await;
    Ok(AdminReqCtx {
        db,
        ip: get_client_ip(headers),
        allow_local: state.env.allow_local_webhooks(),
    })
}

#[worker::send]
pub async fn get_system_version(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let force = q.get("force").map(|s| s.trim()) == Some("1");
    if force {
        if let Ok((allowed, retry_after)) = consume_action_rate_limit(
            &ctx.db,
            &format!("ver_force:{}", ctx.ip),
            6,
            60,
            now_sec(),
            &now_iso(),
        )
        .await
        {
            if !allowed {
                let retry_s = retry_after.to_string();
                return error_json_with_headers(
                    StatusCode::TOO_MANY_REQUESTS,
                    &format!(
                        "Kiểm tra phiên bản quá nhanh. Vui lòng thử lại sau {retry_after} giây."
                    ),
                    &[("Retry-After", &retry_s)],
                );
            }
        }
    }

    let status = check_system_version(&state.env, force).await;
    json_response(&json!({ "data": status }), StatusCode::OK, &[])
}

// This snapshot can be included in a user-generated issue. Only expose counts
// and explicitly selected configuration flags, never settings or event rows.
async fn diagnostic_snapshot(state: &AppState, db: &D1Executor) -> Result<Value, DbError> {
    let ts = now_ms();
    let iso = epoch_ms_to_iso(ts);
    let cfg = state.env.runtime_env_config();
    let settings = get_settings(db, &cfg, &iso, &mut fill_random_bytes).await?;
    let parser = get_universal_parser_config(db, &iso, ts).await?;
    let cutoff = epoch_ms_to_iso(ts - 86_400_000);
    let counts = db
        .query_one(
            "SELECT
              (SELECT COUNT(*) FROM bank_accounts) AS bank_accounts_count,
              (SELECT COUNT(*) FROM webhooks WHERE is_active=1) AS active_webhooks_count,
              (SELECT COUNT(*) FROM webhook_deliveries WHERE status IN ('pending','dead')
                AND created_at >= ?) AS failed_deliveries_24h,
              (SELECT COUNT(*) FROM inbound_events WHERE status='skipped'
                AND received_at >= ?) AS skipped_inbound_24h",
            &[DbValue::Text(cutoff.clone()), DbValue::Text(cutoff)],
        )
        .await?
        .ok_or_else(|| DbError("Missing diagnostic counters".into()))?;
    let mut snapshot = json!({
        "app_version": APP_VERSION,
        "upstream_repo": normalize_upstream_repo(state.env.str_opt("UPSTREAM_REPO").as_deref()),
        "generated_at": iso,
        "fts5_active": ensure_schema(db, &iso).await?,
        "strict_email_whitelist": settings.strict_email_whitelist,
        "allowed_senders_count": settings.allowed_email_senders.len(),
        "ai_provider": settings.ai_provider,
        "ai_fallback_enabled": settings.ai_fallback_enabled,
        "universal_builtin_fallback": parser.builtin_fallback_enabled,
        "universal_active_rules_count": parser.rules.iter().filter(|r| r.enabled).count(),
        "universal_total_rules_count": parser.rules.len(),
        "mcp_enabled": settings.mcp_enabled,
        "staff_viewer_enabled": settings.staff_viewer_enabled,
        "edge_capabilities": state.env.edge_capabilities(),
    });
    snapshot.as_object_mut().unwrap().extend(counts);
    Ok(snapshot)
}

#[worker::send]
pub async fn get_system_diagnostics(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    match diagnostic_snapshot(&state, &ctx.db).await {
        Ok(data) => json_response(&json!({ "data": data }), StatusCode::OK, &[]),
        Err(_) => error_json(StatusCode::INTERNAL_SERVER_ERROR, "Không thể lấy chẩn đoán hệ thống."),
    }
}

#[worker::send]
pub async fn get_tts(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "D1 binding missing");
    };
    let db = D1Executor::new(d1_raw);
    let env_cfg = state.env.runtime_env_config();
    let iso = now_iso();
    let secrets = match resolve_runtime_secrets(&db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let (origin, _) = request_origin(&uri, &headers);
    let is_admin = resolve_admin_auth(
        &method,
        &headers,
        &origin,
        &db,
        &state.env,
        &secrets,
        state.ctx.as_deref(),
    )
    .await
    .authenticated;

    if is_admin && !super::data_management::module_enabled(&state, "voice").await {
        return error_json(StatusCode::FORBIDDEN, "Loa quản trị đang tắt.");
    }
    if !is_admin {
        let staff = verify_staff_token(&headers, &uri, &db, &state.env, false).await;
        if let Some(rl) = staff.rate_limited_response {
            return rl;
        }
        if !staff.ok {
            return error_json(
                StatusCode::UNAUTHORIZED,
                "Phiên đăng nhập hết hạn hoặc chưa xác thực",
            );
        }
    }

    let raw_text = q.get("text").map(|s| s.trim()).unwrap_or("");
    let voice = q
        .get("voice")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("google-vi");
    let char_len = raw_text.chars().count();
    if char_len == 0 || char_len > 800 {
        return error_json(
            StatusCode::BAD_REQUEST,
            "Nội dung TTS phải dài từ 1 đến 800 ký tự",
        );
    }

    let google_api_key = state.env.str_opt("GOOGLE_TTS_API_KEY");
    let tts_hash = sha256_hex(
        &json!(["tts-v2", voice, google_api_key.is_some(), raw_text]).to_string(),
    );
    let etag = format!("\"{}\"", &tts_hash[..32]);
    let cache_control = "private, max-age=86400";

    if matches_if_none_match(
        headers
            .get(header::IF_NONE_MATCH)
            .and_then(|v| v.to_str().ok()),
        &etag,
    ) {
        let mut res = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .header(header::CACHE_CONTROL, cache_control)
            .body(Body::empty())
            .unwrap();
        apply_security_headers(res.headers_mut());
        return res;
    }

    let edge_cache = get_edge_cache();
    let cache_key = format!("https://tts-cache.pay-personal.local/v2/{tts_hash}");
    if let Some(ref cache) = edge_cache {
        if let Ok(Some(cached)) = cache.get(&cache_key, false).await {
            let mut http_res: Response<Body> = cached.into();
            let hdrs = http_res.headers_mut();
            if let Ok(hv) = header::HeaderValue::from_str(cache_control) {
                hdrs.insert(header::CACHE_CONTROL, hv);
            }
            if let Ok(hv) = header::HeaderValue::from_str(&etag) {
                hdrs.insert(header::ETAG, hv);
            }
            hdrs.insert("x-edge-cache", header::HeaderValue::from_static("HIT"));
            apply_security_headers(hdrs);
            return http_res;
        }
    }

    let audio_bytes =
        match synthesize_vietnamese_speech(raw_text, Some(voice), google_api_key.as_deref()).await
        {
            Ok(b) => b,
            Err(e) => return error_json(StatusCode::BAD_GATEWAY, &e),
        };

    if let Some(ref cache) = edge_cache {
        if let Ok(mut cache_res) = worker::Response::from_bytes(audio_bytes.clone()) {
            let hdrs = cache_res.headers_mut();
            let _ = hdrs.set("Content-Type", "audio/mpeg");
            let _ = hdrs.set("Cache-Control", "public, max-age=604800");
            let _ = cache.put(&cache_key, cache_res).await;
        }
    }

    let x_cache = if edge_cache.is_some() {
        "MISS"
    } else {
        "BYPASS"
    };
    let mut res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "audio/mpeg")
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, cache_control)
        .header("x-edge-cache", x_cache)
        .body(Body::from(audio_bytes))
        .unwrap();
    apply_security_headers(res.headers_mut());
    res
}

#[derive(Deserialize, Default)]
pub struct VerifyReceiptBody {
    image_data_url: Option<String>,
    expected_order_code: Option<String>,
    expected_amount: Option<f64>,
}

async fn handle_verify_receipt(
    db: &D1Executor,
    state: &AppState,
    settings: &AppSettings,
    headers: &HeaderMap,
    body: Body,
    allowed_banks: Option<&[String]>,
) -> Response<Body> {
    let req: VerifyReceiptBody =
        match read_bounded_json_body(headers, body, MAX_VISION_JSON_BYTES).await {
            Ok(r) => r,
            Err(resp) => return resp,
        };
    let expected_amount = req
        .expected_amount
        .filter(|n| n.is_finite() && *n > 0.0)
        .map(|n| n.round() as i64);

    match verify_transfer_receipt_image(
        db,
        &state.env,
        settings,
        req.image_data_url.as_deref(),
        req.expected_order_code.as_deref(),
        expected_amount,
        allowed_banks,
    )
    .await
    {
        Ok(res) => json_response(&json!({ "data": res }), StatusCode::OK, &[]),
        Err(e) => {
            let status = StatusCode::from_u16(e.status).unwrap_or(StatusCode::BAD_GATEWAY);
            error_json(status, &e.message)
        }
    }
}

#[worker::send]
pub async fn post_staff_verify_receipt(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let Ok(d1_raw) = state.env.d1() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "D1 binding missing");
    };
    let db = D1Executor::new(d1_raw);
    let iso = now_iso();
    let _ = ensure_schema(&db, &iso).await;

    let staff = verify_staff_token(&headers, &uri, &db, &state.env, true).await;
    if let Some(rl) = staff.rate_limited_response {
        return rl;
    }
    if !staff.ok {
        return error_json(
            StatusCode::UNAUTHORIZED,
            "Token thu ngân không hợp lệ hoặc cổng nhân viên đang tắt",
        );
    }

    let ip = get_client_ip(&headers);
    if let Ok((allowed, retry_after)) =
        consume_action_rate_limit(&db, &format!("vis:{ip}"), 12, 60, now_sec(), &iso).await
    {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Quá nhiều yêu cầu kiểm tra ảnh. Thử lại sau {retry_after} giây."),
                &[("Retry-After", &retry_s)],
            );
        }
    }

    let env_cfg = state.env.runtime_env_config();
    let settings = match get_settings(&db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };

    handle_verify_receipt(
        &db,
        &state,
        &settings,
        &headers,
        body,
        Some(&staff.allowed_banks),
    )
    .await
}

#[worker::send]
pub async fn post_vision_verify_receipt(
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
    let iso = now_iso();
    if let Ok((allowed, retry_after)) = consume_action_rate_limit(
        &ctx.db,
        &format!("vis_admin:{}", ctx.ip),
        20,
        60,
        now_sec(),
        &iso,
    )
    .await
    {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Kiểm tra biên lai quá nhanh. Vui lòng thử lại sau {retry_after} giây."),
                &[("Retry-After", &retry_s)],
            );
        }
    }
    let env_cfg = state.env.runtime_env_config();
    let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };

    handle_verify_receipt(&ctx.db, &state, &settings, &headers, body, None).await
}

#[derive(Deserialize, Default)]
pub struct ScanMenuBody {
    image_data_url: Option<String>,
}

#[worker::send]
pub async fn post_vision_scan_menu(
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
    let iso = now_iso();
    if let Ok((allowed, retry_after)) = consume_action_rate_limit(
        &ctx.db,
        &format!("menu_scan:{}", ctx.ip),
        15,
        60,
        now_sec(),
        &iso,
    )
    .await
    {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Quét menu AI quá nhanh. Vui lòng thử lại sau {retry_after} giây."),
                &[("Retry-After", &retry_s)],
            );
        }
    }

    let req: ScanMenuBody =
        match read_bounded_json_body(&headers, body, MAX_VISION_JSON_BYTES).await {
            Ok(r) => r,
            Err(resp) => return resp,
        };
    let env_cfg = state.env.runtime_env_config();
    let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };

    match scan_menu_image_with_vision(&state.env, &settings, req.image_data_url.as_deref()).await {
        Ok(res) => json_response(&json!({ "data": res }), StatusCode::OK, &[]),
        Err(e) => {
            let status = StatusCode::from_u16(e.status).unwrap_or(StatusCode::BAD_GATEWAY);
            error_json(status, &e.message)
        }
    }
}

#[worker::send]
pub async fn get_catalog_items(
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
    let settings = match get_settings(&ctx.db, &env_cfg, &now_iso(), &mut fill_random_bytes).await
    {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let merged = load_merged_catalog(&settings, ctx.allow_local).await;
    json_response(&json!({ "data": merged }), StatusCode::OK, &[])
}

#[derive(Deserialize, Default)]
pub struct CatalogTestBody {
    url: Option<String>,
    api_key: Option<String>,
    mapping: Option<Value>,
    raw_json: Option<String>,
}

#[worker::send]
pub async fn post_catalog_test(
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
    let iso = now_iso();
    if let Ok((allowed, retry_after)) = consume_action_rate_limit(
        &ctx.db,
        &format!("cat_test:{}", ctx.ip),
        15,
        60,
        now_sec(),
        &iso,
    )
    .await
    {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Kiểm tra API danh mục quá nhanh. Vui lòng thử lại sau {retry_after} giây."),
                &[("Retry-After", &retry_s)],
            );
        }
    }

    let req: CatalogTestBody = match read_bounded_json_body(&headers, body, 256 * 1024).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };

    let raw_payload: Value = if let Some(raw_json_str) = req
        .raw_json
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match serde_json::from_str::<Value>(raw_json_str) {
            Ok(v) => v,
            Err(_) => {
                return error_json(
                    StatusCode::BAD_REQUEST,
                    "Nội dung JSON dán vào chưa đúng định dạng JSON hợp lệ",
                );
            }
        }
    } else {
        let clean_url = req.url.as_deref().unwrap_or("").trim();
        let env_cfg = state.env.runtime_env_config();
        let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
            Ok(s) => s,
            Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
        };
        let resolved_secret = match resolve_origin_bound_secret(
            &settings.catalog_api_url,
            &settings.catalog_api_key,
            clean_url,
            req.api_key.as_deref(),
            ctx.allow_local,
            "API Key nguồn sản phẩm",
        ) {
            Ok((_, s)) => s,
            Err(e) => return error_json(StatusCode::BAD_REQUEST, &e),
        };
        match fetch_remote_catalog_payload(clean_url, &resolved_secret, ctx.allow_local).await {
            Ok(v) => v,
            Err(e) => return error_json(StatusCode::BAD_REQUEST, &e),
        }
    };

    let mapping = req.mapping.as_ref().map(sanitize_catalog_mapping);
    let report = inspect_catalog_payload(&raw_payload, mapping.as_ref());
    json_response(&json!({ "data": report }), StatusCode::OK, &[])
}

#[derive(Deserialize, Default)]
pub struct FetchLogoBody {
    url: Option<String>,
}

#[worker::send]
pub async fn post_settings_fetch_logo(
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
    let iso = now_iso();
    if let Ok((allowed, retry_after)) = consume_action_rate_limit(
        &ctx.db,
        &format!("logo_fetch:{}", ctx.ip),
        12,
        60,
        now_sec(),
        &iso,
    )
    .await
    {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Tải ảnh logo quá nhanh. Vui lòng thử lại sau {retry_after} giây."),
                &[("Retry-After", &retry_s)],
            );
        }
    }

    let req: FetchLogoBody = match read_bounded_json_body(&headers, body, 8 * 1024).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let clean_url = req.url.as_deref().unwrap_or("").trim();
    if clean_url.is_empty() {
        return error_json(
            StatusCode::BAD_REQUEST,
            "Vui lòng nhập đường dẫn ảnh logo (https://...)",
        );
    }
    match fetch_remote_logo_data_url(clean_url, ctx.allow_local).await {
        Ok(data_url) => json_response(&json!({ "data": { "data_url": data_url } }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::BAD_REQUEST, &e),
    }
}

#[derive(Deserialize, Default)]
pub struct AiModelsBody {
    base_url: Option<String>,
    api_key: Option<String>,
}

#[worker::send]
pub async fn post_settings_ai_models(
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
    let iso = now_iso();
    if let Ok((allowed, retry_after)) = consume_action_rate_limit(
        &ctx.db,
        &format!("ai_models:{}", ctx.ip),
        12,
        60,
        now_sec(),
        &iso,
    )
    .await
    {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                &format!(
                    "Thao tác lấy danh sách model quá nhanh. Thử lại sau {retry_after} giây."
                ),
                &[("Retry-After", &retry_s)],
            );
        }
    }

    let env_cfg = state.env.runtime_env_config();
    let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let req: AiModelsBody = match read_bounded_json_body(&headers, body, 16 * 1024).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };

    let target_base_url = req
        .base_url
        .as_deref()
        .unwrap_or(&settings.ai_custom_base_url)
        .trim();
    if target_base_url.is_empty() {
        return error_json(
            StatusCode::BAD_REQUEST,
            "Vui lòng nhập Base URL trước khi lấy danh sách model",
        );
    }

    if let Err(e) = resolve_open_ai_endpoints(target_base_url, ctx.allow_local) {
        return error_json(StatusCode::BAD_REQUEST, &e);
    }
    let resolved_key = match resolve_submitted_ai_api_key(
        &settings.ai_custom_base_url,
        &settings.ai_custom_api_key,
        target_base_url,
        req.api_key.as_deref(),
        ctx.allow_local,
    ) {
        Ok((_, k)) => k,
        Err(e) => return error_json(StatusCode::BAD_REQUEST, &e),
    };

    match fetch_openai_compatible_models(target_base_url, Some(&resolved_key), ctx.allow_local, None)
        .await
    {
        Ok((models, models_url)) => json_response(
            &json!({ "data": { "models": models, "modelsUrl": models_url } }),
            StatusCode::OK,
            &[],
        ),
        Err(e) => error_json(StatusCode::BAD_GATEWAY, &e),
    }
}

#[derive(Deserialize, Default)]
pub struct DraftAiBody {
    ai_provider: Option<String>,
    ai_model: Option<String>,
    ai_custom_base_url: Option<String>,
    ai_custom_api_key: Option<String>,
    ai_custom_text_model: Option<String>,
    ai_custom_vision_model: Option<String>,
    ai_workers_fallback: Option<bool>,
    ai_fallback_telegram_notify: Option<bool>,
}

#[derive(Deserialize, Default)]
pub struct TestAiBody {
    text: Option<String>,
    sender: Option<String>,
    subject: Option<String>,
    draft_ai: Option<DraftAiBody>,
}

#[worker::send]
pub async fn post_settings_test_ai(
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
    let iso = now_iso();
    if let Ok((allowed, retry_after)) = consume_action_rate_limit(
        &ctx.db,
        &format!("ai_test:{}", ctx.ip),
        15,
        60,
        now_sec(),
        &iso,
    )
    .await
    {
        if !allowed {
            let retry_s = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Thử nghiệm AI quá nhanh. Thử lại sau {retry_after} giây."),
                &[("Retry-After", &retry_s)],
            );
        }
    }

    let env_cfg = state.env.runtime_env_config();
    let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let req: TestAiBody = match read_bounded_json_body(&headers, body, 32 * 1024).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };

    let mut effective = settings.clone();
    if let Some(draft) = req.draft_ai {
        let next_provider = match draft.ai_provider.as_deref() {
            Some("openai_compatible") => AiProviderMode::OpenaiCompatible,
            Some("workers_ai") => AiProviderMode::WorkersAi,
            _ => settings.ai_provider,
        };
        let next_base_url: String = match draft.ai_custom_base_url.as_deref() {
            Some(s) => s.trim().chars().take(400).collect(),
            None => settings.ai_custom_base_url.clone(),
        };
        let next_text_model: String = match draft.ai_custom_text_model.as_deref() {
            Some(s) => s.trim().chars().take(160).collect(),
            None => settings.ai_custom_text_model.clone(),
        };
        let next_vision_model: String = match draft.ai_custom_vision_model.as_deref() {
            Some(s) => s.trim().chars().take(160).collect(),
            None => settings.ai_custom_vision_model.clone(),
        };

        if !next_base_url.is_empty() {
            if let Err(e) = resolve_open_ai_endpoints(&next_base_url, ctx.allow_local) {
                return error_json(StatusCode::BAD_REQUEST, &e);
            }
        }
        let resolved_key = match resolve_submitted_ai_api_key(
            &settings.ai_custom_base_url,
            &settings.ai_custom_api_key,
            &next_base_url,
            draft.ai_custom_api_key.as_deref(),
            ctx.allow_local,
        ) {
            Ok((_, k)) => k,
            Err(e) => return error_json(StatusCode::BAD_REQUEST, &e),
        };
        if next_provider == AiProviderMode::OpenaiCompatible
            && (next_base_url.is_empty() || next_text_model.is_empty())
        {
            return error_json(
                StatusCode::BAD_REQUEST,
                "Vui lòng nhập đủ Base URL và Tên Model trước khi chạy thử API AI riêng",
            );
        }
        effective.ai_provider = next_provider;
        if let Some(m) = draft.ai_model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            effective.ai_model = m.to_string();
        }
        effective.ai_custom_base_url = next_base_url;
        effective.ai_custom_api_key = resolved_key;
        effective.ai_custom_text_model = next_text_model;
        effective.ai_custom_vision_model = next_vision_model;
        if let Some(enabled) = draft.ai_fallback_telegram_notify {
            effective.ai_fallback_telegram_notify = enabled;
        }
        if let Some(wf) = draft.ai_workers_fallback {
            effective.ai_workers_fallback = wf;
        }
    }

    let sample_text = req
        .text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("MoMo: Bạn vừa nhận được 284.416đ từ PHAM VAN B. Lời nhắn: DH2026 thanh toan hoa don");
    let sample_sender = req
        .sender
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("MoMo");
    let sample_subject = req.subject.as_deref().map(str::trim).unwrap_or("");

    let regex_parsed = parse_bank_notification(
        sample_sender,
        if sample_subject.is_empty() {
            None
        } else {
            Some(sample_subject)
        },
        sample_text,
        Some(&effective.order_prefixes),
    );

    if !is_ai_runtime_available(&state.env, &effective) {
        return json_response(
            &json!({
                "data": {
                    "ok": false,
                    "ai_bound": false,
                    "provider": "none",
                    "model": effective.ai_model,
                    "used_ai": false,
                    "ai_reason": "Workers AI binding chưa khả dụng ở môi trường hiện tại",
                    "parsed": regex_parsed,
                }
            }),
            StatusCode::OK,
            &[],
        );
    }

    let t0 = now_ms();
    let ai_res = classify_with_workers_ai(
        &state.env,
        &effective,
        sample_sender,
        sample_subject,
        sample_text,
        &effective.order_prefixes,
        regex_parsed,
    )
    .await;
    let latency_ms = (now_ms() - t0).max(1);
    let ok = ai_res.used_ai
        || (effective.ai_provider == AiProviderMode::WorkersAi && state.env.ai_bound());

    json_response(
        &json!({
            "data": {
                "ok": ok,
                "ai_bound": is_ai_runtime_available(&state.env, &effective),
                "provider": ai_res.provider_used.as_str(),
                "model": ai_res.model_used,
                "used_ai": ai_res.used_ai,
                "ai_reason": ai_res.ai_reason,
                "ai_error": ai_res.ai_error,
                "latency_ms": latency_ms,
                "endpoint_used": ai_res.endpoint_used,
                "parsed": ai_res.result,
            }
        }),
        StatusCode::OK,
        &[],
    )
}
