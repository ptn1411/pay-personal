use crate::db::executor::{
    row_bool, row_i64, row_opt_i64, row_opt_str, row_str_or_empty, DbError, DbExecutor, DbRow,
    DbStatement, DbValue,
};
use crate::db::schema::ensure_schema;
use crate::dispatcher::direct::{self, DirectConfig};
use crate::openai_compat::is_masked_secret_placeholder;
use crate::ssrf::assert_allowed_webhook_url;
use crate::types::{
    WebhookAuthType, WebhookDeliveryRecord, WebhookFilterType, WebhookPayloadFormat, WebhookRule,
};
use serde::Deserialize;

fn parse_json_str_array(raw: Option<&str>) -> Vec<String> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<serde_json::Value>>(s)
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| match v {
                    serde_json::Value::String(s) => Some(s),
                    serde_json::Value::Number(n) => Some(n.to_string()),
                    serde_json::Value::Bool(b) => Some(b.to_string()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

pub fn map_webhook_row(row: &DbRow) -> WebhookRule {
    let payload_format = match row_opt_str(row, "payload_format").as_deref() {
        Some("standard") => WebhookPayloadFormat::Standard,
        Some("custom") => WebhookPayloadFormat::Custom,
        Some("lark") => WebhookPayloadFormat::Lark,
        Some("ladipage") => WebhookPayloadFormat::LadiPage,
        _ => WebhookPayloadFormat::Sepay,
    };
    let auth_type = match row_opt_str(row, "auth_type").as_deref() {
        Some("api_key") => WebhookAuthType::ApiKey,
        Some("bearer") => WebhookAuthType::Bearer,
        Some("none") => WebhookAuthType::None,
        _ => WebhookAuthType::Hmac,
    };
    let filter_type = match row_opt_str(row, "filter_type").as_deref() {
        Some("debit") => WebhookFilterType::Debit,
        Some("both") => WebhookFilterType::Both,
        _ => WebhookFilterType::Credit,
    };
    WebhookRule {
        id: row_i64(row, "id"),
        name: row_str_or_empty(row, "name"),
        url: row_str_or_empty(row, "url"),
        http_method: row_opt_str(row, "http_method").unwrap_or_else(|| "POST".to_string()),
        payload_format,
        auth_type,
        secret_key: row_opt_str(row, "secret_key"),
        api_key: row_opt_str(row, "api_key"),
        extra_headers: row_opt_str(row, "extra_headers"),
        custom_template: row_opt_str(row, "custom_template"),
        filter_type,
        filter_banks: parse_json_str_array(row_opt_str(row, "filter_banks").as_deref()),
        filter_account: row_opt_str(row, "filter_account"),
        code_prefixes: parse_json_str_array(row_opt_str(row, "code_prefixes").as_deref()),
        only_with_code: row_bool(row, "only_with_code"),
        min_amount: row_i64(row, "min_amount"),
        require_sepay_ack: row_bool(row, "require_sepay_ack"),
        is_active: row_bool(row, "is_active"),
        created_at: row_str_or_empty(row, "created_at"),
        updated_at: row_str_or_empty(row, "updated_at"),
    }
}

pub fn map_delivery_row(row: &DbRow) -> WebhookDeliveryRecord {
    WebhookDeliveryRecord {
        id: row_i64(row, "id"),
        transaction_id: row_opt_i64(row, "transaction_id"),
        webhook_id: row_i64(row, "webhook_id"),
        webhook_name: row_str_or_empty(row, "webhook_name"),
        url: row_str_or_empty(row, "url"),
        payload_json: row_opt_str(row, "payload_json").unwrap_or_else(|| "{}".to_string()),
        request_headers_json: row_opt_str(row, "request_headers_json"),
        status: row_opt_str(row, "status").unwrap_or_else(|| "pending".to_string()),
        response_code: row_opt_i64(row, "response_code"),
        response_body: row_opt_str(row, "response_body"),
        response_time_ms: row_opt_i64(row, "response_time_ms"),
        error_code: row_opt_str(row, "error_code"),
        error_message: row_opt_str(row, "error_message"),
        attempt_number: row_i64(row, "attempt_number"),
        next_attempt_at: row_str_or_empty(row, "next_attempt_at"),
        last_attempt_at: row_opt_str(row, "last_attempt_at"),
        created_at: row_str_or_empty(row, "created_at"),
    }
}

pub async fn list_webhooks(
    db: &dyn DbExecutor,
    only_active: bool,
    now_iso: &str,
) -> Result<Vec<WebhookRule>, DbError> {
    ensure_schema(db, now_iso).await?;
    let sql = if only_active {
        "SELECT * FROM webhooks WHERE is_active = 1 ORDER BY id ASC"
    } else {
        "SELECT * FROM webhooks ORDER BY id DESC"
    };
    let rows = db.query_all(sql, &[]).await?;
    Ok(rows.iter().map(map_webhook_row).collect())
}

pub async fn get_webhook_by_id(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<Option<WebhookRule>, DbError> {
    ensure_schema(db, now_iso).await?;
    let row = db
        .query_one(
            "SELECT * FROM webhooks WHERE id = ?",
            &[DbValue::Integer(id)],
        )
        .await?;
    Ok(row.as_ref().map(map_webhook_row))
}

// Distinguish an omitted field (preserve on PATCH) from an explicit null (clear).
fn nullable_field<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Ok(Some(Option::<String>::deserialize(d)?.unwrap_or_default()))
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct WebhookInput {
    pub name: Option<String>,
    #[serde(default, deserialize_with = "nullable_field")]
    pub url: Option<String>,
    pub http_method: Option<String>,
    pub payload_format: Option<String>,
    pub auth_type: Option<String>,
    #[serde(default, deserialize_with = "nullable_field")]
    pub secret_key: Option<String>,
    pub api_key: Option<String>,
    pub extra_headers: Option<String>,
    #[serde(default, deserialize_with = "nullable_field")]
    pub custom_template: Option<String>,
    pub filter_type: Option<String>,
    pub filter_banks: Option<serde_json::Value>,
    pub filter_account: Option<String>,
    pub code_prefixes: Option<serde_json::Value>,
    pub only_with_code: Option<bool>,
    pub min_amount: Option<serde_json::Value>,
    pub require_sepay_ack: Option<bool>,
    pub is_active: Option<bool>,
}

fn sanitize_string_array_val(
    val: Option<&serde_json::Value>,
    field: &str,
) -> Result<Vec<String>, String> {
    let Some(v) = val else {
        return Ok(Vec::new());
    };
    if v.is_null() {
        return Ok(Vec::new());
    }
    let Some(arr) = v.as_array() else {
        return Err(format!("Trường {field} phải là một mảng chuỗi"));
    };
    Ok(arr
        .iter()
        .filter_map(|item| match item {
            serde_json::Value::String(s) => Some(s.trim().to_uppercase()),
            serde_json::Value::Number(n) => Some(n.to_string()),
            serde_json::Value::Bool(b) => Some(b.to_string().to_uppercase()),
            _ => None,
        })
        .filter(|s| !s.is_empty())
        .collect())
}

fn parse_nonneg_i64(val: Option<&serde_json::Value>, fallback: i64) -> i64 {
    match val {
        Some(serde_json::Value::Number(n)) => n
            .as_i64()
            .or_else(|| {
                n.as_f64()
                    .filter(|f| f.is_finite())
                    .map(|f| f.round() as i64)
            })
            .unwrap_or(fallback)
            .max(0),
        Some(serde_json::Value::String(s)) => s
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|f| f.is_finite())
            .map(|f| (f.round() as i64).max(0))
            .unwrap_or(fallback),
        _ => fallback,
    }
}

pub async fn create_webhook(
    db: &dyn DbExecutor,
    input: &WebhookInput,
    now_iso: &str,
) -> Result<WebhookRule, String> {
    ensure_schema(db, now_iso)
        .await
        .map_err(|e| e.to_string())?;
    let payload_format = input.payload_format.as_deref().unwrap_or("sepay");
    if !matches!(
        payload_format,
        "sepay" | "standard" | "custom" | "lark" | "ladipage"
    ) {
        return Err("Định dạng payload_format không hợp lệ".to_string());
    }
    let auth_type = input.auth_type.as_deref().unwrap_or("hmac");
    if !matches!(auth_type, "hmac" | "api_key" | "bearer" | "none") {
        return Err("Loại xác thực auth_type không hợp lệ".to_string());
    }
    let filter_type = input.filter_type.as_deref().unwrap_or("credit");
    if !matches!(filter_type, "credit" | "debit" | "both") {
        return Err("Loại lọc filter_type không hợp lệ".to_string());
    }
    let filter_banks = sanitize_string_array_val(input.filter_banks.as_ref(), "filter_banks")?;
    let code_prefixes = sanitize_string_array_val(input.code_prefixes.as_ref(), "code_prefixes")?;
    let min_amount = parse_nonneg_i64(input.min_amount.as_ref(), 0);
    let name = input
        .name
        .as_deref()
        .unwrap_or("Webhook")
        .trim()
        .to_string();
    let url = if payload_format == "ladipage" {
        if input.url.is_some() {
            return Err("URL LadiPage chỉ được cấu hình trong Worker.".into());
        }
        "ladipage:disabled".to_string()
    } else {
        input.url.as_deref().unwrap_or("").trim().to_string()
    };
    let method = input
        .http_method
        .as_deref()
        .unwrap_or("POST")
        .trim()
        .to_uppercase();
    let filter_acc = input
        .filter_account
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let secret = input.secret_key.as_deref().filter(|s| !s.is_empty());
    let template = input.custom_template.as_deref().filter(|s| !s.is_empty());
    DirectConfig {
        format: payload_format,
        url: &url,
        method: &method,
        auth: auth_type,
        secret,
        extra: input.api_key.is_some()
            || input.extra_headers.is_some()
            || input.require_sepay_ack == Some(true),
        template,
        banks: &filter_banks,
        account: filter_acc.as_deref(),
        credit_only: filter_type == "credit",
        prefixes: &code_prefixes,
    }
    .validate()?;
    let enabled = !matches!(payload_format, "lark" | "ladipage") && input.is_active.unwrap_or(true);
    let res = db
        .execute(
            r#"INSERT INTO webhooks (
        name, url, http_method, payload_format, auth_type, secret_key, api_key,
        extra_headers, custom_template, filter_type, filter_banks, filter_account,
        code_prefixes, only_with_code, min_amount, require_sepay_ack, is_active,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
            &[
                DbValue::Text(name),
                DbValue::Text(url),
                DbValue::Text(method),
                DbValue::Text(payload_format.to_string()),
                DbValue::Text(auth_type.to_string()),
                DbValue::from(secret),
                DbValue::from(input.api_key.clone()),
                DbValue::from(input.extra_headers.clone()),
                DbValue::from(template),
                DbValue::Text(filter_type.to_string()),
                DbValue::Text(serde_json::to_string(&filter_banks).unwrap_or_else(|_| "[]".into())),
                DbValue::from(filter_acc),
                DbValue::Text(
                    serde_json::to_string(&code_prefixes).unwrap_or_else(|_| "[]".into()),
                ),
                DbValue::Integer(if input.only_with_code == Some(true) {
                    1
                } else {
                    0
                }),
                DbValue::Integer(min_amount),
                DbValue::Integer(if input.require_sepay_ack == Some(true) {
                    1
                } else {
                    0
                }),
                DbValue::Integer(if enabled { 1 } else { 0 }),
                DbValue::Text(now_iso.to_string()),
                DbValue::Text(now_iso.to_string()),
            ],
        )
        .await
        .map_err(|e| e.to_string())?;

    db.invalidate_dashboard();
    get_webhook_by_id(db, res.last_row_id, now_iso)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Không thể tạo webhook".to_string())
}

pub async fn update_webhook(
    db: &dyn DbExecutor,
    id: i64,
    patch: &WebhookInput,
    now_iso: &str,
    allow_local: bool,
) -> Result<Option<WebhookRule>, String> {
    update_webhook_with_ladi(db, id, patch, now_iso, allow_local, None).await
}

pub async fn update_webhook_with_ladi(
    db: &dyn DbExecutor,
    id: i64,
    patch: &WebhookInput,
    now_iso: &str,
    allow_local: bool,
    ladi_url: Option<&str>,
) -> Result<Option<WebhookRule>, String> {
    let Some(existing) = get_webhook_by_id(db, id, now_iso)
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };

    let existing_fmt = existing.payload_format.as_webhook_str();
    let payload_format = patch.payload_format.as_deref().unwrap_or(existing_fmt);
    if !matches!(
        payload_format,
        "sepay" | "standard" | "custom" | "lark" | "ladipage"
    ) {
        return Err("Định dạng payload_format không hợp lệ".to_string());
    }
    if payload_format != existing_fmt
        && (existing.payload_format.is_direct() || matches!(payload_format, "lark" | "ladipage"))
    {
        return Err("Tạo kết nối riêng khi đổi dịch vụ.".into());
    }

    let existing_auth = match existing.auth_type {
        WebhookAuthType::Hmac => "hmac",
        WebhookAuthType::ApiKey => "api_key",
        WebhookAuthType::Bearer => "bearer",
        WebhookAuthType::None => "none",
    };
    let auth_type = patch.auth_type.as_deref().unwrap_or(existing_auth);
    if !matches!(auth_type, "hmac" | "api_key" | "bearer" | "none") {
        return Err("Loại xác thực auth_type không hợp lệ".to_string());
    }

    let existing_filter = match existing.filter_type {
        WebhookFilterType::Credit => "credit",
        WebhookFilterType::Debit => "debit",
        WebhookFilterType::Both => "both",
    };
    let filter_type = patch.filter_type.as_deref().unwrap_or(existing_filter);
    if !matches!(filter_type, "credit" | "debit" | "both") {
        return Err("Loại lọc filter_type không hợp lệ".to_string());
    }

    let filter_banks = match patch.filter_banks.as_ref() {
        Some(v) => sanitize_string_array_val(Some(v), "filter_banks")?,
        None => existing.filter_banks,
    };
    let code_prefixes = match patch.code_prefixes.as_ref() {
        Some(v) => sanitize_string_array_val(Some(v), "code_prefixes")?,
        None => existing.code_prefixes,
    };
    let min_amount = if patch.min_amount.is_some() {
        parse_nonneg_i64(patch.min_amount.as_ref(), existing.min_amount)
    } else {
        existing.min_amount
    };

    let name = patch
        .name
        .as_deref()
        .unwrap_or(&existing.name)
        .trim()
        .to_string();
    let mut url = patch
        .url
        .as_deref()
        .unwrap_or(&existing.url)
        .trim()
        .to_string();
    let method = patch
        .http_method
        .as_deref()
        .unwrap_or(&existing.http_method)
        .trim()
        .to_uppercase();

    let clean_patch_secret = patch
        .secret_key
        .as_deref()
        .filter(|s| !is_masked_secret_placeholder(s))
        .map(ToString::to_string);
    let clean_patch_api_key = patch
        .api_key
        .as_deref()
        .filter(|s| !is_masked_secret_placeholder(s))
        .map(ToString::to_string);

    let is_active = patch.is_active.unwrap_or(existing.is_active);
    if payload_format == "ladipage" {
        if patch.url.is_some() {
            return Err("URL LadiPage chỉ được cấu hình trong Worker.".into());
        }
        if is_active {
            let pin = direct::pin(direct::ladi_endpoint(ladi_url)?);
            if existing.is_active && existing.url != pin {
                return Err("URL đã đổi. Hãy tắt, kiểm tra và bật lại kết nối.".into());
            }
            url = pin;
        }
    }
    if payload_format == "lark"
        && url != existing.url
        && auth_type == "hmac"
        && clean_patch_secret
            .as_deref()
            .is_none_or(|s| s.trim().is_empty())
    {
        return Err("Vui lòng nhập lại khóa của bot Lark mới.".into());
    }
    if patch.url.is_some() {
        let old_origin = assert_allowed_webhook_url(&existing.url, allow_local)
            .ok()
            .map(|u| u.origin().ascii_serialization());
        let new_origin = assert_allowed_webhook_url(&url, allow_local)?
            .origin()
            .ascii_serialization();
        if old_origin.as_deref() != Some(new_origin.as_str()) {
            let carries_api_key = existing
                .api_key
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                && clean_patch_api_key.is_none()
                && matches!(auth_type, "api_key" | "bearer");
            let carries_secret_key = existing
                .secret_key
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                && clean_patch_secret.is_none()
                && auth_type == "hmac";
            let carries_extra_headers = existing
                .extra_headers
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                && patch.extra_headers.is_none();
            if carries_api_key || carries_secret_key || carries_extra_headers {
                return Err(
                    "Khi đổi tên miền URL đích của Webhook, vui lòng nhập lại khoá xác thực / extra_headers tương ứng (hoặc chuyển sang auth_type = none) để bảo vệ thông tin bí mật"
                        .to_string(),
                );
            }
        }
    }

    let secret_key = clean_patch_secret
        .or(existing.secret_key)
        .filter(|s| !s.is_empty());
    let api_key = clean_patch_api_key.or(existing.api_key);
    let extra_headers = patch.extra_headers.clone().or(existing.extra_headers);
    let custom_template = patch
        .custom_template
        .clone()
        .or(existing.custom_template)
        .filter(|s| !s.is_empty());
    let filter_account = match &patch.filter_account {
        Some(s) => {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        }
        None => existing.filter_account,
    };
    let only_with_code = patch.only_with_code.unwrap_or(existing.only_with_code);
    let require_sepay_ack = patch
        .require_sepay_ack
        .unwrap_or(existing.require_sepay_ack);
    DirectConfig {
        format: payload_format,
        url: &url,
        method: &method,
        auth: auth_type,
        secret: secret_key.as_deref(),
        extra: api_key.is_some() || extra_headers.is_some() || require_sepay_ack,
        template: custom_template.as_deref(),
        banks: &filter_banks,
        account: filter_account.as_deref(),
        credit_only: filter_type == "credit",
        prefixes: &code_prefixes,
    }
    .validate()?;

    db.execute(
        r#"UPDATE webhooks SET
        name = ?, url = ?, http_method = ?, payload_format = ?, auth_type = ?,
        secret_key = ?, api_key = ?, extra_headers = ?, custom_template = ?,
        filter_type = ?, filter_banks = ?, filter_account = ?, code_prefixes = ?,
        only_with_code = ?, min_amount = ?, require_sepay_ack = ?, is_active = ?, updated_at = ?
       WHERE id = ?"#,
        &[
            DbValue::Text(name),
            DbValue::Text(url),
            DbValue::Text(method),
            DbValue::Text(payload_format.to_string()),
            DbValue::Text(auth_type.to_string()),
            DbValue::from(secret_key),
            DbValue::from(api_key),
            DbValue::from(extra_headers),
            DbValue::from(custom_template),
            DbValue::Text(filter_type.to_string()),
            DbValue::Text(serde_json::to_string(&filter_banks).unwrap_or_else(|_| "[]".into())),
            DbValue::from(filter_account),
            DbValue::Text(serde_json::to_string(&code_prefixes).unwrap_or_else(|_| "[]".into())),
            DbValue::Integer(if only_with_code { 1 } else { 0 }),
            DbValue::Integer(min_amount),
            DbValue::Integer(if require_sepay_ack { 1 } else { 0 }),
            DbValue::Integer(if is_active { 1 } else { 0 }),
            DbValue::Text(now_iso.to_string()),
            DbValue::Integer(id),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    db.invalidate_dashboard();
    get_webhook_by_id(db, id, now_iso)
        .await
        .map_err(|e| e.to_string())
}

pub async fn delete_webhook(db: &dyn DbExecutor, id: i64, now_iso: &str) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    db.batch(&[
        DbStatement::new(
            "DELETE FROM webhook_deliveries WHERE webhook_id = ?",
            vec![DbValue::Integer(id)],
        ),
        DbStatement::new(
            "DELETE FROM webhooks WHERE id = ?",
            vec![DbValue::Integer(id)],
        ),
    ])
    .await?;
    db.invalidate_dashboard();
    Ok(())
}

pub async fn list_deliveries(
    db: &dyn DbExecutor,
    limit: i64,
    status: Option<&str>,
    now_iso: &str,
) -> Result<Vec<WebhookDeliveryRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let capped = limit.clamp(1, 200);
    let rows = if let Some(st) = status.map(str::trim).filter(|s| !s.is_empty()) {
        db.query_all(
            "SELECT * FROM webhook_deliveries WHERE status = ? ORDER BY id DESC LIMIT ?",
            &[DbValue::Text(st.to_string()), DbValue::Integer(capped)],
        )
        .await?
    } else {
        db.query_all(
            "SELECT * FROM webhook_deliveries ORDER BY id DESC LIMIT ?",
            &[DbValue::Integer(capped)],
        )
        .await?
    };
    Ok(rows.iter().map(map_delivery_row).collect())
}

pub async fn get_delivery_by_id(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<Option<WebhookDeliveryRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let row = db
        .query_one(
            "SELECT * FROM webhook_deliveries WHERE id = ?",
            &[DbValue::Integer(id)],
        )
        .await?;
    Ok(row.as_ref().map(map_delivery_row))
}

#[allow(clippy::too_many_arguments)]
pub async fn create_delivery_lease(
    db: &dyn DbExecutor,
    transaction_id: i64,
    webhook_id: i64,
    webhook_name: &str,
    url: &str,
    payload_json: &str,
    lease_iso: &str,
    now_iso: &str,
) -> Result<i64, DbError> {
    // An event can match more than one shop rule, or be processed by two Workers.
    // Keep the first one-shot receipt even when concurrent dispatches overlap.
    let ecom = url.starts_with("ladipage:");
    let sql = if ecom {
        "INSERT INTO webhook_deliveries (transaction_id, webhook_id, webhook_name, url, payload_json,
            status, attempt_number, next_attempt_at, created_at)
         SELECT ?, ?, ?, ?, ?, 'pending', 0, ?, ? WHERE NOT EXISTS (
            SELECT 1 FROM webhook_deliveries WHERE transaction_id=? AND url LIKE 'ladipage:%')"
    } else {
        "INSERT INTO webhook_deliveries (transaction_id, webhook_id, webhook_name, url, payload_json,
            status, attempt_number, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)"
    };
    let mut args = vec![
        transaction_id.into(),
        webhook_id.into(),
        webhook_name.into(),
        url.into(),
        payload_json.into(),
        lease_iso.into(),
        now_iso.into(),
    ];
    if ecom {
        args.push(transaction_id.into());
    }
    let res = db.execute(sql, &args).await?;
    Ok(if ecom && res.changes == 0 {
        0
    } else {
        res.last_row_id
    })
}

