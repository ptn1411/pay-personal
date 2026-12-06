use crate::banks::find_bank;
use crate::crypto::sha256_hex;
use crate::db::auth::epoch_ms_to_iso;
use crate::db::executor::{row_opt_i64, DbError, DbExecutor, DbStatement, DbValue};
use crate::db::inbound::{
    claim_inbound_event, insert_forward_confirmation, mark_inbound_event_duplicate,
    mark_inbound_event_skipped, save_inbound_email_snapshot, ClaimInboundResult,
};
use crate::db::links_accounts::{
    get_active_api_key_order_prefixes, reconcile_payment_link_for_transaction,
};
use crate::db::schema::ensure_schema;
use crate::db::settings::{get_settings, get_universal_parser_config, RuntimeEnvConfig};
use crate::db::transactions::{get_transaction_detail, map_transaction_row, TX_SUMMARY_COLUMNS};
use crate::dispatcher::{
    dispatch_webhooks_for_transaction, TelegramTransport, WebhookHttpTransport,
};
use crate::mail::{build_stored_mail_payload, BuildStoredMailInput};
use crate::mime::parse_mime_email;
use crate::parser::{
    extract_forward_confirmation, extract_order_id, html_to_clean_text, parse_bank_email,
    parse_bank_notification, split_notification_batch, to_nfc,
};
use crate::types::{
    AppSettings, InboundChannel, IngestOutcome, IngestOutcomeStatus, ParsedTransactionResult,
    PaymentLinkRecord, TransactionDirection, TransactionRecord, UniversalParserConfig,
    UniversalParserEngineResult, UniversalParserRule,
};
use crate::universal_parser::{
    adapt_input_source, run_universal_parser_engine, sanitize_owner_id, sanitize_source_name,
    universal_to_legacy_parsed,
};
use crate::vietqr::normalize_account_number;
use async_trait::async_trait;
use chrono::DateTime;
use regex_lite::Regex;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::sync::OnceLock;

pub const DEDUPE_WINDOW_MS: i64 = 10 * 60 * 1000;
const STORED_PAYLOAD_LIMIT: usize = 16_000;

#[async_trait(?Send)]
pub trait AiRefineHook {
    async fn maybe_refine(
        &self,
        settings: &AppSettings,
        sender: &str,
        subject: &str,
        text: &str,
        parsed: ParsedTransactionResult,
        custom_prefixes: &[String],
    ) -> ParsedTransactionResult;
}

pub struct NoopAiRefineHook;

#[async_trait(?Send)]
impl AiRefineHook for NoopAiRefineHook {
    async fn maybe_refine(
        &self,
        _settings: &AppSettings,
        _sender: &str,
        _subject: &str,
        _text: &str,
        parsed: ParsedTransactionResult,
        _custom_prefixes: &[String],
    ) -> ParsedTransactionResult {
        parsed
    }
}

pub async fn resolve_merged_order_prefixes(
    db: &dyn DbExecutor,
    settings: &AppSettings,
) -> Vec<String> {
    let api_prefixes = get_active_api_key_order_prefixes(db).await;
    if api_prefixes.is_empty() {
        return settings.order_prefixes.clone();
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in settings.order_prefixes.iter().chain(api_prefixes.iter()) {
        if seen.insert(p.clone()) {
            out.push(p.clone());
        }
    }
    out
}

pub fn extract_pure_email(raw: Option<&str>) -> String {
    let Some(r) = raw else {
        return String::new();
    };
    static ANGLE_RE: OnceLock<Regex> = OnceLock::new();
    static EMAIL_RE: OnceLock<Regex> = OnceLock::new();
    let angle_re = ANGLE_RE.get_or_init(|| Regex::new(r"<([^>]+)>").unwrap());
    let email_re =
        EMAIL_RE.get_or_init(|| Regex::new(r"([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})").unwrap());

    if let Some(caps) = angle_re.captures(r) {
        if let Some(m) = caps.get(1) {
            return m.as_str().trim().to_ascii_lowercase();
        }
    }
    if let Some(caps) = email_re.captures(r) {
        if let Some(m) = caps.get(1) {
            return m.as_str().trim().to_ascii_lowercase();
        }
    }
    r.trim().to_ascii_lowercase()
}

pub fn extract_email_domain(email: &str) -> String {
    match email.rsplit_once('@') {
        Some((local, dom)) if !local.is_empty() => dom.trim().to_ascii_lowercase(),
        _ => String::new(),
    }
}

pub fn domain_matches(candidate: &str, expected: &str) -> bool {
    let c = candidate.trim_matches('.').to_ascii_lowercase();
    let e = expected.trim_matches('.').to_ascii_lowercase();
    if c.is_empty() || e.is_empty() {
        return false;
    }
    c == e || c.ends_with(&format!(".{e}"))
}

/// Only trust the outermost edge MTA header (first segment before `, <authserv-id>;`).
pub fn extract_outermost_auth_results(raw: Option<&str>) -> String {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return String::new();
    };
    static NEXT_HEADER_RE: OnceLock<Regex> = OnceLock::new();
    let re = NEXT_HEADER_RE.get_or_init(|| Regex::new(r"(?i),\s*[a-z0-9._-]+\s*;").unwrap());
    if let Some(m) = re.find(s) {
        s[..m.start()].trim().to_string()
    } else {
        s.to_string()
    }
}

pub fn is_mime_sender_aligned(mime_domain: &str, env_domain: &str, auth_header: &str) -> bool {
    if mime_domain.is_empty() {
        return false;
    }
    static DMARC_FAIL_RE: OnceLock<Regex> = OnceLock::new();
    static DMARC_PASS_RE: OnceLock<Regex> = OnceLock::new();
    static DKIM_PASS_RE: OnceLock<Regex> = OnceLock::new();
    static SPF_PASS_RE: OnceLock<Regex> = OnceLock::new();

    let dmarc_fail_re = DMARC_FAIL_RE.get_or_init(|| Regex::new(r"(?i)\bdmarc=fail\b").unwrap());
    if dmarc_fail_re.is_match(auth_header) {
        return false;
    }

    let dmarc_pass_re = DMARC_PASS_RE
        .get_or_init(|| Regex::new(r"(?i)\bdmarc=pass\b[^;]*?\bheader\.from=([a-z0-9.-]+)").unwrap());
    for caps in dmarc_pass_re.captures_iter(auth_header) {
        if let Some(dom) = caps.get(1) {
            if domain_matches(dom.as_str(), mime_domain) {
                return true;
            }
        }
    }

    let dkim_pass_re = DKIM_PASS_RE.get_or_init(|| {
        Regex::new(r"(?i)\bdkim=pass\b[^;]*?\bheader\.(?:i=[^;\s@]*@|i=@|d=)([a-z0-9.-]+)").unwrap()
    });
    for caps in dkim_pass_re.captures_iter(auth_header) {
        if let Some(dom) = caps.get(1) {
            if domain_matches(dom.as_str(), mime_domain) {
                return true;
            }
        }
    }

    let spf_pass_re = SPF_PASS_RE.get_or_init(|| Regex::new(r"(?i)\bspf=pass\b").unwrap());
    if spf_pass_re.is_match(auth_header)
        && !env_domain.is_empty()
        && domain_matches(env_domain, mime_domain)
    {
        return true;
    }

    false
}

fn inbound_preview(subject: Option<&str>, detail: &str) -> String {
    let body: String = detail.split_whitespace().collect::<Vec<_>>().join(" ");
    let title: String = subject
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if title.is_empty() {
        return body.chars().take(400).collect();
    }
    if body.is_empty() {
        return title.chars().take(400).collect();
    }
    if body.to_lowercase().starts_with(&title.to_lowercase()) {
        return body.chars().take(400).collect();
    }
    format!("{title} — {body}").chars().take(400).collect()
}

fn clean_macro_field(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or("").trim();
    if trimmed.is_empty() {
        return String::new();
    }
    static MACRO_PLACEHOLDER_RE: OnceLock<Regex> = OnceLock::new();
    let re = MACRO_PLACEHOLDER_RE.get_or_init(|| {
        Regex::new(r"(?i)^\s*(?:\[(?:not_[a-z0-9_]+|sms_[a-z0-9_]+)\]|\{(?:not_[a-z0-9_]+|sms_[a-z0-9_]+)\})\s*$").unwrap()
    });
    if re.is_match(trimmed) {
        String::new()
    } else {
        trimmed.to_string()
    }
}

