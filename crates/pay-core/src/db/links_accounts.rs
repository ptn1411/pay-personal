use crate::banks::find_bank;
use crate::crypto::generate_random_secret;
use crate::db::auth::{epoch_ms_to_iso, parse_iso_to_epoch_ms};
use crate::db::executor::{
    row_i64, row_opt_i64, row_opt_str, row_str_or_empty, DbError, DbExecutor, DbRow, DbStatement,
    DbValue, ISOLATE_CACHE_TTL_MS,
};
use crate::db::schema::ensure_schema;
use crate::db::settings::list_bank_accounts;
use crate::types::{
    AppSettings, BankAccountRecord, OrderLineItem, PaymentLinkRecord, PaymentLinkStatus,
    PublicPaymentCheckout, TransactionDirection, TransactionRecord,
};
use crate::vietqr::normalize_account_number;
use regex_lite::Regex;
use std::collections::HashSet;
use std::sync::OnceLock;

pub async fn add_bank_account(
    db: &dyn DbExecutor,
    bank_code: &str,
    account_number: &str,
    account_holder: &str,
    default_prefix: Option<&str>,
    is_default: bool,
    now_iso: &str,
) -> Result<Vec<BankAccountRecord>, String> {
    add_bank_account_with_aliases(
        db,
        bank_code,
        account_number,
        account_holder,
        default_prefix,
        is_default,
        None,
        now_iso,
    )
    .await
}

// The insert and alias rows run in the same D1 transaction. For a new account,
// the largest AUTOINCREMENT id is the row just inserted by this batch.
fn alias_statement(id: Option<i64>, raw: &serde_json::Value) -> Result<DbStatement, String> {
    let aliases = crate::account_aliases::parse_aliases(raw)?;
    Ok(DbStatement::new(
        "INSERT INTO bank_account_aliases (account_id, position, bank_code, alias_key, alias)
      SELECT b.id, j.key, b.bank_code, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]')
      FROM bank_accounts b, json_each(?) j WHERE b.id = COALESCE(?, (SELECT MAX(id) FROM bank_accounts))",
        vec![DbValue::Text(serde_json::json!(aliases).to_string()), DbValue::from(id)],
    ))
}

fn account_error(e: DbError) -> String {
    if e.0
        .contains("UNIQUE constraint failed: bank_account_aliases")
    {
        "Bí danh đã được dùng cho tài khoản khác trong cùng ngân hàng.".into()
    } else {
        e.to_string()
    }
}

pub async fn update_account_aliases(
    db: &dyn DbExecutor,
    id: i64,
    aliases: &serde_json::Value,
    now_iso: &str,
) -> Result<Option<Vec<BankAccountRecord>>, String> {
    ensure_schema(db, now_iso).await.map_err(account_error)?;
    if db
        .query_one(
            "SELECT id FROM bank_accounts WHERE id = ?",
            &[DbValue::Integer(id)],
        )
        .await
        .map_err(account_error)?
        .is_none()
    {
        return Ok(None);
    }
    db.batch(&[
        DbStatement::new(
            "DELETE FROM bank_account_aliases WHERE account_id = ?",
            vec![DbValue::Integer(id)],
        ),
        alias_statement(Some(id), aliases)?,
    ])
    .await
    .map_err(account_error)?;
    if let Some(cache) = db.isolate_cache() {
        cache.clear_bank_accounts();
    }
    list_bank_accounts(db, now_iso)
        .await
        .map(Some)
        .map_err(account_error)
}

