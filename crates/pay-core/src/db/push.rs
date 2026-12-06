use crate::db::executor::{
    row_i64, row_opt_str, row_str_or_empty, DbError, DbExecutor, DbRow, DbStatement, DbValue,
};
use crate::db::schema::ensure_schema;

pub const MAX_PUSH_SUBS_PER_ROLE: i64 = 10;
pub const VAPID_PUBLIC_SETTING_KEY: &str = "vapid_public_key";
pub const VAPID_PRIVATE_SETTING_KEY: &str = "vapid_private_jwk";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushSubscriptionRow {
    pub id: i64,
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub role: String,
    pub session_id: Option<String>,
    pub user_agent: Option<String>,
    pub created_at: String,
    pub last_used_at: Option<String>,
}

fn map_push_row(r: &DbRow) -> PushSubscriptionRow {
    PushSubscriptionRow {
        id: row_i64(r, "id"),
        endpoint: row_str_or_empty(r, "endpoint"),
        p256dh: row_str_or_empty(r, "p256dh"),
        auth: row_str_or_empty(r, "auth"),
        role: row_str_or_empty(r, "role"),
        session_id: row_opt_str(r, "session_id"),
        user_agent: row_opt_str(r, "user_agent"),
        created_at: row_str_or_empty(r, "created_at"),
        last_used_at: row_opt_str(r, "last_used_at"),
    }
}

pub async fn list_push_subscriptions(
    db: &dyn DbExecutor,
    role: &str,
    limit: i64,
    now_iso: &str,
) -> Result<Vec<PushSubscriptionRow>, DbError> {
    ensure_schema(db, now_iso).await?;
    let capped = limit.clamp(1, 50);
    let rows = db
        .query_all(
            "SELECT id, endpoint, p256dh, auth, role, session_id, user_agent, created_at, last_used_at \
             FROM push_subscriptions WHERE role = ? ORDER BY last_used_at DESC, id DESC LIMIT ?",
            &[DbValue::Text(role.to_string()), DbValue::Integer(capped)],
        )
        .await?;
    Ok(rows.iter().map(map_push_row).collect())
}

