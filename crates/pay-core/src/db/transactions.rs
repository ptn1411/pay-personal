use crate::account_aliases::match_account;
use crate::banks::find_bank;
use crate::db::auth::{epoch_ms_to_iso, parse_iso_to_epoch_ms};
use crate::db::executor::{
    row_i64, row_opt_i64, row_opt_str, row_str_or_empty, DbError, DbExecutor, DbRow, DbStatement,
    DbValue,
};
use crate::db::inbound::map_inbound_row;
use crate::db::links_accounts::{map_payment_link_row, reconcile_payment_link_for_transaction};
use crate::db::schema::ensure_schema;
use crate::db::settings::{map_bank_account_row, read_bank_accounts, BANK_ACCOUNTS_SQL};
use crate::db::webhooks::{map_delivery_row, recompute_transaction_webhook_status};
use crate::types::{
    AccountBalanceSummary, DailySeriesPoint, DashboardSummary, PaymentLinkRecord, PaymentLinkStatus,
    TransactionDirection, TransactionRecord,
};
use serde_json::{Map, Value};
use crate::vietqr::normalize_account_number;
use chrono::{DateTime, FixedOffset, NaiveDate, TimeZone};
use regex_lite::Regex;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::Ordering;
use std::sync::OnceLock;

pub const TX_SUMMARY_COLUMNS: &str = "id, order_id, reference_code, amount, bank_code, bank_name, account_number, sender_name, transaction_type, transaction_date, description, balance_after, source, webhook_status, exclude_from_report, created_at";
const TAGS: &str = "(SELECT json_group_array(json_object('id',g.id,'name',g.name,'color',g.color,'created_at',g.created_at))
    FROM transaction_tag_links l JOIN transaction_tags g ON g.id=l.tag_id
    WHERE l.transaction_id=transactions.id) AS tags_json";

pub fn map_transaction_row(row: &DbRow) -> TransactionRecord {
    let tx_type = if row_opt_str(row, "transaction_type").as_deref() == Some("debit") {
        TransactionDirection::Debit
    } else {
        TransactionDirection::Credit
    };
    TransactionRecord {
        id: row_i64(row, "id"),
        order_id: row_opt_str(row, "order_id"),
        reference_code: row_opt_str(row, "reference_code"),
        amount: row_i64(row, "amount"),
        bank_code: row_opt_str(row, "bank_code").unwrap_or_else(|| "OTHER".to_string()),
        bank_name: row_opt_str(row, "bank_name").unwrap_or_else(|| "Ngân hàng".to_string()),
        account_number: row_opt_str(row, "account_number"),
        sender_name: row_opt_str(row, "sender_name"),
        transaction_type: tx_type,
        transaction_date: row_str_or_empty(row, "transaction_date"),
        description: row_opt_str(row, "description"),
        balance_after: row_opt_i64(row, "balance_after"),
        source: row_opt_str(row, "source").unwrap_or_else(|| "email".to_string()),
        webhook_status: row_opt_str(row, "webhook_status").unwrap_or_else(|| "pending".to_string()),
        raw_data: row_opt_str(row, "raw_data"),
        created_at: row_str_or_empty(row, "created_at"),
        exclude_from_report: row_i64(row, "exclude_from_report") != 0,
        tags: row_opt_str(row, "tags_json").and_then(|s| serde_json::from_str(&s).ok()),
        deliveries: None,
    }
}

#[derive(Debug, Clone, Default)]
pub struct TransactionQueryFilters {
    pub tag_id: Option<i64>,
    pub tag_ids: Vec<i64>,
    pub all_tags: bool,
    pub report_visibility: Option<String>,
    pub page: Option<i64>,
    pub limit: Option<i64>,
    pub search: Option<String>,
    pub bank_code: Option<String>,
    pub tx_type: Option<String>,
    pub source: Option<String>,
    pub webhook_status: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
}

fn vn_date_start_utc_iso(ymd: &str) -> Option<String> {
    let trimmed = ymd.trim();
    if trimmed.len() != 10 {
        return None;
    }
    let date = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").ok()?;
    let offset = FixedOffset::east_opt(7 * 3600)?;
    let dt = offset
        .from_local_datetime(&date.and_hms_milli_opt(0, 0, 0, 0)?)
        .single()?;
    Some(epoch_ms_to_iso(dt.timestamp_millis()))
}

fn vn_date_end_utc_iso(ymd: &str) -> Option<String> {
    let trimmed = ymd.trim();
    if trimmed.len() != 10 {
        return None;
    }
    let date = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").ok()?;
    let offset = FixedOffset::east_opt(7 * 3600)?;
    let dt = offset
        .from_local_datetime(&date.and_hms_milli_opt(23, 59, 59, 999)?)
        .single()?;
    Some(epoch_ms_to_iso(dt.timestamp_millis()))
}

pub fn build_fts_match_query(raw_search: &str) -> Option<String> {
    let trimmed = raw_search.trim();
    if trimmed.chars().count() <= 1 {
        return None;
    }
    static MASKED_SUFFIX_RE: OnceLock<Regex> = OnceLock::new();
    let masked_re = MASKED_SUFFIX_RE.get_or_init(|| Regex::new(r"^[xX*_-]+\d{2,6}$").unwrap());
    if masked_re.is_match(trimmed) {
        return None;
    }

    // Extract alphanumeric / Unicode letter / '_' / '-' tokens (mirrors `[\p{L}\p{N}_-]+` in TS)
    let mut raw_tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in trimmed.chars() {
        if ch.is_alphanumeric() || ch == '_' || ch == '-' {
            cur.push(ch);
        } else if !cur.is_empty() {
            raw_tokens.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        raw_tokens.push(cur);
    }
    if raw_tokens.is_empty() {
        return None;
    }

    let mut tokens = Vec::new();
    for tok in raw_tokens {
        let core_len = tok.chars().filter(|&c| c != '_' && c != '-').count();
        if core_len < 2 {
            continue;
        }
        let clean = tok.replace('"', "");
        if !clean.is_empty() {
            tokens.push(format!("\"{clean}\"*"));
        }
        if tokens.len() >= 10 {
            break;
        }
    }

    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" AND "))
    }
}