pub fn parse_macrodroid_text_envelope(raw: &str) -> Option<Map<String, Value>> {
    if raw.trim().is_empty() {
        return None;
    }
    let nfc = to_nfc(Some(raw));

    static NOTIF_RE: OnceLock<Regex> = OnceLock::new();
    let notif_re = NOTIF_RE.get_or_init(|| {
        Regex::new(r"(?i)^APP:[ \t]*(.*)\r?\nTITLE:[ \t]*(.*)\r?\nBIG:[ \t]*([\s\S]*?)\r?\nTEXT:[ \t]*([\s\S]*)$").unwrap()
    });
    if let Some(caps) = notif_re.captures(&nfc) {
        let app = clean_macro_field(caps.get(1).map(|m| m.as_str()));
        let title = clean_macro_field(caps.get(2).map(|m| m.as_str()));
        let big = clean_macro_field(caps.get(3).map(|m| m.as_str()));
        let text = clean_macro_field(caps.get(4).map(|m| m.as_str()));
        let chosen = if !big.is_empty() && big.len() >= text.len() {
            big
        } else if !text.is_empty() {
            text
        } else {
            big
        };
        let message = if !title.is_empty()
            && !chosen.is_empty()
            && !chosen.to_lowercase().starts_with(&title.to_lowercase())
        {
            format!("{title}\n{chosen}")
        } else if !chosen.is_empty() {
            chosen
        } else {
            title.clone()
        };
        if message.is_empty() {
            return None;
        }
        let mut map = Map::new();
        map.insert(
            "sender".to_string(),
            Value::String(if !app.is_empty() {
                app.clone()
            } else if !title.is_empty() {
                title.clone()
            } else {
                "MacroDroid".to_string()
            }),
        );
        map.insert(
            "title".to_string(),
            Value::String(if !title.is_empty() {
                title
            } else if !app.is_empty() {
                app
            } else {
                "MacroDroid".to_string()
            }),
        );
        map.insert("message".to_string(), Value::String(message));
        return Some(map);
    }

    static SMS_RE: OnceLock<Regex> = OnceLock::new();
    let sms_re =
        SMS_RE.get_or_init(|| Regex::new(r"(?i)^SMS_FROM:[ \t]*(.*)\r?\nSMS_BODY:[ \t]*([\s\S]*)$").unwrap());
    if let Some(caps) = sms_re.captures(&nfc) {
        let sender = {
            let s = clean_macro_field(caps.get(1).map(|m| m.as_str()));
            if s.is_empty() {
                "MacroDroid SMS".to_string()
            } else {
                s
            }
        };
        let message = clean_macro_field(caps.get(2).map(|m| m.as_str()));
        if message.is_empty() {
            return None;
        }
        let mut map = Map::new();
        map.insert("sender".to_string(), Value::String(sender));
        map.insert("message".to_string(), Value::String(message));
        return Some(map);
    }

    None
}

fn first_raw_str<'a>(obj: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    for k in keys {
        if let Some(Value::String(s)) = obj.get(*k) {
            return Some(s.as_str());
        }
    }
    None
}

fn value_as_nonempty_str(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

fn value_as_f64(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn salvage_raw_newline_json(raw: &str) -> Option<Value> {
    let mut out = String::with_capacity(raw.len() + 16);
    let mut in_string = false;
    let mut escaped = false;
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if in_string {
            if escaped {
                out.push(ch);
                escaped = false;
            } else if ch == '\\' {
                out.push(ch);
                escaped = true;
            } else if ch == '"' {
                out.push(ch);
                in_string = false;
            } else if ch == '\r' {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str("\\n");
            } else if ch == '\n' {
                out.push_str("\\n");
            } else if ch == '\t' {
                out.push_str("\\t");
            } else {
                out.push(ch);
            }
        } else {
            if ch == '"' {
                in_string = true;
            }
            out.push(ch);
        }
    }
    serde_json::from_str::<Value>(&out).ok()
}

pub fn unwrap_nested_notification_json(body: &Map<String, Value>) -> Map<String, Value> {
    if body.contains_key("transaction")
        || body.contains_key("transferAmount")
        || body.contains_key("gateway")
        || body.contains_key("amount")
    {
        return body.clone();
    }

    let big_candidate = clean_macro_field(first_raw_str(body, &["not_text_big", "big_text"]));
    let raw_field = first_raw_str(body, &["message", "text", "body", "content", "description"]);

    if let Some(rf) = raw_field {
        if let Some(envelope) = parse_macrodroid_text_envelope(rf) {
            let mut merged = body.clone();
            for (k, v) in envelope {
                merged.insert(k, v);
            }
            if let Some(Value::String(t)) = body.get("title") {
                if t.trim() != "Kiểm tra trực tiếp"
                    && !merged.contains_key("title")
                    && !merged.contains_key("sender")
                {
                    merged.insert("title".to_string(), Value::String(t.clone()));
                }
            }
            return merged;
        }

        let trimmed = rf.trim();
        if trimmed.starts_with('{') && trimmed.ends_with('}') {
            let inner_val = serde_json::from_str::<Value>(trimmed)
                .ok()
                .or_else(|| salvage_raw_newline_json(trimmed));
            if let Some(Value::Object(inner_obj)) = inner_val {
                let has_inner_msg = ["message", "text", "body", "content", "description"]
                    .iter()
                    .any(|k| {
                        inner_obj
                            .get(*k)
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| !s.trim().is_empty())
                    });
                if has_inner_msg {
                    let mut merged = body.clone();
                    for (k, v) in inner_obj {
                        merged.insert(k, v);
                    }
                    if let Some(Value::String(t)) = body.get("title") {
                        if t.trim() != "Kiểm tra trực tiếp"
                            && !merged.contains_key("title")
                            && !merged.contains_key("sender")
                        {
                            merged.insert("title".to_string(), Value::String(t.clone()));
                        }
                    }
                    return merged;
                }
            }
        }
    }

    let cleaned_primary = clean_macro_field(raw_field);
    if !big_candidate.is_empty() && big_candidate.len() >= cleaned_primary.len() {
        let title_hint = clean_macro_field(first_raw_str(body, &["title", "not_title"]));
        let msg = if !title_hint.is_empty()
            && !big_candidate
                .to_lowercase()
                .starts_with(&title_hint.to_lowercase())
        {
            format!("{title_hint}\n{big_candidate}")
        } else {
            big_candidate
        };
        let mut out = body.clone();
        out.insert("message".to_string(), Value::String(msg));
        return out;
    }

    body.clone()
}

pub fn parse_inbound_webhook_body(
    raw_body: &str,
    content_type: &str,
) -> Option<Map<String, Value>> {
    let trimmed = raw_body.trim();
    if trimmed.is_empty() {
        return None;
    }
    let ct = content_type.to_ascii_lowercase();
    if ct.contains("application/x-www-form-urlencoded") {
        let has_ws = raw_body
            .bytes()
            .any(|b| matches!(b, b' ' | b'\r' | b'\n' | b'\t'));
        let safe_raw = if has_ws {
            // Preserve '+' before optional whitespace + digit (e.g. "+100.000")
            static PLUS_NUM_RE: OnceLock<Regex> = OnceLock::new();
            let re = PLUS_NUM_RE.get_or_init(|| Regex::new(r"\+(\s*\d)").unwrap());
            re.replace_all(raw_body, "%2B$1").into_owned()
        } else {
            raw_body.to_string()
        };
        let mut map = Map::new();
        for (k, v) in url::form_urlencoded::parse(safe_raw.as_bytes()) {
            map.insert(k.into_owned(), Value::String(v.into_owned()));
        }
        return Some(map);
    }

    if trimmed.starts_with('{') || ct.contains("application/json") {
        if let Ok(val) = serde_json::from_str::<Value>(raw_body) {
            match val {
                Value::Object(obj) => return Some(obj),
                Value::String(s) => {
                    let mut m = Map::new();
                    m.insert("message".to_string(), Value::String(s));
                    return Some(m);
                }
                _ => {}
            }
        } else if trimmed.starts_with('{') {
            if let Some(Value::Object(obj)) = salvage_raw_newline_json(raw_body) {
                return Some(obj);
            }
            return None;
        }
        if ct.contains("application/json") {
            return None;
        }
    }

    if ct.contains("text/plain") || ct.is_empty() {
        if let Some(env_map) = parse_macrodroid_text_envelope(raw_body) {
            return Some(env_map);
        }
        let mut m = Map::new();
        m.insert("message".to_string(), Value::String(raw_body.to_string()));
        return Some(m);
    }

    parse_macrodroid_text_envelope(raw_body)
}

pub struct ParsedWebhookEnvelope {
    pub parsed: ParsedTransactionResult,
    pub event_key: String,
    pub sender: String,
    pub recipient: Option<String>,
    pub subject: Option<String>,
    pub preview: String,
}

