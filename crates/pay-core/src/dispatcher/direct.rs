//! Native provider contracts. Queue rows store only an unsigned body plus a
//! destination fingerprint. The LadiPage URL is supplied by the Worker only.
use super::{
    bank_fields_match, format_vietnam_sql_datetime, WebhookHttpTransport, MAX_RESPONSE_BYTES,
};
use crate::crypto::{hmac_sha256_hex, sha256_hex};
use crate::db::{DbError, DbExecutor, DbValue};
use crate::ssrf::assert_allowed_webhook_url;
use crate::types::{
    TransactionDirection, TransactionRecord, WebhookAuthType, WebhookDeliveryRecord,
    WebhookFilterType, WebhookPayloadFormat, WebhookRule,
};
use crate::vietqr::format_vnd;
use base64::{engine::general_purpose::STANDARD, Engine};
use regex_lite::Regex;
use serde_json::{json, Map, Value};
use std::sync::OnceLock;

impl WebhookPayloadFormat {
    pub fn is_direct(self) -> bool {
        matches!(self, Self::Lark | Self::LadiPage)
    }

    pub(crate) fn as_webhook_str(self) -> &'static str {
        match self {
            Self::Lark => "lark",
            Self::LadiPage => "ladipage",
            Self::Custom => "custom",
            Self::Standard => "standard",
            Self::Sepay => "sepay",
        }
    }
}

pub fn redact_endpoint(rule: &mut WebhookRule) {
    rule.url = match rule.payload_format {
        WebhookPayloadFormat::Lark => "open.larksuite.com/…".into(),
        WebhookPayloadFormat::LadiPage => "LadiPage Ecom Store".into(),
        _ => return,
    };
    if rule.secret_key.is_some() {
        rule.secret_key = Some("••••••••".into());
    }
}

pub(crate) struct DirectConfig<'a> {
    pub format: &'a str,
    pub url: &'a str,
    pub method: &'a str,
    pub auth: &'a str,
    pub secret: Option<&'a str>,
    pub extra: bool,
    pub template: Option<&'a str>,
    pub banks: &'a [String],
    pub account: Option<&'a str>,
    pub credit_only: bool,
    pub prefixes: &'a [String],
}

impl DirectConfig<'_> {
    pub fn validate(self) -> Result<(), String> {
        if !matches!(self.format, "lark" | "ladipage") {
            return Ok(());
        }
        if self.method != "POST" || self.extra {
            return Err("Chỉ dùng HTTPS, POST và không thêm header cho dịch vụ này.".into());
        }
        let account = self.account.unwrap_or("").trim();
        if self.banks.len() != 1
            || !(2..=20).contains(&self.banks[0].len())
            || !self.banks[0]
                .bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            || !(6..=19).contains(&account.len())
            || !account.bytes().all(|c| c.is_ascii_digit())
        {
            return Err(
                "Chọn đúng một ngân hàng và nhập đầy đủ số tài khoản (6–19 chữ số).".into(),
            );
        }
        let has_secret = self.secret.is_some_and(|s| !s.trim().is_empty());
        if self.format == "lark" {
            static BOT: OnceLock<Regex> = OnceLock::new();
            let pattern = BOT.get_or_init(|| {
                Regex::new(
                    r"^https://open\.larksuite\.com/open-apis/bot/v2/hook/[A-Za-z0-9_-]{8,128}$",
                )
                .unwrap()
            });
            if !pattern.is_match(self.url) {
                return Err("Cần URL Webhook của Custom Bot tại open.larksuite.com.".into());
            }
            if !matches!((self.auth, has_secret), ("none", false) | ("hmac", true))
                || !matches!(self.template, None | Some("summary_balance"))
            {
                return Err("Chọn không ký hoặc nhập khóa xác minh chữ ký của Lark.".into());
            }
        } else {
            let valid_pin = self.url.strip_prefix("ladipage:").is_some_and(|p| {
                p == "disabled"
                    || (p.len() == 64
                        && p.bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
            });
            let prefix = self.prefixes.first().map(String::as_str).unwrap_or("");
            if !valid_pin
                || self.auth != "none"
                || has_secret
                || self.template.is_some()
                || !self.credit_only
                || self.prefixes.len() != 1
                || !(2..=16).contains(&prefix.len())
                || !prefix.as_bytes()[0].is_ascii_uppercase()
                || !prefix
                    .bytes()
                    .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
            {
                return Err(
                    "LadiPage chỉ nhận tiền vào và cần một tiền tố mã đơn (VD: LDP).".into(),
                );
            }
        }
        Ok(())
    }
}