#[allow(clippy::too_many_arguments)]
pub async fn add_bank_account_with_aliases(
    db: &dyn DbExecutor,
    bank_code: &str,
    account_number: &str,
    account_holder: &str,
    default_prefix: Option<&str>,
    is_default: bool,
    aliases: Option<&serde_json::Value>,
    now_iso: &str,
) -> Result<Vec<BankAccountRecord>, String> {
    ensure_schema(db, now_iso)
        .await
        .map_err(|e| e.to_string())?;
    let bank = find_bank(Some(bank_code));
    let acc_num = normalize_account_number(Some(account_number));
    let holder = account_holder.trim().to_uppercase();
    let (Some(bank), false, false) = (bank, acc_num.is_empty(), holder.is_empty()) else {
        return Err("Vui lòng chọn ngân hàng, số tài khoản và tên chủ tài khoản".to_string());
    };
    let prefix = default_prefix
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("DH")
        .to_uppercase();

    let insert_stmt = DbStatement::new(
        r#"INSERT INTO bank_accounts (
            bank_code, bank_bin, bank_name, account_number, account_holder, default_prefix, is_default, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"#,
        vec![
            DbValue::Text(bank.code.to_string()),
            DbValue::Text(bank.bin.to_string()),
            DbValue::Text(bank.short_name.to_string()),
            DbValue::Text(acc_num),
            DbValue::Text(holder),
            DbValue::Text(prefix),
            DbValue::Integer(if is_default { 1 } else { 0 }),
            DbValue::Text(now_iso.to_string()),
        ],
    );

    let mut batch = Vec::new();
    if is_default {
        batch.push(DbStatement::new(
            "UPDATE bank_accounts SET is_default = 0",
            vec![],
        ));
    }
    batch.push(insert_stmt);
    if let Some(raw) = aliases {
        batch.push(alias_statement(None, raw)?);
    }
    db.batch(&batch).await.map_err(account_error)?;
    if let Some(cache) = db.isolate_cache() {
        cache.clear_bank_accounts();
    }
    list_bank_accounts(db, now_iso)
        .await
        .map_err(|e| e.to_string())
}

pub async fn set_default_bank_account(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<Option<Vec<BankAccountRecord>>, DbError> {
    ensure_schema(db, now_iso).await?;
    let exists = db
        .query_one(
            "SELECT id FROM bank_accounts WHERE id = ?",
            &[DbValue::Integer(id)],
        )
        .await?;
    if exists.is_none() {
        return Ok(None);
    }
    db.batch(&[
        DbStatement::new("UPDATE bank_accounts SET is_default = 0", vec![]),
        DbStatement::new(
            "UPDATE bank_accounts SET is_default = 1 WHERE id = ?",
            vec![DbValue::Integer(id)],
        ),
    ])
    .await?;
    if let Some(cache) = db.isolate_cache() {
        cache.clear_bank_accounts();
    }
    Ok(Some(list_bank_accounts(db, now_iso).await?))
}

pub async fn delete_bank_account(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    db.execute(
        "DELETE FROM bank_accounts WHERE id = ?",
        &[DbValue::Integer(id)],
    )
    .await?;
    if let Some(cache) = db.isolate_cache() {
        cache.clear_bank_accounts();
    }
    Ok(())
}

pub fn parse_order_items_value(raw: &serde_json::Value) -> Vec<OrderLineItem> {
    let Some(arr) = raw.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let name: String = obj
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .chars()
                .take(120)
                .collect();
            if name.is_empty() {
                return None;
            }
            let qty_f = obj.get("qty").and_then(|v| v.as_f64()).unwrap_or(1.0);
            let qty = if qty_f.is_finite() {
                (qty_f.floor() as i64).clamp(1, 9999)
            } else {
                1
            };
            let price_f = obj.get("price").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let price = if price_f.is_finite() {
                (price_f.round() as i64).max(0)
            } else {
                0
            };
            Some(OrderLineItem { name, qty, price })
        })
        .take(100)
        .collect()
}

pub fn parse_order_items_json(raw: Option<&str>) -> Vec<OrderLineItem> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    match serde_json::from_str::<serde_json::Value>(s) {
        Ok(v) => parse_order_items_value(&v),
        Err(_) => Vec::new(),
    }
}

pub fn parse_payment_link_status(raw: Option<&str>) -> PaymentLinkStatus {
    match raw.unwrap_or("pending") {
        "underpaid" => PaymentLinkStatus::Underpaid,
        "paid" => PaymentLinkStatus::Paid,
        "overpaid" => PaymentLinkStatus::Overpaid,
        "expired" => PaymentLinkStatus::Expired,
        "cancelled" => PaymentLinkStatus::Cancelled,
        _ => PaymentLinkStatus::Pending,
    }
}

pub fn map_payment_link_row(row: &DbRow) -> PaymentLinkRecord {
    PaymentLinkRecord {
        id: row_i64(row, "id"),
        slug: row_str_or_empty(row, "slug"),
        order_code: row_str_or_empty(row, "order_code"),
        title: row_str_or_empty(row, "title"),
        customer_name: row_opt_str(row, "customer_name"),
        expected_amount: row_i64(row, "expected_amount"),
        paid_amount: row_i64(row, "paid_amount"),
        discount: row_i64(row, "discount").max(0),
        items: parse_order_items_json(row_opt_str(row, "items_json").as_deref()),
        status: parse_payment_link_status(row_opt_str(row, "status").as_deref()),
        bank_code: row_str_or_empty(row, "bank_code"),
        bank_bin: row_str_or_empty(row, "bank_bin"),
        bank_name: row_str_or_empty(row, "bank_name"),
        account_number: row_str_or_empty(row, "account_number"),
        account_holder: row_str_or_empty(row, "account_holder"),
        matched_tx_id: row_opt_i64(row, "matched_tx_id"),
        expires_at: row_opt_str(row, "expires_at"),
        paid_at: row_opt_str(row, "paid_at"),
        created_at: row_str_or_empty(row, "created_at"),
        updated_at: row_str_or_empty(row, "updated_at"),
    }
}

