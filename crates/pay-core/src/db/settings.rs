use crate::banks::DEFAULT_AUTHORIZED_EMAIL_SENDERS;
use crate::crypto::{
    generate_random_secret, hash_password_pbkdf2, sha256_hex, timing_safe_equal_str,
    verify_password_pbkdf2, PBKDF2_DEFAULT_ITERATIONS,
};
use crate::db::executor::{
    row_bool, row_i64, row_opt_str, row_str_or_empty, DbError, DbExecutor, DbRow, DbStatement,
    DbValue, ISOLATE_CACHE_TTL_MS,
};
use crate::db::schema::ensure_schema;
pub use crate::catalog::{
    sanitize_bill_prefix, sanitize_catalog_mapping, sanitize_dot_path,
    sanitize_receipt_logo_data_url, sanitize_receipt_style,
};
use crate::halftone::sanitize_halftone_preset;
pub use crate::openai_compat::{
    is_masked_secret_placeholder, mask_secret_preview, resolve_origin_bound_secret,
};
use crate::types::{
    AdminPasswordSource, AiProviderMode, AppSettings, BankAccountRecord, BillSeqMode,
    CatalogItem, HalftonePreset, McpToolGroupId, UniversalParserConfig,
};
use crate::universal_parser::parse_universal_parser_config_json;
use crate::vietqr::normalize_account_number;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Default)]
pub struct RuntimeEnvConfig {
    // Request-local origin set by trusted adapters only, never by webhook JSON.
    pub ingest_origin: Option<&'static str>,
    // Set only at authenticated bank ingress; never read from payloads.
    pub staff_ingress: bool,
    pub admin_password: String,
    pub session_secret: String,
    pub ingest_secret: String,
    pub allow_local_webhooks: bool,
    pub google_client_id: String,
    pub admin_allowed_emails: String,
}

fn env_sig_settings(env: &RuntimeEnvConfig) -> String {
    format!(
        "{}|{}|{}",
        env.admin_password.trim(),
        env.session_secret.trim(),
        env.ingest_secret.trim()
    )
}

fn env_sig_secrets(env: &RuntimeEnvConfig) -> String {
    format!("{}|{}", env.admin_password.trim(), env.session_secret.trim())
}

#[derive(Debug, Clone)]
pub struct RuntimeSecrets {
    pub admin_password: String,
    pub admin_password_hash: Option<String>,
    pub password_source: AdminPasswordSource,
    pub session_secret: String,
    pub admin_password_generated: bool,
    pub admin_password_claimed: bool,
}

pub fn redact_settings_for_client(mut settings: AppSettings) -> AppSettings {
    settings.ai_custom_has_key = Some(!settings.ai_custom_api_key.is_empty());
    settings.ai_custom_api_key = mask_secret_preview(&settings.ai_custom_api_key);
    settings.catalog_api_key = mask_secret_preview(&settings.catalog_api_key);
    settings.telegram_bot_token = mask_secret_preview(&settings.telegram_bot_token);
    settings
}

fn parse_json_string_array(raw: Option<&str>) -> Vec<String> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<serde_json::Value>>(s)
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| match v {
                    serde_json::Value::String(s) => Some(s),
                    serde_json::Value::Number(n) => Some(n.to_string()),
                    serde_json::Value::Bool(b) => Some(b.to_string()),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_halftone_presets(raw: Option<&str>, fallback_created_at: &str) -> Vec<HalftonePreset> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(s) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|v| sanitize_halftone_preset(v, fallback_created_at))
        .take(20)
        .collect()
}

fn parse_catalog_preset_items(raw: Option<&str>) -> Vec<CatalogItem> {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(s) else {
        return Vec::new();
    };
    crate::catalog::normalize_catalog_payload(&val, None)
}

pub fn normalize_email_items(raw_list: &[String]) -> (Vec<String>, Vec<String>) {
    let mut seen = HashSet::new();
    let mut valid = Vec::new();
    let mut invalid = Vec::new();
    for item in raw_list {
        let clean = item.trim().to_lowercase();
        if clean.is_empty() {
            continue;
        }
        let is_valid = is_valid_admin_email(&clean);
        if !is_valid {
            invalid.push(clean);
            continue;
        }
        if seen.insert(clean.clone()) {
            valid.push(clean);
        }
    }
    (valid, invalid)
}

