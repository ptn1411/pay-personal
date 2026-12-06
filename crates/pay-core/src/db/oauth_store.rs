use crate::crypto::{generate_random_secret, sha256_hex};
use crate::db::executor::{
    row_i64, row_opt_str, row_str_or_empty, DbError, DbExecutor, DbValue,
};
use crate::db::auth::{epoch_ms_to_iso, parse_iso_to_epoch_ms};
use crate::db::schema::ensure_schema;
use crate::oauth::{
    normalize_client_name, validate_oauth_client_redirect_uri, ResolvedOauthClient,
    ACCESS_TOKEN_TTL_SEC, CODE_TTL_MS, REFRESH_TOKEN_TTL_SEC,
};
use crate::types::{McpOauthClientRecord, McpOauthSessionRecord, TokenEndpointAuthMethod};
use serde_json::Value;
use std::collections::BTreeSet;

#[derive(Debug, Clone)]
pub struct OauthCodeRow {
    pub code_hash: String,
    pub client_id: String,
    pub client_name: String,
    pub redirect_uri: String,
    pub scope: String,
    pub code_challenge: String,
    pub resource: Option<String>,
    pub expires_at: String,
}

#[derive(Debug, Clone)]
pub struct OauthTokenRow {
    pub id: i64,
    pub access_token_hash: String,
    pub refresh_token_hash: Option<String>,
    pub client_id: String,
    pub client_name: String,
    pub scope: String,
    pub resource: Option<String>,
    pub expires_at: String,
    pub refresh_expires_at: Option<String>,
    pub revoked_at: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AuthenticatedMcpOauthToken {
    pub id: i64,
    pub client_id: String,
    pub client_name: String,
    pub scope: String,
    pub allow_write: bool,
}

#[derive(Debug, Clone)]
pub enum RefreshRotationResult {
    Rotated {
        access_token: String,
        refresh_token: String,
        scope: String,
        expires_in: i64,
    },
    NotFoundOrReplayed {
        replayed_revoked: bool,
    },
    ClientMismatch,
    Expired,
}

pub async fn ensure_prev_refresh_column(db: &dyn DbExecutor, now_iso: &str) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    let cols = db
        .query_all("PRAGMA table_info(mcp_oauth_tokens)", &[])
        .await?;
    let has_col = cols
        .iter()
        .any(|r| row_str_or_empty(r, "name") == "previous_refresh_token_hash");
    if !has_col {
        if let Err(err) = db
            .execute(
                "ALTER TABLE mcp_oauth_tokens ADD COLUMN previous_refresh_token_hash TEXT",
                &[],
            )
            .await
        {
            if !err.0.to_ascii_lowercase().contains("duplicate column") {
                return Err(err);
            }
        }
    }
    Ok(())
}

pub async fn resolve_dcr_oauth_client(
    db: &dyn DbExecutor,
    client_id: &str,
    now_iso: &str,
) -> Result<Option<ResolvedOauthClient>, DbError> {
    ensure_schema(db, now_iso).await?;
    let row = db
        .query_one(
            "SELECT client_id, client_secret_hash, client_name, redirect_uris_json, token_endpoint_auth_method FROM mcp_oauth_clients WHERE client_id = ?",
            &[DbValue::Text(client_id.to_string())],
        )
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let uris_raw = row_str_or_empty(&row, "redirect_uris_json");
    let uris: Vec<String> = match serde_json::from_str::<Value>(&uris_raw) {
        Ok(Value::Array(arr)) => arr
            .into_iter()
            .filter_map(|v| match v {
                Value::String(s) => Some(s),
                other => Some(other.to_string()),
            })
            .collect(),
        _ => return Ok(None),
    };
    let raw_method = row_str_or_empty(&row, "token_endpoint_auth_method");
    let method = TokenEndpointAuthMethod::parse(&raw_method).unwrap_or(TokenEndpointAuthMethod::None);
    Ok(Some(ResolvedOauthClient {
        client_id: row_str_or_empty(&row, "client_id"),
        client_name: normalize_client_name(row_opt_str(&row, "client_name").as_deref(), "MCP Client"),
        redirect_uris: uris,
        token_endpoint_auth_method: method,
        client_secret_hash: row_opt_str(&row, "client_secret_hash"),
        is_cimd: false,
    }))
}