pub fn parse_webhook_payload(
    raw_input: &Map<String, Value>,
    order_prefixes: &[String],
) -> ParsedWebhookEnvelope {
    let body = unwrap_nested_notification_json(raw_input);

    // Shape A: { event, transaction: {...}, email?: {...} }
    if let Some(Value::Object(t)) = body.get("transaction") {
        let em = body
            .get("email")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        let raw_bank = value_as_nonempty_str(t.get("bank")).unwrap_or_else(|| "OTHER".to_string());
        let bank_info = find_bank(Some(&raw_bank));
        let raw_num = value_as_f64(t.get("amount")).unwrap_or(0.0);
        let amount = if raw_num.is_finite() {
            raw_num.abs().round() as i64
        } else {
            0
        };
        let desc = value_as_nonempty_str(t.get("description")).unwrap_or_default();
        let dir_upper = value_as_nonempty_str(t.get("direction"))
            .unwrap_or_default()
            .to_uppercase();
        let direction = if dir_upper == "OUT" || raw_num < 0.0 {
            TransactionDirection::Debit
        } else {
            TransactionDirection::Credit
        };
        let order_id = extract_order_id(Some(&desc), order_prefixes, None);
        let owner_acc_raw = if direction == TransactionDirection::Debit {
            value_as_nonempty_str(t.get("sender_account"))
                .or_else(|| value_as_nonempty_str(t.get("account_number")))
                .or_else(|| value_as_nonempty_str(t.get("receiver_account")))
        } else {
            value_as_nonempty_str(t.get("receiver_account"))
                .or_else(|| value_as_nonempty_str(t.get("account_number")))
        };
        let account_number = owner_acc_raw.and_then(|raw_acc| {
            static DASH_TAIL_RE: OnceLock<Regex> = OnceLock::new();
            let re = DASH_TAIL_RE.get_or_init(|| Regex::new(r"\s*[-–].*$").unwrap());
            let cleaned = re.replace(&raw_acc, "");
            let norm = normalize_account_number(Some(&cleaned));
            if norm.is_empty() {
                None
            } else {
                Some(norm)
            }
        });
        let balance_after = value_as_f64(t.get("balance_after"))
            .filter(|n| n.is_finite())
            .map(|n| n.round() as i64);
        let is_tx = t.get("is_transaction").and_then(|v| v.as_bool()) != Some(false) && amount > 0;

        let bank_code = bank_info
            .map(|b| b.code.to_string())
            .unwrap_or_else(|| raw_bank.to_uppercase());
        let bank_name = bank_info
            .map(|b| b.short_name.to_string())
            .unwrap_or(raw_bank);
        let sign_char = if direction == TransactionDirection::Debit {
            '-'
        } else {
            '+'
        };

        let parsed = ParsedTransactionResult {
            is_transaction: is_tx,
            bank_code: bank_code.clone(),
            bank_name: bank_name.clone(),
            amount,
            transaction_type: direction,
            order_id,
            reference_code: value_as_nonempty_str(t.get("transaction_id")),
            account_number,
            sender_name: value_as_nonempty_str(t.get("sender_name")),
            sender_account: value_as_nonempty_str(t.get("sender_account")),
            sender_bank: value_as_nonempty_str(t.get("sender_bank")),
            transaction_date: value_as_nonempty_str(t.get("transaction_time")),
            balance_after,
            description: if desc.is_empty() { None } else { Some(desc.clone()) },
            raw_fields: BTreeMap::new(),
        };

        let event_key = value_as_nonempty_str(em.get("message_id"))
            .or_else(|| value_as_nonempty_str(t.get("transaction_id")))
            .or_else(|| value_as_nonempty_str(body.get("event_id")))
            .unwrap_or_default();

        return ParsedWebhookEnvelope {
            parsed,
            event_key,
            sender: value_as_nonempty_str(em.get("from")).unwrap_or(bank_name),
            recipient: value_as_nonempty_str(em.get("to")),
            subject: value_as_nonempty_str(em.get("subject")),
            preview: if desc.is_empty() {
                format!("{bank_code} {sign_char}{amount}")
            } else {
                desc
            },
        };
    }

    // Shape B: SePay / Casso 12-field JSON
    if body.contains_key("transferAmount") || body.contains_key("gateway") {
        let raw_gateway =
            value_as_nonempty_str(body.get("gateway")).unwrap_or_else(|| "OTHER".to_string());
        let bank_info = find_bank(Some(&raw_gateway));
        let raw_amt = value_as_f64(body.get("transferAmount")).unwrap_or(0.0);
        let amount = if raw_amt.is_finite() {
            raw_amt.abs().round() as i64
        } else {
            0
        };
        let desc = value_as_nonempty_str(body.get("content"))
            .or_else(|| value_as_nonempty_str(body.get("description")))
            .unwrap_or_default();
        let raw_tt = value_as_nonempty_str(body.get("transferType"))
            .unwrap_or_default()
            .to_lowercase();
        let tx_type = if raw_tt == "out" || raw_tt == "debit" || raw_amt < 0.0 {
            TransactionDirection::Debit
        } else {
            TransactionDirection::Credit
        };
        let explicit_code = value_as_nonempty_str(body.get("code"))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let order_id = explicit_code.or_else(|| extract_order_id(Some(&desc), order_prefixes, None));
        let balance_after = value_as_f64(body.get("accumulated"))
            .filter(|n| n.is_finite() && *n != 0.0)
            .map(|n| n.round() as i64);
        let reference_code = value_as_nonempty_str(body.get("referenceCode"))
            .or_else(|| value_as_nonempty_str(body.get("id")));
        let account_number = value_as_nonempty_str(body.get("accountNumber")).and_then(|a| {
            let norm = normalize_account_number(Some(&a));
            if norm.is_empty() {
                None
            } else {
                Some(norm)
            }
        });
        let tx_date = value_as_nonempty_str(body.get("transactionDate")).map(|d| {
            if d.contains('T') || d.contains('+') || d.ends_with('Z') {
                d
            } else {
                format!("{}+07:00", d.replace(' ', "T"))
            }
        });

        let bank_code = bank_info
            .map(|b| b.code.to_string())
            .unwrap_or_else(|| raw_gateway.to_uppercase());
        let bank_name = bank_info
            .map(|b| b.short_name.to_string())
            .unwrap_or(raw_gateway);

        let parsed = ParsedTransactionResult {
            is_transaction: amount > 0,
            bank_code: bank_code.clone(),
            bank_name: bank_name.clone(),
            amount,
            transaction_type: tx_type,
            order_id,
            reference_code,
            account_number,
            sender_name: None,
            sender_account: None,
            sender_bank: None,
            transaction_date: tx_date,
            balance_after,
            description: if desc.is_empty() { None } else { Some(desc.clone()) },
            raw_fields: BTreeMap::new(),
        };

        let event_key = if let Some(id_str) = value_as_nonempty_str(body.get("id")) {
            format!("sepay:{id_str}")
        } else if let Some(ref_str) = value_as_nonempty_str(body.get("referenceCode")) {
            format!("ref:{ref_str}")
        } else {
            String::new()
        };

        return ParsedWebhookEnvelope {
            parsed,
            event_key,
            sender: bank_name,
            recipient: None,
            subject: None,
            preview: if desc.is_empty() {
                format!(
                    "{bank_code} {}{amount}",
                    if tx_type == TransactionDirection::Debit {
                        '-'
                    } else {
                        '+'
                    }
                )
            } else {
                desc
            },
        };
    }

    // Shape C: Direct structured JSON OR Notification/SMS/Shortcut text
    let free_text = value_as_nonempty_str(body.get("message"))
        .or_else(|| value_as_nonempty_str(body.get("text")))
        .or_else(|| value_as_nonempty_str(body.get("body")))
        .or_else(|| value_as_nonempty_str(body.get("content")))
        .or_else(|| value_as_nonempty_str(body.get("description")))
        .unwrap_or_default();
    let title_hint = value_as_nonempty_str(body.get("title"))
        .or_else(|| value_as_nonempty_str(body.get("subject")))
        .unwrap_or_default();
    let sender = value_as_nonempty_str(body.get("sender"))
        .or_else(|| value_as_nonempty_str(body.get("appName")))
        .or_else(|| value_as_nonempty_str(body.get("app_name")))
        .or_else(|| value_as_nonempty_str(body.get("bank")))
        .or_else(|| value_as_nonempty_str(body.get("bank_code")))
        .or_else(|| value_as_nonempty_str(body.get("bank_name")))
        .or_else(|| value_as_nonempty_str(body.get("from")))
        .or_else(|| {
            if title_hint.is_empty() {
                None
            } else {
                Some(title_hint.clone())
            }
        })
        .unwrap_or_else(|| "Webhook".to_string());

    if let Some(raw_amt) = value_as_f64(body.get("amount")).filter(|n| n.is_finite() && *n != 0.0)
    {
        let bank_hint = value_as_nonempty_str(body.get("bank_code"))
            .or_else(|| value_as_nonempty_str(body.get("bank")))
            .or_else(|| value_as_nonempty_str(body.get("bank_name")))
            .unwrap_or_else(|| sender.clone());
        let bank_info = find_bank(Some(&bank_hint));
        let amount = raw_amt.abs().round() as i64;
        let raw_dir = value_as_nonempty_str(body.get("transaction_type"))
            .or_else(|| value_as_nonempty_str(body.get("direction")))
            .or_else(|| value_as_nonempty_str(body.get("type")))
            .unwrap_or_default()
            .to_lowercase();
        let tx_type = if raw_dir == "debit" || raw_dir == "out" || raw_amt < 0.0 {
            TransactionDirection::Debit
        } else {
            TransactionDirection::Credit
        };
        let order_id = value_as_nonempty_str(body.get("order_id"))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| extract_order_id(Some(&free_text), order_prefixes, None));
        let balance_after = value_as_f64(body.get("balance_after"))
            .filter(|n| n.is_finite())
            .map(|n| n.round() as i64);
        let fallback_bank_code = value_as_nonempty_str(body.get("bank_code"))
            .or_else(|| value_as_nonempty_str(body.get("bank")))
            .unwrap_or_else(|| "OTHER".to_string())
            .to_uppercase();
        let fallback_bank_name = value_as_nonempty_str(body.get("bank_name"))
            .or_else(|| value_as_nonempty_str(body.get("bank")))
            .unwrap_or_else(|| sender.clone());

        let parsed = ParsedTransactionResult {
            is_transaction: true,
            bank_code: bank_info
                .map(|b| b.code.to_string())
                .unwrap_or(fallback_bank_code),
            bank_name: bank_info
                .map(|b| b.short_name.to_string())
                .unwrap_or(fallback_bank_name),
            amount,
            transaction_type: tx_type,
            order_id,
            reference_code: value_as_nonempty_str(body.get("reference_code"))
                .or_else(|| value_as_nonempty_str(body.get("transaction_id"))),
            account_number: value_as_nonempty_str(body.get("account_number")).and_then(|a| {
                let norm = normalize_account_number(Some(&a));
                if norm.is_empty() {
                    None
                } else {
                    Some(norm)
                }
            }),
            sender_name: value_as_nonempty_str(body.get("sender_name")),
            sender_account: None,
            sender_bank: None,
            transaction_date: value_as_nonempty_str(body.get("occurred_at"))
                .or_else(|| value_as_nonempty_str(body.get("transaction_date"))),
            balance_after,
            description: if free_text.is_empty() {
                None
            } else {
                Some(free_text.clone())
            },
            raw_fields: BTreeMap::new(),
        };

        let event_key = value_as_nonempty_str(body.get("event_id"))
            .or_else(|| value_as_nonempty_str(body.get("reference_code")))
            .or_else(|| value_as_nonempty_str(body.get("transaction_id")))
            .unwrap_or_default();

        let preview = if free_text.is_empty() {
            format!(
                "{} {}{amount}",
                parsed.bank_code,
                if tx_type == TransactionDirection::Debit {
                    '-'
                } else {
                    '+'
                }
            )
        } else {
            free_text
        };

        return ParsedWebhookEnvelope {
            parsed,
            event_key,
            sender,
            recipient: None,
            subject: if title_hint.is_empty() {
                None
            } else {
                Some(title_hint)
            },
            preview,
        };
    }

    let segments = split_notification_batch(&free_text);
    let first_seg = segments.first().map(String::as_str).unwrap_or(&free_text);
    let parsed = parse_bank_notification(
        &sender,
        if title_hint.is_empty() {
            None
        } else {
            Some(&title_hint)
        },
        first_seg,
        Some(order_prefixes),
    );
    let preview: String = first_seg.chars().take(300).collect();

    ParsedWebhookEnvelope {
        parsed,
        event_key: value_as_nonempty_str(body.get("event_id")).unwrap_or_default(),
        sender,
        recipient: None,
        subject: if title_hint.is_empty() {
            None
        } else {
            Some(title_hint)
        },
        preview,
    }
}

