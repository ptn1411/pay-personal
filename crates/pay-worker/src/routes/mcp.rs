use async_trait::async_trait;
use axum::body::{to_bytes, Body};
use axum::extract::{Path, Query};
use http::{header, HeaderMap, HeaderName, HeaderValue, Method, Response, StatusCode, Uri};
use pay_core::crypto::{generate_random_secret, timing_safe_equal_str};
use pay_core::db::{
    authenticate_mcp_oauth_access_token, check_login_rate_limit, get_settings,
    record_login_failure, resolve_runtime_secrets, RuntimeEnvConfig,
};
use pay_core::dispatcher::{retry_transaction_deliveries, send_test_webhook};
use pay_core::mcp::{
    build_open_api_spec, dispatch_single_rpc, handle_mcp_rpc_payload, has_mcp_tool,
    mcp_prompts_count, mcp_resources_count, mcp_tools_count, rpc_err, McpServices, MAX_MCP_BYTES,
    MAX_MCP_VISION_BYTES, SUPPORTED_MCP_VERSIONS,
};
use pay_core::mcp_widgets::{
    get_mcp_widget_html, MCP_WIDGET_URI_DASHBOARD, MCP_WIDGET_URI_QR_CHECKOUT,
    MCP_WIDGET_URI_SHOP_STUDIO,
};
use pay_core::pipeline::{
    ingest_webhook_json, AiRefineHook, IngestBatchResult, UniversalIngestBatchResult,
};
use pay_core::types::{
    AiGeneratedRuleOutcome, AppSettings, IngestOutcome, ParsedTransactionResult, PaymentLinkRecord,
    TransactionRecord, WebhookRule,
};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

use crate::ai::{
    classify_with_workers_ai, fetch_openai_compatible_models,
    generate_regex_rule_with_workers_ai, is_ai_runtime_available, WorkerAiRefineHook,
};
use crate::catalog_fetcher::{fetch_remote_catalog_payload, load_merged_catalog};
use crate::d1::D1Executor;
use crate::env::AppEnv;
use crate::http_dispatch::{
    broadcast_realtime_payment_link, broadcast_realtime_transaction_update,
    revoke_staff_realtime_sockets, schedule_realtime_wakeup, sync_realtime_alarm_from_db,
    WorkerTelegramTransport, WorkerWebhookTransport,
};
use crate::js_shims::{fill_random_bytes, now_iso, now_ms, now_sec};
use crate::middleware::{
    apply_security_headers, error_json, get_client_ip, is_same_origin_mutation, request_origin,
    resolve_admin_auth,
};
use crate::router::{AppState, State};
use crate::vision::verify_transfer_receipt_image;

fn attach_mcp_cors(headers: &mut HeaderMap, extra: &[(&str, &str)]) {
    apply_security_headers(headers);
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(
            "Content-Type, Authorization, X-MCP-Key, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version, Accept",
        ),
    );
    headers.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate"),
    );
    headers.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    for (k, v) in extra {
        if let (Ok(name), Ok(val)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v))
        {
            headers.insert(name, val);
        }
    }
}

fn mcp_json(data: &Value, status: StatusCode, extra: &[(&str, &str)]) -> Response<Body> {
    let body = serde_json::to_string(data).unwrap_or_else(|_| "{}".to_string());
    let mut res = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(body))
        .unwrap();
    attach_mcp_cors(res.headers_mut(), extra);
    res
}

struct WorkerMcpServices {
    env: AppEnv,
    db: D1Executor,
    state: AppState,
    client_ip: String,
    ai_hook: WorkerAiRefineHook,
}

#[async_trait(?Send)]
impl McpServices for WorkerMcpServices {
    fn now_ms(&self) -> i64 {
        now_ms()
    }

    fn fill_random(&self, buf: &mut [u8]) {
        fill_random_bytes(buf);
    }

    fn allow_local_webhooks(&self) -> bool {
        self.env.allow_local_webhooks()
    }

    fn app_title(&self) -> String {
        self.env.app_title()
    }

    fn env_cfg(&self) -> RuntimeEnvConfig {
        self.env.runtime_env_config()
    }