pub async fn insert_dcr_oauth_client(
    db: &dyn DbExecutor,
    client_id: &str,
    client_secret_hash: Option<&str>,
    client_name: &str,
    redirect_uris: &[String],
    auth_method: TokenEndpointAuthMethod,
    created_at: &str,
) -> Result<(), DbError> {
    ensure_schema(db, created_at).await?;
    db.execute(
        r#"INSERT INTO mcp_oauth_clients (
             client_id, client_secret_hash, client_name, redirect_uris_json, token_endpoint_auth_method, created_at
           ) VALUES (?, ?, ?, ?, ?, ?)"#,
        &[
            DbValue::Text(client_id.to_string()),
            DbValue::from(client_secret_hash.map(|s| s.to_string())),
            DbValue::Text(client_name.to_string()),
            DbValue::Text(serde_json::to_string(redirect_uris).unwrap_or_else(|_| "[]".into())),
            DbValue::Text(auth_method.as_str().to_string()),
            DbValue::Text(created_at.to_string()),
        ],
    )
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub async fn issue_oauth_code(
    db: &dyn DbExecutor,
    client_id: &str,
    client_name: &str,
    redirect_uri: &str,
    scope: &str,
    code_challenge: &str,
    resource: Option<&str>,
    now_ms: i64,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<String, DbError> {
    let created_at = epoch_ms_to_iso(now_ms);
    let expires_at = epoch_ms_to_iso(now_ms + CODE_TTL_MS);
    ensure_schema(db, &created_at).await?;
    let code = generate_random_secret("mcp_code_", 24, rng);
    let code_hash = sha256_hex(&code);
    db.execute(
        r#"INSERT INTO mcp_oauth_codes (
             code_hash, client_id, client_name, redirect_uri, scope, code_challenge, resource, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
        &[
            DbValue::Text(code_hash),
            DbValue::Text(client_id.to_string()),
            DbValue::Text(client_name.to_string()),
            DbValue::Text(redirect_uri.to_string()),
            DbValue::Text(scope.to_string()),
            DbValue::Text(code_challenge.to_string()),
            DbValue::from(resource.filter(|s| !s.is_empty()).map(|s| s.to_string())),
            DbValue::Text(expires_at),
            DbValue::Text(created_at),
        ],
    )
    .await?;
    Ok(code)
}

pub async fn consume_oauth_code_atomic(
    db: &dyn DbExecutor,
    raw_code: &str,
    now_iso: &str,
) -> Result<Option<OauthCodeRow>, DbError> {
    ensure_schema(db, now_iso).await?;
    let code_hash = sha256_hex(raw_code);
    let Some(row) = db
        .query_one(
            "SELECT * FROM mcp_oauth_codes WHERE code_hash = ?",
            &[DbValue::Text(code_hash.clone())],
        )
        .await?
    else {
        return Ok(None);
    };
    let del = db
        .execute(
            "DELETE FROM mcp_oauth_codes WHERE code_hash = ?",
            &[DbValue::Text(code_hash)],
        )
        .await?;
    if del.changes != 1 {
        return Ok(None);
    }
    Ok(Some(OauthCodeRow {
        code_hash: row_str_or_empty(&row, "code_hash"),
        client_id: row_str_or_empty(&row, "client_id"),
        client_name: row_str_or_empty(&row, "client_name"),
        redirect_uri: row_str_or_empty(&row, "redirect_uri"),
        scope: row_str_or_empty(&row, "scope"),
        code_challenge: row_str_or_empty(&row, "code_challenge"),
        resource: row_opt_str(&row, "resource"),
        expires_at: row_str_or_empty(&row, "expires_at"),
    }))
}

#[allow(clippy::too_many_arguments)]
pub async fn issue_oauth_token_pair(
    db: &dyn DbExecutor,
    client_id: &str,
    client_name: &str,
    scope: &str,
    resource: Option<&str>,
    now_ms: i64,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<(String, String), DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_schema(db, &now_iso).await?;
    let access_token = generate_random_secret("mcp_oa_", 24, rng);
    let refresh_token = generate_random_secret("mcp_rt_", 24, rng);
    let access_hash = sha256_hex(&access_token);
    let refresh_hash = sha256_hex(&refresh_token);
    let access_expires_at = epoch_ms_to_iso(now_ms + ACCESS_TOKEN_TTL_SEC * 1000);
    let refresh_expires_at = epoch_ms_to_iso(now_ms + REFRESH_TOKEN_TTL_SEC * 1000);

    db.execute(
        r#"INSERT INTO mcp_oauth_tokens (
             access_token_hash, refresh_token_hash, client_id, client_name, scope, resource,
             expires_at, refresh_expires_at, last_used_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
        &[
            DbValue::Text(access_hash),
            DbValue::Text(refresh_hash),
            DbValue::Text(client_id.to_string()),
            DbValue::Text(client_name.to_string()),
            DbValue::Text(scope.to_string()),
            DbValue::from(resource.map(|s| s.to_string())),
            DbValue::Text(access_expires_at),
            DbValue::Text(refresh_expires_at),
            DbValue::Text(now_iso.clone()),
            DbValue::Text(now_iso),
        ],
    )
    .await?;
    Ok((access_token, refresh_token))
}

pub async fn rotate_refresh_token_with_replay_detection(
    db: &dyn DbExecutor,
    raw_refresh_token: &str,
    client_id: &str,
    now_ms: i64,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<RefreshRotationResult, DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_prev_refresh_column(db, &now_iso).await?;
    let refresh_hash = sha256_hex(raw_refresh_token);
    let token_row = db
        .query_one(
            "SELECT * FROM mcp_oauth_tokens WHERE refresh_token_hash = ? AND revoked_at IS NULL",
            &[DbValue::Text(refresh_hash.clone())],
        )
        .await?;

    let Some(row) = token_row else {
        let replayed = db
            .query_one(
                "SELECT id FROM mcp_oauth_tokens WHERE previous_refresh_token_hash = ? AND client_id = ? AND revoked_at IS NULL LIMIT 1",
                &[
                    DbValue::Text(refresh_hash),
                    DbValue::Text(client_id.to_string()),
                ],
            )
            .await?;
        if let Some(rep) = replayed {
            let rep_id = row_i64(&rep, "id");
            db.execute(
                "UPDATE mcp_oauth_tokens SET revoked_at = ?, previous_refresh_token_hash = NULL WHERE id = ? AND revoked_at IS NULL",
                &[DbValue::Text(now_iso), DbValue::Integer(rep_id)],
            )
            .await?;
            return Ok(RefreshRotationResult::NotFoundOrReplayed {
                replayed_revoked: true,
            });
        }
        return Ok(RefreshRotationResult::NotFoundOrReplayed {
            replayed_revoked: false,
        });
    };

    let row_id = row_i64(&row, "id");
    let row_client_id = row_str_or_empty(&row, "client_id");
    if row_client_id != client_id {
        return Ok(RefreshRotationResult::ClientMismatch);
    }
    let refresh_expires_at = row_opt_str(&row, "refresh_expires_at");
    if refresh_expires_at
        .as_deref()
        .is_none_or(|exp| exp <= now_iso.as_str())
    {
        return Ok(RefreshRotationResult::Expired);
    }
    let scope = row_str_or_empty(&row, "scope");

    let new_access_token = generate_random_secret("mcp_oa_", 24, rng);
    let new_refresh_token = generate_random_secret("mcp_rt_", 24, rng);
    let new_access_hash = sha256_hex(&new_access_token);
    let new_refresh_hash = sha256_hex(&new_refresh_token);
    let new_access_expires_at = epoch_ms_to_iso(now_ms + ACCESS_TOKEN_TTL_SEC * 1000);
    let new_refresh_expires_at = epoch_ms_to_iso(now_ms + REFRESH_TOKEN_TTL_SEC * 1000);

    let upd = db
        .execute(
            r#"UPDATE mcp_oauth_tokens
               SET access_token_hash = ?, refresh_token_hash = ?, previous_refresh_token_hash = ?, expires_at = ?, refresh_expires_at = ?, last_used_at = ?
               WHERE id = ? AND refresh_token_hash = ? AND revoked_at IS NULL"#,
            &[
                DbValue::Text(new_access_hash),
                DbValue::Text(new_refresh_hash),
                DbValue::Text(refresh_hash.clone()),
                DbValue::Text(new_access_expires_at),
                DbValue::Text(new_refresh_expires_at),
                DbValue::Text(now_iso.clone()),
                DbValue::Integer(row_id),
                DbValue::Text(refresh_hash.clone()),
            ],
        )
        .await?;

    if upd.changes != 1 {
        db.execute(
            "UPDATE mcp_oauth_tokens SET revoked_at = ?, previous_refresh_token_hash = NULL WHERE id = ? AND previous_refresh_token_hash = ? AND revoked_at IS NULL",
            &[
                DbValue::Text(now_iso),
                DbValue::Integer(row_id),
                DbValue::Text(refresh_hash),
            ],
        )
        .await?;
        return Ok(RefreshRotationResult::NotFoundOrReplayed {
            replayed_revoked: true,
        });
    }

    Ok(RefreshRotationResult::Rotated {
        access_token: new_access_token,
        refresh_token: new_refresh_token,
        scope,
        expires_in: ACCESS_TOKEN_TTL_SEC,
    })
}

pub async fn revoke_oauth_token(
    db: &dyn DbExecutor,
    raw_token: &str,
    client_id: Option<&str>,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    let trimmed = raw_token.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let token_hash = sha256_hex(trimmed);
    if let Some(cid) = client_id.filter(|s| !s.is_empty()) {
        db.execute(
            "UPDATE mcp_oauth_tokens SET revoked_at = ? WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND client_id = ? AND revoked_at IS NULL",
            &[
                DbValue::Text(now_iso.to_string()),
                DbValue::Text(token_hash.clone()),
                DbValue::Text(token_hash),
                DbValue::Text(cid.to_string()),
            ],
        )
        .await?;
    } else {
        db.execute(
            "UPDATE mcp_oauth_tokens SET revoked_at = ? WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND revoked_at IS NULL",
            &[
                DbValue::Text(now_iso.to_string()),
                DbValue::Text(token_hash.clone()),
                DbValue::Text(token_hash),
            ],
        )
        .await?;
    }
    Ok(())
}

pub async fn authenticate_mcp_oauth_access_token(
    db: &dyn DbExecutor,
    raw_token: &str,
    expected_origin: &str,
    now_ms: i64,
) -> Result<Option<AuthenticatedMcpOauthToken>, DbError> {
    let now_iso = epoch_ms_to_iso(now_ms);
    ensure_schema(db, &now_iso).await?;
    let clean = raw_token.trim();
    if !clean.starts_with("mcp_oa_") {
        return Ok(None);
    }
    let hash = sha256_hex(clean);
    let Some(row) = db
        .query_one(
            r#"SELECT id, client_id, client_name, scope, resource, expires_at, revoked_at, last_used_at
               FROM mcp_oauth_tokens
               WHERE access_token_hash = ?
               LIMIT 1"#,
            &[DbValue::Text(hash)],
        )
        .await?
    else {
        return Ok(None);
    };
    if row_opt_str(&row, "revoked_at").is_some() {
        return Ok(None);
    }
    let expires_at = row_str_or_empty(&row, "expires_at");
    if expires_at.as_str() <= now_iso.as_str() {
        return Ok(None);
    }

    let clean_origin = expected_origin.trim().trim_end_matches('/');
    let token_resource = row_opt_str(&row, "resource")
        .unwrap_or_default()
        .trim()
        .trim_end_matches('/')
        .to_string();
    let resource_matches = token_resource.is_empty()
        || (!clean_origin.is_empty()
            && (token_resource == clean_origin || token_resource == format!("{clean_origin}/mcp")));
    if !resource_matches {
        return Ok(None);
    }

    let id = row_i64(&row, "id");
    let last_used_ms = row_opt_str(&row, "last_used_at")
        .and_then(|s| parse_iso_to_epoch_ms(&s));
    let needs_touch = match last_used_ms {
        Some(prev) => now_ms - prev >= 60_000,
        None => true,
    };
    if needs_touch {
        let _ = db
            .execute(
                "UPDATE mcp_oauth_tokens SET last_used_at = ? WHERE id = ?",
                &[DbValue::Text(now_iso), DbValue::Integer(id)],
            )
            .await;
    }

    let scope = row_opt_str(&row, "scope").unwrap_or_else(|| "mcp:read".to_string());
    let allow_write = scope.split_whitespace().any(|s| s == "mcp:write");
    Ok(Some(AuthenticatedMcpOauthToken {
        id,
        client_id: row_str_or_empty(&row, "client_id"),
        client_name: row_str_or_empty(&row, "client_name"),
        scope,
        allow_write,
    }))
}

pub async fn list_mcp_oauth_sessions(
    db: &dyn DbExecutor,
    now_iso: &str,
) -> Result<Vec<McpOauthSessionRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let rows = db
        .query_all(
            r#"SELECT id, client_id, client_name, scope, created_at, expires_at, last_used_at
               FROM mcp_oauth_tokens
               WHERE revoked_at IS NULL AND expires_at > ?
               ORDER BY id DESC"#,
            &[DbValue::Text(now_iso.to_string())],
        )
        .await?;
    Ok(rows
        .iter()
        .map(|r| McpOauthSessionRecord {
            id: row_i64(r, "id"),
            client_id: row_str_or_empty(r, "client_id"),
            client_name: row_str_or_empty(r, "client_name"),
            scope: row_opt_str(r, "scope").unwrap_or_else(|| "mcp:read".to_string()),
            created_at: row_str_or_empty(r, "created_at"),
            expires_at: row_str_or_empty(r, "expires_at"),
            last_used_at: row_opt_str(r, "last_used_at"),
        })
        .collect())
}

