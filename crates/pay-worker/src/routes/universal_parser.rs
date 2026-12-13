use axum::body::Body;
use axum::extract::{Path, Query};
use axum::response::Response;
use http::{header, HeaderMap, Method, StatusCode, Uri};
use pay_core::ai_classifier::build_parser_ai_status;
use pay_core::db::{
    consume_action_rate_limit, get_settings, get_universal_parser_config, list_inbound_events,
    save_universal_parser_config, InboundEventFilters,
};
use pay_core::pipeline::{
    evaluate_notification_pipeline, ingest_universal_payload_full, parse_inbound_webhook_body,
    resolve_merged_order_prefixes,
};
use pay_core::types::{
    AdminAuthMethod, AiTestMode, UniversalParserConfig, UniversalParserRule, UniversalParserSample,
};
use pay_core::universal_parser::{
    filter_config_for_owner, parse_universal_parser_config_json, sanitize_owner_id,
    sanitize_source_name, sanitize_universal_parser_rule_input, universal_parser_presets_json,
    universal_to_legacy_parsed,
};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

use crate::ai::{
    generate_regex_rule_with_workers_ai, is_ai_runtime_available, WorkerAiRefineHook,
};
use crate::d1::D1Executor;
use crate::js_shims::{fill_random_bytes, now_iso, now_ms, now_sec};
use crate::middleware::{
    error_json, error_json_with_headers, get_client_ip, is_same_origin_mutation, json_response,
    read_bounded_json_body, request_origin,
};
use crate::router::{AppState, State};
use crate::routes::ingest::{read_bounded_bytes, verify_ingest_auth};
use crate::routes::ledger_admin::require_admin;

const MAX_PARSER_BODY_BYTES: usize = 512 * 1024;
const MAX_INGEST_UNIVERSAL_BYTES: usize = 256 * 1024;
const MAX_AI_GENERATE_BODY_BYTES: usize = 64 * 1024;

fn random_hex(n_bytes: usize) -> String {
    let mut buf = vec![0u8; n_bytes];
    fill_random_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn resolve_parser_owner(
    auth: &crate::middleware::ResolvedAdminAuth,
    uri: &Uri,
    body_owner: Option<&str>,
) -> String {
    if matches!(
        auth.auth_method,
        Some(AdminAuthMethod::CfAccess) | Some(AdminAuthMethod::Google)
    ) {
        if let Some(email) = auth.access_email.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return sanitize_owner_id(Some(email));
        }
    }
    let query_owner = query_param(uri, "owner");
    sanitize_owner_id(body_owner.or(query_owner.as_deref()))
}

fn query_param(uri: &Uri, name: &str) -> Option<String> {
    let q = uri.query()?;
    for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
        if k == name {
            return Some(v.into_owned());
        }
    }
    None
}

fn require_csrf(method: &Method, uri: &Uri, headers: &HeaderMap) -> Result<(), Response<Body>> {
    let (origin, _) = request_origin(uri, headers);
    if !is_same_origin_mutation(method, headers, &origin) {
        return Err(error_json(
            StatusCode::FORBIDDEN,
            "Yêu cầu chéo nguồn bị từ chối",
        ));
    }
    Ok(())
}

