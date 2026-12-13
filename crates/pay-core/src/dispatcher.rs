pub mod direct;

use crate::crypto::hmac_sha256_hex;
use crate::db::auth::epoch_ms_to_iso;
use crate::db::executor::{DbError, DbExecutor, DbValue};
use crate::db::webhooks::{
    create_delivery_lease, get_delivery_by_id, get_webhook_by_id, list_due_deliveries,
    list_webhooks, recompute_transaction_webhook_status, reset_deliveries_for_retry_lease,
    set_transaction_webhook_status,
};
use crate::parser::filters::MAX_EXACT_AMOUNT;
use crate::ssrf::{assert_allowed_webhook_url, normalize_webhook_method};
use crate::types::{
    AppSettings, TransactionDirection, TransactionRecord, WebhookAuthType, WebhookDeliveryRecord,
    WebhookFilterType, WebhookPayloadFormat, WebhookRule,
};
use crate::vietqr::format_vnd;
use async_trait::async_trait;
use chrono::{DateTime, FixedOffset};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

pub const RETRY_DELAYS_SECONDS: [i64; 8] = [0, 5, 15, 45, 120, 300, 480, 780];
pub const MAX_ATTEMPTS: i64 = 8;
pub const MAX_RESPONSE_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SepayWebhookPayload {
    pub id: i64,
    pub gateway: String,
    pub transaction_date: String,
    pub account_number: String,
    pub sub_account: String,
    pub code: Option<String>,
    pub content: String,
    pub transfer_type: String,
    pub description: String,
    pub transfer_amount: i64,
    pub accumulated: i64,
    pub reference_code: String,
}

#[derive(Debug, Clone)]
pub struct OutboundHttpResponse {
    pub status: u16,
    pub body: String,
    pub location: Option<String>,
}

#[async_trait(?Send)]
pub trait WebhookHttpTransport {
    async fn send_http(
        &self,
        url: &str,
        method: &str,
        headers: &[(String, String)],
        body: Option<&str>,
    ) -> Result<OutboundHttpResponse, String>;
}

#[async_trait(?Send)]
pub trait TelegramTransport {
    async fn send_telegram_alert(&self, settings: &AppSettings, tx: &TransactionRecord);
}

pub struct NoopTelegramTransport;

#[async_trait(?Send)]
impl TelegramTransport for NoopTelegramTransport {
    async fn send_telegram_alert(&self, _settings: &AppSettings, _tx: &TransactionRecord) {}
}

pub fn format_vietnam_sql_datetime(iso: Option<&str>, fallback_ms: i64) -> String {
    let ts_ms = iso
        .and_then(|s| DateTime::parse_from_rfc3339(s.trim()).ok())
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(fallback_ms);
    let offset = FixedOffset::east_opt(7 * 3600).unwrap();
    let utc_dt = DateTime::from_timestamp_millis(ts_ms).unwrap_or(DateTime::UNIX_EPOCH);
    utc_dt
        .with_timezone(&offset)
        .format("%Y-%m-%d %H:%M:%S")
        .to_string()
}

pub fn build_sepay_payload(
    tx: &TransactionRecord,
    matched_code: Option<&str>,
    fallback_ms: i64,
) -> SepayWebhookPayload {
    let desc = tx.description.clone().unwrap_or_default();
    let code = matched_code
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            tx.order_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        });
    let reference_code = tx
        .reference_code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| {
            tx.order_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        })
        .unwrap_or_else(|| format!("FT{}", tx.id));
    let gateway = if tx.bank_name.is_empty() {
        if tx.bank_code.is_empty() {
            "Unknown".to_string()
        } else {
            tx.bank_code.clone()
        }
    } else {
        tx.bank_name.clone()
    };

    SepayWebhookPayload {
        id: tx.id,
        gateway,
        transaction_date: format_vietnam_sql_datetime(Some(&tx.transaction_date), fallback_ms),
        account_number: tx.account_number.clone().unwrap_or_default(),
        sub_account: String::new(),
        code,
        content: desc.clone(),
        transfer_type: if tx.transaction_type == TransactionDirection::Debit {
            "out".to_string()
        } else {
            "in".to_string()
        },
        description: desc,
        transfer_amount: tx.amount,
        accumulated: tx.balance_after.unwrap_or(0),
        reference_code,
    }
}

fn escape_json_inner(val: &str) -> String {
    let encoded = serde_json::to_string(val).unwrap_or_else(|_| "\"\"".to_string());
    if encoded.len() >= 2 {
        encoded[1..encoded.len() - 1].to_string()
    } else {
        String::new()
    }
}