pub async fn revoke_mcp_oauth_session(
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
            "UPDATE mcp_oauth_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
            &[DbValue::Text(now_iso.to_string()), DbValue::Integer(id)],
        )
        .await?;
    Ok(res.changes > 0)
}

pub async fn list_mcp_oauth_clients(
    db: &dyn DbExecutor,
    now_iso: &str,
) -> Result<Vec<McpOauthClientRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    let rows = db
        .query_all(
            r#"SELECT
                 c.client_id,
                 c.client_name,
                 c.redirect_uris_json,
                 c.token_endpoint_auth_method,
                 c.created_at,
                 COUNT(t.id) AS active_tokens,
                 MAX(t.last_used_at) AS last_used_at
               FROM mcp_oauth_clients c
               LEFT JOIN mcp_oauth_tokens t
                 ON t.client_id = c.client_id AND t.revoked_at IS NULL AND t.expires_at > ?
               GROUP BY c.client_id, c.client_name, c.redirect_uris_json, c.token_endpoint_auth_method, c.created_at
               ORDER BY c.created_at DESC"#,
            &[DbValue::Text(now_iso.to_string())],
        )
        .await?;

    Ok(rows
        .iter()
        .map(|r| {
            let uris_raw = row_str_or_empty(r, "redirect_uris_json");
            let redirect_uris = match serde_json::from_str::<Value>(&uris_raw) {
                Ok(Value::Array(arr)) => arr
                    .into_iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect(),
                _ => Vec::new(),
            };
            let auth_method = TokenEndpointAuthMethod::parse(&row_str_or_empty(
                r,
                "token_endpoint_auth_method",
            ))
            .unwrap_or(TokenEndpointAuthMethod::None);
            McpOauthClientRecord {
                client_id: row_str_or_empty(r, "client_id"),
                client_name: row_str_or_empty(r, "client_name"),
                redirect_uris,
                token_endpoint_auth_method: auth_method,
                active_tokens: row_i64(r, "active_tokens"),
                last_used_at: row_opt_str(r, "last_used_at"),
                created_at: row_str_or_empty(r, "created_at"),
            }
        })
        .collect())
}

