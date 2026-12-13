use async_trait::async_trait;
use pay_core::ai_classifier::{
    apply_classified_payload, build_classifier_prompts, format_raw_ai_output,
    is_confirmed_agribank_payment, should_invoke_ai_fallback, AiClassifierProviderUsed,
    DEFAULT_AI_MODEL,
};
use pay_core::openai_compat::{
    build_upstream_http_error_message, extract_open_ai_text_and_json,
    parse_openai_models_response, redact_key_from_text, resolve_open_ai_endpoints,
};
use pay_core::pipeline::{AiClassifyDetail, AiRefineHook};
use pay_core::types::{
    AiGeneratedRuleOutcome, AiProviderMode, AppSettings, ParsedTransactionResult,
    UniversalParserConfig,
};
use pay_core::universal_parser::{
    build_ai_rule_generator_prompt, parse_ai_generated_parser_payload, run_universal_parser_engine,
    sanitize_owner_id,
};
use serde_json::{json, Map, Value};
use wasm_bindgen::JsValue;
use worker::{Headers, Method, Request, RequestInit, RequestRedirect};

use crate::env::AppEnv;
use crate::js_shims::{fetch_with_timeout, now_ms, read_response_bytes_bounded, run_workers_ai_json};

const MAX_OPENAI_RESPONSE_BYTES: usize = 256 * 1024;
const DEFAULT_CHAT_TIMEOUT_MS: u64 = 6500;
const DEFAULT_MODELS_TIMEOUT_MS: u64 = 5000;
const WORKERS_AI_TIMEOUT_MS: u64 = 4500;
const RULE_GEN_TIMEOUT_MS: u64 = 9000;

fn notify_ai_fallback(env: &AppEnv, settings: &AppSettings, context: &str, error: &str) {
    use pay_core::dispatcher::escape_html;
    use std::cell::Cell;

    if !settings.ai_fallback_telegram_notify
        || !settings.telegram_enabled
        || !pay_core::db::validate_telegram_bot_token(&settings.telegram_bot_token)
    {
        return;
    }
    let Some(chat) = settings
        .telegram_chat_id
        .split(|c: char| c.is_whitespace() || c == ',' || c == ';')
        .find(|s| !s.is_empty())
    else {
        return;
    };
    thread_local! {
        static LAST_ALERT: Cell<Option<i64>> = const { Cell::new(None) };
    }
    let now = now_ms();
    if LAST_ALERT.with(|last| {
        if last.get().is_some_and(|t| (0..60_000).contains(&(now - t))) {
            return true;
        }
        last.set(Some(now));
        false
    }) {
        return;
    }

    // Never forward provider responses: they may echo API keys or transaction data.
    let reason = if error.contains("(429)") {
        "API AI đã chạm giới hạn (429)"
    } else if error.contains("cấu trúc JSON") {
        "Phản hồi AI không đúng định dạng"
    } else {
        "API AI riêng không trả về kết quả"
    };
    let status = if settings.ai_workers_fallback && env.ai_bound() {
        "Đang thử lại bằng Workers AI."
    } else {
        "Không thể dùng Workers AI vì đã tắt dự phòng hoặc thiếu binding AI."
    };
    let model = pay_core::openai_compat::redact_key_from_text(
        &settings.ai_custom_text_model,
        Some(&settings.ai_custom_api_key),
    );
    let html = format!(
        "⚠️ <b>Cảnh báo AI · {context}</b>\n<code>{}</code> · {reason}\n{status}",
        escape_html(&model)
    );
    let token = settings.telegram_bot_token.clone();
    let chat = chat.to_string();
    let task = async move {
        if !crate::http_dispatch::send_telegram_message(&token, &chat, &html)
            .await
            .0
        {
            worker::console_warn!("[pay-personal] AI fallback alert delivery failed");
        }
    };
    if let Some(ctx) = &env.ctx {
        ctx.wait_until(task);
    } else {
        wasm_bindgen_futures::spawn_local(task);
    }
}

pub fn is_ai_runtime_available(env: &AppEnv, settings: &AppSettings) -> bool {
    let has_custom = settings.ai_provider == AiProviderMode::OpenaiCompatible
        && !settings.ai_custom_base_url.trim().is_empty()
        && !settings.ai_custom_text_model.trim().is_empty();
    has_custom || env.ai_bound()
}

pub struct OpenAiChatResult {
    pub raw_text: String,
    pub parsed_json: Option<Map<String, Value>>,
    pub model_used: String,
    pub endpoint_used: String,
}