// The general parser accepts loose dialects and has fallbacks for time,
// account aliases and references that cannot serve as bank evidence.
fn bank_fields_match(tx: &TransactionRecord, input: &Map<String, Value>) -> bool {
    let raw = |key: &str| input.get(key).and_then(Value::as_str);
    let Some(booked) = raw("transaction_date").and_then(|s| DateTime::parse_from_rfc3339(s).ok())
    else {
        return false;
    };
    input.keys().all(|k| {
        matches!(
            k.as_str(),
            "event_id"
                | "source"
                | "bank_code"
                | "account_number"
                | "reference_code"
                | "transaction_type"
                | "transaction_date"
                | "amount"
                | "order_id"
                | "description"
                | "currency"
        )
    }) && (!input.contains_key("source") || raw("source") == Some("webhook"))
        && tx.source == "webhook"
        && tx.transaction_type == TransactionDirection::Credit
        && raw("transaction_type") == Some("credit")
        && (!input.contains_key("currency") || raw("currency") == Some("VND"))
        && input.get("amount").and_then(Value::as_i64) == Some(tx.amount)
        && (1..=MAX_EXACT_AMOUNT).contains(&tx.amount)
        && raw("bank_code") == Some(tx.bank_code.as_str())
        && raw("account_number") == tx.account_number.as_deref()
        && raw("account_number")
            .is_some_and(|n| (6..=19).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
        && raw("description").is_some()
        && raw("description") == tx.description.as_deref()
        && (!input.contains_key("order_id")
            || (raw("order_id").is_some() && raw("order_id") == tx.order_id.as_deref()))
        && epoch_ms_to_iso(booked.timestamp_millis()) == tx.transaction_date
}

pub fn build_webhook_payload(
    rule: &WebhookRule,
    tx: &TransactionRecord,
    matched_code: Option<&str>,
    fallback_ms: i64,
) -> String {
    build_with_input(rule, tx, matched_code, fallback_ms, None)
}

fn build_with_input(
    rule: &WebhookRule,
    tx: &TransactionRecord,
    matched_code: Option<&str>,
    fallback_ms: i64,
    bank_input: Option<&Map<String, Value>>,
) -> String {
    if rule.payload_format.is_direct() {
        return direct::payload(rule, tx, fallback_ms);
    }
    if rule.payload_format == WebhookPayloadFormat::Sepay {
        return serde_json::to_string(&build_sepay_payload(tx, matched_code, fallback_ms))
            .unwrap_or_else(|_| "{}".to_string());
    }

    let code = matched_code
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .or_else(|| tx.order_id.clone());

    if rule.payload_format == WebhookPayloadFormat::Custom {
        if let Some(ref tpl) = rule.custom_template {
            if !tpl.trim().is_empty() {
                static TPL_RE: OnceLock<Regex> = OnceLock::new();
                let tpl_re =
                    TPL_RE.get_or_init(|| Regex::new(r"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}").unwrap());
                let tx_type_str = match tx.transaction_type {
                    TransactionDirection::Debit => "debit",
                    TransactionDirection::Credit => "credit",
                };
                let transfer_type_str = match tx.transaction_type {
                    TransactionDirection::Debit => "out",
                    TransactionDirection::Credit => "in",
                };
                let ref_code = tx
                    .reference_code
                    .clone()
                    .unwrap_or_else(|| format!("FT{}", tx.id));
                let evidence = bank_input.filter(|body| bank_fields_match(tx, body));
                let raw = |key: &str| evidence.and_then(|b| b.get(key)).and_then(Value::as_str);
                let replaced =
                    tpl_re.replace_all(tpl, |caps: &regex_lite::Captures| match &caps[1] {
                        "id" => tx.id.to_string(),
                        "order_id" => escape_json_inner(code.as_deref().unwrap_or("")),
                        "amount" => tx.amount.to_string(),
                        "bank_code" => escape_json_inner(&tx.bank_code),
                        "bank_name" => escape_json_inner(&tx.bank_name),
                        "account_number" => {
                            escape_json_inner(tx.account_number.as_deref().unwrap_or(""))
                        }
                        "sender_name" => escape_json_inner(tx.sender_name.as_deref().unwrap_or("")),
                        "transaction_type" => escape_json_inner(tx_type_str),
                        "transfer_type" => escape_json_inner(transfer_type_str),
                        "transaction_date" => escape_json_inner(&tx.transaction_date),
                        "description" => escape_json_inner(tx.description.as_deref().unwrap_or("")),
                        "reference_code" => escape_json_inner(&ref_code),
                        "source" if evidence.is_some() => "webhook".into(),
                        "source" if tx.source == "simulation" => "simulation".into(),
                        "source" => "unverified".into(),
                        "bank_reference" => escape_json_inner(
                            raw("reference_code")
                                .filter(|r| Some(*r) == tx.reference_code.as_deref())
                                .unwrap_or(""),
                        ),
                        "bank_timestamp" => {
                            escape_json_inner(raw("transaction_date").unwrap_or(""))
                        }
                        "bank_order_id" => escape_json_inner(raw("order_id").unwrap_or("")),
                        _ => String::new(),
                    });
                return replaced.into_owned();
            }
        }
    }

    serde_json::json!({
        "id": tx.id,
        "order_id": code,
        "reference_code": tx.reference_code,
        "amount": tx.amount,
        "bank_code": tx.bank_code,
        "bank_name": tx.bank_name,
        "account_number": tx.account_number,
        "sender_name": tx.sender_name,
        "transaction_type": tx.transaction_type,
        "transaction_date": tx.transaction_date,
        "description": tx.description,
        "balance_after": tx.balance_after,
    })
    .to_string()
}

pub fn match_webhook_rule(rule: &WebhookRule, tx: &TransactionRecord) -> (bool, Option<String>) {
    if !rule.is_active {
        return (false, None);
    }
    if rule.payload_format.is_direct()
        && (direct::validate(rule).is_err()
            || rule.filter_banks.first() != Some(&tx.bank_code)
            || rule.filter_account != tx.account_number)
    {
        return (false, None);
    }
    if rule.filter_type == WebhookFilterType::Credit
        && tx.transaction_type != TransactionDirection::Credit
    {
        return (false, None);
    }
    if rule.filter_type == WebhookFilterType::Debit
        && tx.transaction_type != TransactionDirection::Debit
    {
        return (false, None);
    }
    if rule.min_amount > 0 && tx.amount < rule.min_amount {
        return (false, None);
    }

    if let Some(ref target_acc_raw) = rule.filter_account {
        let target_acc = target_acc_raw.trim();
        if !target_acc.is_empty() {
            let tx_acc = tx.account_number.as_deref().unwrap_or("").trim();
            static MASKED_ACC_RE: OnceLock<Regex> = OnceLock::new();
            let masked_re =
                MASKED_ACC_RE.get_or_init(|| Regex::new(r"^(\d*)[xX*]+(\d{2,})$").unwrap());
            let matched_acc = !tx_acc.is_empty()
                && (tx_acc.contains(target_acc)
                    || masked_re.captures(tx_acc).is_some_and(|caps| {
                        let pfx = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                        let sfx = caps.get(2).map(|m| m.as_str()).unwrap_or("");
                        (pfx.is_empty() || target_acc.starts_with(pfx)) && target_acc.ends_with(sfx)
                    }));
            if !matched_acc {
                return (false, None);
            }
        }
    }

    if !rule.filter_banks.is_empty() {
        let tx_code = tx.bank_code.to_uppercase();
        let tx_name = tx.bank_name.to_uppercase();
        let hit = rule.filter_banks.iter().any(|b| {
            let clean = b.trim().to_uppercase();
            !clean.is_empty() && (clean == tx_code || tx_name.contains(&clean))
        });
        if !hit {
            return (false, None);
        }
    }

    let mut matched_code = tx.order_id.clone();
    if !rule.code_prefixes.is_empty() {
        matched_code = None;
        let order_upper = tx.order_id.as_deref().unwrap_or("").to_uppercase();
        let prefix_hit = rule.code_prefixes.iter().any(|p| {
            let up = p.trim().to_uppercase();
            !up.is_empty() && order_upper.starts_with(&up)
        });
        if prefix_hit && tx.order_id.is_some() {
            matched_code = tx.order_id.clone();
        } else if let Some(ref desc) = tx.description {
            for p in &rule.code_prefixes {
                let trimmed = p.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let escaped = regex_lite::escape(trimmed);
                if let Ok(re) =
                    Regex::new(&format!(r"(?i)\b({escaped}[-_\s]?[A-Za-z0-9_-]{{2,36}})\b"))
                {
                    if let Some(caps) = re.captures(desc) {
                        if let Some(m) = caps.get(1) {
                            let cleaned: String = m
                                .as_str()
                                .chars()
                                .filter(|c| !c.is_whitespace())
                                .collect::<String>()
                                .to_uppercase();
                            matched_code = Some(cleaned);
                            break;
                        }
                    }
                }
            }
        }
        if matched_code.is_none() {
            return (false, None);
        }
    }

    if rule.only_with_code && matched_code.as_deref().unwrap_or("").is_empty() {
        return (false, None);
    }

    (true, matched_code)
}

fn is_valid_header_token(name: &str) -> bool {
    if name.is_empty() || name.len() > 80 {
        return false;
    }
    name.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'!' | b'#'
                    | b'$'
                    | b'%'
                    | b'&'
                    | b'\''
                    | b'*'
                    | b'+'
                    | b'-'
                    | b'.'
                    | b'^'
                    | b'_'
                    | b'`'
                    | b'|'
                    | b'~'
            )
    })
}

