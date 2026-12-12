use crate::crypto::sha256_hex;
use crate::db::executor::{
    row_i64, row_opt_str, row_str_or_empty, DbError, DbExecutor, DbRow, DbStatement, DbValue,
};
use crate::db::schema::ensure_schema;
use crate::types::{AdminAuthMethod, AdminSessionRecord};
use chrono::{DateTime, SecondsFormat};
use std::collections::HashSet;

pub const LOGIN_WINDOW_SEC: i64 = 15 * 60;
pub const LOGIN_MAX_FAILS: i64 = 8;

pub fn epoch_ms_to_iso(ms: i64) -> String {
    DateTime::from_timestamp_millis(ms)
        .unwrap_or(DateTime::UNIX_EPOCH)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn parse_iso_to_epoch_ms(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub async fn check_login_rate_limit(
    db: &dyn DbExecutor,
    ip: &str,
    now_sec: i64,
    now_iso: &str,
) -> Result<(bool, i64), DbError> {
    ensure_schema(db, now_iso).await?;
    let Some(row) = db
        .query_one(
            "SELECT fail_count, window_start FROM auth_rate_limits WHERE ip = ?",
            &[DbValue::Text(ip.to_string())],
        )
        .await?
    else {
        return Ok((true, 0));
    };
    let elapsed = now_sec - row_i64(&row, "window_start");
    if elapsed >= LOGIN_WINDOW_SEC {
        return Ok((true, 0));
    }
    let fail_count = row_i64(&row, "fail_count");
    if fail_count >= LOGIN_MAX_FAILS {
        return Ok((false, (LOGIN_WINDOW_SEC - elapsed).max(1)));
    }
    Ok((true, 0))
}

pub async fn record_login_failure(
    db: &dyn DbExecutor,
    ip: &str,
    now_sec: i64,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    db.execute(
        r#"INSERT INTO auth_rate_limits (ip, fail_count, window_start)
       VALUES (?, 1, ?)
       ON CONFLICT(ip) DO UPDATE SET
         fail_count = CASE
           WHEN excluded.window_start - auth_rate_limits.window_start >= ? THEN 1
           ELSE auth_rate_limits.fail_count + 1
         END,
         window_start = CASE
           WHEN excluded.window_start - auth_rate_limits.window_start >= ? THEN excluded.window_start
           ELSE auth_rate_limits.window_start
         END"#,
        &[
            DbValue::Text(ip.to_string()),
            DbValue::Integer(now_sec),
            DbValue::Integer(LOGIN_WINDOW_SEC),
            DbValue::Integer(LOGIN_WINDOW_SEC),
        ],
    )
    .await?;

    db.execute(
        "DELETE FROM auth_rate_limits WHERE window_start < ?",
        &[DbValue::Integer(now_sec - LOGIN_WINDOW_SEC * 2)],
    )
    .await?;
    Ok(())
}

pub async fn clear_login_failures(
    db: &dyn DbExecutor,
    ip: &str,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    db.execute(
        "DELETE FROM auth_rate_limits WHERE ip = ?",
        &[DbValue::Text(ip.to_string())],
    )
    .await?;
    Ok(())
}

pub async fn consume_action_rate_limit(
    db: &dyn DbExecutor,
    bucket_key: &str,
    max_count: i64,
    window_sec: i64,
    now_sec: i64,
    now_iso: &str,
) -> Result<(bool, i64), DbError> {
    ensure_schema(db, now_iso).await?;
    let row = db
        .query_one(
            r#"INSERT INTO auth_rate_limits (ip, fail_count, window_start)
       VALUES (?, 1, ?)
       ON CONFLICT(ip) DO UPDATE SET
         fail_count = CASE
           WHEN excluded.window_start - auth_rate_limits.window_start >= ? THEN 1
           ELSE auth_rate_limits.fail_count + 1
         END,
         window_start = CASE
           WHEN excluded.window_start - auth_rate_limits.window_start >= ? THEN excluded.window_start
           ELSE auth_rate_limits.window_start
         END
       RETURNING fail_count, window_start"#,
            &[
                DbValue::Text(bucket_key.to_string()),
                DbValue::Integer(now_sec),
                DbValue::Integer(window_sec),
                DbValue::Integer(window_sec),
            ],
        )
        .await?;

    let count = row.as_ref().map(|r| row_i64(r, "fail_count")).unwrap_or(1);
    let window_start = row
        .as_ref()
        .map(|r| row_i64(r, "window_start"))
        .unwrap_or(now_sec);
    if count > max_count {
        let elapsed = (now_sec - window_start).max(0);
        return Ok((false, (window_sec - elapsed).max(1)));
    }
    Ok((true, 0))
}

fn map_admin_session_row(row: &DbRow, current_session_id: Option<&str>) -> AdminSessionRecord {
    let session_id = row_str_or_empty(row, "session_id");
    let auth_method = match row_opt_str(row, "auth_method").as_deref() {
        Some("passkey") => AdminAuthMethod::Passkey,
        Some("google") => AdminAuthMethod::Google,
        Some("cf_access") => AdminAuthMethod::CfAccess,
        _ => AdminAuthMethod::Password,
    };
    AdminSessionRecord {
        id: row_i64(row, "id"),
        session_id: session_id.clone(),
        auth_method,
        user_email: row_opt_str(row, "user_email"),
        ip_address: row_opt_str(row, "ip_address"),
        user_agent: row_opt_str(row, "user_agent"),
        created_at: row_str_or_empty(row, "created_at"),
        last_used_at: row_str_or_empty(row, "last_used_at"),
        expires_at: row_str_or_empty(row, "expires_at"),
        is_current: current_session_id.is_some_and(|cur| cur == session_id),
    }
}

pub struct CreateAdminSessionInput<'a> {
    pub session_id: &'a str,
    pub raw_token: &'a str,
    pub auth_method: AdminAuthMethod,
    pub user_email: Option<&'a str>,
    pub ip_address: Option<&'a str>,
    pub user_agent: Option<&'a str>,
    pub ttl_seconds: Option<i64>,
    pub expires_at: Option<&'a str>,
}

pub async fn create_admin_session_record(
    db: &dyn DbExecutor,
    input: CreateAdminSessionInput<'_>,
    now_ms: i64,
) -> Result<AdminSessionRecord, DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_schema(db, &now_iso).await?;
    let session_id = input.session_id.trim();
    if session_id.is_empty() || input.raw_token.is_empty() {
        return Err(DbError("sessionId và rawToken không được rỗng".to_string()));
    }
    let token_hash = sha256_hex(input.raw_token);
    let ttl = input.ttl_seconds.unwrap_or(7 * 24 * 3600);
    let expires_at = input
        .expires_at
        .map(ToString::to_string)
        .unwrap_or_else(|| epoch_ms_to_iso(now_ms + ttl * 1000));
    let user_email = input
        .user_email
        .map(|s| s.trim().to_lowercase().chars().take(160).collect::<String>())
        .filter(|s| !s.is_empty());
    let ip_address = input
        .ip_address
        .map(|s| s.trim().chars().take(128).collect::<String>())
        .filter(|s| !s.is_empty());
    let user_agent = input
        .user_agent
        .map(|s| s.trim().chars().take(512).collect::<String>())
        .filter(|s| !s.is_empty());
    let method_str = match input.auth_method {
        AdminAuthMethod::Passkey => "passkey",
        AdminAuthMethod::Google => "google",
        AdminAuthMethod::CfAccess => "cf_access",
        AdminAuthMethod::Password => "password",
    };

    let res = db
        .execute(
            r#"INSERT INTO admin_sessions (
        session_id, session_token_hash, auth_method, user_email, ip_address, user_agent,
        created_at, last_used_at, expires_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)"#,
            &[
                DbValue::Text(session_id.to_string()),
                DbValue::Text(token_hash),
                DbValue::Text(method_str.to_string()),
                DbValue::from(user_email.clone()),
                DbValue::from(ip_address.clone()),
                DbValue::from(user_agent.clone()),
                DbValue::Text(now_iso.clone()),
                DbValue::Text(now_iso.clone()),
                DbValue::Text(expires_at.clone()),
            ],
        )
        .await?;

    Ok(AdminSessionRecord {
        id: res.last_row_id,
        session_id: session_id.to_string(),
        auth_method: input.auth_method,
        user_email,
        ip_address,
        user_agent,
        created_at: now_iso.clone(),
        last_used_at: now_iso,
        expires_at,
        is_current: true,
    })
}