pub async fn set_transaction_webhook_status(
    db: &dyn DbExecutor,
    transaction_id: i64,
    status: &str,
) -> Result<(), DbError> {
    db.execute(
        "UPDATE transactions SET webhook_status = ? WHERE id = ?",
        &[
            DbValue::Text(status.to_string()),
            DbValue::Integer(transaction_id),
        ],
    )
    .await?;
    db.invalidate_dashboard();
    Ok(())
}

pub async fn recompute_transaction_webhook_status(
    db: &dyn DbExecutor,
    transaction_id: i64,
) -> Result<String, DbError> {
    let rows = db
        .query_all(
            "SELECT status FROM webhook_deliveries WHERE transaction_id = ? AND (error_code IS NULL OR error_code != 'SUPERSEDED')",
            &[DbValue::Integer(transaction_id)],
        )
        .await?;
    let next_status = if rows.is_empty() {
        "no_endpoint"
    } else {
        let mut ok_count = 0usize;
        let mut all_terminal = true;
        for r in &rows {
            let st = row_str_or_empty(r, "status");
            if st == "success" {
                ok_count += 1;
            } else if st != "dead" && st != "failed" {
                all_terminal = false;
            }
        }
        if ok_count == rows.len() {
            "success"
        } else if all_terminal {
            if ok_count > 0 {
                "partial"
            } else {
                "failed"
            }
        } else {
            "pending"
        }
    };
    set_transaction_webhook_status(db, transaction_id, next_status).await?;
    Ok(next_status.to_string())
}

pub async fn list_due_deliveries(
    db: &dyn DbExecutor,
    now_iso: &str,
    limit: i64,
) -> Result<Vec<(i64, Option<i64>)>, DbError> {
    let rows = db
        .query_all(
            "SELECT id, transaction_id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT ?",
            &[DbValue::Text(now_iso.to_string()), DbValue::Integer(limit)],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| (row_i64(r, "id"), row_opt_i64(r, "transaction_id")))
        .collect())
}

pub async fn reset_deliveries_for_retry_lease(
    db: &dyn DbExecutor,
    delivery_ids: &[i64],
    lease_iso: &str,
) -> Result<(), DbError> {
    if delivery_ids.is_empty() {
        return Ok(());
    }
    let stmts: Vec<DbStatement> = delivery_ids
        .iter()
        .map(|&id| {
            DbStatement::new(
                "UPDATE webhook_deliveries SET status = 'pending', attempt_number = 0, next_attempt_at = ? WHERE id = ? AND url NOT LIKE 'ladipage:%'",
                vec![DbValue::Text(lease_iso.to_string()), DbValue::Integer(id)],
            )
        })
        .collect();
    db.batch(&stmts).await?;
    Ok(())
}