pub fn build_transaction_where(
    filters: &TransactionQueryFilters,
    use_fts: bool,
) -> (String, Vec<DbValue>) {
    let mut clauses: Vec<&'static str> = Vec::new();
    let mut params: Vec<DbValue> = Vec::new();

    if let Some(ref bank) = filters.bank_code {
        let clean = bank.trim();
        if !clean.is_empty() {
            clauses.push("bank_code = ?");
            params.push(DbValue::Text(clean.to_uppercase()));
        }
    }
    if !filters.tag_ids.is_empty() {
        let mut ids = filters.tag_ids.clone();
        ids.sort_unstable();
        ids.dedup();
        params.push(DbValue::Text(serde_json::json!(ids).to_string()));
        if filters.all_tags {
            clauses.push("id IN (SELECT transaction_id FROM transaction_tag_links WHERE tag_id IN (SELECT value FROM json_each(?)) GROUP BY transaction_id HAVING COUNT(*) = ?)");
            params.push(DbValue::Integer(ids.len() as i64));
        } else {
            clauses.push("id IN (SELECT transaction_id FROM transaction_tag_links WHERE tag_id IN (SELECT value FROM json_each(?)))");
        }
    } else if let Some(id) = filters.tag_id.filter(|i| *i > 0) {
        clauses.push("id IN (SELECT transaction_id FROM transaction_tag_links WHERE tag_id = ?)");
        params.push(DbValue::Integer(id));
    }
    match filters.report_visibility.as_deref() {
        Some("hidden") => clauses.push("exclude_from_report = 1"),
        Some("visible") => clauses.push("exclude_from_report = 0"),
        _ => {}
    }
    if let Some(ref t) = filters.tx_type {
        if t == "credit" || t == "debit" {
            clauses.push("transaction_type = ?");
            params.push(DbValue::Text(t.clone()));
        }
    }
    if let Some(ref src) = filters.source {
        let clean = src.trim();
        if !clean.is_empty() {
            clauses.push("source = ?");
            params.push(DbValue::Text(clean.to_string()));
        }
    }
    if let Some(ref wh) = filters.webhook_status {
        let clean = wh.trim();
        if !clean.is_empty() {
            clauses.push("webhook_status = ?");
            params.push(DbValue::Text(clean.to_string()));
        }
    }
    if let Some(ref df) = filters.date_from {
        let clean = df.trim();
        if !clean.is_empty() {
            let start_iso =
                vn_date_start_utc_iso(clean).unwrap_or_else(|| format!("{clean}T00:00:00.000Z"));
            clauses.push("transaction_date >= ?");
            params.push(DbValue::Text(start_iso));
        }
    }
    if let Some(ref dt) = filters.date_to {
        let clean = dt.trim();
        if !clean.is_empty() {
            let end_iso =
                vn_date_end_utc_iso(clean).unwrap_or_else(|| format!("{clean}T23:59:59.999Z"));
            clauses.push("transaction_date <= ?");
            params.push(DbValue::Text(end_iso));
        }
    }
    if let Some(ref search) = filters.search {
        let raw_search = search.trim();
        if !raw_search.is_empty() {
            let fts_query = if use_fts {
                build_fts_match_query(raw_search)
            } else {
                None
            };
            if let Some(q) = fts_query {
                clauses.push(
                    "id IN (SELECT rowid FROM transactions_fts WHERE transactions_fts MATCH ?)",
                );
                params.push(DbValue::Text(q));
            } else {
                let mut escaped = String::with_capacity(raw_search.len());
                for ch in raw_search.chars() {
                    if matches!(ch, '\\' | '%' | '_') {
                        escaped.push('\\');
                    }
                    escaped.push(ch);
                }
                let like = format!("%{escaped}%");
                clauses.push(
                    "(order_id LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR account_number LIKE ? ESCAPE '\\' OR reference_code LIKE ? ESCAPE '\\' OR sender_name LIKE ? ESCAPE '\\')",
                );
                for _ in 0..5 {
                    params.push(DbValue::Text(like.clone()));
                }
            }
        }
    }

    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    (where_sql, params)
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ListTransactionsResult {
    pub data: Vec<TransactionRecord>,
    pub total: i64,
    pub page: i64,
    pub limit: i64,
}

pub async fn list_transactions(
    db: &dyn DbExecutor,
    filters: &TransactionQueryFilters,
    now_iso: &str,
) -> Result<ListTransactionsResult, DbError> {
    let fts_from_schema = ensure_schema(db, now_iso).await?;
    let use_fts = db
        .schema_flags()
        .map(|f| f.fts_available.load(Ordering::Relaxed))
        .unwrap_or(fts_from_schema);

    let page = filters.page.unwrap_or(1).max(1);
    let limit = filters.limit.unwrap_or(30).clamp(1, 200);
    let offset = (page - 1) * limit;
    let (where_sql, params) = build_transaction_where(filters, use_fts);

    let count_stmt = if where_sql.is_empty() {
        DbStatement::new(
            "SELECT total_count AS cnt FROM tx_global_stats WHERE id = 1",
            vec![],
        )
    } else {
        DbStatement::new(
            format!("SELECT COUNT(*) AS cnt FROM transactions {where_sql}"),
            params.clone(),
        )
    };

    let mut data_params = params;
    data_params.push(DbValue::Integer(limit));
    data_params.push(DbValue::Integer(offset));
    let data_stmt = DbStatement::new(
        format!(
            "SELECT {TX_SUMMARY_COLUMNS}, {TAGS} FROM transactions {where_sql} ORDER BY transaction_date DESC, id DESC LIMIT ? OFFSET ?"
        ),
        data_params,
    );

    let res = db.batch_query(&[count_stmt, data_stmt]).await?;
    let total = res
        .first()
        .and_then(|rows| rows.first())
        .map(|r| row_i64(r, "cnt"))
        .unwrap_or(0);
    let data = res
        .get(1)
        .map(|rows| rows.iter().map(map_transaction_row).collect())
        .unwrap_or_default();

    Ok(ListTransactionsResult {
        data,
        total,
        page,
        limit,
    })
}

pub async fn get_transaction_summary_row(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<Option<TransactionRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let row = db
        .query_one(
            &format!("SELECT {TX_SUMMARY_COLUMNS} FROM transactions WHERE id = ?"),
            &[DbValue::Integer(id)],
        )
        .await?;
    Ok(row.as_ref().map(map_transaction_row))
}

pub async fn get_transaction_detail(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<Option<TransactionRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let Some(row) = db
        .query_one(
            &format!("SELECT *, {TAGS} FROM transactions WHERE id = ?"),
            &[DbValue::Integer(id)],
        )
        .await?
    else {
        return Ok(None);
    };
    let mut tx = map_transaction_row(&row);
    let deliv_rows = db
        .query_all(
            "SELECT * FROM webhook_deliveries WHERE transaction_id = ? ORDER BY id DESC",
            &[DbValue::Integer(id)],
        )
        .await?;
    tx.deliveries = Some(deliv_rows.iter().map(map_delivery_row).collect());
    Ok(Some(tx))
}

#[derive(Debug)]
pub enum UpdateTransactionError {
    NotFound,
    Validation(String),
    Db(DbError),
}

impl From<DbError> for UpdateTransactionError {
    fn from(value: DbError) -> Self {
        Self::Db(value)
    }
}

#[derive(Debug, Clone)]
pub struct UpdateTransactionOutcome {
    pub transaction: TransactionRecord,
    pub updated_payment_links: Vec<PaymentLinkRecord>,
    pub core_changed: bool,
}

fn value_to_trimmed_string(val: &Value) -> Option<String> {
    match val {
        Value::Null => None,
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn value_to_f64(val: &Value) -> Option<f64> {
    match val {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                trimmed.parse::<f64>().ok()
            }
        }
        _ => None,
    }
}

fn truncate_chars(s: &str, max_len: usize) -> String {
    s.chars().take(max_len).collect()
}

fn normalize_nullable_string_patch(
    patch: &Map<String, Value>,
    key: &str,
    existing_val: Option<String>,
    max_len: usize,
    uppercase: bool,
) -> Option<String> {
    let Some(raw) = patch.get(key) else {
        return existing_val;
    };
    let trimmed = value_to_trimmed_string(raw)?;
    let bounded = truncate_chars(&trimmed, max_len);
    Some(if uppercase {
        bounded.to_uppercase()
    } else {
        bounded
    })
}

fn is_datetime_local_minute(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 16
        && b[0..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit)
        && b[10] == b'T'
        && b[11..13].iter().all(u8::is_ascii_digit)
        && b[13] == b':'
        && b[14..16].iter().all(u8::is_ascii_digit)
}

fn is_datetime_local_second(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 19
        && b[0..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit)
        && (b[10] == b'T' || b[10] == b' ')
        && b[11..13].iter().all(u8::is_ascii_digit)
        && b[13] == b':'
        && b[14..16].iter().all(u8::is_ascii_digit)
        && b[16] == b':'
        && b[17..19].iter().all(u8::is_ascii_digit)
}

fn normalize_transaction_date_patch(
    patch: &Map<String, Value>,
    existing_iso: &str,
) -> Result<String, UpdateTransactionError> {
    let Some(raw) = patch.get("transaction_date") else {
        return Ok(existing_iso.to_string());
    };
    let Some(trimmed) = value_to_trimmed_string(raw) else {
        return Err(UpdateTransactionError::Validation(
            "Thời gian giao dịch không hợp lệ".to_string(),
        ));
    };
    let normalized = if is_datetime_local_minute(&trimmed) {
        format!("{trimmed}:00+07:00")
    } else if is_datetime_local_second(&trimmed) {
        format!("{}+07:00", trimmed.replacen(' ', "T", 1))
    } else {
        trimmed
    };
    if parse_iso_to_epoch_ms(&normalized).is_none() {
        return Err(UpdateTransactionError::Validation(
            "Thời gian giao dịch không hợp lệ".to_string(),
        ));
    }
    Ok(normalized)
}

fn payment_link_status_str(status: PaymentLinkStatus) -> &'static str {
    match status {
        PaymentLinkStatus::Pending => "pending",
        PaymentLinkStatus::Underpaid => "underpaid",
        PaymentLinkStatus::Paid => "paid",
        PaymentLinkStatus::Overpaid => "overpaid",
        PaymentLinkStatus::Expired => "expired",
        PaymentLinkStatus::Cancelled => "cancelled",
    }
}