enum BoundedJsonOutcome {
    Ok(Value),
    HttpErr { status: u16, body_text: String },
}

async fn fetch_bounded_json_or_err(
    url: &str,
    method: Method,
    headers: &[(String, String)],
    body: Option<&str>,
    timeout_ms: u64,
    api_key: Option<&str>,
) -> Result<BoundedJsonOutcome, String> {
    let req_headers = Headers::new();
    for (k, v) in headers {
        let _ = req_headers.set(k, v);
    }
    let mut init = RequestInit::new();
    init.with_method(method);
    init.with_headers(req_headers);
    init.with_redirect(RequestRedirect::Manual);
    if let Some(b) = body {
        init.with_body(Some(JsValue::from_str(b)));
    }
    let req = Request::new_with_init(url, &init).map_err(|e| redact_key_from_text(&e.to_string(), api_key))?;

    let mut resp = match fetch_with_timeout(req, timeout_ms).await {
        Ok(r) => r,
        Err(e) => {
            if e.contains("timeout") {
                let secs = (timeout_ms as f64 / 1000.0).round().max(1.0) as u64;
                return Err(format!("Hết thời gian chờ API AI ({secs} giây)"));
            }
            return Err(redact_key_from_text(&e, api_key));
        }
    };

    let status = resp.status_code();
    if (300..400).contains(&status) {
        return Err(format!(
            "API AI trả về chuyển hướng HTTP {status} (từ chối redirect để bảo mật)"
        ));
    }

    let bytes = read_response_bytes_bounded(
        &mut resp,
        MAX_OPENAI_RESPONSE_BYTES,
        "Phản hồi từ API AI vượt quá 256 KB",
    )
    .await
    .map_err(|e| redact_key_from_text(&e, api_key))?;

    let body_text = String::from_utf8_lossy(&bytes).into_owned();
    if !(200..300).contains(&status) {
        return Ok(BoundedJsonOutcome::HttpErr { status, body_text });
    }

    let parsed: Value = serde_json::from_str(&body_text)
        .map_err(|_| "Máy chủ API AI trả về dữ liệu không phải JSON hợp lệ".to_string())?;
    if !parsed.is_object() {
        return Err("Máy chủ API AI trả về dữ liệu không phải JSON hợp lệ".to_string());
    }
    Ok(BoundedJsonOutcome::Ok(parsed))
}

#[allow(clippy::too_many_arguments)]
pub async fn call_openai_compatible_chat(
    base_url: &str,
    api_key: Option<&str>,
    model: &str,
    messages: &[Value],
    max_tokens: u32,
    temperature: f64,
    json_mode: bool,
    timeout_ms: Option<u64>,
    allow_local: bool,
) -> Result<OpenAiChatResult, String> {
    let model_clean = model.trim();
    if model_clean.is_empty() {
        return Err("Thiếu tên model AI".to_string());
    }
    let endpoints = resolve_open_ai_endpoints(base_url, allow_local)?;
    let timeout = timeout_ms.unwrap_or(DEFAULT_CHAT_TIMEOUT_MS);

    let mut headers = vec![
        ("Content-Type".to_string(), "application/json".to_string()),
        ("Accept".to_string(), "application/json".to_string()),
    ];
    if let Some(k) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        headers.push(("Authorization".to_string(), format!("Bearer {k}")));
    }

    let build_body = |use_json_mode: bool| -> String {
        let mut payload = json!({
            "model": model_clean,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        });
        if use_json_mode {
            payload["response_format"] = json!({ "type": "json_object" });
        }
        payload.to_string()
    };

    let mut outcome = fetch_bounded_json_or_err(
        &endpoints.chat_completions_url,
        Method::Post,
        &headers,
        Some(&build_body(json_mode)),
        timeout,
        api_key,
    )
    .await?;

    if let BoundedJsonOutcome::HttpErr { status: 400, .. } = outcome {
        if json_mode {
            outcome = fetch_bounded_json_or_err(
                &endpoints.chat_completions_url,
                Method::Post,
                &headers,
                Some(&build_body(false)),
                timeout,
                api_key,
            )
            .await?;
        }
    }

    let json_val = match outcome {
        BoundedJsonOutcome::Ok(v) => v,
        BoundedJsonOutcome::HttpErr { status, body_text } => {
            return Err(build_upstream_http_error_message(status, &body_text, api_key));
        }
    };

    let (raw_text, parsed_json) = extract_open_ai_text_and_json(&json_val);
    let resp_model = json_val
        .get("model")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(model_clean)
        .to_string();

    Ok(OpenAiChatResult {
        raw_text,
        parsed_json,
        model_used: resp_model,
        endpoint_used: endpoints.chat_completions_url,
    })
}

