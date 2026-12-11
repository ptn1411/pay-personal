use crate::db::executor::{
    row_i64, row_opt_i64, row_opt_str, row_str_or_empty, DbError, DbExecutor, DbRow, DbValue,
};
use crate::db::schema::ensure_schema;
use crate::types::InboundEventRecord;

pub fn map_inbound_row(row: &DbRow, include_payload: bool) -> InboundEventRecord {
    let payload = match row.get("payload_json") {
        Some(serde_json::Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    };
    let has_body = row_opt_i64(row, "has_body")
        .map(|n| n == 1)
        .or_else(|| Some(payload.as_ref().is_some_and(|p| p.len() > 2)));

    InboundEventRecord {
        id: row_i64(row, "id"),
        channel: row_str_or_empty(row, "channel"),
        external_event_id: row_str_or_empty(row, "external_event_id"),
        status: row_str_or_empty(row, "status"),
        sender: row_opt_str(row, "sender"),
        recipient: row_opt_str(row, "recipient"),
        subject: row_opt_str(row, "subject"),
        preview: row_opt_str(row, "preview"),
        payload_json: if include_payload { payload } else { None },
        has_body,
        error_message: row_opt_str(row, "error_message"),
        transaction_id: row_opt_i64(row, "transaction_id"),
        received_at: row_str_or_empty(row, "received_at"),
        processed_at: row_opt_str(row, "processed_at"),
    }
}

#[derive(Debug, Default)]
pub struct InboundEventFilters<'a> {
    pub channel: Option<&'a str>,
    pub status: Option<&'a str>,
    pub limit: Option<i64>,
    pub include_payload: bool,
}

pub async fn list_inbound_events(
    db: &dyn DbExecutor,
    filters: InboundEventFilters<'_>,
    now_iso: &str,
) -> Result<Vec<InboundEventRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let mut clauses = Vec::new();
    let mut params = Vec::new();
    if let Some(ch) = filters.channel.map(str::trim).filter(|s| !s.is_empty()) {
        clauses.push("channel = ?");
        params.push(DbValue::Text(ch.to_string()));
    }
    if let Some(st) = filters.status.map(str::trim).filter(|s| !s.is_empty()) {
        clauses.push("status = ?");
        params.push(DbValue::Text(st.to_string()));
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let limit = filters.limit.unwrap_or(50).clamp(1, 200);
    let columns = if filters.include_payload {
        "*"
    } else {
        "id, channel, external_event_id, status, sender, recipient, subject, preview, error_message, transaction_id, received_at, processed_at, CASE WHEN payload_json IS NOT NULL AND length(payload_json) > 2 THEN 1 ELSE 0 END AS has_body"
    };
    params.push(DbValue::Integer(limit));
    let rows = db
        .query_all(
            &format!("SELECT {columns} FROM inbound_events {where_sql} ORDER BY id DESC LIMIT ?"),
            &params,
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| map_inbound_row(r, filters.include_payload))
        .collect())
}

pub async fn get_inbound_event(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<Option<InboundEventRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let row = db
        .query_one("SELECT * FROM inbound_events WHERE id = ?", &[DbValue::Integer(id)])
        .await?;
    Ok(row.as_ref().map(|r| map_inbound_row(r, true)))
}