pub(crate) fn validate(rule: &WebhookRule) -> Result<(), String> {
    DirectConfig {
        format: rule.payload_format.as_webhook_str(),
        url: &rule.url,
        method: &rule.http_method,
        auth: match rule.auth_type {
            WebhookAuthType::None => "none",
            WebhookAuthType::Hmac => "hmac",
            _ => "other",
        },
        secret: rule.secret_key.as_deref(),
        extra: rule.api_key.is_some() || rule.extra_headers.is_some() || rule.require_sepay_ack,
        template: rule.custom_template.as_deref(),
        banks: &rule.filter_banks,
        account: rule.filter_account.as_deref(),
        credit_only: rule.filter_type == WebhookFilterType::Credit,
        prefixes: &rule.code_prefixes,
    }
    .validate()
}

pub(crate) fn ladi_endpoint(raw: Option<&str>) -> Result<&str, String> {
    let value = raw.unwrap_or("").trim();
    if let Ok(url) = assert_allowed_webhook_url(value, false) {
        if url.scheme() == "https"
            && url.path() != "/"
            && url.port().is_none()
            && url.fragment().is_none()
            && url.as_str() == value
        {
            return Ok(value);
        }
    }
    Err("Cần đặt LADIPAGE_WEBHOOK_URL bằng URL HTTPS do Ecom Store cấp.".into())
}

pub(crate) fn pin(endpoint: &str) -> String {
    format!("ladipage:{}", sha256_hex(endpoint))
}

// Keep the serialized array identical to the TS queue contract across a runtime change.
pub(crate) fn target(rule: &WebhookRule) -> String {
    if !rule.payload_format.is_direct() {
        return rule.url.clone();
    }
    let fields = json!([
        rule.url,
        rule.filter_banks,
        rule.filter_account,
        rule.filter_type,
        rule.min_amount,
        rule.only_with_code,
        rule.code_prefixes,
        rule.custom_template,
        rule.auth_type
    ]);
    format!(
        "{}:{}",
        rule.payload_format.as_webhook_str(),
        sha256_hex(&fields.to_string())
    )
}

pub(crate) fn payload(rule: &WebhookRule, tx: &TransactionRecord, now: i64) -> String {
    if rule.payload_format == WebhookPayloadFormat::LadiPage {
        return json!({"content": tx.description, "transferAmount":tx.amount, "transferType":"in"})
            .to_string();
    }
    let tag = if tx.source == "simulation" {
        "[THỬ] "
    } else {
        ""
    };
    let bank = rule
        .filter_banks
        .first()
        .map(String::as_str)
        .unwrap_or_default();
    let direction = if tx.transaction_type == TransactionDirection::Debit {
        "Tiền ra"
    } else {
        "Tiền vào"
    };
    let time = format_vietnam_sql_datetime(Some(&tx.transaction_date), now);
    let mut text = format!(
        "{tag}Pay Personal · {bank}\n{direction}: {}\n{time} (VN)",
        format_vnd(tx.amount as f64)
    );
    if rule.custom_template.as_deref() == Some("summary_balance") {
        if let Some(amount) = tx.balance_after {
            text.push_str(&format!("\nSố dư: {}", format_vnd(amount as f64)));
        }
    }
    json!({"msg_type":"text","content":{"text":text}}).to_string()
}

pub(crate) fn eligible_ladi(
    rule: &WebhookRule,
    tx: &TransactionRecord,
    input: Option<&Map<String, Value>>,
) -> bool {
    let Some(input) = input else { return false };
    if !bank_fields_match(tx, input)
        || !input
            .get("reference_code")
            .and_then(Value::as_str)
            .is_some_and(|r| !r.trim().is_empty() && Some(r) == tx.reference_code.as_deref())
    {
        return false;
    }
    let Some(prefix) = rule.code_prefixes.first() else {
        return false;
    };
    let Ok(re) = Regex::new(&format!(r"(?i)\b{}[0-9]+\b", regex_lite::escape(prefix))) else {
        return false;
    };
    let mut codes = re.find_iter(tx.description.as_deref().unwrap_or(""));
    let Some(code) = codes.next().map(|m| m.as_str()) else {
        return false;
    };
    codes.next().is_none()
        && code.starts_with(prefix)
        && input
            .get("order_id")
            .and_then(Value::as_str)
            .is_none_or(|id| id.is_empty() || id == code)
}

pub(crate) struct Original<'a> {
    pub tx: &'a TransactionRecord,
    pub endpoint: &'a str,
}