pub async fn validate_tracked_admin_session_with_touch(
    db: &dyn DbExecutor,
    session_id: &str,
    raw_token: &str,
    now_ms: i64,
) -> Result<(bool, bool), DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_schema(db, &now_iso).await?;
    let clean_id = session_id.trim();
    if clean_id.is_empty() || raw_token.is_empty() {
        return Ok((false, false));
    }
    let token_hash = sha256_hex(raw_token);
    let Some(row) = db
        .query_one(
            r#"SELECT id, last_used_at FROM admin_sessions
       WHERE session_id = ? AND session_token_hash = ? AND revoked_at IS NULL AND expires_at > ?
       LIMIT 1"#,
            &[
                DbValue::Text(clean_id.to_string()),
                DbValue::Text(token_hash),
                DbValue::Text(now_iso),
            ],
        )
        .await?
    else {
        return Ok((false, false));
    };

    let needs_touch = match row_opt_str(&row, "last_used_at").and_then(|s| parse_iso_to_epoch_ms(&s))
    {
        Some(last_ms) => now_ms - last_ms >= 60_000,
        None => true,
    };
    Ok((true, needs_touch))
}

pub async fn validate_tracked_admin_session(
    db: &dyn DbExecutor,
    session_id: &str,
    raw_token: &str,
    now_ms: i64,
) -> Result<bool, DbError> {
    let (active, _) =
        validate_tracked_admin_session_with_touch(db, session_id, raw_token, now_ms).await?;
    Ok(active)
}