fn is_forbidden_extra_header(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "host" | "content-length" | "transfer-encoding" | "connection" | "keep-alive" | "upgrade"
    )
}

fn is_sensitive_log_header(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "authorization"
            | "proxy-authorization"
            | "x-api-key"
            | "api-key"
            | "cookie"
            | "set-cookie"
            | "x-webhook-secret"
    )
}

pub fn redact_headers_for_log(headers: &[(String, String)]) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (k, v) in headers {
        if is_sensitive_log_header(&k.to_ascii_lowercase()) {
            let mut prefix_opt: Option<&str> = None;
            let mut raw_secret = v.as_str();
            for (pfx, label) in [("Bearer ", "Bearer"), ("Apikey ", "Apikey")] {
                if let Some(rest) = crate::strip_ascii_prefix_ci(v, pfx) {
                    let trimmed = rest.trim();
                    if !trimmed.is_empty() {
                        prefix_opt = Some(label);
                        raw_secret = trimmed;
                    }
                    break;
                }
            }
            let tail: String = if raw_secret.chars().count() >= 8 {
                raw_secret
                    .chars()
                    .rev()
                    .take(4)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect()
            } else {
                String::new()
            };
            let masked = if let Some(pfx) = prefix_opt {
                format!("{pfx} ****{tail}")
            } else {
                format!("****{tail}")
            };
            out.insert(k.clone(), masked);
        } else {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

fn parse_extra_headers(raw: Option<&str>) -> Vec<(String, String)> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(s) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (k, v) in map {
        let name = k.trim().to_string();
        if !is_valid_header_token(&name) || is_forbidden_extra_header(&name.to_ascii_lowercase()) {
            continue;
        }
        let val_str = match v {
            serde_json::Value::String(s) => Some(s),
            serde_json::Value::Number(n) => Some(n.to_string()),
            _ => None,
        };
        if let Some(sv) = val_str {
            let cleaned: String = sv
                .chars()
                .map(|c| {
                    if matches!(c, '\r' | '\n' | '\0') {
                        ' '
                    } else {
                        c
                    }
                })
                .collect::<String>()
                .trim()
                .to_string();
            out.push((name, cleaned));
        }
    }
    out
}

pub fn build_signed_headers(
    rule: &WebhookRule,
    serialized_body: &str,
    delivery_meta: Option<(i64, i64)>,
    now_sec: i64,
) -> Vec<(String, String)> {
    let mut ordered: Vec<(String, String)> = Vec::new();
    let mut set_hdr = |name: &str, val: &str| {
        let lower = name.to_ascii_lowercase();
        if let Some(pos) = ordered
            .iter()
            .position(|(k, _)| k.to_ascii_lowercase() == lower)
        {
            ordered[pos] = (name.to_string(), val.to_string());
        } else {
            ordered.push((name.to_string(), val.to_string()));
        }
    };

    set_hdr("Content-Type", "application/json");
    set_hdr("User-Agent", "PayPersonal-Worker/1.0 (SePay-Compatible)");
    for (k, v) in parse_extra_headers(rule.extra_headers.as_deref()) {
        set_hdr(&k, &v);
    }
    if let Some((deliv_id, attempt)) = delivery_meta {
        set_hdr("X-Delivery-Id", &deliv_id.to_string());
        set_hdr("X-Delivery-Attempt", &attempt.to_string());
    }
    if rule.auth_type == WebhookAuthType::Hmac {
        if let Some(secret) = rule
            .secret_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let ts = now_sec.to_string();
            if let (Ok(sepay_sig), Ok(raw_sig)) = (
                hmac_sha256_hex(secret, &format!("{ts}.{serialized_body}")),
                hmac_sha256_hex(secret, serialized_body),
            ) {
                set_hdr("X-SePay-Signature", &format!("sha256={sepay_sig}"));
                set_hdr("X-SePay-Timestamp", &ts);
                set_hdr("X-Signature", &format!("sha256={raw_sig}"));
            }
        }
    } else if rule.auth_type == WebhookAuthType::ApiKey {
        if let Some(key) = rule
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            set_hdr("Authorization", &format!("Apikey {key}"));
        }
    } else if rule.auth_type == WebhookAuthType::Bearer {
        if let Some(key) = rule
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            set_hdr("Authorization", &format!("Bearer {key}"));
        }
    }
    ordered
}