    async fn load_merged_catalog(&self, settings: &AppSettings) -> Result<Value, String> {
        let res = load_merged_catalog(settings, self.env.allow_local_webhooks()).await;
        serde_json::to_value(res).map_err(|e| e.to_string())
    }

    async fn fetch_remote_catalog_payload(
        &self,
        url: &str,
        api_key: Option<&str>,
    ) -> Result<Value, String> {
        fetch_remote_catalog_payload(
            url,
            api_key.unwrap_or(""),
            self.env.allow_local_webhooks(),
        )
        .await
    }

    async fn verify_transfer_receipt(
        &self,
        settings: &AppSettings,
        args: &Map<String, Value>,
    ) -> Result<Value, String> {
        let image_data_url = args.get("image_data_url").and_then(Value::as_str);
        let expected_order_code = args.get("expected_order_code").and_then(Value::as_str);
        let expected_amount = args
            .get("expected_amount")
            .and_then(Value::as_f64)
            .filter(|f| f.is_finite())
            .map(|f| f.round() as i64);
        let res = verify_transfer_receipt_image(
            &self.db,
            &self.env,
            settings,
            image_data_url,
            expected_order_code,
            expected_amount,
            None,
        )
        .await
        .map_err(|e| e.message)?;
        serde_json::to_value(res).map_err(|e| e.to_string())
    }

    fn is_ai_available(&self, settings: &AppSettings) -> bool {
        is_ai_runtime_available(&self.env, settings)
    }

    fn ai_bound(&self) -> bool {
        self.env.ai_bound()
    }

    fn client_ip(&self) -> &str {
        &self.client_ip
    }

    fn ai_refine_hook(&self) -> &dyn AiRefineHook {
        &self.ai_hook
    }

    async fn classify_with_ai(
        &self,
        settings: &AppSettings,
        sender: &str,
        subject: &str,
        text: &str,
        fallback: &ParsedTransactionResult,
    ) -> Result<Value, String> {
        let out = classify_with_workers_ai(
            &self.env,
            settings,
            sender,
            subject,
            text,
            &settings.order_prefixes,
            fallback.clone(),
        )
        .await;
        Ok(json!({
            "used_ai": out.used_ai,
            "provider": out.provider_used,
            "model": out.model_used,
            "ai_reason": out.ai_reason,
            "ai_error": out.ai_error,
            "parsed": out.result,
        }))
    }

    async fn generate_regex_rule_ai(
        &self,
        settings: &AppSettings,
        sample_text: &str,
        source: Option<&str>,
        sender: Option<&str>,
        owner_id: &str,
    ) -> AiGeneratedRuleOutcome {
        generate_regex_rule_with_workers_ai(
            &self.env,
            settings,
            sample_text,
            source,
            sender,
            owner_id,
            &now_iso(),
        )
        .await
    }

    async fn fetch_openai_compatible_models(
        &self,
        base_url: &str,
        api_key: &str,
    ) -> Result<(Vec<String>, String), String> {
        fetch_openai_compatible_models(
            base_url,
            Some(api_key),
            self.env.allow_local_webhooks(),
            None,
        )
        .await
    }

    async fn dispatch_ingest_side_effects(&self, batch: IngestBatchResult) -> IngestOutcome {
        self.state.spawn_pending_dispatches(batch.pending_dispatches);
        batch.outcome
    }

    async fn dispatch_universal_ingest_side_effects(
        &self,
        batch: UniversalIngestBatchResult,
    ) -> IngestOutcome {
        self.state.spawn_pending_dispatches(batch.pending_dispatches);
        batch.outcome
    }

    async fn ingest_manual_tx(&self, payload: &Value, raw_body: &str) -> Result<Value, String> {
        let map = payload.as_object().cloned().unwrap_or_default();
        let mut env_cfg = self.env.runtime_env_config();
        env_cfg.ingest_origin = Some("manual");
        let ai_hook = WorkerAiRefineHook::new(self.env.clone());
        let res = ingest_webhook_json(
            &self.db,
            &env_cfg,
            raw_body,
            &map,
            &ai_hook,
            now_ms(),
            &mut fill_random_bytes,
        )
        .await
        .map_err(|e| e.0)?;
        self.state.spawn_pending_dispatches(res.pending_dispatches);
        serde_json::to_value(res.outcome).map_err(|e| e.to_string())
    }