#[allow(clippy::too_many_arguments)]
pub async fn upsert_push_subscription(
    db: &dyn DbExecutor,
    endpoint: &str,
    p256dh: &str,
    auth: &str,
    role: &str,
    session_id: Option<&str>,
    user_agent: Option<&str>,
    now_iso: &str,
) -> Result<(), String> {
    if role != "admin" && role != "staff" {
        return Err("Vai trò Web Push không hợp lệ".to_string());
    }
    ensure_schema(db, now_iso)
        .await
        .map_err(|e| e.to_string())?;

    if let Some(existing) = db
        .query_one(
            "SELECT role FROM push_subscriptions WHERE endpoint = ? LIMIT 1",
            &[DbValue::Text(endpoint.to_string())],
        )
        .await
        .map_err(|e| e.to_string())?
    {
        if row_str_or_empty(&existing, "role") != role {
            return Err("Endpoint Web Push đã gắn với vai trò khác".to_string());
        }
    }

    let clean_sid = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let clean_ua: Option<String> = user_agent
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(240).collect());

    db.execute(
        r#"INSERT INTO push_subscriptions (
        endpoint, p256dh, auth, role, session_id, user_agent, created_at, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        role = excluded.role,
        session_id = excluded.session_id,
        user_agent = excluded.user_agent,
        last_used_at = excluded.last_used_at"#,
        &[
            DbValue::Text(endpoint.to_string()),
            DbValue::Text(p256dh.to_string()),
            DbValue::Text(auth.to_string()),
            DbValue::Text(role.to_string()),
            DbValue::from(clean_sid),
            DbValue::from(clean_ua),
            DbValue::Text(now_iso.to_string()),
            DbValue::Text(now_iso.to_string()),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    db.execute(
        r#"DELETE FROM push_subscriptions
       WHERE role = ?
         AND id NOT IN (
           SELECT id FROM push_subscriptions
           WHERE role = ?
           ORDER BY last_used_at DESC, id DESC
           LIMIT ?
         )"#,
        &[
            DbValue::Text(role.to_string()),
            DbValue::Text(role.to_string()),
            DbValue::Integer(MAX_PUSH_SUBS_PER_ROLE),
        ],
    )
    .await
    .map_err(|e| e.to_string())?;

    Ok(())
}

pub async fn delete_push_subscription(
    db: &dyn DbExecutor,
    endpoint: &str,
    role: Option<&str>,
    now_iso: &str,
) -> Result<bool, DbError> {
    ensure_schema(db, now_iso).await?;
    let clean = endpoint.trim();
    if clean.is_empty() {
        return Ok(false);
    }
    let res = if let Some(r) = role {
        db.execute(
            "DELETE FROM push_subscriptions WHERE endpoint = ? AND role = ?",
            &[DbValue::Text(clean.to_string()), DbValue::Text(r.to_string())],
        )
        .await?
    } else {
        db.execute(
            "DELETE FROM push_subscriptions WHERE endpoint = ?",
            &[DbValue::Text(clean.to_string())],
        )
        .await?
    };
    Ok(res.changes > 0)
}

pub async fn delete_push_subscription_by_id(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<bool, DbError> {
    ensure_schema(db, now_iso).await?;
    if id <= 0 {
        return Ok(false);
    }
    let res = db
        .execute(
            "DELETE FROM push_subscriptions WHERE id = ?",
            &[DbValue::Integer(id)],
        )
        .await?;
    Ok(res.changes > 0)
}

pub async fn delete_push_subscriptions_for_sessions(
    db: &dyn DbExecutor,
    session_ids: &[String],
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    let mut seen = std::collections::HashSet::new();
    let clean_ids: Vec<String> = session_ids
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && seen.insert(s.clone()))
        .collect();
    if clean_ids.is_empty() {
        return Ok(());
    }
    let placeholders = clean_ids.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
    let params: Vec<DbValue> = clean_ids.into_iter().map(DbValue::Text).collect();
    db.execute(
        &format!("DELETE FROM push_subscriptions WHERE role = 'admin' AND session_id IN ({placeholders})"),
        &params,
    )
    .await?;
    Ok(())
}

pub async fn delete_all_other_admin_push_subscriptions(
    db: &dyn DbExecutor,
    keep_session_id: Option<&str>,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    if let Some(keep) = keep_session_id.map(str::trim).filter(|s| !s.is_empty()) {
        db.execute(
            "DELETE FROM push_subscriptions WHERE role = 'admin' AND (session_id IS NULL OR session_id != ?)",
            &[DbValue::Text(keep.to_string())],
        )
        .await?;
    } else {
        db.execute("DELETE FROM push_subscriptions WHERE role = 'admin'", &[])
            .await?;
    }
    Ok(())
}

pub async fn delete_staff_push_subscriptions(
    db: &dyn DbExecutor,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    db.execute("DELETE FROM push_subscriptions WHERE role = 'staff'", &[])
        .await?;
    Ok(())
}

pub async fn get_vapid_settings(
    db: &dyn DbExecutor,
    now_iso: &str,
) -> Result<Option<(String, String)>, DbError> {
    ensure_schema(db, now_iso).await?;
    let rows = db
        .batch_query(&[
            DbStatement::new(
                "SELECT value FROM settings WHERE key = ?",
                vec![DbValue::Text(VAPID_PUBLIC_SETTING_KEY.to_string())],
            ),
            DbStatement::new(
                "SELECT value FROM settings WHERE key = ?",
                vec![DbValue::Text(VAPID_PRIVATE_SETTING_KEY.to_string())],
            ),
        ])
        .await?;
    let pub_val = rows
        .first()
        .and_then(|r| r.first())
        .and_then(|row| row_opt_str(row, "value"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let priv_val = rows
        .get(1)
        .and_then(|r| r.first())
        .and_then(|row| row_opt_str(row, "value"))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    match (pub_val, priv_val) {
        (Some(p), Some(k)) => Ok(Some((p, k))),
        _ => Ok(None),
    }
}

pub async fn save_vapid_settings_if_absent(
    db: &dyn DbExecutor,
    pub_b64: &str,
    priv_jwk_json: &str,
    now_iso: &str,
) -> Result<(String, String), DbError> {
    ensure_schema(db, now_iso).await?;
    db.batch(&[
        DbStatement::new(
            "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
            vec![
                DbValue::Text(VAPID_PUBLIC_SETTING_KEY.to_string()),
                DbValue::Text(pub_b64.to_string()),
                DbValue::Text(now_iso.to_string()),
            ],
        ),
        DbStatement::new(
            "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
            vec![
                DbValue::Text(VAPID_PRIVATE_SETTING_KEY.to_string()),
                DbValue::Text(priv_jwk_json.to_string()),
                DbValue::Text(now_iso.to_string()),
            ],
        ),
    ])
    .await?;
    Ok(get_vapid_settings(db, now_iso)
        .await?
        .unwrap_or_else(|| (pub_b64.to_string(), priv_jwk_json.to_string())))
}