#[worker::send]
pub async fn post_ingest_universal(
    State(state): State<AppState>,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    let bytes = match read_bounded_bytes(&headers, body, MAX_INGEST_UNIVERSAL_BYTES).await {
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
        .unwrap_or("")
        .to_lowercase();

    let payload: Value = if ct.contains("application/json") || raw_body.trim_start().starts_with('{') {
        match serde_json::from_str::<Value>(raw_body) {
            Ok(v) if !v.is_array() => v,
            _ => match parse_inbound_webhook_body(raw_body, &ct) {
                Some(m) => Value::Object(m),
                None => Value::String(raw_body.to_string()),
            },
        }
    } else {
        Value::String(raw_body.to_string())
    };

    let q_source = query_param(&uri, "source");
    let q_sender = query_param(&uri, "sender");
    let q_subject = query_param(&uri, "subject");
    let q_owner = query_param(&uri, "owner");

    let env_cfg = state.env.runtime_env_config();
    let ai_hook = WorkerAiRefineHook::new(state.env.clone());
    let wall_clock = || now_ms() as f64;
    match ingest_universal_payload_full(
        &db,
        &env_cfg,
        &ai_hook,
        raw_body,
        &payload,
        q_source.as_deref(),
        q_sender.as_deref(),
        q_subject.as_deref(),
        None,
        q_owner.as_deref(),
        None,
        None,
        AiTestMode::Auto,
        now_ms(),
        &wall_clock,
        &mut fill_random_bytes,
    )
    .await
    {
        Ok(res) => {
            state.spawn_pending_dispatches(res.pending_dispatches);
            let mut val =
                serde_json::to_value(&res.outcome).unwrap_or_else(|_| serde_json::json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("success".to_string(), Value::Bool(true));
                obj.insert(
                    "universal".to_string(),
                    serde_json::to_value(&res.universal).unwrap_or(Value::Null),
                );
                obj.insert(
                    "stages".to_string(),
                    serde_json::to_value(&res.stages).unwrap_or(Value::Null),
                );
            }
            json_response(&val, StatusCode::OK, &[])
        }
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn get_parser_config(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let owner_id = resolve_parser_owner(&ctx.auth, &uri, None);
    let iso = now_iso();
    let ts = now_ms();
    let cfg = match get_universal_parser_config(&ctx.db, &iso, ts).await {
        Ok(c) => c,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let env_cfg = state.env.runtime_env_config();
    let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let ai_status = build_parser_ai_status(
        state.env.ai_bound(),
        is_ai_runtime_available(&state.env, &settings),
        &settings,
    );
    json_response(
        &serde_json::json!({
            "data": filter_config_for_owner(&cfg, &owner_id),
            "presets": universal_parser_presets_json(),
            "owner_id": owner_id,
            "ai_status": ai_status,
        }),
        StatusCode::OK,
        &[],
    )
}

#[worker::send]
pub async fn put_parser_config(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if let Err(r) = require_csrf(&method, &uri, &headers) {
        return r;
    }
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let val = match read_bounded_json_body::<Value>(&headers, body, MAX_PARSER_BODY_BYTES).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(obj) = val.as_object() else {
        return error_json(StatusCode::BAD_REQUEST, "Payload cấu hình không hợp lệ");
    };
    let owner_id = resolve_parser_owner(&ctx.auth, &uri, obj.get("owner_id").and_then(|v| v.as_str()));
    let mut current = match get_universal_parser_config(&ctx.db, &now_iso(), now_ms()).await {
        Ok(c) => c,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let iso = now_iso();
    let ts = now_ms();

    if owner_id == "default" {
        if let Some(fb) = obj.get("builtin_fallback_enabled").and_then(|v| v.as_bool()) {
            current.builtin_fallback_enabled = fb;
        }
    }

    if let Some(rules_val) = obj.get("rules") {
        let Some(arr) = rules_val.as_array() else {
            return error_json(StatusCode::BAD_REQUEST, "Danh sách quy tắc phải là mảng");
        };
        let mut used_ids: HashSet<String> = current
            .rules
            .iter()
            .filter(|r| sanitize_owner_id(Some(&r.owner_id)) != owner_id)
            .map(|r| r.id.clone())
            .collect();
        let mut next_owner_rules = Vec::new();
        for item in arr.iter().take(100) {
            let Some(mut rule_map) = item.as_object().cloned() else {
                return error_json(StatusCode::BAD_REQUEST, "Quy tắc không hợp lệ");
            };
            if !rule_map.contains_key("id") {
                rule_map.insert(
                    "id".to_string(),
                    Value::String(format!("upr_{ts}_{}", random_hex(3))),
                );
            }
            let existing = rule_map
                .get("id")
                .and_then(|v| v.as_str())
                .and_then(|id| {
                    current
                        .rules
                        .iter()
                        .find(|r| r.id == id && sanitize_owner_id(Some(&r.owner_id)) == owner_id)
                });
            match sanitize_universal_parser_rule_input(&rule_map, existing, &owner_id, &iso) {
                Ok(mut r) => {
                    if !used_ids.insert(r.id.clone()) {
                        r.id = format!("upr_{ts}_{}", random_hex(4));
                        used_ids.insert(r.id.clone());
                    }
                    next_owner_rules.push(r);
                }
                Err(err) => return error_json(StatusCode::BAD_REQUEST, &err),
            }
        }
        current
            .rules
            .retain(|r| sanitize_owner_id(Some(&r.owner_id)) != owner_id);
        current.rules.extend(next_owner_rules);
    }

    if let Some(samples_val) = obj.get("saved_samples") {
        let parsed_tmp = parse_universal_parser_config_json(Some(
            &serde_json::json!({ "saved_samples": samples_val }).to_string(),
        ));
        let mut used_sample_ids: HashSet<String> = current
            .saved_samples
            .iter()
            .filter(|s| sanitize_owner_id(Some(&s.owner_id)) != owner_id)
            .map(|s| s.id.clone())
            .collect();
        let owner_samples: Vec<UniversalParserSample> = parsed_tmp
            .saved_samples
            .into_iter()
            .take(100)
            .map(|mut s| {
                s.owner_id = owner_id.clone();
                if s.created_at.trim().is_empty() {
                    s.created_at = iso.clone();
                }
                if s.id.trim().is_empty() || !used_sample_ids.insert(s.id.clone()) {
                    s.id = format!("ups_{ts}_{}", random_hex(4));
                    used_sample_ids.insert(s.id.clone());
                }
                s
            })
            .collect();
        current
            .saved_samples
            .retain(|s| sanitize_owner_id(Some(&s.owner_id)) != owner_id);
        current.saved_samples.extend(owner_samples);
    }

    match save_universal_parser_config(&ctx.db, &current, &iso, ts).await {
        Ok(saved) => json_response(
            &serde_json::json!({ "data": filter_config_for_owner(&saved, &owner_id) }),
            StatusCode::OK,
            &[],
        ),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_parser_rule(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if let Err(r) = require_csrf(&method, &uri, &headers) {
        return r;
    }
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let val = match read_bounded_json_body::<Value>(&headers, body, MAX_PARSER_BODY_BYTES).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(mut map) = val.as_object().cloned() else {
        return error_json(StatusCode::BAD_REQUEST, "Payload quy tắc không hợp lệ");
    };
    let owner_id = resolve_parser_owner(&ctx.auth, &uri, map.get("owner_id").and_then(|v| v.as_str()));
    let iso = now_iso();
    let ts = now_ms();
    if !map.contains_key("id") {
        map.insert(
            "id".to_string(),
            Value::String(format!("upr_{ts}_{}", random_hex(3))),
        );
    }

    let mut cfg = match get_universal_parser_config(&ctx.db, &iso, ts).await {
        Ok(c) => c,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let owner_count = cfg
        .rules
        .iter()
        .filter(|r| sanitize_owner_id(Some(&r.owner_id)) == owner_id)
        .count();
    if owner_count >= 100 {
        return error_json(
            StatusCode::BAD_REQUEST,
            "Đã đạt tối đa 100 quy tắc cho mỗi người dùng",
        );
    }
    let mut rule = match sanitize_universal_parser_rule_input(&map, None, &owner_id, &iso) {
        Ok(r) => r,
        Err(err) => return error_json(StatusCode::BAD_REQUEST, &err),
    };
    if cfg
        .rules
        .iter()
        .any(|r| sanitize_owner_id(Some(&r.owner_id)) == owner_id && r.id == rule.id)
    {
        return error_json(StatusCode::CONFLICT, "ID quy tắc đã tồn tại");
    }
    if cfg.rules.iter().any(|r| r.id == rule.id) {
        rule.id = format!("upr_{ts}_{}", random_hex(4));
    }
    cfg.rules.push(rule.clone());
    match save_universal_parser_config(&ctx.db, &cfg, &iso, ts).await {
        Ok(_) => json_response(&serde_json::json!({ "data": rule }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn put_parser_rule_by_id(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Body,
) -> Response<Body> {
    if let Err(r) = require_csrf(&method, &uri, &headers) {
        return r;
    }
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let val = match read_bounded_json_body::<Value>(&headers, body, MAX_PARSER_BODY_BYTES).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(map) = val.as_object() else {
        return error_json(StatusCode::BAD_REQUEST, "Payload quy tắc không hợp lệ");
    };
    let owner_id = resolve_parser_owner(&ctx.auth, &uri, map.get("owner_id").and_then(|v| v.as_str()));
    let iso = now_iso();
    let ts = now_ms();
    let mut cfg = match get_universal_parser_config(&ctx.db, &iso, ts).await {
        Ok(c) => c,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let Some(idx) = cfg
        .rules
        .iter()
        .position(|r| r.id == id && sanitize_owner_id(Some(&r.owner_id)) == owner_id)
    else {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy quy tắc");
    };
    let existing = cfg.rules[idx].clone();
    let updated = match sanitize_universal_parser_rule_input(map, Some(&existing), &owner_id, &iso) {
        Ok(r) => r,
        Err(err) => return error_json(StatusCode::BAD_REQUEST, &err),
    };
    cfg.rules[idx] = updated.clone();
    match save_universal_parser_config(&ctx.db, &cfg, &iso, ts).await {
        Ok(_) => json_response(&serde_json::json!({ "data": updated }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_parser_rule_toggle(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Body,
) -> Response<Body> {
    if let Err(r) = require_csrf(&method, &uri, &headers) {
        return r;
    }
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let val = read_bounded_json_body::<Value>(&headers, body, 16 * 1024)
        .await
        .unwrap_or_else(|_| serde_json::json!({}));
    let owner_id = resolve_parser_owner(
        &ctx.auth,
        &uri,
        val.get("owner_id").and_then(|v| v.as_str()),
    );
    let iso = now_iso();
    let ts = now_ms();
    let mut cfg = match get_universal_parser_config(&ctx.db, &iso, ts).await {
        Ok(c) => c,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let Some(rule) = cfg
        .rules
        .iter_mut()
        .find(|r| r.id == id && sanitize_owner_id(Some(&r.owner_id)) == owner_id)
    else {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy quy tắc");
    };
    rule.enabled = val
        .get("enabled")
        .and_then(|v| v.as_bool())
        .unwrap_or(!rule.enabled);
    rule.updated_at = iso.clone();
    let updated = rule.clone();
    match save_universal_parser_config(&ctx.db, &cfg, &iso, ts).await {
        Ok(_) => json_response(&serde_json::json!({ "data": updated }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_parser_rule_restore_version(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Body,
) -> Response<Body> {
    if let Err(r) = require_csrf(&method, &uri, &headers) {
        return r;
    }
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let val = match read_bounded_json_body::<Value>(&headers, body, 16 * 1024).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(target_ver) = val.get("version").and_then(|v| v.as_i64()) else {
        return error_json(StatusCode::BAD_REQUEST, "Thiếu số phiên bản cần khôi phục");
    };
    let owner_id = resolve_parser_owner(
        &ctx.auth,
        &uri,
        val.get("owner_id").and_then(|v| v.as_str()),
    );
    let iso = now_iso();
    let ts = now_ms();
    let mut cfg = match get_universal_parser_config(&ctx.db, &iso, ts).await {
        Ok(c) => c,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let Some(idx) = cfg
        .rules
        .iter()
        .position(|r| r.id == id && sanitize_owner_id(Some(&r.owner_id)) == owner_id)
    else {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy quy tắc");
    };
    let existing = cfg.rules[idx].clone();
    let Some(snap) = existing
        .previous_versions
        .iter()
        .find(|v| v.version == target_ver)
    else {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy phiên bản quy tắc");
    };
    let snap_val = serde_json::to_value(snap).unwrap_or_else(|_| serde_json::json!({}));
    let Some(mut snap_map) = snap_val.as_object().cloned() else {
        return error_json(StatusCode::INTERNAL_SERVER_ERROR, "Lỗi đọc snapshot");
    };
    snap_map.remove("version");
    snap_map.remove("saved_at");
    let updated = match sanitize_universal_parser_rule_input(
        &snap_map,
        Some(&existing),
        &owner_id,
        &iso,
    ) {
        Ok(r) => r,
        Err(err) => return error_json(StatusCode::BAD_REQUEST, &err),
    };
    cfg.rules[idx] = updated.clone();
    match save_universal_parser_config(&ctx.db, &cfg, &iso, ts).await {
        Ok(_) => json_response(&serde_json::json!({ "data": updated }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn delete_parser_rule_by_id(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response<Body> {
    if let Err(r) = require_csrf(&method, &uri, &headers) {
        return r;
    }
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let owner_id = resolve_parser_owner(&ctx.auth, &uri, None);
    let iso = now_iso();
    let ts = now_ms();
    let mut cfg = match get_universal_parser_config(&ctx.db, &iso, ts).await {
        Ok(c) => c,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let before = cfg.rules.len();
    cfg.rules
        .retain(|r| !(r.id == id && sanitize_owner_id(Some(&r.owner_id)) == owner_id));
    if cfg.rules.len() == before {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy quy tắc");
    }
    match save_universal_parser_config(&ctx.db, &cfg, &iso, ts).await {
        Ok(_) => json_response(&serde_json::json!({ "success": true }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_parser_sample(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if let Err(r) = require_csrf(&method, &uri, &headers) {
        return r;
    }
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let val = match read_bounded_json_body::<Value>(&headers, body, MAX_PARSER_BODY_BYTES).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let owner_id = resolve_parser_owner(
        &ctx.auth,
        &uri,
        val.get("owner_id").and_then(|v| v.as_str()),
    );
    let raw_message = val
        .get("rawMessage")
        .or_else(|| val.get("raw_message"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if raw_message.is_empty() {
        return error_json(
            StatusCode::BAD_REQUEST,
            "Nội dung thông báo mẫu không được để trống",
        );
    }
    let name: String = val
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Mẫu kiểm thử")
        .trim()
        .chars()
        .take(100)
        .collect();
    let source = sanitize_source_name(val.get("source").and_then(|v| v.as_str()));
    let sender: String = val
        .get("sender")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .chars()
        .take(100)
        .collect();
    let expected_amount = val
        .get("expectedAmount")
        .or_else(|| val.get("expected_amount"))
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n >= 0.0);

    let iso = now_iso();
    let ts = now_ms();
    let mut cfg = match get_universal_parser_config(&ctx.db, &iso, ts).await {
        Ok(c) => c,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let owner_count = cfg
        .saved_samples
        .iter()
        .filter(|s| sanitize_owner_id(Some(&s.owner_id)) == owner_id)
        .count();
    if owner_count >= 100 {
        return error_json(
            StatusCode::BAD_REQUEST,
            "Đã đạt tối đa 100 mẫu kiểm thử cho mỗi người dùng",
        );
    }
    let sample = UniversalParserSample {
        id: format!("ups_{ts}_{}", random_hex(3)),
        owner_id,
        name: if name.is_empty() {
            "Mẫu kiểm thử".to_string()
        } else {
            name
        },
        source,
        sender,
        raw_message: raw_message.chars().take(4096).collect(),
        expected_amount,
        created_at: iso.clone(),
    };
    cfg.saved_samples.insert(0, sample.clone());
    match save_universal_parser_config(&ctx.db, &cfg, &iso, ts).await {
        Ok(_) => json_response(&serde_json::json!({ "data": sample }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn delete_parser_sample_by_id(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response<Body> {
    if let Err(r) = require_csrf(&method, &uri, &headers) {
        return r;
    }
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let owner_id = resolve_parser_owner(&ctx.auth, &uri, None);
    let iso = now_iso();
    let ts = now_ms();
    let mut cfg = match get_universal_parser_config(&ctx.db, &iso, ts).await {
        Ok(c) => c,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let before = cfg.saved_samples.len();
    cfg.saved_samples
        .retain(|s| !(s.id == id && sanitize_owner_id(Some(&s.owner_id)) == owner_id));
    if cfg.saved_samples.len() == before {
        return error_json(StatusCode::NOT_FOUND, "Không tìm thấy mẫu kiểm thử");
    }
    match save_universal_parser_config(&ctx.db, &cfg, &iso, ts).await {
        Ok(_) => json_response(&serde_json::json!({ "success": true }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

#[worker::send]
pub async fn post_parser_test(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if let Err(r) = require_csrf(&method, &uri, &headers) {
        return r;
    }
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let val = match read_bounded_json_body::<Value>(&headers, body, MAX_PARSER_BODY_BYTES).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(obj) = val.as_object() else {
        return error_json(StatusCode::BAD_REQUEST, "Payload kiểm thử không hợp lệ");
    };
    let owner_id = resolve_parser_owner(
        &ctx.auth,
        &uri,
        obj.get("owner_id").and_then(|v| v.as_str()),
    );
    let iso = now_iso();
    let ts = now_ms();
    let mut env_cfg = state.env.runtime_env_config();
    env_cfg.ingest_origin = Some("simulation");
    let settings = match pay_core::db::get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let effective_prefixes = resolve_merged_order_prefixes(&ctx.db, &settings).await;
    let cfg = match get_universal_parser_config(&ctx.db, &iso, ts).await {
        Ok(c) => c,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };

    let draft_rule: Option<UniversalParserRule> = if let Some(dr_val) = obj.get("draft_rule").filter(|v| !v.is_null()) {
        let Some(dr_map) = dr_val.as_object() else {
            return error_json(StatusCode::BAD_REQUEST, "draft_rule không hợp lệ");
        };
        let mut copy = dr_map.clone();
        if !copy.contains_key("id") {
            copy.insert("id".to_string(), Value::String("draft_preview".to_string()));
        }
        match sanitize_universal_parser_rule_input(&copy, None, &owner_id, &iso) {
            Ok(r) => Some(r),
            Err(err) => return error_json(StatusCode::BAD_REQUEST, &err),
        }
    } else {
        None
    };

    let payload_val = if let Some(p) = obj.get("payload") {
        p.clone()
    } else if let Some(raw_msg) = obj
        .get("raw_message")
        .or_else(|| obj.get("rawMessage"))
        .and_then(|v| v.as_str())
    {
        Value::String(raw_msg.to_string())
    } else {
        Value::String(String::new())
    };
    let source = obj.get("source").and_then(|v| v.as_str());
    let sender = obj.get("sender").and_then(|v| v.as_str());
    let subject = obj.get("subject").and_then(|v| v.as_str());
    let ai_mode = AiTestMode::from_args(
        obj.get("ai_mode").and_then(|v| v.as_str()),
        obj.get("use_ai").and_then(|v| v.as_bool()),
    );
    let commit = obj.get("commit").and_then(|v| v.as_bool()).unwrap_or(false);

    if (ai_mode == AiTestMode::Force
        || (ai_mode == AiTestMode::Auto && settings.ai_fallback_enabled))
        && is_ai_runtime_available(&state.env, &settings)
    {
        let rate_key = format!("parser_ai_test:{}", get_client_ip(&headers));
        if let Ok((allowed, retry_after)) =
            consume_action_rate_limit(&ctx.db, &rate_key, 20, 60, now_sec(), &iso).await
        {
            if !allowed {
                let retry_str = retry_after.to_string();
                return error_json_with_headers(
                    StatusCode::TOO_MANY_REQUESTS,
                    &format!("Kiểm thử AI quá nhanh. Vui lòng thử lại sau {retry_after} giây."),
                    &[("Retry-After", &retry_str)],
                );
            }
        }
    }

    let ai_hook = WorkerAiRefineHook::new(state.env.clone());
    let wall_clock = || now_ms() as f64;

    if commit {
        let raw_str = serde_json::to_string(&payload_val).unwrap_or_else(|_| "{}".to_string());
        let override_cfg = draft_rule.as_ref().map(|dr| UniversalParserConfig {
            schema_version: cfg.schema_version,
            builtin_fallback_enabled: false,
            rules: vec![dr.clone()],
            saved_samples: Vec::new(),
        });
        match ingest_universal_payload_full(
            &ctx.db,
            &env_cfg,
            &ai_hook,
            &raw_str,
            &payload_val,
            source,
            sender,
            subject,
            None,
            Some(&owner_id),
            draft_rule.as_ref(),
            override_cfg.as_ref(),
            ai_mode,
            ts,
            &wall_clock,
            &mut fill_random_bytes,
        )
        .await
        {
            Ok(res) => {
                state.spawn_pending_dispatches(res.pending_dispatches);
                let legacy_parsed = res
                    .outcome
                    .parsed
                    .clone()
                    .unwrap_or_else(|| universal_to_legacy_parsed(&res.universal, &effective_prefixes));
                let normalized = res.universal.normalized.clone();
                let mut out_val =
                    serde_json::to_value(&res.outcome).unwrap_or_else(|_| serde_json::json!({}));
                if let Some(m) = out_val.as_object_mut() {
                    m.insert(
                        "engine".to_string(),
                        serde_json::to_value(&res.universal).unwrap_or(Value::Null),
                    );
                    m.insert(
                        "normalized".to_string(),
                        serde_json::to_value(&normalized).unwrap_or(Value::Null),
                    );
                    m.insert(
                        "legacy_parsed".to_string(),
                        serde_json::to_value(&legacy_parsed).unwrap_or(Value::Null),
                    );
                    m.insert(
                        "stages".to_string(),
                        serde_json::to_value(&res.stages).unwrap_or(Value::Null),
                    );
                }
                json_response(&serde_json::json!({ "data": out_val }), StatusCode::OK, &[])
            }
            Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
        }
    } else {
        match evaluate_notification_pipeline(
            &ctx.db,
            &env_cfg,
            &ai_hook,
            &payload_val,
            source,
            sender,
            subject,
            Some(&owner_id),
            draft_rule.as_ref(),
            Some(&cfg),
            Some(&settings),
            Some(&effective_prefixes),
            ai_mode,
            ts,
            &wall_clock,
            &mut fill_random_bytes,
        )
        .await
        {
            Ok(eval_res) => json_response(
                &serde_json::json!({
                    "data": {
                        "status": "dry_run",
                        "engine": eval_res.engine,
                        "normalized": eval_res.final_normalized,
                        "legacy_parsed": eval_res.final_parsed,
                        "stages": eval_res.stages,
                        "ai_prompts": eval_res.ai_prompts,
                    }
                }),
                StatusCode::OK,
                &[],
            ),
            Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
        }
    }
}

#[worker::send]
pub async fn post_parser_ai_generate(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response<Body> {
    if let Err(r) = require_csrf(&method, &uri, &headers) {
        return r;
    }
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let iso = now_iso();
    let ts = now_ms();
    let rate_key = format!("parser_ai_gen:{}", get_client_ip(&headers));
    if let Ok((allowed, retry_after)) =
        consume_action_rate_limit(&ctx.db, &rate_key, 12, 60, now_sec(), &iso).await
    {
        if !allowed {
            let retry_str = retry_after.to_string();
            return error_json_with_headers(
                StatusCode::TOO_MANY_REQUESTS,
                &format!("Tạo Regex bằng AI quá nhanh. Vui lòng thử lại sau {retry_after} giây."),
                &[("Retry-After", &retry_str)],
            );
        }
    }
    let val = match read_bounded_json_body::<Value>(&headers, body, MAX_AI_GENERATE_BODY_BYTES).await
    {
        Ok(v) => v,
        Err(r) => return r,
    };
    let Some(obj) = val.as_object() else {
        return error_json(StatusCode::BAD_REQUEST, "Payload không hợp lệ");
    };
    let sample_text = obj
        .get("sample_text")
        .or_else(|| obj.get("raw_message"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if sample_text.is_empty() {
        return error_json(
            StatusCode::BAD_REQUEST,
            "Vui lòng nhập nội dung thông báo mẫu (sample_text)",
        );
    }
    let owner_id = resolve_parser_owner(
        &ctx.auth,
        &uri,
        obj.get("owner_id").and_then(Value::as_str),
    );
    let source = obj
        .get("source")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let sender = obj
        .get("sender")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let env_cfg = state.env.runtime_env_config();
    let settings = match get_settings(&ctx.db, &env_cfg, &iso, &mut fill_random_bytes).await {
        Ok(s) => s,
        Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    };
    let mut gen = generate_regex_rule_with_workers_ai(
        &state.env,
        &settings,
        sample_text,
        source,
        sender,
        &owner_id,
        &iso,
    )
    .await;

    let save_flag = obj.get("save").and_then(Value::as_bool) == Some(true);
    if save_flag && gen.ok && !gen.rules.is_empty() {
        let mut cfg = match get_universal_parser_config(&ctx.db, &iso, ts).await {
            Ok(c) => c,
            Err(e) => return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
        };
        let owner_count = cfg
            .rules
            .iter()
            .filter(|r| sanitize_owner_id(Some(&r.owner_id)) == owner_id)
            .count();
        if owner_count + gen.rules.len() > 100 {
            return error_json(
                StatusCode::BAD_REQUEST,
                "Đã đạt tối đa 100 quy tắc cho mỗi người dùng",
            );
        }
        let mut used_ids: HashSet<String> = cfg.rules.iter().map(|r| r.id.clone()).collect();
        for r in &mut gen.rules {
            if !used_ids.insert(r.id.clone()) {
                r.id = format!("upr_{ts}_{}", random_hex(4));
                used_ids.insert(r.id.clone());
            }
        }
        cfg.rules.extend(gen.rules.clone());
        if let Err(e) = save_universal_parser_config(&ctx.db, &cfg, &iso, ts).await {
            return error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0);
        }
        gen.saved = true;
    }

    json_response(&serde_json::json!({ "data": gen }), StatusCode::OK, &[])
}

#[derive(Deserialize, Default)]
pub struct ParserLogsQuery {
    channel: Option<String>,
    status: Option<String>,
    limit: Option<i64>,
    include_payload: Option<String>,
}

#[worker::send]
pub async fn get_parser_logs(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Query(q): Query<ParserLogsQuery>,
) -> Response<Body> {
    let ctx = match require_admin(&state, &method, &uri, &headers).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let include_payload = q
        .include_payload
        .as_deref()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let filters = InboundEventFilters {
        channel: q.channel.as_deref(),
        status: q.status.as_deref(),
        limit: Some(q.limit.unwrap_or(50).clamp(1, 200)),
        include_payload,
    };
    match list_inbound_events(&ctx.db, filters, &now_iso()).await {
        Ok(rows) => json_response(&serde_json::json!({ "data": rows }), StatusCode::OK, &[]),
        Err(e) => error_json(StatusCode::INTERNAL_SERVER_ERROR, &e.0),
    }
}

// suppress unused HashMap import if not referenced later
#[allow(dead_code)]
fn _unused_types(_: (&HashMap<String, String>, &Map<String, Value>)) {}
