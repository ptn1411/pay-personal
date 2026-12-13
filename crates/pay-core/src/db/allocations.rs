//! Exact contributions; migration 0015 owns the atomic balance/status deltas.
//! Never infer a contribution from a legacy order code or last-transfer pointer.
use crate::db::executor::{row_i64, row_str_or_empty, DbError, DbExecutor, DbStatement, DbValue};
use crate::db::links_accounts::map_payment_link_row;
use crate::types::{PaymentLinkRecord, TransactionDirection, TransactionRecord};
use std::collections::BTreeSet;

pub(crate) fn is_ledger_source(source: &str) -> bool {
    matches!(source.trim().to_ascii_lowercase().as_str(), "manual" | "cash" | "debt" | "import" | "simulation")
}

struct Candidate {
    id: i64,
    code: String,
    tokens: String,
}

async fn target(
    db: &dyn DbExecutor,
    tx: &TransactionRecord,
    explicit_edit: bool,
) -> Result<Option<Candidate>, DbError> {
    let account = tx.account_number.as_deref().unwrap_or("");
    // A mask must already have resolved to one saved account during ingest or
    // editing. Never infer the recipient from a transfer memo.
    if tx.transaction_type != TransactionDirection::Credit
        || tx.amount <= 0
        || is_ledger_source(&tx.source)
        || matches!(tx.bank_code.trim().to_ascii_uppercase().as_str(), "" | "CASH" | "OTHER")
        || account.is_empty()
        || !account.bytes().all(|b| b.is_ascii_digit())
    {
        return Ok(None);
    }
    let code = tx.order_id.as_deref().unwrap_or("").trim().to_ascii_uppercase();
    let mut codes = BTreeSet::new();
    if !code.is_empty() {
        codes.insert(code.clone());
    }
    // Clearing an order is an explicit unlink. Moving an order via the editor
    // must work even if the old code remains in the bank memo.
    if !explicit_edit {
        for keep_dash in [true, false] {
            let tokens = tx.description.as_deref().unwrap_or("").split(|c: char| {
                !(c.is_ascii_alphanumeric() || c == '_' || (keep_dash && c == '-'))
            });
            for token in tokens.filter(|t| !t.is_empty()) {
                codes.insert(token.to_ascii_uppercase());
            }
        }
    }
    if codes.is_empty() {
        return Ok(None);
    }
    // Find competing codes across all accounts and statuses before validating
    // the recipient. Do not choose the latest of several plausible invoices.
    let tokens = serde_json::json!(codes).to_string();
    let rows = db.query_all(
        "SELECT id, order_code, bank_code, account_number FROM payment_links
         WHERE order_code IN (SELECT value FROM json_each(?)) LIMIT 2",
        &[DbValue::from(tokens.clone())],
    ).await?;
    let [row] = rows.as_slice() else { return Ok(None); };
    let matched = row_str_or_empty(row, "order_code");
    if (!code.is_empty() && code != matched)
        || row_str_or_empty(row, "bank_code") != tx.bank_code
        || row_str_or_empty(row, "account_number") != account
    {
        return Ok(None);
    }
    Ok(Some(Candidate { id: row_i64(row, "id"), code: matched, tokens }))
}

// Recheck eligibility inside the serialized D1 write. A competing payment can
// close a link after selection. The transaction PK also makes retries harmless.
fn insert_allocation(tx: &TransactionRecord, link: &Candidate, now: &str, editing: bool, was_allocated: bool) -> DbStatement {
    DbStatement::new(
        "INSERT INTO payment_allocations(transaction_id,payment_link_id,amount,created_at)
         SELECT t.id, l.id, t.amount, ? FROM transactions t JOIN payment_links l ON l.id = ?
          WHERE l.bank_code=t.bank_code AND l.account_number=t.account_number AND l.order_code=?
            AND t.id = ? AND t.transaction_type = 'credit' AND t.amount = ?
            AND t.bank_code = ? AND t.account_number IS ? AND NULLIF(t.order_id,'') IS ?
            AND NULLIF(t.description,'') IS ? AND t.source = ?
            AND l.status IN ('pending','underpaid','expired')
            AND NOT EXISTS (SELECT 1 FROM payment_links WHERE matched_tx_id=t.id)
            AND NOT EXISTS (SELECT 1 FROM payment_links WHERE id <> l.id
                            AND order_code IN (SELECT value FROM json_each(?)))
            AND (? = 1 OR t.id > (SELECT before_tx_id FROM payment_allocation_state WHERE id=1))
            AND (? = 0 OR l.paid_amount = COALESCE(
                 (SELECT SUM(amount) FROM payment_allocations WHERE payment_link_id = l.id), 0))
         ON CONFLICT(transaction_id) DO NOTHING",
        vec![
            DbValue::from(now), DbValue::from(link.id), DbValue::from(link.code.clone()), DbValue::from(tx.id),
            DbValue::from(tx.amount), DbValue::from(tx.bank_code.clone()),
            DbValue::from(tx.account_number.clone()), DbValue::from(tx.order_id.clone()),
            DbValue::from(tx.description.clone()), DbValue::from(tx.source.clone()),
            DbValue::from(link.tokens.clone()),
            DbValue::from(i64::from(was_allocated)), DbValue::from(i64::from(editing)),
        ],
    )
}