    async fn send_test_webhook(&self, rule: &WebhookRule) -> Result<Value, String> {
        let overrides = Map::new();
        let res = send_test_webhook(
            &WorkerWebhookTransport,
            rule,
            &overrides,
            self.env.allow_local_webhooks(),
            &now_ms,
            &mut fill_random_bytes,
        )
        .await;
        serde_json::to_value(res).map_err(|e| e.to_string())
    }

    async fn retry_transaction_deliveries(
        &self,
        detail: &TransactionRecord,
        settings: &AppSettings,
    ) -> Result<(), String> {
        retry_transaction_deliveries(
            &self.db,
            &WorkerWebhookTransport,
            &WorkerTelegramTransport,
            detail,
            settings,
            self.env.allow_local_webhooks(),
            &now_ms,
        )
        .await
        .map_err(|e| e.0)
    }

    async fn broadcast_payment_link(&self, link: &PaymentLinkRecord) {
        broadcast_realtime_payment_link(&self.env, link).await;
    }

    async fn broadcast_transaction_update(&self, tx: &TransactionRecord) {
        broadcast_realtime_transaction_update(&self.env, tx).await;
    }

    async fn revoke_staff_realtime(&self) {
        revoke_staff_realtime_sockets(&self.env).await;
    }

    async fn schedule_wakeup(&self, epoch_ms: i64) {
        schedule_realtime_wakeup(&self.env, epoch_ms).await;
    }

    async fn sync_alarm(&self) {
        sync_realtime_alarm_from_db(&self.env, &self.db).await;
    }
}

struct McpCallerContext {
    settings: AppSettings,
    is_oauth_token: bool,
    token_allows_write: bool,
}

fn extract_mcp_supplied_key(headers: &HeaderMap) -> String {
    if let Some(k) = headers
        .get("x-mcp-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return k.to_string();
    }
    if let Some(k) = headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return k.to_string();
    }
    if let Some(auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    {
        let mut parts = auth.splitn(2, char::is_whitespace);
        if let (Some(scheme), Some(rest)) = (parts.next(), parts.next()) {
            if scheme.eq_ignore_ascii_case("bearer") || scheme.eq_ignore_ascii_case("apikey") {
                return rest.trim().to_string();
            }
        }
    }
    String::new()
}

