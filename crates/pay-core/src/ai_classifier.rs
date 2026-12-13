use crate::banks::find_bank;
use crate::openai_compat::redact_key_from_text;
use crate::parser::filters::fold_vietnamese;
use crate::parser::{extract_order_id, is_explicit_non_transaction_notice};
use crate::types::{AppSettings, ParsedTransactionResult, ParserAiStatus, TransactionDirection};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::OnceLock;

pub const DEFAULT_AI_MODEL: &str = "@cf/meta/llama-3.2-3b-instruct";

pub const RECOMMENDED_WORKERS_AI_MODELS: &[&str] = &[
    DEFAULT_AI_MODEL,
    "@cf/meta/llama-3.1-8b-instruct-fp8",
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/qwen/qwen2.5-coder-32b-instruct",
    "@cf/google/gemma-3-12b-it",
];

pub fn build_parser_ai_status(
    ai_bound: bool,
    ai_runtime_available: bool,
    settings: &AppSettings,
) -> ParserAiStatus {
    ParserAiStatus {
        ai_bound,
        ai_runtime_available,
        ai_fallback_enabled: settings.ai_fallback_enabled,
        ai_provider: settings.ai_provider,
        ai_model: settings.ai_model.clone(),
        ai_custom_text_model: settings.ai_custom_text_model.clone(),
        ai_workers_fallback: settings.ai_workers_fallback,
    }
}

pub fn format_raw_ai_output(raw_str: &str, api_key: Option<&str>, max_len: usize) -> String {
    redact_key_from_text(raw_str, api_key)
        .chars()
        .take(max_len)
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiClassifierProviderUsed {
    OpenaiCompatible,
    WorkersAi,
    WorkersAiFallback,
    None,
}

impl AiClassifierProviderUsed {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenaiCompatible => "openai_compatible",
            Self::WorkersAi => "workers_ai",
            Self::WorkersAiFallback => "workers_ai_fallback",
            Self::None => "none",
        }
    }
}

/// A payer's completed Agribank merchant receipt is not a credit alert.
pub fn is_confirmed_agribank_payment(parsed: &ParsedTransactionResult, text: &str) -> bool {
    if !parsed.is_transaction
        || parsed.amount <= 0
        || parsed.transaction_type != TransactionDirection::Debit
        || !matches!(parsed.bank_code.as_str(), "VBA" | "AGRIBANK")
    {
        return false;
    }
    let folded = fold_vietnamese(text);
    let normalized = folded.split_whitespace().collect::<Vec<_>>().join(" ");
    static AGRIBANK_PAYMENT_RE: OnceLock<Regex> = OnceLock::new();
    AGRIBANK_PAYMENT_RE.get_or_init(|| {
        Regex::new(r"\bquy khach (?:da|vua) thanh toan thanh cong(?: so tien)? [0-9][0-9.,]{0,19}\s*(?:vnd|d) cho\b").unwrap()
    }).is_match(&normalized)
}