#[derive(Debug, Clone, Default)]
pub struct CreatePaymentLinkInput {
    pub title: String,
    pub order_code: Option<String>,
    pub customer_name: Option<String>,
    pub expected_amount: Option<i64>,
    pub discount: Option<i64>,
    pub items: Vec<OrderLineItem>,
    pub bank_code: String,
    pub account_number: String,
    pub account_holder: String,
    pub expires_in_minutes: Option<i64>,
}

pub async fn create_payment_link(
    db: &dyn DbExecutor,
    input: CreatePaymentLinkInput,
    now_ms: i64,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<PaymentLinkRecord, String> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_schema(db, &now_iso)
        .await
        .map_err(|e| e.to_string())?;
    let Some(bank) = find_bank(Some(&input.bank_code)) else {
        return Err("Ngân hàng không hợp lệ".to_string());
    };
    let acc_num = normalize_account_number(Some(&input.account_number));
    let acc_holder = input.account_holder.trim().to_uppercase();
    if acc_num.is_empty() || acc_holder.is_empty() {
        return Err("Vui lòng nhập đầy đủ số tài khoản và tên chủ tài khoản".to_string());
    }

    let raw_code: String = input
        .order_code
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_uppercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let order_code = if raw_code.is_empty() {
        let mut rbytes = [0u8; 4];
        rng(&mut rbytes);
        let num = 100_000 + (u32::from_le_bytes(rbytes) % 900_000);
        format!("PAY{num}")
    } else {
        raw_code
    };
    let slug: String = generate_random_secret("", 7, rng)
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect::<String>()
        .to_lowercase();

    let clean_items: Vec<OrderLineItem> = input
        .items
        .into_iter()
        .filter_map(|it| {
            let name: String = it.name.trim().chars().take(120).collect();
            if name.is_empty() {
                None
            } else {
                Some(OrderLineItem {
                    name,
                    qty: it.qty.clamp(1, 9999),
                    price: it.price.max(0),
                })
            }
        })
        .take(100)
        .collect();

    let discount = input.discount.unwrap_or(0).max(0);
    let items_subtotal: i64 = clean_items
        .iter()
        .map(|it| it.qty.saturating_mul(it.price))
        .sum();
    let expected_amount = match input.expected_amount {
        Some(a) if a > 0 => a,
        _ => (items_subtotal - discount).max(0),
    };

    let expires_at = input
        .expires_in_minutes
        .filter(|&m| m > 0)
        .map(|m| epoch_ms_to_iso(now_ms + m * 60 * 1000));

    let title = {
        let t = input.title.trim();
        if t.is_empty() {
            format!("Thanh toán {order_code}")
        } else {
            t.to_string()
        }
    };
    let customer_name = input
        .customer_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let items_json = serde_json::to_string(&clean_items).unwrap_or_else(|_| "[]".to_string());

    let res = db
        .execute(
            r#"INSERT INTO payment_links (
          slug, order_code, title, customer_name, expected_amount, paid_amount, discount, items_json, status,
          bank_code, bank_bin, bank_name, account_number, account_holder,
          expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)"#,
            &[
                DbValue::Text(slug),
                DbValue::Text(order_code.clone()),
                DbValue::Text(title),
                DbValue::from(customer_name),
                DbValue::Integer(expected_amount),
                DbValue::Integer(discount),
                DbValue::Text(items_json),
                DbValue::Text(bank.code.to_string()),
                DbValue::Text(bank.bin.to_string()),
                DbValue::Text(bank.short_name.to_string()),
                DbValue::Text(acc_num),
                DbValue::Text(acc_holder),
                DbValue::from(expires_at),
                DbValue::Text(now_iso.clone()),
                DbValue::Text(now_iso.clone()),
            ],
        )
        .await;

    let res = match res {
        Ok(r) => r,
        Err(e) => {
            if e.0.to_ascii_lowercase().contains("unique") {
                return Err(format!(
                    "Mã đơn {order_code} đã tồn tại. Vui lòng chọn mã khác."
                ));
            }
            return Err(e.0);
        }
    };

    let row = db
        .query_one(
            "SELECT * FROM payment_links WHERE id = ?",
            &[DbValue::Integer(res.last_row_id)],
        )
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Không thể tạo link thanh toán".to_string())?;
    Ok(map_payment_link_row(&row))
}