async fn authenticate_mcp_caller(
    state: &AppState,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
) -> Result<McpCallerContext, Response<Body>> {
    let Ok(d1) = state.env.d1() else {
        return Err(mcp_json(
            &rpc_err(Value::Null, -32603, "Lỗi máy chủ nội bộ"),
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        ));
    };
    let db = D1Executor::new(d1);
    let (origin, _) = request_origin(uri, headers);
    let env_cfg = state.env.runtime_env_config();
    let iso = now_iso();
    let sec = now_sec();
    let ms = now_ms();

    let Ok(secrets) =
        resolve_runtime_secrets(&db, &env_cfg, &iso, &mut fill_random_bytes).await
    else {
        return Err(mcp_json(
            &rpc_err(Value::Null, -32603, "Lỗi khởi tạo bảo mật"),
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        ));
    };

    let admin_auth = resolve_admin_auth(
        method,
        headers,
        &origin,
        &db,
        &state.env,
        &secrets,
        state.ctx.as_deref(),
    )
    .await;
    let is_same_origin_admin =
        admin_auth.authenticated && is_same_origin_mutation(method, headers, &origin);

    let rate_key = format!("tok:{}", get_client_ip(headers));
    if !is_same_origin_admin {
        if let Ok((allowed, retry_after_sec)) =
            check_login_rate_limit(&db, &rate_key, sec, &iso).await
        {
            if !allowed {
                let ra = retry_after_sec.to_string();
                return Err(mcp_json(
                    &rpc_err(
                        Value::Null,
                        -32029,
                        &format!(
                            "Quá nhiều yêu cầu sai khoá xác thực. Vui lòng thử lại sau {retry_after_sec} giây."
                        ),
                    ),
                    StatusCode::TOO_MANY_REQUESTS,
                    &[("Retry-After", &ra)],
                ));
            }
        }
    }

    let settings = match get_settings(&db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => {
            return Err(mcp_json(
                &rpc_err(Value::Null, -32603, &e.0),
                StatusCode::INTERNAL_SERVER_ERROR,
                &[],
            ));
        }
    };

    let supplied_key = extract_mcp_supplied_key(headers);
    let is_oauth_token = supplied_key.starts_with("mcp_oa_");
    let mut token_allows_write = true;
    let mut key_matched = false;

    if is_oauth_token {
        if let Ok(Some(tok)) =
            authenticate_mcp_oauth_access_token(&db, &supplied_key, &origin, ms).await
        {
            key_matched = true;
            token_allows_write = tok.allow_write;
        }
    } else if !supplied_key.is_empty() && !settings.mcp_api_key.is_empty() {
        key_matched = timing_safe_equal_str(&supplied_key, &settings.mcp_api_key);
    }

    if key_matched {
        if !settings.mcp_enabled {
            return Err(mcp_json(
                &rpc_err(Value::Null, -32003, "Cổng MCP đang tạm tắt trong cài đặt"),
                StatusCode::FORBIDDEN,
                &[],
            ));
        }
    } else if !is_same_origin_admin {
        let _ = record_login_failure(&db, &rate_key, sec, &iso).await;
        let www_auth = format!(
            "Bearer resource_metadata=\"{origin}/.well-known/oauth-protected-resource\", scope=\"mcp:read mcp:write\""
        );
        return Err(mcp_json(
            &rpc_err(
                Value::Null,
                -32001,
                "Unauthorized: Thiếu hoặc sai MCP API Key / OAuth Bearer Token",
            ),
            StatusCode::UNAUTHORIZED,
            &[("WWW-Authenticate", &www_auth)],
        ));
    }

    Ok(McpCallerContext {
        settings,
        is_oauth_token,
        token_allows_write,
    })
}