#[derive(Debug, Clone)]
pub struct PendingTxDispatch {
    pub tx: TransactionRecord,
    pub settings: AppSettings,
    pub matched_link: Option<PaymentLinkRecord>,
    pub allow_local: bool,
}

pub struct CommitTxResult {
    pub outcome: IngestOutcome,
    pub pending_dispatch: Option<PendingTxDispatch>,
}

fn parse_tx_date_iso(raw: Option<&str>, now_iso: &str) -> String {
    if let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
            return epoch_ms_to_iso(dt.timestamp_millis());
        }
    }
    now_iso.to_string()
}

#[allow(clippy::too_many_arguments)]
pub async fn commit_parsed_transaction(
    db: &dyn DbExecutor,
    channel: InboundChannel,
    external_event_id: &str,
    sender: &str,
    recipient: Option<&str>,
    subject: Option<&str>,
    preview: &str,
    raw_data: &str,
    parsed: ParsedTransactionResult,
    settings: &AppSettings,
    allow_local: bool,
    now_ms: i64,
) -> Result<CommitTxResult, DbError> {
    let channel_str = match channel {
        InboundChannel::Email => "email",
        InboundChannel::Webhook => "webhook",
    };
    commit_parsed_transaction_with_source(
        db,
        channel_str,
        external_event_id,
        sender,
        recipient,
        subject,
        preview,
        raw_data,
        parsed,
        settings,
        allow_local,
        now_ms,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn commit_parsed_transaction_with_source(
    db: &dyn DbExecutor,
    channel_str: &str,
    external_event_id: &str,
    sender: &str,
    recipient: Option<&str>,
    subject: Option<&str>,
    preview: &str,
    raw_data: &str,
    parsed: ParsedTransactionResult,
    settings: &AppSettings,
    allow_local: bool,
    now_ms: i64,
) -> Result<CommitTxResult, DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);

    let mut event_key = external_event_id.trim().to_string();
    if event_key.is_empty() {
        let time_anchor = parsed
            .transaction_date
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| match parsed.balance_after {
                Some(b) => format!("bal:{b}"),
                None => format!("min:{}", now_ms / 60_000),
            });
        let raw_anchor = format!(
            "{channel_str}:{}:{}:{}:{}:{}:{}:{}:{time_anchor}",
            parsed.bank_code,
            parsed.account_number.as_deref().unwrap_or(""),
            match parsed.transaction_type {
                TransactionDirection::Debit => "debit",
                TransactionDirection::Credit => "credit",
            },
            parsed.amount,
            parsed.order_id.as_deref().unwrap_or(""),
            parsed.reference_code.as_deref().unwrap_or(""),
            parsed
                .balance_after
                .map(|b| b.to_string())
                .unwrap_or_default(),
        );
        let hash = sha256_hex(&raw_anchor);
        event_key = format!("derived:{}", &hash[..32]);
    }

    let event_row_id = match claim_inbound_event(
        db,
        channel_str,
        &event_key,
        sender,
        recipient,
        subject,
        preview,
        raw_data,
        &now_iso,
    )
    .await?
    {
        ClaimInboundResult::Claimed(id) => id,
        ClaimInboundResult::Existing {
            id,
            status,
            transaction_id,
        } => {
            if status == "processed" {
                if let Some(tx_id) = transaction_id {
                    let existing_tx = get_transaction_detail(db, tx_id, &now_iso).await?;
                    return Ok(CommitTxResult {
                        outcome: IngestOutcome {
                            status: IngestOutcomeStatus::Duplicate,
                            message: "Sự kiện đã được xử lý trước đó (trùng idempotency key)"
                                .to_string(),
                            duplicate: true,
                            event_id: Some(id),
                            transaction: existing_tx,
                            parsed: Some(parsed),
                            batch_count: None,
                            processed_count: None,
                            duplicate_count: None,
                            results: None,
                        },
                        pending_dispatch: None,
                    });
                }
            }
            if matches!(status.as_str(), "pending" | "duplicate" | "skipped") {
                let existing_tx = match transaction_id {
                    Some(tx_id) => get_transaction_detail(db, tx_id, &now_iso).await?,
                    None => None,
                };
                let msg = if status == "pending" {
                    "Sự kiện đang được xử lý đồng thời (trùng idempotency key)"
                } else {
                    "Sự kiện đã được xử lý trước đó (trùng idempotency key)"
                };
                return Ok(CommitTxResult {
                    outcome: IngestOutcome {
                        status: IngestOutcomeStatus::Duplicate,
                        message: msg.to_string(),
                        duplicate: true,
                        event_id: Some(id),
                        transaction: existing_tx,
                        parsed: Some(parsed),
                        batch_count: None,
                        processed_count: None,
                        duplicate_count: None,
                        results: None,
                    },
                    pending_dispatch: None,
                });
            }
            id
        }
    };

    if !parsed.is_transaction || parsed.amount <= 0 {
        let custom_err = parsed
            .raw_fields
            .get("_validation_error")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        let err_db = custom_err.unwrap_or("Không chứa biến động số dư hợp lệ (số tiền <= 0)");
        let msg = match custom_err {
            Some(ce) => format!("Bỏ qua (lỗi Parser): {ce}"),
            None => "Bỏ qua: không phải biến động số dư tài chính".to_string(),
        };
        mark_inbound_event_skipped(db, event_row_id, err_db, &now_iso).await?;
        return Ok(CommitTxResult {
            outcome: IngestOutcome {
                status: IngestOutcomeStatus::Skipped,
                message: msg,
                duplicate: false,
                event_id: Some(event_row_id),
                transaction: None,
                parsed: Some(parsed),
                batch_count: None,
                processed_count: None,
                duplicate_count: None,
                results: None,
            },
            pending_dispatch: None,
        });
    }

    let window_start_iso = epoch_ms_to_iso(now_ms - DEDUPE_WINDOW_MS);
    let rounded_amount = parsed.amount;
    let tx_type_str = match parsed.transaction_type {
        TransactionDirection::Debit => "debit",
        TransactionDirection::Credit => "credit",
    };
    let tx_date_iso = parse_tx_date_iso(parsed.transaction_date.as_deref(), &now_iso);
    let raw_trunc: String = raw_data.chars().take(STORED_PAYLOAD_LIMIT).collect();

    let tx_insert = if let Some(ref oid) = parsed.order_id {
        db.execute(
            r#"INSERT INTO transactions (
            order_id, reference_code, amount, bank_code, bank_name, account_number,
            sender_name, transaction_type, transaction_date, description, balance_after,
            source, webhook_status, raw_data, created_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM transactions
            WHERE bank_code = ? AND transaction_type = ? AND amount = ? AND order_id = ? AND created_at >= ?
          )"#,
            &[
                DbValue::Text(oid.clone()),
                DbValue::from(parsed.reference_code.clone()),
                DbValue::Integer(rounded_amount),
                DbValue::Text(parsed.bank_code.clone()),
                DbValue::Text(parsed.bank_name.clone()),
                DbValue::from(parsed.account_number.clone()),
                DbValue::from(parsed.sender_name.clone()),
                DbValue::Text(tx_type_str.to_string()),
                DbValue::Text(tx_date_iso.clone()),
                DbValue::from(parsed.description.clone()),
                DbValue::from(parsed.balance_after),
                DbValue::Text(channel_str.to_string()),
                DbValue::Text(raw_trunc),
                DbValue::Text(now_iso.clone()),
                DbValue::Text(parsed.bank_code.clone()),
                DbValue::Text(tx_type_str.to_string()),
                DbValue::Integer(rounded_amount),
                DbValue::Text(oid.clone()),
                DbValue::Text(window_start_iso.clone()),
            ],
        )
        .await?
    } else {
        db.execute(
            r#"INSERT INTO transactions (
            order_id, reference_code, amount, bank_code, bank_name, account_number,
            sender_name, transaction_type, transaction_date, description, balance_after,
            source, webhook_status, raw_data, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)"#,
            &[
                DbValue::Null,
                DbValue::from(parsed.reference_code.clone()),
                DbValue::Integer(rounded_amount),
                DbValue::Text(parsed.bank_code.clone()),
                DbValue::Text(parsed.bank_name.clone()),
                DbValue::from(parsed.account_number.clone()),
                DbValue::from(parsed.sender_name.clone()),
                DbValue::Text(tx_type_str.to_string()),
                DbValue::Text(tx_date_iso),
                DbValue::from(parsed.description.clone()),
                DbValue::from(parsed.balance_after),
                DbValue::Text(channel_str.to_string()),
                DbValue::Text(raw_trunc),
                DbValue::Text(now_iso.clone()),
            ],
        )
        .await?
    };

    if let Some(ref oid) = parsed.order_id {
        if tx_insert.changes == 0 {
            if let Some(dup_row) = db
                .query_one(
                    "SELECT * FROM transactions WHERE bank_code = ? AND transaction_type = ? AND amount = ? AND order_id = ? AND created_at >= ? LIMIT 1",
                    &[
                        DbValue::Text(parsed.bank_code.clone()),
                        DbValue::Text(tx_type_str.to_string()),
                        DbValue::Integer(rounded_amount),
                        DbValue::Text(oid.clone()),
                        DbValue::Text(window_start_iso),
                    ],
                )
                .await?
            {
                let dup_tx = map_transaction_row(&dup_row);
                mark_inbound_event_duplicate(
                    db,
                    event_row_id,
                    dup_tx.id,
                    "Trùng giao dịch trong cửa sổ 10 phút",
                    &now_iso,
                )
                .await?;
                return Ok(CommitTxResult {
                    outcome: IngestOutcome {
                        status: IngestOutcomeStatus::Duplicate,
                        message: "Giao dịch trùng lặp trong cửa sổ 10 phút".to_string(),
                        duplicate: true,
                        event_id: Some(event_row_id),
                        transaction: Some(dup_tx),
                        parsed: Some(parsed),
                        batch_count: None,
                        processed_count: None,
                        duplicate_count: None,
                        results: None,
                    },
                    pending_dispatch: None,
                });
            }
        }
    }

    let tx_id = tx_insert.last_row_id;
    let batch_res = db
        .batch_query(&[
            DbStatement::new(
                "UPDATE inbound_events SET status = 'processed', transaction_id = ?, processed_at = ? WHERE id = ?",
                vec![
                    DbValue::Integer(tx_id),
                    DbValue::Text(now_iso.clone()),
                    DbValue::Integer(event_row_id),
                ],
            ),
            DbStatement::new(
                format!("SELECT {TX_SUMMARY_COLUMNS} FROM transactions WHERE id = ?"),
                vec![DbValue::Integer(tx_id)],
            ),
        ])
        .await?;

    let mut created_tx = batch_res
        .get(1)
        .and_then(|rows| rows.first())
        .map(map_transaction_row);

    let mut matched_link: Option<PaymentLinkRecord> = None;
    if let Some(ref mut tx_ref) = created_tx {
        matched_link = reconcile_payment_link_for_transaction(db, tx_ref, &now_iso)
            .await
            .ok()
            .flatten();
        tx_ref.deliveries = Some(Vec::new());
    }

    let pending_dispatch = created_tx.clone().map(|tx| PendingTxDispatch {
        tx,
        settings: settings.clone(),
        matched_link,
        allow_local,
    });

    Ok(CommitTxResult {
        outcome: IngestOutcome {
            status: IngestOutcomeStatus::Processed,
            message: "Đã ghi nhận giao dịch và kích hoạt webhook".to_string(),
            duplicate: false,
            event_id: Some(event_row_id),
            transaction: created_tx,
            parsed: Some(parsed),
            batch_count: None,
            processed_count: None,
            duplicate_count: None,
            results: None,
        },
        pending_dispatch,
    })
}

