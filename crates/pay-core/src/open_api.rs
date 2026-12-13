use crate::banks::find_bank;
pub use crate::matches_if_none_match;
use crate::types::{
    BankAccountRecord, OpenApiBankAccount, OpenApiEventEnvelope, OpenApiKeyFilterConfig,
    OpenApiPaymentLink, OpenApiPaymentLinkSnapshot, OpenApiScope, OpenApiTransaction,
    PaymentLinkRecord, PaymentLinkStatus, TransactionDirection, TransactionRecord,
};
use crate::version::APP_VERSION;
use crate::vietqr::{generate_vietqr_payload, VietQrPayloadParams};
use serde_json::{json, Value};
use std::collections::HashSet;
use url::Url;

pub const OPEN_API_SCOPES: &[OpenApiScope] = &[
    OpenApiScope::EventsStream,
    OpenApiScope::TransactionsRead,
    OpenApiScope::LinksRead,
    OpenApiScope::LinksWrite,
];

pub const MAX_OPEN_API_JSON_BYTES: usize = 16 * 1024;
pub const MAX_PAYMENT_LINK_AMOUNT: i64 = 10_000_000_000;
pub const MAX_PAYMENT_LINK_EXPIRES_MINUTES: i64 = 43_200;

pub fn has_open_api_scope(scopes: &[OpenApiScope], required: &[OpenApiScope]) -> bool {
    required.iter().any(|req| scopes.contains(req))
}

pub fn compute_effective_payment_link_status(
    link: &PaymentLinkRecord,
    now_iso: &str,
) -> PaymentLinkStatus {
    if link.status == PaymentLinkStatus::Pending {
        if let Some(ref exp) = link.expires_at {
            if exp.as_str() < now_iso {
                return PaymentLinkStatus::Expired;
            }
        }
    }
    link.status
}

pub fn is_tx_visible_to_key(tx: &TransactionRecord, key: &OpenApiKeyFilterConfig) -> bool {
    if !key.allow_sensitive && tx.transaction_type != TransactionDirection::Credit {
        return false;
    }
    if !key.allowed_banks.is_empty() {
        let tx_bank = tx.bank_code.trim().to_ascii_uppercase();
        if !key
            .allowed_banks
            .iter()
            .any(|b| b.trim().to_ascii_uppercase() == tx_bank)
        {
            return false;
        }
    }
    if !key.order_prefixes.is_empty() {
        let order_id = tx
            .order_id
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_ascii_uppercase();
        if order_id.is_empty()
            || !key
                .order_prefixes
                .iter()
                .any(|p| order_id.starts_with(&p.trim().to_ascii_uppercase()))
        {
            return false;
        }
    }
    true
}

pub fn is_link_visible_to_key(link: &PaymentLinkRecord, key: &OpenApiKeyFilterConfig) -> bool {
    if !key.allowed_banks.is_empty() {
        let bank_code = link.bank_code.trim().to_ascii_uppercase();
        if !key
            .allowed_banks
            .iter()
            .any(|b| b.trim().to_ascii_uppercase() == bank_code)
        {
            return false;
        }
    }
    if !key.order_prefixes.is_empty() {
        let order_code = link.order_code.trim().to_ascii_uppercase();
        if order_code.is_empty()
            || !key
                .order_prefixes
                .iter()
                .any(|p| order_code.starts_with(&p.trim().to_ascii_uppercase()))
        {
            return false;
        }
    }
    true
}

pub fn to_open_api_transaction(
    tx: &TransactionRecord,
    allow_sensitive: bool,
) -> OpenApiTransaction {
    OpenApiTransaction {
        id: tx.id,
        bank_code: tx.bank_code.clone(),
        bank_name: tx.bank_name.clone(),
        account_number: tx.account_number.clone(),
        amount: tx.amount,
        currency: "VND".to_string(),
        transaction_type: tx.transaction_type,
        order_code: tx.order_id.clone(),
        reference_code: tx.reference_code.clone(),
        sender_name: tx.sender_name.clone(),
        description: tx.description.clone().unwrap_or_default(),
        transaction_date: tx.transaction_date.clone(),
        created_at: tx.created_at.clone(),
        balance_after: if allow_sensitive {
            tx.balance_after
        } else {
            None
        },
    }
}