pub async fn list_payment_links(
    db: &dyn DbExecutor,
    status: Option<&str>,
    limit: i64,
    now_iso: &str,
) -> Result<Vec<PaymentLinkRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    db.execute(
        "UPDATE payment_links SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?",
        &[
            DbValue::Text(now_iso.to_string()),
            DbValue::Text(now_iso.to_string()),
        ],
    )
    .await?;

    let capped = limit.clamp(1, 200);
    let rows = if let Some(st) = status.map(str::trim).filter(|s| !s.is_empty()) {
        db.query_all(
            "SELECT * FROM payment_links WHERE status = ? ORDER BY id DESC LIMIT ?",
            &[DbValue::Text(st.to_string()), DbValue::Integer(capped)],
        )
        .await?
    } else {
        db.query_all(
            "SELECT * FROM payment_links ORDER BY id DESC LIMIT ?",
            &[DbValue::Integer(capped)],
        )
        .await?
    };
    Ok(rows.iter().map(map_payment_link_row).collect())
}

pub fn mask_customer_name(name: Option<&str>) -> Option<String> {
    let trimmed = name.unwrap_or("").trim();
    if trimmed.is_empty() {
        return None;
    }
    let parts: Vec<&str> = trimmed.split_whitespace().collect();
    if parts.len() == 1 {
        let word = parts[0];
        let mut chars = word.chars();
        let first = chars.next().unwrap_or('*');
        if word.chars().count() <= 2 {
            return Some(format!("{first}*"));
        }
        return Some(format!("{first}***"));
    }
    if parts.len() == 2 {
        let first = parts[0].chars().next().unwrap_or('*');
        return Some(format!("{first}*** {}", parts[1]));
    }
    Some(format!("{} *** {}", parts[0], parts[parts.len() - 1]))
}

pub async fn get_public_payment_link_by_slug(
    db: &dyn DbExecutor,
    slug: &str,
    app_title: &str,
    settings: Option<&AppSettings>,
    now_iso: &str,
) -> Result<Option<PublicPaymentCheckout>, DbError> {
    ensure_schema(db, now_iso).await?;
    let clean_slug = slug.trim().to_lowercase();
    let Some(row) = db
        .query_one(
            "SELECT * FROM payment_links WHERE slug = ?",
            &[DbValue::Text(clean_slug)],
        )
        .await?
    else {
        return Ok(None);
    };
    let mut link = map_payment_link_row(&row);
    if link.status == PaymentLinkStatus::Pending {
        if let Some(ref exp) = link.expires_at {
            if exp.as_str() < now_iso {
                db.execute(
                    "UPDATE payment_links SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'",
                    &[
                        DbValue::Text(now_iso.to_string()),
                        DbValue::Integer(link.id),
                    ],
                )
                .await?;
                link.status = PaymentLinkStatus::Expired;
                link.updated_at = now_iso.to_string();
            }
        }
    }

    let remaining = if link.expected_amount > 0 {
        (link.expected_amount - link.paid_amount).max(0)
    } else {
        0
    };
    let should_mask = settings.is_none_or(|s| s.public_mask_customer_name);
    let customer_name = if should_mask {
        mask_customer_name(link.customer_name.as_deref())
    } else {
        link.customer_name
    };

    Ok(Some(PublicPaymentCheckout {
        slug: link.slug,
        order_code: link.order_code,
        title: link.title,
        customer_name,
        expected_amount: link.expected_amount,
        paid_amount: link.paid_amount,
        remaining_amount: remaining,
        discount: link.discount,
        items: link.items,
        status: link.status,
        bank_code: link.bank_code,
        bank_bin: link.bank_bin,
        bank_name: link.bank_name,
        account_number: link.account_number,
        account_holder: link.account_holder,
        expires_at: link.expires_at,
        paid_at: link.paid_at,
        app_title: app_title.to_string(),
        shop_phone: settings.map(|s| s.shop_phone.clone()),
        shop_address: settings.map(|s| s.shop_address.clone()),
        shop_email: settings.map(|s| s.shop_email.clone()),
        shop_tax_id: settings.map(|s| s.shop_tax_id.clone()),
        shop_refund_policy: settings.map(|s| s.shop_refund_policy.clone()),
        checkout_tax_note: settings.map(|s| s.checkout_tax_note.clone()),
        receipt_footer: settings.map(|s| s.receipt_footer.clone()),
        receipt_logo: settings.map(|s| s.receipt_logo.clone()),
        receipt_style: settings.map(|s| s.receipt_style.clone()),
    }))
}