pub async fn fetch_webhook_with_safe_apps_script_redirect(
    transport: &dyn WebhookHttpTransport,
    target_url: &url::Url,
    method: &str,
    headers: &[(String, String)],
    body: &str,
    allow_local: bool,
) -> Result<OutboundHttpResponse, String> {
    let resp = transport
        .send_http(target_url.as_str(), method, headers, Some(body))
        .await?;

    if (300..400).contains(&resp.status)
        && target_url
            .host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("script.google.com"))
    {
        if let Some(ref location) = resp.location {
            let next_url = assert_allowed_webhook_url(location, allow_local)?;
            let next_host = next_url
                .host_str()
                .map(|h| h.to_ascii_lowercase())
                .unwrap_or_default();
            if next_host == "script.googleusercontent.com"
                || next_host.ends_with(".googleusercontent.com")
            {
                return transport
                    .send_http(next_url.as_str(), "GET", &[], None)
                    .await;
            }
        }
    }
    Ok(resp)
}

// Evaluate the complete bounded response before shortening the diagnostic preview.
fn webhook_error(
    rule: Option<&WebhookRule>,
    resp: &OutboundHttpResponse,
) -> Option<(String, String)> {
    let status = resp.status;
    if (300..400).contains(&status) {
        return Some((
            "REDIRECT_BLOCKED".into(),
            format!("HTTP {status} redirect không được phép"),
        ));
    }
    if !(200..300).contains(&status) {
        return Some((format!("HTTP_{status}"), format!("HTTP {status}")));
    }
    if rule.is_some_and(|r| r.payload_format == WebhookPayloadFormat::Sepay && r.require_sepay_ack)
    {
        let accepted = matches!(status, 200 | 201)
            && resp.body.len() <= MAX_RESPONSE_BYTES
            && serde_json::from_str::<Value>(&resp.body)
                .ok()
                .is_some_and(|v| v.get("success").and_then(Value::as_bool) == Some(true));
        if !accepted {
            return Some((
                "INVALID_SEPAY_ACK".into(),
                r#"Cần HTTP 200 hoặc 201 và phản hồi {"success": true}"#.into(),
            ));
        }
    }
    None
}

pub async fn execute_delivery_by_id(
    db: &dyn DbExecutor,
    transport: &dyn WebhookHttpTransport,
    delivery_id: i64,
    allow_local: bool,
    now_ms_fn: &dyn Fn() -> i64,
) -> Result<Option<WebhookDeliveryRecord>, DbError> {
    let Some(outcome) =
        run_delivery_attempt(db, transport, delivery_id, allow_local, now_ms_fn, None).await?
    else {
        return Ok(None);
    };
    if let Some(tx_id) = outcome.transaction_id {
        recompute_transaction_webhook_status(db, tx_id).await?;
    }
    if !outcome.recorded {
        return Ok(None);
    }
    get_delivery_by_id(db, delivery_id, &epoch_ms_to_iso(now_ms_fn())).await
}

