use crate::ai_classifier::{build_parser_ai_status, RECOMMENDED_WORKERS_AI_MODELS};
use crate::banks::{find_bank, VIETQR_BANKS};
use crate::catalog::{
    catalog_mapping_preset, inspect_catalog_payload, normalize_catalog_payload,
    parse_quick_menu_lines, sanitize_catalog_mapping, sanitize_receipt_style, RECEIPT_TEMPLATE_IDS,
};
use crate::crypto::{generate_random_secret, sha256_bytes_hex};
use crate::db::auth::{consume_action_rate_limit, epoch_ms_to_iso};
use crate::db::executor::{row_i64, row_str_or_empty, DbExecutor, DbValue};
use crate::db::inbound::{list_inbound_events, InboundEventFilters};
use crate::db::links_accounts::{
    add_bank_account, cancel_payment_link, create_payment_link, delete_bank_account,
    delete_payment_link, list_payment_links, map_payment_link_row, set_default_bank_account,
    CreatePaymentLinkInput,
};
use crate::db::push::delete_staff_push_subscriptions;
use crate::db::schema::ensure_schema;
use crate::db::settings::{
    get_settings, get_universal_parser_config, list_bank_accounts, resolve_origin_bound_secret,
    save_universal_parser_config, update_settings, RuntimeEnvConfig,
};
use crate::db::transactions::{
    get_dashboard_summary, get_transaction_detail, list_transactions, map_transaction_row,
    TransactionQueryFilters,
};
use crate::db::webhooks::{
    create_webhook, get_webhook_by_id, list_deliveries, list_webhooks, update_webhook,
    WebhookInput,
};
use crate::halftone::{
    build_default_halftone_art_grid, bytes_to_base64, normalize_color_mode,
    normalize_dither_method, pack_dark_bits, parse_hex_rgb, sanitize_halftone_preset,
    CANONICAL_HALFTONE_GRID_W,
};
use crate::mail::parse_stored_mail;
use crate::mcp_widgets::{get_mcp_widget_html, MCP_APP_MIME};
use crate::openai_compat::{resolve_open_ai_endpoints, resolve_submitted_ai_api_key};
use crate::parser::split_notification_batch;
use crate::pipeline::{
    evaluate_notification_pipeline, ingest_universal_payload_full, ingest_webhook_json,
    AiRefineHook, IngestBatchResult, NoopAiRefineHook, UniversalIngestBatchResult,
};
use crate::qr_png::{render_vietqr_png, RenderVietQrPngOptions};
use crate::ssrf::{assert_allowed_webhook_url, normalize_webhook_method};
use crate::types::{
    AiGeneratedRuleOutcome, AiProviderMode, AiTestMode, AppSettings, BankAccountRecord,
    BillSeqMode, CatalogItem, CatalogMappingPreset, DashboardSummary, HalftoneColorMode,
    HalftoneDitherMethod, HalftonePreset, IngestOutcome, McpToolGroupId, OrderLineItem,
    ParsedTransactionResult, PaymentLinkRecord, PaymentLinkStatus, QrStudioTemplate,
    ReceiptDividerSetting, ReceiptFontStyle, ReceiptHeaderAlign, ReceiptLogoShape,
    ReceiptTemplateId, TransactionRecord, UniversalParserRule, UniversalParserRuleVersion,
    UniversalParserSample, WebhookRule,
};
use crate::universal_parser::{
    build_ai_rule_generator_prompt, compile_template_to_regex, filter_config_for_owner,
    parse_ai_generated_parser_payload, sanitize_owner_id, sanitize_source_name,
    sanitize_universal_parser_rule_input, universal_parser_presets_json, validate_safe_regex,
    MAX_PREVIOUS_RULE_VERSIONS,
};
use crate::vietqr::{
    build_vietqr_image_url, format_vnd, generate_vietqr_payload, normalize_account_number,
    VietQrPayloadParams,
};
use crate::vn_speech::amount_to_vietnamese_words;
use async_trait::async_trait;
use regex_lite::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use url::form_urlencoded::Serializer as FormSerializer;

pub const SUPPORTED_MCP_VERSIONS: &[&str] = &["2025-03-26", "2024-11-05"];
pub const MAX_BATCH_SIZE: usize = 20;
pub const MAX_MCP_BYTES: usize = 256 * 1024;
pub const MAX_MCP_VISION_BYTES: usize = 2_306_867;

#[derive(Debug, Clone, Deserialize)]
struct RawMcpCatalog {
    instructions: String,
    tools: Vec<Value>,
    tool_groups: Vec<RawToolGroup>,
    resources: Vec<Value>,
    prompts: Vec<Value>,
    receipt_templates: Vec<Value>,
    qr_studio_templates: Vec<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawToolGroup {
    id: String,
    label: String,
    tool_names: Vec<String>,
}

struct CompiledMcpCatalog {
    instructions: String,
    tools: Vec<Value>,
    tool_by_name: HashMap<String, ToolMeta>,
    resources: Vec<Value>,
    prompts: Vec<Value>,
    receipt_templates: Vec<Value>,
    qr_studio_templates: Vec<Value>,
}

#[derive(Clone)]
struct ToolMeta {
    name: String,
    title: String,
    description: String,
    input_schema: Value,
    read_only: bool,
    group_id: Option<String>,
    group_label: Option<String>,
}

static CATALOG: OnceLock<CompiledMcpCatalog> = OnceLock::new();

fn catalog() -> &'static CompiledMcpCatalog {
    CATALOG.get_or_init(|| {
        let raw: RawMcpCatalog =
            serde_json::from_str(include_str!("mcp_catalog.json")).expect("valid mcp_catalog.json");
        let mut group_by_tool: HashMap<String, (String, String)> = HashMap::new();
        for grp in &raw.tool_groups {
            for t in &grp.tool_names {
                group_by_tool.insert(t.clone(), (grp.id.clone(), grp.label.clone()));
            }
        }
        let mut tool_by_name = HashMap::new();
        for tool in &raw.tools {
            if let Some(name) = tool.get("name").and_then(Value::as_str) {
                let title = tool
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or(name)
                    .to_string();
                let description = tool
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let input_schema = tool
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                let read_only = tool
                    .get("annotations")
                    .and_then(|a| a.get("readOnlyHint"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let grp = group_by_tool.get(name);
                tool_by_name.insert(
                    name.to_string(),
                    ToolMeta {
                        name: name.to_string(),
                        title,
                        description,
                        input_schema,
                        read_only,
                        group_id: grp.map(|g| g.0.clone()),
                        group_label: grp.map(|g| g.1.clone()),
                    },
                );
            }
        }
        CompiledMcpCatalog {
            instructions: raw.instructions,
            tools: raw.tools,
            tool_by_name,
            resources: raw.resources,
            prompts: raw.prompts,
            receipt_templates: raw.receipt_templates,
            qr_studio_templates: raw.qr_studio_templates,
        }
    })
}

pub fn mcp_server_instructions() -> &'static str {
    &catalog().instructions
}

pub fn mcp_tools_count() -> usize {
    catalog().tools.len()
}

pub fn mcp_resources_count() -> usize {
    catalog().resources.len()
}

pub fn mcp_prompts_count() -> usize {
    catalog().prompts.len()
}

pub fn has_mcp_tool(name: &str) -> bool {
    catalog().tool_by_name.contains_key(name.trim())
}

#[async_trait(?Send)]
pub trait McpServices {
    fn now_ms(&self) -> i64;
    fn fill_random(&self, buf: &mut [u8]);
    fn allow_local_webhooks(&self) -> bool;
    fn app_title(&self) -> String;
    fn env_cfg(&self) -> RuntimeEnvConfig;
    async fn load_merged_catalog(&self, settings: &AppSettings) -> Result<Value, String>;
    async fn fetch_remote_catalog_payload(
        &self,
        url: &str,
        api_key: Option<&str>,
    ) -> Result<Value, String>;
    async fn verify_transfer_receipt(
        &self,
        settings: &AppSettings,
        args: &Map<String, Value>,
    ) -> Result<Value, String>;
    fn is_ai_available(&self, settings: &AppSettings) -> bool;
    fn ai_bound(&self) -> bool {
        false
    }
    fn client_ip(&self) -> &str {
        "unknown"
    }
    fn ai_refine_hook(&self) -> &dyn AiRefineHook {
        &NoopAiRefineHook
    }
    async fn classify_with_ai(
        &self,
        settings: &AppSettings,
        sender: &str,
        subject: &str,
        text: &str,
        fallback: &ParsedTransactionResult,
    ) -> Result<Value, String>;
    async fn generate_regex_rule_ai(
        &self,
        settings: &AppSettings,
        sample_text: &str,
        source: Option<&str>,
        sender: Option<&str>,
        _owner_id: &str,
    ) -> AiGeneratedRuleOutcome {
        let model_used = if settings.ai_provider == AiProviderMode::OpenaiCompatible
            && !settings.ai_custom_text_model.trim().is_empty()
        {
            settings.ai_custom_text_model.trim().to_string()
        } else if !settings.ai_model.trim().is_empty() {
            settings.ai_model.trim().to_string()
        } else {
            crate::ai_classifier::DEFAULT_AI_MODEL.to_string()
        };
        AiGeneratedRuleOutcome {
            ok: false,
            rules: Vec::new(),
            dry_run: None,
            saved: false,
            provider_used: "none".to_string(),
            model_used,
            latency_ms: 0,
            prompt_used: build_ai_rule_generator_prompt(Some(sample_text), source, sender),
            raw_reply: String::new(),
            error: Some("Workers AI binding chưa khả dụng ở môi trường hiện tại".to_string()),
        }
    }
    async fn fetch_openai_compatible_models(
        &self,
        _base_url: &str,
        _api_key: &str,
    ) -> Result<(Vec<String>, String), String> {
        Err("fetch_openai_compatible_models chưa khả dụng ở môi trường này".to_string())
    }
    async fn dispatch_ingest_side_effects(&self, batch: IngestBatchResult) -> IngestOutcome {
        batch.outcome
    }
    async fn dispatch_universal_ingest_side_effects(
        &self,
        batch: UniversalIngestBatchResult,
    ) -> IngestOutcome {
        batch.outcome
    }
    async fn ingest_manual_tx(&self, payload: &Value, raw_body: &str) -> Result<Value, String>;
    async fn send_test_webhook(&self, rule: &WebhookRule) -> Result<Value, String>;
    async fn retry_transaction_deliveries(
        &self,
        detail: &TransactionRecord,
        settings: &AppSettings,
    ) -> Result<(), String>;
    async fn broadcast_payment_link(&self, link: &PaymentLinkRecord);
    async fn broadcast_transaction_update(&self, tx: &TransactionRecord);
    async fn revoke_staff_realtime(&self);
    async fn schedule_wakeup(&self, epoch_ms: i64);
    async fn sync_alarm(&self);
}

pub fn rpc_ok(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

pub fn rpc_err(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}

fn tool_ok(payload: Value) -> Value {
    let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string());
    json!({
        "content": [{ "type": "text", "text": text }],
        "structuredContent": payload,
    })
}

fn tool_err(message: &str) -> Value {
    let payload = json!({ "ok": false, "error": message });
    let text = serde_json::to_string_pretty(&payload).unwrap_or_else(|_| payload.to_string());
    json!({
        "isError": true,
        "content": [{ "type": "text", "text": text }],
        "structuredContent": payload,
    })
}

pub fn summarize_halftone_preset(p: &HalftonePreset) -> Value {
    json!({
        "preset_id": p.preset_id,
        "name": p.name,
        "dither": p.dither,
        "color_mode": p.color_mode,
        "fg": p.fg,
        "bg": p.bg,
        "created_at": p.created_at,
    })
}

pub fn to_public_mcp_settings(s: &AppSettings, can_write: bool) -> Value {
    let halftone_summaries: Vec<Value> = s
        .halftone_presets
        .iter()
        .map(summarize_halftone_preset)
        .collect();
    json!({
        "shop_name": s.shop_name,
        "shop_phone": s.shop_phone,
        "shop_address": s.shop_address,
        "receipt_footer": s.receipt_footer,
        "qr_subtitle": s.qr_subtitle,
        "qr_preset_tags": s.qr_preset_tags,
        "order_prefixes": s.order_prefixes,
        "bill_prefix": s.bill_prefix,
        "bill_seq_mode": s.bill_seq_mode,
        "bill_next_seq": s.bill_next_seq,
        "receipt_style": s.receipt_style,
        "has_receipt_logo": !s.receipt_logo.is_empty(),
        "halftone_presets": halftone_summaries,
        "catalog_api_url": s.catalog_api_url,
        "has_catalog_api_key": !s.catalog_api_key.is_empty(),
        "catalog_mapping": s.catalog_mapping,
        "catalog_preset_count": s.catalog_preset_items.len(),
        "strict_email_whitelist": s.strict_email_whitelist,
        "allowed_email_senders": s.allowed_email_senders,
        "telegram_enabled": s.telegram_enabled,
        "has_telegram_bot_token": !s.telegram_bot_token.is_empty(),
        "telegram_chat_id": s.telegram_chat_id,
        "ai_fallback_enabled": s.ai_fallback_enabled,
        "ai_model": s.ai_model,
        "ai_provider": s.ai_provider,
        "ai_custom_base_url": s.ai_custom_base_url,
        "has_ai_custom_api_key": !s.ai_custom_api_key.is_empty(),
        "ai_custom_text_model": s.ai_custom_text_model,
        "ai_custom_vision_model": s.ai_custom_vision_model,
        "ai_workers_fallback": s.ai_workers_fallback,
        "staff_viewer_enabled": s.staff_viewer_enabled,
        "staff_allowed_banks": s.staff_allowed_banks,
        "mcp_enabled": s.mcp_enabled,
        "mcp_allow_write": s.mcp_allow_write,
        "can_write": can_write,
        "inbound_email_address": s.inbound_email_address,
        "email_backup_forward_to": s.email_backup_forward_to,
    })
}

pub fn redact_webhook_rule_for_mcp(mut rule: WebhookRule) -> WebhookRule {
    crate::dispatcher::direct::redact_endpoint(&mut rule);
    if rule.secret_key.is_some() {
        rule.secret_key = Some("***".to_string());
    }
    if rule.api_key.is_some() {
        rule.api_key = Some("***".to_string());
    }
    if rule.extra_headers.is_some() {
        rule.extra_headers = Some("***".to_string());
    }
    rule
}

pub fn redact_dashboard_summary_for_mcp(
    summary: &DashboardSummary,
    allow_sensitive_tokens: bool,
) -> Value {
    let pending: Vec<Value> = summary
        .pending_confirmations
        .iter()
        .map(|ev| {
            let mail = parse_stored_mail(ev.payload_json.as_deref());
            let mut obj = Map::new();
            obj.insert("id".into(), json!(ev.id));
            obj.insert("channel".into(), json!(ev.channel));
            obj.insert("external_event_id".into(), json!(ev.external_event_id));
            obj.insert("status".into(), json!(ev.status));
            obj.insert("sender".into(), json!(ev.sender));
            obj.insert("recipient".into(), json!(ev.recipient));
            obj.insert("subject".into(), json!(ev.subject));
            obj.insert("has_confirmation".into(), json!(true));
            if allow_sensitive_tokens {
                obj.insert("preview".into(), json!(ev.preview));
                obj.insert(
                    "confirmation_code".into(),
                    json!(mail.as_ref().and_then(|m| m.confirmation_code.clone())),
                );
                obj.insert(
                    "confirmation_link".into(),
                    json!(mail.as_ref().and_then(|m| m.confirmation_link.clone())),
                );
                obj.insert(
                    "requested_by".into(),
                    json!(mail.as_ref().and_then(|m| m.requested_by.clone())),
                );
            }
            obj.insert("received_at".into(), json!(ev.received_at));
            Value::Object(obj)
        })
        .collect();

    let mut base = serde_json::to_value(summary).unwrap_or_else(|_| json!({}));
    if let Some(obj) = base.as_object_mut() {
        obj.insert("pending_confirmations".into(), Value::Array(pending));
    }
    base
}

fn dither_str(d: HalftoneDitherMethod) -> &'static str {
    match d {
        HalftoneDitherMethod::Floyd => "floyd",
        HalftoneDitherMethod::Atkinson => "atkinson",
        HalftoneDitherMethod::Bayer => "bayer",
        HalftoneDitherMethod::Threshold => "threshold",
    }
}

fn color_mode_str(c: HalftoneColorMode) -> &'static str {
    match c {
        HalftoneColorMode::Custom => "custom",
        HalftoneColorMode::Bank => "bank",
        HalftoneColorMode::Photo => "photo",
    }
}

fn receipt_template_str(t: ReceiptTemplateId) -> &'static str {
    match t {
        ReceiptTemplateId::ClassicThermal => "classic_thermal",
        ReceiptTemplateId::ModernCard => "modern_card",
        ReceiptTemplateId::TicketStub => "ticket_stub",
        ReceiptTemplateId::VintageStamp => "vintage_stamp",
        ReceiptTemplateId::LuxuryFrame => "luxury_frame",
        ReceiptTemplateId::MinimalNordic => "minimal_nordic",
        ReceiptTemplateId::BoldStreet => "bold_street",
        ReceiptTemplateId::CorporateInvoice => "corporate_invoice",
        ReceiptTemplateId::PastelRibbon => "pastel_ribbon",
        ReceiptTemplateId::DarkVip => "dark_vip",
    }
}

fn group_id_str(g: McpToolGroupId) -> &'static str {
    match g {
        McpToolGroupId::Ledger => "ledger",
        McpToolGroupId::PosQr => "pos_qr",
        McpToolGroupId::Studio => "studio",
        McpToolGroupId::Ops => "ops",
    }
}

fn get_disabled_group_set(settings: &AppSettings) -> HashSet<String> {
    settings
        .mcp_disabled_groups
        .iter()
        .map(|g| group_id_str(*g).to_string())
        .collect()
}

fn get_default_bank_account(accounts: &[BankAccountRecord]) -> Option<&BankAccountRecord> {
    accounts
        .iter()
        .find(|a| a.is_default)
        .or_else(|| accounts.first())
}

struct OwnedBankAccount {
    bank: &'static crate::banks::VietQrBank,
    account_number: String,
    account_holder: String,
}