pub async fn cancel_payment_link(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<Option<PaymentLinkRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    db.execute(
        "UPDATE payment_links SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('pending', 'underpaid', 'expired')",
        &[DbValue::Text(now_iso.to_string()), DbValue::Integer(id)],
    )
    .await?;
    let row = db
        .query_one(
            "SELECT * FROM payment_links WHERE id = ?",
            &[DbValue::Integer(id)],
        )
        .await?;
    Ok(row.as_ref().map(map_payment_link_row))
}

pub async fn delete_payment_link(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    db.execute(
        "DELETE FROM payment_links WHERE id = ?",
        &[DbValue::Integer(id)],
    )
    .await?;
    Ok(())
}

pub async fn reconcile_payment_link_for_transaction(
    db: &dyn DbExecutor,
    tx: &mut TransactionRecord,
    now_iso: &str,
) -> Result<Option<PaymentLinkRecord>, DbError> {
    if tx.transaction_type != TransactionDirection::Credit || tx.amount <= 0 {
        return Ok(None);
    }
    ensure_schema(db, now_iso).await?;

    let mut matched_link_id: Option<i64> = None;
    if let Some(ref oid) = tx.order_id {
        let clean = oid.trim().to_uppercase();
        if !clean.is_empty() {
            if let Some(row) = db
                .query_one(
                    "SELECT id, order_code FROM payment_links WHERE order_code = ? AND status IN ('pending', 'underpaid', 'expired') LIMIT 1",
                    &[DbValue::Text(clean)],
                )
                .await?
            {
                matched_link_id = Some(row_i64(&row, "id"));
            }
        }
    }

    if matched_link_id.is_none() {
        if let Some(ref desc) = tx.description {
            let trimmed = desc.trim();
            if !trimmed.is_empty() {
                let upper = trimmed.to_uppercase();
                static TOK_HYPHEN_RE: OnceLock<Regex> = OnceLock::new();
                static TOK_WORD_RE: OnceLock<Regex> = OnceLock::new();
                let tok_hyphen_re =
                    TOK_HYPHEN_RE.get_or_init(|| Regex::new(r"[A-Z0-9_-]+").unwrap());
                let tok_word_re = TOK_WORD_RE.get_or_init(|| Regex::new(r"[A-Z0-9_]+").unwrap());

                let mut token_set = HashSet::new();
                for m in tok_hyphen_re.find_iter(&upper) {
                    token_set.insert(m.as_str().to_string());
                }
                for m in tok_word_re.find_iter(&upper) {
                    token_set.insert(m.as_str().to_string());
                }

                if !token_set.is_empty() {
                    let candidates = db
                        .query_all(
                            "SELECT id, order_code FROM payment_links WHERE status IN ('pending', 'underpaid', 'expired') ORDER BY id DESC LIMIT 100",
                            &[],
                        )
                        .await?;
                    for c in candidates {
                        let code = row_str_or_empty(&c, "order_code").trim().to_uppercase();
                        if !code.is_empty() && token_set.contains(&code) {
                            matched_link_id = Some(row_i64(&c, "id"));
                            break;
                        }
                    }
                }
            }
        }
    }

    let Some(link_id) = matched_link_id else {
        return Ok(None);
    };
    let rounded_amt = tx.amount;

    let upd = db
        .execute(
            r#"UPDATE payment_links
       SET paid_amount = paid_amount + ?,
           status = CASE
             WHEN expected_amount <= 0 THEN 'paid'
             WHEN paid_amount + ? < expected_amount THEN 'underpaid'
             WHEN paid_amount + ? > expected_amount THEN 'overpaid'
             ELSE 'paid'
           END,
           matched_tx_id = ?,
           paid_at = CASE
             WHEN expected_amount <= 0 OR paid_amount + ? >= expected_amount THEN COALESCE(paid_at, ?)
             ELSE paid_at
           END,
           updated_at = ?
       WHERE id = ? AND status IN ('pending', 'underpaid', 'expired')"#,
            &[
                DbValue::Integer(rounded_amt),
                DbValue::Integer(rounded_amt),
                DbValue::Integer(rounded_amt),
                DbValue::Integer(tx.id),
                DbValue::Integer(rounded_amt),
                DbValue::Text(now_iso.to_string()),
                DbValue::Text(now_iso.to_string()),
                DbValue::Integer(link_id),
            ],
        )
        .await?;

    if upd.changes == 0 {
        return Ok(None);
    }

    let updated = db
        .query_one(
            "SELECT * FROM payment_links WHERE id = ?",
            &[DbValue::Integer(link_id)],
        )
        .await?;
    let mapped = updated.as_ref().map(map_payment_link_row);
    if let Some(ref link) = mapped {
        if tx.order_id.as_deref().map(str::trim).unwrap_or("").is_empty() {
            let _ = db
                .execute(
                    "UPDATE transactions SET order_id = ? WHERE id = ? AND (order_id IS NULL OR order_id = '')",
                    &[
                        DbValue::Text(link.order_code.clone()),
                        DbValue::Integer(tx.id),
                    ],
                )
                .await;
            db.invalidate_dashboard();
            tx.order_id = Some(link.order_code.clone());
        }
    }
    Ok(mapped)
}