pub async fn update_transaction(
    db: &dyn DbExecutor,
    id: i64,
    patch: &Map<String, Value>,
    resend_webhooks: bool,
    now_iso: &str,
) -> Result<UpdateTransactionOutcome, UpdateTransactionError> {
    ensure_schema(db, now_iso).await?;
    let existing = get_transaction_detail(db, id, now_iso)
        .await?
        .ok_or(UpdateTransactionError::NotFound)?;

    if let Some(value) = patch.get("exclude_from_report") {
        let hidden = value.as_bool().ok_or_else(|| {
            UpdateTransactionError::Validation("Cờ ẩn không hợp lệ".to_string())
        })?;
        if patch.len() == 1 {
            db.execute(
                "UPDATE transactions SET exclude_from_report=? WHERE id=?",
                &[DbValue::Integer(i64::from(hidden)), DbValue::Integer(id)],
            ).await?;
            db.invalidate_dashboard();
            return Ok(UpdateTransactionOutcome {
                transaction: TransactionRecord { exclude_from_report: hidden, ..existing },
                updated_payment_links: Vec::new(),
                core_changed: false,
            });
        }
    }

    let next_amount = if let Some(raw) = patch.get("amount") {
        let Some(n) = value_to_f64(raw) else {
            return Err(UpdateTransactionError::Validation(
                "Số tiền giao dịch phải là số nguyên lớn hơn 0".to_string(),
            ));
        };
        if !n.is_finite() {
            return Err(UpdateTransactionError::Validation(
                "Số tiền giao dịch phải là số nguyên lớn hơn 0".to_string(),
            ));
        }
        let rounded_f = n.round();
        if rounded_f <= 0.0 || rounded_f > 1_000_000_000_000.0 {
            return Err(UpdateTransactionError::Validation(
                "Số tiền giao dịch phải là số nguyên lớn hơn 0".to_string(),
            ));
        }
        rounded_f as i64
    } else {
        existing.amount
    };

    let next_type = if let Some(raw) = patch.get("transaction_type") {
        match value_to_trimmed_string(raw)
            .map(|s| s.to_lowercase())
            .as_deref()
        {
            Some("credit") => TransactionDirection::Credit,
            Some("debit") => TransactionDirection::Debit,
            _ => {
                return Err(UpdateTransactionError::Validation(
                    "Loại giao dịch không hợp lệ".to_string(),
                ));
            }
        }
    } else {
        existing.transaction_type
    };

    let mut next_bank_code = if let Some(raw) = patch.get("bank_code") {
        let code = value_to_trimmed_string(raw)
            .map(|s| truncate_chars(&s, 24).to_uppercase())
            .unwrap_or_default();
        if code.is_empty() {
            return Err(UpdateTransactionError::Validation(
                "Mã ngân hàng không được để trống".to_string(),
            ));
        }
        code
    } else {
        existing.bank_code.clone()
    };

    let mut next_bank_name =
        if let Some(name) = patch.get("bank_name").and_then(value_to_trimmed_string) {
            truncate_chars(&name, 80)
        } else if next_bank_code != existing.bank_code {
            find_bank(Some(&next_bank_code))
                .map(|b| b.short_name.to_string())
                .unwrap_or_else(|| next_bank_code.clone())
        } else {
            existing.bank_name.clone()
        };

    let mut next_account = normalize_nullable_string_patch(
        patch,
        "account_number",
        existing.account_number.clone(),
        60,
        false,
    );
    if patch.contains_key("account_number") && next_account.is_some() {
        let saved = read_bank_accounts(db).await?;
        if let Some(a) = match_account(&next_bank_code, next_account.as_deref(), &saved) {
            next_bank_code = a.bank_code.clone();
            next_bank_name = a.bank_name.clone();
            next_account = Some(a.account_number.clone());
        }
    }
    let next_order_id =
        normalize_nullable_string_patch(patch, "order_id", existing.order_id.clone(), 64, true);
    let next_ref = normalize_nullable_string_patch(
        patch,
        "reference_code",
        existing.reference_code.clone(),
        80,
        false,
    );
    let next_sender =
        normalize_nullable_string_patch(patch, "sender_name", existing.sender_name.clone(), 120, false);
    let next_description =
        normalize_nullable_string_patch(patch, "description", existing.description.clone(), 500, false);

    let next_balance = if let Some(raw) = patch.get("balance_after") {
        match value_to_trimmed_string(raw) {
            None => None,
            Some(_) => {
                let Some(nb) = value_to_f64(raw) else {
                    return Err(UpdateTransactionError::Validation(
                        "Số dư sau giao dịch không hợp lệ".to_string(),
                    ));
                };
                if !nb.is_finite() {
                    return Err(UpdateTransactionError::Validation(
                        "Số dư sau giao dịch không hợp lệ".to_string(),
                    ));
                }
                let rounded_bal = nb.round();
                if !(0.0..=10_000_000_000_000.0).contains(&rounded_bal) {
                    return Err(UpdateTransactionError::Validation(
                        "Số dư sau giao dịch không hợp lệ".to_string(),
                    ));
                }
                Some(rounded_bal as i64)
            }
        }
    } else {
        existing.balance_after
    };

    let next_date = normalize_transaction_date_patch(patch, &existing.transaction_date)?;

    let core_changed = next_amount != existing.amount
        || next_type != existing.transaction_type
        || next_bank_code != existing.bank_code
        || next_bank_name != existing.bank_name
        || next_account != existing.account_number
        || next_order_id != existing.order_id
        || next_ref != existing.reference_code
        || next_sender != existing.sender_name
        || next_description != existing.description
        || next_balance != existing.balance_after
        || next_date != existing.transaction_date;

    let next_type_str = match next_type {
        TransactionDirection::Credit => "credit",
        TransactionDirection::Debit => "debit",
    };

    db.execute(
        "UPDATE transactions
         SET amount = ?, transaction_type = ?, bank_code = ?, bank_name = ?, account_number = ?,
             order_id = ?, reference_code = ?, sender_name = ?, description = ?, balance_after = ?, transaction_date = ?, exclude_from_report = COALESCE(?,exclude_from_report)
         WHERE id = ?",
        &[
            DbValue::Integer(next_amount),
            DbValue::Text(next_type_str.to_string()),
            DbValue::Text(next_bank_code.clone()),
            DbValue::Text(next_bank_name.clone()),
            DbValue::from(next_account.clone()),
            DbValue::from(next_order_id.clone()),
            DbValue::from(next_ref.clone()),
            DbValue::from(next_sender.clone()),
            DbValue::from(next_description.clone()),
            DbValue::from(next_balance),
            DbValue::Text(next_date.clone()),
            DbValue::from(patch.get("exclude_from_report").and_then(|v| v.as_bool()).map(i64::from)),
            DbValue::Integer(id),
        ],
    )
    .await?;

    db.invalidate_dashboard();
    let mut updated_links = Vec::new();
    let mut next_tx = TransactionRecord {
        exclude_from_report: patch.get("exclude_from_report").and_then(|v| v.as_bool()).unwrap_or(existing.exclude_from_report),
        tags: existing.tags.clone(),
        id: existing.id,
        order_id: next_order_id,
        reference_code: next_ref,
        amount: next_amount,
        bank_code: next_bank_code,
        bank_name: next_bank_name,
        account_number: next_account,
        sender_name: next_sender,
        transaction_type: next_type,
        transaction_date: next_date,
        description: next_description,
        balance_after: next_balance,
        source: existing.source.clone(),
        webhook_status: existing.webhook_status.clone(),
        raw_data: existing.raw_data.clone(),
        created_at: existing.created_at.clone(),
        deliveries: None,
    };

    if let Some(prev_link_row) = db
        .query_one(
            "SELECT * FROM payment_links WHERE matched_tx_id = ? AND status != 'cancelled' LIMIT 1",
            &[DbValue::Integer(id)],
        )
        .await?
    {
        let prev_link = map_payment_link_row(&prev_link_row);
        let old_contrib = if existing.transaction_type == TransactionDirection::Credit {
            existing.amount.max(0)
        } else {
            0
        };
        let still_matches = next_tx.transaction_type == TransactionDirection::Credit
            && next_tx
                .order_id
                .as_deref()
                .map(|o| o.eq_ignore_ascii_case(&prev_link.order_code))
                .unwrap_or(true);
        let next_contrib = if still_matches {
            next_tx.amount.max(0)
        } else {
            0
        };
        let next_paid = (prev_link.paid_amount - old_contrib + next_contrib).max(0);

        let next_status = if next_paid <= 0 {
            if prev_link
                .expires_at
                .as_deref()
                .map(|exp| exp <= now_iso)
                .unwrap_or(false)
            {
                PaymentLinkStatus::Expired
            } else {
                PaymentLinkStatus::Pending
            }
        } else if prev_link.expected_amount <= 0 {
            PaymentLinkStatus::Paid
        } else if next_paid < prev_link.expected_amount {
            PaymentLinkStatus::Underpaid
        } else if next_paid > prev_link.expected_amount {
            PaymentLinkStatus::Overpaid
        } else {
            PaymentLinkStatus::Paid
        };

        let is_fully_paid = if prev_link.expected_amount <= 0 {
            next_paid > 0
        } else {
            next_paid >= prev_link.expected_amount
        };
        let next_matched_tx_id = if next_paid <= 0 {
            None
        } else if still_matches {
            Some(id)
        } else if prev_link.matched_tx_id == Some(id) {
            None
        } else {
            prev_link.matched_tx_id
        };
        let next_paid_at = if next_paid <= 0 {
            None
        } else if is_fully_paid {
            prev_link.paid_at.clone().or_else(|| Some(now_iso.to_string()))
        } else {
            prev_link.paid_at.clone()
        };

        db.execute(
            "UPDATE payment_links
             SET paid_amount = ?, status = ?, matched_tx_id = ?, paid_at = ?, updated_at = ?
             WHERE id = ?",
            &[
                DbValue::Integer(next_paid),
                DbValue::Text(payment_link_status_str(next_status).to_string()),
                DbValue::from(next_matched_tx_id),
                DbValue::from(next_paid_at),
                DbValue::Text(now_iso.to_string()),
                DbValue::Integer(prev_link.id),
            ],
        )
        .await?;

        if let Some(refreshed_row) = db
            .query_one(
                "SELECT * FROM payment_links WHERE id = ?",
                &[DbValue::Integer(prev_link.id)],
            )
            .await?
        {
            updated_links.push(map_payment_link_row(&refreshed_row));
        }

        if !still_matches && next_tx.transaction_type == TransactionDirection::Credit {
            if let Some(newly_matched) =
                reconcile_payment_link_for_transaction(db, &mut next_tx, now_iso).await?
            {
                updated_links.push(newly_matched);
            }
        }
    } else if next_tx.transaction_type == TransactionDirection::Credit {
        if let Some(newly_matched) =
            reconcile_payment_link_for_transaction(db, &mut next_tx, now_iso).await?
        {
            updated_links.push(newly_matched);
        }
    }

    if core_changed || resend_webhooks {
        let sup = db
            .execute(
                "UPDATE webhook_deliveries
                 SET status = 'dead',
                     error_code = 'SUPERSEDED',
                     error_message = 'Đã huỷ bản thử lại cũ do giao dịch được chỉnh sửa',
                     next_attempt_at = ?
                 WHERE transaction_id = ? AND status = 'pending'",
                &[DbValue::Text(now_iso.to_string()), DbValue::Integer(id)],
            )
            .await?;
        if sup.changes > 0 && !resend_webhooks {
            recompute_transaction_webhook_status(db, id).await?;
        }
    }

    let detail = get_transaction_detail(db, id, now_iso)
        .await?
        .unwrap_or(next_tx);

    Ok(UpdateTransactionOutcome {
        transaction: detail,
        updated_payment_links: updated_links,
        core_changed,
    })
}