async fn resolve_owned_mcp_bank_account(
    db: &dyn DbExecutor,
    args: &Map<String, Value>,
    now_iso: &str,
) -> Result<OwnedBankAccount, String> {
    let accounts = list_bank_accounts(db, now_iso)
        .await
        .map_err(|e| e.0)?;
    if accounts.is_empty() {
        return Err("Chưa có tài khoản ngân hàng nào được cấu hình trong shop. Hãy gọi upsert_bank_account trước.".to_string());
    }
    let req_bank_code = args
        .get("bank_code")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let req_acc_num = normalize_account_number(args.get("account_number").and_then(Value::as_str));

    if !req_bank_code.is_empty() || !req_acc_num.is_empty() {
        let req_bank = if !req_bank_code.is_empty() {
            let Some(b) = find_bank(Some(req_bank_code)) else {
                return Err(format!("Mã ngân hàng \"{req_bank_code}\" không hợp lệ"));
            };
            Some(b)
        } else {
            None
        };
        let matched = accounts.iter().find(|a| {
            let code_match = match req_bank {
                Some(rb) => {
                    let stored_code = find_bank(Some(&a.bank_code))
                        .map(|b| b.code)
                        .unwrap_or(a.bank_code.as_str());
                    stored_code.eq_ignore_ascii_case(rb.code)
                }
                None => true,
            };
            let acc_match = if !req_acc_num.is_empty() {
                normalize_account_number(Some(&a.account_number)) == req_acc_num
            } else {
                true
            };
            code_match && acc_match
        });
        let Some(m) = matched else {
            return Err("Tài khoản ngân hàng chưa được đăng ký trong cấu hình shop (bank_accounts). Hãy gọi upsert_bank_account để thêm tài khoản trước.".to_string());
        };
        let Some(bank) = find_bank(Some(&m.bank_code)) else {
            return Err("Tài khoản ngân hàng đã lưu có mã ngân hàng không hợp lệ".to_string());
        };
        return Ok(OwnedBankAccount {
            bank,
            account_number: normalize_account_number(Some(&m.account_number)),
            account_holder: m.account_holder.clone(),
        });
    }

    let def_acc = get_default_bank_account(&accounts)
        .ok_or_else(|| "Tài khoản ngân hàng mặc định không hợp lệ".to_string())?;
    let Some(bank) = find_bank(Some(&def_acc.bank_code)) else {
        return Err("Tài khoản ngân hàng mặc định không hợp lệ".to_string());
    };
    Ok(OwnedBankAccount {
        bank,
        account_number: normalize_account_number(Some(&def_acc.account_number)),
        account_holder: def_acc.account_holder.clone(),
    })
}