pub struct IngestBatchResult {
    pub outcome: IngestOutcome,
    pub pending_dispatches: Vec<PendingTxDispatch>,
}

#[allow(clippy::too_many_arguments)]
pub async fn ingest_raw_mime_email(
    db: &dyn DbExecutor,
    env_cfg: &RuntimeEnvConfig,
    raw_bytes: &[u8],
    envelope_from: Option<&str>,
    envelope_to: Option<&str>,
    trusted_auth_results: Option<&str>,
    is_external_smtp: bool,
    ai_hook: &dyn AiRefineHook,
    now_ms: i64,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<IngestBatchResult, DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_schema(db, &now_iso).await?;
    let settings = get_settings(db, env_cfg, &now_iso, rng).await?;

    let mime = parse_mime_email(raw_bytes);
    let subject = mime.subject.clone();
    let mime_from = extract_pure_email(Some(&mime.from_address));
    let env_from = extract_pure_email(envelope_from);
    let from_addr = if !mime_from.is_empty() {
        mime_from
    } else {
        env_from.clone()
    };
    let to_addr = {
        let env_to = extract_pure_email(envelope_to);
        if !env_to.is_empty() {
            env_to
        } else {
            mime.to_addresses
                .first()
                .map(|a| extract_pure_email(Some(a)))
                .unwrap_or_default()
        }
    };

    let html = mime.html.clone();
    let text = if !mime.text.trim().is_empty() {
        mime.text.clone()
    } else {
        html_to_clean_text(&html)
    };

    let msg_id_header = mime.header_first("message-id").unwrap_or("").to_string();
    let mime_auth_header = mime.header_first("authentication-results").unwrap_or("");
    let external_smtp = is_external_smtp || envelope_from.is_some();

    let auth_header = if external_smtp {
        extract_outermost_auth_results(trusted_auth_results)
    } else if let Some(trusted) = trusted_auth_results.filter(|s| !s.trim().is_empty()) {
        extract_outermost_auth_results(Some(trusted))
    } else if !mime_auth_header.is_empty() {
        extract_outermost_auth_results(Some(mime_auth_header))
    } else {
        String::new()
    };

    let external_event_id = if !msg_id_header.trim().is_empty() {
        msg_id_header.trim().to_string()
    } else {
        let preview_txt: String = text.chars().take(300).collect();
        let h = sha256_hex(&format!("{from_addr}:{subject}:{preview_txt}"));
        format!("mime:{}", &h[..32])
    };

    // 1. Anti-spoofing & domain alignment verification
    static DMARC_FAIL_RE: OnceLock<Regex> = OnceLock::new();
    static DKIM_FAIL_RE: OnceLock<Regex> = OnceLock::new();
    static SPF_FAIL_RE: OnceLock<Regex> = OnceLock::new();
    let explicit_fail = DMARC_FAIL_RE
        .get_or_init(|| Regex::new(r"(?i)\bdmarc=fail\b").unwrap())
        .is_match(&auth_header)
        || (DKIM_FAIL_RE
            .get_or_init(|| Regex::new(r"(?i)dkim=fail").unwrap())
            .is_match(&auth_header)
            && SPF_FAIL_RE
                .get_or_init(|| Regex::new(r"(?i)spf=fail").unwrap())
                .is_match(&auth_header));

    let mime_domain = extract_email_domain(&from_addr);
    let env_domain = extract_email_domain(&env_from);
    let unaligned_external_smtp = external_smtp
        && (auth_header.is_empty()
            || from_addr.is_empty()
            || !is_mime_sender_aligned(&mime_domain, &env_domain, &auth_header));

    if explicit_fail || unaligned_external_smtp {
        let reason = if explicit_fail {
            "Xác thực email thất bại (SPF/DKIM/DMARC fail)".to_string()
        } else {
            let display_from = if from_addr.is_empty() {
                "rỗng"
            } else {
                &from_addr
            };
            format!("Tên miền người gửi ({display_from}) không khớp xác thực SPF/DKIM/DMARC")
        };
        let sender_opt = if !from_addr.is_empty() {
            Some(from_addr.as_str())
        } else if !env_from.is_empty() {
            Some(env_from.as_str())
        } else {
            None
        };
        let to_opt = if to_addr.is_empty() {
            None
        } else {
            Some(to_addr.as_str())
        };
        let payload = build_stored_mail_payload(BuildStoredMailInput {
            from: sender_opt,
            to: Some(&to_addr),
            subject: Some(&subject),
            text: Some(&text),
            message_id: if msg_id_header.is_empty() {
                None
            } else {
                Some(&msg_id_header)
            },
            extra: None,
        });
        let preview_300: String = text.chars().take(300).collect();
        save_inbound_email_snapshot(
            db,
            &external_event_id,
            "rejected_spoof",
            sender_opt,
            to_opt,
            Some(&subject),
            &preview_300,
            &payload,
            Some(&reason),
            &now_iso,
        )
        .await?;
        return Ok(IngestBatchResult {
            outcome: IngestOutcome {
                status: IngestOutcomeStatus::RejectedSpoof,
                message: format!("Từ chối email giả mạo: {reason}"),
                duplicate: false,
                event_id: None,
                transaction: None,
                parsed: None,
                batch_count: None,
                processed_count: None,
                duplicate_count: None,
                results: None,
            },
            pending_dispatches: Vec::new(),
        });
    }

    // 2. Gmail / Email Forwarding confirmation detection
    let confirmation = extract_forward_confirmation(&from_addr, Some(&subject), &text);
    if confirmation.is_confirmation {
        let mut extra = Map::new();
        extra.insert(
            "confirmationCode".to_string(),
            confirmation
                .confirmation_code
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        extra.insert(
            "confirmationLink".to_string(),
            confirmation
                .confirmation_link
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        extra.insert(
            "requestedBy".to_string(),
            confirmation
                .requested_by
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        extra.insert(
            "body".to_string(),
            Value::String(text.chars().take(2000).collect()),
        );
        let payload_json = build_stored_mail_payload(BuildStoredMailInput {
            from: Some(&from_addr),
            to: Some(&to_addr),
            subject: Some(&subject),
            text: Some(&text),
            message_id: if msg_id_header.is_empty() {
                None
            } else {
                Some(&msg_id_header)
            },
            extra: Some(&extra),
        });
        let preview = format!(
            "Mã xác nhận: {}",
            confirmation
                .confirmation_code
                .as_deref()
                .unwrap_or("Xem link trong chi tiết")
        );
        let ev_id = insert_forward_confirmation(
            db,
            &external_event_id,
            &from_addr,
            &to_addr,
            &subject,
            &preview,
            &payload_json,
            &now_iso,
        )
        .await?;
        return Ok(IngestBatchResult {
            outcome: IngestOutcome {
                status: IngestOutcomeStatus::ForwardConfirmation,
                message: "Đã lưu email xác nhận chuyển tiếp Gmail".to_string(),
                duplicate: false,
                event_id: Some(ev_id),
                transaction: None,
                parsed: None,
                batch_count: None,
                processed_count: None,
                duplicate_count: None,
                results: None,
            },
            pending_dispatches: Vec::new(),
        });
    }

    // 3. Optional strict sender whitelist
    if settings.strict_email_whitelist
        && (from_addr.is_empty()
            || !settings
                .allowed_email_senders
                .iter()
                .any(|s| s.eq_ignore_ascii_case(&from_addr)))
    {
        let payload = build_stored_mail_payload(BuildStoredMailInput {
            from: Some(&from_addr),
            to: Some(&to_addr),
            subject: Some(&subject),
            text: Some(&text),
            message_id: if msg_id_header.is_empty() {
                None
            } else {
                Some(&msg_id_header)
            },
            extra: None,
        });
        let preview_300: String = text.chars().take(300).collect();
        save_inbound_email_snapshot(
            db,
            &external_event_id,
            "skipped",
            if from_addr.is_empty() {
                None
            } else {
                Some(from_addr.as_str())
            },
            if to_addr.is_empty() {
                None
            } else {
                Some(to_addr.as_str())
            },
            Some(&subject),
            &preview_300,
            &payload,
            Some("Người gửi không nằm trong danh sách cho phép"),
            &now_iso,
        )
        .await?;
        let display = if from_addr.is_empty() {
            "(rỗng)"
        } else {
            &from_addr
        };
        return Ok(IngestBatchResult {
            outcome: IngestOutcome {
                status: IngestOutcomeStatus::Skipped,
                message: format!("Người gửi {display} không nằm trong whitelist"),
                duplicate: false,
                event_id: None,
                transaction: None,
                parsed: None,
                batch_count: None,
                processed_count: None,
                duplicate_count: None,
                results: None,
            },
            pending_dispatches: Vec::new(),
        });
    }

    // 4. Universal Parser custom rules first, then built-in bank parser + optional AI fallback
    let effective_prefixes = resolve_merged_order_prefixes(db, &settings).await;
    let wall_clock = || db.current_epoch_ms().unwrap_or(now_ms) as f64;
    let email_payload = serde_json::json!({
        "from": &from_addr,
        "to": &to_addr,
        "subject": &subject,
        "text": &text,
        "html": &html,
        "message_id": if msg_id_header.is_empty() { Value::Null } else { Value::String(msg_id_header.clone()) },
    });
    let uni_override = try_universal_rules_override(
        db,
        &email_payload,
        "email",
        Some(&from_addr),
        None,
        &effective_prefixes,
        now_ms,
        &wall_clock,
    )
    .await;

    let mut parsed = if let Some(ref ov) = uni_override {
        if let Some(ref p) = ov.parsed {
            if ov.stop {
                p.clone()
            } else {
                let regex_parsed = parse_bank_email(
                    &from_addr,
                    &subject,
                    Some(&text),
                    Some(&html),
                    Some(&effective_prefixes),
                );
                ai_hook
                    .maybe_refine(
                        &settings,
                        &from_addr,
                        &subject,
                        &text,
                        regex_parsed,
                        &effective_prefixes,
                    )
                    .await
            }
        } else {
            let regex_parsed = parse_bank_email(
                &from_addr,
                &subject,
                Some(&text),
                Some(&html),
                Some(&effective_prefixes),
            );
            ai_hook
                .maybe_refine(
                    &settings,
                    &from_addr,
                    &subject,
                    &text,
                    regex_parsed,
                    &effective_prefixes,
                )
                .await
        }
    } else {
        let regex_parsed = parse_bank_email(
            &from_addr,
            &subject,
            Some(&text),
            Some(&html),
            Some(&effective_prefixes),
        );
        ai_hook
            .maybe_refine(
                &settings,
                &from_addr,
                &subject,
                &text,
                regex_parsed,
                &effective_prefixes,
            )
            .await
    };
    if (!parsed.is_transaction || parsed.amount <= 0)
        && uni_override
            .as_ref()
            .and_then(|o| o.validation_error_fallback.as_ref())
            .is_some()
    {
        if let Some(err) = uni_override
            .as_ref()
            .and_then(|o| o.validation_error_fallback.clone())
        {
            parsed.raw_fields.insert("_validation_error".to_string(), err);
        }
    }

    let preview_detail = parsed
        .description
        .as_deref()
        .map(str::to_string)
        .unwrap_or_else(|| text.chars().take(240).collect());
    let raw_data = build_stored_mail_payload(BuildStoredMailInput {
        from: Some(&from_addr),
        to: Some(&to_addr),
        subject: Some(&subject),
        text: Some(&text),
        message_id: if msg_id_header.is_empty() {
            None
        } else {
            Some(&msg_id_header)
        },
        extra: None,
    });

    let committed = commit_parsed_transaction(
        db,
        InboundChannel::Email,
        &external_event_id,
        &from_addr,
        Some(&to_addr),
        Some(&subject),
        &inbound_preview(Some(&subject), &preview_detail),
        &raw_data,
        parsed,
        &settings,
        env_cfg.allow_local_webhooks,
        now_ms,
    )
    .await?;

    Ok(IngestBatchResult {
        outcome: committed.outcome,
        pending_dispatches: committed.pending_dispatch.into_iter().collect(),
    })
}

pub struct JsonEmailInput<'a> {
    pub from: Option<&'a str>,
    pub to: Option<&'a str>,
    pub subject: Option<&'a str>,
    pub text: Option<&'a str>,
    pub html: Option<&'a str>,
    pub message_id: Option<&'a str>,
}

pub async fn ingest_json_email(
    db: &dyn DbExecutor,
    env_cfg: &RuntimeEnvConfig,
    input: JsonEmailInput<'_>,
    ai_hook: &dyn AiRefineHook,
    now_ms: i64,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<IngestBatchResult, DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_schema(db, &now_iso).await?;
    let settings = get_settings(db, env_cfg, &now_iso, rng).await?;

    let from_addr = extract_pure_email(input.from);
    let to_addr = extract_pure_email(input.to);
    let subject = input.subject.unwrap_or("").to_string();
    let html = input.html.unwrap_or("").to_string();
    let text = match input.text {
        Some(t) if !t.trim().is_empty() => t.to_string(),
        _ => html_to_clean_text(&html),
    };

    let confirmation = extract_forward_confirmation(&from_addr, Some(&subject), &text);
    if confirmation.is_confirmation {
        let key = input
            .message_id
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                let h = sha256_hex(&format!("{from_addr}:{subject}:{text}"));
                format!("confirm:{}", &h[..24])
            });
        let mut extra = Map::new();
        extra.insert(
            "confirmationCode".to_string(),
            confirmation
                .confirmation_code
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        extra.insert(
            "confirmationLink".to_string(),
            confirmation
                .confirmation_link
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        extra.insert(
            "requestedBy".to_string(),
            confirmation
                .requested_by
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        extra.insert(
            "body".to_string(),
            Value::String(text.chars().take(2000).collect()),
        );
        let payload_json = build_stored_mail_payload(BuildStoredMailInput {
            from: Some(&from_addr),
            to: Some(&to_addr),
            subject: Some(&subject),
            text: Some(&text),
            message_id: input.message_id,
            extra: Some(&extra),
        });
        let preview = format!(
            "Mã xác nhận: {}",
            confirmation.confirmation_code.as_deref().unwrap_or("")
        );
        let ev_id = insert_forward_confirmation(
            db,
            &key,
            &from_addr,
            &to_addr,
            &subject,
            &preview,
            &payload_json,
            &now_iso,
        )
        .await?;
        return Ok(IngestBatchResult {
            outcome: IngestOutcome {
                status: IngestOutcomeStatus::ForwardConfirmation,
                message: "Đã lưu email xác nhận chuyển tiếp".to_string(),
                duplicate: false,
                event_id: Some(ev_id),
                transaction: None,
                parsed: None,
                batch_count: None,
                processed_count: None,
                duplicate_count: None,
                results: None,
            },
            pending_dispatches: Vec::new(),
        });
    }

    if settings.strict_email_whitelist
        && (from_addr.is_empty()
            || !settings
                .allowed_email_senders
                .iter()
                .any(|s| s.eq_ignore_ascii_case(&from_addr)))
    {
        let key = input
            .message_id
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                let txt_500: String = text.chars().take(500).collect();
                let h = sha256_hex(&format!("{from_addr}:{subject}:{txt_500}"));
                format!("skip:{}", &h[..24])
            });
        let payload = build_stored_mail_payload(BuildStoredMailInput {
            from: Some(&from_addr),
            to: Some(&to_addr),
            subject: Some(&subject),
            text: Some(&text),
            message_id: input.message_id,
            extra: None,
        });
        let preview_300: String = text.chars().take(300).collect();
        save_inbound_email_snapshot(
            db,
            &key,
            "skipped",
            if from_addr.is_empty() {
                None
            } else {
                Some(from_addr.as_str())
            },
            if to_addr.is_empty() {
                None
            } else {
                Some(to_addr.as_str())
            },
            Some(&subject),
            &preview_300,
            &payload,
            Some("Người gửi không nằm trong danh sách cho phép"),
            &now_iso,
        )
        .await?;
        let display = if from_addr.is_empty() {
            "(rỗng)"
        } else {
            &from_addr
        };
        return Ok(IngestBatchResult {
            outcome: IngestOutcome {
                status: IngestOutcomeStatus::Skipped,
                message: format!("Người gửi {display} không nằm trong whitelist"),
                duplicate: false,
                event_id: None,
                transaction: None,
                parsed: None,
                batch_count: None,
                processed_count: None,
                duplicate_count: None,
                results: None,
            },
            pending_dispatches: Vec::new(),
        });
    }

    let effective_prefixes = resolve_merged_order_prefixes(db, &settings).await;
    let wall_clock = || db.current_epoch_ms().unwrap_or(now_ms) as f64;
    let json_email_payload = serde_json::json!({
        "from": &from_addr,
        "to": &to_addr,
        "subject": &subject,
        "text": &text,
        "html": &html,
        "message_id": input.message_id,
    });
    let uni_override = try_universal_rules_override(
        db,
        &json_email_payload,
        "email",
        Some(&from_addr),
        None,
        &effective_prefixes,
        now_ms,
        &wall_clock,
    )
    .await;

    let mut parsed = if let Some(p) = uni_override.as_ref().filter(|o| o.stop).and_then(|o| o.parsed.clone()) {
        p
    } else {
        let regex_parsed = parse_bank_email(
            &from_addr,
            &subject,
            Some(&text),
            Some(&html),
            Some(&effective_prefixes),
        );
        ai_hook
            .maybe_refine(
                &settings,
                &from_addr,
                &subject,
                &text,
                regex_parsed,
                &effective_prefixes,
            )
            .await
    };
    if (!parsed.is_transaction || parsed.amount <= 0)
        && uni_override
            .as_ref()
            .and_then(|o| o.validation_error_fallback.as_ref())
            .is_some()
    {
        if let Some(err) = uni_override
            .as_ref()
            .and_then(|o| o.validation_error_fallback.clone())
        {
            parsed.raw_fields.insert("_validation_error".to_string(), err);
        }
    }

    let preview_detail = parsed
        .description
        .as_deref()
        .map(str::to_string)
        .unwrap_or_else(|| text.chars().take(240).collect());
    let raw_data = build_stored_mail_payload(BuildStoredMailInput {
        from: Some(&from_addr),
        to: Some(&to_addr),
        subject: Some(&subject),
        text: Some(&text),
        message_id: input.message_id,
        extra: None,
    });

    let committed = commit_parsed_transaction(
        db,
        InboundChannel::Email,
        input.message_id.unwrap_or(""),
        &from_addr,
        Some(&to_addr),
        Some(&subject),
        &inbound_preview(Some(&subject), &preview_detail),
        &raw_data,
        parsed,
        &settings,
        env_cfg.allow_local_webhooks,
        now_ms,
    )
    .await?;

    Ok(IngestBatchResult {
        outcome: committed.outcome,
        pending_dispatches: committed.pending_dispatch.into_iter().collect(),
    })
}

pub async fn ingest_webhook_json(
    db: &dyn DbExecutor,
    env_cfg: &RuntimeEnvConfig,
    raw_body: &str,
    raw_map: &Map<String, Value>,
    ai_hook: &dyn AiRefineHook,
    now_ms: i64,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<IngestBatchResult, DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    let body = unwrap_nested_notification_json(raw_map);
    ensure_schema(db, &now_iso).await?;
    let settings = get_settings(db, env_cfg, &now_iso, rng).await?;

    let is_free_text = !body.contains_key("transaction")
        && !body.contains_key("transferAmount")
        && !body.contains_key("gateway")
        && !body.contains_key("amount");

    if is_free_text {
        let free_text = value_as_nonempty_str(body.get("message"))
            .or_else(|| value_as_nonempty_str(body.get("text")))
            .or_else(|| value_as_nonempty_str(body.get("body")))
            .or_else(|| value_as_nonempty_str(body.get("content")))
            .or_else(|| value_as_nonempty_str(body.get("description")))
            .unwrap_or_default();
        let segments = split_notification_batch(&free_text);
        if segments.len() > 1 {
            let title_hint = value_as_nonempty_str(body.get("title"))
                .or_else(|| value_as_nonempty_str(body.get("subject")))
                .unwrap_or_default();
            let sender = value_as_nonempty_str(body.get("sender"))
                .or_else(|| value_as_nonempty_str(body.get("appName")))
                .or_else(|| value_as_nonempty_str(body.get("app_name")))
                .or_else(|| value_as_nonempty_str(body.get("bank")))
                .or_else(|| value_as_nonempty_str(body.get("bank_code")))
                .or_else(|| value_as_nonempty_str(body.get("bank_name")))
                .or_else(|| value_as_nonempty_str(body.get("from")))
                .or_else(|| {
                    if title_hint.is_empty() {
                        None
                    } else {
                        Some(title_hint.clone())
                    }
                })
                .unwrap_or_else(|| "Webhook".to_string());
            let base_event_id = value_as_nonempty_str(body.get("event_id"))
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let effective_prefixes = resolve_merged_order_prefixes(db, &settings).await;
            let mut outcomes = Vec::with_capacity(segments.len());
            let mut pending_dispatches = Vec::new();

            for (i, seg) in segments.iter().enumerate() {
                let seg_regex = parse_bank_notification(
                    &sender,
                    if title_hint.is_empty() {
                        None
                    } else {
                        Some(&title_hint)
                    },
                    seg,
                    Some(&effective_prefixes),
                );
                let seg_parsed = ai_hook
                    .maybe_refine(
                        &settings,
                        &sender,
                        &title_hint,
                        seg,
                        seg_regex,
                        &effective_prefixes,
                    )
                    .await;
                let item_ev_id = if base_event_id.is_empty() {
                    String::new()
                } else {
                    format!("{base_event_id}:{i}")
                };
                let item_sender = if seg_parsed.bank_code != "OTHER" {
                    seg_parsed.bank_name.clone()
                } else {
                    sender.clone()
                };
                let preview: String = seg.chars().take(300).collect();
                let res = commit_parsed_transaction(
                    db,
                    InboundChannel::Webhook,
                    &item_ev_id,
                    &item_sender,
                    None,
                    if title_hint.is_empty() {
                        None
                    } else {
                        Some(title_hint.as_str())
                    },
                    &preview,
                    seg,
                    seg_parsed,
                    &settings,
                    env_cfg.allow_local_webhooks,
                    now_ms,
                )
                .await?;
                if let Some(pd) = res.pending_dispatch {
                    pending_dispatches.push(pd);
                }
                outcomes.push(res.outcome);
            }

            let processed_count = outcomes
                .iter()
                .filter(|o| o.status == IngestOutcomeStatus::Processed)
                .count();
            let duplicate_count = outcomes
                .iter()
                .filter(|o| o.status == IngestOutcomeStatus::Duplicate)
                .count();
            let primary = outcomes
                .iter()
                .find(|o| o.status == IngestOutcomeStatus::Processed)
                .or_else(|| {
                    outcomes
                        .iter()
                        .find(|o| o.status == IngestOutcomeStatus::Duplicate)
                })
                .or_else(|| outcomes.first())
                .cloned();
            let overall_status = if processed_count > 0 {
                IngestOutcomeStatus::Processed
            } else if duplicate_count > 0 {
                IngestOutcomeStatus::Duplicate
            } else {
                IngestOutcomeStatus::Skipped
            };

            return Ok(IngestBatchResult {
                outcome: IngestOutcome {
                    status: overall_status,
                    message: format!(
                        "Đã xử lý cụm {} thông báo ({processed_count} mới, {duplicate_count} trùng lặp)",
                        outcomes.len()
                    ),
                    duplicate: processed_count == 0 && duplicate_count > 0,
                    event_id: primary.as_ref().and_then(|p| p.event_id),
                    transaction: primary.as_ref().and_then(|p| p.transaction.clone()),
                    parsed: primary.and_then(|p| p.parsed),
                    batch_count: Some(outcomes.len()),
                    processed_count: Some(processed_count),
                    duplicate_count: Some(duplicate_count),
                    results: Some(outcomes),
                },
                pending_dispatches,
            });
        }
    }

    let effective_prefixes = resolve_merged_order_prefixes(db, &settings).await;
    let wall_clock = || db.current_epoch_ms().unwrap_or(now_ms) as f64;
    let body_val = Value::Object(body.clone());
    let explicit_src = value_as_nonempty_str(body.get("source")).unwrap_or_else(|| "webhook".to_string());
    let explicit_sender = value_as_nonempty_str(body.get("sender"))
        .or_else(|| value_as_nonempty_str(body.get("from")))
        .unwrap_or_default();
    let uni_override = try_universal_rules_override(
        db,
        &body_val,
        &explicit_src,
        Some(&explicit_sender),
        None,
        &effective_prefixes,
        now_ms,
        &wall_clock,
    )
    .await;

    let env = parse_webhook_payload(&body, &effective_prefixes);
    let mut parsed = if let Some(p) = uni_override.as_ref().filter(|o| o.stop).and_then(|o| o.parsed.clone()) {
        p
    } else if is_free_text {
        let free_text = value_as_nonempty_str(body.get("message"))
            .or_else(|| value_as_nonempty_str(body.get("text")))
            .or_else(|| value_as_nonempty_str(body.get("body")))
            .or_else(|| value_as_nonempty_str(body.get("content")))
            .or_else(|| value_as_nonempty_str(body.get("description")))
            .unwrap_or_default();
        ai_hook
            .maybe_refine(
                &settings,
                &env.sender,
                env.subject.as_deref().unwrap_or(""),
                &free_text,
                env.parsed,
                &effective_prefixes,
            )
            .await
    } else {
        env.parsed
    };
    if (!parsed.is_transaction || parsed.amount <= 0)
        && uni_override
            .as_ref()
            .and_then(|o| o.validation_error_fallback.as_ref())
            .is_some()
    {
        if let Some(err) = uni_override
            .as_ref()
            .and_then(|o| o.validation_error_fallback.clone())
        {
            parsed.raw_fields.insert("_validation_error".to_string(), err);
        }
    }

    let committed = commit_parsed_transaction(
        db,
        InboundChannel::Webhook,
        &env.event_key,
        &env.sender,
        env.recipient.as_deref(),
        env.subject.as_deref(),
        &env.preview,
        raw_body,
        parsed,
        &settings,
        env_cfg.allow_local_webhooks,
        now_ms,
    )
    .await?;

    let mut outcome = committed.outcome;
    outcome.batch_count = Some(1);
    outcome.processed_count = Some(if outcome.status == IngestOutcomeStatus::Processed {
        1
    } else {
        0
    });
    outcome.duplicate_count = Some(if outcome.status == IngestOutcomeStatus::Duplicate {
        1
    } else {
        0
    });

    Ok(IngestBatchResult {
        outcome,
        pending_dispatches: committed.pending_dispatch.into_iter().collect(),
    })
}

pub struct UniversalRuleOverride {
    pub parsed: Option<ParsedTransactionResult>,
    pub validation_error_fallback: Option<String>,
    pub stop: bool,
}

#[allow(clippy::too_many_arguments)]
pub async fn try_universal_rules_override(
    db: &dyn DbExecutor,
    payload: &Value,
    source: &str,
    sender: Option<&str>,
    owner_id: Option<&str>,
    custom_prefixes: &[String],
    now_ms: i64,
    wall_clock: &dyn Fn() -> f64,
) -> Option<UniversalRuleOverride> {
    let now_iso = epoch_ms_to_iso(now_ms);
    let mut cfg = get_universal_parser_config(db, &now_iso, now_ms).await.ok()?;
    let target_owner = sanitize_owner_id(owner_id);
    if !cfg
        .rules
        .iter()
        .any(|r| r.enabled && sanitize_owner_id(Some(&r.owner_id)) == target_owner)
    {
        return None;
    }

    let allow_builtin = cfg.builtin_fallback_enabled;
    cfg.builtin_fallback_enabled = false;
    cfg.saved_samples.clear();

    let res = run_universal_parser_engine(
        payload,
        Some(source),
        sender,
        Some(&target_owner),
        &cfg,
        None,
        custom_prefixes,
        wall_clock,
    );

    if res.matched && !res.used_builtin_fallback && res.validation.valid {
        return Some(UniversalRuleOverride {
            parsed: Some(universal_to_legacy_parsed(&res, custom_prefixes)),
            validation_error_fallback: None,
            stop: true,
        });
    }

    if let Some(failed_trace) = res.rule_traces.iter().find(|t| t.matched && !t.valid) {
        let err_msg = if failed_trace.validation_errors.is_empty() {
            "Dữ liệu trích xuất không hợp lệ".to_string()
        } else {
            failed_trace.validation_errors.join("; ")
        };
        if !allow_builtin {
            let mut legacy = universal_to_legacy_parsed(&res, custom_prefixes);
            legacy.is_transaction = false;
            legacy.amount = 0;
            legacy.raw_fields.insert("_validation_error".to_string(), err_msg);
            return Some(UniversalRuleOverride {
                parsed: Some(legacy),
                validation_error_fallback: None,
                stop: true,
            });
        }
        return Some(UniversalRuleOverride {
            parsed: None,
            validation_error_fallback: Some(err_msg),
            stop: false,
        });
    }

    None
}

pub struct UniversalIngestBatchResult {
    pub outcome: IngestOutcome,
    pub universal: UniversalParserEngineResult,
    pub pending_dispatches: Vec<PendingTxDispatch>,
}

#[allow(clippy::too_many_arguments)]
pub async fn ingest_universal_payload(
    db: &dyn DbExecutor,
    env_cfg: &RuntimeEnvConfig,
    raw_body: &str,
    payload: &Value,
    explicit_source: Option<&str>,
    explicit_sender: Option<&str>,
    owner_id: Option<&str>,
    draft_rule: Option<&UniversalParserRule>,
    override_config: Option<&UniversalParserConfig>,
    now_ms: i64,
    wall_clock: &dyn Fn() -> f64,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<UniversalIngestBatchResult, DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_schema(db, &now_iso).await?;
    let settings = get_settings(db, env_cfg, &now_iso, rng).await?;
    let effective_prefixes = resolve_merged_order_prefixes(db, &settings).await;
    let cfg = match override_config {
        Some(c) => c.clone(),
        None => get_universal_parser_config(db, &now_iso, now_ms).await?,
    };
    let envelope = adapt_input_source(payload, explicit_source, explicit_sender);
    let engine_res = run_universal_parser_engine(
        payload,
        Some(&envelope.source),
        Some(&envelope.sender),
        owner_id,
        &cfg,
        draft_rule,
        &effective_prefixes,
        wall_clock,
    );

    let mut legacy_parsed = universal_to_legacy_parsed(&engine_res, &effective_prefixes);
    if !engine_res.validation.valid || legacy_parsed.amount <= 0 {
        let mut errs: Vec<String> = Vec::new();
        for f in &engine_res.validation.missing_fields {
            errs.push(format!("Thiếu {f}"));
        }
        for f in &engine_res.validation.invalid_fields {
            errs.push(format!("Không hợp lệ {f}"));
        }
        errs.extend(engine_res.validation.warnings.iter().cloned());
        legacy_parsed.is_transaction = false;
        legacy_parsed.amount = 0;
        if !errs.is_empty() {
            let joined: String = errs.join("; ").chars().take(400).collect();
            legacy_parsed
                .raw_fields
                .insert("_validation_error".to_string(), joined);
        }
    }

    let channel = sanitize_source_name(Some(&envelope.source));
    let preview_detail = legacy_parsed
        .description
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| envelope.normalized_text.chars().take(240).collect());
    let subject_opt = (!envelope.subject.is_empty()).then_some(envelope.subject.as_str());
    let preview = inbound_preview(subject_opt, &preview_detail);

    let committed = commit_parsed_transaction_with_source(
        db,
        &channel,
        &envelope.external_event_id,
        &envelope.sender,
        None,
        subject_opt,
        &preview,
        raw_body,
        legacy_parsed,
        &settings,
        env_cfg.allow_local_webhooks,
        now_ms,
    )
    .await?;

    Ok(UniversalIngestBatchResult {
        outcome: committed.outcome,
        universal: engine_res,
        pending_dispatches: committed.pending_dispatch.into_iter().collect(),
    })
}

