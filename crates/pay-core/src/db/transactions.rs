use crate::banks::find_bank;
use crate::db::auth::epoch_ms_to_iso;
use crate::db::executor::{
    row_i64, row_opt_i64, row_opt_str, row_str_or_empty, DbError, DbExecutor, DbRow, DbStatement,
    DbValue,
};
use crate::db::inbound::map_inbound_row;
use crate::db::schema::ensure_schema;
use crate::db::settings::list_bank_accounts;
use crate::db::webhooks::map_delivery_row;
use crate::types::{
    AccountBalanceSummary, DailySeriesPoint, DashboardSummary, TransactionDirection,
    TransactionRecord,
};
use crate::vietqr::normalize_account_number;
use chrono::{DateTime, FixedOffset, NaiveDate, TimeZone};
use regex_lite::Regex;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::Ordering;
use std::sync::OnceLock;

pub const TX_SUMMARY_COLUMNS: &str = "id, order_id, reference_code, amount, bank_code, bank_name, account_number, sender_name, transaction_type, transaction_date, description, balance_after, source, webhook_status, created_at";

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
        deliveries: None,
    }
}

#[derive(Debug, Clone, Default)]
pub struct TransactionQueryFilters {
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
            "SELECT {TX_SUMMARY_COLUMNS} FROM transactions {where_sql} ORDER BY transaction_date DESC, id DESC LIMIT ? OFFSET ?"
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
            "SELECT * FROM transactions WHERE id = ?",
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
    let rows = db
        .query_all(
            &format!(
                "SELECT {TX_SUMMARY_COLUMNS} FROM transactions {where_sql} ORDER BY transaction_date DESC, id DESC LIMIT 5000"
            ),
            &params,
        )
        .await?;

    let mut lines = vec![
        "ID,Thời gian,Ngân hàng,Số tài khoản,Loại,Số tiền (VND),Mã đơn,Mã tham chiếu,Người gửi,Nội dung,Nguồn,Trạng thái Webhook".to_string(),
    ];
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
        ];
        lines.push(row_cells.join(","));
    }
    Ok(format!("\u{FEFF}{}", lines.join("\r\n")))
}

fn vietnam_date_string(epoch_ms: i64) -> String {
    let vn_ms = epoch_ms + 7 * 3600 * 1000;
    let dt = DateTime::from_timestamp_millis(vn_ms).unwrap_or(DateTime::UNIX_EPOCH);
    dt.format("%Y-%m-%d").to_string()
}

fn resolve_account_summary_entry<'a>(
    acc_map: &'a mut BTreeMap<String, AccountBalanceSummary>,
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
    static MASKED_RE: OnceLock<Regex> = OnceLock::new();
    let masked_re = MASKED_RE.get_or_init(|| Regex::new(r"^[xX*]+(\d{4,})$").unwrap());
    let masked_suffix = masked_re
        .captures(&raw_acc)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str());

    let mut target_key: Option<String> = None;
    if !raw_acc.is_empty() {
        let exact_key = format!("{code}::{raw_acc}");
        if acc_map.contains_key(&exact_key) {
            target_key = Some(exact_key);
        } else if let Some(suf) = masked_suffix {
            for (k, item) in acc_map.iter() {
                if item.bank_code.to_uppercase() == code
                    && normalize_account_number(Some(&item.account_number)).ends_with(suf)
                {
                    target_key = Some(k.clone());
                    break;
                }
            }
        }
    }

    let key = target_key.unwrap_or_else(|| {
        format!(
            "{code}::{}",
            if raw_acc.is_empty() { "DEFAULT" } else { &raw_acc }
        )
    });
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
         WHERE transaction_date >= ?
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
                "SELECT * FROM bank_accounts ORDER BY is_default DESC, id ASC",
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

    let saved_accounts = list_bank_accounts(db, &now_iso).await?;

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
        let key = resolve_account_summary_entry(&mut acc_map, &code, acc.as_deref(), fallback_name);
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
        let key =
            resolve_account_summary_entry(&mut acc_map, &code, acc.as_deref(), bname.as_deref());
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

    Ok(DashboardSummary {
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
    })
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

    let mut sql = format!("SELECT {TX_SUMMARY_COLUMNS} FROM transactions WHERE transaction_type = 'credit'");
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