fn escape_regex(literal: &str) -> String {
    let mut out = String::with_capacity(literal.len() * 2);
    for ch in literal.chars() {
        if matches!(
            ch,
            '.' | '*' | '+' | '?' | '^' | '$' | '(' | ')' | '{' | '}' | '[' | ']' | '|' | '\\'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

async fn resolve_order_payment_check(
    db: &dyn DbExecutor,
    raw_code: &str,
    explicit_expected: Option<i64>,
    now_iso: &str,
) -> Result<Value, String> {
    ensure_schema(db, now_iso).await.map_err(|e| e.0)?;
    let order_code = raw_code.trim();
    if order_code.is_empty() {
        return Err("Thiếu mã đơn hàng order_code".to_string());
    }
    let link_row = db
        .query_one(
            "SELECT * FROM payment_links WHERE UPPER(order_code) = UPPER(?) OR LOWER(slug) = LOWER(?) LIMIT 1",
            &[
                DbValue::Text(order_code.to_string()),
                DbValue::Text(order_code.to_string()),
            ],
        )
        .await
        .map_err(|e| e.0)?;
    let payment_link = link_row.as_ref().map(map_payment_link_row);
    let search_code = payment_link
        .as_ref()
        .map(|l| l.order_code.as_str())
        .unwrap_or(order_code);

    let escaped = crate::db::open_api_store::escape_sql_like(search_code);
    let like_pat = format!("%{escaped}%");
    // A memo alone cannot establish payment for a real invoice. Keep the
    // text-only lookup for ad hoc orders that have no payment link.
    let tx_rows = if let Some(link) = &payment_link {
        db.query_all(
            "SELECT t.* FROM transactions t JOIN payment_allocations a ON a.transaction_id=t.id
             WHERE a.payment_link_id=? ORDER BY t.id DESC LIMIT 25",
            &[DbValue::Integer(link.id)],
        ).await
    } else {
        db.query_all(
            r#"SELECT * FROM transactions
               WHERE transaction_type = 'credit' AND LOWER(source) NOT IN ('manual','cash','debt','simulation','import')
                 AND (UPPER(COALESCE(order_id, '')) = UPPER(?) OR UPPER(COALESCE(description, '')) LIKE UPPER(?) ESCAPE '\')
               ORDER BY id DESC LIMIT 25"#,
            &[DbValue::Text(search_code.to_string()), DbValue::Text(like_pat)],
        ).await
    }.map_err(|e| e.0)?;

    let pat = format!(r"(?i)(?:^|[^A-Za-z0-9]){}(?:$|[^A-Za-z0-9])", escape_regex(search_code));
    let code_re = Regex::new(&pat).ok();
    let matched_transactions: Vec<TransactionRecord> = tx_rows
        .iter()
        .map(map_transaction_row)
        .filter(|tx| {
            tx.order_id
                .as_deref()
                .is_some_and(|oid| oid.eq_ignore_ascii_case(search_code))
                || code_re
                    .as_ref()
                    .is_some_and(|re| re.is_match(tx.description.as_deref().unwrap_or("")))
        })
        .collect();

    let total_from_txs: i64 = matched_transactions.iter().map(|t| t.amount).sum();
    let total_received = match &payment_link {
        Some(link) => link.paid_amount,
        None => total_from_txs,
    };
    let expected_amount = match &payment_link {
        Some(link) if link.expected_amount > 0 => link.expected_amount,
        _ => explicit_expected.filter(|&a| a > 0).unwrap_or(0),
    };

    let status = if total_received > 0 {
        if expected_amount > 0 {
            if total_received < expected_amount {
                "underpaid"
            } else if total_received > expected_amount {
                "overpaid"
            } else {
                "paid"
            }
        } else {
            "paid"
        }
    } else if let Some(ref link) = payment_link {
        match link.status {
            PaymentLinkStatus::Paid => "paid",
            PaymentLinkStatus::Overpaid => "overpaid",
            _ => "unpaid",
        }
    } else {
        "unpaid"
    };

    let remaining_amount = if expected_amount > 0 {
        (expected_amount - total_received).max(0)
    } else {
        0
    };

    Ok(json!({
        "order_code": search_code,
        "paid": status == "paid" || status == "overpaid",
        "status": status,
        "expected_amount": expected_amount,
        "total_received": total_received,
        "remaining_amount": remaining_amount,
        "payment_link": payment_link,
        "matched_transactions": matched_transactions,
    }))
}

async fn get_or_create_stable_profile_id(
    db: &dyn DbExecutor,
    now_iso: &str,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<String, String> {
    ensure_schema(db, now_iso).await.map_err(|e| e.0)?;
    if let Some(row) = db
        .query_one(
            "SELECT value FROM settings WHERE key = 'mcp_profile_id' LIMIT 1",
            &[],
        )
        .await
        .map_err(|e| e.0)?
    {
        let val = row_str_or_empty(&row, "value");
        if !val.trim().is_empty() {
            return Ok(val.trim().to_string());
        }
    }
    let candidate = generate_random_secret("prof_", 16, rng);
    db.execute(
        "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('mcp_profile_id', ?, ?)",
        &[
            DbValue::Text(candidate.clone()),
            DbValue::Text(now_iso.to_string()),
        ],
    )
    .await
    .map_err(|e| e.0)?;
    if let Some(row) = db
        .query_one(
            "SELECT value FROM settings WHERE key = 'mcp_profile_id' LIMIT 1",
            &[],
        )
        .await
        .map_err(|e| e.0)?
    {
        let val = row_str_or_empty(&row, "value");
        if !val.trim().is_empty() {
            return Ok(val.trim().to_string());
        }
    }
    Ok(candidate)
}

fn build_query_string(pairs: &[(&str, String)]) -> String {
    let mut ser = FormSerializer::new(String::new());
    for (k, v) in pairs {
        if !v.is_empty() {
            ser.append_pair(k, v);
        }
    }
    ser.finish()
}

fn arg_str<'a>(args: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn arg_i64(args: &Map<String, Value>, key: &str) -> Option<i64> {
    args.get(key).and_then(|v| match v {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().filter(|f| f.is_finite()).map(|f| f.round() as i64)),
        _ => None,
    })
}

fn arg_f64(args: &Map<String, Value>, key: &str) -> Option<f64> {
    args.get(key)
        .and_then(Value::as_f64)
        .filter(|f| f.is_finite())
}

fn value_as_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".to_string(),
        other => other.to_string(),
    }
}

fn value_is_truthy(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Null => false,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn mcp_random_hex(services: &dyn McpServices, n_bytes: usize) -> String {
    let mut buf = vec![0u8; n_bytes];
    services.fill_random(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

async fn enforce_mcp_ai_rate_limit(
    db: &dyn DbExecutor,
    services: &dyn McpServices,
) -> Result<(), String> {
    let now_ms = services.now_ms();
    let now_iso = epoch_ms_to_iso(now_ms);
    let key = format!("mcp_ai:{}", services.client_ip());
    let (allowed, retry_after_sec) =
        consume_action_rate_limit(db, &key, 20, 60, now_ms / 1000, &now_iso)
            .await
            .map_err(|e| e.0)?;
    if !allowed {
        return Err(format!(
            "Quá nhiều lượt gọi AI từ MCP. Vui lòng thử lại sau {retry_after_sec} giây."
        ));
    }
    Ok(())
}

pub enum McpToolOutcome {
    UnknownTool,
    Result(Value),
}

pub async fn execute_mcp_tool(
    name: &str,
    args: &Map<String, Value>,
    db: &dyn DbExecutor,
    services: &dyn McpServices,
    origin: &str,
    settings: &AppSettings,
    effective_allow_write: bool,
) -> McpToolOutcome {
    let cat = catalog();
    let Some(def) = cat.tool_by_name.get(name) else {
        return McpToolOutcome::UnknownTool;
    };

    let disabled_groups = get_disabled_group_set(settings);
    if let Some(ref gid) = def.group_id {
        if disabled_groups.contains(gid) {
            let glabel = def.group_label.as_deref().unwrap_or(gid.as_str());
            return McpToolOutcome::Result(tool_err(&format!(
                "Công cụ \"{name}\" thuộc nhóm \"{gid}\" ({glabel}) đang bị tắt trong MCP Tool Groups."
            )));
        }
    }

    if !def.read_only && !effective_allow_write {
        let reason = if !settings.mcp_allow_write {
            format!(
                "Công cụ \"{name}\" bị chặn vì MCP đang bật chế độ Chỉ đọc (mcp_allow_write = false). Hãy bật quyền Ghi trong trang MCP cho AI điều khiển nếu muốn cho phép thao tác này."
            )
        } else {
            format!(
                "Công cụ \"{name}\" bị chặn vì OAuth token hiện tại chỉ có quyền Chỉ đọc (scope mcp:read, thiếu mcp:write). Hãy cấp quyền mcp:write khi uỷ quyền OAuth để thực hiện thao tác này."
            )
        };
        return McpToolOutcome::Result(tool_err(&reason));
    }

    let now_ms = services.now_ms();
    let now_iso = epoch_ms_to_iso(now_ms);
    let allow_local = services.allow_local_webhooks();
    let app_title = services.app_title();
    let shop_name = if settings.shop_name.trim().is_empty() {
        app_title.clone()
    } else {
        settings.shop_name.trim().to_string()
    };
    let clean_origin = origin.trim_end_matches('/');

    let res: Result<Value, String> = async {
        match name {
            "get_profile" => {
                let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                let id = get_or_create_stable_profile_id(db, &now_iso, &mut rng).await?;
                let host = url::Url::parse(origin)
                    .ok()
                    .and_then(|u| u.host_str().map(|h| {
                        if let Some(p) = u.port() {
                            format!("{h}:{p}")
                        } else {
                            h.to_string()
                        }
                    }))
                    .unwrap_or_default();
                let nickname = if host.is_empty() {
                    shop_name.clone()
                } else {
                    format!("{shop_name} ({host})")
                };
                let mut profile = json!({
                    "id": id,
                    "name": shop_name,
                    "nickname": nickname,
                });
                let email_raw = settings.inbound_email_address.trim();
                if email_raw.contains('@') {
                    if let Some(obj) = profile.as_object_mut() {
                        obj.insert("email".into(), json!(email_raw));
                    }
                }
                Ok(tool_ok(profile))
            }

            "get_dashboard_summary" => {
                let summary = get_dashboard_summary(db, now_ms)
                    .await
                    .map_err(|e| e.0)?;
                Ok(tool_ok(redact_dashboard_summary_for_mcp(
                    &summary,
                    effective_allow_write,
                )))
            }

            "list_transactions" => {
                let filters = TransactionQueryFilters {
                    page: Some(arg_i64(args, "page").unwrap_or(1).max(1)),
                    limit: Some(arg_i64(args, "limit").unwrap_or(20).clamp(1, 100)),
                    search: arg_str(args, "search").map(ToString::to_string),
                    bank_code: arg_str(args, "bank_code").map(ToString::to_string),
                    tx_type: arg_str(args, "type").map(ToString::to_string),
                    source: arg_str(args, "source").map(ToString::to_string),
                    webhook_status: arg_str(args, "webhook_status").map(ToString::to_string),
                    date_from: arg_str(args, "date_from").map(ToString::to_string),
                    tag_id: arg_i64(args, "tag_id"),
                    tag_ids: Vec::new(),
                    all_tags: false,
                    report_visibility: arg_str(args, "report_visibility").map(ToString::to_string),
                    date_to: arg_str(args, "date_to").map(ToString::to_string),
                };
                let data = list_transactions(db, &filters, &now_iso)
                    .await
                    .map_err(|e| e.0)?;
                Ok(tool_ok(serde_json::to_value(data).unwrap_or_else(|_| json!({}))))
            }

            "get_transaction_detail" => {
                let id = arg_i64(args, "id").unwrap_or(0);
                if id <= 0 {
                    return Ok(tool_err("Thiếu ID giao dịch hợp lệ"));
                }
                let detail = get_transaction_detail(db, id, &now_iso)
                    .await
                    .map_err(|e| e.0)?;
                let Some(d) = detail else {
                    return Ok(tool_err(&format!("Không tìm thấy giao dịch #{id}")));
                };
                Ok(tool_ok(serde_json::to_value(d).unwrap_or_else(|_| json!({}))))
            }

            "check_order_payment" => {
                let code = arg_str(args, "order_code").unwrap_or("");
                let expected = arg_i64(args, "expected_amount");
                let mut report = resolve_order_payment_check(db, code, expected, &now_iso).await?;
                let payment_link: Option<PaymentLinkRecord> = report
                    .get("payment_link")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());

                let (bank, acc_num, acc_holder) = if let Some(ref pl) = payment_link {
                    (
                        find_bank(Some(&pl.bank_code)),
                        normalize_account_number(Some(&pl.account_number)),
                        pl.account_holder.clone(),
                    )
                } else {
                    let accounts = list_bank_accounts(db, &now_iso).await.map_err(|e| e.0)?;
                    if let Some(def_acc) = get_default_bank_account(&accounts) {
                        (
                            find_bank(Some(&def_acc.bank_code)),
                            normalize_account_number(Some(&def_acc.account_number)),
                            def_acc.account_holder.clone(),
                        )
                    } else {
                        (None, String::new(), String::new())
                    }
                };

                if let Some(obj) = report.as_object_mut() {
                    if let Some(ref pl) = payment_link {
                        obj.insert(
                            "checkout_url".into(),
                            json!(format!("{clean_origin}/pay/{}", pl.slug)),
                        );
                    }
                    if let Some(bank) = bank {
                        if !acc_num.is_empty() {
                            let status_str = obj
                                .get("status")
                                .and_then(Value::as_str)
                                .unwrap_or("unpaid");
                            let rem = obj
                                .get("remaining_amount")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                            let exp_amt = obj
                                .get("expected_amount")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                            let qr_amount = if status_str == "underpaid" && rem > 0 {
                                rem
                            } else if exp_amt > 0 {
                                exp_amt
                            } else {
                                0
                            };
                            let order_code_str = obj
                                .get("order_code")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let emv = generate_vietqr_payload(VietQrPayloadParams {
                                bin: bank.bin,
                                account_number: &acc_num,
                                amount: if qr_amount > 0 { Some(qr_amount as f64) } else { None },
                                add_info: if order_code_str.is_empty() { None } else { Some(&order_code_str) },
                                service_code: None,
                            })?;
                            let png_bytes = render_vietqr_png(&RenderVietQrPngOptions {
                                payload: &emv,
                                template: QrStudioTemplate::Sepay,
                                bank_code: bank.code,
                                bank_short_name: Some(bank.short_name),
                                account_number: &acc_num,
                                account_holder: Some(&acc_holder),
                                amount: if qr_amount > 0 { Some(qr_amount) } else { None },
                                add_info: if order_code_str.is_empty() { None } else { Some(&order_code_str) },
                                shop_name: Some(&shop_name),
                                badge: None,
                                dither: None,
                                contrast: None,
                                brightness: None,
                                color_mode: None,
                                fg_color: None,
                                bg_color: None,
                                preset: None,
                            })?;
                            let mut qpairs = vec![
                                ("bank", bank.code.to_string()),
                                ("acc", acc_num.clone()),
                                ("template", "sepay".to_string()),
                            ];
                            if qr_amount > 0 {
                                qpairs.push(("amount", qr_amount.to_string()));
                            }
                            if !order_code_str.is_empty() {
                                qpairs.push(("des", order_code_str.clone()));
                            }
                            let qs = build_query_string(&qpairs);

                            obj.insert("bank_code".into(), json!(bank.code));
                            obj.insert("bank_name".into(), json!(bank.short_name));
                            obj.insert("account_number".into(), json!(acc_num));
                            obj.insert("account_holder".into(), json!(acc_holder));
                            obj.insert("qr_amount".into(), json!(qr_amount));
                            obj.insert(
                                "qr_png_url".into(),
                                json!(format!("{clean_origin}/img?{qs}")),
                            );
                            obj.insert(
                                "qr_png_data_url".into(),
                                json!(format!("data:image/png;base64,{}", bytes_to_base64(&png_bytes))),
                            );
                            obj.insert(
                                "amount_in_words".into(),
                                if exp_amt > 0 {
                                    json!(amount_to_vietnamese_words(exp_amt))
                                } else {
                                    Value::Null
                                },
                            );
                        }
                    }
                }
                Ok(tool_ok(report))
            }

            "list_bank_accounts" => {
                let accounts = list_bank_accounts(db, &now_iso).await.map_err(|e| e.0)?;
                let include_banks = args.get("include_supported_banks").is_some_and(value_is_truthy);
                let mut payload = json!({
                    "accounts": accounts,
                    "default_account": get_default_bank_account(&accounts),
                });
                if include_banks {
                    let banks_json: Vec<Value> = VIETQR_BANKS
                        .iter()
                        .map(|b| {
                            json!({
                                "code": b.code,
                                "shortName": b.short_name,
                                "bin": b.bin,
                                "name": b.name,
                            })
                        })
                        .collect();
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("supported_banks".into(), Value::Array(banks_json));
                    }
                }
                Ok(tool_ok(payload))
            }

            "generate_vietqr" => {
                let owned = match resolve_owned_mcp_bank_account(db, args, &now_iso).await {
                    Ok(o) => o,
                    Err(msg) => return Ok(tool_err(&msg)),
                };
                let raw_tpl = arg_str(args, "template")
                    .map(|s| s.trim().to_ascii_lowercase())
                    .unwrap_or_else(|| "sepay".to_string());
                let (template, template_str) = match raw_tpl.as_str() {
                    "sepay" => (QrStudioTemplate::Sepay, "sepay"),
                    "standee" => (QrStudioTemplate::Standee, "standee"),
                    "compact" => (QrStudioTemplate::Compact, "compact"),
                    "qronly" => (QrStudioTemplate::Qronly, "qronly"),
                    "halftone" => (QrStudioTemplate::Halftone, "halftone"),
                    _ => {
                        return Ok(tool_err(
                            "template phải là sepay, standee, compact, qronly hoặc halftone",
                        ));
                    }
                };

                let amount_num = arg_i64(args, "amount").filter(|&a| a > 0).unwrap_or(0);
                let content: String = arg_str(args, "content")
                    .map(str::trim)
                    .unwrap_or("")
                    .chars()
                    .take(50)
                    .collect();
                let badge_text: Option<String> = arg_str(args, "badge")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.chars().take(24).collect());

                let emv_payload = generate_vietqr_payload(VietQrPayloadParams {
                    bin: owned.bank.bin,
                    account_number: &owned.account_number,
                    amount: if amount_num > 0 { Some(amount_num as f64) } else { None },
                    add_info: if content.is_empty() { None } else { Some(&content) },
                    service_code: None,
                })?;

                let dither_opt = arg_str(args, "dither")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| normalize_dither_method(Some(s)));
                let contrast_opt = arg_f64(args, "contrast").map(|c| c.clamp(0.2, 3.0));
                let brightness_opt = arg_f64(args, "brightness").map(|b| b.clamp(-0.8, 0.8));
                let color_mode_opt = arg_str(args, "color_mode")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| normalize_color_mode(Some(s)));
                let fg_opt = arg_str(args, "fg").map(str::trim).filter(|s| !s.is_empty());
                let bg_opt = arg_str(args, "bg").map(str::trim).filter(|s| !s.is_empty());
                let preset_id = arg_str(args, "preset").map(str::trim).unwrap_or("");
                let preset_obj = if !preset_id.is_empty() {
                    settings
                        .halftone_presets
                        .iter()
                        .find(|p| p.preset_id == preset_id)
                } else {
                    None
                };

                let mut svg_pairs = vec![
                    ("bank", owned.bank.code.to_string()),
                    ("acc", owned.account_number.clone()),
                ];
                if amount_num > 0 {
                    svg_pairs.push(("amount", amount_num.to_string()));
                }
                if !content.is_empty() {
                    svg_pairs.push(("des", content.clone()));
                }
                let qr_svg_qs = build_query_string(&svg_pairs);

                let mut img_pairs = vec![
                    ("bank", owned.bank.code.to_string()),
                    ("acc", owned.account_number.clone()),
                    ("template", template_str.to_string()),
                ];
                if amount_num > 0 {
                    img_pairs.push(("amount", amount_num.to_string()));
                }
                if !content.is_empty() {
                    img_pairs.push(("des", content.clone()));
                }
                if let Some(ref b) = badge_text {
                    img_pairs.push(("badge", b.clone()));
                }
                if let Some(d) = dither_opt {
                    img_pairs.push(("dither", dither_str(d).to_string()));
                }
                if let Some(c) = contrast_opt {
                    img_pairs.push(("contrast", c.to_string()));
                }
                if let Some(b) = brightness_opt {
                    img_pairs.push(("brightness", b.to_string()));
                }
                if let Some(cm) = color_mode_opt {
                    img_pairs.push(("colormode", color_mode_str(cm).to_string()));
                }
                if let Some(fg) = fg_opt {
                    img_pairs.push(("fg", fg.to_string()));
                }
                if let Some(bg) = bg_opt {
                    img_pairs.push(("bg", bg.to_string()));
                }
                if !preset_id.is_empty() {
                    img_pairs.push(("preset", preset_id.to_string()));
                }
                let img_qs = build_query_string(&img_pairs);

                let png_bytes = render_vietqr_png(&RenderVietQrPngOptions {
                    payload: &emv_payload,
                    template,
                    bank_code: owned.bank.code,
                    bank_short_name: Some(owned.bank.short_name),
                    account_number: &owned.account_number,
                    account_holder: Some(&owned.account_holder),
                    amount: if amount_num > 0 { Some(amount_num) } else { None },
                    add_info: if content.is_empty() { None } else { Some(&content) },
                    shop_name: Some(&shop_name),
                    badge: badge_text.as_deref(),
                    dither: dither_opt.map(dither_str),
                    contrast: contrast_opt,
                    brightness: brightness_opt,
                    color_mode: color_mode_opt.map(color_mode_str),
                    fg_color: fg_opt,
                    bg_color: bg_opt,
                    preset: preset_obj,
                })?;

                let mut out = json!({
                    "bank_code": owned.bank.code,
                    "bank_name": owned.bank.short_name,
                    "account_number": owned.account_number,
                    "account_holder": owned.account_holder,
                    "amount": amount_num,
                    "amount_formatted": if amount_num > 0 { format_vnd(amount_num as f64) } else { "Khách tự nhập".to_string() },
                    "amount_in_words": if amount_num > 0 { json!(amount_to_vietnamese_words(amount_num)) } else { Value::Null },
                    "content": content,
                    "template": template_str,
                    "emv_payload": emv_payload,
                    "qr_png_url": format!("{clean_origin}/img?{img_qs}"),
                    "qr_png_data_url": format!("data:image/png;base64,{}", bytes_to_base64(&png_bytes)),
                    "qr_svg_url": format!("{clean_origin}/api/qr/img?{qr_svg_qs}"),
                    "vietqr_image_url": build_vietqr_image_url(
                        owned.bank.code,
                        &owned.account_number,
                        if owned.account_holder.is_empty() { None } else { Some(&owned.account_holder) },
                        if amount_num > 0 { Some(amount_num as f64) } else { None },
                        if content.is_empty() { None } else { Some(&content) },
                        None,
                    ),
                });
                if let Some(b) = badge_text {
                    if let Some(obj) = out.as_object_mut() {
                        obj.insert("badge".into(), json!(b));
                    }
                }
                Ok(tool_ok(out))
            }

            "list_payment_links" => {
                let status = arg_str(args, "status");
                let limit = arg_i64(args, "limit").unwrap_or(30);
                let links = list_payment_links(db, status, limit, &now_iso)
                    .await
                    .map_err(|e| e.0)?;
                let enriched: Vec<Value> = links
                    .into_iter()
                    .map(|l| {
                        let qs = build_query_string(&[
                            ("bank", l.bank_code.clone()),
                            ("acc", l.account_number.clone()),
                            ("amount", l.expected_amount.to_string()),
                            ("des", l.order_code.clone()),
                        ]);
                        let mut v = serde_json::to_value(&l).unwrap_or_else(|_| json!({}));
                        if let Some(obj) = v.as_object_mut() {
                            obj.insert(
                                "checkout_url".into(),
                                json!(format!("{clean_origin}/pay/{}", l.slug)),
                            );
                            obj.insert(
                                "qr_svg_url".into(),
                                json!(format!("{clean_origin}/api/qr/img?{qs}")),
                            );
                        }
                        v
                    })
                    .collect();
                Ok(tool_ok(json!({ "payment_links": enriched })))
            }

            "list_webhooks_and_deliveries" => {
                let rules: Vec<WebhookRule> = list_webhooks(db, false, &now_iso)
                    .await
                    .map_err(|e| e.0)?
                    .into_iter()
                    .map(redact_webhook_rule_for_mcp)
                    .collect();
                let include_deliveries = args.get("include_deliveries").is_some_and(value_is_truthy);
                if !include_deliveries {
                    return Ok(tool_ok(json!({ "webhooks": rules })));
                }
                let limit = arg_i64(args, "limit").unwrap_or(20).clamp(1, 100);
                let status = arg_str(args, "delivery_status");
                let deliveries = list_deliveries(db, limit, status, &now_iso)
                    .await
                    .map_err(|e| e.0)?;
                Ok(tool_ok(json!({
                    "webhooks": rules,
                    "deliveries": deliveries,
                })))
            }

            "parse_bank_message" => {
                let has_payload_obj = args
                    .get("payload")
                    .is_some_and(Value::is_object);
                let text = arg_str(args, "text").map(str::trim).unwrap_or("");
                if text.is_empty() && !has_payload_obj {
                    return Ok(tool_err("Cần truyền text hoặc payload thông báo để kiểm thử"));
                }
                let sender = arg_str(args, "sender")
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let subject = arg_str(args, "subject")
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let source = arg_str(args, "source")
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let owner_id = sanitize_owner_id(arg_str(args, "owner_id"));
                let ai_mode = AiTestMode::from_args(
                    arg_str(args, "ai_mode"),
                    args.get("use_ai").and_then(Value::as_bool),
                );

                if (ai_mode == AiTestMode::Force
                    || (ai_mode == AiTestMode::Auto && settings.ai_fallback_enabled))
                    && services.is_ai_available(settings)
                {
                    enforce_mcp_ai_rate_limit(db, services).await?;
                }

                let draft_rule = if let Some(dr_val) = args.get("draft_rule").filter(|v| !v.is_null())
                {
                    let Some(dr_map) = dr_val.as_object() else {
                        return Ok(tool_err("draft_rule không hợp lệ"));
                    };
                    let mut copy = dr_map.clone();
                    if !copy.contains_key("id") {
                        copy.insert(
                            "id".to_string(),
                            Value::String("draft_mcp_preview".to_string()),
                        );
                    }
                    Some(sanitize_universal_parser_rule_input(
                        &copy,
                        None,
                        &owner_id,
                        &now_iso,
                    )?)
                } else {
                    None
                };

                let payload_val = if has_payload_obj {
                    args.get("payload").cloned().unwrap_or(Value::Null)
                } else {
                    Value::String(text.to_string())
                };

                let wall_clock = || db.current_epoch_ms().unwrap_or(now_ms) as f64;
                let env_cfg = services.env_cfg();
                let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                let eval_res = evaluate_notification_pipeline(
                    db,
                    &env_cfg,
                    services.ai_refine_hook(),
                    &payload_val,
                    source,
                    sender,
                    subject,
                    Some(&owner_id),
                    draft_rule.as_ref(),
                    None,
                    Some(settings),
                    None,
                    ai_mode,
                    now_ms,
                    &wall_clock,
                    &mut rng,
                )
                .await
                .map_err(|e| e.0)?;

                let mut result = json!({
                    "used_ai": eval_res.ai_meta.used_ai,
                    "provider": eval_res.ai_meta.provider_used,
                    "model": eval_res.ai_meta.model_used,
                    "parsed": eval_res.final_parsed,
                    "engine": eval_res.engine,
                    "normalized": eval_res.final_normalized,
                    "stages": eval_res.stages,
                    "duplicate_check": eval_res.stages.validation_and_dedupe.duplicate_check,
                    "ai_prompts": eval_res.ai_prompts,
                });
                if let Some(reason) = eval_res.ai_meta.ai_reason {
                    result["ai_reason"] = json!(reason);
                }
                if let Some(error) = eval_res.ai_meta.ai_error {
                    result["ai_error"] = json!(error);
                }
                Ok(tool_ok(result))
            }

            "ingest_notification" => {
                let has_payload_obj = args
                    .get("payload")
                    .is_some_and(Value::is_object);
                let text = arg_str(args, "text").map(str::trim).unwrap_or("");
                if text.is_empty() && !has_payload_obj {
                    return Ok(tool_err("Thiếu nội dung text hoặc payload thông báo"));
                }
                let sender = arg_str(args, "sender")
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let subject = arg_str(args, "subject")
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let source = arg_str(args, "source")
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let external_event_id = arg_str(args, "external_event_id")
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let raw_owner = arg_str(args, "owner_id")
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let ai_mode = AiTestMode::from_args(arg_str(args, "ai_mode"), None);

                if ai_mode == AiTestMode::Force && services.is_ai_available(settings) {
                    enforce_mcp_ai_rate_limit(db, services).await?;
                }

                let mut payload_map = if has_payload_obj {
                    args.get("payload")
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default()
                } else {
                    let mut m = Map::new();
                    m.insert("message".to_string(), Value::String(text.to_string()));
                    if let Some(s) = sender {
                        m.insert("sender".to_string(), Value::String(s.to_string()));
                    }
                    if let Some(sub) = subject {
                        m.insert("title".to_string(), Value::String(sub.to_string()));
                        m.insert("subject".to_string(), Value::String(sub.to_string()));
                    }
                    if let Some(src) = source {
                        m.insert("source".to_string(), Value::String(src.to_string()));
                    }
                    if let Some(eid) = external_event_id {
                        m.insert("event_id".to_string(), Value::String(eid.to_string()));
                    }
                    m
                };

                let env_cfg = services.env_cfg();
                let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                if !text.is_empty() && raw_owner.is_none() && split_notification_batch(text).len() > 1
                {
                    if let Some(s) = sender {
                        payload_map
                            .entry("sender".to_string())
                            .or_insert_with(|| Value::String(s.to_string()));
                    }
                    let raw_body =
                        serde_json::to_string(&payload_map).unwrap_or_else(|_| "{}".to_string());
                    let batch = ingest_webhook_json(
                        db,
                        &env_cfg,
                        &raw_body,
                        &payload_map,
                        services.ai_refine_hook(),
                        now_ms,
                        &mut rng,
                    )
                    .await
                    .map_err(|e| e.0)?;
                    let outcome = services.dispatch_ingest_side_effects(batch).await;
                    return Ok(tool_ok(
                        serde_json::to_value(&outcome).unwrap_or_else(|_| json!({})),
                    ));
                }

                let payload_val = Value::Object(payload_map);
                let raw_body =
                    serde_json::to_string(&payload_val).unwrap_or_else(|_| "{}".to_string());
                let wall_clock = || db.current_epoch_ms().unwrap_or(now_ms) as f64;
                let batch = ingest_universal_payload_full(
                    db,
                    &env_cfg,
                    services.ai_refine_hook(),
                    &raw_body,
                    &payload_val,
                    source,
                    sender,
                    subject,
                    external_event_id,
                    raw_owner,
                    None,
                    None,
                    ai_mode,
                    now_ms,
                    &wall_clock,
                    &mut rng,
                )
                .await
                .map_err(|e| e.0)?;
                let universal = batch.universal.clone();
                let stages = batch.stages.clone();
                let outcome = services.dispatch_universal_ingest_side_effects(batch).await;
                let mut out_val =
                    serde_json::to_value(&outcome).unwrap_or_else(|_| json!({}));
                if let Some(obj) = out_val.as_object_mut() {
                    obj.insert(
                        "universal".to_string(),
                        serde_json::to_value(&universal).unwrap_or(Value::Null),
                    );
                    obj.insert(
                        "stages".to_string(),
                        serde_json::to_value(&stages).unwrap_or(Value::Null),
                    );
                }
                Ok(tool_ok(out_val))
            }

            "verify_transfer_receipt" => {
                enforce_mcp_ai_rate_limit(db, services).await?;
                let result = services.verify_transfer_receipt(settings, args).await?;
                Ok(tool_ok(result))
            }

            "get_shop_settings" => Ok(tool_ok(to_public_mcp_settings(settings, effective_allow_write))),

            "create_payment_link" => {
                let owned = match resolve_owned_mcp_bank_account(db, args, &now_iso).await {
                    Ok(o) => o,
                    Err(msg) => return Ok(tool_err(&msg)),
                };
                let items: Vec<OrderLineItem> = args
                    .get("items")
                    .and_then(|v| serde_json::from_value::<Vec<OrderLineItem>>(v.clone()).ok())
                    .unwrap_or_default();
                let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                let created = create_payment_link(
                    db,
                    CreatePaymentLinkInput {
                        title: arg_str(args, "title").unwrap_or("").to_string(),
                        expected_amount: arg_i64(args, "expected_amount"),
                        discount: arg_i64(args, "discount"),
                        items,
                        order_code: arg_str(args, "order_code").map(ToString::to_string),
                        customer_name: arg_str(args, "customer_name").map(ToString::to_string),
                        expires_in_minutes: arg_i64(args, "expires_in_minutes"),
                        bank_code: owned.bank.code.to_string(),
                        account_number: owned.account_number,
                        account_holder: owned.account_holder,
                    },
                    now_ms,
                    &mut rng,
                )
                .await?;

                if let Some(ref exp_iso) = created.expires_at {
                    if let Some(ms) = crate::db::auth::parse_iso_to_epoch_ms(exp_iso) {
                        services.schedule_wakeup(ms).await;
                    }
                }

                let emv_payload = generate_vietqr_payload(VietQrPayloadParams {
                    bin: owned.bank.bin,
                    account_number: &created.account_number,
                    amount: if created.expected_amount > 0 {
                        Some(created.expected_amount as f64)
                    } else {
                        None
                    },
                    add_info: if created.order_code.is_empty() {
                        None
                    } else {
                        Some(&created.order_code)
                    },
                    service_code: None,
                })?;
                let png_bytes = render_vietqr_png(&RenderVietQrPngOptions {
                    payload: &emv_payload,
                    template: QrStudioTemplate::Sepay,
                    bank_code: &created.bank_code,
                    bank_short_name: Some(owned.bank.short_name),
                    account_number: &created.account_number,
                    account_holder: Some(&created.account_holder),
                    amount: if created.expected_amount > 0 {
                        Some(created.expected_amount)
                    } else {
                        None
                    },
                    add_info: if created.order_code.is_empty() {
                        None
                    } else {
                        Some(&created.order_code)
                    },
                    shop_name: Some(&shop_name),
                    badge: None,
                    dither: None,
                    contrast: None,
                    brightness: None,
                    color_mode: None,
                    fg_color: None,
                    bg_color: None,
                    preset: None,
                })?;

                let png_qs = build_query_string(&[
                    ("bank", created.bank_code.clone()),
                    ("acc", created.account_number.clone()),
                    ("amount", created.expected_amount.to_string()),
                    ("des", created.order_code.clone()),
                    ("template", "sepay".to_string()),
                ]);
                let svg_qs = build_query_string(&[
                    ("bank", created.bank_code.clone()),
                    ("acc", created.account_number.clone()),
                    ("amount", created.expected_amount.to_string()),
                    ("des", created.order_code.clone()),
                ]);

                Ok(tool_ok(json!({
                    "payment_link": created,
                    "checkout_url": format!("{clean_origin}/pay/{}", created.slug),
                    "qr_png_url": format!("{clean_origin}/img?{png_qs}"),
                    "qr_png_data_url": format!("data:image/png;base64,{}", bytes_to_base64(&png_bytes)),
                    "qr_svg_url": format!("{clean_origin}/api/qr/img?{svg_qs}"),
                    "amount_in_words": if created.expected_amount > 0 {
                        json!(amount_to_vietnamese_words(created.expected_amount))
                    } else {
                        Value::Null
                    },
                })))
            }

            "cancel_payment_link" => {
                let mut link_id = arg_i64(args, "id").unwrap_or(0);
                if link_id <= 0 {
                    if let Some(code) = arg_str(args, "order_code").map(str::trim).filter(|s| !s.is_empty()) {
                        ensure_schema(db, &now_iso).await.map_err(|e| e.0)?;
                        if let Some(row) = db
                            .query_one(
                                "SELECT id FROM payment_links WHERE UPPER(order_code) = UPPER(?) OR LOWER(slug) = LOWER(?) LIMIT 1",
                                &[
                                    DbValue::Text(code.to_string()),
                                    DbValue::Text(code.to_string()),
                                ],
                            )
                            .await
                            .map_err(|e| e.0)?
                        {
                            link_id = row_i64(&row, "id");
                        }
                    }
                }
                if link_id <= 0 {
                    return Ok(tool_err("Cần truyền id hoặc order_code của Payment Link"));
                }
                let updated = cancel_payment_link(db, link_id, &now_iso)
                    .await
                    .map_err(|e| e.0)?;
                let Some(link) = updated else {
                    return Ok(tool_err(&format!("Không tìm thấy Link thanh toán #{link_id}")));
                };
                services.broadcast_payment_link(&link).await;
                Ok(tool_ok(serde_json::to_value(link).unwrap_or_else(|_| json!({}))))
            }

            "delete_payment_link" => {
                ensure_schema(db, &now_iso).await.map_err(|e| e.0)?;
                let row = if let Some(id) = arg_i64(args, "id").filter(|&i| i > 0) {
                    db.query_one(
                        "SELECT id, order_code, slug FROM payment_links WHERE id = ? LIMIT 1",
                        &[DbValue::Integer(id)],
                    )
                    .await
                    .map_err(|e| e.0)?
                } else if let Some(code) = arg_str(args, "order_code").map(str::trim).filter(|s| !s.is_empty()) {
                    db.query_one(
                        "SELECT id, order_code, slug FROM payment_links WHERE UPPER(order_code) = UPPER(?) OR LOWER(slug) = LOWER(?) LIMIT 1",
                        &[
                            DbValue::Text(code.to_string()),
                            DbValue::Text(code.to_string()),
                        ],
                    )
                    .await
                    .map_err(|e| e.0)?
                } else {
                    return Ok(tool_err("Cần truyền id hoặc order_code của Payment Link cần xoá"));
                };
                let Some(r) = row else {
                    return Ok(tool_err("Không tìm thấy Link thanh toán để xoá"));
                };
                let link_id = row_i64(&r, "id");
                let order_code = row_str_or_empty(&r, "order_code");
                let slug = row_str_or_empty(&r, "slug");
                delete_payment_link(db, link_id, &now_iso)
                    .await
                    .map_err(|e| e.0)?;
                Ok(tool_ok(json!({
                    "deleted": true,
                    "id": link_id,
                    "order_code": order_code,
                    "slug": slug,
                })))
            }

            "upsert_bank_account" => {
                ensure_schema(db, &now_iso).await.map_err(|e| e.0)?;
                let bank = find_bank(arg_str(args, "bank_code"));
                let acc_num = normalize_account_number(arg_str(args, "account_number"));
                let holder = arg_str(args, "account_holder")
                    .map(|s| s.trim().to_uppercase())
                    .unwrap_or_default();
                let prefix = arg_str(args, "default_prefix")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_uppercase)
                    .unwrap_or_else(|| "DH".to_string());
                let Some(bank) = bank else {
                    return Ok(tool_err("Thiếu hoặc sai bank_code / account_number / account_holder"));
                };
                if acc_num.is_empty() || holder.is_empty() {
                    return Ok(tool_err("Thiếu hoặc sai bank_code / account_number / account_holder"));
                }
                let existing = db
                    .query_one(
                        "SELECT id FROM bank_accounts WHERE UPPER(bank_code) = UPPER(?) AND REPLACE(REPLACE(REPLACE(REPLACE(account_number, ' ', ''), CHAR(160), ''), '-', ''), '.', '') = ? LIMIT 1",
                        &[
                            DbValue::Text(bank.code.to_string()),
                            DbValue::Text(acc_num.clone()),
                        ],
                    )
                    .await
                    .map_err(|e| e.0)?;
                let count_row = db
                    .query_one("SELECT COUNT(*) as cnt FROM bank_accounts", &[])
                    .await
                    .map_err(|e| e.0)?;
                let existing_count = count_row.as_ref().map(|r| row_i64(r, "cnt")).unwrap_or(0);
                let should_be_default =
                    args.get("is_default").is_some_and(value_is_truthy)
                        || (existing.is_none() && existing_count == 0);

                let accounts = if let Some(ex) = existing {
                    let ex_id = row_i64(&ex, "id");
                    if should_be_default {
                        db.execute("UPDATE bank_accounts SET is_default = 0", &[])
                            .await
                            .map_err(|e| e.0)?;
                    }
                    db.execute(
                        "UPDATE bank_accounts SET bank_bin = ?, bank_name = ?, account_number = ?, account_holder = ?, default_prefix = ?, is_default = CASE WHEN ? = 1 THEN 1 ELSE is_default END WHERE id = ?",
                        &[
                            DbValue::Text(bank.bin.to_string()),
                            DbValue::Text(bank.short_name.to_string()),
                            DbValue::Text(acc_num),
                            DbValue::Text(holder),
                            DbValue::Text(prefix),
                            DbValue::Integer(if should_be_default { 1 } else { 0 }),
                            DbValue::Integer(ex_id),
                        ],
                    )
                    .await
                    .map_err(|e| e.0)?;
                    if let Some(cache) = db.isolate_cache() {
                        cache.clear_bank_accounts();
                    }
                    list_bank_accounts(db, &now_iso).await.map_err(|e| e.0)?
                } else {
                    add_bank_account(
                        db,
                        bank.code,
                        &acc_num,
                        &holder,
                        Some(&prefix),
                        should_be_default,
                        &now_iso,
                    )
                    .await?
                };

                Ok(tool_ok(json!({
                    "accounts": accounts,
                    "default_account": get_default_bank_account(&accounts),
                })))
            }

            "set_default_bank_account" => {
                let id = arg_i64(args, "id").unwrap_or(0);
                if id <= 0 {
                    return Ok(tool_err("Thiếu ID tài khoản hợp lệ"));
                }
                let updated = set_default_bank_account(db, id, &now_iso)
                    .await
                    .map_err(|e| e.0)?;
                let Some(accounts) = updated else {
                    return Ok(tool_err(&format!("Không tìm thấy tài khoản ngân hàng #{id}")));
                };
                Ok(tool_ok(json!({
                    "accounts": accounts,
                    "default_account": get_default_bank_account(&accounts),
                })))
            }

            "delete_bank_account" => {
                let id = arg_i64(args, "id").unwrap_or(0);
                if id <= 0 {
                    return Ok(tool_err("Thiếu ID tài khoản hợp lệ"));
                }
                let existing = db
                    .query_one(
                        "SELECT id FROM bank_accounts WHERE id = ?",
                        &[DbValue::Integer(id)],
                    )
                    .await
                    .map_err(|e| e.0)?;
                if existing.is_none() {
                    return Ok(tool_err(&format!("Không tìm thấy tài khoản ngân hàng #{id}")));
                }
                delete_bank_account(db, id, &now_iso)
                    .await
                    .map_err(|e| e.0)?;
                let accounts = list_bank_accounts(db, &now_iso)
                    .await
                    .map_err(|e| e.0)?;
                Ok(tool_ok(json!({
                    "deleted_id": id,
                    "accounts": accounts,
                })))
            }

            "update_shop_settings" => {
                let mut patch = Map::new();
                for k in [
                    "shop_name",
                    "shop_phone",
                    "shop_address",
                    "receipt_footer",
                    "qr_subtitle",
                    "inbound_email_address",
                ] {
                    if let Some(v) = args.get(k) {
                        patch.insert(k.to_string(), json!(value_as_string(v)));
                    }
                }
                for k in ["qr_preset_tags", "order_prefixes"] {
                    if let Some(v) = args.get(k) {
                        let arr = match v.as_array() {
                            Some(a) => a.iter().map(|x| json!(value_as_string(x))).collect(),
                            None => Vec::new(),
                        };
                        patch.insert(k.to_string(), Value::Array(arr));
                    }
                }
                for k in ["ai_fallback_enabled", "telegram_enabled"] {
                    if let Some(v) = args.get(k) {
                        patch.insert(k.to_string(), json!(value_is_truthy(v)));
                    }
                }
                // Deliberately ignore `email_backup_forward_to` here (F-005 parity).
                let env_cfg = services.env_cfg();
                let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                let updated = update_settings(db, &patch, &env_cfg, &now_iso, &mut rng).await?;
                Ok(tool_ok(to_public_mcp_settings(&updated, effective_allow_write)))
            }

            "manage_webhook" => {
                let action = arg_str(args, "action").unwrap_or("");
                match action {
                    "create" => {
                        let wh_name = arg_str(args, "name").map(str::trim).unwrap_or("");
                        let wh_url = arg_str(args, "url").map(str::trim).unwrap_or("");
                        if wh_name.is_empty() || wh_url.is_empty() {
                            return Ok(tool_err("Tạo Webhook cần name và url"));
                        }
                        assert_allowed_webhook_url(wh_url, allow_local)?;
                        let http_method =
                            normalize_webhook_method(arg_str(args, "http_method"))?.to_string();
                        let input = WebhookInput {
                            name: Some(wh_name.to_string()),
                            url: Some(wh_url.to_string()),
                            http_method: Some(http_method),
                            payload_format: Some(
                                arg_str(args, "payload_format")
                                    .unwrap_or("sepay")
                                    .to_string(),
                            ),
                            auth_type: Some("none".to_string()),
                            filter_type: Some(
                                arg_str(args, "filter_type").unwrap_or("credit").to_string(),
                            ),
                            require_sepay_ack: Some(
                                args.get("require_sepay_ack").is_some_and(value_is_truthy),
                            ),
                            is_active: Some(
                                args.get("is_active").is_none_or(|v| *v != Value::Bool(false)),
                            ),
                            ..WebhookInput::default()
                        };
                        let created = create_webhook(db, &input, &now_iso).await?;
                        Ok(tool_ok(json!({
                            "webhook": redact_webhook_rule_for_mcp(created),
                        })))
                    }
                    "update" => {
                        let id = arg_i64(args, "id").unwrap_or(0);
                        if id <= 0 {
                            return Ok(tool_err("Thiếu ID webhook"));
                        }
                        if let Some(u) = arg_str(args, "url") {
                            assert_allowed_webhook_url(u, allow_local)?;
                        }
                        let http_method = match arg_str(args, "http_method") {
                            Some(m) => Some(normalize_webhook_method(Some(m))?.to_string()),
                            None => None,
                        };
                        let input = WebhookInput {
                            name: args.get("name").map(value_as_string),
                            url: args.get("url").map(value_as_string),
                            http_method,
                            payload_format: arg_str(args, "payload_format").map(ToString::to_string),
                            filter_type: arg_str(args, "filter_type").map(ToString::to_string),
                            is_active: args.get("is_active").map(value_is_truthy),
                            require_sepay_ack: args.get("require_sepay_ack").map(value_is_truthy),
                            ..WebhookInput::default()
                        };
                        let updated = update_webhook(db, id, &input, &now_iso, allow_local).await?;
                        let Some(rule) = updated else {
                            return Ok(tool_err(&format!("Webhook #{id} không tồn tại")));
                        };
                        Ok(tool_ok(json!({
                            "webhook": redact_webhook_rule_for_mcp(rule),
                        })))
                    }
                    "delete" => {
                        let id = arg_i64(args, "id").unwrap_or(0);
                        if id <= 0 {
                            return Ok(tool_err("Thiếu ID webhook"));
                        }
                        ensure_schema(db, &now_iso).await.map_err(|e| e.0)?;
                        db.execute(
                            "DELETE FROM webhook_deliveries WHERE webhook_id = ?",
                            &[DbValue::Integer(id)],
                        )
                        .await
                        .map_err(|e| e.0)?;
                        db.execute(
                            "DELETE FROM webhooks WHERE id = ?",
                            &[DbValue::Integer(id)],
                        )
                        .await
                        .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({ "deleted_webhook_id": id })))
                    }
                    "test" => {
                        let id = arg_i64(args, "id").unwrap_or(0);
                        if id <= 0 {
                            return Ok(tool_err("Thiếu ID webhook"));
                        }
                        let rule = get_webhook_by_id(db, id, &now_iso)
                            .await
                            .map_err(|e| e.0)?;
                        let Some(r) = rule else {
                            return Ok(tool_err(&format!("Webhook #{id} không tồn tại")));
                        };
                        let mut outcome = services.send_test_webhook(&r).await?;
                        if let Some(obj) = outcome.as_object_mut() {
                            obj.remove("request_headers");
                        }
                        Ok(tool_ok(outcome))
                    }
                    "retry_transaction" => {
                        let tx_id = arg_i64(args, "transaction_id")
                            .or_else(|| arg_i64(args, "id"))
                            .unwrap_or(0);
                        if tx_id <= 0 {
                            return Ok(tool_err("Thiếu transaction_id"));
                        }
                        let detail = get_transaction_detail(db, tx_id, &now_iso)
                            .await
                            .map_err(|e| e.0)?;
                        let Some(d) = detail else {
                            return Ok(tool_err(&format!("Giao dịch #{tx_id} không tồn tại")));
                        };
                        services.retry_transaction_deliveries(&d, settings).await?;
                        services.sync_alarm().await;
                        let updated_detail = get_transaction_detail(db, tx_id, &now_iso)
                            .await
                            .map_err(|e| e.0)?;
                        if let Some(ref ud) = updated_detail {
                            let mut clone = ud.clone();
                            clone.raw_data = None;
                            clone.deliveries = Some(Vec::new());
                            services.broadcast_transaction_update(&clone).await;
                        }
                        Ok(tool_ok(json!({
                            "retried_transaction_id": tx_id,
                            "detail": updated_detail,
                        })))
                    }
                    _ => Ok(tool_err(
                        "action phải là create, update, delete, test hoặc retry_transaction",
                    )),
                }
            }

            "record_manual_transaction" => {
                let amount = arg_i64(args, "amount").unwrap_or(0);
                if amount <= 0 {
                    return Ok(tool_err("Số tiền giao dịch phải > 0 VND"));
                }
                let accounts = list_bank_accounts(db, &now_iso).await.map_err(|e| e.0)?;
                let def_acc = get_default_bank_account(&accounts);
                let tx_type = if arg_str(args, "transaction_type") == Some("debit") {
                    "debit"
                } else {
                    "credit"
                };
                let raw_arg_acc = normalize_account_number(arg_str(args, "account_number"));
                let bank_code = arg_str(args, "bank_code")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_uppercase)
                    .unwrap_or_else(|| {
                        // Unscoped nicknames must be unique across the whole shop.
                        if raw_arg_acc.bytes().any(|c| !c.is_ascii_digit()) {
                            return "OTHER".to_string();
                        }
                        def_acc
                            .map(|a| a.bank_code.clone())
                            .unwrap_or_else(|| "TPB".to_string())
                    });
                let bank = find_bank(Some(&bank_code));
                let fallback = def_acc.filter(|a| a.bank_code == bank.map(|b| b.code).unwrap_or(&bank_code));
                let account_number = if !raw_arg_acc.is_empty() {
                    raw_arg_acc
                } else {
                    normalize_account_number(fallback.map(|a| a.account_number.as_str()))
                };
                let order_code = arg_str(args, "order_code")
                    .map(|s| s.trim().to_uppercase())
                    .unwrap_or_default();
                let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                let ref_code = arg_str(args, "reference_code")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or_else(|| generate_random_secret("MCP", 4, &mut rng));
                let sender_name = arg_str(args, "sender_name").map(str::trim).unwrap_or("");
                let raw_desc = arg_str(args, "description").map(str::trim).unwrap_or("");
                let mut parts: Vec<String> = Vec::new();
                if !order_code.is_empty() {
                    parts.push(order_code.clone());
                }
                if !sender_name.is_empty() {
                    parts.push(format!("Tu {sender_name}"));
                }
                parts.push(if raw_desc.is_empty() {
                    "Ghi nhan qua MCP".to_string()
                } else {
                    raw_desc.to_string()
                });
                let content = parts.join(" ");

                let mut payload = json!({
                    "id": ref_code,
                    "gateway": bank.map(|b| b.short_name).unwrap_or(bank_code.as_str()),
                    "accountNumber": account_number,
                    "transferType": if tx_type == "debit" { "out" } else { "in" },
                    "transferAmount": amount,
                    "content": content,
                    "referenceCode": ref_code,
                });
                if !order_code.is_empty() {
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert("code".into(), json!(order_code));
                    }
                }
                let raw_body = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
                let outcome = services.ingest_manual_tx(&payload, &raw_body).await?;
                Ok(tool_ok(outcome))
            }

            "get_product_catalog" => {
                let cat_val = services.load_merged_catalog(settings).await?;
                let mut out = json!({
                    "catalog_api_url": settings.catalog_api_url,
                    "has_catalog_api_key": !settings.catalog_api_key.is_empty(),
                    "preset_items": settings.catalog_preset_items,
                });
                if let (Some(dst), Some(src)) = (out.as_object_mut(), cat_val.as_object()) {
                    for (k, v) in src {
                        dst.insert(k.clone(), v.clone());
                    }
                }
                Ok(tool_ok(out))
            }

            "configure_catalog_api" => {
                let raw_map = args.get("mapping").and_then(Value::as_object);
                let next_mapping = if let Some(m) = raw_map {
                    let base_mapping = m
                        .get("preset")
                        .and_then(Value::as_str)
                        .and_then(|s| {
                            serde_json::from_value::<CatalogMappingPreset>(Value::String(
                                s.trim().to_ascii_lowercase(),
                            ))
                            .ok()
                        })
                        .filter(|p| *p != settings.catalog_mapping.preset)
                        .map(catalog_mapping_preset)
                        .unwrap_or_else(|| settings.catalog_mapping.clone());
                    let mut merged = serde_json::to_value(&base_mapping)
                        .ok()
                        .and_then(|v| v.as_object().cloned())
                        .unwrap_or_default();
                    for (k, v) in m {
                        merged.insert(k.clone(), v.clone());
                    }
                    sanitize_catalog_mapping(&Value::Object(merged))
                } else {
                    settings.catalog_mapping.clone()
                };
                let target_url = match args.get("url") {
                    Some(v) => value_as_string(v).trim().to_string(),
                    None => settings.catalog_api_url.clone(),
                };
                let should_save = args.get("save").is_none_or(|v| *v != Value::Bool(false));
                let submitted_key = arg_str(args, "api_key");
                let (_, resolved_secret) = resolve_origin_bound_secret(
                    &settings.catalog_api_url,
                    &settings.catalog_api_key,
                    &target_url,
                    submitted_key,
                    allow_local,
                    "API Key nguồn sản phẩm",
                )?;

                let report = if let Some(sample_val) = args.get("sample_json") {
                    let parsed_sample = match sample_val {
                        Value::String(s) => serde_json::from_str::<Value>(s)
                            .map_err(|_| "sample_json không phải dữ liệu JSON hợp lệ".to_string()),
                        other => Ok(other.clone()),
                    };
                    match parsed_sample {
                        Ok(v) => Some(inspect_catalog_payload(&v, Some(&next_mapping))),
                        Err(msg) => return Ok(tool_err(&msg)),
                    }
                } else if !target_url.is_empty() {
                    let key_opt = if resolved_secret.is_empty() {
                        None
                    } else {
                        Some(resolved_secret.as_str())
                    };
                    let raw_payload = services
                        .fetch_remote_catalog_payload(&target_url, key_opt)
                        .await?;
                    Some(inspect_catalog_payload(&raw_payload, Some(&next_mapping)))
                } else if arg_str(args, "url") != Some("") {
                    return Ok(tool_err(
                        "Chưa có catalog_api_url. Hãy truyền url hoặc sample_json để kiểm tra và ánh xạ cấu trúc.",
                    ));
                } else {
                    None
                };

                let updated_settings = if should_save {
                    let mut patch = Map::new();
                    patch.insert(
                        "catalog_mapping".into(),
                        serde_json::to_value(&next_mapping).unwrap_or(Value::Null),
                    );
                    if args.get("url").is_some() {
                        patch.insert("catalog_api_url".into(), json!(target_url));
                    }
                    if let Some(k) = submitted_key {
                        patch.insert("catalog_api_key".into(), json!(k));
                    }
                    let env_cfg = services.env_cfg();
                    let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                    update_settings(db, &patch, &env_cfg, &now_iso, &mut rng).await?
                } else {
                    settings.clone()
                };

                let mapped_preview: Vec<CatalogItem> = report
                    .as_ref()
                    .map(|r| r.items.iter().take(15).cloned().collect())
                    .unwrap_or_default();

                Ok(tool_ok(json!({
                    "saved": should_save,
                    "catalog_api_url": updated_settings.catalog_api_url,
                    "has_catalog_api_key": !updated_settings.catalog_api_key.is_empty(),
                    "catalog_mapping": next_mapping,
                    "count": report.as_ref().map(|r| r.count).unwrap_or(0),
                    "detected_array_paths": report.as_ref().map(|r| &r.detected_array_paths).cloned().unwrap_or_default(),
                    "sample_keys": report.as_ref().map(|r| &r.sample_keys).cloned().unwrap_or_default(),
                    "raw_sample": report.as_ref().map(|r| &r.raw_sample).cloned().unwrap_or_default(),
                    "mapped_preview": mapped_preview,
                })))
            }

            "manage_product_catalog" => {
                let action = arg_str(args, "action").map(str::trim).unwrap_or("");
                let current = &settings.catalog_preset_items;
                let next_items: Vec<CatalogItem> = match action {
                    "upsert" | "replace" => {
                        let Some(items_val) = args.get("items").filter(|v| v.is_array()) else {
                            return Ok(tool_err(&format!(
                                "Thao tác \"{action}\" cần truyền mảng items"
                            )));
                        };
                        let incoming_map = args
                            .get("mapping")
                            .filter(|v| v.is_object())
                            .map(sanitize_catalog_mapping);
                        let normalized =
                            normalize_catalog_payload(items_val, incoming_map.as_ref());
                        if action == "replace" {
                            normalized.into_iter().take(300).collect()
                        } else {
                            let mut by_name: Vec<CatalogItem> = current.clone();
                            for item in normalized {
                                let lower = item.name.to_lowercase();
                                if let Some(slot) =
                                    by_name.iter_mut().find(|c| c.name.to_lowercase() == lower)
                                {
                                    *slot = item;
                                } else {
                                    by_name.push(item);
                                }
                            }
                            by_name.into_iter().take(300).collect()
                        }
                    }
                    "import_lines" => {
                        let text = arg_str(args, "lines_text").unwrap_or("");
                        let parsed = parse_quick_menu_lines(text);
                        if parsed.is_empty() {
                            return Ok(tool_err(
                                "Không nhận diện được dòng món nào trong lines_text (VD: \"Cà phê sữa - 29k\")",
                            ));
                        }
                        let mut by_name: Vec<CatalogItem> = current.clone();
                        for item in parsed {
                            let lower = item.name.to_lowercase();
                            if let Some(slot) =
                                by_name.iter_mut().find(|c| c.name.to_lowercase() == lower)
                            {
                                *slot = item;
                            } else {
                                by_name.push(item);
                            }
                        }
                        by_name.into_iter().take(300).collect()
                    }
                    "delete" => {
                        let targets: HashSet<String> = args
                            .get("delete_ids")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .map(|x| value_as_string(x).trim().to_lowercase())
                                    .filter(|s| !s.is_empty())
                                    .collect()
                            })
                            .unwrap_or_default();
                        if targets.is_empty() {
                            return Ok(tool_err(
                                "Cần truyền mảng delete_ids gồm ID hoặc tên món muốn xoá",
                            ));
                        }
                        current
                            .iter()
                            .filter(|item| {
                                !targets.contains(&item.id.to_lowercase())
                                    && !targets.contains(&item.name.to_lowercase())
                            })
                            .cloned()
                            .collect()
                    }
                    _ => {
                        return Ok(tool_err(
                            "action phải là upsert, replace, delete hoặc import_lines",
                        ));
                    }
                };
                let mut patch = Map::new();
                patch.insert(
                    "catalog_preset_items".into(),
                    serde_json::to_value(&next_items).unwrap_or(Value::Array(Vec::new())),
                );
                let env_cfg = services.env_cfg();
                let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                let updated = update_settings(db, &patch, &env_cfg, &now_iso, &mut rng).await?;
                Ok(tool_ok(json!({
                    "action": action,
                    "preset_count": updated.catalog_preset_items.len(),
                    "preset_items": updated.catalog_preset_items,
                })))
            }

            "configure_receipt_style" => {
                let mut draft = serde_json::to_value(&settings.receipt_style)
                    .ok()
                    .and_then(|v| v.as_object().cloned())
                    .unwrap_or_default();
                let mut style_touched = false;

                if let Some(v) = args.get("template") {
                    let tpl = value_as_string(v).trim().to_string();
                    let valid = RECEIPT_TEMPLATE_IDS
                        .iter()
                        .any(|t| receipt_template_str(*t) == tpl);
                    if !valid {
                        let allowed: Vec<&str> = RECEIPT_TEMPLATE_IDS
                            .iter()
                            .map(|t| receipt_template_str(*t))
                            .collect();
                        return Ok(tool_err(&format!(
                            "Mẫu hoá đơn không hợp lệ. Chọn 1 trong: {}",
                            allowed.join(", ")
                        )));
                    }
                    draft.insert("template".into(), json!(tpl));
                    style_touched = true;
                }
                if let Some(v) = args.get("accent_color") {
                    let hex = value_as_string(v).trim().to_string();
                    let valid_hex = hex.len() == 7
                        && hex.starts_with('#')
                        && hex[1..].bytes().all(|b| b.is_ascii_hexdigit());
                    if !valid_hex {
                        return Ok(tool_err(
                            "accent_color phải là mã màu hex 6 ký tự dạng #RRGGBB (VD: #1d4ed8)",
                        ));
                    }
                    draft.insert("accent_color".into(), json!(hex.to_ascii_lowercase()));
                    style_touched = true;
                }
                if let Some(v) = args.get("font_style") {
                    let fs = value_as_string(v).trim().to_string();
                    if !matches!(fs.as_str(), "sans" | "mono" | "serif") {
                        return Ok(tool_err("font_style phải là sans, mono hoặc serif"));
                    }
                    let _ = ReceiptFontStyle::Sans;
                    draft.insert("font_style".into(), json!(fs));
                    style_touched = true;
                }
                if let Some(v) = args.get("header_align") {
                    let ha = value_as_string(v).trim().to_string();
                    if !matches!(ha.as_str(), "auto" | "center" | "left") {
                        return Ok(tool_err("header_align phải là auto, center hoặc left"));
                    }
                    let _ = ReceiptHeaderAlign::Auto;
                    draft.insert("header_align".into(), json!(ha));
                    style_touched = true;
                }
                if let Some(v) = args.get("divider_style") {
                    let ds = value_as_string(v).trim().to_string();
                    if !matches!(
                        ds.as_str(),
                        "auto" | "dashed" | "dotted" | "solid" | "double" | "ornament"
                    ) {
                        return Ok(tool_err(
                            "divider_style phải là auto, dashed, dotted, solid, double hoặc ornament",
                        ));
                    }
                    let _ = ReceiptDividerSetting::Auto;
                    draft.insert("divider_style".into(), json!(ds));
                    style_touched = true;
                }
                if let Some(v) = args.get("show_logo") {
                    draft.insert("show_logo".into(), json!(value_is_truthy(v)));
                    style_touched = true;
                }
                if let Some(v) = args.get("logo_shape") {
                    let ls = value_as_string(v).trim().to_string();
                    if !matches!(ls.as_str(), "rounded" | "circle" | "square") {
                        return Ok(tool_err("logo_shape phải là rounded, circle hoặc square"));
                    }
                    let _ = ReceiptLogoShape::Rounded;
                    draft.insert("logo_shape".into(), json!(ls));
                    style_touched = true;
                }
                if let Some(v) = args.get("logo_size") {
                    let Some(sz) = v.as_f64().filter(|f| f.is_finite()) else {
                        return Ok(tool_err("logo_size phải nằm trong khoảng 28 đến 96"));
                    };
                    if !(28.0..=96.0).contains(&sz) {
                        return Ok(tool_err("logo_size phải nằm trong khoảng 28 đến 96"));
                    }
                    draft.insert("logo_size".into(), json!(sz.round() as i64));
                    style_touched = true;
                }
                if let Some(v) = args.get("custom_tagline") {
                    draft.insert("custom_tagline".into(), json!(value_as_string(v)));
                    style_touched = true;
                }
                if let Some(v) = args.get("stamp_label") {
                    draft.insert("stamp_label".into(), json!(value_as_string(v)));
                    style_touched = true;
                }

                let mut patch = Map::new();
                if style_touched {
                    let sanitized = sanitize_receipt_style(&Value::Object(draft));
                    patch.insert(
                        "receipt_style".into(),
                        serde_json::to_value(sanitized).unwrap_or(Value::Null),
                    );
                }
                if let Some(v) = args.get("receipt_footer") {
                    patch.insert("receipt_footer".into(), json!(value_as_string(v)));
                }
                if let Some(v) = args.get("bill_prefix") {
                    patch.insert("bill_prefix".into(), json!(value_as_string(v)));
                }
                if let Some(v) = args.get("bill_seq_mode") {
                    let mode = value_as_string(v).trim().to_string();
                    if !matches!(mode.as_str(), "date_random" | "counter" | "random") {
                        return Ok(tool_err(
                            "bill_seq_mode phải là date_random, counter hoặc random",
                        ));
                    }
                    let _ = BillSeqMode::DateRandom;
                    patch.insert("bill_seq_mode".into(), json!(mode));
                }
                if let Some(v) = args.get("bill_next_seq") {
                    patch.insert("bill_next_seq".into(), v.clone());
                }
                if args.get("clear_logo") == Some(&Value::Bool(true)) {
                    patch.insert("receipt_logo".into(), json!(""));
                }

                let env_cfg = services.env_cfg();
                let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                let updated = update_settings(db, &patch, &env_cfg, &now_iso, &mut rng).await?;
                Ok(tool_ok(to_public_mcp_settings(&updated, effective_allow_write)))
            }

            "configure_alerts_and_security" => {
                let mut patch = Map::new();
                for k in [
                    "telegram_enabled",
                    "ai_fallback_enabled",
                    "strict_email_whitelist",
                    "staff_viewer_enabled",
                ] {
                    if let Some(v) = args.get(k) {
                        patch.insert(k.to_string(), json!(value_is_truthy(v)));
                    }
                }
                for k in [
                    "telegram_bot_token",
                    "telegram_chat_id",
                    "ai_model",
                    "inbound_email_address",
                    "email_backup_forward_to",
                ] {
                    if let Some(v) = args.get(k) {
                        patch.insert(k.to_string(), json!(value_as_string(v)));
                    }
                }
                let mut staff_changed = patch.get("staff_viewer_enabled") == Some(&Value::Bool(false));
                if let Some(v) = args.get("staff_allowed_banks") {
                    let Some(arr) = v.as_array() else {
                        return Ok(tool_err("staff_allowed_banks phải là mảng mã ngân hàng"));
                    };
                    let clean: Vec<String> = arr
                        .iter()
                        .map(|b| value_as_string(b).trim().to_uppercase())
                        .filter(|s| !s.is_empty())
                        .collect();
                    patch.insert("staff_allowed_banks".into(), json!(clean));
                    staff_changed = true;
                }
                let raw_senders = args
                    .get("senders")
                    .and_then(Value::as_array)
                    .or_else(|| args.get("allowed_email_senders").and_then(Value::as_array));
                if args.get("senders_action").is_some() && raw_senders.is_none() {
                    return Ok(tool_err(
                        "Cần truyền mảng senders (hoặc allowed_email_senders) khi dùng senders_action",
                    ));
                }
                if let Some(arr) = raw_senders {
                    let action = arg_str(args, "senders_action")
                        .map(str::trim)
                        .unwrap_or("replace");
                    let normalized: Vec<String> = arr
                        .iter()
                        .map(|s| value_as_string(s).trim().to_lowercase())
                        .filter(|s| !s.is_empty())
                        .collect();
                    let next_senders: Vec<String> = match action {
                        "add" => {
                            let mut seen = HashSet::new();
                            let mut out = Vec::new();
                            for s in settings
                                .allowed_email_senders
                                .iter()
                                .chain(normalized.iter())
                            {
                                if seen.insert(s.clone()) {
                                    out.push(s.clone());
                                }
                            }
                            out
                        }
                        "remove" => {
                            let rem: HashSet<String> = normalized.into_iter().collect();
                            settings
                                .allowed_email_senders
                                .iter()
                                .filter(|s| !rem.contains(&s.trim().to_lowercase()))
                                .cloned()
                                .collect()
                        }
                        "replace" => {
                            let mut seen = HashSet::new();
                            let mut out = Vec::new();
                            for s in normalized {
                                if seen.insert(s.clone()) {
                                    out.push(s);
                                }
                            }
                            out
                        }
                        _ => {
                            return Ok(tool_err("senders_action phải là replace, add hoặc remove"));
                        }
                    };
                    patch.insert("allowed_email_senders".into(), json!(next_senders));
                }

                let env_cfg = services.env_cfg();
                let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                let updated = update_settings(db, &patch, &env_cfg, &now_iso, &mut rng).await?;
                if staff_changed {
                    services.revoke_staff_realtime().await;
                    let _ = delete_staff_push_subscriptions(db, &now_iso).await;
                }
                Ok(tool_ok(to_public_mcp_settings(&updated, effective_allow_write)))
            }

            "manage_halftone_presets" => {
                let action = arg_str(args, "action").map(str::trim).unwrap_or("");
                match action {
                    "list" => {
                        let presets: Vec<Value> = settings
                            .halftone_presets
                            .iter()
                            .map(summarize_halftone_preset)
                            .collect();
                        Ok(tool_ok(json!({
                            "action": "list",
                            "count": presets.len(),
                            "presets": presets,
                        })))
                    }
                    "create_procedural" => {
                        if let Some(fg) = args.get("fg") {
                            let s = value_as_string(fg);
                            if parse_hex_rgb(Some(&s)).is_none() {
                                return Ok(tool_err("Màu fg phải là mã hex hợp lệ (VD: #0f172a)"));
                            }
                        }
                        if let Some(bg) = args.get("bg") {
                            let s = value_as_string(bg);
                            if parse_hex_rgb(Some(&s)).is_none() {
                                return Ok(tool_err("Màu bg phải là mã hex hợp lệ (VD: #ffffff)"));
                            }
                        }
                        let grid_w = arg_i64(args, "grid_w")
                            .map(|g| g.clamp(63, 270) as usize)
                            .unwrap_or(CANONICAL_HALFTONE_GRID_W as usize);
                        let dither = normalize_dither_method(arg_str(args, "dither"));
                        let contrast = arg_f64(args, "contrast")
                            .map(|c| c.clamp(0.2, 3.0))
                            .unwrap_or(1.25);
                        let brightness = arg_f64(args, "brightness")
                            .map(|b| b.clamp(-0.8, 0.8))
                            .unwrap_or(0.0);
                        let color_mode = normalize_color_mode(arg_str(args, "color_mode"));
                        let bits =
                            build_default_halftone_art_grid(grid_w, dither, contrast, brightness);
                        let bits_pack = pack_dark_bits(&bits);
                        let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                        let preset_id = arg_str(args, "preset_id")
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                            .unwrap_or_else(|| generate_random_secret("ht_", 4, &mut rng));
                        let preset_name = arg_str(args, "name")
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&preset_id)
                            .to_string();
                        let fg = arg_str(args, "fg")
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("#0f172a");
                        let bg = arg_str(args, "bg")
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("#ffffff");

                        let candidate = json!({
                            "preset_id": preset_id,
                            "name": preset_name,
                            "grid_w": grid_w,
                            "dither": dither_str(dither),
                            "contrast": contrast,
                            "brightness": brightness,
                            "color_mode": color_mode_str(color_mode),
                            "fg": fg,
                            "bg": bg,
                            "bits_pack": bits_pack,
                            "created_at": now_iso,
                        });
                        let Some(sanitized) = sanitize_halftone_preset(&candidate, &now_iso) else {
                            return Ok(tool_err(
                                "Thông số Halftone Preset không hợp lệ (preset_id chỉ gồm chữ, số, _ hoặc -)",
                            ));
                        };
                        let mut next_list: Vec<HalftonePreset> = Vec::with_capacity(20);
                        next_list.push(sanitized.clone());
                        for p in &settings.halftone_presets {
                            if p.preset_id != sanitized.preset_id && next_list.len() < 20 {
                                next_list.push(p.clone());
                            }
                        }
                        let mut patch = Map::new();
                        patch.insert(
                            "halftone_presets".into(),
                            serde_json::to_value(&next_list).unwrap_or(Value::Array(Vec::new())),
                        );
                        let env_cfg = services.env_cfg();
                        let updated =
                            update_settings(db, &patch, &env_cfg, &now_iso, &mut rng).await?;
                        let summaries: Vec<Value> = updated
                            .halftone_presets
                            .iter()
                            .map(summarize_halftone_preset)
                            .collect();
                        Ok(tool_ok(json!({
                            "action": "create_procedural",
                            "preset": summarize_halftone_preset(&sanitized),
                            "presets": summaries,
                        })))
                    }
                    "delete" => {
                        let target_id = arg_str(args, "preset_id").map(str::trim).unwrap_or("");
                        if target_id.is_empty() {
                            return Ok(tool_err("Cần truyền preset_id muốn xoá"));
                        }
                        if !settings
                            .halftone_presets
                            .iter()
                            .any(|p| p.preset_id == target_id)
                        {
                            return Ok(tool_err(&format!(
                                "Không tìm thấy mẫu Halftone \"{target_id}\""
                            )));
                        }
                        let next_list: Vec<HalftonePreset> = settings
                            .halftone_presets
                            .iter()
                            .filter(|p| p.preset_id != target_id)
                            .cloned()
                            .collect();
                        let mut patch = Map::new();
                        patch.insert(
                            "halftone_presets".into(),
                            serde_json::to_value(&next_list).unwrap_or(Value::Array(Vec::new())),
                        );
                        let env_cfg = services.env_cfg();
                        let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                        let updated =
                            update_settings(db, &patch, &env_cfg, &now_iso, &mut rng).await?;
                        let summaries: Vec<Value> = updated
                            .halftone_presets
                            .iter()
                            .map(summarize_halftone_preset)
                            .collect();
                        Ok(tool_ok(json!({
                            "action": "delete",
                            "deleted_preset_id": target_id,
                            "presets": summaries,
                        })))
                    }
                    _ => Ok(tool_err("action phải là list, create_procedural hoặc delete")),
                }
            }

            "list_inbound_events" => {
                let limit = arg_i64(args, "limit").unwrap_or(20).clamp(1, 100);
                let status = arg_str(args, "status").map(str::trim).filter(|s| !s.is_empty());
                let channel = arg_str(args, "channel").map(str::trim).filter(|s| !s.is_empty());
                let rows = list_inbound_events(
                    db,
                    InboundEventFilters {
                        channel,
                        status,
                        limit: Some(limit),
                        include_payload: true,
                    },
                    &now_iso,
                )
                .await
                .map_err(|e| e.0)?;

                let events: Vec<Value> = rows
                    .iter()
                    .map(|ev| {
                        let mail = parse_stored_mail(ev.payload_json.as_deref());
                        let has_confirmation = mail.as_ref().is_some_and(|m| {
                            m.confirmation_code.is_some()
                                || m.confirmation_link.is_some()
                                || m.requested_by.is_some()
                        });
                        let confirmation = if has_confirmation {
                            if effective_allow_write {
                                let m = mail.as_ref().unwrap();
                                json!({
                                    "confirmation_code": m.confirmation_code,
                                    "confirmation_link": m.confirmation_link,
                                    "requested_by": m.requested_by,
                                })
                            } else {
                                json!({
                                    "has_confirmation": true,
                                    "confirmation_code": null,
                                    "confirmation_link": null,
                                    "requested_by": null,
                                })
                            }
                        } else {
                            Value::Null
                        };
                        let hide_body = !effective_allow_write
                            && matches!(
                                ev.status.as_str(),
                                "forward_confirmation" | "skipped" | "rejected_spoof"
                            );
                        let summary: Option<String> = if hide_body {
                            None
                        } else if let Some(ref m) = mail {
                            if !m.text.is_empty() {
                                Some(m.text.chars().take(240).collect())
                            } else {
                                ev.preview.clone()
                            }
                        } else {
                            ev.preview.clone()
                        };
                        json!({
                            "id": ev.id,
                            "channel": ev.channel,
                            "external_event_id": ev.external_event_id,
                            "status": ev.status,
                            "sender": ev.sender,
                            "recipient": ev.recipient,
                            "subject": ev.subject,
                            "preview": if hide_body { Value::Null } else { json!(ev.preview) },
                            "summary": summary,
                            "has_body": ev.has_body.unwrap_or_else(|| ev.payload_json.as_deref().is_some_and(|p| p.len() > 2)),
                            "confirmation": confirmation,
                            "error_message": ev.error_message,
                            "transaction_id": ev.transaction_id,
                            "received_at": ev.received_at,
                            "processed_at": ev.processed_at,
                        })
                    })
                    .collect();

                Ok(tool_ok(json!({
                    "count": events.len(),
                    "events": events,
                })))
            }

            "get_regex_and_ai_config" => {
                let owner_id = sanitize_owner_id(arg_str(args, "owner_id"));
                let cfg = get_universal_parser_config(db, &now_iso, now_ms)
                    .await
                    .map_err(|e| e.0)?;
                let ai_status = build_parser_ai_status(
                    services.ai_bound(),
                    services.is_ai_available(settings),
                    settings,
                );
                let mut out = Map::new();
                out.insert("owner_id".into(), json!(owner_id));
                out.insert(
                    "parser_config".into(),
                    serde_json::to_value(filter_config_for_owner(&cfg, &owner_id))
                        .unwrap_or(Value::Null),
                );
                out.insert("presets".into(), universal_parser_presets_json());
                out.insert(
                    "ai_status".into(),
                    serde_json::to_value(ai_status).unwrap_or(Value::Null),
                );
                if let Some(pat) = arg_str(args, "validate_pattern")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let chk = validate_safe_regex(pat);
                    out.insert(
                        "regex_validation".into(),
                        json!({
                            "safe": chk.safe,
                            "normalized_pattern": chk.normalized_pattern,
                            "error": chk.error,
                        }),
                    );
                }
                if let Some(tpl) = arg_str(args, "template_pattern")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let compiled = match compile_template_to_regex(tpl) {
                        Ok(regex) => json!({ "regex": regex }),
                        Err(err) => json!({ "error": err }),
                    };
                    out.insert("template_compilation".into(), compiled);
                }
                if let Some(sample_text) = arg_str(args, "sample_text")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let prompt = build_ai_rule_generator_prompt(
                        Some(sample_text),
                        Some(
                            arg_str(args, "sample_source")
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or("ios_shortcut"),
                        ),
                        arg_str(args, "sample_sender")
                            .map(str::trim)
                            .filter(|s| !s.is_empty()),
                    );
                    out.insert(
                        "ai_prompts".into(),
                        json!({ "rule_generator": prompt }),
                    );
                }
                Ok(tool_ok(Value::Object(out)))
            }

            "manage_regex_rules" => {
                let action = arg_str(args, "action").map(str::trim).unwrap_or("");
                let owner_id = sanitize_owner_id(arg_str(args, "owner_id"));
                let mut cfg = get_universal_parser_config(db, &now_iso, now_ms)
                    .await
                    .map_err(|e| e.0)?;

                match action {
                    "set_builtin_fallback" => {
                        if owner_id != "default" {
                            return Err("Chỉ owner_id=\"default\" mới được phép thay đổi cấu hình builtin_fallback_enabled toàn cục".to_string());
                        }
                        let Some(fb) = args.get("builtin_fallback_enabled").and_then(Value::as_bool) else {
                            return Err("Cần truyền builtin_fallback_enabled (boolean)".to_string());
                        };
                        cfg.builtin_fallback_enabled = fb;
                        let saved = save_universal_parser_config(db, &cfg, &now_iso, now_ms)
                            .await
                            .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({
                            "action": action,
                            "builtin_fallback_enabled": saved.builtin_fallback_enabled,
                        })))
                    }
                    "create" => {
                        let Some(raw_rule) = args.get("rule").and_then(Value::as_object) else {
                            return Err("Tạo quy tắc cần truyền object rule".to_string());
                        };
                        let owner_count = cfg
                            .rules
                            .iter()
                            .filter(|r| sanitize_owner_id(Some(&r.owner_id)) == owner_id)
                            .count();
                        if owner_count >= 100 {
                            return Err("Đã đạt tối đa 100 quy tắc cho mỗi người dùng".to_string());
                        }
                        let mut rule_map = raw_rule.clone();
                        if !rule_map.contains_key("id") {
                            rule_map.insert(
                                "id".to_string(),
                                Value::String(format!("upr_{now_ms}_{}", mcp_random_hex(services, 3))),
                            );
                        }
                        let mut rule = sanitize_universal_parser_rule_input(
                            &rule_map,
                            None,
                            &owner_id,
                            &now_iso,
                        )?;
                        if cfg
                            .rules
                            .iter()
                            .any(|r| sanitize_owner_id(Some(&r.owner_id)) == owner_id && r.id == rule.id)
                        {
                            return Err("ID quy tắc đã tồn tại".to_string());
                        }
                        if cfg.rules.iter().any(|r| r.id == rule.id) {
                            rule.id = format!("upr_{now_ms}_{}", mcp_random_hex(services, 4));
                        }
                        cfg.rules.push(rule.clone());
                        save_universal_parser_config(db, &cfg, &now_iso, now_ms)
                            .await
                            .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({ "action": action, "rule": rule })))
                    }
                    "update" => {
                        let rule_id = arg_str(args, "rule_id").map(str::trim).unwrap_or("");
                        let Some(raw_rule) = args.get("rule").and_then(Value::as_object) else {
                            return Err("Cập nhật quy tắc cần rule_id và rule".to_string());
                        };
                        if rule_id.is_empty() {
                            return Err("Cập nhật quy tắc cần rule_id và rule".to_string());
                        }
                        let Some(idx) = cfg.rules.iter().position(|r| {
                            r.id == rule_id && sanitize_owner_id(Some(&r.owner_id)) == owner_id
                        }) else {
                            return Err(format!("Không tìm thấy quy tắc \"{rule_id}\""));
                        };
                        let updated = sanitize_universal_parser_rule_input(
                            raw_rule,
                            Some(&cfg.rules[idx]),
                            &owner_id,
                            &now_iso,
                        )?;
                        cfg.rules[idx] = updated.clone();
                        save_universal_parser_config(db, &cfg, &now_iso, now_ms)
                            .await
                            .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({ "action": action, "rule": updated })))
                    }
                    "toggle" => {
                        let rule_id = arg_str(args, "rule_id").map(str::trim).unwrap_or("");
                        if rule_id.is_empty() {
                            return Err("Cần truyền rule_id".to_string());
                        }
                        let Some(idx) = cfg.rules.iter().position(|r| {
                            r.id == rule_id && sanitize_owner_id(Some(&r.owner_id)) == owner_id
                        }) else {
                            return Err(format!("Không tìm thấy quy tắc \"{rule_id}\""));
                        };
                        cfg.rules[idx].enabled = args
                            .get("enabled")
                            .and_then(Value::as_bool)
                            .unwrap_or(!cfg.rules[idx].enabled);
                        cfg.rules[idx].updated_at = now_iso.clone();
                        let updated = cfg.rules[idx].clone();
                        save_universal_parser_config(db, &cfg, &now_iso, now_ms)
                            .await
                            .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({ "action": action, "rule": updated })))
                    }
                    "delete" => {
                        let rule_id = arg_str(args, "rule_id").map(str::trim).unwrap_or("");
                        if rule_id.is_empty() {
                            return Err("Cần truyền rule_id muốn xoá".to_string());
                        }
                        let before = cfg.rules.len();
                        cfg.rules.retain(|r| {
                            !(r.id == rule_id && sanitize_owner_id(Some(&r.owner_id)) == owner_id)
                        });
                        if cfg.rules.len() == before {
                            return Err(format!("Không tìm thấy quy tắc \"{rule_id}\""));
                        }
                        save_universal_parser_config(db, &cfg, &now_iso, now_ms)
                            .await
                            .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({ "action": action, "deleted_rule_id": rule_id })))
                    }
                    "restore_version" => {
                        let rule_id = arg_str(args, "rule_id").map(str::trim).unwrap_or("");
                        let Some(target_ver) = arg_i64(args, "version") else {
                            return Err("Khôi phục phiên bản cần rule_id và version".to_string());
                        };
                        if rule_id.is_empty() {
                            return Err("Khôi phục phiên bản cần rule_id và version".to_string());
                        }
                        let Some(idx) = cfg.rules.iter().position(|r| {
                            r.id == rule_id && sanitize_owner_id(Some(&r.owner_id)) == owner_id
                        }) else {
                            return Err(format!("Không tìm thấy quy tắc \"{rule_id}\""));
                        };
                        let existing = &cfg.rules[idx];
                        let Some(snap) = existing
                            .previous_versions
                            .iter()
                            .find(|v| v.version == target_ver)
                            .cloned()
                        else {
                            return Err(format!("Không tìm thấy phiên bản v{target_ver}"));
                        };
                        let current_snapshot = UniversalParserRuleVersion {
                            version: existing.version,
                            updated_at: now_iso.clone(),
                            name: existing.name.clone(),
                            mode: existing.mode,
                            regex_pattern: existing.regex_pattern.clone(),
                            template_pattern: existing.template_pattern.clone(),
                            builder_fields: existing.builder_fields.clone(),
                            field_mappings: existing.field_mappings.clone(),
                            sources: existing.sources.clone(),
                            sender_filter: existing.sender_filter.clone(),
                            include_keywords: existing.include_keywords.clone(),
                            exclude_keywords: existing.exclude_keywords.clone(),
                            direction_mode: existing.direction_mode,
                            currency: existing.currency.clone(),
                            bank_code: existing.bank_code.clone(),
                            bank_name: existing.bank_name.clone(),
                            priority: existing.priority,
                            case_insensitive: existing.case_insensitive,
                            required_fields: existing.required_fields.clone(),
                        };
                        let mut prevs = vec![current_snapshot];
                        prevs.extend(existing.previous_versions.clone());
                        prevs.truncate(MAX_PREVIOUS_RULE_VERSIONS);
                        let restored = UniversalParserRule {
                            id: existing.id.clone(),
                            owner_id: existing.owner_id.clone(),
                            enabled: existing.enabled,
                            version: existing.version + 1,
                            updated_at: now_iso.clone(),
                            created_at: existing.created_at.clone(),
                            name: snap.name,
                            mode: snap.mode,
                            regex_pattern: snap.regex_pattern,
                            template_pattern: snap.template_pattern,
                            builder_fields: snap.builder_fields,
                            field_mappings: snap.field_mappings,
                            sources: snap.sources,
                            sender_filter: snap.sender_filter,
                            include_keywords: snap.include_keywords,
                            exclude_keywords: snap.exclude_keywords,
                            direction_mode: snap.direction_mode,
                            currency: snap.currency,
                            bank_code: snap.bank_code,
                            bank_name: snap.bank_name,
                            priority: snap.priority,
                            case_insensitive: snap.case_insensitive,
                            required_fields: snap.required_fields,
                            previous_versions: prevs,
                        };
                        cfg.rules[idx] = restored.clone();
                        save_universal_parser_config(db, &cfg, &now_iso, now_ms)
                            .await
                            .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({ "action": action, "rule": restored })))
                    }
                    "save_sample" => {
                        let Some(raw_sample) = args.get("sample").and_then(Value::as_object) else {
                            return Err("Lưu mẫu cần sample.raw_message không trống".to_string());
                        };
                        let raw_msg = raw_sample
                            .get("raw_message")
                            .or_else(|| raw_sample.get("rawMessage"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .unwrap_or("");
                        if raw_msg.is_empty() {
                            return Err("Lưu mẫu cần sample.raw_message không trống".to_string());
                        }
                        let owner_count = cfg
                            .saved_samples
                            .iter()
                            .filter(|s| sanitize_owner_id(Some(&s.owner_id)) == owner_id)
                            .count();
                        if owner_count >= 100 {
                            return Err("Đã đạt tối đa 100 mẫu kiểm thử cho mỗi người dùng".to_string());
                        }
                        let expected_amount = raw_sample
                            .get("expected_amount")
                            .or_else(|| raw_sample.get("expectedAmount"))
                            .and_then(|v| match v {
                                Value::Number(n) => n.as_f64(),
                                Value::String(s) => s.trim().parse::<f64>().ok(),
                                _ => None,
                            })
                            .filter(|f| f.is_finite() && *f >= 0.0);
                        let sample_name: String = raw_sample
                            .get("name")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("Mẫu MCP")
                            .chars()
                            .take(100)
                            .collect();
                        let sample = UniversalParserSample {
                            id: format!("ups_{now_ms}_{}", mcp_random_hex(services, 3)),
                            owner_id: owner_id.clone(),
                            name: sample_name,
                            source: sanitize_source_name(Some(
                                raw_sample
                                    .get("source")
                                    .and_then(Value::as_str)
                                    .unwrap_or("ios_shortcut"),
                            )),
                            sender: raw_sample
                                .get("sender")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .unwrap_or("")
                                .chars()
                                .take(100)
                                .collect(),
                            raw_message: raw_msg.chars().take(4096).collect(),
                            expected_amount,
                            created_at: now_iso.clone(),
                        };
                        cfg.saved_samples.insert(0, sample.clone());
                        save_universal_parser_config(db, &cfg, &now_iso, now_ms)
                            .await
                            .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({ "action": action, "sample": sample })))
                    }
                    "delete_sample" => {
                        let sample_id = arg_str(args, "sample_id").map(str::trim).unwrap_or("");
                        if sample_id.is_empty() {
                            return Err("Cần truyền sample_id muốn xoá".to_string());
                        }
                        let before = cfg.saved_samples.len();
                        cfg.saved_samples.retain(|s| {
                            !(s.id == sample_id && sanitize_owner_id(Some(&s.owner_id)) == owner_id)
                        });
                        if cfg.saved_samples.len() == before {
                            return Err(format!("Không tìm thấy mẫu \"{sample_id}\""));
                        }
                        save_universal_parser_config(db, &cfg, &now_iso, now_ms)
                            .await
                            .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({ "action": action, "deleted_sample_id": sample_id })))
                    }
                    "import_ai_payload" => {
                        let reply_text = arg_str(args, "ai_reply_text").map(str::trim).unwrap_or("");
                        if reply_text.is_empty() {
                            return Err("Cần truyền ai_reply_text từ phản hồi của AI".to_string());
                        }
                        let rules =
                            parse_ai_generated_parser_payload(reply_text, &owner_id, &now_iso)?;
                        if rules.is_empty() {
                            return Err("Không tìm thấy quy tắc hợp lệ trong phản hồi AI".to_string());
                        }
                        let owner_count = cfg
                            .rules
                            .iter()
                            .filter(|r| sanitize_owner_id(Some(&r.owner_id)) == owner_id)
                            .count();
                        if owner_count + rules.len() > 100 {
                            return Err("Số quy tắc sau khi nhập vượt quá giới hạn 100 quy tắc/người dùng".to_string());
                        }
                        let mut used_ids: HashSet<String> =
                            cfg.rules.iter().map(|r| r.id.clone()).collect();
                        let mut created_rules = Vec::new();
                        for mut r in rules {
                            if !used_ids.insert(r.id.clone()) {
                                r.id = format!("upr_{now_ms}_{}", mcp_random_hex(services, 4));
                                used_ids.insert(r.id.clone());
                            }
                            cfg.rules.push(r.clone());
                            created_rules.push(r);
                        }
                        save_universal_parser_config(db, &cfg, &now_iso, now_ms)
                            .await
                            .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({
                            "action": action,
                            "imported_count": created_rules.len(),
                            "rules": created_rules,
                        })))
                    }
                    _ => Err("action phải là create, update, toggle, delete, restore_version, set_builtin_fallback, save_sample, delete_sample hoặc import_ai_payload".to_string()),
                }
            }

            "manage_workers_ai" => {
                let action = arg_str(args, "action").map(str::trim).unwrap_or("");
                match action {
                    "list_models" => {
                        let ai_status = build_parser_ai_status(
                            services.ai_bound(),
                            services.is_ai_available(settings),
                            settings,
                        );
                        let mut out = Map::new();
                        out.insert("action".into(), json!(action));
                        out.insert(
                            "ai_status".into(),
                            serde_json::to_value(ai_status).unwrap_or(Value::Null),
                        );
                        out.insert("workers_ai_models".into(), json!(RECOMMENDED_WORKERS_AI_MODELS));

                        let target_base_url = arg_str(args, "base_url")
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(settings.ai_custom_base_url.trim());
                        if !target_base_url.is_empty() {
                            enforce_mcp_ai_rate_limit(db, services).await?;
                            resolve_open_ai_endpoints(target_base_url, allow_local)?;
                            let (_, resolved_key) = resolve_submitted_ai_api_key(
                                &settings.ai_custom_base_url,
                                &settings.ai_custom_api_key,
                                target_base_url,
                                arg_str(args, "api_key"),
                                allow_local,
                            )?;
                            let (models, models_url) = services
                                .fetch_openai_compatible_models(target_base_url, &resolved_key)
                                .await?;
                            out.insert("openai_compatible_models".into(), json!(models));
                            out.insert("models_url".into(), json!(models_url));
                        }
                        Ok(tool_ok(Value::Object(out)))
                    }
                    "configure" => {
                        let mut patch = Map::new();
                        if let Some(v) = args.get("ai_fallback_enabled").and_then(Value::as_bool) {
                            patch.insert("ai_fallback_enabled".into(), json!(v));
                        }
                        if let Some(v) = arg_str(args, "ai_provider") {
                            if v != "workers_ai" && v != "openai_compatible" {
                                return Err("ai_provider phải là workers_ai hoặc openai_compatible".to_string());
                            }
                            patch.insert("ai_provider".into(), json!(v));
                        }
                        if let Some(v) = arg_str(args, "ai_model") {
                            let s: String = v.trim().chars().take(160).collect();
                            patch.insert("ai_model".into(), json!(s));
                        }
                        if let Some(v) = arg_str(args, "ai_custom_text_model") {
                            let s: String = v.trim().chars().take(160).collect();
                            patch.insert("ai_custom_text_model".into(), json!(s));
                        }
                        if let Some(v) = arg_str(args, "ai_custom_vision_model") {
                            let s: String = v.trim().chars().take(160).collect();
                            patch.insert("ai_custom_vision_model".into(), json!(s));
                        }
                        if let Some(v) = args.get("ai_workers_fallback").and_then(Value::as_bool) {
                            patch.insert("ai_workers_fallback".into(), json!(v));
                        }
                        if let Some(v) = arg_str(args, "ai_custom_base_url") {
                            let next_base: String = v.trim().chars().take(400).collect();
                            if !next_base.is_empty() {
                                resolve_open_ai_endpoints(&next_base, allow_local)?;
                            }
                            patch.insert("ai_custom_base_url".into(), json!(next_base));
                        }
                        if let Some(v) = arg_str(args, "ai_custom_api_key") {
                            let target_base = patch
                                .get("ai_custom_base_url")
                                .and_then(Value::as_str)
                                .unwrap_or(&settings.ai_custom_base_url);
                            let (should_update, resolved_key) = resolve_submitted_ai_api_key(
                                &settings.ai_custom_base_url,
                                &settings.ai_custom_api_key,
                                target_base,
                                Some(v),
                                allow_local,
                            )?;
                            if should_update {
                                patch.insert("ai_custom_api_key".into(), json!(resolved_key));
                            }
                        } else if let Some(target_base) =
                            patch.get("ai_custom_base_url").and_then(Value::as_str)
                        {
                            let (should_update, resolved_key) = resolve_submitted_ai_api_key(
                                &settings.ai_custom_base_url,
                                &settings.ai_custom_api_key,
                                target_base,
                                None,
                                allow_local,
                            )?;
                            if should_update {
                                patch.insert("ai_custom_api_key".into(), json!(resolved_key));
                            }
                        }
                        let env_cfg = services.env_cfg();
                        let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                        let updated = update_settings(db, &patch, &env_cfg, &now_iso, &mut rng)
                            .await?;
                        Ok(tool_ok(to_public_mcp_settings(&updated, effective_allow_write)))
                    }
                    "test_classify" => {
                        let text = arg_str(args, "text")
                            .or_else(|| arg_str(args, "sample_text"))
                            .map(str::trim)
                            .unwrap_or("");
                        if text.is_empty() {
                            return Err("test_classify cần truyền text hoặc sample_text".to_string());
                        }
                        enforce_mcp_ai_rate_limit(db, services).await?;
                        let wall_clock = || db.current_epoch_ms().unwrap_or(now_ms) as f64;
                        let env_cfg = services.env_cfg();
                        let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                        let eval_res = evaluate_notification_pipeline(
                            db,
                            &env_cfg,
                            services.ai_refine_hook(),
                            &Value::String(text.to_string()),
                            Some(
                                arg_str(args, "source")
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or("ios_shortcut"),
                            ),
                            arg_str(args, "sender")
                                .map(str::trim)
                                .filter(|s| !s.is_empty()),
                            arg_str(args, "subject")
                                .map(str::trim)
                                .filter(|s| !s.is_empty()),
                            Some(&sanitize_owner_id(arg_str(args, "owner_id"))),
                            None,
                            None,
                            Some(settings),
                            None,
                            AiTestMode::Force,
                            now_ms,
                            &wall_clock,
                            &mut rng,
                        )
                        .await
                        .map_err(|e| e.0)?;
                        Ok(tool_ok(json!({
                            "action": action,
                            "used_ai": eval_res.ai_meta.used_ai,
                            "provider": eval_res.ai_meta.provider_used,
                            "model": eval_res.ai_meta.model_used,
                            "ai_reason": eval_res.ai_meta.ai_reason,
                            "ai_error": eval_res.ai_meta.ai_error,
                            "parsed": eval_res.final_parsed,
                            "normalized": eval_res.final_normalized,
                            "stages": eval_res.stages,
                            "ai_prompts": eval_res.ai_prompts,
                        })))
                    }
                    "generate_regex_rule" => {
                        let sample_text = arg_str(args, "sample_text")
                            .or_else(|| arg_str(args, "text"))
                            .map(str::trim)
                            .unwrap_or("");
                        if sample_text.is_empty() {
                            return Err("generate_regex_rule cần truyền sample_text".to_string());
                        }
                        enforce_mcp_ai_rate_limit(db, services).await?;
                        let owner_id = sanitize_owner_id(arg_str(args, "owner_id"));
                        let source = arg_str(args, "source")
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("ios_shortcut");
                        let sender = arg_str(args, "sender")
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let mut gen = services
                            .generate_regex_rule_ai(settings, sample_text, Some(source), sender, &owner_id)
                            .await;
                        let mut saved = false;
                        if args.get("save").and_then(Value::as_bool) == Some(true)
                            && gen.ok
                            && !gen.rules.is_empty()
                        {
                            let mut cfg = get_universal_parser_config(db, &now_iso, now_ms)
                                .await
                                .map_err(|e| e.0)?;
                            let owner_count = cfg
                                .rules
                                .iter()
                                .filter(|r| sanitize_owner_id(Some(&r.owner_id)) == owner_id)
                                .count();
                            if owner_count + gen.rules.len() > 100 {
                                return Err("Số quy tắc sau khi lưu vượt quá giới hạn 100 quy tắc/người dùng".to_string());
                            }
                            let mut used_ids: HashSet<String> =
                                cfg.rules.iter().map(|r| r.id.clone()).collect();
                            for r in &mut gen.rules {
                                if !used_ids.insert(r.id.clone()) {
                                    r.id = format!("upr_{now_ms}_{}", mcp_random_hex(services, 4));
                                    used_ids.insert(r.id.clone());
                                }
                            }
                            cfg.rules.extend(gen.rules.clone());
                            save_universal_parser_config(db, &cfg, &now_iso, now_ms)
                                .await
                                .map_err(|e| e.0)?;
                            gen.saved = true;
                            saved = true;
                        }
                        let mut out_val = serde_json::to_value(&gen).unwrap_or_else(|_| json!({}));
                        if let Some(obj) = out_val.as_object_mut() {
                            obj.insert("action".into(), json!(action));
                            obj.insert("saved".into(), json!(saved));
                        }
                        Ok(tool_ok(out_val))
                    }
                    _ => Err("action phải là configure, test_classify, generate_regex_rule hoặc list_models".to_string()),
                }
            }

            _ => unreachable!(),
        }
    }
    .await;

    match res {
        Ok(val) => McpToolOutcome::Result(val),
        Err(msg) => McpToolOutcome::Result(tool_err(&msg)),
    }
}