pub async fn delete_transaction(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    db.batch(&[
        DbStatement::new(
            "DELETE FROM webhook_deliveries WHERE transaction_id = ?",
            vec![DbValue::Integer(id)],
        ),
        DbStatement::new(
            "DELETE FROM transactions WHERE id = ?",
            vec![DbValue::Integer(id)],
        ),
    ])
    .await?;
    db.invalidate_dashboard();
    Ok(())
}

pub async fn bulk_delete_transactions(
    db: &dyn DbExecutor,
    raw_ids: &[i64],
    now_iso: &str,
) -> Result<usize, DbError> {
    ensure_schema(db, now_iso).await?;
    let mut seen = std::collections::HashSet::new();
    let mut ids = Vec::new();
    for &id in raw_ids {
        if id > 0 && seen.insert(id) {
            ids.push(id);
            if ids.len() >= 500 {
                break;
            }
        }
    }
    if ids.is_empty() {
        return Ok(0);
    }
    let mut stmts = Vec::new();
    for chunk in ids.chunks(90) {
        let placeholders = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
        let params: Vec<DbValue> = chunk.iter().map(|&id| DbValue::Integer(id)).collect();
        stmts.push(DbStatement::new(
            format!("DELETE FROM webhook_deliveries WHERE transaction_id IN ({placeholders})"),
            params.clone(),
        ));
        stmts.push(DbStatement::new(
            format!("DELETE FROM transactions WHERE id IN ({placeholders})"),
            params,
        ));
    }
    db.batch(&stmts).await?;
    db.invalidate_dashboard();
    Ok(ids.len())
}