pub async fn fetch_openai_compatible_models(
    base_url: &str,
    api_key: Option<&str>,
    allow_local: bool,
    timeout_ms: Option<u64>,
) -> Result<(Vec<String>, String), String> {
    let endpoints = resolve_open_ai_endpoints(base_url, allow_local)?;
    let mut headers = vec![("Accept".to_string(), "application/json".to_string())];
    if let Some(k) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        headers.push(("Authorization".to_string(), format!("Bearer {k}")));
    }

    let outcome = fetch_bounded_json_or_err(
        &endpoints.models_url,
        Method::Get,
        &headers,
        None,
        timeout_ms.unwrap_or(DEFAULT_MODELS_TIMEOUT_MS),
        api_key,
    )
    .await?;

    let json_val = match outcome {
        BoundedJsonOutcome::Ok(v) => v,
        BoundedJsonOutcome::HttpErr { status, body_text } => {
            return Err(build_upstream_http_error_message(status, &body_text, api_key));
        }
    };

    let models = parse_openai_models_response(&json_val, &endpoints.hostname);
    Ok((models, endpoints.models_url))
}

pub struct ClassifyAiOutput {
    pub result: ParsedTransactionResult,
    pub used_ai: bool,
    pub ai_reason: Option<String>,
    pub ai_error: Option<String>,
    pub provider_used: AiClassifierProviderUsed,
    pub model_used: String,
    pub endpoint_used: Option<String>,
    pub latency_ms: Option<i64>,
    pub raw_output: Option<String>,
}