pub async fn create_manual_mcp_oauth_client(
    db: &dyn DbExecutor,
    client_name_raw: &str,
    redirect_uris_raw: &[String],
    auth_method: TokenEndpointAuthMethod,
    now_iso: &str,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<(McpOauthClientRecord, Option<String>), String> {
    ensure_schema(db, now_iso)
        .await
        .map_err(|e| e.to_string())?;
    let client_name: String = client_name_raw
        .chars()
        .map(|c| {
            let code = c as u32;
            if code <= 0x1F || code == 0x7F {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .chars()
        .take(100)
        .collect();
    if client_name.is_empty() {
        return Err("Tên OAuth Client không được để trống".to_string());
    }
    if redirect_uris_raw.is_empty() || redirect_uris_raw.len() > 20 {
        return Err("Danh sách redirect_uris phải có từ 1 đến 20 đường dẫn hợp lệ".to_string());
    }
    let mut seen = BTreeSet::new();
    let mut clean_uris = Vec::with_capacity(redirect_uris_raw.len());
    for raw in redirect_uris_raw {
        let valid = validate_oauth_client_redirect_uri(raw)?;
        if seen.insert(valid.clone()) {
            clean_uris.push(valid);
        }
    }

    let client_id = generate_random_secret("mcp_cli_", 12, rng);
    let client_secret = if auth_method == TokenEndpointAuthMethod::None {
        None
    } else {
        Some(generate_random_secret("mcp_sec_", 24, rng))
    };
    let client_secret_hash = client_secret.as_deref().map(sha256_hex);

    insert_dcr_oauth_client(
        db,
        &client_id,
        client_secret_hash.as_deref(),
        &client_name,
        &clean_uris,
        auth_method,
        now_iso,
    )
    .await
    .map_err(|e| e.0)?;

    Ok((
        McpOauthClientRecord {
            client_id,
            client_name,
            redirect_uris: clean_uris,
            token_endpoint_auth_method: auth_method,
            active_tokens: 0,
            last_used_at: None,
            created_at: now_iso.to_string(),
        },
        client_secret,
    ))
}

pub async fn delete_mcp_oauth_client(
    db: &dyn DbExecutor,
    client_id: &str,
    now_iso: &str,
) -> Result<bool, DbError> {
    ensure_schema(db, now_iso).await?;
    let clean_id = client_id.trim();
    if clean_id.is_empty() {
        return Ok(false);
    }
    let res = db
        .execute(
            "DELETE FROM mcp_oauth_clients WHERE client_id = ?",
            &[DbValue::Text(clean_id.to_string())],
        )
        .await?;
    let _ = db
        .execute(
            "UPDATE mcp_oauth_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL",
            &[
                DbValue::Text(now_iso.to_string()),
                DbValue::Text(clean_id.to_string()),
            ],
        )
        .await;
    let _ = db
        .execute(
            "DELETE FROM mcp_oauth_codes WHERE client_id = ?",
            &[DbValue::Text(clean_id.to_string())],
        )
        .await;
    Ok(res.changes > 0)
}