pub fn escape_csv_cell(raw: &str) -> String {
    let mut s = raw.to_string();
    let trimmed_ws = s.trim_start_matches(['\t', '\r', '\n', ' ']);
    let starts_formula = trimmed_ws.starts_with('=')
        || trimmed_ws.starts_with('+')
        || trimmed_ws.starts_with('-')
        || trimmed_ws.starts_with('@');
    let starts_ctrl_ws = s.starts_with('\t') || s.starts_with('\r') || s.starts_with('\n');
    if starts_formula || starts_ctrl_ws {
        s = format!("'{s}");
    }
    if s.contains('"') || s.contains(',') || s.contains('\r') || s.contains('\n') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s
    }
}

pub async fn export_transactions_csv(
    db: &dyn DbExecutor,
    filters: &TransactionQueryFilters,
    now_iso: &str,
) -> Result<String, DbError> {
    let fts_from_schema = ensure_schema(db, now_iso).await?;
    let use_fts = db
        .schema_flags()
        .map(|f| f.fts_available.load(Ordering::Relaxed))
        .unwrap_or(fts_from_schema);
    let (where_sql, params) = build_transaction_where(filters, use_fts);
    let mut lines = vec![
        "ID,Thời gian,Ngân hàng,Số tài khoản,Loại,Số tiền (VND),Mã đơn,Mã tham chiếu,Người gửi,Nội dung,Nguồn,Trạng thái Webhook,Thẻ,Ẩn khỏi báo cáo".to_string(),
    ];
    // Seek by date and id so a concurrent credit cannot shift exported pages.
    let mut cursor: Option<(String, i64)> = None;
    loop {
        let mut bindings = params.clone();
        let mut clause = where_sql.clone();
        if let Some((date, id)) = cursor.take() {
            clause.push_str(if where_sql.is_empty() { " WHERE " } else { " AND " });
            clause.push_str("(transaction_date, id) < (?, ?)");
            bindings.extend([DbValue::Text(date), DbValue::Integer(id)]);
        }
        let rows = db.query_all(
            &format!("SELECT {TX_SUMMARY_COLUMNS}, {TAGS} FROM transactions {clause} ORDER BY transaction_date DESC, id DESC LIMIT 1000"),
            &bindings,
        ).await?;
        for r in &rows {
            let tx = map_transaction_row(r);
            let tx_type_str = match tx.transaction_type {
                TransactionDirection::Debit => "debit",
                TransactionDirection::Credit => "credit",
            };
            let row_cells = [
                tx.id.to_string(),
                escape_csv_cell(&tx.transaction_date),
                escape_csv_cell(&tx.bank_code),
                escape_csv_cell(tx.account_number.as_deref().unwrap_or("")),
                escape_csv_cell(tx_type_str),
                tx.amount.to_string(),
                escape_csv_cell(tx.order_id.as_deref().unwrap_or("")),
                escape_csv_cell(tx.reference_code.as_deref().unwrap_or("")),
                escape_csv_cell(tx.sender_name.as_deref().unwrap_or("")),
                escape_csv_cell(tx.description.as_deref().unwrap_or("")),
                escape_csv_cell(&tx.source),
                escape_csv_cell(&tx.webhook_status),
                escape_csv_cell(&tx.tags.unwrap_or_default().iter().map(|t| t.name.as_str()).collect::<Vec<_>>().join(" | ")),
                if tx.exclude_from_report { "Có" } else { "Không" }.to_string(),
            ];
            lines.push(row_cells.join(","));
        }
        if rows.len() < 1000 {
            break;
        }
        let last = &rows[rows.len() - 1];
        cursor = Some((row_str_or_empty(last, "transaction_date"), row_i64(last, "id")));
    }
    Ok(format!("\u{FEFF}{}", lines.join("\r\n")))
}