pub async fn classify_with_workers_ai(
    env: &AppEnv,
    settings: &AppSettings,
    sender: &str,
    subject: &str,
    text: &str,
    custom_prefixes: &[String],
    fallback: ParsedTransactionResult,
) -> ClassifyAiOutput {
    let started_at = now_ms();
    let selected_model = if settings.ai_model.trim().is_empty() {
        DEFAULT_AI_MODEL.to_string()
    } else {
        settings.ai_model.trim().to_string()
    };
    // Direct diagnostics also use the deterministic merchant payment parser.
    if is_confirmed_agribank_payment(&fallback, text) {
        return ClassifyAiOutput {
            result: fallback,
            used_ai: false,
            ai_reason: Some("Mẫu Agribank báo đã thanh toán: tiền ra.".into()),
            ai_error: None,
            provider_used: AiClassifierProviderUsed::None,
            model_used: selected_model,
            endpoint_used: None,
            latency_ms: Some((now_ms() - started_at).max(1)),
            raw_output: None,
        };
    }
    let (system_prompt, user_prompt) = build_classifier_prompts(sender, subject, text);
    let allow_local = env.allow_local_webhooks();

    let mut custom_error: Option<String> = None;
    let can_use_custom = settings.ai_provider == AiProviderMode::OpenaiCompatible
        && !settings.ai_custom_base_url.trim().is_empty()
        && !settings.ai_custom_text_model.trim().is_empty();

    if can_use_custom {
        let custom_model = settings.ai_custom_text_model.trim().to_string();
        let messages = [
            json!({ "role": "system", "content": system_prompt }),
            json!({ "role": "user", "content": user_prompt }),
        ];
        match call_openai_compatible_chat(
            &settings.ai_custom_base_url,
            Some(&settings.ai_custom_api_key),
            &custom_model,
            &messages,
            300,
            0.0,
            true,
            Some(DEFAULT_CHAT_TIMEOUT_MS),
            allow_local,
        )
        .await
        {
            Ok(chat_res) => {
                let raw_out = format_raw_ai_output(
                    &chat_res.raw_text,
                    Some(&settings.ai_custom_api_key),
                    2400,
                );
                let parsed_map = chat_res.parsed_json.or_else(|| {
                    extract_open_ai_text_and_json(&Value::String(chat_res.raw_text.clone())).1
                });
                if let Some(ref data) = parsed_map {
                    if let Some(applied) =
                        apply_classified_payload(data, text, custom_prefixes, &fallback)
                    {
                        return ClassifyAiOutput {
                            result: applied.result,
                            used_ai: applied.used_ai,
                            ai_reason: applied.ai_reason,
                            ai_error: None,
                            provider_used: AiClassifierProviderUsed::OpenaiCompatible,
                            model_used: chat_res.model_used,
                            endpoint_used: Some(chat_res.endpoint_used),
                            latency_ms: Some((now_ms() - started_at).max(1)),
                            raw_output: Some(raw_out),
                        };
                    }
                }
                custom_error = Some(format!(
                    "Model {custom_model} trả về phản hồi không đúng cấu trúc JSON phân loại"
                ));
            }
            Err(e) => {
                worker::console_warn!("[pay-personal] OpenAI-compatible AI classifier failed");
                custom_error = Some(e);
            }
        }

        notify_ai_fallback(
            env,
            settings,
            "Phân loại giao dịch",
            custom_error.as_deref().unwrap_or_default(),
        );
        if !settings.ai_workers_fallback || !env.ai_bound() {
            return ClassifyAiOutput {
                result: fallback,
                used_ai: false,
                ai_reason: None,
                ai_error: custom_error,
                provider_used: AiClassifierProviderUsed::None,
                model_used: custom_model,
                endpoint_used: None,
                latency_ms: Some((now_ms() - started_at).max(1)),
                raw_output: None,
            };
        }
    }

    if !env.ai_bound() {
        return ClassifyAiOutput {
            result: fallback,
            used_ai: false,
            ai_reason: None,
            ai_error: Some(
                custom_error
                    .unwrap_or_else(|| "Workers AI binding chưa khả dụng ở môi trường hiện tại".to_string()),
            ),
            provider_used: AiClassifierProviderUsed::None,
            model_used: selected_model,
            endpoint_used: None,
            latency_ms: Some((now_ms() - started_at).max(1)),
            raw_output: None,
        };
    }

    let ai_input = json!({
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_prompt },
        ],
        "temperature": 0,
        "max_tokens": 256,
        "response_format": { "type": "json_object" },
    });

    match run_workers_ai_json(&env.raw, &selected_model, &ai_input, WORKERS_AI_TIMEOUT_MS).await {
        Ok(raw_val) => {
            let raw_str = serde_json::to_string_pretty(&raw_val).unwrap_or_default();
            let raw_out = format_raw_ai_output(&raw_str, Some(&settings.ai_custom_api_key), 2400);
            let (_, parsed_map) = extract_open_ai_text_and_json(&raw_val);
            if let Some(ref data) = parsed_map {
                if let Some(applied) =
                    apply_classified_payload(data, text, custom_prefixes, &fallback)
                {
                    let provider_used = if custom_error.is_some() {
                        AiClassifierProviderUsed::WorkersAiFallback
                    } else {
                        AiClassifierProviderUsed::WorkersAi
                    };
                    return ClassifyAiOutput {
                        result: applied.result,
                        used_ai: applied.used_ai,
                        ai_reason: applied.ai_reason,
                        ai_error: custom_error,
                        provider_used,
                        model_used: selected_model,
                        endpoint_used: None,
                        latency_ms: Some((now_ms() - started_at).max(1)),
                        raw_output: Some(raw_out),
                    };
                }
            }
            ClassifyAiOutput {
                result: fallback,
                used_ai: false,
                ai_reason: None,
                ai_error: custom_error,
                provider_used: AiClassifierProviderUsed::None,
                model_used: selected_model,
                endpoint_used: None,
                latency_ms: Some((now_ms() - started_at).max(1)),
                raw_output: Some(raw_out),
            }
        }
        Err(msg) => {
            worker::console_warn!("[pay-personal] Workers AI fallback error: {msg}");
            let combined = match custom_error {
                Some(ce) => format!("{ce} | Workers AI: {msg}"),
                None => msg,
            };
            ClassifyAiOutput {
                result: fallback,
                used_ai: false,
                ai_reason: None,
                ai_error: Some(combined),
                provider_used: AiClassifierProviderUsed::None,
                model_used: selected_model,
                endpoint_used: None,
                latency_ms: Some((now_ms() - started_at).max(1)),
                raw_output: None,
            }
        }
    }
}