pub fn to_open_api_payment_link_snapshot(
    link: &PaymentLinkRecord,
    now_iso: &str,
) -> OpenApiPaymentLinkSnapshot {
    let status = compute_effective_payment_link_status(link, now_iso);
    let remaining = if link.expected_amount > 0 {
        (link.expected_amount - link.paid_amount).max(0)
    } else {
        0
    };
    OpenApiPaymentLinkSnapshot {
        slug: link.slug.trim().to_ascii_lowercase(),
        order_code: link.order_code.clone(),
        status,
        expected_amount: link.expected_amount,
        paid_amount: link.paid_amount,
        remaining_amount: remaining,
        bank_code: link.bank_code.clone(),
        paid_at: link.paid_at.clone(),
        updated_at: link.updated_at.clone(),
    }
}

pub fn to_open_api_payment_link(
    link: &PaymentLinkRecord,
    origin: &str,
    now_iso: &str,
) -> OpenApiPaymentLink {
    let clean_origin = origin.trim_end_matches('/');
    let clean_slug = link.slug.trim().to_ascii_lowercase();
    let status = compute_effective_payment_link_status(link, now_iso);
    let remaining = if link.expected_amount > 0 {
        (link.expected_amount - link.paid_amount).max(0)
    } else {
        0
    };
    let vietqr_payload = generate_vietqr_payload(VietQrPayloadParams {
        bin: &link.bank_bin,
        account_number: &link.account_number,
        amount: if link.expected_amount > 0 {
            Some(link.expected_amount as f64)
        } else {
            None
        },
        add_info: if link.order_code.is_empty() {
            None
        } else {
            Some(&link.order_code)
        },
        service_code: None,
    })
    .unwrap_or_default();

    let amount_str = link.expected_amount.to_string();
    let qr_query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("bank", &link.bank_code)
        .append_pair("acc", &link.account_number)
        .append_pair("amount", &amount_str)
        .append_pair("des", &link.order_code)
        .finish();

    OpenApiPaymentLink {
        slug: clean_slug.clone(),
        order_code: link.order_code.clone(),
        title: link.title.clone(),
        customer_name: link.customer_name.clone(),
        expected_amount: link.expected_amount,
        paid_amount: link.paid_amount,
        remaining_amount: remaining,
        discount: link.discount,
        status,
        bank_code: link.bank_code.clone(),
        bank_bin: link.bank_bin.clone(),
        bank_name: link.bank_name.clone(),
        account_number: link.account_number.clone(),
        account_holder: link.account_holder.clone(),
        checkout_url: format!("{clean_origin}/pay/{clean_slug}"),
        qr_image_url: format!("{clean_origin}/img?{qr_query}"),
        vietqr_payload,
        matched_tx_id: link.matched_tx_id,
        expires_at: link.expires_at.clone(),
        paid_at: link.paid_at.clone(),
        created_at: link.created_at.clone(),
        updated_at: link.updated_at.clone(),
    }
}

pub fn to_open_api_bank_account(account: &BankAccountRecord, origin: &str) -> OpenApiBankAccount {
    let clean_origin = origin.trim_end_matches('/');
    let qr_query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("bank", &account.bank_code)
        .append_pair("acc", &account.account_number)
        .finish();
    OpenApiBankAccount {
        id: account.id,
        bank_code: account.bank_code.clone(),
        bank_bin: account.bank_bin.clone(),
        bank_name: account.bank_name.clone(),
        account_number: account.account_number.clone(),
        account_holder: account.account_holder.clone(),
        default_prefix: account.default_prefix.clone(),
        is_default: account.is_default,
        qr_image_url: format!("{clean_origin}/img?{qr_query}"),
    }
}