fn vietnam_date_string(epoch_ms: i64) -> String {
    let vn_ms = epoch_ms + 7 * 3600 * 1000;
    let dt = DateTime::from_timestamp_millis(vn_ms).unwrap_or(DateTime::UNIX_EPOCH);
    dt.format("%Y-%m-%d").to_string()
}

fn resolve_account_summary_entry(
    saved: &[crate::types::BankAccountRecord],
    acc_map: &mut BTreeMap<String, AccountBalanceSummary>,
    raw_bank_code: &str,
    raw_account_number: Option<&str>,
    fallback_bank_name: Option<&str>,
) -> String {
    let code = if raw_bank_code.trim().is_empty() {
        "OTHER".to_string()
    } else {
        raw_bank_code.trim().to_uppercase()
    };
    let raw_acc = normalize_account_number(raw_account_number);
    if let Some(a) = match_account(&code, Some(&raw_acc), saved) {
        return format!("{}::{}", a.bank_code.to_uppercase(), a.account_number);
    }
    let key = format!(
        "{code}::{}",
        if raw_acc.is_empty() {
            "DEFAULT"
        } else {
            &raw_acc
        }
    );
    if !acc_map.contains_key(&key) {
        let bank_name = fallback_bank_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| find_bank(Some(&code)).map(|b| b.short_name.to_string()))
            .unwrap_or_else(|| code.clone());
        acc_map.insert(
            key.clone(),
            AccountBalanceSummary {
                bank_code: code,
                bank_name,
                account_number: if raw_acc.is_empty() {
                    "Chưa rõ STK".to_string()
                } else {
                    raw_acc
                },
                account_holder: None,
                latest_balance: None,
                today_credit: 0,
                today_debit: 0,
                today_count: 0,
                last_tx_at: None,
            },
        );
    }
    key
}