pub async fn read_mcp_resource(
    uri: &str,
    db: &dyn DbExecutor,
    services: &dyn McpServices,
    settings: &AppSettings,
    effective_allow_write: bool,
) -> Result<Option<String>, String> {
    let now_ms = services.now_ms();
    let now_iso = epoch_ms_to_iso(now_ms);
    let cat = catalog();
    let text = match uri {
        "pay://dashboard/summary" => {
            let summary = get_dashboard_summary(db, now_ms)
                .await
                .map_err(|e| e.0)?;
            let val = redact_dashboard_summary_for_mcp(&summary, effective_allow_write);
            Some(serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into()))
        }
        "pay://accounts/list" => {
            let accounts = list_bank_accounts(db, &now_iso).await.map_err(|e| e.0)?;
            Some(serde_json::to_string_pretty(&accounts).unwrap_or_else(|_| "[]".into()))
        }
        "pay://transactions/recent" => {
            let filters = TransactionQueryFilters {
                page: Some(1),
                limit: Some(25),
                ..TransactionQueryFilters::default()
            };
            let res = list_transactions(db, &filters, &now_iso)
                .await
                .map_err(|e| e.0)?;
            Some(serde_json::to_string_pretty(&res.data).unwrap_or_else(|_| "[]".into()))
        }
        "pay://payment-links/active" => {
            let mut pending = list_payment_links(db, Some("pending"), 50, &now_iso)
                .await
                .map_err(|e| e.0)?;
            let mut underpaid = list_payment_links(db, Some("underpaid"), 50, &now_iso)
                .await
                .map_err(|e| e.0)?;
            pending.append(&mut underpaid);
            Some(serde_json::to_string_pretty(&pending).unwrap_or_else(|_| "[]".into()))
        }
        "pay://settings/public" => {
            let val = to_public_mcp_settings(settings, effective_allow_write);
            Some(serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into()))
        }
        "pay://banks/supported" => {
            let banks: Vec<Value> = VIETQR_BANKS
                .iter()
                .map(|b| {
                    json!({
                        "code": b.code,
                        "shortName": b.short_name,
                        "bin": b.bin,
                        "name": b.name,
                    })
                })
                .collect();
            Some(serde_json::to_string_pretty(&banks).unwrap_or_else(|_| "[]".into()))
        }
        "pay://catalog/items" => {
            let val = services.load_merged_catalog(settings).await?;
            Some(serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into()))
        }
        "pay://receipt/templates" => {
            let template_ids: Vec<&str> = RECEIPT_TEMPLATE_IDS
                .iter()
                .map(|t| receipt_template_str(*t))
                .collect();
            let val = json!({
                "receipt_templates": cat.receipt_templates,
                "qr_studio_templates": cat.qr_studio_templates,
                "enums": {
                    "receipt_template_ids": template_ids,
                    "font_styles": ["sans", "mono", "serif"],
                    "header_aligns": ["auto", "center", "left"],
                    "divider_styles": ["auto", "dashed", "dotted", "solid", "double", "ornament"],
                    "logo_shapes": ["rounded", "circle", "square"],
                    "logo_size_range": { "min": 28, "max": 96 },
                    "bill_seq_modes": ["date_random", "counter", "random"],
                    "halftone_dither_methods": ["floyd", "atkinson", "bayer", "threshold"],
                    "halftone_color_modes": ["custom", "bank", "photo"],
                }
            });
            Some(serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into()))
        }
        "pay://parser/rules" => {
            let cfg = get_universal_parser_config(db, &now_iso, now_ms)
                .await
                .map_err(|e| e.0)?;
            let ai_status = build_parser_ai_status(
                services.ai_bound(),
                services.is_ai_available(settings),
                settings,
            );
            let val = json!({
                "owner_id": "default",
                "parser_config": filter_config_for_owner(&cfg, "default"),
                "presets": universal_parser_presets_json(),
                "ai_status": ai_status,
            });
            Some(serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".into()))
        }
        _ => None,
    };
    Ok(text)
}