pub async fn generate_regex_rule_with_workers_ai(
    env: &AppEnv,
    settings: &AppSettings,
    sample_text: &str,
    source: Option<&str>,
    sender: Option<&str>,
    owner_id: &str,
    now_iso: &str,
) -> AiGeneratedRuleOutcome {
    let started_at = now_ms();
    let owner = sanitize_owner_id(Some(owner_id));
    let selected_model = if settings.ai_model.trim().is_empty() {
        DEFAULT_AI_MODEL.to_string()
    } else {
        settings.ai_model.trim().to_string()
    };
    let prompt_used = build_ai_rule_generator_prompt(Some(sample_text), source, sender);
    let clean_sample = sample_text.trim();
    if clean_sample.is_empty() {
        return AiGeneratedRuleOutcome {
            ok: false,
            rules: Vec::new(),
            dry_run: None,
            saved: false,
            provider_used: "none".to_string(),
            model_used: selected_model,
            latency_ms: 1,
            prompt_used,
            raw_reply: String::new(),
            error: Some("Thiếu nội dung thông báo mẫu (sample_text) để AI phân tích".to_string()),
        };
    }

    let rule_gen_system = "Return ONLY one valid JSON block matching {\"rules\":[...]} with ReDoS-safe linear regex (no lookarounds, no backreferences, named group (?<amount>...)).";
    let allow_local = env.allow_local_webhooks();
    let mut raw_reply = String::new();
    let mut provider_used = "none".to_string();
    let mut model_used = selected_model.clone();
    let mut custom_error: Option<String> = None;

    let can_use_custom = settings.ai_provider == AiProviderMode::OpenaiCompatible
        && !settings.ai_custom_base_url.trim().is_empty()
        && !settings.ai_custom_text_model.trim().is_empty();

    if can_use_custom {
        let custom_model = settings.ai_custom_text_model.trim().to_string();
        model_used = custom_model.clone();
        let messages = [
            json!({ "role": "system", "content": rule_gen_system }),
            json!({ "role": "user", "content": prompt_used }),
        ];
        match call_openai_compatible_chat(
            &settings.ai_custom_base_url,
            Some(&settings.ai_custom_api_key),
            &custom_model,
            &messages,
            900,
            0.1,
            false,
            Some(RULE_GEN_TIMEOUT_MS),
            allow_local,
        )
        .await
        {
            Ok(chat_res) => {
                let raw_src = if !chat_res.raw_text.is_empty() {
                    chat_res.raw_text
                } else if let Some(ref j) = chat_res.parsed_json {
                    serde_json::to_string_pretty(j).unwrap_or_default()
                } else {
                    String::new()
                };
                raw_reply =
                    format_raw_ai_output(&raw_src, Some(&settings.ai_custom_api_key), 4000);
                provider_used = AiClassifierProviderUsed::OpenaiCompatible.as_str().to_string();
                model_used = chat_res.model_used;
            }
            Err(e) => {
                notify_ai_fallback(env, settings, "Sinh Regex", &e);
                custom_error = Some(e);
                if !settings.ai_workers_fallback || !env.ai_bound() {
                    return AiGeneratedRuleOutcome {
                        ok: false,
                        rules: Vec::new(),
                        dry_run: None,
                        saved: false,
                        provider_used: "none".to_string(),
                        model_used: custom_model,
                        latency_ms: (now_ms() - started_at).max(1),
                        prompt_used,
                        raw_reply: String::new(),
                        error: custom_error,
                    };
                }
            }
        }
    }

    if raw_reply.is_empty() {
        if !env.ai_bound() {
            return AiGeneratedRuleOutcome {
                ok: false,
                rules: Vec::new(),
                dry_run: None,
                saved: false,
                provider_used: "none".to_string(),
                model_used: selected_model,
                latency_ms: (now_ms() - started_at).max(1),
                prompt_used,
                raw_reply: String::new(),
                error: Some(
                    custom_error
                        .unwrap_or_else(|| "Workers AI binding chưa khả dụng ở môi trường hiện tại".to_string()),
                ),
            };
        }

        let ai_input = json!({
            "messages": [
                { "role": "system", "content": rule_gen_system },
                { "role": "user", "content": prompt_used },
            ],
            "temperature": 0.1,
            "max_tokens": 900,
        });
        match run_workers_ai_json(&env.raw, &selected_model, &ai_input, RULE_GEN_TIMEOUT_MS).await {
            Ok(raw_val) => {
                let (extracted_text, extracted_json) = extract_open_ai_text_and_json(&raw_val);
                let raw_src = if !extracted_text.is_empty() {
                    extracted_text
                } else if let Some(ref j) = extracted_json {
                    serde_json::to_string_pretty(j).unwrap_or_default()
                } else {
                    serde_json::to_string_pretty(&raw_val).unwrap_or_default()
                };
                raw_reply =
                    format_raw_ai_output(&raw_src, Some(&settings.ai_custom_api_key), 4000);
                provider_used = if custom_error.is_some() {
                    AiClassifierProviderUsed::WorkersAiFallback
                        .as_str()
                        .to_string()
                } else {
                    AiClassifierProviderUsed::WorkersAi.as_str().to_string()
                };
                model_used = selected_model.clone();
            }
            Err(msg) => {
                let combined = match custom_error {
                    Some(ce) => format!("{ce} | Workers AI: {msg}"),
                    None => msg,
                };
                return AiGeneratedRuleOutcome {
                    ok: false,
                    rules: Vec::new(),
                    dry_run: None,
                    saved: false,
                    provider_used: "none".to_string(),
                    model_used: selected_model,
                    latency_ms: (now_ms() - started_at).max(1),
                    prompt_used,
                    raw_reply: String::new(),
                    error: Some(combined),
                };
            }
        }
    }

    match parse_ai_generated_parser_payload(&raw_reply, &owner, now_iso) {
        Ok(rules) if !rules.is_empty() => {
            let mut enabled_rules = rules.clone();
            for r in &mut enabled_rules {
                r.enabled = true;
            }
            let dry_cfg = UniversalParserConfig {
                schema_version: 1,
                builtin_fallback_enabled: false,
                rules: enabled_rules,
                saved_samples: Vec::new(),
            };
            let wall_clock = || now_ms() as f64;
            let dry_run = run_universal_parser_engine(
                &Value::String(clean_sample.to_string()),
                source,
                sender,
                Some(&owner),
                &dry_cfg,
                None,
                &settings.order_prefixes,
                &wall_clock,
            );
            AiGeneratedRuleOutcome {
                ok: true,
                rules,
                dry_run: Some(dry_run),
                saved: false,
                provider_used,
                model_used,
                latency_ms: (now_ms() - started_at).max(1),
                prompt_used,
                raw_reply: raw_reply.chars().take(4000).collect(),
                error: None,
            }
        }
        Ok(_) => AiGeneratedRuleOutcome {
            ok: false,
            rules: Vec::new(),
            dry_run: None,
            saved: false,
            provider_used,
            model_used,
            latency_ms: (now_ms() - started_at).max(1),
            prompt_used,
            raw_reply: raw_reply.chars().take(4000).collect(),
            error: Some("AI không trả về quy tắc Regex hợp lệ".to_string()),
        },
        Err(err) => AiGeneratedRuleOutcome {
            ok: false,
            rules: Vec::new(),
            dry_run: None,
            saved: false,
            provider_used,
            model_used,
            latency_ms: (now_ms() - started_at).max(1),
            prompt_used,
            raw_reply: raw_reply.chars().take(4000).collect(),
            error: Some(err),
        },
    }
}