pub fn format_stored_open_api_event_row(
    id: i64,
    event_type: &str,
    payload: &str,
    created_at: &str,
    key: &OpenApiKeyFilterConfig,
) -> Option<OpenApiEventEnvelope> {
    if event_type == "transaction.created" {
        if !has_open_api_scope(
            &key.scopes,
            &[OpenApiScope::EventsStream, OpenApiScope::TransactionsRead],
        ) {
            return None;
        }
        let tx: TransactionRecord = serde_json::from_str(payload).ok()?;
        if !is_tx_visible_to_key(&tx, key) {
            return None;
        }
        let data = serde_json::to_value(to_open_api_transaction(&tx, key.allow_sensitive)).ok()?;
        return Some(OpenApiEventEnvelope {
            event_id: id,
            event_type: "transaction.created".to_string(),
            test: false,
            timestamp: created_at.to_string(),
            data,
        });
    }
    if event_type == "payment_link.updated" {
        if !has_open_api_scope(
            &key.scopes,
            &[OpenApiScope::EventsStream, OpenApiScope::LinksRead],
        ) {
            return None;
        }
        let link: PaymentLinkRecord = serde_json::from_str(payload).ok()?;
        if !is_link_visible_to_key(&link, key) {
            return None;
        }
        let data =
            serde_json::to_value(to_open_api_payment_link_snapshot(&link, created_at)).ok()?;
        return Some(OpenApiEventEnvelope {
            event_id: id,
            event_type: "payment_link.updated".to_string(),
            test: false,
            timestamp: created_at.to_string(),
            data,
        });
    }
    None
}

pub fn build_mask_prefix(raw_key: &str) -> String {
    let chars: Vec<char> = raw_key.chars().collect();
    if chars.len() <= 12 {
        let head: String = chars.iter().take(6).collect();
        format!("{head}••••")
    } else {
        let head: String = chars.iter().take(10).collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("{head}••••{tail}")
    }
}

