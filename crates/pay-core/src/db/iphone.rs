//! The iPhone inbox is an isolated hint channel, not bank evidence. Do not call
//! transaction ingest, link reconciliation, AI or a dispatcher from this path.
use super::{
    consume_action_rate_limit, ensure_schema, parse_iso_to_epoch_ms, row_i64, row_str_or_empty,
    DbError, DbExecutor, DbRow, DbValue,
};
use crate::crypto::{generate_random_secret, sha256_hex};
use crate::parser::{parse_bank_notification, split_notification_batch, to_nfc};
use crate::types::TransactionDirection;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, PartialEq, Eq)]
pub enum DeviceError {
    Invalid,
    Unauthorized,
    NotFound,
    Throttled,
    Mismatch,
    Conflict,
    Unavailable,
}

impl From<DbError> for DeviceError {
    fn from(_: DbError) -> Self {
        // Never echo a database message containing key or notification details.
        Self::Unavailable
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateDevice {
    pub name: String,
    pub bank_account_id: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Notification {
    pub event_id: String,
    pub message: String,
}

#[derive(Serialize)]
pub struct Inbox {
    pub devices: Vec<DbRow>,
    pub observations: Vec<DbRow>,
}

pub async fn list(db: &dyn DbExecutor, now: &str) -> Result<Inbox, DeviceError> {
    ensure_schema(db, now).await?;
    // Explicit projections: never return the raw account, key or stored hashes.
    let devices = db.query_all(
        "SELECT d.id,d.name,b.id AS bank_account_id,d.bank_code,substr(d.account_number,-4) AS account_last4,
                d.created_at,d.last_seen_at,d.revoked_at FROM iphone_devices d
         LEFT JOIN bank_accounts b ON b.id=d.bank_account_id AND b.bank_code=d.bank_code
            AND b.account_number=d.account_number ORDER BY d.id DESC",
        &[],
    ).await?;
    let observations = db.query_all(
        "SELECT o.id,o.device_id,d.bank_code,substr(d.account_number,-4) AS account_last4,
                o.amount,o.reference_tail,o.received_at FROM iphone_observations o
         JOIN iphone_devices d ON d.id=o.device_id
         WHERE o.duplicate_of IS NULL ORDER BY o.id DESC LIMIT 25",
        &[],
    ).await?;
    Ok(Inbox { devices, observations })
}

pub async fn create(
    db: &dyn DbExecutor,
    input: CreateDevice,
    now: &str,
    random: &mut dyn FnMut(&mut [u8]),
) -> Result<(i64, String), DeviceError> {
    let name = input.name.trim();
    if !(1..=9_007_199_254_740_991).contains(&input.bank_account_id)
        || name.is_empty() || name.chars().count() > 64
        || name.chars().any(char::is_control)
    {
        return Err(DeviceError::Invalid);
    }
    ensure_schema(db, now).await?;
    let key = generate_random_secret("ppi_", 32, random);
    // The existing Worker RNG leaves the input zeroed if Web Crypto fails.
    if key[4..].bytes().all(|b| b == b'0') {
        return Err(DeviceError::Unavailable);
    }
    let result = db.execute(
        "INSERT INTO iphone_devices(name,key_hash,bank_account_id,bank_code,account_number,created_at)
         SELECT ?,?,id,bank_code,account_number,? FROM bank_accounts WHERE id=?
           AND bank_code NOT IN ('','CASH','OTHER')
           AND length(account_number) BETWEEN 6 AND 19 AND account_number NOT GLOB '*[^0-9]*'",
        &[name.into(), sha256_hex(&key).into(), now.into(), input.bank_account_id.into()],
    ).await?;
    if result.changes != 1 || result.last_row_id <= 0 {
        return Err(DeviceError::Mismatch);
    }
    Ok((result.last_row_id, key))
}

pub async fn revoke(db: &dyn DbExecutor, id: i64, now: &str) -> Result<(), DeviceError> {
    if !(1..=9_007_199_254_740_991).contains(&id) {
        return Err(DeviceError::NotFound);
    }
    ensure_schema(db, now).await?;
    let result = db.execute(
        "UPDATE iphone_devices SET revoked_at=COALESCE(revoked_at,?) WHERE id=?",
        &[now.into(), id.into()],
    ).await?;
    if result.changes == 0 {
        return Err(DeviceError::NotFound);
    }
    Ok(())
}

pub fn valid_key_format(key: &str) -> bool {
    key.strip_prefix("ppi_").is_some_and(|suffix| {
        suffix.len() == 64 && suffix.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn receipt_reference(raw: &str, message: &str, account: &str, amount: i64, order: &str) -> Option<String> {
    let r = raw.trim().to_ascii_uppercase();
    if !(6..=128).contains(&r.len())
        || !r.as_bytes()[0].is_ascii_alphanumeric()
        || !r.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b))
        || !r.bytes().any(|b| b.is_ascii_digit())
        || r.bytes().all(|b| b == b'0')
        || r.strip_prefix("PP").is_some_and(|s| s.bytes().all(|b| b.is_ascii_digit()))
        || r == account || r == amount.to_string() || r.eq_ignore_ascii_case(order)
        || !message.to_ascii_uppercase().contains(&r)
    {
        return None;
    }
    Some(r)
}

// Deliberately uncached: revoke and replacement of a saved account apply at
// once. The insert below repeats this predicate in the same serialized write.
const ACTIVE: &str = "FROM iphone_devices d JOIN bank_accounts b
    ON b.id=d.bank_account_id AND b.bank_code=d.bank_code AND b.account_number=d.account_number";

// Private fields and by-value use make this a single-request authorization.
pub struct DeviceGrant {
    id: i64,
    hash: String,
    bank: String,
    account: String,
}

pub async fn authorize(
    db: &dyn DbExecutor,
    key: &str,
    now: &str,
) -> Result<DeviceGrant, DeviceError> {
    if !valid_key_format(key) {
        return Err(DeviceError::Unauthorized);
    }
    ensure_schema(db, now).await?;
    let hash = sha256_hex(key);
    let device = db.query_one(
        &format!("SELECT d.id,d.bank_code,d.account_number {ACTIVE} WHERE d.key_hash=? AND d.revoked_at IS NULL"),
        &[hash.as_str().into()],
    ).await?.ok_or(DeviceError::Unauthorized)?;
    let id = row_i64(&device, "id");
    let seconds = parse_iso_to_epoch_ms(now).ok_or(DeviceError::Unavailable)? / 1_000;
    let (allowed, _) = consume_action_rate_limit(
        db, &format!("iphone:{id}"), 120, 60, seconds, now,
    ).await?;
    if !allowed {
        return Err(DeviceError::Throttled);
    }
    Ok(DeviceGrant {
        id,
        hash,
        bank: row_str_or_empty(&device, "bank_code"),
        account: row_str_or_empty(&device, "account_number"),
    })
}

pub async fn observe(
    db: &dyn DbExecutor,
    grant: DeviceGrant,
    input: Notification,
    now: &str,
) -> Result<&'static str, DeviceError> {
    let DeviceGrant { id, hash, bank, account } = grant;
    let msg = input.message.trim();
    if !(8..=100).contains(&input.event_id.len())
        || !input.event_id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        || msg.is_empty() || input.message.chars().count() > 4096
    {
        return Err(DeviceError::Invalid);
    }
    if split_notification_batch(msg).len() != 1 {
        return Err(DeviceError::Mismatch);
    }
    let parsed = parse_bank_notification("", None, msg, None);
    if !parsed.is_transaction || parsed.transaction_type != TransactionDirection::Credit
        || !(1..=1_000_000_000_000).contains(&parsed.amount)
        || parsed.bank_code != bank
        || parsed.account_number.as_deref() != Some(account.as_str())
        || !(6..=19).contains(&account.len()) || !account.bytes().all(|n| n.is_ascii_digit())
        || !msg.split(|c: char| !(c.is_ascii_digit() || matches!(c, 'x' | 'X' | '*')))
            .any(|n| n == account)
    {
        return Err(DeviceError::Mismatch);
    }
    let reference = receipt_reference(
        parsed.reference_code.as_deref().unwrap_or(""), msg, &account, parsed.amount,
        parsed.order_id.as_deref().unwrap_or(""),
    );
    // Only collapse complete ACB push replays in the review inbox.
    // This digest is never a bank reference or evidence for settlement.
    let receipt = if let Some(r) = &reference {
        Some(sha256_hex(&format!("{bank}:{account}:{r}")))
    } else if bank == "ACB" && parsed.reference_code.is_none() && parsed.description.is_some() {
        static PUSH: OnceLock<Regex> = OnceLock::new();
        let normalized = to_nfc(Some(msg))
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let push = PUSH.get_or_init(|| {
            Regex::new(r"(?i)\bTK [0-9]{6,19} *\( *VND *\) *\+ *[0-9.,]+ *(?:VND|đ|₫)? l[uú]c (\d{1,2}:\d{2}(?::\d{2})?[, ]+\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\.? S[oố] d[uư] *:? *[0-9.,]+ GD *: *(.+)$").unwrap()
        });
        match (
            &parsed.transaction_date,
            parsed.balance_after,
            push.captures(&normalized),
        ) {
            (Some(_), Some(balance), Some(caps)) => Some(sha256_hex(&format!(
                "acb-push-v1|{account}|{}|{}|{balance}|{}", parsed.amount, &caps[1], &caps[2]
            ))),
            _ => None,
        }
    } else {
        None
    };
    let tail = reference.as_ref().map_or("", |r| &r[r.len() - 4..]);
    let event = sha256_hex(&input.event_id);
    let body = sha256_hex(msg);
    // Bind event ID and any second-device alias in one write. The first
    // observation owns receipt_hash; later aliases retain only duplicate_of.
    let inserted = db.query_one(
        &format!("INSERT INTO iphone_observations
                    (device_id,event_hash,payload_hash,receipt_hash,duplicate_of,amount,reference_tail,received_at)
                  SELECT d.id,?,?,CASE WHEN o.id IS NULL THEN ? END,o.id,?,
                         CASE WHEN o.id IS NULL THEN ? ELSE '' END,?
                  {ACTIVE} LEFT JOIN iphone_observations o ON o.receipt_hash=?
                  WHERE d.id=? AND d.key_hash=? AND d.revoked_at IS NULL
                    AND d.bank_code=? AND d.account_number=? AND (o.id IS NULL OR o.amount=?)
                  ON CONFLICT(device_id,event_hash) DO NOTHING RETURNING id,duplicate_of"),
        &[
            event.as_str().into(), body.as_str().into(), DbValue::from(receipt.clone()),
            parsed.amount.into(), tail.into(), now.into(), receipt.into(), id.into(),
            hash.as_str().into(), bank.into(), account.into(), parsed.amount.into(),
        ],
    ).await?;
    let status = if let Some(row) = inserted {
        if row_i64(&row, "duplicate_of") > 0 { "duplicate" } else { "review" }
    } else {
        let replay = db.query_one(
            &format!("SELECT o.payload_hash {ACTIVE}
                      LEFT JOIN iphone_observations o ON o.device_id=d.id AND o.event_hash=?
                      WHERE d.id=? AND d.key_hash=? AND d.revoked_at IS NULL"),
            &[event.into(), id.into(), hash.into()],
        ).await?.ok_or(DeviceError::Unauthorized)?;
        if row_str_or_empty(&replay, "payload_hash") != body {
            return Err(DeviceError::Conflict);
        }
        "duplicate"
    };
    db.execute(
        "UPDATE iphone_devices SET last_seen_at=?
         WHERE id=? AND revoked_at IS NULL AND (last_seen_at IS NULL OR last_seen_at<?)",
        &[now.into(), id.into(), now.into()],
    ).await?;
    Ok(status)
}