pub struct WorkerAiRefineHook {
    pub env: AppEnv,
}

impl WorkerAiRefineHook {
    pub fn new(env: AppEnv) -> Self {
        Self { env }
    }
}

#[async_trait(?Send)]
impl AiRefineHook for WorkerAiRefineHook {
    fn runtime_flags(&self, settings: &AppSettings) -> (bool, bool) {
        (
            self.env.ai_bound(),
            is_ai_runtime_available(&self.env, settings),
        )
    }

    async fn maybe_refine(
        &self,
        settings: &AppSettings,
        sender: &str,
        subject: &str,
        text: &str,
        parsed: ParsedTransactionResult,
        custom_prefixes: &[String],
    ) -> ParsedTransactionResult {
        if !settings.ai_fallback_enabled || !is_ai_runtime_available(&self.env, settings) {
            return parsed;
        }
        if !should_invoke_ai_fallback(&parsed, subject, text) {
            return parsed;
        }
        classify_with_workers_ai(
            &self.env,
            settings,
            sender,
            subject,
            text,
            custom_prefixes,
            parsed,
        )
        .await
        .result
    }

    async fn classify_detailed(
        &self,
        settings: &AppSettings,
        sender: &str,
        subject: &str,
        text: &str,
        fallback: &ParsedTransactionResult,
        custom_prefixes: &[String],
    ) -> AiClassifyDetail {
        let out = classify_with_workers_ai(
            &self.env,
            settings,
            sender,
            subject,
            text,
            custom_prefixes,
            fallback.clone(),
        )
        .await;
        AiClassifyDetail {
            result: out.result,
            used_ai: out.used_ai,
            provider_used: out.provider_used.as_str().to_string(),
            model_used: out.model_used,
            ai_reason: out.ai_reason,
            ai_error: out.ai_error,
            latency_ms: out.latency_ms,
            endpoint_used: out.endpoint_used,
            raw_output: out.raw_output,
        }
    }
}