pub async fn get_dashboard_summary(
    db: &dyn DbExecutor,
    now_ms: i64,
) -> Result<DashboardSummary, DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_schema(db, &now_iso).await?;
    let cache = db.isolate_cache();
    let version = cache.map(|c| c.dashboard_version.load(Ordering::Relaxed));
    if let Some(c) = cache {
        if let Ok(entry) = c.dashboard.lock() {
            if let Some((expiry, summary)) = entry.as_ref() {
                if now_ms < *expiry {
                    return Ok(summary.clone());
                }
            }
        }
    }
    let today_vn = vietnam_date_string(now_ms);
    let seven_days_ymd = vietnam_date_string(now_ms - 6 * 24 * 3600 * 1000);
    let seven_days_start = vn_date_start_utc_iso(&seven_days_ymd)
        .unwrap_or_else(|| format!("{seven_days_ymd}T00:00:00.000Z"));

    let results = db
        .batch_query(&[
            DbStatement::new(
                "SELECT total_count, wh_success_count, wh_failed_count FROM tx_global_stats WHERE id = 1",
                vec![],
            ),
            DbStatement::new(
                "SELECT COUNT(*) AS cnt FROM webhooks WHERE is_active = 1",
                vec![],
            ),
            DbStatement::new(
                format!(
                    "SELECT {TX_SUMMARY_COLUMNS} FROM transactions ORDER BY transaction_date DESC, id DESC LIMIT 10"
                ),
                vec![],
            ),
            DbStatement::new(
                r#"SELECT
          substr(datetime(transaction_date, '+7 hours'), 1, 10) AS vn_day,
          transaction_type,
          bank_code,
          COALESCE(account_number, '') AS acc_num,
          SUM(amount) AS total_amt,
          COUNT(*) AS tx_cnt
         FROM transactions
         WHERE transaction_date >= ? AND exclude_from_report = 0
         GROUP BY vn_day, transaction_type, bank_code, acc_num"#,
                vec![DbValue::Text(seven_days_start)],
            ),
            DbStatement::new(
                r#"SELECT id, channel, external_event_id, status, sender, recipient, subject, preview, payload_json, error_message, transaction_id, received_at, processed_at
       FROM inbound_events
       WHERE status = 'forward_confirmation'
       ORDER BY id DESC LIMIT 5"#,
                vec![],
            ),
            DbStatement::new(
                BANK_ACCOUNTS_SQL,
                vec![],
            ),
            DbStatement::new(
                "SELECT bank_code, account_number, MAX(transaction_date) AS last_tx_at FROM transactions GROUP BY bank_code, account_number",
                vec![],
            ),
            DbStatement::new(
                r#"WITH ranked_bal AS (
        SELECT bank_code, account_number, bank_name, balance_after, transaction_date,
          ROW_NUMBER() OVER (PARTITION BY bank_code, account_number ORDER BY transaction_date DESC, id DESC) AS rn
        FROM transactions
        WHERE balance_after IS NOT NULL
      )
      SELECT bank_code, account_number, bank_name, balance_after, transaction_date
      FROM ranked_bal
      WHERE rn = 1"#,
                vec![],
            ),
        ])
        .await?;

    let stats_row = results[0].first();
    let total_count = stats_row.map(|r| row_i64(r, "total_count")).unwrap_or(0);
    let wh_ok = stats_row
        .map(|r| row_i64(r, "wh_success_count"))
        .unwrap_or(0);
    let wh_fail = stats_row
        .map(|r| row_i64(r, "wh_failed_count"))
        .unwrap_or(0);
    let active_webhooks_count = results[1]
        .first()
        .map(|r| row_i64(r, "cnt"))
        .unwrap_or(0);
    let recent_transactions: Vec<TransactionRecord> =
        results[2].iter().map(map_transaction_row).collect();
    let pending_confirmations = results[4]
        .iter()
        .map(|r| map_inbound_row(r, true))
        .collect();

    let saved_accounts: Vec<_> = results[5].iter().map(map_bank_account_row).collect();

    let mut series_map: BTreeMap<String, DailySeriesPoint> = BTreeMap::new();
    let mut series_order = Vec::with_capacity(7);
    for i in (0..=6).rev() {
        let d = vietnam_date_string(now_ms - i * 24 * 3600 * 1000);
        series_order.push(d.clone());
        series_map.insert(
            d.clone(),
            DailySeriesPoint {
                date: d,
                credit: 0,
                debit: 0,
                count: 0,
            },
        );
    }

    let mut acc_map: BTreeMap<String, AccountBalanceSummary> = BTreeMap::new();
    let mut acc_order: Vec<String> = Vec::new();
    for acc in &saved_accounts {
        let clean_acc = normalize_account_number(Some(&acc.account_number));
        let key = format!("{}::{clean_acc}", acc.bank_code.to_uppercase());
        if !acc_map.contains_key(&key) {
            acc_order.push(key.clone());
        }
        acc_map.insert(
            key,
            AccountBalanceSummary {
                bank_code: acc.bank_code.clone(),
                bank_name: acc.bank_name.clone(),
                account_number: clean_acc,
                account_holder: Some(acc.account_holder.clone()),
                latest_balance: None,
                today_credit: 0,
                today_debit: 0,
                today_count: 0,
                last_tx_at: None,
            },
        );
    }

    let mut recent_bank_names: HashMap<String, String> = HashMap::new();
    for tx in &recent_transactions {
        let code = tx.bank_code.to_uppercase();
        recent_bank_names
            .entry(code)
            .or_insert_with(|| tx.bank_name.clone());
    }

    for r in &results[6] {
        let code = row_opt_str(r, "bank_code")
            .unwrap_or_else(|| "OTHER".to_string())
            .to_uppercase();
        let acc = row_opt_str(r, "account_number");
        let last_tx = row_opt_str(r, "last_tx_at");
        let fallback_name = recent_bank_names.get(&code).map(String::as_str);
        let key = resolve_account_summary_entry(
            &saved_accounts,
            &mut acc_map,
            &code,
            acc.as_deref(),
            fallback_name,
        );
        if !acc_order.contains(&key) {
            acc_order.push(key.clone());
        }
        if let Some(entry) = acc_map.get_mut(&key) {
            if let Some(lt) = last_tx {
                let replace = entry
                    .last_tx_at
                    .as_ref()
                    .is_none_or(|prev| lt.as_str() > prev.as_str());
                if replace {
                    entry.last_tx_at = Some(lt);
                }
            }
        }
    }

    let mut latest_bal_dates: HashMap<String, String> = HashMap::new();
    for r in &results[7] {
        let Some(bal) = row_opt_i64(r, "balance_after") else {
            continue;
        };
        let code = row_str_or_empty(r, "bank_code");
        let acc = row_opt_str(r, "account_number");
        let bname = row_opt_str(r, "bank_name");
        let tx_date = row_str_or_empty(r, "transaction_date");
        let key = resolve_account_summary_entry(
            &saved_accounts,
            &mut acc_map,
            &code,
            acc.as_deref(),
            bname.as_deref(),
        );
        if !acc_order.contains(&key) {
            acc_order.push(key.clone());
        }
        let replace = latest_bal_dates
            .get(&key)
            .is_none_or(|prev| tx_date.as_str() > prev.as_str());
        if replace {
            latest_bal_dates.insert(key.clone(), tx_date);
            if let Some(entry) = acc_map.get_mut(&key) {
                entry.latest_balance = Some(bal);
            }
        }
    }

    let mut today_credit = 0i64;
    let mut today_debit = 0i64;
    let mut today_count = 0i64;

    for r in &results[3] {
        let vn_day = row_str_or_empty(r, "vn_day");
        let tx_type = row_str_or_empty(r, "transaction_type");
        let bank_code = row_str_or_empty(r, "bank_code");
        let acc_num = row_str_or_empty(r, "acc_num");
        let amt = row_i64(r, "total_amt");
        let cnt = row_i64(r, "tx_cnt");

        if let Some(bucket) = series_map.get_mut(&vn_day) {
            if tx_type == "debit" {
                bucket.debit += amt;
            } else {
                bucket.credit += amt;
            }
            bucket.count += cnt;
        }
        if vn_day == today_vn {
            if tx_type == "debit" {
                today_debit += amt;
            } else {
                today_credit += amt;
            }
            today_count += cnt;

            let code = if bank_code.is_empty() {
                "OTHER".to_string()
            } else {
                bank_code.to_uppercase()
            };
            let fallback_name = recent_bank_names.get(&code).map(String::as_str);
            let key = resolve_account_summary_entry(
                &saved_accounts,
                &mut acc_map,
                &code,
                if acc_num.is_empty() {
                    None
                } else {
                    Some(&acc_num)
                },
                fallback_name,
            );
            if !acc_order.contains(&key) {
                acc_order.push(key.clone());
            }
            if let Some(entry) = acc_map.get_mut(&key) {
                if tx_type == "debit" {
                    entry.today_debit += amt;
                } else {
                    entry.today_credit += amt;
                }
                entry.today_count += cnt;
            }
        }
    }

    let wh_denom = wh_ok + wh_fail;
    let webhook_success_rate = if wh_denom > 0 {
        ((wh_ok as f64 / wh_denom as f64) * 100.0).round() as i64
    } else {
        100
    };

    let daily_series = series_order
        .into_iter()
        .filter_map(|d| series_map.remove(&d))
        .collect();
    let account_summaries = acc_order
        .into_iter()
        .filter_map(|k| acc_map.remove(&k))
        .collect();

    let summary = DashboardSummary {
        today_credit,
        today_debit,
        today_count,
        total_count,
        webhook_success_count: wh_ok,
        webhook_failed_count: wh_fail,
        webhook_success_rate,
        active_webhooks_count,
        daily_series,
        pending_confirmations,
        recent_transactions,
        account_summaries,
    };
    if let Some(c) = cache {
        if let Ok(mut entry) = c.dashboard.lock() {
            // A write during the batch must not repopulate the cache with an old snapshot.
            if version == Some(c.dashboard_version.load(Ordering::Relaxed)) {
                let midnight = 86_400_000 - (now_ms + 7 * 3_600_000).rem_euclid(86_400_000);
                let ttl = crate::db::executor::ISOLATE_CACHE_TTL_MS.min(midnight);
                *entry = Some((now_ms + ttl, summary.clone()));
            }
        }
    }
    Ok(summary)
}

