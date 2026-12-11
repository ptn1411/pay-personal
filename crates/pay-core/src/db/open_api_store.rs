use crate::crypto::{generate_random_secret, sha256_hex};
use crate::db::executor::{
    row_bool, row_i64, row_opt_str, row_str_or_empty, DbError, DbExecutor, DbRow, DbValue,
};
use crate::db::links_accounts::map_payment_link_row;
use crate::db::schema::ensure_schema;
use crate::db::transactions::{map_transaction_row, TX_SUMMARY_COLUMNS};
use crate::open_api::{
    build_mask_prefix, compute_effective_payment_link_status, is_link_visible_to_key,
    is_tx_visible_to_key, sanitize_banks_input, sanitize_origins_input, sanitize_prefixes_input,
    sanitize_scopes_input,
};
use crate::types::{
    OpenApiKeyFilterConfig, OpenApiKeyRecord, OpenApiScope, PaymentLinkRecord, TransactionRecord,
};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Clone)]
pub struct CachedApiKey {
    pub id: i64,
    pub name: String,
    pub key_prefix: String,
    pub scopes: Vec<OpenApiScope>,
    pub allowed_banks: Vec<String>,
    pub order_prefixes: Vec<String>,
    pub allowed_origins: Vec<String>,
    pub allow_sensitive: bool,
    pub is_active: bool,
    pub last_used_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl CachedApiKey {
    pub fn filter_config(&self) -> OpenApiKeyFilterConfig {
        OpenApiKeyFilterConfig {
            id: self.id,
            name: self.name.clone(),
            scopes: self.scopes.clone(),
            allowed_banks: self.allowed_banks.clone(),
            order_prefixes: self.order_prefixes.clone(),
            allowed_origins: self.allowed_origins.clone(),
            allow_sensitive: self.allow_sensitive,
        }
    }
}

fn parse_json_string_array(raw: Option<&str>) -> Vec<String> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<Value>>(s)
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| match v {
                    Value::String(s) => Some(s),
                    Value::Number(n) => Some(n.to_string()),
                    Value::Bool(b) => Some(b.to_string()),
                    _ => None,
                })
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

pub fn map_api_key_row(row: &DbRow, online_sockets: usize) -> OpenApiKeyRecord {
    let scopes: Vec<OpenApiScope> = parse_json_string_array(row_opt_str(row, "scopes_json").as_deref())
        .into_iter()
        .filter_map(|s| OpenApiScope::parse(&s))
        .collect();
    OpenApiKeyRecord {
        id: row_i64(row, "id"),
        name: row_str_or_empty(row, "name"),
        key_prefix: row_str_or_empty(row, "key_prefix"),
        scopes,
        allowed_banks: parse_json_string_array(row_opt_str(row, "allowed_banks_json").as_deref())
            .into_iter()
            .map(|b| b.to_ascii_uppercase())
            .collect(),
        order_prefixes: parse_json_string_array(row_opt_str(row, "order_prefixes_json").as_deref())
            .into_iter()
            .map(|p| p.to_ascii_uppercase())
            .collect(),
        allowed_origins: parse_json_string_array(
            row_opt_str(row, "allowed_origins_json").as_deref(),
        ),
        allow_sensitive: row_bool(row, "allow_sensitive"),
        is_active: row_bool(row, "is_active"),
        online_sockets,
        last_used_at: row_opt_str(row, "last_used_at"),
        created_at: row_str_or_empty(row, "created_at"),
        updated_at: row_str_or_empty(row, "updated_at"),
    }
}

pub fn to_cached_api_key(row: &DbRow) -> CachedApiKey {
    let rec = map_api_key_row(row, 0);
    CachedApiKey {
        id: rec.id,
        name: rec.name,
        key_prefix: rec.key_prefix,
        scopes: rec.scopes,
        allowed_banks: rec.allowed_banks,
        order_prefixes: rec.order_prefixes,
        allowed_origins: rec.allowed_origins,
        allow_sensitive: rec.allow_sensitive,
        is_active: rec.is_active,
        last_used_at: rec.last_used_at,
        created_at: rec.created_at,
        updated_at: rec.updated_at,
    }
}

pub async fn load_active_api_keys_by_hash(
    db: &dyn DbExecutor,
    now_iso: &str,
) -> Result<HashMap<String, CachedApiKey>, DbError> {
    ensure_schema(db, now_iso).await?;
    let rows = db
        .query_all(
            r#"SELECT id, name, key_hash, key_prefix, scopes_json, allowed_banks_json, order_prefixes_json,
                      allowed_origins_json, allow_sensitive, is_active, last_used_at, created_at, updated_at
               FROM api_keys
               WHERE is_active = 1"#,
            &[],
        )
        .await?;
    let mut map = HashMap::with_capacity(rows.len());
    for row in rows {
        if let Some(hash) = row_opt_str(&row, "key_hash") {
            let clean = hash.trim().to_ascii_lowercase();
            if !clean.is_empty() {
                map.insert(clean, to_cached_api_key(&row));
            }
        }
    }
    Ok(map)
}