pub fn should_invoke_ai_fallback(
    regex_result: &ParsedTransactionResult,
    subject: &str,
    text: &str,
) -> bool {
    let clean_text = text.trim();
    if clean_text.is_empty() {
        return false;
    }
    if is_explicit_non_transaction_notice(subject, clean_text)
        || is_confirmed_agribank_payment(regex_result, clean_text)
    {
        return false;
    }

    static SIGNED_NUM_RE: OnceLock<Regex> = OnceLock::new();
    static COMPLETED_VERB_AMT_RE: OnceLock<Regex> = OnceLock::new();
    let signed_re = SIGNED_NUM_RE.get_or_init(|| Regex::new(r"[+-]\s*[0-9]").unwrap());
    let verb_re = COMPLETED_VERB_AMT_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:(?:vừa|vua|đã|da)\s+nhận(?:\s+được|\s+duoc)?|nhận\s+tiền\s+thành\s+công|nhan\s+tien\s+thanh\s+cong|thanh\s+toán\s+thành\s+công|thanh\s+toan\s+thanh\s+cong|chuyển\s+tiền\s+thành\s+công|chuyen\s+tien\s+thanh\s+cong|giao\s+dịch\s+thành\s+công|giao\s+dich\s+thanh\s+cong)\s*:?\s*[+-]?\s*[0-9]",
        )
        .unwrap()
    });

    let has_structural_anchor = regex_result.balance_after.is_some()
        || signed_re.is_match(clean_text)
        || (regex_result.bank_code != "OTHER"
            && (regex_result.account_number.is_some()
                || regex_result.reference_code.is_some()
                || verb_re.is_match(clean_text)));

    if regex_result.is_transaction && has_structural_anchor {
        return false;
    }
    if regex_result.is_transaction {
        return true;
    }

    static CURRENCY_UNIT_RE: OnceLock<Regex> = OnceLock::new();
    static PAYMENT_CUE_RE: OnceLock<Regex> = OnceLock::new();
    let cur_re = CURRENCY_UNIT_RE.get_or_init(|| {
        Regex::new(r"(?i)\d[\d.,]*\s*(?:vnđ|vnd|k|nghìn|nghin|ngàn|triệu|trieu|tr|đ|₫|d)").unwrap()
    });
    let has_currency_cue = cur_re.find_iter(clean_text).any(|m| {
        let next = clean_text[m.end()..].chars().next();
        next.is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_')
    });
    if has_currency_cue {
        return true;
    }

    let pay_re = PAYMENT_CUE_RE.get_or_init(|| {
        Regex::new(
            r"(?i)\b(?:vnd|vnđ)\s*[0-9]|[+-]\s*[0-9]{1,3}(?:[.,][0-9]{3})+|nhận|nhan|chuyển|chuyen|thanh toán|thanh toan|nạp|nap|rút|rut|tiền|tien|số dư|so du|biến động|bien dong|thu hộ|thu ho|giao dịch|giao dich|balance|credit|debit|transfer|payment|received",
        )
        .unwrap()
    });
    static BANK_CUE_RE: OnceLock<Regex> = OnceLock::new();
    pay_re.is_match(clean_text)
        || (clean_text.bytes().any(|b| b.is_ascii_digit())
            && BANK_CUE_RE
                .get_or_init(|| {
                    Regex::new(r"(?i)tài khoản|tai khoan|\btk\s*[0-9]|\b(?:ck|momo|zalopay|vnpay|vietcombank|vcb|techcombank|tcb|mbbank|mb|acb|bidv|vietinbank|tpbank|vpbank|sacombank|vib|hdbank|msb|ocb|seabank|cake|timo|hsbc)\b").unwrap()
                })
                .is_match(clean_text))
}

pub fn build_classifier_prompts(sender: &str, subject: &str, text: &str) -> (String, String) {
    let system_prompt = [
        "You are a strict Vietnamese banking & e-wallet notification classifier (including iOS/iPhone Lock Screen & Shortcuts push notifications, SMS, and Email).",
        "Decide whether a notification represents an ACTUAL COMPLETED balance change (money received or money spent/transferred).",
        "Return ONLY a JSON object with keys:",
        r#"{"is_transaction":boolean,"transaction_type":"credit"|"debit","amount":number,"bank_code":string|null,"bank_name":string|null,"account_number":string|null,"order_id":string|null,"reference_code":string|null,"sender_name":string|null,"description":string|null,"reason":string}"#,
        "Rules:",
        "- Mark is_transaction=false for bill-due reminders (hóa đơn đến kỳ, chưa thanh toán, chạm để thanh toán), payment requests (yêu cầu chuyển tiền), promos/cashback/card ads (tặng quà, hoàn X% tối đa ...đ/tháng, hoàn tiền lên đến, ưu đãi, xài/mở thẻ Visa Debit nhận ưu đãi, khám phá ngay), OTP, or failed/cancelled transactions.",
        r#"- Only mark is_transaction=true when money actually entered ("credit") or left ("debit") an account/wallet."#,
        r#"- Extract VietQR/Napas reference codes (e.g. FT..., SO GD, Ma tham chieu, Ref) into "reference_code" and merchant order codes (e.g. DH1024, ORD..., PAY...) into "order_id"."#,
        r#"- "amount" must be a positive integer in VND (no dots/commas)."#,
    ]
    .join("\n");

    let clean_sender = if sender.trim().is_empty() {
        "Unknown"
    } else {
        sender
    };
    let head_text: String = text.chars().take(1400).collect();
    let mut lines = vec![format!("Sender: {clean_sender}")];
    if !subject.is_empty() {
        lines.push(format!("Subject: {subject}"));
    }
    lines.push(format!("Message: {head_text}"));
    (system_prompt, lines.join("\n"))
}

pub struct AppliedClassifierOutput {
    pub result: ParsedTransactionResult,
    pub used_ai: bool,
    pub ai_reason: Option<String>,
}