#[derive(Debug, Clone, Default)]
pub struct SepayApiTxFilters<'a> {
    pub account_number: Option<&'a str>,
    pub transaction_date_min: Option<&'a str>,
    pub transaction_date_max: Option<&'a str>,
    pub since_id: Option<i64>,
    pub limit: Option<i64>,
    pub reference_number: Option<&'a str>,
    pub amount_in: Option<i64>,
    pub amount_out: Option<i64>,
}

fn parse_sepay_date_filter(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = if trimmed.contains('T') || trimmed.contains('+') || trimmed.ends_with('Z') {
        trimmed.replace(' ', "T")
    } else {
        format!("{}+07:00", trimmed.replace(' ', "T"))
    };
    DateTime::parse_from_rfc3339(&normalized)
        .ok()
        .map(|dt| epoch_ms_to_iso(dt.timestamp_millis()))
}

pub async fn list_sepay_api_transactions(
    db: &dyn DbExecutor,
    filters: SepayApiTxFilters<'_>,
    now_iso: &str,
) -> Result<Vec<TransactionRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let mut clauses: Vec<&'static str> = Vec::new();
    let mut params: Vec<DbValue> = Vec::new();

    if let Some(acc) = filters.account_number.map(str::trim).filter(|s| !s.is_empty()) {
        clauses.push("(account_number = ? OR account_number LIKE ?)");
        params.push(DbValue::Text(acc.to_string()));
        let suffix: String = acc
            .chars()
            .rev()
            .take(6)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        params.push(DbValue::Text(format!("%{suffix}")));
    }
    if let Some(since_id) = filters.since_id {
        if since_id > 0 {
            clauses.push("id > ?");
            params.push(DbValue::Integer(since_id));
        }
    }
    if let Some(ref_num) = filters.reference_number.map(str::trim).filter(|s| !s.is_empty()) {
        clauses.push("reference_code = ?");
        params.push(DbValue::Text(ref_num.to_string()));
    }
    if let Some(amt_in) = filters.amount_in.filter(|&a| a > 0) {
        clauses.push("transaction_type = 'credit' AND amount = ?");
        params.push(DbValue::Integer(amt_in));
    }
    if let Some(amt_out) = filters.amount_out.filter(|&a| a > 0) {
        clauses.push("transaction_type = 'debit' AND amount = ?");
        params.push(DbValue::Integer(amt_out));
    }
    if let Some(dmin) = filters.transaction_date_min.and_then(parse_sepay_date_filter) {
        clauses.push("transaction_date >= ?");
        params.push(DbValue::Text(dmin));
    }
    if let Some(dmax) = filters.transaction_date_max.and_then(parse_sepay_date_filter) {
        clauses.push("transaction_date <= ?");
        params.push(DbValue::Text(dmax));
    }

    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let limit = filters.limit.unwrap_or(50).clamp(1, 200);
    params.push(DbValue::Integer(limit));

    let rows = db
        .query_all(
            &format!("SELECT {TX_SUMMARY_COLUMNS} FROM transactions {where_sql} ORDER BY id DESC LIMIT ?"),
            &params,
        )
        .await?;
    Ok(rows.iter().map(map_transaction_row).collect())
}

pub async fn list_staff_credit_transactions(
    db: &dyn DbExecutor,
    allowed_banks: &[String],
    limit: i64,
    now_iso: &str,
) -> Result<Vec<TransactionRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let capped = limit.clamp(1, 100);
    let normalized_banks: Vec<String> = allowed_banks
        .iter()
        .map(|b| b.trim().to_uppercase())
        .filter(|b| !b.is_empty())
        .collect();

    let mut sql = format!("SELECT {TX_SUMMARY_COLUMNS} FROM transactions WHERE transaction_type = 'credit' AND source != 'import'");
    let mut params: Vec<DbValue> = Vec::new();
    if !normalized_banks.is_empty() {
        let placeholders = normalized_banks
            .iter()
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(", ");
        sql.push_str(&format!(" AND bank_code IN ({placeholders})"));
        for b in normalized_banks {
            params.push(DbValue::Text(b));
        }
    }
    sql.push_str(" ORDER BY transaction_date DESC, id DESC LIMIT ?");
    params.push(DbValue::Integer(capped));

    let rows = db.query_all(&sql, &params).await?;
    Ok(rows
        .iter()
        .map(|r| {
            let mut tx = map_transaction_row(r);
            tx.balance_after = None;
            tx.raw_data = None;
            tx
        })
        .collect())
}