pub async fn touch_api_key_last_used(
    db: &dyn DbExecutor,
    key_id: i64,
    now_iso: &str,
) -> Result<(), DbError> {
    db.execute(
        "UPDATE api_keys SET last_used_at = ? WHERE id = ?",
        &[DbValue::Text(now_iso.to_string()), DbValue::Integer(key_id)],
    )
    .await?;
    Ok(())
}

pub async fn list_open_api_key_records(
    db: &dyn DbExecutor,
    sockets_by_key: &HashMap<String, usize>,
    now_iso: &str,
) -> Result<Vec<OpenApiKeyRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let rows = db
        .query_all(
            r#"SELECT id, name, key_prefix, scopes_json, allowed_banks_json, order_prefixes_json,
                      allowed_origins_json, allow_sensitive, is_active, last_used_at, created_at, updated_at
               FROM api_keys
               ORDER BY id DESC"#,
            &[],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| {
            let id = row_i64(r, "id").to_string();
            let online = sockets_by_key.get(&id).copied().unwrap_or(0);
            map_api_key_row(r, online)
        })
        .collect())
}

pub async fn get_open_api_key_record(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<Option<OpenApiKeyRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let row = db
        .query_one(
            r#"SELECT id, name, key_prefix, scopes_json, allowed_banks_json, order_prefixes_json,
                      allowed_origins_json, allow_sensitive, is_active, last_used_at, created_at, updated_at
               FROM api_keys WHERE id = ?"#,
            &[DbValue::Integer(id)],
        )
        .await?;
    Ok(row.as_ref().map(|r| map_api_key_row(r, 0)))
}

pub async fn create_open_api_key(
    db: &dyn DbExecutor,
    body: &serde_json::Map<String, Value>,
    now_iso: &str,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<(OpenApiKeyRecord, String), String> {
    ensure_schema(db, now_iso)
        .await
        .map_err(|e| e.to_string())?;
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if name.is_empty() || name.chars().count() > 100 {
        return Err("Tên API Key phải dài từ 1 đến 100 ký tự".to_string());
    }
    let scopes = sanitize_scopes_input(body.get("scopes").unwrap_or(&Value::Null))?;
    let allowed_banks = sanitize_banks_input(body.get("allowed_banks"))?;
    let order_prefixes = sanitize_prefixes_input(body.get("order_prefixes"))?;
    let allowed_origins = sanitize_origins_input(body.get("allowed_origins"))?;
    let allow_sensitive = body
        .get("allow_sensitive")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let raw_key = generate_random_secret("ppk_", 18, rng);
    let key_hash = sha256_hex(&raw_key);
    let key_prefix = build_mask_prefix(&raw_key);

    let scopes_strs: Vec<&str> = scopes.iter().map(|s| s.as_str()).collect();
    let res = db
        .execute(
            r#"INSERT INTO api_keys (
              name, key_hash, key_prefix, scopes_json, allowed_banks_json, order_prefixes_json,
              allowed_origins_json, allow_sensitive, is_active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)"#,
            &[
                DbValue::Text(name.to_string()),
                DbValue::Text(key_hash),
                DbValue::Text(key_prefix),
                DbValue::Text(serde_json::to_string(&scopes_strs).unwrap_or_else(|_| "[]".into())),
                DbValue::Text(
                    serde_json::to_string(&allowed_banks).unwrap_or_else(|_| "[]".into()),
                ),
                DbValue::Text(
                    serde_json::to_string(&order_prefixes).unwrap_or_else(|_| "[]".into()),
                ),
                DbValue::Text(
                    serde_json::to_string(&allowed_origins).unwrap_or_else(|_| "[]".into()),
                ),
                DbValue::Integer(if allow_sensitive { 1 } else { 0 }),
                DbValue::Text(now_iso.to_string()),
                DbValue::Text(now_iso.to_string()),
            ],
        )
        .await
        .map_err(|e| e.0)?;

    let created = get_open_api_key_record(db, res.last_row_id, now_iso)
        .await
        .map_err(|e| e.0)?
        .ok_or_else(|| "Không thể đọc API Key vừa tạo".to_string())?;
    if let Some(cache) = db.isolate_cache() {
        cache.clear_api_prefixes();
    }
    Ok((created, raw_key))
}