#[worker::send]
pub async fn handle_mcp_endpoint(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if method == Method::OPTIONS {
        let mut res = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .body(Body::empty())
            .unwrap();
        attach_mcp_cors(res.headers_mut(), &[]);
        return res;
    }

    if method == Method::DELETE {
        return mcp_json(&json!({ "ok": true }), StatusCode::OK, &[]);
    }

    let (origin, _) = request_origin(&uri, &headers);

    if method == Method::GET {
        let accept = headers
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if accept.contains("text/event-stream") && !accept.contains("application/json") {
            return mcp_json(
                &json!({ "error": "This stateless MCP endpoint accepts JSON-RPC via POST requests." }),
                StatusCode::METHOD_NOT_ALLOWED,
                &[("Allow", "GET, POST, DELETE, OPTIONS")],
            );
        }
        return mcp_json(
            &json!({
                "service": "pay-personal-mcp",
                "protocol": "MCP Streamable HTTP (JSON-RPC 2.0)",
                "versions": SUPPORTED_MCP_VERSIONS,
                "endpoint": format!("{origin}/mcp"),
                "auth": "Authorization: Bearer <mcp_api_key>",
                "tools_count": mcp_tools_count(),
                "resources_count": mcp_resources_count(),
                "prompts_count": mcp_prompts_count(),
            }),
            StatusCode::OK,
            &[],
        );
    }

    if method != Method::POST {
        return mcp_json(
            &json!({ "error": "Method Not Allowed" }),
            StatusCode::METHOD_NOT_ALLOWED,
            &[("Allow", "GET, POST, DELETE, OPTIONS")],
        );
    }

    // Enforce authentication BEFORE reading/parsing body.
    let caller = match authenticate_mcp_caller(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(resp) => return resp,
    };

    if let Some(cl) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
    {
        if cl > MAX_MCP_VISION_BYTES {
            return mcp_json(
                &rpc_err(Value::Null, -32600, "Payload vượt quá giới hạn tối đa"),
                StatusCode::PAYLOAD_TOO_LARGE,
                &[],
            );
        }
    }

    let Ok(raw_bytes) = to_bytes(body, MAX_MCP_VISION_BYTES).await else {
        return mcp_json(
            &rpc_err(Value::Null, -32600, "Payload vượt quá giới hạn tối đa"),
            StatusCode::PAYLOAD_TOO_LARGE,
            &[],
        );
    };
    let body_len = raw_bytes.len();
    let parsed_body: Value = match std::str::from_utf8(&raw_bytes) {
        Ok(s) if s.trim().is_empty() => json!({}),
        Ok(s) => match serde_json::from_str::<Value>(s) {
            Ok(v) => v,
            Err(_) => {
                return mcp_json(
                    &rpc_err(Value::Null, -32700, "Parse error: JSON không hợp lệ"),
                    StatusCode::BAD_REQUEST,
                    &[],
                );
            }
        },
        Err(_) => {
            return mcp_json(
                &rpc_err(Value::Null, -32700, "Parse error: JSON không hợp lệ"),
                StatusCode::BAD_REQUEST,
                &[],
            );
        }
    };

    let is_vision_tool_call = parsed_body.is_object()
        && parsed_body.get("method").and_then(Value::as_str) == Some("tools/call")
        && parsed_body
            .get("params")
            .and_then(|p| p.get("name"))
            .and_then(Value::as_str)
            == Some("verify_transfer_receipt");

    if body_len > MAX_MCP_BYTES && !is_vision_tool_call {
        return mcp_json(
            &rpc_err(Value::Null, -32600, "Payload vượt quá giới hạn 256KB"),
            StatusCode::PAYLOAD_TOO_LARGE,
            &[],
        );
    }

    let session_id = headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| generate_random_secret("mcp_sid_", 12, &mut fill_random_bytes));

    let header_proto = headers
        .get("mcp-protocol-version")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    let initial_version = if SUPPORTED_MCP_VERSIONS.contains(&header_proto) {
        header_proto
    } else {
        "2025-03-26"
    };

    let (Ok(d1), Ok(d1_svc)) = (state.env.d1(), state.env.d1()) else {
        return mcp_json(
            &rpc_err(Value::Null, -32603, "Lỗi máy chủ nội bộ"),
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        );
    };
    let db = D1Executor::new(d1);
    let services = WorkerMcpServices {
        env: state.env.clone(),
        db: D1Executor::new(d1_svc),
        state: state.clone(),
        client_ip: get_client_ip(&headers),
        ai_hook: WorkerAiRefineHook::new(state.env.clone()),
    };

    match handle_mcp_rpc_payload(
        &parsed_body,
        &db,
        &services,
        &origin,
        &caller.settings,
        caller.is_oauth_token,
        caller.token_allows_write,
        initial_version,
    )
    .await
    {
        Ok((None, negotiated)) => {
            let mut res = Response::builder()
                .status(StatusCode::ACCEPTED)
                .body(Body::empty())
                .unwrap();
            attach_mcp_cors(
                res.headers_mut(),
                &[
                    ("Mcp-Session-Id", &session_id),
                    ("MCP-Protocol-Version", &negotiated),
                ],
            );
            res
        }
        Ok((Some(val), negotiated)) => mcp_json(
            &val,
            StatusCode::OK,
            &[
                ("Mcp-Session-Id", &session_id),
                ("MCP-Protocol-Version", &negotiated),
            ],
        ),
        Err((st, err_val)) => {
            let status = StatusCode::from_u16(st).unwrap_or(StatusCode::BAD_REQUEST);
            mcp_json(&err_val, status, &[])
        }
    }
}