fn opt_non_empty_str(map: &Map<String, Value>, key: &str) -> Option<String> {
    map.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn parse_ai_amount(raw: Option<&Value>) -> i64 {
    let amount = match raw {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => {
            static SHORTHAND: OnceLock<Regex> = OnceLock::new();
            let pattern = SHORTHAND.get_or_init(|| {
                Regex::new(r"^([+-]?[0-9]+(?:[.,][0-9]+)?)\s*(k|nghin|nghìn|ngàn|tr|trieu|triệu)$")
                    .unwrap()
            });
            let text = s.trim();
            if let Some(caps) = pattern.captures(&text.to_lowercase()) {
                let multiplier = if caps[2].starts_with("tr") {
                    1_000_000.0
                } else {
                    1_000.0
                };
                caps[1]
                    .replace(',', ".")
                    .parse::<f64>()
                    .ok()
                    .map(|n| n * multiplier)
            } else {
                text.parse::<f64>().ok()
            }
        }
        _ => None,
    };
    let rounded = amount.unwrap_or_default().round();
    // Keep ledger amounts exactly representable by both JSON clients and the worker.
    if (1.0..=9_007_199_254_740_991.0).contains(&rounded) {
        rounded as i64
    } else {
        0
    }
}

pub fn apply_classified_payload(
    data: &Map<String, Value>,
    text: &str,
    custom_prefixes: &[String],
    fallback: &ParsedTransactionResult,
) -> Option<AppliedClassifierOutput> {
    if is_confirmed_agribank_payment(fallback, text) {
        return Some(AppliedClassifierOutput {
            result: fallback.clone(),
            used_ai: false,
            ai_reason: Some("Mẫu Agribank báo đã thanh toán: tiền ra.".into()),
        });
    }
    let is_tx = data.get("is_transaction")?.as_bool()?;
    let ai_reason = data
        .get("reason")
        .and_then(|v| v.as_str())
        .map(|s| s.chars().take(180).collect::<String>());

    if !is_tx {
        let mut res = fallback.clone();
        res.is_transaction = false;
        res.amount = 0;
        res.order_id = None;
        return Some(AppliedClassifierOutput {
            result: res,
            used_ai: true,
            ai_reason,
        });
    }

    let numeric_amt = parse_ai_amount(data.get("amount"));
    if numeric_amt == 0 {
        let mut res = fallback.clone();
        res.is_transaction = false;
        res.amount = 0;
        return Some(AppliedClassifierOutput {
            result: res,
            used_ai: true,
            ai_reason,
        });
    }

    let direction = match data.get("transaction_type").and_then(|v| v.as_str()) {
        Some("debit") => TransactionDirection::Debit,
        Some("credit") => TransactionDirection::Credit,
        _ => {
            // Do not promote missing or invalid model direction to money in.
            return Some(AppliedClassifierOutput {
                result: fallback.clone(),
                used_ai: false,
                ai_reason: Some("AI chưa xác định được chiều giao dịch.".into()),
            });
        }
    };

    let raw_bank_code = opt_non_empty_str(data, "bank_code");
    let raw_bank_name = opt_non_empty_str(data, "bank_name");
    let bank_hint = raw_bank_code
        .as_deref()
        .or(raw_bank_name.as_deref())
        .unwrap_or(&fallback.bank_code);
    let bank = find_bank(Some(bank_hint));

    let desc = opt_non_empty_str(data, "description")
        .or_else(|| fallback.description.clone())
        .unwrap_or_else(|| {
            text.split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(240)
                .collect()
        });

    let raw_order_id = opt_non_empty_str(data, "order_id");
    let order_probe = if desc.is_empty() { text } else { desc.as_str() };
    let resolved_order_id =
        extract_order_id(Some(order_probe), custom_prefixes, raw_order_id.as_deref())
            .or_else(|| fallback.order_id.clone());

    let mut res = fallback.clone();
    res.is_transaction = true;
    res.amount = numeric_amt;
    res.transaction_type = direction;
    res.bank_code = bank
        .map(|b| b.code.to_string())
        .or_else(|| raw_bank_code.map(|c| c.to_uppercase()))
        .unwrap_or_else(|| fallback.bank_code.clone());
    res.bank_name = bank
        .map(|b| b.short_name.to_string())
        .or(raw_bank_name)
        .unwrap_or_else(|| fallback.bank_name.clone());
    res.account_number =
        opt_non_empty_str(data, "account_number").or_else(|| fallback.account_number.clone());
    res.sender_name =
        opt_non_empty_str(data, "sender_name").or_else(|| fallback.sender_name.clone());
    res.reference_code =
        opt_non_empty_str(data, "reference_code").or_else(|| fallback.reference_code.clone());
    res.order_id = resolved_order_id;
    res.description = Some(desc);

    Some(AppliedClassifierOutput {
        result: res,
        used_ai: true,
        ai_reason,
    })
}