pub struct UpdateApiKeyOutcome {
    pub record: OpenApiKeyRecord,
    pub should_disconnect: bool,
}

pub async fn update_open_api_key(
    db: &dyn DbExecutor,
    id: i64,
    body: &serde_json::Map<String, Value>,
    now_iso: &str,
) -> Result<Option<UpdateApiKeyOutcome>, String> {
    let Some(current) = get_open_api_key_record(db, id, now_iso)
        .await
        .map_err(|e| e.0)?
    else {
        return Ok(None);
    };

    let name = if let Some(v) = body.get("name") {
        v.as_str().map(str::trim).unwrap_or("").to_string()
    } else {
        current.name.clone()
    };
    if name.is_empty() || name.chars().count() > 100 {
        return Err("Tên API Key phải dài từ 1 đến 100 ký tự".to_string());
    }

    let scopes = if let Some(v) = body.get("scopes") {
        sanitize_scopes_input(v)?
    } else {
        current.scopes.clone()
    };
    let allowed_banks = if body.contains_key("allowed_banks") {
        sanitize_banks_input(body.get("allowed_banks"))?
    } else {
        current.allowed_banks.clone()
    };
    let order_prefixes = if body.contains_key("order_prefixes") {
        sanitize_prefixes_input(body.get("order_prefixes"))?
    } else {
        current.order_prefixes.clone()
    };
    let allowed_origins = if body.contains_key("allowed_origins") {
        sanitize_origins_input(body.get("allowed_origins"))?
    } else {
        current.allowed_origins.clone()
    };
    let allow_sensitive = body
        .get("allow_sensitive")
        .and_then(|v| v.as_bool())
        .unwrap_or(current.allow_sensitive);
    let is_active = body
        .get("is_active")
        .and_then(|v| v.as_bool())
        .unwrap_or(current.is_active);

    let scopes_strs: Vec<&str> = scopes.iter().map(|s| s.as_str()).collect();
    db.execute(
        r#"UPDATE api_keys
           SET name = ?, scopes_json = ?, allowed_banks_json = ?, order_prefixes_json = ?,
               allowed_origins_json = ?, allow_sensitive = ?, is_active = ?, updated_at = ?
           WHERE id = ?"#,
        &[
            DbValue::Text(name),
            DbValue::Text(serde_json::to_string(&scopes_strs).unwrap_or_else(|_| "[]".into())),
            DbValue::Text(serde_json::to_string(&allowed_banks).unwrap_or_else(|_| "[]".into())),
            DbValue::Text(serde_json::to_string(&order_prefixes).unwrap_or_else(|_| "[]".into())),
            DbValue::Text(serde_json::to_string(&allowed_origins).unwrap_or_else(|_| "[]".into())),
            DbValue::Integer(if allow_sensitive { 1 } else { 0 }),
            DbValue::Integer(if is_active { 1 } else { 0 }),
            DbValue::Text(now_iso.to_string()),
            DbValue::Integer(id),
        ],
    )
    .await
    .map_err(|e| e.0)?;

    let should_disconnect = !is_active
        || body.contains_key("scopes")
        || body.contains_key("allowed_banks")
        || body.contains_key("order_prefixes")
        || body.contains_key("allow_sensitive")
        || body.contains_key("allowed_origins");

    let updated = get_open_api_key_record(db, id, now_iso)
        .await
        .map_err(|e| e.0)?;
    if let Some(cache) = db.isolate_cache() {
        cache.clear_api_prefixes();
    }
    Ok(updated.map(|record| UpdateApiKeyOutcome {
        record,
        should_disconnect,
    }))
}