#[worker::send]
pub async fn get_mcp_openapi_json(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    if method == Method::OPTIONS {
        let mut res = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .body(Body::empty())
            .unwrap();
        attach_mcp_cors(res.headers_mut(), &[]);
        return res;
    }
    if method != Method::GET {
        return mcp_json(
            &json!({ "error": "Method Not Allowed" }),
            StatusCode::METHOD_NOT_ALLOWED,
            &[("Allow", "GET, OPTIONS")],
        );
    }

    let Ok(d1) = state.env.d1() else {
        return mcp_json(
            &json!({ "error": "Lỗi máy chủ nội bộ" }),
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        );
    };
    let db = D1Executor::new(d1);
    let env_cfg = state.env.runtime_env_config();
    let Ok(settings) = get_settings(&db, &env_cfg, &now_iso(), &mut fill_random_bytes).await
    else {
        return mcp_json(
            &json!({ "error": "Không đọc được cấu hình" }),
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        );
    };
    let (origin, _) = request_origin(&uri, &headers);
    let app_title = if settings.shop_name.trim().is_empty() {
        state.env.app_title()
    } else {
        settings.shop_name.trim().to_string()
    };
    let spec = build_open_api_spec(&origin, &app_title, &settings);
    mcp_json(&spec, StatusCode::OK, &[])
}