struct Attempt {
    transaction_id: Option<i64>,
    recorded: bool,
}

async fn run_delivery_attempt(
    db: &dyn DbExecutor,
    transport: &dyn WebhookHttpTransport,
    delivery_id: i64,
    allow_local: bool,
    now_ms_fn: &dyn Fn() -> i64,
    original: Option<&direct::Original<'_>>,
) -> Result<Option<Attempt>, DbError> {
    let start_ms = now_ms_fn();
    let now_iso_init = epoch_ms_to_iso(start_ms);
    let Some(delivery) = get_delivery_by_id(db, delivery_id, &now_iso_init).await? else {
        return Ok(None);
    };
    let rule = get_webhook_by_id(db, delivery.webhook_id, &now_iso_init).await?;
    let ecom = delivery.url.starts_with("ladipage:");
    if ecom && !direct::claim_ladi(db, &delivery, rule.as_ref(), original, &now_iso_init).await? {
        return Ok(Some(Attempt {
            transaction_id: delivery.transaction_id,
            recorded: false,
        }));
    }
    let attempt = delivery.attempt_number + 1;

    let mut response_code: Option<i64> = None;
    let mut response_body = String::new();
    let mut error_code: Option<String> = None;
    let mut error_message: Option<String> = None;
    let mut succeeded = false;
    let mut headers_sent: Vec<(String, String)> = Vec::new();

    if ecom
        || delivery.url.starts_with("lark:")
        || rule.as_ref().is_some_and(|r| r.payload_format.is_direct())
    {
        if let Some(r) = rule.as_ref().filter(|r| {
            r.is_active && r.payload_format.is_direct() && direct::target(r) == delivery.url
        }) {
            match direct::post(
                transport,
                r,
                &delivery.payload_json,
                original,
                start_ms / 1000,
            )
            .await
            {
                Ok(result) => {
                    headers_sent.push(("Content-Type".into(), "application/json".into()));
                    succeeded = result.error.is_none();
                    response_code = Some(result.status.into());
                    response_body = result.summary;
                    error_code = result.error;
                    if !succeeded {
                        error_message = Some(response_body.clone());
                    }
                }
                Err(()) => {
                    error_code = Some("NETWORK_ERROR".into());
                    error_message = Some("Không thể gửi tới dịch vụ.".into());
                }
            }
        } else {
            error_code = Some("SUPERSEDED".into());
            error_message = Some("Kết nối đã tắt hoặc thay đổi.".into());
        }
    } else {
        match assert_allowed_webhook_url(&delivery.url, allow_local) {
            Err(msg) => {
                error_code = Some("NETWORK_ERROR".to_string());
                error_message = Some(msg.chars().take(300).collect());
            }
            Ok(target_url) => {
                headers_sent = if let Some(ref r) = rule {
                    build_signed_headers(
                        r,
                        &delivery.payload_json,
                        Some((delivery.id, attempt)),
                        start_ms / 1000,
                    )
                } else {
                    vec![("Content-Type".to_string(), "application/json".to_string())]
                };
                let method = rule
                    .as_ref()
                    .map(|r| r.http_method.as_str())
                    .unwrap_or("POST");
                match fetch_webhook_with_safe_apps_script_redirect(
                    transport,
                    &target_url,
                    method,
                    &headers_sent,
                    &delivery.payload_json,
                    allow_local,
                )
                .await
                {
                    Err(msg) => {
                        let lower = msg.to_ascii_lowercase();
                        error_code = Some(
                            if lower.contains("timeout") || lower.contains("abort") {
                                "TIMEOUT"
                            } else {
                                "NETWORK_ERROR"
                            }
                            .to_string(),
                        );
                        error_message = Some(msg.chars().take(300).collect());
                    }
                    Ok(resp) => {
                        response_code = Some(i64::from(resp.status));
                        if let Some((code, message)) = webhook_error(rule.as_ref(), &resp) {
                            error_code = Some(code);
                            error_message = Some(message);
                        } else {
                            succeeded = true;
                        }
                        response_body = resp.body.chars().take(1000).collect();
                    }
                }
            }
        }
    }

    let end_ms = now_ms_fn();
    let duration_ms = (end_ms - start_ms).max(0);
    let now_iso = epoch_ms_to_iso(end_ms);
    let is_terminal =
        attempt >= MAX_ATTEMPTS || ecom || error_code.as_deref() == Some("SUPERSEDED");
    let status = if succeeded {
        "success"
    } else if is_terminal {
        "dead"
    } else {
        "pending"
    };
    let delay_idx = (attempt as usize).min(RETRY_DELAYS_SECONDS.len() - 1);
    let delay_sec = RETRY_DELAYS_SECONDS[delay_idx];
    let next_attempt_iso = if succeeded || is_terminal {
        now_iso.clone()
    } else {
        epoch_ms_to_iso(end_ms + delay_sec * 1000)
    };
    let redacted_headers_json = serde_json::to_string(&redact_headers_for_log(&headers_sent))
        .unwrap_or_else(|_| "{}".into());

    db.execute(
        r#"UPDATE webhook_deliveries SET
        status = ?, response_code = ?, response_body = ?, response_time_ms = ?,
        error_code = ?, error_message = ?, request_headers_json = ?,
        attempt_number = ?, last_attempt_at = ?, next_attempt_at = ?
       WHERE id = ?"#,
        &[
            DbValue::Text(status.to_string()),
            DbValue::from(response_code),
            DbValue::from(if response_body.is_empty() {
                None
            } else {
                Some(response_body)
            }),
            DbValue::Integer(duration_ms),
            DbValue::from(error_code),
            DbValue::from(error_message),
            DbValue::Text(redacted_headers_json),
            DbValue::Integer(attempt),
            DbValue::Text(now_iso),
            DbValue::Text(next_attempt_iso),
            DbValue::Integer(delivery_id),
        ],
    )
    .await?;

    Ok(Some(Attempt {
        transaction_id: delivery.transaction_id,
        recorded: true,
    }))
}