fn is_valid_admin_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    if local.is_empty() || local.chars().any(char::is_whitespace) {
        return false;
    }
    if domain.chars().any(char::is_whitespace) || domain.contains('@') {
        return false;
    }
    let Some((_, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    !domain.starts_with('.')
        && tld.len() >= 2
        && tld
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub fn resolve_allowed_admin_emails(settings: &AppSettings, env: &RuntimeEnvConfig) -> Vec<String> {
    let env_items: Vec<String> = env
        .admin_allowed_emails
        .split(|c: char| c.is_whitespace() || c == ',' || c == ';')
        .map(ToString::to_string)
        .collect();
    let (from_settings, _) = normalize_email_items(&settings.admin_allowed_emails);
    let (from_env, _) = normalize_email_items(&env_items);
    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    for email in from_settings.into_iter().chain(from_env) {
        if seen.insert(email.clone()) {
            merged.push(email);
        }
    }
    merged
}

pub fn resolve_google_client_id(settings: &AppSettings, env: &RuntimeEnvConfig) -> String {
    let s = settings.google_client_id.trim();
    if !s.is_empty() {
        s.to_string()
    } else {
        env.google_client_id.trim().to_string()
    }
}

pub async fn get_or_create_internal_session_secret(
    db: &dyn DbExecutor,
    now_iso: &str,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<String, DbError> {
    ensure_schema(db, now_iso).await?;
    if let Some(row) = db
        .query_one(
            "SELECT value FROM settings WHERE key = ?",
            &[DbValue::Text("internal_session_secret".to_string())],
        )
        .await?
    {
        if let Some(val) = row_opt_str(&row, "value") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
    }

    let generated = generate_random_secret("sess_", 32, rng);
    db.execute(
        "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
        &[
            DbValue::Text("internal_session_secret".to_string()),
            DbValue::Text(generated.clone()),
            DbValue::Text(now_iso.to_string()),
        ],
    )
    .await?;
    if let Some(row) = db
        .query_one(
            "SELECT value FROM settings WHERE key = ?",
            &[DbValue::Text("internal_session_secret".to_string())],
        )
        .await?
    {
        if let Some(val) = row_opt_str(&row, "value") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
    }
    Ok(generated)
}

async fn read_or_create_setting(
    db: &dyn DbExecutor,
    key: &str,
    now_iso: &str,
    create: impl FnOnce() -> String,
) -> Result<String, DbError> {
    if let Some(row) = db
        .query_one(
            "SELECT value FROM settings WHERE key = ?",
            &[DbValue::Text(key.to_string())],
        )
        .await?
    {
        if let Some(val) = row_opt_str(&row, "value") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
    }

    let created = create();
    db.execute(
        "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
        &[
            DbValue::Text(key.to_string()),
            DbValue::Text(created.clone()),
            DbValue::Text(now_iso.to_string()),
        ],
    )
    .await?;
    if let Some(row) = db
        .query_one(
            "SELECT value FROM settings WHERE key = ?",
            &[DbValue::Text(key.to_string())],
        )
        .await?
    {
        if let Some(val) = row_opt_str(&row, "value") {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
    }
    Ok(created)
}

pub async fn mark_generated_admin_password_claimed(
    db: &dyn DbExecutor,
    now_iso: &str,
) -> Result<(), DbError> {
    ensure_schema(db, now_iso).await?;
    db.execute(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
        &[
            DbValue::Text("generated_admin_password_claimed".to_string()),
            DbValue::Text("true".to_string()),
            DbValue::Text(now_iso.to_string()),
        ],
    )
    .await?;
    if let Some(cache) = db.isolate_cache() {
        cache.clear_settings_and_secrets();
    }
    Ok(())
}

pub async fn resolve_runtime_secrets(
    db: &dyn DbExecutor,
    env: &RuntimeEnvConfig,
    now_iso: &str,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<RuntimeSecrets, DbError> {
    ensure_schema(db, now_iso).await?;
    let sig = env_sig_secrets(env);
    if let (Some(cache), Some(now_ms)) = (db.isolate_cache(), db.current_epoch_ms()) {
        let hit = cache.secrets.lock().ok().and_then(|g| {
            g.as_ref()
                .filter(|(s, exp, _)| *s == sig && now_ms < *exp)
                .map(|(_, _, val)| val.clone())
        });
        if let Some(val) = hit {
            return Ok(val);
        }
    }
    let resolved = resolve_runtime_secrets_uncached(db, env, now_iso, rng).await?;
    if let (Some(cache), Some(now_ms)) = (db.isolate_cache(), db.current_epoch_ms()) {
        if let Ok(mut g) = cache.secrets.lock() {
            *g = Some((sig, now_ms + ISOLATE_CACHE_TTL_MS, resolved.clone()));
        }
    }
    Ok(resolved)
}

async fn resolve_runtime_secrets_uncached(
    db: &dyn DbExecutor,
    env: &RuntimeEnvConfig,
    now_iso: &str,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<RuntimeSecrets, DbError> {
    let env_admin = env.admin_password.trim();
    let env_session = env.session_secret.trim();

    let rows = db
        .query_all(
            r#"SELECT key, value FROM settings WHERE key IN (
        'internal_session_secret',
        'admin_password_hash',
        'generated_admin_password',
        'generated_admin_password_claimed'
      )"#,
            &[],
        )
        .await?;
    let mut map = HashMap::new();
    for r in rows {
        if let (Some(k), Some(v)) = (row_opt_str(&r, "key"), row_opt_str(&r, "value")) {
            map.insert(k, v);
        }
    }

    let mut base_secret = if !env_session.is_empty() {
        env_session.to_string()
    } else {
        map.get("internal_session_secret")
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    };
    if base_secret.is_empty() {
        base_secret = get_or_create_internal_session_secret(db, now_iso, rng).await?;
    }

    if !env_admin.is_empty() {
        let pass_digest = sha256_hex(&format!("admin-pass-bind:{env_admin}"));
        return Ok(RuntimeSecrets {
            admin_password: env_admin.to_string(),
            admin_password_hash: None,
            password_source: AdminPasswordSource::Env,
            session_secret: format!("{base_secret}:{pass_digest}"),
            admin_password_generated: false,
            admin_password_claimed: false,
        });
    }

    let custom_hash = map
        .get("admin_password_hash")
        .map(|s| s.trim())
        .unwrap_or("");
    if !custom_hash.is_empty() {
        let pass_digest = sha256_hex(&format!("admin-pass-bind:{custom_hash}"));
        return Ok(RuntimeSecrets {
            admin_password: "__custom_hash__".to_string(),
            admin_password_hash: Some(custom_hash.to_string()),
            password_source: AdminPasswordSource::Custom,
            session_secret: format!("{base_secret}:{pass_digest}"),
            admin_password_generated: false,
            admin_password_claimed: true,
        });
    }

    let mut admin_password = map
        .get("generated_admin_password")
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let existed_before = !admin_password.is_empty();
    if admin_password.is_empty() {
        admin_password = read_or_create_setting(db, "generated_admin_password", now_iso, || {
            generate_random_secret("pp_", 12, rng)
        })
        .await?;
    }
    let mut is_claimed = map
        .get("generated_admin_password_claimed")
        .is_some_and(|v| v == "true");

    if existed_before && !is_claimed {
        let prior = db
            .query_one(
                r#"SELECT (
              EXISTS(SELECT 1 FROM admin_sessions LIMIT 1) OR
              EXISTS(SELECT 1 FROM bank_accounts LIMIT 1) OR
              EXISTS(SELECT 1 FROM transactions LIMIT 1) OR
              EXISTS(SELECT 1 FROM payment_links LIMIT 1) OR
              EXISTS(SELECT 1 FROM webhooks LIMIT 1) OR
              EXISTS(SELECT 1 FROM inbound_events LIMIT 1) OR
              EXISTS(SELECT 1 FROM mcp_oauth_tokens LIMIT 1) OR
              EXISTS(SELECT 1 FROM settings WHERE (key = 'shop_name' AND value != '') OR (key = 'google_auth_enabled' AND value = 'true') LIMIT 1)
            ) AS active"#,
                &[],
            )
            .await?;
        if prior.as_ref().is_some_and(|r| row_i64(r, "active") == 1) {
            db.execute(
                "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
                &[
                    DbValue::Text("generated_admin_password_claimed".to_string()),
                    DbValue::Text("true".to_string()),
                    DbValue::Text(now_iso.to_string()),
                ],
            )
            .await?;
            is_claimed = true;
        }
    }

    let pass_digest = sha256_hex(&format!("admin-pass-bind:{admin_password}"));
    Ok(RuntimeSecrets {
        admin_password,
        admin_password_hash: None,
        password_source: AdminPasswordSource::Generated,
        session_secret: format!("{base_secret}:{pass_digest}"),
        admin_password_generated: true,
        admin_password_claimed: is_claimed,
    })
}

pub fn verify_admin_password_input(supplied: &str, secrets: &RuntimeSecrets) -> bool {
    if supplied.is_empty() {
        return false;
    }
    if secrets.password_source == AdminPasswordSource::Custom {
        if let Some(hash) = secrets.admin_password_hash.as_deref() {
            return verify_password_pbkdf2(supplied, hash);
        }
    }
    if secrets.admin_password.is_empty() || secrets.admin_password == "__custom_hash__" {
        return false;
    }
    timing_safe_equal_str(supplied, &secrets.admin_password)
}

pub async fn update_custom_admin_password(
    db: &dyn DbExecutor,
    env: &RuntimeEnvConfig,
    new_password: &str,
    now_iso: &str,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<(), String> {
    let char_len = new_password.chars().count();
    if !(8..=128).contains(&char_len) {
        return Err("Mật khẩu mới phải có độ dài từ 8 đến 128 ký tự".to_string());
    }
    let hash = hash_password_pbkdf2(new_password, PBKDF2_DEFAULT_ITERATIONS, rng)?;
    update_custom_admin_password_with_hash(db, env, char_len, hash, now_iso).await
}

pub async fn update_custom_admin_password_with_hash(
    db: &dyn DbExecutor,
    env: &RuntimeEnvConfig,
    new_password_char_len: usize,
    precomputed_hash: String,
    now_iso: &str,
) -> Result<(), String> {
    ensure_schema(db, now_iso)
        .await
        .map_err(|e| e.to_string())?;
    if !env.admin_password.trim().is_empty() {
        return Err(
            "Mật khẩu quản trị đang được khoá bởi biến môi trường ADMIN_PASSWORD".to_string(),
        );
    }
    if !(8..=128).contains(&new_password_char_len) {
        return Err("Mật khẩu mới phải có độ dài từ 8 đến 128 ký tự".to_string());
    }
    db.batch(&[
        DbStatement::new(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            vec![
                DbValue::Text("admin_password_hash".to_string()),
                DbValue::Text(precomputed_hash),
                DbValue::Text(now_iso.to_string()),
            ],
        ),
        DbStatement::new(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            vec![
                DbValue::Text("generated_admin_password_claimed".to_string()),
                DbValue::Text("true".to_string()),
                DbValue::Text(now_iso.to_string()),
            ],
        ),
        DbStatement::new(
            "DELETE FROM settings WHERE key = ?",
            vec![DbValue::Text("generated_admin_password".to_string())],
        ),
    ])
    .await
    .map_err(|e| e.to_string())?;
    if let Some(cache) = db.isolate_cache() {
        cache.clear_settings_and_secrets();
    }
    Ok(())
}

pub async fn get_settings(
    db: &dyn DbExecutor,
    env: &RuntimeEnvConfig,
    now_iso: &str,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<AppSettings, DbError> {
    ensure_schema(db, now_iso).await?;
    let sig = env_sig_settings(env);
    if let (Some(cache), Some(now_ms)) = (db.isolate_cache(), db.current_epoch_ms()) {
        let hit = cache.settings.lock().ok().and_then(|g| {
            g.as_ref()
                .filter(|(s, exp, _)| *s == sig && now_ms < *exp)
                .map(|(_, _, val)| val.clone())
        });
        if let Some(val) = hit {
            return Ok(val);
        }
    }
    let resolved = get_settings_uncached(db, env, now_iso, rng).await?;
    if let (Some(cache), Some(now_ms)) = (db.isolate_cache(), db.current_epoch_ms()) {
        if let Ok(mut g) = cache.settings.lock() {
            *g = Some((sig, now_ms + ISOLATE_CACHE_TTL_MS, resolved.clone()));
        }
    }
    Ok(resolved)
}

async fn get_settings_uncached(
    db: &dyn DbExecutor,
    env: &RuntimeEnvConfig,
    now_iso: &str,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<AppSettings, DbError> {
    let rows = db.query_all("SELECT key, value FROM settings", &[]).await?;
    let mut map = HashMap::new();
    for r in rows {
        if let (Some(k), Some(v)) = (row_opt_str(&r, "key"), r.get("value").and_then(|x| x.as_str()))
        {
            map.insert(k, v.to_string());
        }
    }

    let mut api_key = map.get("ingest_api_key").cloned().unwrap_or_default();
    let mut hmac_secret = map.get("ingest_hmac_secret").cloned().unwrap_or_default();
    let mut staff_token = map.get("staff_viewer_token").cloned().unwrap_or_default();
    let mut mcp_api_key = map.get("mcp_api_key").cloned().unwrap_or_default();

    let mut missing_defaults: Vec<(&'static str, String)> = Vec::new();
    if api_key.is_empty() {
        api_key = if !env.ingest_secret.trim().is_empty() {
            env.ingest_secret.trim().to_string()
        } else {
            generate_random_secret("pp_live_", 16, rng)
        };
        missing_defaults.push(("ingest_api_key", api_key.clone()));
    }
    if hmac_secret.is_empty() {
        hmac_secret = if !env.ingest_secret.trim().is_empty() {
            env.ingest_secret.trim().to_string()
        } else {
            generate_random_secret("whsec_", 16, rng)
        };
        missing_defaults.push(("ingest_hmac_secret", hmac_secret.clone()));
    }
    if staff_token.is_empty() {
        staff_token = generate_random_secret("stf_", 16, rng);
        missing_defaults.push(("staff_viewer_token", staff_token.clone()));
    }
    if mcp_api_key.is_empty() {
        mcp_api_key = generate_random_secret("mcp_live_", 16, rng);
        missing_defaults.push(("mcp_api_key", mcp_api_key.clone()));
    }

    if !missing_defaults.is_empty() {
        let stmts: Vec<DbStatement> = missing_defaults
            .iter()
            .map(|(k, v)| {
                DbStatement::new(
                    "INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
                    vec![
                        DbValue::Text((*k).to_string()),
                        DbValue::Text(v.clone()),
                        DbValue::Text(now_iso.to_string()),
                    ],
                )
            })
            .collect();
        db.batch(&stmts).await?;
        let placeholders = missing_defaults
            .iter()
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(", ");
        let params: Vec<DbValue> = missing_defaults
            .iter()
            .map(|(k, _)| DbValue::Text((*k).to_string()))
            .collect();
        let reread = db
            .query_all(
                &format!("SELECT key, value FROM settings WHERE key IN ({placeholders})"),
                &params,
            )
            .await?;
        for r in reread {
            if let (Some(k), Some(v)) = (row_opt_str(&r, "key"), row_opt_str(&r, "value")) {
                if !v.is_empty() {
                    match k.as_str() {
                        "ingest_api_key" => api_key = v,
                        "ingest_hmac_secret" => hmac_secret = v,
                        "staff_viewer_token" => staff_token = v,
                        "mcp_api_key" => mcp_api_key = v,
                        _ => {}
                    }
                }
            }
        }
    }

    let bill_prefix = sanitize_bill_prefix(map.get("bill_prefix").map(String::as_str), "HD");
    let prefixes = if map.contains_key("order_prefixes") {
        let parsed = parse_json_string_array(map.get("order_prefixes").map(String::as_str));
        if parsed.is_empty() {
            vec!["DH".to_string(), bill_prefix.clone()]
        } else {
            parsed
        }
    } else {
        vec![
            "DH".to_string(),
            "HD".to_string(),
            "ORD".to_string(),
            "PAY".to_string(),
            "TT".to_string(),
        ]
    };

    let allowed_senders = if map.contains_key("allowed_email_senders") {
        parse_json_string_array(map.get("allowed_email_senders").map(String::as_str))
    } else {
        DEFAULT_AUTHORIZED_EMAIL_SENDERS
            .iter()
            .map(|s| (*s).to_string())
            .collect()
    };

    let staff_allowed_banks = if map.contains_key("staff_allowed_banks") {
        parse_json_string_array(map.get("staff_allowed_banks").map(String::as_str))
            .into_iter()
            .map(|s| s.to_uppercase())
            .collect()
    } else {
        Vec::new()
    };

    let bill_seq_mode = match map.get("bill_seq_mode").map(String::as_str) {
        Some("counter") => BillSeqMode::Counter,
        Some("random") => BillSeqMode::Random,
        _ => BillSeqMode::DateRandom,
    };
    let bill_next_seq = map
        .get("bill_next_seq")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .map(|n| n.max(1))
        .unwrap_or(1);

    let catalog_preset_items =
        parse_catalog_preset_items(map.get("catalog_preset_items").map(String::as_str));
    let catalog_mapping = map
        .get("catalog_mapping")
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .map(|v| sanitize_catalog_mapping(&v))
        .unwrap_or_default();
    let receipt_style = map
        .get("receipt_style")
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .map(|v| sanitize_receipt_style(&v))
        .unwrap_or_default();
    let receipt_logo = sanitize_receipt_logo_data_url(map.get("receipt_logo").map(String::as_str));
    let halftone_presets =
        parse_halftone_presets(map.get("halftone_presets").map(String::as_str), now_iso);

    let mut mcp_disabled_groups = Vec::new();
    let mut seen_groups = HashSet::new();
    for g in parse_json_string_array(map.get("mcp_disabled_groups").map(String::as_str)) {
        let parsed = match g.as_str() {
            "ledger" => Some(McpToolGroupId::Ledger),
            "pos_qr" => Some(McpToolGroupId::PosQr),
            "studio" => Some(McpToolGroupId::Studio),
            "ops" => Some(McpToolGroupId::Ops),
            _ => None,
        };
        if let Some(grp) = parsed {
            if seen_groups.insert(grp) {
                mcp_disabled_groups.push(grp);
            }
        }
    }

    let raw_admin_emails =
        parse_json_string_array(map.get("admin_allowed_emails").map(String::as_str));
    let (admin_allowed_emails, _) = normalize_email_items(&raw_admin_emails);

    let ai_custom_api_key = map.get("ai_custom_api_key").cloned().unwrap_or_default();
    let ai_custom_has_key = Some(!ai_custom_api_key.is_empty());

    Ok(AppSettings {
        ingest_api_key: api_key,
        ingest_hmac_secret: hmac_secret,
        order_prefixes: prefixes,
        strict_email_whitelist: map
            .get("strict_email_whitelist")
            .map(|v| v == "true")
            .unwrap_or(true),
        allowed_email_senders: allowed_senders,
        telegram_bot_token: map.get("telegram_bot_token").cloned().unwrap_or_default(),
        telegram_chat_id: map.get("telegram_chat_id").cloned().unwrap_or_default(),
        telegram_enabled: map.get("telegram_enabled").is_some_and(|v| v == "true"),
        ai_fallback_enabled: map
            .get("ai_fallback_enabled")
            .map(|v| v == "true")
            .unwrap_or(true),
        ai_model: map
            .get("ai_model")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or(crate::ai_classifier::DEFAULT_AI_MODEL)
            .to_string(),
        ai_provider: if map.get("ai_provider").is_some_and(|v| v == "openai_compatible") {
            AiProviderMode::OpenaiCompatible
        } else {
            AiProviderMode::WorkersAi
        },
        ai_custom_base_url: map.get("ai_custom_base_url").cloned().unwrap_or_default(),
        ai_custom_api_key,
        ai_custom_has_key,
        ai_custom_text_model: map
            .get("ai_custom_text_model")
            .map(|s| s.trim().to_string())
            .unwrap_or_default(),
        ai_custom_vision_model: map
            .get("ai_custom_vision_model")
            .map(|s| s.trim().to_string())
            .unwrap_or_default(),
        ai_fallback_telegram_notify: map
            .get("ai_fallback_telegram_notify")
            .is_some_and(|v| v == "true"),
        ai_workers_fallback: map
            .get("ai_workers_fallback")
            .map(|v| v == "true")
            .unwrap_or(true),
        staff_viewer_enabled: map
            .get("staff_viewer_enabled")
            .is_some_and(|v| v == "true"),
        staff_viewer_token: staff_token,
        staff_allowed_banks,
        shop_name: map.get("shop_name").cloned().unwrap_or_default(),
        shop_phone: map.get("shop_phone").cloned().unwrap_or_default(),
        shop_address: map.get("shop_address").cloned().unwrap_or_default(),
        shop_email: map.get("shop_email").cloned().unwrap_or_default(),
        shop_tax_id: map.get("shop_tax_id").cloned().unwrap_or_default(),
        shop_refund_policy: map.get("shop_refund_policy").cloned().unwrap_or_default(),
        checkout_tax_note: map.get("checkout_tax_note").cloned().unwrap_or_default(),
        public_mask_customer_name: map
            .get("public_mask_customer_name")
            .map(|v| v != "false")
            .unwrap_or(true),
        receipt_footer: map
            .get("receipt_footer")
            .cloned()
            .unwrap_or_else(|| "Cảm ơn Quý khách và hẹn gặp lại!".to_string()),
        qr_subtitle: map
            .get("qr_subtitle")
            .cloned()
            .unwrap_or_else(|| "Quét mã VietQR để thanh toán".to_string()),
        report_exclude_rules: map.get("report_exclude_rules").and_then(|s| serde_json::from_str(s).ok()).unwrap_or_default(),
        qr_preset_tags: if map.contains_key("qr_preset_tags") {
            parse_json_string_array(map.get("qr_preset_tags").map(String::as_str))
        } else {
            vec![
                "THANH TOAN".to_string(),
                "BAN 01".to_string(),
                "BAN 02".to_string(),
                "MANG VE".to_string(),
            ]
        },
        bill_prefix,
        bill_seq_mode,
        bill_next_seq,
        catalog_api_url: map.get("catalog_api_url").cloned().unwrap_or_default(),
        catalog_api_key: map.get("catalog_api_key").cloned().unwrap_or_default(),
        catalog_mapping,
        catalog_preset_items,
        receipt_logo,
        receipt_style,
        halftone_presets,
        mcp_enabled: map.get("mcp_enabled").map(|v| v == "true").unwrap_or(true),
        mcp_allow_write: map
            .get("mcp_allow_write")
            .map(|v| v == "true")
            .unwrap_or(true),
        mcp_api_key,
        mcp_disabled_groups,
        google_auth_enabled: map
            .get("google_auth_enabled")
            .is_some_and(|v| v == "true"),
        google_client_id: map
            .get("google_client_id")
            .map(|s| s.trim().to_string())
            .unwrap_or_default(),
        admin_allowed_emails,
        inbound_email_address: map
            .get("inbound_email_address")
            .cloned()
            .unwrap_or_default(),
        email_backup_forward_to: map
            .get("email_backup_forward_to")
            .cloned()
            .unwrap_or_default(),
    })
}

pub(super) const BANK_ACCOUNTS_SQL: &str = "SELECT b.*, (SELECT json_group_array(alias) FROM
    (SELECT alias FROM bank_account_aliases WHERE account_id = b.id ORDER BY position)
  ) AS aliases_json FROM bank_accounts b ORDER BY is_default DESC, id ASC";

pub fn map_bank_account_row(r: &DbRow) -> BankAccountRecord {
    BankAccountRecord {
        aliases: serde_json::from_str(&row_str_or_empty(r, "aliases_json")).unwrap_or_default(),
        id: row_i64(r, "id"),
        bank_code: row_str_or_empty(r, "bank_code"),
        bank_bin: row_str_or_empty(r, "bank_bin"),
        bank_name: row_str_or_empty(r, "bank_name"),
        account_number: normalize_account_number(row_opt_str(r, "account_number").as_deref()),
        account_holder: row_str_or_empty(r, "account_holder"),
        default_prefix: row_opt_str(r, "default_prefix").unwrap_or_else(|| "DH".to_string()),
        is_default: row_bool(r, "is_default"),
        created_at: row_str_or_empty(r, "created_at"),
    }
}

pub async fn list_bank_accounts(
    db: &dyn DbExecutor,
    now_iso: &str,
) -> Result<Vec<BankAccountRecord>, DbError> {
    ensure_schema(db, now_iso).await?;
    if let (Some(cache), Some(now_ms)) = (db.isolate_cache(), db.current_epoch_ms()) {
        let hit = cache.bank_accounts.lock().ok().and_then(|g| {
            g.as_ref()
                .filter(|(exp, _)| now_ms < *exp)
                .map(|(_, val)| val.clone())
        });
        if let Some(val) = hit {
            return Ok(val);
        }
    }
    let list = read_bank_accounts(db).await?;
    if let (Some(cache), Some(now_ms)) = (db.isolate_cache(), db.current_epoch_ms()) {
        if let Ok(mut g) = cache.bank_accounts.lock() {
            *g = Some((now_ms + ISOLATE_CACHE_TTL_MS, list.clone()));
        }
    }
    Ok(list)
}

pub fn validate_telegram_bot_token(token: &str) -> bool {
    let trimmed = token.trim();
    let Some((bot_id, secret)) = trimmed.split_once(':') else {
        return false;
    };
    (5..=20).contains(&bot_id.len())
        && bot_id.bytes().all(|b| b.is_ascii_digit())
        && (20..=100).contains(&secret.len())
        && secret
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn resolve_open_ai_endpoints_url(raw_base_url: &str, allow_local: bool) -> Result<String, String> {
    let ep = crate::openai_compat::resolve_open_ai_endpoints(raw_base_url, allow_local)?;
    Ok(ep.origin)
}

fn sanitize_catalog_preset_items_json(arr: &[serde_json::Value]) -> Vec<CatalogItem> {
    crate::catalog::normalize_catalog_payload(&serde_json::Value::Array(arr.to_vec()), None)
        .into_iter()
        .take(300)
        .collect()
}

fn is_valid_inbound_email_pattern(addr: &str) -> bool {
    let Some((local, domain)) = addr.split_once('@') else {
        return false;
    };
    if local.is_empty() || (local != "*" && local.chars().any(char::is_whitespace)) {
        return false;
    }
    if domain.is_empty() || domain.chars().any(char::is_whitespace) || domain.contains('@') {
        return false;
    }
    let Some((_, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    !domain.starts_with('.')
        && tld.len() >= 2
        && tld
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub async fn update_settings(
    db: &dyn DbExecutor,
    patch: &serde_json::Map<String, serde_json::Value>,
    env: &RuntimeEnvConfig,
    now_iso: &str,
    rng: &mut dyn FnMut(&mut [u8]),
) -> Result<AppSettings, String> {
    ensure_schema(db, now_iso)
        .await
        .map_err(|e| e.to_string())?;
    let mut entries: Vec<(&'static str, String)> = Vec::new();
    let allow_local = env.allow_local_webhooks;

    if let Some(v) = patch.get("ingest_api_key") {
        let Some(s) = v.as_str() else {
            return Err("Khoá X-Api-Key không hợp lệ".to_string());
        };
        let clean = s.trim();
        if clean.len() < 12 {
            return Err("Khoá X-Api-Key phải có ít nhất 12 ký tự để đảm bảo an toàn".to_string());
        }
        entries.push(("ingest_api_key", clean.to_string()));
    }
    if let Some(v) = patch.get("ingest_hmac_secret") {
        let Some(s) = v.as_str() else {
            return Err("Khoá HMAC Secret không hợp lệ".to_string());
        };
        let clean = s.trim();
        if clean.len() < 12 {
            return Err("Khoá HMAC Secret phải có ít nhất 12 ký tự để đảm bảo an toàn".to_string());
        }
        entries.push(("ingest_hmac_secret", clean.to_string()));
    }
    if let Some(v) = patch.get("order_prefixes") {
        let Some(arr) = v.as_array() else {
            return Err("Danh sách tiền tố mã đơn phải là một mảng".to_string());
        };
        let clean: Vec<String> = arr
            .iter()
            .filter_map(|x| x.as_str().map(|s| s.trim().to_uppercase()))
            .filter(|s| !s.is_empty())
            .collect();
        entries.push((
            "order_prefixes",
            serde_json::to_string(&clean).unwrap_or_else(|_| "[]".into()),
        ));
    }
    if let Some(v) = patch.get("strict_email_whitelist") {
        let b = v.as_bool().unwrap_or(false);
        entries.push((
            "strict_email_whitelist",
            if b { "true" } else { "false" }.to_string(),
        ));
    }
    if let Some(v) = patch.get("allowed_email_senders") {
        let Some(arr) = v.as_array() else {
            return Err("Danh sách email cho phép phải là một mảng".to_string());
        };
        let clean: Vec<String> = arr
            .iter()
            .filter_map(|x| x.as_str().map(|s| s.trim().to_lowercase()))
            .filter(|s| !s.is_empty())
            .collect();
        entries.push((
            "allowed_email_senders",
            serde_json::to_string(&clean).unwrap_or_else(|_| "[]".into()),
        ));
    }
    if let Some(v) = patch.get("telegram_bot_token") {
        let Some(s) = v.as_str() else {
            return Err("Telegram Bot Token không hợp lệ".to_string());
        };
        let clean = s.trim();
        if !is_masked_secret_placeholder(clean) {
            if !clean.is_empty() && !validate_telegram_bot_token(clean) {
                return Err("Telegram Bot Token không đúng định dạng từ @BotFather".to_string());
            }
            entries.push(("telegram_bot_token", clean.to_string()));
        }
    }
    if let Some(v) = patch.get("telegram_chat_id") {
        let Some(s) = v.as_str() else {
            return Err("Telegram Chat ID không hợp lệ".to_string());
        };
        entries.push(("telegram_chat_id", s.trim().to_string()));
    }
    if let Some(v) = patch.get("ai_fallback_telegram_notify") {
        let enabled = v.as_bool().ok_or("Tuỳ chọn cảnh báo AI không hợp lệ")?;
        entries.push(("ai_fallback_telegram_notify", enabled.to_string()));
    }
    if let Some(v) = patch.get("telegram_enabled") {
        let b = v.as_bool().unwrap_or(false);
        entries.push(("telegram_enabled", if b { "true" } else { "false" }.to_string()));
    }
    if let Some(v) = patch.get("ai_fallback_enabled") {
        let b = v.as_bool().unwrap_or(false);
        entries.push((
            "ai_fallback_enabled",
            if b { "true" } else { "false" }.to_string(),
        ));
    }
    if let Some(v) = patch.get("ai_model") {
        let Some(s) = v.as_str() else {
            return Err("Tên model Workers AI không hợp lệ".to_string());
        };
        let clean = s.trim();
        if clean.is_empty()
            || clean.len() > 120
            || !(clean.starts_with("@cf/") || clean.starts_with("@hf/"))
            || !clean[4..]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
        {
            return Err("Model Workers AI phải bắt đầu bằng @cf/ hoặc @hf/".to_string());
        }
        entries.push(("ai_model", clean.to_string()));
    }

    let has_custom_ai = patch.contains_key("ai_provider")
        || patch.contains_key("ai_custom_base_url")
        || patch.contains_key("ai_custom_api_key")
        || patch.contains_key("ai_custom_text_model")
        || patch.contains_key("ai_custom_vision_model")
        || patch.contains_key("ai_workers_fallback");
    if has_custom_ai {
        let cur = get_settings(db, env, now_iso, rng)
            .await
            .map_err(|e| e.to_string())?;
        let mut next_provider = cur.ai_provider;
        if let Some(v) = patch.get("ai_provider") {
            match v.as_str() {
                Some("workers_ai") => {
                    next_provider = AiProviderMode::WorkersAi;
                    entries.push(("ai_provider", "workers_ai".to_string()));
                }
                Some("openai_compatible") => {
                    next_provider = AiProviderMode::OpenaiCompatible;
                    entries.push(("ai_provider", "openai_compatible".to_string()));
                }
                _ => return Err("Nguồn AI không hợp lệ".to_string()),
            }
        }
        let mut next_base_url = cur.ai_custom_base_url.clone();
        if let Some(v) = patch.get("ai_custom_base_url") {
            let Some(s) = v.as_str() else {
                return Err("Base URL API AI không hợp lệ".to_string());
            };
            next_base_url = s.trim().chars().take(400).collect();
            if !next_base_url.is_empty() {
                resolve_open_ai_endpoints_url(&next_base_url, allow_local)?;
            }
            entries.push(("ai_custom_base_url", next_base_url.clone()));
        }
        let submitted_ai_key = match patch.get("ai_custom_api_key") {
            Some(v) => match v.as_str() {
                Some(s) => Some(s),
                None => return Err("API Key AI không hợp lệ".to_string()),
            },
            None => None,
        };
        let (should_upd_key, resolved_key) = resolve_origin_bound_secret(
            &cur.ai_custom_base_url,
            &cur.ai_custom_api_key,
            &next_base_url,
            submitted_ai_key,
            allow_local,
            "API Key AI",
        )?;
        if should_upd_key {
            entries.push(("ai_custom_api_key", resolved_key));
        }

        let mut next_text_model = cur.ai_custom_text_model.clone();
        if let Some(v) = patch.get("ai_custom_text_model") {
            let Some(s) = v.as_str() else {
                return Err("Tên Text Model không hợp lệ".to_string());
            };
            next_text_model = s.trim().to_string();
            if next_text_model.len() > 160
                || next_text_model
                    .chars()
                    .any(|c| c.is_whitespace() || c.is_control())
            {
                return Err(
                    "Tên Text Model không hợp lệ (tối đa 160 ký tự, không chứa khoảng trắng)"
                        .to_string(),
                );
            }
            entries.push(("ai_custom_text_model", next_text_model.clone()));
        }
        if let Some(v) = patch.get("ai_custom_vision_model") {
            let Some(s) = v.as_str() else {
                return Err("Tên Vision Model không hợp lệ".to_string());
            };
            let next_vision = s.trim().to_string();
            if next_vision.len() > 160
                || next_vision
                    .chars()
                    .any(|c| c.is_whitespace() || c.is_control())
            {
                return Err(
                    "Tên Vision Model không hợp lệ (tối đa 160 ký tự, không chứa khoảng trắng)"
                        .to_string(),
                );
            }
            entries.push(("ai_custom_vision_model", next_vision));
        }
        if let Some(v) = patch.get("ai_workers_fallback") {
            let b = v.as_bool().unwrap_or(false);
            entries.push((
                "ai_workers_fallback",
                if b { "true" } else { "false" }.to_string(),
            ));
        }
        if next_provider == AiProviderMode::OpenaiCompatible
            && (patch.contains_key("ai_provider")
                || patch.contains_key("ai_custom_base_url")
                || patch.contains_key("ai_custom_text_model"))
            && (next_base_url.is_empty() || next_text_model.is_empty())
        {
            return Err("Vui lòng nhập Base URL và Tên Model trước khi lưu chế độ API AI riêng".to_string());
        }
    }

    if let Some(v) = patch.get("staff_viewer_enabled") {
        let b = v.as_bool().unwrap_or(false);
        entries.push((
            "staff_viewer_enabled",
            if b { "true" } else { "false" }.to_string(),
        ));
    }
    if let Some(v) = patch.get("staff_viewer_token") {
        let Some(s) = v.as_str() else {
            return Err("Mã chia sẻ thu ngân phải có ít nhất 16 ký tự".to_string());
        };
        let clean = s.trim();
        if clean.len() < 16 {
            return Err("Mã chia sẻ thu ngân phải có ít nhất 16 ký tự".to_string());
        }
        entries.push(("staff_viewer_token", clean.to_string()));
    }
    if let Some(v) = patch.get("staff_allowed_banks") {
        let Some(arr) = v.as_array() else {
            return Err("Danh sách ngân hàng thu ngân phải là một mảng".to_string());
        };
        let clean: Vec<String> = arr
            .iter()
            .filter_map(|x| x.as_str().map(|s| s.trim().to_uppercase()))
            .filter(|s| !s.is_empty())
            .collect();
        entries.push((
            "staff_allowed_banks",
            serde_json::to_string(&clean).unwrap_or_else(|_| "[]".into()),
        ));
    }

    let str_slice = |key: &str, max_len: usize| -> Option<String> {
        patch.get(key).map(|v| {
            v.as_str()
                .unwrap_or("")
                .trim()
                .chars()
                .take(max_len)
                .collect()
        })
    };
    if let Some(s) = str_slice("shop_name", 80) {
        entries.push(("shop_name", s));
    }
    if let Some(s) = str_slice("shop_phone", 40) {
        entries.push(("shop_phone", s));
    }
    if let Some(s) = str_slice("shop_address", 160) {
        entries.push(("shop_address", s));
    }
    if let Some(s) = str_slice("shop_email", 120) {
        entries.push(("shop_email", s));
    }
    if let Some(s) = str_slice("shop_tax_id", 40) {
        entries.push(("shop_tax_id", s));
    }
    if let Some(s) = str_slice("shop_refund_policy", 500) {
        entries.push(("shop_refund_policy", s));
    }
    if let Some(s) = str_slice("checkout_tax_note", 160) {
        entries.push(("checkout_tax_note", s));
    }
    if let Some(v) = patch.get("public_mask_customer_name") {
        let b = v.as_bool().unwrap_or(false);
        entries.push((
            "public_mask_customer_name",
            if b { "true" } else { "false" }.to_string(),
        ));
    }
    if let Some(s) = str_slice("receipt_footer", 160) {
        entries.push(("receipt_footer", s));
    }
    if let Some(s) = str_slice("qr_subtitle", 120) {
        entries.push(("qr_subtitle", s));
    }
    if let Some(v) = patch.get("report_exclude_rules") {
        let rules = serde_json::from_value::<Vec<crate::types::ReportExcludeRule>>(v.clone())
            .map_err(|_| "Quy tắc ẩn không hợp lệ".to_string())?;
        entries.push(("report_exclude_rules", serde_json::to_string(&rules).unwrap()));
    }
    if let Some(v) = patch.get("qr_preset_tags") {
        let Some(arr) = v.as_array() else {
            return Err("Danh sách mẫu nội dung QR phải là một mảng".to_string());
        };
        let mut seen = HashSet::new();
        let mut clean = Vec::new();
        for item in arr {
            if let Some(s) = item.as_str() {
                let tag: String = s.trim().to_uppercase().chars().take(32).collect();
                if !tag.is_empty() && seen.insert(tag.clone()) {
                    clean.push(tag);
                    if clean.len() >= 20 {
                        break;
                    }
                }
            }
        }
        entries.push((
            "qr_preset_tags",
            serde_json::to_string(&clean).unwrap_or_else(|_| "[]".into()),
        ));
    }
    if let Some(v) = patch.get("bill_prefix") {
        let clean = sanitize_bill_prefix(v.as_str(), "");
        if clean.is_empty() {
            return Err(
                "Tiền tố số hoá đơn chỉ gồm chữ cái không dấu hoặc số (tối đa 10 ký tự)"
                    .to_string(),
            );
        }
        entries.push(("bill_prefix", clean.clone()));
        if !patch.contains_key("order_prefixes") {
            let cur = get_settings(db, env, now_iso, rng)
                .await
                .map_err(|e| e.to_string())?;
            if !cur.order_prefixes.contains(&clean) {
                let mut next_pfx = cur.order_prefixes;
                next_pfx.push(clean);
                entries.push((
                    "order_prefixes",
                    serde_json::to_string(&next_pfx).unwrap_or_else(|_| "[]".into()),
                ));
            }
        }
    }
    if let Some(v) = patch.get("bill_seq_mode") {
        let Some(mode) = v.as_str() else {
            return Err("Kiểu tạo số hoá đơn không hợp lệ".to_string());
        };
        if !matches!(mode, "date_random" | "counter" | "random") {
            return Err("Kiểu tạo số hoá đơn không hợp lệ".to_string());
        }
        entries.push(("bill_seq_mode", mode.to_string()));
    }
    if let Some(v) = patch.get("bill_next_seq") {
        let seq = v
            .as_f64()
            .filter(|n| n.is_finite())
            .map(|n| n.floor() as i64)
            .unwrap_or(-1);
        if !(1..=9_999_999).contains(&seq) {
            return Err("Số thứ tự hoá đơn tiếp theo phải nằm trong khoảng 1 đến 9.999.999".to_string());
        }
        entries.push(("bill_next_seq", seq.to_string()));
    }

    if patch.contains_key("catalog_api_url") || patch.contains_key("catalog_api_key") {
        let cur = get_settings(db, env, now_iso, rng)
            .await
            .map_err(|e| e.to_string())?;
        let mut next_cat_url = cur.catalog_api_url.clone();
        if let Some(v) = patch.get("catalog_api_url") {
            next_cat_url = v.as_str().unwrap_or("").trim().chars().take(500).collect();
            if !next_cat_url.is_empty() {
                crate::ssrf::assert_allowed_webhook_url(&next_cat_url, allow_local)?;
            }
            entries.push(("catalog_api_url", next_cat_url.clone()));
        }
        let submitted_cat_key = match patch.get("catalog_api_key") {
            Some(v) => match v.as_str() {
                Some(s) => Some(s),
                None => return Err("API Key nguồn sản phẩm không hợp lệ".to_string()),
            },
            None => None,
        };
        let (should_upd, resolved_cat_key) = resolve_origin_bound_secret(
            &cur.catalog_api_url,
            &cur.catalog_api_key,
            &next_cat_url,
            submitted_cat_key,
            allow_local,
            "API Key nguồn sản phẩm",
        )?;
        if should_upd {
            entries.push(("catalog_api_key", resolved_cat_key));
        }
    }

    if let Some(v) = patch.get("catalog_mapping") {
        let mapped = sanitize_catalog_mapping(v);
        entries.push((
            "catalog_mapping",
            serde_json::to_string(&mapped).unwrap_or_else(|_| "{}".into()),
        ));
    }
    if let Some(v) = patch.get("catalog_preset_items") {
        let Some(arr) = v.as_array() else {
            return Err("Danh sách món / dịch vụ phải là một mảng".to_string());
        };
        let clean = sanitize_catalog_preset_items_json(arr);
        entries.push((
            "catalog_preset_items",
            serde_json::to_string(&clean).unwrap_or_else(|_| "[]".into()),
        ));
    }
    if let Some(v) = patch.get("receipt_logo") {
        let Some(s) = v.as_str() else {
            return Err("Dữ liệu logo hoá đơn không hợp lệ".to_string());
        };
        let trimmed = s.trim();
        if trimmed.is_empty() {
            entries.push(("receipt_logo", String::new()));
        } else {
            let clean = sanitize_receipt_logo_data_url(Some(trimmed));
            if clean.is_empty() {
                return Err(
                    "Ảnh logo không hợp lệ hoặc vượt quá dung lượng cho phép (tối đa ~100KB PNG/JPG/WebP)"
                        .to_string(),
                );
            }
            entries.push(("receipt_logo", clean));
        }
    }
    if let Some(v) = patch.get("receipt_style") {
        let clean = sanitize_receipt_style(v);
        entries.push((
            "receipt_style",
            serde_json::to_string(&clean).unwrap_or_else(|_| "{}".into()),
        ));
    }
    if let Some(v) = patch.get("halftone_presets") {
        let clean: Vec<HalftonePreset> = v
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|p| sanitize_halftone_preset(p, now_iso))
                    .take(20)
                    .collect()
            })
            .unwrap_or_default();
        entries.push((
            "halftone_presets",
            serde_json::to_string(&clean).unwrap_or_else(|_| "[]".into()),
        ));
    }
    if let Some(v) = patch.get("mcp_enabled") {
        let b = v.as_bool().unwrap_or(false);
        entries.push(("mcp_enabled", if b { "true" } else { "false" }.to_string()));
    }
    if let Some(v) = patch.get("mcp_allow_write") {
        let b = v.as_bool().unwrap_or(false);
        entries.push((
            "mcp_allow_write",
            if b { "true" } else { "false" }.to_string(),
        ));
    }
    if let Some(v) = patch.get("mcp_api_key") {
        let Some(s) = v.as_str() else {
            return Err("Khoá MCP API Key phải có ít nhất 16 ký tự".to_string());
        };
        let clean = s.trim();
        if clean.len() < 16 {
            return Err("Khoá MCP API Key phải có ít nhất 16 ký tự".to_string());
        }
        entries.push(("mcp_api_key", clean.to_string()));
    }
    if let Some(v) = patch.get("mcp_disabled_groups") {
        let Some(arr) = v.as_array() else {
            return Err("Danh sách nhóm công cụ MCP bị tắt phải là một mảng".to_string());
        };
        let mut seen = HashSet::new();
        let mut clean = Vec::new();
        for item in arr {
            let g = item.as_str().unwrap_or("").trim();
            if !matches!(g, "ledger" | "pos_qr" | "studio" | "ops") {
                return Err(format!("Nhóm công cụ MCP không hợp lệ: {g}"));
            }
            if seen.insert(g.to_string()) {
                clean.push(g.to_string());
            }
        }
        entries.push((
            "mcp_disabled_groups",
            serde_json::to_string(&clean).unwrap_or_else(|_| "[]".into()),
        ));
    }
    if let Some(v) = patch.get("google_auth_enabled") {
        let b = v.as_bool().unwrap_or(false);
        entries.push((
            "google_auth_enabled",
            if b { "true" } else { "false" }.to_string(),
        ));
    }
    if let Some(v) = patch.get("google_client_id") {
        let Some(s) = v.as_str() else {
            return Err("Google Client ID không hợp lệ".to_string());
        };
        let clean = s.trim();
        if !clean.is_empty()
            && (clean.len() > 256 || clean.chars().any(|c| c.is_whitespace() || c.is_control()))
        {
            return Err("Google Client ID không hợp lệ".to_string());
        }
        entries.push(("google_client_id", clean.to_string()));
    }
    if let Some(v) = patch.get("admin_allowed_emails") {
        let Some(arr) = v.as_array() else {
            return Err("Danh sách email quản trị được phép phải là một mảng".to_string());
        };
        let raw_strs: Vec<String> = arr
            .iter()
            .filter_map(|x| x.as_str().map(ToString::to_string))
            .collect();
        let (valid, invalid) = normalize_email_items(&raw_strs);
        if !invalid.is_empty() {
            return Err(format!("Email quản trị không hợp lệ: {}", invalid[0]));
        }
        let limited: Vec<String> = valid.into_iter().take(50).collect();
        entries.push((
            "admin_allowed_emails",
            serde_json::to_string(&limited).unwrap_or_else(|_| "[]".into()),
        ));
    }

    let mut next_inbound: Option<String> = None;
    let mut next_backup: Option<String> = None;
    if let Some(v) = patch.get("inbound_email_address") {
        let clean: String = v
            .as_str()
            .unwrap_or("")
            .trim()
            .to_lowercase()
            .chars()
            .take(120)
            .collect();
        if !clean.is_empty() && !is_valid_inbound_email_pattern(&clean) {
            return Err("Địa chỉ email nhận biến động cố định không hợp lệ".to_string());
        }
        next_inbound = Some(clean.clone());
        entries.push(("inbound_email_address", clean));
    }
    if let Some(v) = patch.get("email_backup_forward_to") {
        let clean: String = v
            .as_str()
            .unwrap_or("")
            .trim()
            .to_lowercase()
            .chars()
            .take(120)
            .collect();
        if !clean.is_empty() && !is_valid_admin_email(&clean) {
            return Err("Địa chỉ email nhận bản sao dự phòng không hợp lệ".to_string());
        }
        next_backup = Some(clean.clone());
        entries.push(("email_backup_forward_to", clean));
    }

    if next_inbound.is_some() || next_backup.is_some() {
        let cur = get_settings(db, env, now_iso, rng)
            .await
            .map_err(|e| e.to_string())?;
        let eff_inbound = next_inbound
            .as_deref()
            .unwrap_or(&cur.inbound_email_address)
            .trim()
            .to_lowercase();
        let eff_backup = next_backup
            .as_deref()
            .unwrap_or(&cur.email_backup_forward_to)
            .trim()
            .to_lowercase();
        if !eff_inbound.is_empty() && !eff_backup.is_empty() {
            if eff_inbound == eff_backup {
                return Err(
                    "Email dự phòng không được trùng với địa chỉ nhận biến động cố định (tránh lặp mail)"
                        .to_string(),
                );
            }
            if let Some(catch_domain) = eff_inbound.strip_prefix("*@") {
                if !catch_domain.is_empty() && eff_backup.ends_with(&format!("@{catch_domain}")) {
                    return Err(
                        "Email dự phòng không được thuộc tên miền đang bật Catch-all (tránh lặp mail)"
                            .to_string(),
                    );
                }
            }
        }
    }

    if !entries.is_empty() {
        let stmts: Vec<DbStatement> = entries
            .into_iter()
            .map(|(k, v)| {
                DbStatement::new(
                    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    vec![
                        DbValue::Text(k.to_string()),
                        DbValue::Text(v),
                        DbValue::Text(now_iso.to_string()),
                    ],
                )
            })
            .collect();
        db.batch(&stmts).await.map_err(|e| e.to_string())?;
    }
    if let Some(cache) = db.isolate_cache() {
        cache.clear_settings_and_secrets();
    }

    get_settings(db, env, now_iso, rng)
        .await
        .map_err(|e| e.to_string())
}

pub async fn get_universal_parser_config(
    db: &dyn DbExecutor,
    now_iso: &str,
    now_ms: i64,
) -> Result<UniversalParserConfig, DbError> {
    ensure_schema(db, now_iso).await?;
    if let Some(cache) = db.isolate_cache() {
        if let Ok(g) = cache.universal_parser_config.lock() {
            if let Some((expires_at, val)) = g.as_ref() {
                if *expires_at > now_ms {
                    return Ok(val.clone());
                }
            }
        }
    }

    let row = db
        .query_one(
            "SELECT value FROM settings WHERE key = 'universal_parser_config' LIMIT 1",
            &[],
        )
        .await?;
    let raw = row
        .as_ref()
        .and_then(|r| row_opt_str(r, "value"))
        .unwrap_or_default();
    let cfg = if raw.trim().is_empty() {
        UniversalParserConfig::default()
    } else {
        parse_universal_parser_config_json(Some(&raw))
    };

    if let Some(cache) = db.isolate_cache() {
        if let Ok(mut g) = cache.universal_parser_config.lock() {
            *g = Some((now_ms + ISOLATE_CACHE_TTL_MS, cfg.clone()));
        }
    }
    Ok(cfg)
}

pub async fn save_universal_parser_config(
    db: &dyn DbExecutor,
    config: &UniversalParserConfig,
    now_iso: &str,
    now_ms: i64,
) -> Result<UniversalParserConfig, DbError> {
    ensure_schema(db, now_iso).await?;
    let raw_json = serde_json::to_string(config).unwrap_or_else(|_| "{}".to_string());
    let normalized = parse_universal_parser_config_json(Some(&raw_json));
    let serialized = serde_json::to_string(&normalized).unwrap_or_else(|_| "{}".to_string());

    db.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        &[
            DbValue::Text("universal_parser_config".to_string()),
            DbValue::Text(serialized),
            DbValue::Text(now_iso.to_string()),
        ],
    )
    .await?;

    if let Some(cache) = db.isolate_cache() {
        if let Ok(mut g) = cache.universal_parser_config.lock() {
            *g = Some((now_ms + ISOLATE_CACHE_TTL_MS, normalized.clone()));
        }
    }
    Ok(normalized)
}

pub(crate) async fn read_bank_accounts(
    db: &dyn DbExecutor,
) -> Result<Vec<BankAccountRecord>, DbError> {
    Ok(db
        .query_all(BANK_ACCOUNTS_SQL, &[])
        .await?
        .iter()
        .map(map_bank_account_row)
        .collect())
}