#[worker::send]
pub async fn handle_gpt_action(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(tool_name): Path<String>,
    body: Body,
) -> Response<Body> {
    if method == Method::OPTIONS {
        let mut res = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .body(Body::empty())
            .unwrap();
        attach_mcp_cors(res.headers_mut(), &[]);
        return res;
    }
    if method != Method::POST {
        return mcp_json(
            &json!({ "ok": false, "error": "Method Not Allowed" }),
            StatusCode::METHOD_NOT_ALLOWED,
            &[("Allow", "POST, OPTIONS")],
        );
    }

    let clean_tool = tool_name.trim();
    if !has_mcp_tool(clean_tool) {
        return mcp_json(
            &json!({ "ok": false, "error": format!("Unknown GPT action tool: {clean_tool}") }),
            StatusCode::NOT_FOUND,
            &[],
        );
    }

    let caller = match authenticate_mcp_caller(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(err_res) => {
            let status = err_res.status();
            let www_auth = err_res
                .headers()
                .get(header::WWW_AUTHENTICATE)
                .and_then(|v| v.to_str().ok())
                .map(ToString::to_string);
            let retry_after = err_res
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .map(ToString::to_string);
            let mut extra_pairs: Vec<(&str, &str)> = Vec::new();
            if let Some(ref w) = www_auth {
                extra_pairs.push(("WWW-Authenticate", w.as_str()));
            }
            if let Some(ref r) = retry_after {
                extra_pairs.push(("Retry-After", r.as_str()));
            }
            let err_msg = to_bytes(err_res.into_body(), 32 * 1024)
                .await
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .and_then(|v| {
                    v.get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(Value::as_str)
                        .map(ToString::to_string)
                })
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
            return mcp_json(
                &json!({ "ok": false, "error": err_msg }),
                status,
                &extra_pairs,
            );
        }
    };

    let byte_cap = if clean_tool == "verify_transfer_receipt" {
        MAX_MCP_VISION_BYTES
    } else {
        MAX_MCP_BYTES
    };
    if let Some(cl) = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<usize>().ok())
    {
        if cl > byte_cap {
            return mcp_json(
                &json!({ "ok": false, "error": "Payload vượt quá giới hạn cho phép" }),
                StatusCode::PAYLOAD_TOO_LARGE,
                &[],
            );
        }
    }

    let Ok(raw_bytes) = to_bytes(body, byte_cap).await else {
        return mcp_json(
            &json!({ "ok": false, "error": "Payload vượt quá giới hạn cho phép" }),
            StatusCode::PAYLOAD_TOO_LARGE,
            &[],
        );
    };
    let args: Value = match std::str::from_utf8(&raw_bytes) {
        Ok(s) if s.trim().is_empty() => json!({}),
        Ok(s) => match serde_json::from_str::<Value>(s) {
            Ok(v) if v.is_object() => v,
            Ok(_) => {
                return mcp_json(
                    &json!({ "ok": false, "error": "Request body phải là JSON object" }),
                    StatusCode::BAD_REQUEST,
                    &[],
                );
            }
            Err(_) => {
                return mcp_json(
                    &json!({ "ok": false, "error": "Dữ liệu JSON không hợp lệ" }),
                    StatusCode::BAD_REQUEST,
                    &[],
                );
            }
        },
        Err(_) => {
            return mcp_json(
                &json!({ "ok": false, "error": "Dữ liệu JSON không hợp lệ" }),
                StatusCode::BAD_REQUEST,
                &[],
            );
        }
    };

    let (Ok(d1), Ok(d1_svc)) = (state.env.d1(), state.env.d1()) else {
        return mcp_json(
            &json!({ "ok": false, "error": "Lỗi máy chủ nội bộ" }),
            StatusCode::INTERNAL_SERVER_ERROR,
            &[],
        );
    };
    let db = D1Executor::new(d1);
    let services = WorkerMcpServices {
        env: state.env.clone(),
        db: D1Executor::new(d1_svc),
        state: state.clone(),
        client_ip: get_client_ip(&headers),
        ai_hook: WorkerAiRefineHook::new(state.env.clone()),
    };
    let (origin, _) = request_origin(&uri, &headers);
    let effective_allow_write = caller.settings.mcp_allow_write
        && (!caller.is_oauth_token || caller.token_allows_write);

    let rpc_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": clean_tool,
            "arguments": args,
        }
    });
    let out = dispatch_single_rpc(
        &rpc_req,
        &db,
        &services,
        &origin,
        &caller.settings,
        effective_allow_write,
        "2025-03-26",
    )
    .await;

    let Some(rpc_val) = out.response else {
        return mcp_json(
            &json!({ "ok": false, "error": "MCP error" }),
            StatusCode::BAD_REQUEST,
            &[],
        );
    };
    if let Some(err) = rpc_val.get("error") {
        let err_msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("MCP error");
        return mcp_json(
            &json!({ "ok": false, "error": err_msg }),
            StatusCode::BAD_REQUEST,
            &[],
        );
    }

    let result = rpc_val.get("result");
    let is_err = result
        .and_then(|r| r.get("isError"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if is_err {
        if let Some(sc) = result
            .and_then(|r| r.get("structuredContent"))
            .and_then(Value::as_object)
        {
            let mut out_map = Map::new();
            out_map.insert("ok".into(), json!(false));
            for (k, v) in sc {
                out_map.insert(k.clone(), v.clone());
            }
            return mcp_json(&Value::Object(out_map), StatusCode::BAD_REQUEST, &[]);
        }
        let msg = result
            .and_then(|r| r.get("content"))
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(|c| c.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("Tool execution failed");
        return mcp_json(
            &json!({ "ok": false, "error": msg }),
            StatusCode::BAD_REQUEST,
            &[],
        );
    }

    if let Some(sc) = result
        .and_then(|r| r.get("structuredContent"))
        .and_then(Value::as_object)
    {
        let mut out_map = Map::new();
        out_map.insert("ok".into(), json!(true));
        for (k, v) in sc {
            out_map.insert(k.clone(), v.clone());
        }
        return mcp_json(&Value::Object(out_map), StatusCode::OK, &[]);
    }

    mcp_json(
        &json!({
            "ok": true,
            "data": result.and_then(|r| r.get("structuredContent")).cloned().unwrap_or(Value::Null),
        }),
        StatusCode::OK,
        &[],
    )
}

#[worker::send]
pub async fn get_mcp_widget_preview(Query(q): Query<HashMap<String, String>>) -> Response<Body> {
    let uri = q.get("uri").map(|s| s.trim()).unwrap_or("");
    let allowed = matches!(
        uri,
        MCP_WIDGET_URI_QR_CHECKOUT | MCP_WIDGET_URI_DASHBOARD | MCP_WIDGET_URI_SHOP_STUDIO
    );
    let html = if allowed {
        get_mcp_widget_html(uri)
    } else {
        None
    };
    let Some(body) = html else {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy widget MCP");
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'",
        )
        .body(Body::from(body))
        .unwrap()
}