pub async fn delete_open_api_key(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<bool, DbError> {
    ensure_schema(db, now_iso).await?;
    let res = db
        .execute("DELETE FROM api_keys WHERE id = ?", &[DbValue::Integer(id)])
        .await?;
    if res.changes > 0 {
        if let Some(cache) = db.isolate_cache() {
            cache.clear_api_prefixes();
        }
    }
    Ok(res.changes > 0)
}

pub(crate) fn escape_sql_like(val: &str) -> String {
    let mut out = String::with_capacity(val.len());
    for ch in val.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[allow(clippy::too_many_arguments)]
pub async fn query_open_api_transactions(
    db: &dyn DbExecutor,
    key: &OpenApiKeyFilterConfig,
    since_id: i64,
    bank_code_param: Option<&str>,
    order_code_param: Option<&str>,
    type_param: Option<&str>,
    limit: i64,
    now_iso: &str,
) -> Result<Vec<TransactionRecord>, DbError> {
    let type_clean = type_param.map(|s| s.trim().to_ascii_lowercase());
    if !key.allow_sensitive && type_clean.as_deref() == Some("debit") {
        return Ok(Vec::new());
    }
    ensure_schema(db, now_iso).await?;

    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<DbValue> = Vec::new();

    if since_id > 0 {
        clauses.push("id > ?".to_string());
        params.push(DbValue::Integer(since_id));
    }
    if !key.allow_sensitive {
        clauses.push("transaction_type = 'credit'".to_string());
    } else if matches!(type_clean.as_deref(), Some("credit" | "debit")) {
        clauses.push("transaction_type = ?".to_string());
        params.push(DbValue::Text(type_clean.unwrap()));
    }
    if !key.allowed_banks.is_empty() {
        let placeholders = vec!["?"; key.allowed_banks.len()].join(", ");
        clauses.push(format!("bank_code IN ({placeholders})"));
        for b in &key.allowed_banks {
            params.push(DbValue::Text(b.clone()));
        }
    }
    if let Some(bc) = bank_code_param
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty())
    {
        clauses.push("bank_code = ?".to_string());
        params.push(DbValue::Text(bc));
    }
    if let Some(oc) = order_code_param
        .map(|s| s.trim().to_ascii_uppercase())
        .filter(|s| !s.is_empty())
    {
        clauses.push("order_id = ?".to_string());
        params.push(DbValue::Text(oc));
    }
    if !key.order_prefixes.is_empty() {
        let conds = vec!["order_id LIKE ? ESCAPE '\\'"; key.order_prefixes.len()].join(" OR ");
        clauses.push(format!("(order_id IS NOT NULL AND ({conds}))"));
        for p in &key.order_prefixes {
            params.push(DbValue::Text(format!("{}%", escape_sql_like(p))));
        }
    }

    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let order_sql = if since_id > 0 {
        "ORDER BY id ASC"
    } else {
        "ORDER BY id DESC"
    };
    let safe_limit = limit.clamp(1, 100);
    params.push(DbValue::Integer(safe_limit));

    let sql = format!("SELECT {TX_SUMMARY_COLUMNS} FROM transactions {where_sql} {order_sql} LIMIT ?");
    let rows = db.query_all(&sql, &params).await?;
    Ok(rows
        .iter()
        .map(map_transaction_row)
        .filter(|tx| is_tx_visible_to_key(tx, key))
        .collect())
}

pub async fn query_open_api_payment_links(
    db: &dyn DbExecutor,
    key: &OpenApiKeyFilterConfig,
    status_filter: Option<&str>,
    limit: i64,
    now_iso: &str,
) -> Result<Vec<PaymentLinkRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let clean_status = status_filter
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let safe_limit = limit.clamp(1, 100);
    let fetch_cap = if clean_status.is_some() || !key.order_prefixes.is_empty() {
        250
    } else {
        safe_limit
    };

    let mut params: Vec<DbValue> = Vec::new();
    let where_sql = if !key.allowed_banks.is_empty() {
        let placeholders = vec!["?"; key.allowed_banks.len()].join(", ");
        for b in &key.allowed_banks {
            params.push(DbValue::Text(b.clone()));
        }
        format!("WHERE bank_code IN ({placeholders})")
    } else {
        String::new()
    };
    params.push(DbValue::Integer(fetch_cap));

    let sql = format!("SELECT * FROM payment_links {where_sql} ORDER BY id DESC LIMIT ?");
    let rows = db.query_all(&sql, &params).await?;

    let mut out = Vec::new();
    for row in rows {
        let link = map_payment_link_row(&row);
        if !is_link_visible_to_key(&link, key) {
            continue;
        }
        let effective = compute_effective_payment_link_status(&link, now_iso);
        if let Some(ref st) = clean_status {
            let eff_str = serde_json::to_value(effective)
                .ok()
                .and_then(|v| v.as_str().map(ToString::to_string))
                .unwrap_or_default();
            if &eff_str != st {
                continue;
            }
        }
        out.push(link);
        if out.len() as i64 >= safe_limit {
            break;
        }
    }
    Ok(out)
}

pub async fn get_open_api_payment_link_by_slug_or_order(
    db: &dyn DbExecutor,
    key_param: &str,
    now_iso: &str,
) -> Result<Option<PaymentLinkRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let slug_param = key_param.trim().to_ascii_lowercase();
    let order_param = key_param.trim().to_ascii_uppercase();
    let row = db
        .query_one(
            "SELECT * FROM payment_links WHERE slug = ? OR order_code = ? LIMIT 1",
            &[DbValue::Text(slug_param), DbValue::Text(order_param)],
        )
        .await?;
    Ok(row.as_ref().map(map_payment_link_row))
}