pub async fn dismiss_inbound_event(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    db.execute(
        "UPDATE inbound_events SET status = 'confirmed' WHERE id = ?",
        &[DbValue::Integer(id)],
    )
    .await?;
    db.invalidate_dashboard();
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn save_inbound_email_snapshot(
    db: &dyn DbExecutor,
    external_event_id: &str,
    status: &str,
    sender: Option<&str>,
    recipient: Option<&str>,
    subject: Option<&str>,
    preview: &str,
    payload: &str,
    error_message: Option<&str>,
    now_iso: &str,
) -> Result<(), DbError> {
    let preview_trunc: String = preview.chars().take(400).collect();
    db.execute(
        r#"INSERT INTO inbound_events (
        channel, external_event_id, status, sender, recipient, subject, preview, payload_json, error_message, received_at, processed_at
      ) VALUES ('email', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel, external_event_id) DO UPDATE SET
        payload_json = CASE
          WHEN inbound_events.payload_json IS NULL OR inbound_events.payload_json = '' THEN excluded.payload_json
          ELSE inbound_events.payload_json
        END,
        preview = CASE
          WHEN inbound_events.preview IS NULL OR inbound_events.preview = '' THEN excluded.preview
          ELSE inbound_events.preview
        END"#,
        &[
            DbValue::Text(external_event_id.to_string()),
            DbValue::Text(status.to_string()),
            DbValue::from(sender.map(ToString::to_string)),
            DbValue::from(recipient.map(ToString::to_string)),
            DbValue::from(subject.map(ToString::to_string)),
            DbValue::Text(preview_trunc),
            DbValue::Text(payload.to_string()),
            DbValue::from(error_message.map(ToString::to_string)),
            DbValue::Text(now_iso.to_string()),
            DbValue::Text(now_iso.to_string()),
        ],
    )
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn insert_forward_confirmation(
    db: &dyn DbExecutor,
    external_event_id: &str,
    sender: &str,
    recipient: &str,
    subject: &str,
    preview: &str,
    payload_json: &str,
    now_iso: &str,
) -> Result<i64, DbError> {
    let res = db
        .execute(
            r#"INSERT INTO inbound_events (
          channel, external_event_id, status, sender, recipient, subject, preview, payload_json, received_at, processed_at
        ) VALUES ('email', ?, 'forward_confirmation', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(channel, external_event_id) DO UPDATE SET payload_json = excluded.payload_json"#,
            &[
                DbValue::Text(external_event_id.to_string()),
                DbValue::Text(sender.to_string()),
                DbValue::Text(recipient.to_string()),
                DbValue::Text(subject.to_string()),
                DbValue::Text(preview.to_string()),
                DbValue::Text(payload_json.to_string()),
                DbValue::Text(now_iso.to_string()),
                DbValue::Text(now_iso.to_string()),
            ],
        )
        .await?;
    db.invalidate_dashboard();
    Ok(res.last_row_id)
}

pub enum ClaimInboundResult {
    Claimed(i64),
    Existing {
        id: i64,
        status: String,
        transaction_id: Option<i64>,
    },
}

#[allow(clippy::too_many_arguments)]
pub async fn claim_inbound_event(
    db: &dyn DbExecutor,
    channel: &str,
    external_event_id: &str,
    sender: &str,
    recipient: Option<&str>,
    subject: Option<&str>,
    preview: &str,
    payload_json: &str,
    now_iso: &str,
) -> Result<ClaimInboundResult, DbError> {
    let preview_trunc: String = preview.chars().take(400).collect();
    let payload_trunc: String = payload_json.chars().take(16_000).collect();
    let ins = db
        .execute(
            r#"INSERT INTO inbound_events (
        channel, external_event_id, status, sender, recipient, subject, preview, payload_json, received_at
      ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel, external_event_id) DO NOTHING"#,
            &[
                DbValue::Text(channel.to_string()),
                DbValue::Text(external_event_id.to_string()),
                DbValue::from(if sender.is_empty() {
                    None
                } else {
                    Some(sender.to_string())
                }),
                DbValue::from(recipient.filter(|s| !s.is_empty()).map(ToString::to_string)),
                DbValue::from(subject.filter(|s| !s.is_empty()).map(ToString::to_string)),
                DbValue::Text(preview_trunc),
                DbValue::Text(payload_trunc),
                DbValue::Text(now_iso.to_string()),
            ],
        )
        .await?;

    if ins.changes > 0 {
        return Ok(ClaimInboundResult::Claimed(ins.last_row_id));
    }

    let existing = db
        .query_one(
            "SELECT id, status, transaction_id FROM inbound_events WHERE channel = ? AND external_event_id = ?",
            &[
                DbValue::Text(channel.to_string()),
                DbValue::Text(external_event_id.to_string()),
            ],
        )
        .await?;
    let Some(row) = existing else {
        return Err(DbError(
            "Không thể đọc bản ghi inbound_events sau xung đột idempotency".to_string(),
        ));
    };
    Ok(ClaimInboundResult::Existing {
        id: row_i64(&row, "id"),
        status: row_str_or_empty(&row, "status"),
        transaction_id: row_opt_i64(&row, "transaction_id"),
    })
}

pub async fn mark_inbound_event_skipped(
    db: &dyn DbExecutor,
    event_id: i64,
    error_message: &str,
    now_iso: &str,
) -> Result<(), DbError> {
    db.execute(
        "UPDATE inbound_events SET status = 'skipped', error_message = ?, processed_at = ? WHERE id = ?",
        &[
            DbValue::Text(error_message.to_string()),
            DbValue::Text(now_iso.to_string()),
            DbValue::Integer(event_id),
        ],
    )
    .await?;
    Ok(())
}

pub async fn mark_inbound_event_duplicate(
    db: &dyn DbExecutor,
    event_id: i64,
    transaction_id: i64,
    error_message: &str,
    now_iso: &str,
) -> Result<(), DbError> {
    db.execute(
        "UPDATE inbound_events SET status = 'duplicate', transaction_id = ?, error_message = ?, processed_at = ? WHERE id = ?",
        &[
            DbValue::Integer(transaction_id),
            DbValue::Text(error_message.to_string()),
            DbValue::Text(now_iso.to_string()),
            DbValue::Integer(event_id),
        ],
    )
    .await?;
    Ok(())
}