pub fn sanitize_scopes_input(input: &Value) -> Result<Vec<OpenApiScope>, String> {
    let Some(arr) = input.as_array() else {
        return Err("scopes phải là một mảng hợp lệ".to_string());
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in arr {
        let val = item
            .as_str()
            .map(str::trim)
            .unwrap_or_default()
            .to_string();
        let Some(scope) = OpenApiScope::parse(&val) else {
            return Err(format!("Scope không hợp lệ: {val}"));
        };
        if seen.insert(scope) {
            out.push(scope);
        }
    }
    if out.is_empty() {
        return Err("Phải chọn ít nhất một quyền (scope) cho API Key".to_string());
    }
    Ok(out)
}

pub fn sanitize_banks_input(input: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(val) = input else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let Some(arr) = val.as_array() else {
        return Err("allowed_banks phải là mảng".to_string());
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in arr {
        let trimmed = raw
            .as_str()
            .map(str::trim)
            .unwrap_or_default();
        if trimmed.is_empty() {
            continue;
        }
        let code = find_bank(Some(trimmed))
            .map(|b| b.code.to_string())
            .unwrap_or_else(|| trimmed.to_string())
            .to_ascii_uppercase();
        if !(2..=20).contains(&code.len())
            || !code
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
        {
            return Err(format!("Mã ngân hàng không hợp lệ: {trimmed}"));
        }
        if seen.insert(code.clone()) {
            out.push(code);
        }
    }
    Ok(out)
}

pub fn sanitize_prefixes_input(input: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(val) = input else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let Some(arr) = val.as_array() else {
        return Err("order_prefixes phải là mảng".to_string());
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in arr {
        let cleaned: String = raw
            .as_str()
            .unwrap_or("")
            .trim()
            .to_ascii_uppercase()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        if cleaned.is_empty() {
            continue;
        }
        if cleaned.len() > 24 {
            return Err(format!("Tiền tố mã đơn quá dài: {cleaned}"));
        }
        if seen.insert(cleaned.clone()) {
            out.push(cleaned);
        }
    }
    Ok(out)
}

pub fn sanitize_origins_input(input: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(val) = input else {
        return Ok(Vec::new());
    };
    if val.is_null() {
        return Ok(Vec::new());
    }
    let Some(arr) = val.as_array() else {
        return Err("allowed_origins phải là mảng".to_string());
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in arr {
        let trimmed = raw.as_str().map(str::trim).unwrap_or("");
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "*" {
            if seen.insert("*".to_string()) {
                out.push("*".to_string());
            }
            continue;
        }
        let Ok(parsed) = Url::parse(trimmed) else {
            return Err(format!("Origin không hợp lệ: {trimmed}"));
        };
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err(format!("Origin phải dùng http:// hoặc https://: {trimmed}"));
        }
        let origin = parsed.origin().ascii_serialization().to_ascii_lowercase();
        if origin == "null" {
            return Err(format!("Origin không hợp lệ: {trimmed}"));
        }
        if seen.insert(origin.clone()) {
            out.push(origin);
        }
    }
    Ok(out)
}

pub fn resolve_cors_origin_for_key(
    request_origin: Option<&str>,
    expected_origin: &str,
    allowed_origins: &[String],
) -> (bool, Option<String>) {
    let Some(raw) = request_origin.map(str::trim).filter(|s| !s.is_empty()) else {
        return (true, None);
    };
    if raw == expected_origin {
        return (true, Some(raw.to_string()));
    }
    if allowed_origins.iter().any(|o| o == "*") {
        return (true, Some(raw.to_string()));
    }
    let lower = raw.to_ascii_lowercase();
    if allowed_origins
        .iter()
        .any(|o| o.trim().to_ascii_lowercase() == lower)
    {
        return (true, Some(raw.to_string()));
    }
    (false, None)
}

pub fn is_forbidden_query_param(key: &str, value: &str) -> bool {
    let k = key.trim().to_ascii_lowercase();
    matches!(
        k.as_str(),
        "api_key" | "apikey" | "access_token" | "accesstoken" | "token" | "key"
    ) || value.trim().starts_with("ppk_")
}

pub fn is_valid_subprotocol_key(part: &str) -> bool {
    if let Some(rest) = part.strip_prefix("ppk_") {
        (12..=96).contains(&rest.len())
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    } else {
        false
    }
}

pub fn build_open_api_v1_spec(origin: &str, app_title: &str) -> Value {
    let clean_origin = origin.trim_end_matches('/');
    let ws_origin = if let Some(rest) = clean_origin.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = clean_origin.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        clean_origin.to_string()
    };
    let error_schema_ref = json!({ "$ref": "#/components/schemas/OpenApiErrorResponse" });

    json!({
        "openapi": "3.1.0",
        "info": {
            "title": format!("{app_title} — Open API & Realtime Stream v1"),
            "version": APP_VERSION,
            "description": "Scoped REST & WebSocket Hibernation API for Pay Personal. Hibernation can reduce idle duration charges; plan limits still apply."
        },
        "servers": [
            { "url": clean_origin, "description": "HTTPS REST API" },
            { "url": ws_origin, "description": "WebSocket Hibernation Stream" }
        ],
        "security": [{ "BearerAuth": [] }, { "ApiKeyHeader": [] }],
        "paths": {
            "/api/v1/openapi.json": {
                "get": {
                    "summary": "OpenAPI 3.1 Specification",
                    "security": [],
                    "responses": {
                        "200": { "description": "OpenAPI JSON document" },
                        "304": { "description": "Not Modified (ETag match)" }
                    }
                }
            },
            "/api/v1/stream": {
                "get": {
                    "summary": "WebSocket Hibernation Realtime Stream (events:stream, transactions:read or links:read)",
                    "description": "Upgrade to WebSocket. Authenticate via Authorization: Bearer ppk_..., X-Api-Key: ppk_..., or Sec-WebSocket-Protocol: pay-v1, ppk_.... Pass ?since_id=N to replay up to 100 missed events from DO SQLite.",
                    "parameters": [
                        {
                            "name": "since_id",
                            "in": "query",
                            "schema": { "type": "integer", "minimum": 0 },
                            "description": "Replay buffered events with event_id > since_id"
                        }
                    ],
                    "responses": {
                        "101": { "description": "Switching Protocols (WebSocket)" },
                        "401": { "description": "Unauthorized", "content": { "application/json": { "schema": error_schema_ref } } },
                        "403": { "description": "Origin or Scope Forbidden", "content": { "application/json": { "schema": error_schema_ref } } },
                        "429": { "description": "Rate Limited or Too Many Sockets", "content": { "application/json": { "schema": error_schema_ref } } }
                    }
                }
            },
            "/api/v1/events": {
                "get": {
                    "summary": "Poll recent realtime events from DO SQLite ring buffer (ETag / 304)",
                    "parameters": [
                        { "name": "since_id", "in": "query", "schema": { "type": "integer", "minimum": 0, "default": 0 } },
                        { "name": "limit", "in": "query", "schema": { "type": "integer", "minimum": 1, "maximum": 100, "default": 50 } }
                    ],
                    "responses": {
                        "200": { "description": "Recent filtered events" },
                        "304": { "description": "Not Modified" }
                    }
                }
            },
            "/api/v1/transactions": {
                "get": {
                    "summary": "List filtered transactions (transactions:read)",
                    "parameters": [
                        { "name": "since_id", "in": "query", "schema": { "type": "integer", "minimum": 0 } },
                        { "name": "bank_code", "in": "query", "schema": { "type": "string" } },
                        { "name": "order_code", "in": "query", "schema": { "type": "string" } },
                        { "name": "type", "in": "query", "schema": { "type": "string", "enum": ["credit", "debit"] } },
                        { "name": "limit", "in": "query", "schema": { "type": "integer", "minimum": 1, "maximum": 100, "default": 50 } }
                    ],
                    "responses": {
                        "200": { "description": "Filtered transactions list with ETag" },
                        "304": { "description": "Not Modified" }
                    }
                }
            },
            "/api/v1/transactions/{id}": {
                "get": {
                    "summary": "Get transaction by ID (transactions:read)",
                    "parameters": [{ "name": "id", "in": "path", "required": true, "schema": { "type": "integer" } }],
                    "responses": {
                        "200": { "description": "Transaction detail" },
                        "404": { "description": "Not Found or Hidden by Key Filter", "content": { "application/json": { "schema": error_schema_ref } } }
                    }
                }
            },
            "/api/v1/bank-accounts": {
                "get": {
                    "summary": "List allowed shop bank accounts (transactions:read or links:read)",
                    "responses": { "200": { "description": "Allowed bank accounts" } }
                }
            },
            "/api/v1/payment-links": {
                "get": {
                    "summary": "List payment links (links:read, zero-write expiry)",
                    "parameters": [
                        { "name": "status", "in": "query", "schema": { "type": "string" } },
                        { "name": "limit", "in": "query", "schema": { "type": "integer", "minimum": 1, "maximum": 100, "default": 50 } }
                    ],
                    "responses": { "200": { "description": "Filtered payment links" } }
                },
                "post": {
                    "summary": "Create a VietQR payment link (links:write)",
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "required": ["amount"],
                                    "properties": {
                                        "amount": { "type": "integer", "minimum": 1 },
                                        "title": { "type": "string" },
                                        "order_code": { "type": "string" },
                                        "customer_name": { "type": "string" },
                                        "discount": { "type": "integer", "minimum": 0 },
                                        "bank_code": { "type": "string" },
                                        "account_number": { "type": "string" },
                                        "expires_in_minutes": { "type": "integer", "minimum": 1 }
                                    }
                                }
                            }
                        }
                    },
                    "responses": {
                        "201": { "description": "Created payment link" },
                        "400": { "description": "Validation Error" },
                        "403": { "description": "Scope, Bank, or Prefix Forbidden" },
                        "409": { "description": "Duplicate order_code" }
                    }
                }
            },
            "/api/v1/payment-links/{slug_or_order}": {
                "get": {
                    "summary": "Get payment link by slug or order_code (links:read, ETag / 304, zero-write)",
                    "parameters": [{ "name": "slug_or_order", "in": "path", "required": true, "schema": { "type": "string" } }],
                    "responses": {
                        "200": { "description": "Payment link detail" },
                        "304": { "description": "Not Modified" },
                        "404": { "description": "Not Found" }
                    }
                }
            },
            "/api/v1/payment-links/{slug_or_order}/cancel": {
                "post": {
                    "summary": "Cancel payment link (links:write)",
                    "parameters": [{ "name": "slug_or_order", "in": "path", "required": true, "schema": { "type": "string" } }],
                    "responses": {
                        "200": { "description": "Cancelled payment link" },
                        "404": { "description": "Not Found" },
                        "409": { "description": "Already Paid, Cancelled, or Expired" }
                    }
                }
            }
        },
        "components": {
            "securitySchemes": {
                "BearerAuth": { "type": "http", "scheme": "bearer", "bearerFormat": "ppk_..." },
                "ApiKeyHeader": { "type": "apiKey", "in": "header", "name": "X-Api-Key" }
            },
            "schemas": {
                "OpenApiErrorResponse": {
                    "type": "object",
                    "properties": {
                        "error": { "type": "string" },
                        "code": { "type": "string" },
                        "status": { "type": "integer" },
                        "retry_after": { "type": "integer" }
                    }
                }
            }
        }
    })
}