/// Convenience helper for inline execution (tests and `#[event(email)]`): dispatches webhooks
/// synchronously and refreshes `outcome.transaction` from DB with its deliveries.
pub async fn dispatch_pending_inline(
    db: &dyn DbExecutor,
    transport: &dyn WebhookHttpTransport,
    telegram: &dyn TelegramTransport,
    batch: &mut IngestBatchResult,
    now_ms_fn: &dyn Fn() -> i64,
) -> Result<(), DbError> {
    let mut last_tx_id: Option<i64> = None;
    for pd in &batch.pending_dispatches {
        let _ = dispatch_webhooks_for_transaction(
            db,
            transport,
            telegram,
            &pd.tx,
            &pd.settings,
            pd.allow_local,
            now_ms_fn,
        )
        .await?;
        last_tx_id = Some(pd.tx.id);
    }
    if let Some(tx_id) = last_tx_id {
        let now_iso = epoch_ms_to_iso(now_ms_fn());
        if let Some(refreshed) = get_transaction_detail(db, tx_id, &now_iso).await? {
            if batch.outcome.batch_count.unwrap_or(1) == 1 {
                batch.outcome.transaction = Some(refreshed);
            }
        }
    }
    Ok(())
}

/// Reads `tx_global_stats` row directly (O(1) stats check).
pub async fn get_tx_global_stats(db: &dyn DbExecutor) -> Result<Option<(i64, i64, i64)>, DbError> {
    let row = db
        .query_one(
            "SELECT total_count, wh_success_count, wh_failed_count FROM tx_global_stats WHERE id = 1",
            &[],
        )
        .await?;
    Ok(row.map(|r| {
        (
            row_opt_i64(&r, "total_count").unwrap_or(0),
            row_opt_i64(&r, "wh_success_count").unwrap_or(0),
            row_opt_i64(&r, "wh_failed_count").unwrap_or(0),
        )
    }))
}