fn attach_code(tx_id: i64) -> DbStatement {
    DbStatement::new(
        "UPDATE transactions SET order_id =
           (SELECT l.order_code FROM payment_allocations a JOIN payment_links l ON l.id=a.payment_link_id
            WHERE a.transaction_id=transactions.id)
         WHERE id=? AND COALESCE(TRIM(order_id),'')=''
           AND EXISTS (SELECT 1 FROM payment_allocations WHERE transaction_id=transactions.id)",
        vec![DbValue::from(tx_id)],
    )
}

pub async fn reconcile_payment_link_for_transaction(
    db: &dyn DbExecutor,
    tx: &mut TransactionRecord,
    now_iso: &str,
) -> Result<Option<PaymentLinkRecord>, DbError> {
    super::ensure_schema(db, now_iso).await?;
    let Some(candidate) = target(db, tx, false).await? else {
        return Ok(None);
    };
    let mut statements = vec![insert_allocation(tx, &candidate, now_iso, false, false)];
    let needs_code = tx.order_id.as_deref().unwrap_or("").trim().is_empty();
    if needs_code {
        statements.push(attach_code(tx.id));
    }
    let result = db.batch(&statements).await?;
    if result.first().is_none_or(|r| r.changes == 0) {
        return Ok(None);
    }
    let link = db.query_one("SELECT * FROM payment_links WHERE id = ?", &[DbValue::from(candidate.id)])
        .await?.as_ref().map(map_payment_link_row);
    if needs_code {
        tx.order_id = link.as_ref().map(|l| l.order_code.clone());
        db.invalidate_dashboard();
    }
    Ok(link)
}

pub(super) async fn apply_edit(
    db: &dyn DbExecutor,
    mut update: DbStatement,
    tx: &TransactionRecord,
    explicit_order: bool,
    memo_changed: bool,
    now_iso: &str,
) -> Result<Vec<PaymentLinkRecord>, DbError> {
    let previous = db.query_one(
        "SELECT payment_link_id FROM payment_allocations WHERE transaction_id = ?",
        &[DbValue::from(tx.id)],
    ).await?.map(|row| row_i64(&row, "payment_link_id"));
    // A deliberate move remains authoritative on a later amount-only edit,
    // even if the bank memo still says the old order. An unallocated receipt
    // with a code must still pass the ambiguity check.
    let trust_order = explicit_order || (!memo_changed && (previous.is_some() || tx.order_id.is_none()));
    let candidate = target(db, tx, trust_order).await?;
    let next = candidate.as_ref().map(|c| c.id);
    // The row can move while target() awaits D1. Fail the entire write batch
    // rather than updating a stale transaction without its matching allocation.
    update.sql.push_str(" AND CASE WHEN
      (SELECT payment_link_id FROM payment_allocations WHERE transaction_id=transactions.id) IS ?
      THEN 1 ELSE json('stale_allocation') END");
    update.params.push(previous.into());
    let mut statements = vec![update];
    if previous.is_some() && previous == next {
        // Do not delete + insert on the same link: an overpayment can leave
        // the order fully paid even after removing one of the instalments.
        statements.push(DbStatement::new(
            "UPDATE payment_allocations SET amount = ?
             WHERE transaction_id = ? AND payment_link_id = ? AND amount <> ?",
            vec![tx.amount.into(), tx.id.into(), previous.into(), tx.amount.into()],
        ));
    } else {
        if previous.is_some() {
            statements.push(DbStatement::new(
                "DELETE FROM payment_allocations WHERE transaction_id = ? AND payment_link_id = ?",
                vec![tx.id.into(), previous.into()],
            ));
        }
        if let Some(link) = candidate {
            statements.push(insert_allocation(tx, &link, now_iso, true, previous.is_some()));
            if tx.order_id.as_deref().unwrap_or("").trim().is_empty() {
                statements.push(attach_code(tx.id));
            }
        }
    }
    let results = db.batch(&statements).await?;
    if !results.iter().skip(1).any(|r| r.changes > 0) {
        return Ok(Vec::new());
    }
    let rows = db.query_all(
        "SELECT * FROM payment_links WHERE id=? OR id=(SELECT payment_link_id FROM payment_allocations WHERE transaction_id=?)",
        &[previous.into(), tx.id.into()],
    ).await?;
    Ok(rows.iter().map(map_payment_link_row).collect())
}