pub async fn touch_admin_session(
    db: &dyn DbExecutor,
    session_id: &str,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    let clean_id = session_id.trim();
    if clean_id.is_empty() {
        return Ok(());
    }
    db.execute(
        "UPDATE admin_sessions SET last_used_at = ? WHERE session_id = ? AND revoked_at IS NULL",
        &[
            DbValue::Text(now_iso.to_string()),
            DbValue::Text(clean_id.to_string()),
        ],
    )
    .await?;
    Ok(())
}

pub async fn list_active_admin_sessions(
    db: &dyn DbExecutor,
    current_session_id: Option<&str>,
    now_iso: &str,
) -> Result<Vec<AdminSessionRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let rows = db
        .query_all(
            r#"SELECT id, session_id, auth_method, user_email, ip_address, user_agent, created_at, last_used_at, expires_at
       FROM admin_sessions
       WHERE revoked_at IS NULL AND expires_at > ?
       ORDER BY last_used_at DESC, id DESC"#,
            &[DbValue::Text(now_iso.to_string())],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| map_admin_session_row(r, current_session_id))
        .collect())
}

pub async fn revoke_admin_session_by_id_with_info(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<(bool, Option<String>), DbError> {
    ensure_schema(db, now_iso).await?;
    if id <= 0 {
        return Ok((false, None));
    }
    let select_rows = db
        .query_all(
            "SELECT session_id FROM admin_sessions WHERE id = ? AND revoked_at IS NULL",
            &[DbValue::Integer(id)],
        )
        .await?;
    let upd = db
        .execute(
            "UPDATE admin_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
            &[DbValue::Text(now_iso.to_string()), DbValue::Integer(id)],
        )
        .await?;
    let revoked = upd.changes > 0;
    let session_id = if revoked {
        select_rows
            .first()
            .and_then(|r| row_opt_str(r, "session_id"))
    } else {
        None
    };
    Ok((revoked, session_id))
}

pub async fn revoke_admin_session_by_id(
    db: &dyn DbExecutor,
    id: i64,
    now_iso: &str,
) -> Result<bool, DbError> {
    let (revoked, _) = revoke_admin_session_by_id_with_info(db, id, now_iso).await?;
    Ok(revoked)
}

pub async fn revoke_admin_session_by_session_id(
    db: &dyn DbExecutor,
    session_id: &str,
    now_iso: &str,
) -> Result<bool, DbError> {
    ensure_schema(db, now_iso).await?;
    let clean_id = session_id.trim();
    if clean_id.is_empty() {
        return Ok(false);
    }
    let res = db
        .execute(
            "UPDATE admin_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL",
            &[
                DbValue::Text(now_iso.to_string()),
                DbValue::Text(clean_id.to_string()),
            ],
        )
        .await?;
    Ok(res.changes > 0)
}

pub async fn revoke_other_admin_sessions(
    db: &dyn DbExecutor,
    keep_session_id: Option<&str>,
    now_iso: &str,
) -> Result<u64, DbError> {
    ensure_schema(db, now_iso).await?;
    let keep = keep_session_id.map(str::trim).unwrap_or("");
    let res = if !keep.is_empty() {
        db.execute(
            "UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND session_id != ?",
            &[
                DbValue::Text(now_iso.to_string()),
                DbValue::Text(keep.to_string()),
            ],
        )
        .await?
    } else {
        db.execute(
            "UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL",
            &[DbValue::Text(now_iso.to_string())],
        )
        .await?
    };
    Ok(res.changes)
}

pub async fn revoke_google_admin_sessions(
    db: &dyn DbExecutor,
    allowed_emails: Option<&[String]>,
    now_iso: &str,
) -> Result<Vec<String>, DbError> {
    ensure_schema(db, now_iso).await?;
    let mut seen = HashSet::new();
    let mut clean_allowed = Vec::new();
    if let Some(list) = allowed_emails {
        for e in list {
            let c = e.trim().to_lowercase();
            if !c.is_empty() && seen.insert(c.clone()) {
                clean_allowed.push(c);
            }
        }
    }

    let mut select_sql =
        "SELECT session_id FROM admin_sessions WHERE auth_method = 'google' AND revoked_at IS NULL"
            .to_string();
    let mut update_sql =
        "UPDATE admin_sessions SET revoked_at = ? WHERE auth_method = 'google' AND revoked_at IS NULL"
            .to_string();
    let mut filter_params = Vec::new();

    if !clean_allowed.is_empty() {
        let placeholders = clean_allowed
            .iter()
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(", ");
        let email_clause = format!(" AND (user_email IS NULL OR LOWER(user_email) NOT IN ({placeholders}))");
        select_sql.push_str(&email_clause);
        update_sql.push_str(&email_clause);
        for e in &clean_allowed {
            filter_params.push(DbValue::Text(e.clone()));
        }
    }

    let select_rows = db.query_all(&select_sql, &filter_params).await?;
    let mut update_params = Vec::with_capacity(1 + filter_params.len());
    update_params.push(DbValue::Text(now_iso.to_string()));
    update_params.extend(filter_params);
    let upd = db.execute(&update_sql, &update_params).await?;
    if upd.changes == 0 {
        return Ok(Vec::new());
    }
    Ok(select_rows
        .iter()
        .filter_map(|r| row_opt_str(r, "session_id"))
        .collect())
}

pub async fn prune_expired_auth_artifacts(db: &dyn DbExecutor, now_ms: i64) -> Result<(), DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_schema(db, &now_iso).await?;
    let now_sec = now_ms / 1000;
    let cutoff_7d_iso = epoch_ms_to_iso(now_ms - 7 * 24 * 3600 * 1000);

    db.batch(&[
        DbStatement::new(
            "DELETE FROM mcp_oauth_codes WHERE expires_at < ?",
            vec![DbValue::Text(now_iso)],
        ),
        DbStatement::new(
            "DELETE FROM auth_rate_limits WHERE window_start < ?",
            vec![DbValue::Integer(now_sec - LOGIN_WINDOW_SEC * 2)],
        ),
        DbStatement::new(
            r#"DELETE FROM mcp_oauth_tokens
         WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
            OR (expires_at < ? AND (refresh_expires_at IS NULL OR refresh_expires_at < ?))"#,
            vec![
                DbValue::Text(cutoff_7d_iso.clone()),
                DbValue::Text(cutoff_7d_iso.clone()),
                DbValue::Text(cutoff_7d_iso.clone()),
            ],
        ),
        DbStatement::new(
            r#"DELETE FROM admin_sessions
         WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
            OR expires_at < ?"#,
            vec![
                DbValue::Text(cutoff_7d_iso.clone()),
                DbValue::Text(cutoff_7d_iso),
            ],
        ),
    ])
    .await?;
    Ok(())
}