pub async fn expire_due_payment_links(
    db: &dyn DbExecutor,
    now_iso: &str,
) -> Result<Vec<PaymentLinkRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let rows = db
        .query_all(
            "SELECT * FROM payment_links WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC LIMIT 50",
            &[DbValue::Text(now_iso.to_string())],
        )
        .await?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let mut expired = Vec::with_capacity(rows.len());
    let mut updates = Vec::with_capacity(rows.len());
    for r in &rows {
        let mut link = map_payment_link_row(r);
        updates.push(DbStatement::new(
            "UPDATE payment_links SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'",
            vec![
                DbValue::Text(now_iso.to_string()),
                DbValue::Integer(link.id),
            ],
        ));
        link.status = PaymentLinkStatus::Expired;
        link.updated_at = now_iso.to_string();
        expired.push(link);
    }
    db.batch(&updates).await?;
    Ok(expired)
}

pub async fn get_next_scheduled_work_epoch_ms(
    db: &dyn DbExecutor,
    now_iso: &str,
) -> Result<Option<i64>, DbError> {
    ensure_schema(db, now_iso).await?;
    let res = db
        .batch_query(&[
            DbStatement::new(
                "SELECT MIN(next_attempt_at) AS next_at FROM webhook_deliveries WHERE status = 'pending'",
                vec![],
            ),
            DbStatement::new(
                "SELECT MIN(expires_at) AS next_at FROM payment_links WHERE status = 'pending' AND expires_at IS NOT NULL",
                vec![],
            ),
        ])
        .await?;
    let mut min_ms: Option<i64> = None;
    for rows in res {
        if let Some(first) = rows.first() {
            if let Some(iso) = row_opt_str(first, "next_at") {
                if let Some(ms) = parse_iso_to_epoch_ms(&iso) {
                    min_ms = Some(match min_ms {
                        Some(cur) => cur.min(ms),
                        None => ms,
                    });
                }
            }
        }
    }
    Ok(min_ms)
}

pub async fn get_active_api_key_order_prefixes(db: &dyn DbExecutor) -> Vec<String> {
    if let (Some(cache), Some(now_ms)) = (db.isolate_cache(), db.current_epoch_ms()) {
        let hit = cache.api_prefixes.lock().ok().and_then(|g| {
            g.as_ref()
                .filter(|(exp, _)| now_ms < *exp)
                .map(|(_, val)| val.clone())
        });
        if let Some(val) = hit {
            return val;
        }
    }
    let Ok(rows) = db
        .query_all(
            "SELECT order_prefixes_json FROM api_keys WHERE is_active = 1",
            &[],
        )
        .await
    else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in rows {
        let Some(raw) = row_opt_str(&r, "order_prefixes_json") else {
            continue;
        };
        let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) else {
            continue;
        };
        for item in arr {
            if let Some(s) = item.as_str() {
                let clean = s.trim().to_uppercase();
                if !clean.is_empty() && seen.insert(clean.clone()) {
                    out.push(clean);
                }
            }
        }
    }
    if let (Some(cache), Some(now_ms)) = (db.isolate_cache(), db.current_epoch_ms()) {
        if let Ok(mut g) = cache.api_prefixes.lock() {
            *g = Some((now_ms + ISOLATE_CACHE_TTL_MS, out.clone()));
        }
    }
    out
}