pub fn build_mcp_prompt(name: &str, args: &Map<String, Value>) -> Option<Value> {
    match name {
        "doi-soat-doanh-thu-hom-nay" => Some(json!({
            "description": "Báo cáo nhanh doanh thu & trạng thái đơn trong ngày",
            "messages": [{
                "role": "user",
                "content": {
                    "type": "text",
                    "text": "Hãy gọi get_dashboard_summary, list_payment_links (status=pending) và list_webhooks_and_deliveries (include_deliveries=true) rồi tóm tắt ngắn gọn: tổng thu/chi hôm nay, số dư các tài khoản, đơn chưa thanh toán và lỗi webhook nếu có."
                }
            }]
        })),
        "tao-link-thu-tien-khach" => {
            let amount = arg_i64(args, "amount").unwrap_or(0);
            let title = args
                .get("title")
                .map(value_as_string)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Thanh toán đơn hàng".to_string());
            let customer_raw = args.get("customer_name").map(value_as_string).filter(|s| !s.is_empty());
            let customer_suffix = customer_raw
                .as_ref()
                .map(|c| format!(" cho khách \"{c}\""))
                .unwrap_or_default();
            let customer_arg = customer_raw
                .as_ref()
                .map(|c| format!(", customer_name=\"{c}\""))
                .unwrap_or_default();
            Some(json!({
                "description": "Tạo Link thanh toán VietQR nhanh",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!("Hãy gọi create_payment_link với title=\"{title}\", expected_amount={amount}{customer_arg} (dùng tài khoản mặc định), sau đó gửi lại tôi checkout_url, mã đơn và link ảnh QR để gửi{customer_suffix}.")
                    }
                }]
            }))
        }
        "kiem-tra-don-hang" => {
            let order_code = args.get("order_code").map(value_as_string).unwrap_or_default();
            Some(json!({
                "description": "Kiểm tra trạng thái thanh toán của một đơn hàng",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!("Hãy gọi check_order_payment với order_code=\"{order_code}\" và báo rõ khách đã chuyển đủ, chuyển thiếu hay chưa chuyển, kèm số tiền còn thiếu nếu có.")
                    }
                }]
            }))
        }
        "chuan-hoa-api-san-pham" => {
            let target_url = arg_str(args, "url").map(str::trim).unwrap_or("");
            let url_arg = if target_url.is_empty() {
                String::new()
            } else {
                format!("url=\"{target_url}\", ")
            };
            Some(json!({
                "description": "Tự kiểm tra JSON và lưu catalog_mapping chuẩn cho catalog_api_url",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!("Hãy làm theo 3 bước sau bằng Pay Personal MCP:\n1. Gọi configure_catalog_api với {url_arg}save=false để đọc detected_array_paths, sample_keys và raw_sample.\n2. Quan sát dữ liệu gốc để suy luận đúng đường dẫn (items_path, name_path, price_path, sku_path, category_path, unit_path và price_multiplier nếu giá lưu theo nghìn đồng).\n3. Gọi lại configure_catalog_api với mapping vừa suy luận và save=true để lưu vào D1, sau đó báo lại danh sách sản phẩm mẫu đã đọc được bằng tiếng Việt.")
                    }
                }]
            }))
        }
        "cau-hinh-cua-hang-tron-goi" => {
            let shop_name = arg_str(args, "shop_name").map(str::trim).unwrap_or("");
            let biz_type = arg_str(args, "business_type").map(str::trim).unwrap_or("");
            let mut parts = Vec::new();
            if !shop_name.is_empty() {
                parts.push(format!("tên \"{shop_name}\""));
            }
            if !biz_type.is_empty() {
                parts.push(format!("loại hình \"{biz_type}\""));
            }
            let hint = if parts.is_empty() {
                String::new()
            } else {
                format!(" ({})", parts.join(", "))
            };
            Some(json!({
                "description": "Hướng dẫn AI kiểm tra hiện trạng và cấu hình toàn diện cửa hàng Pay Personal",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!("Hãy kiểm tra và cấu hình trọn gói cửa hàng Pay Personal giúp tôi{hint} theo 5 bước:\n1. Đọc hiện trạng bằng get_shop_settings, list_bank_accounts, get_product_catalog, list_inbound_events và tài nguyên pay://receipt/templates.\n2. Báo ngắn gọn những gì đã có và hỏi hoặc cập nhật ngay thông tin cửa hàng (update_shop_settings) + tài khoản ngân hàng mặc định (upsert_bank_account).\n3. Đề xuất & lưu mẫu hoá đơn phù hợp (configure_receipt_style), kèm mẫu QR quầy hoặc Halftone nghệ thuật (manage_halftone_presets + generate_vietqr).\n4. Nhập hoặc chuẩn hoá bảng giá món/dịch vụ (manage_product_catalog / configure_catalog_api) nếu tôi cung cấp.\n5. Rà soát cảnh báo Telegram, Workers AI, whitelist email & quyền thu ngân (configure_alerts_and_security) và kiểm tra xem có email xác nhận chuyển tiếp Gmail (forward_confirmation) hay email lỗi nào trong list_inbound_events không.")
                    }
                }]
            }))
        }
        "tao-regex-thong-bao-iphone" => {
            let sample_text = arg_str(args, "sample_text").unwrap_or("");
            let sender = arg_str(args, "sender").map(str::trim).unwrap_or("");
            let source = arg_str(args, "source")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("ios_shortcut");
            let sender_part = if sender.is_empty() {
                String::new()
            } else {
                format!(", sender=\"{sender}\"")
            };
            let quoted_sample =
                serde_json::to_string(sample_text).unwrap_or_else(|_| "\"\"".to_string());
            Some(json!({
                "description": "Kiểm thử luồng 5 bước iPhone (Regex Engine + Workers AI) và tạo quy tắc mới",
                "messages": [{
                    "role": "user",
                    "content": {
                        "type": "text",
                        "text": format!("Hãy phân tích mẫu thông báo iPhone sau qua Pay Personal MCP theo 4 bước:\n1. Gọi parse_bank_message với source=\"{source}\"{sender_part}, ai_mode=\"force\" và text={quoted_sample} để xem kết quả Tiền xử lý -> Regex Engine -> Workers AI -> Kiểm tra trùng (reference_code).\n2. Đọc pay://parser/rules hoặc gọi get_regex_and_ai_config để xem quy tắc hiện có và trạng thái Workers AI.\n3. Nếu Regex chưa khớp chuẩn, gọi manage_workers_ai (action=\"generate_regex_rule\", sample_text=..., source=\"{source}\"{sender_part}, save=false) hoặc tự viết Regex tuyến tính an toàn ReDoS rồi kiểm thử lại qua parse_bank_message với draft_rule.\n4. Khi đã khớp chính xác số tiền, ngân hàng, mã đơn và mã tham chiếu, lưu quy tắc bằng manage_regex_rules (action=\"create\") hoặc generate_regex_rule (save=true) và lưu mẫu test hồi quy (action=\"save_sample\").")
                    }
                }]
            }))
        }
        _ => None,
    }
}