// Batch callers need a single final status, not a reload plus a status read/write per item.
async fn run_batch(
    db: &dyn DbExecutor,
    transport: &dyn WebhookHttpTransport,
    ids: &[i64],
    tx_id: i64,
    allow_local: bool,
    now_ms_fn: &dyn Fn() -> i64,
    original: Option<&direct::Original<'_>>,
) -> Result<(), DbError> {
    use futures_util::StreamExt;
    futures_util::stream::iter(ids.iter().copied())
        .for_each_concurrent(6, |id| async move {
            let _ = run_delivery_attempt(db, transport, id, allow_local, now_ms_fn, original).await;
        })
        .await;
    recompute_transaction_webhook_status(db, tx_id).await?;
    Ok(())
}

pub async fn dispatch_webhooks_for_transaction(
    db: &dyn DbExecutor,
    transport: &dyn WebhookHttpTransport,
    telegram: &dyn TelegramTransport,
    tx: &TransactionRecord,
    settings: &AppSettings,
    allow_local: bool,
    now_ms_fn: &dyn Fn() -> i64,
) -> Result<Vec<i64>, DbError> {
    dispatch_with_input(
        db,
        transport,
        telegram,
        tx,
        settings,
        allow_local,
        now_ms_fn,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn dispatch_with_input(
    db: &dyn DbExecutor,
    transport: &dyn WebhookHttpTransport,
    telegram: &dyn TelegramTransport,
    tx: &TransactionRecord,
    settings: &AppSettings,
    allow_local: bool,
    now_ms_fn: &dyn Fn() -> i64,
    bank_input: Option<&Map<String, Value>>,
) -> Result<Vec<i64>, DbError> {
    dispatch_with_endpoint(
        db,
        transport,
        telegram,
        tx,
        settings,
        allow_local,
        now_ms_fn,
        bank_input,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn dispatch_with_endpoint(
    db: &dyn DbExecutor,
    transport: &dyn WebhookHttpTransport,
    telegram: &dyn TelegramTransport,
    tx: &TransactionRecord,
    settings: &AppSettings,
    allow_local: bool,
    now_ms_fn: &dyn Fn() -> i64,
    bank_input: Option<&Map<String, Value>>,
    ladi_url: Option<&str>,
) -> Result<Vec<i64>, DbError> {
    let telegram_work = async {
        if settings.telegram_enabled
            && !settings.telegram_bot_token.trim().is_empty()
            && !settings.telegram_chat_id.trim().is_empty()
        {
            telegram.send_telegram_alert(settings, tx).await;
        }
    };
    let webhook_work = async {
        let now_ms = now_ms_fn();
        let now_iso = epoch_ms_to_iso(now_ms);
        let lease_iso = epoch_ms_to_iso(now_ms + 30_000);
        let rules = list_webhooks(db, true, &now_iso).await?;
        let mut created_ids = Vec::new();
        let mut original = None;
        for rule in &rules {
            let (matches, matched_code) = match_webhook_rule(rule, tx);
            if !matches {
                continue;
            }
            // The general rule supports partial accounts and aliases; never send another
            // account's details to the shop. Do not freshly sign an edited transaction.
            if rule.payload_format == WebhookPayloadFormat::Custom
                && rule
                    .custom_template
                    .as_deref()
                    .is_some_and(|t| t.contains("\"ppwc_version\""))
            {
                let Some(input) = bank_input else { continue };
                if tx.source != "webhook"
                    || !(1..=MAX_EXACT_AMOUNT).contains(&tx.amount)
                    || tx.transaction_type != TransactionDirection::Credit
                    || rule.auth_type != WebhookAuthType::Hmac
                    || rule.secret_key.as_deref().unwrap_or("").trim().len() < 32
                    || rule.http_method != "POST"
                    || !rule.url.starts_with("https://")
                    || rule.filter_banks.len() != 1
                    || rule.filter_banks[0] != tx.bank_code
                    || rule.filter_account.is_none()
                    || rule.filter_account != tx.account_number
                    || input.get("account_number").and_then(Value::as_str)
                        != tx.account_number.as_deref()
                    || input.get("bank_code").and_then(Value::as_str) != Some(tx.bank_code.as_str())
                {
                    continue;
                }
            }
            if rule.payload_format == WebhookPayloadFormat::LadiPage {
                if original.is_some() || !direct::eligible_ladi(rule, tx, bank_input) {
                    continue;
                }
                let Ok(endpoint) = direct::ladi_endpoint(ladi_url) else {
                    continue;
                };
                if rule.url != direct::pin(endpoint) {
                    continue;
                }
                original = Some(direct::Original { tx, endpoint });
            }
            let payload_json =
                build_with_input(rule, tx, matched_code.as_deref(), now_ms, bank_input);
            let id = create_delivery_lease(
                db,
                tx.id,
                rule.id,
                &rule.name,
                &direct::target(rule),
                &payload_json,
                &lease_iso,
                &now_iso,
            )
            .await?;
            if id > 0 {
                created_ids.push(id);
            }
        }

        if created_ids.is_empty() {
            if original.is_none() {
                set_transaction_webhook_status(db, tx.id, "no_endpoint").await?;
            }
            return Ok(Vec::new());
        }
        run_batch(
            db,
            transport,
            &created_ids,
            tx.id,
            allow_local,
            now_ms_fn,
            original.as_ref(),
        )
        .await?;
        Ok(created_ids)
    };
    let (_, result) = futures_util::future::join(telegram_work, webhook_work).await;
    result
}

pub async fn retry_transaction_deliveries(
    db: &dyn DbExecutor,
    transport: &dyn WebhookHttpTransport,
    telegram: &dyn TelegramTransport,
    tx: &TransactionRecord,
    settings: &AppSettings,
    allow_local: bool,
    now_ms_fn: &dyn Fn() -> i64,
) -> Result<(), DbError> {
    let existing_failed: Vec<&WebhookDeliveryRecord> = tx
        .deliveries
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .filter(|d| d.status != "success" && d.error_code.as_deref() != Some("SUPERSEDED"))
        .collect();
    if existing_failed.is_empty() {
        dispatch_webhooks_for_transaction(
            db,
            transport,
            telegram,
            tx,
            settings,
            allow_local,
            now_ms_fn,
        )
        .await?;
        return Ok(());
    }

    let now_ms = now_ms_fn();
    let now_iso = epoch_ms_to_iso(now_ms);
    let eligible_ids: Vec<i64> = existing_failed
        .into_iter()
        .filter(|d| {
            !d.url.starts_with("ladipage:")
                && !(d.status == "pending"
                    && d.attempt_number == 0
                    && d.next_attempt_at.as_str() > now_iso.as_str())
        })
        .map(|d| d.id)
        .collect();
    if eligible_ids.is_empty() {
        return Ok(());
    }

    let lease_iso = epoch_ms_to_iso(now_ms + 30_000);
    reset_deliveries_for_retry_lease(db, &eligible_ids, &lease_iso).await?;
    run_batch(
        db,
        transport,
        &eligible_ids,
        tx.id,
        allow_local,
        now_ms_fn,
        None,
    )
    .await
}

pub async fn retry_due_deliveries(
    db: &dyn DbExecutor,
    transport: &dyn WebhookHttpTransport,
    allow_local: bool,
    now_ms_fn: &dyn Fn() -> i64,
) -> Result<(usize, Vec<i64>), DbError> {
    let now_iso = epoch_ms_to_iso(now_ms_fn());
    let due = list_due_deliveries(db, &now_iso, 15).await?;
    let mut updated_tx_ids = Vec::new();
    let mut seen = HashSet::new();
    for (deliv_id, tx_id_opt) in &due {
        let res = execute_delivery_by_id(db, transport, *deliv_id, allow_local, now_ms_fn).await?;
        let tx_id = res
            .and_then(|r| r.transaction_id)
            .or(*tx_id_opt)
            .unwrap_or(0);
        if tx_id > 0 && seen.insert(tx_id) {
            updated_tx_ids.push(tx_id);
        }
    }
    Ok((due.len(), updated_tx_ids))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestWebhookResult {
    pub ok: bool,
    pub status: Option<u16>,
    pub response_time_ms: i64,
    pub response_body: String,
    pub request_headers: BTreeMap<String, String>,
    pub payload: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub async fn send_test_webhook(
    transport: &dyn WebhookHttpTransport,
    rule: &WebhookRule,
    overrides: &serde_json::Map<String, serde_json::Value>,
    allow_local: bool,
    now_ms_fn: &dyn Fn() -> i64,
    rng: &mut dyn FnMut(&mut [u8]),
) -> TestWebhookResult {
    let start_ms = now_ms_fn();
    let now_iso = epoch_ms_to_iso(start_ms);
    let mut rbytes = [0u8; 4];
    rng(&mut rbytes);
    let rand_id = 100_000 + (u32::from_le_bytes(rbytes) as i64 % 900_000);
    let first_prefix = rule.code_prefixes.first().map(String::as_str).unwrap_or("");
    let default_order = if first_prefix.is_empty() {
        "DH1024".to_string()
    } else {
        format!("{first_prefix}1024")
    };
    let default_bank = rule
        .filter_banks
        .first()
        .map(String::as_str)
        .unwrap_or("ACB")
        .to_string();

    let override_str = |k: &str| -> Option<String> {
        overrides
            .get(k)
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
    };
    let sample_tx = TransactionRecord {
        id: rand_id,
        order_id: Some(override_str("order_id").unwrap_or(default_order)),
        reference_code: Some(
            override_str("reference_code").unwrap_or_else(|| "FT2633099887766".to_string()),
        ),
        amount: overrides
            .get("amount")
            .and_then(|v| v.as_i64())
            .unwrap_or_else(|| rule.min_amount.max(50_000)),
        bank_code: override_str("bank_code").unwrap_or_else(|| default_bank.clone()),
        bank_name: override_str("bank_name").unwrap_or(default_bank),
        account_number: Some(
            override_str("account_number")
                .or_else(|| rule.filter_account.clone())
                .unwrap_or_else(|| "1234567890".to_string()),
        ),
        sender_name: Some("NGUYEN VAN TEST".to_string()),
        transaction_type: match override_str("transaction_type").as_deref() {
            Some("debit") => TransactionDirection::Debit,
            Some("credit") => TransactionDirection::Credit,
            _ => {
                if rule.filter_type == WebhookFilterType::Debit {
                    TransactionDirection::Debit
                } else {
                    TransactionDirection::Credit
                }
            }
        },
        transaction_date: now_iso.clone(),
        description: Some(override_str("description").unwrap_or_else(|| {
            format!(
                "{}1024 thanh toan don hang test",
                if first_prefix.is_empty() {
                    "DH"
                } else {
                    first_prefix
                }
            )
        })),
        balance_after: Some(12_500_000),
        source: "simulation".to_string(),
        webhook_status: "pending".to_string(),
        raw_data: None,
        created_at: now_iso,
        tags: None,
        exclude_from_report: false,
        deliveries: None,
    };

    let payload_str =
        build_webhook_payload(rule, &sample_tx, sample_tx.order_id.as_deref(), start_ms);
    let parsed_payload = serde_json::from_str::<serde_json::Value>(&payload_str)
        .unwrap_or_else(|_| serde_json::Value::String(payload_str.clone()));

    if rule.payload_format.is_direct() {
        let mut preview = TestWebhookResult {
            ok: false,
            status: None,
            response_time_ms: 0,
            response_body: String::new(),
            request_headers: BTreeMap::new(),
            payload: parsed_payload,
            error: None,
        };
        if rule.payload_format == WebhookPayloadFormat::LadiPage {
            preview.error = Some("Chỉ xem mẫu. Không gửi giao dịch thử tới LadiPage.".into());
        } else if !rule.is_active {
            preview.error = Some("Bật bot trước khi gửi thử.".into());
        } else {
            match direct::post(transport, rule, &payload_str, None, start_ms / 1000).await {
                Ok(result) => {
                    preview.ok = result.error.is_none();
                    preview.status = Some(result.status);
                    preview.response_body = result.summary;
                    preview
                        .request_headers
                        .insert("Content-Type".into(), "application/json".into());
                }
                Err(()) => preview.error = Some("Không thể gửi tin thử tới Lark.".into()),
            }
            preview.response_time_ms = (now_ms_fn() - start_ms).max(0);
        }
        return preview;
    }

    let target_url = match assert_allowed_webhook_url(&rule.url, allow_local) {
        Ok(u) => u,
        Err(err) => {
            return TestWebhookResult {
                ok: false,
                status: None,
                response_time_ms: (now_ms_fn() - start_ms).max(0),
                response_body: String::new(),
                request_headers: BTreeMap::new(),
                payload: parsed_payload,
                error: Some(err),
            };
        }
    };
    let method = normalize_webhook_method(Some(&rule.http_method)).unwrap_or("POST");
    let headers = build_signed_headers(rule, &payload_str, Some((0, 1)), start_ms / 1000);
    let redacted = redact_headers_for_log(&headers);

    match fetch_webhook_with_safe_apps_script_redirect(
        transport,
        &target_url,
        method,
        &headers,
        &payload_str,
        allow_local,
    )
    .await
    {
        Ok(resp) => {
            let error = webhook_error(Some(rule), &resp).map(|(_, message)| message);
            TestWebhookResult {
                ok: error.is_none(),
                status: Some(resp.status),
                response_time_ms: (now_ms_fn() - start_ms).max(0),
                response_body: resp.body.chars().take(1500).collect(),
                request_headers: redacted,
                payload: parsed_payload,
                error,
            }
        }
        Err(err) => TestWebhookResult {
            ok: false,
            status: None,
            response_time_ms: (now_ms_fn() - start_ms).max(0),
            response_body: String::new(),
            request_headers: BTreeMap::new(),
            payload: parsed_payload,
            error: Some(err),
        },
    }
}

pub fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub fn build_telegram_transaction_alert_html(tx: &TransactionRecord, fallback_ms: i64) -> String {
    let sign = if tx.transaction_type == TransactionDirection::Debit {
        "🔻 -"
    } else {
        "💰 +"
    };
    let mut lines = vec![format!(
        "<b>{sign}{}</b> — <b>{}</b>",
        format_vnd(tx.amount as f64),
        escape_html(&tx.bank_name)
    )];
    if let Some(ref oid) = tx.order_id {
        if !oid.is_empty() {
            lines.push(format!("🧾 Mã đơn: <code>{}</code>", escape_html(oid)));
        }
    }
    if let Some(ref acc) = tx.account_number {
        if !acc.is_empty() {
            lines.push(format!("🏦 STK: <code>{}</code>", escape_html(acc)));
        }
    }
    if let Some(ref sender) = tx.sender_name {
        if !sender.is_empty() {
            lines.push(format!("👤 Người gửi: {}", escape_html(sender)));
        }
    }
    if let Some(ref desc) = tx.description {
        if !desc.is_empty() {
            let short: String = desc.chars().take(220).collect();
            lines.push(format!("📝 Nội dung: {}", escape_html(&short)));
        }
    }
    lines.push(format!(
        "🕒 Thời gian: <code>{}</code>",
        format_vietnam_sql_datetime(Some(&tx.transaction_date), fallback_ms)
    ));
    lines.join("\n")
}