// Persist an unresolved, terminal attempt before touching Ecom Store. An ambiguous
// response or interruption must be reconciled at the shop, not automatically retried.
pub(crate) async fn claim_ladi(
    db: &dyn DbExecutor,
    delivery: &WebhookDeliveryRecord,
    rule: Option<&WebhookRule>,
    original: Option<&Original<'_>>,
    now_iso: &str,
) -> Result<bool, DbError> {
    if let (Some(rule), Some(origin)) = (rule, original) {
        let tx = origin.tx;
        if rule.is_active
            && rule.payload_format == WebhookPayloadFormat::LadiPage
            && validate(rule).is_ok()
            && rule.url == pin(origin.endpoint)
            && target(rule) == delivery.url
            && delivery.payload_json == payload(rule, tx, 0)
        {
            let result = db.execute(
                "UPDATE webhook_deliveries SET status='dead',error_code='REVIEW_REQUIRED',
                 error_message='Cần đối chiếu đơn tại Ecom Store.',last_attempt_at=?,attempt_number=1
                 WHERE id=? AND status='pending' AND attempt_number=0 AND last_attempt_at IS NULL AND error_code IS NULL
                   AND transaction_id=? AND webhook_id=? AND url=? AND payload_json=?
                   AND EXISTS(SELECT 1 FROM webhooks WHERE id=? AND url=? AND updated_at=? AND is_active=1)
                   AND EXISTS(SELECT 1 FROM transactions WHERE id=? AND source='webhook' AND transaction_type='credit'
                     AND amount=? AND description=? AND account_number=? AND bank_code=? AND reference_code=?
                     AND transaction_date=? AND order_id IS ?)
                   AND NOT EXISTS(SELECT 1 FROM webhook_deliveries WHERE transaction_id=? AND url LIKE 'ladipage:%' AND id<?)",
                &[
                    now_iso.into(), delivery.id.into(), tx.id.into(), rule.id.into(),
                    delivery.url.as_str().into(), delivery.payload_json.as_str().into(),
                    rule.id.into(), rule.url.as_str().into(), rule.updated_at.as_str().into(),
                    tx.id.into(), tx.amount.into(), DbValue::from(tx.description.as_deref()), DbValue::from(tx.account_number.as_deref()),
                    tx.bank_code.as_str().into(), DbValue::from(tx.reference_code.as_deref()), tx.transaction_date.as_str().into(),
                    DbValue::from(tx.order_id.as_deref()), tx.id.into(), delivery.id.into(),
                ]).await?;
            if result.changes == 1 {
                return Ok(true);
            }
        }
    }
    db.execute("UPDATE webhook_deliveries SET status='dead',error_code='REVIEW_REQUIRED',
        error_message='Cần đối chiếu đơn tại Ecom Store.' WHERE id=? AND status='pending' AND attempt_number=0",
        &[delivery.id.into()]).await?;
    Ok(false)
}

pub(crate) struct ResultSummary {
    pub status: u16,
    pub summary: String,
    pub error: Option<String>,
}

fn lark_body(rule: &WebhookRule, body: &str, epoch_seconds: i64) -> Result<String, ()> {
    if rule.auth_type != WebhookAuthType::Hmac {
        return Ok(body.to_string());
    }
    let timestamp = epoch_seconds.to_string();
    let key = format!(
        "{}\n{}",
        timestamp,
        rule.secret_key.as_deref().ok_or(())?.trim()
    );
    let mac = hmac_sha256_hex(&key, "").map_err(|_| ())?;
    let mut message: Map<String, Value> = serde_json::from_str(body).map_err(|_| ())?;
    message.insert("timestamp".into(), json!(timestamp));
    message.insert(
        "sign".into(),
        json!(STANDARD.encode(hex::decode(mac).map_err(|_| ())?)),
    );
    Ok(Value::Object(message).to_string())
}

pub(crate) async fn post(
    transport: &dyn WebhookHttpTransport,
    rule: &WebhookRule,
    unsigned: &str,
    origin: Option<&Original<'_>>,
    epoch_seconds: i64,
) -> Result<ResultSummary, ()> {
    validate(rule).map_err(|_| ())?;
    let (url, body) = match rule.payload_format {
        WebhookPayloadFormat::Lark => {
            (rule.url.as_str(), lark_body(rule, unsigned, epoch_seconds)?)
        }
        WebhookPayloadFormat::LadiPage => (
            ladi_endpoint(origin.map(|o| o.endpoint)).map_err(|_| ())?,
            unsigned.to_string(),
        ),
        _ => return Err(()),
    };
    let headers = [("Content-Type".into(), "application/json".into())];
    let resp = transport
        .send_http(url, "POST", &headers, Some(&body))
        .await
        .map_err(|_| ())?;
    let status = resp.status;
    let (summary, accepted) = if rule.payload_format == WebhookPayloadFormat::Lark {
        let parsed = (resp.body.len() <= MAX_RESPONSE_BYTES)
            .then(|| serde_json::from_str::<Value>(&resp.body).ok())
            .flatten();
        let code = parsed
            .as_ref()
            .and_then(|v| v.get("code").or_else(|| v.get("StatusCode")))
            .and_then(Value::as_i64);
        (
            code.map_or_else(
                || "Lark: thiếu mã xác nhận".to_string(),
                |c| format!("Lark: {c}"),
            ),
            code == Some(0),
        )
    } else {
        (format!("HTTP {status}"), true)
    };
    let error = match status {
        300..=399 => Some("REDIRECT_BLOCKED".into()),
        200..=299 if accepted => None,
        200..=299 => Some("INVALID_LARK_ACK".into()),
        _ => Some(format!("HTTP_{status}")),
    };
    Ok(ResultSummary {
        status,
        summary,
        error,
    })
}