pub struct RpcDispatchOutput {
    pub response: Option<Value>,
    pub negotiated: Option<String>,
}

pub async fn dispatch_single_rpc(
    req: &Value,
    db: &dyn DbExecutor,
    services: &dyn McpServices,
    origin: &str,
    settings: &AppSettings,
    effective_allow_write: bool,
    negotiated_version: &str,
) -> RpcDispatchOutput {
    let Some(obj) = req.as_object() else {
        return RpcDispatchOutput {
            response: Some(rpc_err(Value::Null, -32600, "Invalid Request")),
            negotiated: None,
        };
    };
    let has_id = obj.contains_key("id");
    let id = obj.get("id").cloned().unwrap_or(Value::Null);
    let method = obj.get("method").and_then(Value::as_str).unwrap_or("");
    let jsonrpc = obj.get("jsonrpc").and_then(Value::as_str).unwrap_or("");

    if method.is_empty() || jsonrpc != "2.0" {
        return RpcDispatchOutput {
            response: if has_id {
                Some(rpc_err(
                    id,
                    -32600,
                    "Invalid Request: Yêu cầu jsonrpc: \"2.0\" và method hợp lệ",
                ))
            } else {
                None
            },
            negotiated: None,
        };
    }

    if !has_id || method.starts_with("notifications/") {
        return RpcDispatchOutput {
            response: None,
            negotiated: None,
        };
    }

    let empty_map = Map::new();
    let params = obj
        .get("params")
        .and_then(Value::as_object)
        .unwrap_or(&empty_map);
    let cat = catalog();

    match method {
        "initialize" => {
            let req_ver = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("");
            let version = if SUPPORTED_MCP_VERSIONS.contains(&req_ver) {
                req_ver.to_string()
            } else {
                negotiated_version.to_string()
            };
            RpcDispatchOutput {
                negotiated: Some(version.clone()),
                response: Some(rpc_ok(
                    id,
                    json!({
                        "protocolVersion": version,
                        "capabilities": {
                            "tools": { "listChanged": false },
                            "resources": { "subscribe": false, "listChanged": false },
                            "prompts": { "listChanged": false },
                        },
                        "serverInfo": {
                            "name": "pay-personal-mcp",
                            "version": "1.0.0",
                        },
                        "instructions": cat.instructions,
                    }),
                )),
            }
        }
        "ping" => RpcDispatchOutput {
            negotiated: None,
            response: Some(rpc_ok(id, json!({}))),
        },
        "tools/list" => {
            let disabled = get_disabled_group_set(settings);
            let tools: Vec<Value> = if disabled.is_empty() {
                cat.tools.clone()
            } else {
                cat.tools
                    .iter()
                    .filter(|t| {
                        let name = t.get("name").and_then(Value::as_str).unwrap_or("");
                        let grp = cat
                            .tool_by_name
                            .get(name)
                            .and_then(|m| m.group_id.as_deref());
                        !grp.is_some_and(|g| disabled.contains(g))
                    })
                    .cloned()
                    .collect()
            };
            RpcDispatchOutput {
                negotiated: None,
                response: Some(rpc_ok(id, json!({ "tools": tools }))),
            }
        }
        "tools/call" => {
            let tool_name = params
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if tool_name.is_empty() {
                return RpcDispatchOutput {
                    negotiated: None,
                    response: Some(rpc_err(id, -32602, "Invalid params: Thiếu params.name")),
                };
            }
            let tool_args = params
                .get("arguments")
                .and_then(Value::as_object)
                .unwrap_or(&empty_map);
            match execute_mcp_tool(
                tool_name,
                tool_args,
                db,
                services,
                origin,
                settings,
                effective_allow_write,
            )
            .await
            {
                McpToolOutcome::UnknownTool => RpcDispatchOutput {
                    negotiated: None,
                    response: Some(rpc_err(
                        id,
                        -32602,
                        &format!("Unknown tool: {tool_name}"),
                    )),
                },
                McpToolOutcome::Result(res) => RpcDispatchOutput {
                    negotiated: None,
                    response: Some(rpc_ok(id, res)),
                },
            }
        }
        "resources/list" => RpcDispatchOutput {
            negotiated: None,
            response: Some(rpc_ok(id, json!({ "resources": cat.resources }))),
        },
        "resources/read" => {
            let uri = params
                .get("uri")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if uri.is_empty() {
                return RpcDispatchOutput {
                    negotiated: None,
                    response: Some(rpc_err(id, -32602, "Invalid params: Thiếu params.uri")),
                };
            }
            if let Some(widget_html) = get_mcp_widget_html(uri) {
                return RpcDispatchOutput {
                    negotiated: None,
                    response: Some(rpc_ok(
                        id,
                        json!({
                            "contents": [{
                                "uri": uri,
                                "mimeType": MCP_APP_MIME,
                                "text": widget_html,
                                "_meta": { "ui": { "prefersBorder": false } },
                            }]
                        }),
                    )),
                };
            }
            match read_mcp_resource(uri, db, services, settings, effective_allow_write).await {
                Ok(Some(text)) => RpcDispatchOutput {
                    negotiated: None,
                    response: Some(rpc_ok(
                        id,
                        json!({
                            "contents": [{
                                "uri": uri,
                                "mimeType": "application/json",
                                "text": text,
                            }]
                        }),
                    )),
                },
                Ok(None) => RpcDispatchOutput {
                    negotiated: None,
                    response: Some(rpc_err(
                        id,
                        -32002,
                        &format!("Resource not found: {uri}"),
                    )),
                },
                Err(msg) => RpcDispatchOutput {
                    negotiated: None,
                    response: Some(rpc_err(id, -32603, &msg)),
                },
            }
        }
        "prompts/list" => RpcDispatchOutput {
            negotiated: None,
            response: Some(rpc_ok(id, json!({ "prompts": cat.prompts }))),
        },
        "prompts/get" => {
            let prompt_name = params
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let prompt_args = params
                .get("arguments")
                .and_then(Value::as_object)
                .unwrap_or(&empty_map);
            match build_mcp_prompt(prompt_name, prompt_args) {
                Some(p) => RpcDispatchOutput {
                    negotiated: None,
                    response: Some(rpc_ok(id, p)),
                },
                None => RpcDispatchOutput {
                    negotiated: None,
                    response: Some(rpc_err(
                        id,
                        -32602,
                        &format!("Prompt not found: {prompt_name}"),
                    )),
                },
            }
        }
        _ => RpcDispatchOutput {
            negotiated: None,
            response: Some(rpc_err(
                id,
                -32601,
                &format!("Method not found: {method}"),
            )),
        },
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn handle_mcp_rpc_payload(
    parsed_body: &Value,
    db: &dyn DbExecutor,
    services: &dyn McpServices,
    origin: &str,
    initial_settings: &AppSettings,
    is_oauth_token: bool,
    token_allows_write: bool,
    initial_version: &str,
) -> Result<(Option<Value>, String), (u16, Value)> {
    let mut negotiated = initial_version.to_string();

    if let Some(items) = parsed_body.as_array() {
        if items.is_empty() || items.len() > MAX_BATCH_SIZE {
            return Err((
                400,
                rpc_err(
                    Value::Null,
                    -32600,
                    &format!("Invalid Request: Batch phải có từ 1 đến {MAX_BATCH_SIZE} mục"),
                ),
            ));
        }
        let mut current_settings = initial_settings.clone();
        let mut responses = Vec::new();
        for item in items {
            if !item.is_object() {
                responses.push(rpc_err(Value::Null, -32600, "Invalid Request"));
                continue;
            }
            let item_allow_write =
                current_settings.mcp_allow_write && (!is_oauth_token || token_allows_write);
            let out = dispatch_single_rpc(
                item,
                db,
                services,
                origin,
                &current_settings,
                item_allow_write,
                &negotiated,
            )
            .await;
            if let Some(v) = out.negotiated {
                negotiated = v;
            }
            if let Some(resp) = out.response {
                responses.push(resp);
            }
            if item.get("method").and_then(Value::as_str) == Some("tools/call") {
                let env_cfg = services.env_cfg();
                let iso = epoch_ms_to_iso(services.now_ms());
                let mut rng = |buf: &mut [u8]| services.fill_random(buf);
                if let Ok(reloaded) = get_settings(db, &env_cfg, &iso, &mut rng).await {
                    current_settings = reloaded;
                }
            }
        }
        if responses.is_empty() {
            return Ok((None, negotiated));
        }
        return Ok((Some(Value::Array(responses)), negotiated));
    }

    if !parsed_body.is_object() {
        return Err((400, rpc_err(Value::Null, -32600, "Invalid Request")));
    }

    let effective_allow_write =
        initial_settings.mcp_allow_write && (!is_oauth_token || token_allows_write);
    let out = dispatch_single_rpc(
        parsed_body,
        db,
        services,
        origin,
        initial_settings,
        effective_allow_write,
        &negotiated,
    )
    .await;
    if let Some(v) = out.negotiated {
        negotiated = v;
    }
    Ok((out.response, negotiated))
}

pub fn build_open_api_spec(origin: &str, app_title: &str, settings: &AppSettings) -> Value {
    let clean_origin = origin.trim_end_matches('/');
    let disabled = get_disabled_group_set(settings);
    let cat = catalog();
    let mut paths = Map::new();

    for tool_val in &cat.tools {
        let Some(name) = tool_val.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(meta) = cat.tool_by_name.get(name) else {
            continue;
        };
        if let Some(ref gid) = meta.group_id {
            if disabled.contains(gid) {
                continue;
            }
        }
        let is_write = !meta.read_only;
        if is_write && !settings.mcp_allow_write {
            continue;
        }
        let has_required = meta
            .input_schema
            .get("required")
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty());

        let mut post_obj = json!({
            "operationId": meta.name,
            "summary": meta.title,
            "description": meta.description,
            "x-openai-isConsequential": is_write,
            "security": [
                { "oauth2": if is_write { vec!["mcp:read", "mcp:write"] } else { vec!["mcp:read"] } },
                { "bearerAuth": [] },
            ],
            "requestBody": {
                "required": has_required,
                "content": {
                    "application/json": {
                        "schema": meta.input_schema,
                    }
                }
            },
            "responses": {
                "200": {
                    "description": "Kết quả thực thi công cụ thành công",
                    "content": {
                        "application/json": {
                            "schema": {
                                "type": "object",
                                "properties": {
                                    "ok": { "type": "boolean" }
                                }
                            }
                        }
                    }
                },
                "400": { "description": "Lỗi dữ liệu đầu vào hoặc lỗi thực thi công cụ" },
                "401": { "description": "Thiếu hoặc sai Bearer token / MCP API Key" },
                "403": { "description": "Cổng MCP đang tắt hoặc không đủ quyền" },
                "429": { "description": "Vượt quá giới hạn tần suất xác thực" },
            }
        });
        if let Some(ref gid) = meta.group_id {
            if let Some(obj) = post_obj.as_object_mut() {
                obj.insert("tags".into(), json!([gid]));
            }
        }
        paths.insert(
            format!("/api/gpt/actions/{name}"),
            json!({ "post": post_obj }),
        );
    }

    json!({
        "openapi": "3.1.0",
        "info": {
            "title": format!("{app_title} — ChatGPT Actions & MCP API"),
            "version": "1.0.0",
            "description": "REST bridge over Pay Personal MCP tools for ChatGPT Custom GPT Actions and OAuth 2.1 clients.",
        },
        "servers": [{ "url": clean_origin }],
        "components": {
            "securitySchemes": {
                "oauth2": {
                    "type": "oauth2",
                    "flows": {
                        "authorizationCode": {
                            "authorizationUrl": format!("{clean_origin}/oauth/authorize"),
                            "tokenUrl": format!("{clean_origin}/oauth/token"),
                            "scopes": {
                                "mcp:read": "Xem tổng quan doanh thu, giao dịch, đối soát đơn và sinh VietQR",
                                "mcp:write": "Tạo/huỷ Payment Link, cấu hình cửa hàng, mẫu hoá đơn và Webhook",
                            }
                        }
                    }
                },
                "bearerAuth": {
                    "type": "http",
                    "scheme": "bearer",
                    "bearerFormat": "OAuth 2.1 Token or MCP API Key",
                }
            }
        },
        "security": [{ "oauth2": ["mcp:read"] }, { "bearerAuth": [] }],
        "paths": Value::Object(paths),
    })
}

pub fn hash_mcp_secret(raw: &str) -> String {
    sha256_bytes_hex(raw.as_bytes())
}
