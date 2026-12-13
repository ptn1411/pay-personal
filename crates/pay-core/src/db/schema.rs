use crate::db::executor::{row_opt_str, DbError, DbExecutor, DbStatement, DbValue};
use std::collections::HashSet;
use std::sync::atomic::Ordering;

pub const BOOTSTRAP_STATEMENTS: &[&str] = &[
    r#"CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )"#,
    r#"CREATE TABLE IF NOT EXISTS inbound_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL,
    external_event_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    sender TEXT,
    recipient TEXT,
    subject TEXT,
    preview TEXT,
    payload_json TEXT,
    error_message TEXT,
    transaction_id INTEGER,
    received_at TEXT NOT NULL,
    processed_at TEXT,
    UNIQUE(channel, external_event_id)
  )"#,
    r#"CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT,
    reference_code TEXT,
    amount INTEGER NOT NULL,
    bank_code TEXT NOT NULL,
    bank_name TEXT NOT NULL,
    account_number TEXT,
    sender_name TEXT,
    transaction_type TEXT NOT NULL DEFAULT 'credit',
    transaction_date TEXT NOT NULL,
    description TEXT,
    balance_after INTEGER,
    source TEXT NOT NULL DEFAULT 'email',
    webhook_status TEXT NOT NULL DEFAULT 'pending',
    raw_data TEXT,
    created_at TEXT NOT NULL
  )"#,
    r#"CREATE TABLE IF NOT EXISTS webhooks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    http_method TEXT NOT NULL DEFAULT 'POST',
    payload_format TEXT NOT NULL DEFAULT 'sepay',
    auth_type TEXT NOT NULL DEFAULT 'hmac',
    secret_key TEXT,
    api_key TEXT,
    extra_headers TEXT,
    custom_template TEXT,
    filter_type TEXT NOT NULL DEFAULT 'credit',
    filter_banks TEXT NOT NULL DEFAULT '[]',
    filter_account TEXT,
    code_prefixes TEXT NOT NULL DEFAULT '[]',
    only_with_code INTEGER NOT NULL DEFAULT 0,
    min_amount INTEGER NOT NULL DEFAULT 0,
    require_sepay_ack INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )"#,
    r#"CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id INTEGER,
    webhook_id INTEGER NOT NULL,
    webhook_name TEXT NOT NULL,
    url TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    request_headers_json TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    response_code INTEGER,
    response_body TEXT,
    response_time_ms INTEGER,
    error_code TEXT,
    error_message TEXT,
    attempt_number INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    last_attempt_at TEXT,
    created_at TEXT NOT NULL
  )"#,
    r#"CREATE TABLE IF NOT EXISTS bank_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bank_code TEXT NOT NULL,
    bank_bin TEXT NOT NULL,
    bank_name TEXT NOT NULL,
    account_number TEXT NOT NULL,
    account_holder TEXT NOT NULL,
    default_prefix TEXT NOT NULL DEFAULT 'DH',
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )"#,
    include_str!("../../../../migrations/0010_bank_account_aliases.sql"),
    r#"CREATE TABLE IF NOT EXISTS auth_rate_limits (
    ip TEXT PRIMARY KEY,
    fail_count INTEGER NOT NULL DEFAULT 0,
    window_start INTEGER NOT NULL
  )"#,
    r#"CREATE TABLE IF NOT EXISTS payment_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    order_code TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    customer_name TEXT,
    expected_amount INTEGER NOT NULL DEFAULT 0,
    paid_amount INTEGER NOT NULL DEFAULT 0,
    discount INTEGER NOT NULL DEFAULT 0,
    items_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending',
    bank_code TEXT NOT NULL,
    bank_bin TEXT NOT NULL,
    bank_name TEXT NOT NULL,
    account_number TEXT NOT NULL,
    account_holder TEXT NOT NULL,
    matched_tx_id INTEGER,
    expires_at TEXT,
    paid_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )"#,
    "CREATE INDEX IF NOT EXISTS idx_payment_links_order_code ON payment_links(order_code)",
    "CREATE INDEX IF NOT EXISTS idx_payment_links_status ON payment_links(status)",
    r#"CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_secret_hash TEXT,
    client_name TEXT NOT NULL,
    redirect_uris_json TEXT NOT NULL,
    token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
    created_at TEXT NOT NULL
  )"#,
    r#"CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    scope TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    resource TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )"#,
    r#"CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    access_token_hash TEXT NOT NULL UNIQUE,
    refresh_token_hash TEXT UNIQUE,
    previous_refresh_token_hash TEXT,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    scope TEXT NOT NULL,
    resource TEXT,
    expires_at TEXT NOT NULL,
    refresh_expires_at TEXT,
    last_used_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
  )"#,
    "CREATE INDEX IF NOT EXISTS idx_mcp_oauth_codes_expires ON mcp_oauth_codes(expires_at)",
    "CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_active ON mcp_oauth_tokens(revoked_at, expires_at)",
    "CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_client_active ON mcp_oauth_tokens(client_id, revoked_at, expires_at)",
    "CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_prev_rt ON mcp_oauth_tokens(previous_refresh_token_hash) WHERE previous_refresh_token_hash IS NOT NULL",
    r#"CREATE TABLE IF NOT EXISTS admin_passkeys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rp_id TEXT NOT NULL,
  name TEXT NOT NULL,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
)"#,
    r#"CREATE TABLE IF NOT EXISTS passkey_challenges (
  challenge TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  purpose TEXT NOT NULL,
  session_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
)"#,
    r#"CREATE INDEX IF NOT EXISTS idx_passkey_challenges_expiry ON passkey_challenges(expires_at)"#,
    r#"CREATE TABLE IF NOT EXISTS admin_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL UNIQUE,
    session_token_hash TEXT NOT NULL UNIQUE,
    auth_method TEXT NOT NULL DEFAULT 'password',
    user_email TEXT,
    ip_address TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
  )"#,
    "CREATE INDEX IF NOT EXISTS idx_admin_sessions_active ON admin_sessions(revoked_at, expires_at)",
    "CREATE INDEX IF NOT EXISTS idx_admin_sessions_lookup ON admin_sessions(revoked_at, expires_at, last_used_at DESC, id DESC)",
    r#"CREATE TABLE IF NOT EXISTS transaction_tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  color TEXT NOT NULL DEFAULT '#2563eb',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)"#,
    r#"CREATE TABLE IF NOT EXISTS transaction_tag_links (
  transaction_id INTEGER NOT NULL,
  tag_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (transaction_id, tag_id),
  FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE CASCADE,
  FOREIGN KEY (tag_id) REFERENCES transaction_tags(id) ON DELETE CASCADE
)"#,
    r#"CREATE INDEX IF NOT EXISTS idx_tag_links_tag ON transaction_tag_links(tag_id, transaction_id DESC)"#,
    "CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(transaction_date DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_transactions_order_id ON transactions(order_id)",
    "CREATE INDEX IF NOT EXISTS idx_transactions_bank_code ON transactions(bank_code)",
    "CREATE INDEX IF NOT EXISTS idx_transactions_type_date_id ON transactions(transaction_type, transaction_date DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_transactions_bank_type_date ON transactions(bank_code, transaction_type, transaction_date DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_transactions_acc_date ON transactions(bank_code, account_number, transaction_date DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_transactions_acc_bal_date ON transactions(bank_code, account_number, transaction_date DESC, id DESC) WHERE balance_after IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_transactions_date_cover ON transactions(transaction_date, transaction_type, bank_code, account_number, amount)",
    "CREATE INDEX IF NOT EXISTS idx_transactions_wh_status ON transactions(webhook_status)",
    "CREATE INDEX IF NOT EXISTS idx_transactions_dedupe_v2 ON transactions(bank_code, transaction_type, amount, order_id, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_transactions_ref ON transactions(reference_code) WHERE reference_code IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_inbound_events_tx ON inbound_events(transaction_id) WHERE transaction_id IS NOT NULL",
    r#"CREATE TRIGGER IF NOT EXISTS trg_inbound_unlink_tx AFTER DELETE ON transactions BEGIN
  UPDATE inbound_events SET transaction_id = NULL, status = 'skipped',
    error_message = 'Giao dịch liên kết đã bị xóa', processed_at = NULL
  WHERE transaction_id = OLD.id;
END"#,
    "CREATE INDEX IF NOT EXISTS idx_inbound_events_received_at ON inbound_events(received_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_inbound_events_status_id ON inbound_events(status, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_inbound_events_channel_status_id ON inbound_events(channel, status, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_deliveries_tx ON webhook_deliveries(transaction_id, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_deliveries_retry ON webhook_deliveries(status, next_attempt_at)",
    "CREATE INDEX IF NOT EXISTS idx_deliveries_created ON webhook_deliveries(created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_payment_links_pending_expires ON payment_links(expires_at) WHERE status = 'pending' AND expires_at IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_window ON auth_rate_limits(window_start)",
    r#"CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    session_id TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  )"#,
    "CREATE INDEX IF NOT EXISTS idx_push_subs_role ON push_subscriptions(role)",
    "CREATE INDEX IF NOT EXISTS idx_push_subs_session ON push_subscriptions(session_id) WHERE session_id IS NOT NULL",
    r#"CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    key_prefix TEXT NOT NULL,
    scopes_json TEXT NOT NULL DEFAULT '[]',
    allowed_banks_json TEXT NOT NULL DEFAULT '[]',
    order_prefixes_json TEXT NOT NULL DEFAULT '[]',
    allowed_origins_json TEXT NOT NULL DEFAULT '[]',
    allow_sensitive INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    last_used_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )"#,
    "CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active, id DESC)",
    r#"CREATE TABLE IF NOT EXISTS tx_global_stats (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    total_count INTEGER NOT NULL DEFAULT 0,
    wh_success_count INTEGER NOT NULL DEFAULT 0,
    wh_failed_count INTEGER NOT NULL DEFAULT 0
  )"#,
    r#"CREATE TRIGGER IF NOT EXISTS trg_tx_stats_ai AFTER INSERT ON transactions BEGIN
    INSERT OR IGNORE INTO tx_global_stats (id, total_count, wh_success_count, wh_failed_count) VALUES (1, 0, 0, 0);
    UPDATE tx_global_stats
    SET total_count = total_count + 1,
        wh_success_count = wh_success_count + CASE WHEN NEW.webhook_status = 'success' THEN 1 ELSE 0 END,
        wh_failed_count = wh_failed_count + CASE WHEN NEW.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END
    WHERE id = 1;
  END"#,
    r#"CREATE TRIGGER IF NOT EXISTS trg_tx_stats_ad AFTER DELETE ON transactions BEGIN
    UPDATE tx_global_stats
    SET total_count = MAX(0, total_count - 1),
        wh_success_count = MAX(0, wh_success_count - CASE WHEN OLD.webhook_status = 'success' THEN 1 ELSE 0 END),
        wh_failed_count = MAX(0, wh_failed_count - CASE WHEN OLD.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END)
    WHERE id = 1;
  END"#,
    r#"CREATE TRIGGER IF NOT EXISTS trg_tx_stats_au_wh AFTER UPDATE OF webhook_status ON transactions
  WHEN OLD.webhook_status IS NOT NEW.webhook_status BEGIN
    UPDATE tx_global_stats
    SET wh_success_count = MAX(0, wh_success_count
          - CASE WHEN OLD.webhook_status = 'success' THEN 1 ELSE 0 END
          + CASE WHEN NEW.webhook_status = 'success' THEN 1 ELSE 0 END),
        wh_failed_count = MAX(0, wh_failed_count
          - CASE WHEN OLD.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END
          + CASE WHEN NEW.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END)
    WHERE id = 1;
  END"#,
];

pub const FTS_BOOTSTRAP_STATEMENTS: &[&str] = &[
    r#"CREATE VIRTUAL TABLE IF NOT EXISTS transactions_fts USING fts5(
    order_id,
    reference_code,
    account_number,
    sender_name,
    description,
    content='transactions',
    content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  )"#,
    r#"CREATE TRIGGER IF NOT EXISTS trg_transactions_fts_ai AFTER INSERT ON transactions BEGIN
    INSERT INTO transactions_fts(rowid, order_id, reference_code, account_number, sender_name, description)
    VALUES (NEW.id, NEW.order_id, NEW.reference_code, NEW.account_number, NEW.sender_name, NEW.description);
  END"#,
    r#"CREATE TRIGGER IF NOT EXISTS trg_transactions_fts_ad AFTER DELETE ON transactions BEGIN
    INSERT INTO transactions_fts(transactions_fts, rowid, order_id, reference_code, account_number, sender_name, description)
    VALUES ('delete', OLD.id, OLD.order_id, OLD.reference_code, OLD.account_number, OLD.sender_name, OLD.description);
  END"#,
    r#"CREATE TRIGGER IF NOT EXISTS trg_transactions_fts_au AFTER UPDATE OF order_id, reference_code, account_number, sender_name, description ON transactions BEGIN
    INSERT INTO transactions_fts(transactions_fts, rowid, order_id, reference_code, account_number, sender_name, description)
    VALUES ('delete', OLD.id, OLD.order_id, OLD.reference_code, OLD.account_number, OLD.sender_name, OLD.description);
    INSERT INTO transactions_fts(rowid, order_id, reference_code, account_number, sender_name, description)
    VALUES (NEW.id, NEW.order_id, NEW.reference_code, NEW.account_number, NEW.sender_name, NEW.description);
  END"#,
];

pub async fn ensure_schema(db: &dyn DbExecutor, now_iso: &str) -> Result<bool, DbError> {
    // Serialize the first bootstrap per database. A failed or cancelled attempt
    // drops the guard and lets the next caller retry.
    let _guard = if let Some(flags) = db.schema_flags() {
        if flags.initialized.load(Ordering::Acquire) {
            return Ok(flags.fts_available.load(Ordering::Relaxed));
        }
        let lock = flags.init_lock.get_or_init(|| futures_util::lock::Mutex::new(()));
        let guard = lock.lock().await;
        if flags.initialized.load(Ordering::Acquire) {
            return Ok(flags.fts_available.load(Ordering::Relaxed));
        }
        Some(guard)
    } else {
        None
    };

    // Ensure older mcp_oauth_tokens tables have previous_refresh_token_hash before creating idx_mcp_oauth_tokens_prev_rt
    let oauth_info = db
        .query_all("PRAGMA table_info(mcp_oauth_tokens)", &[])
        .await?;
    if !oauth_info.is_empty()
        && !oauth_info
            .iter()
            .any(|r| row_opt_str(r, "name").as_deref() == Some("previous_refresh_token_hash"))
    {
        db.execute(
            "ALTER TABLE mcp_oauth_tokens ADD COLUMN previous_refresh_token_hash TEXT",
            &[],
        )
        .await?;
    }

    let mut bootstrap_stmts: Vec<DbStatement> = BOOTSTRAP_STATEMENTS
        .iter()
        .map(|sql| DbStatement::new(*sql, Vec::new()))
        .collect();
    // 0015 separates statements by blank lines (not semicolons inside triggers).
    let allocations = include_str!("../../../../migrations/0015_payment_allocations.sql")
        .replace("\r\n", "\n");
    bootstrap_stmts.extend(allocations.split("\n\n").map(str::trim)
        .filter(|sql| !sql.is_empty()).map(|sql| DbStatement::new(sql, Vec::new())));
    let devices = include_str!("../../../../migrations/0016_iphone_devices.sql")
        .replace("\r\n", "\n");
    bootstrap_stmts.extend(devices.split("\n\n").map(str::trim)
        .filter(|sql| !sql.is_empty()).map(|sql| DbStatement::new(sql, Vec::new())));
    // This migration has only CREATE TABLE/INDEX statements, no trigger bodies.
    let staff = include_str!("../../../../migrations/0017_staff_accounts.sql");
    bootstrap_stmts.extend(staff.split(';').map(str::trim)
        .filter(|sql| !sql.is_empty()).map(|sql| DbStatement::new(sql, Vec::new())));
    db.batch(&bootstrap_stmts).await?;

    let columns = db.query_all("PRAGMA table_info(transactions)", &[]).await?;
    if !columns.is_empty() && !columns.iter().any(|r| row_opt_str(r, "name").as_deref() == Some("exclude_from_report")) {
        if let Err(e) = db.execute("ALTER TABLE transactions ADD COLUMN exclude_from_report INTEGER NOT NULL DEFAULT 0", &[]).await {
            if !e.0.contains("duplicate column") { return Err(e); }
        }
    }

    let fts_stmts: Vec<DbStatement> = FTS_BOOTSTRAP_STATEMENTS
        .iter()
        .map(|sql| DbStatement::new(*sql, Vec::new()))
        .collect();
    let fts_ok = db.batch(&fts_stmts).await.is_ok();

    let link_info = db
        .query_all("PRAGMA table_info(payment_links)", &[])
        .await?;
    let cols: HashSet<String> = link_info
        .iter()
        .filter_map(|r| row_opt_str(r, "name"))
        .collect();
    if !cols.contains("discount") {
        db.execute(
            "ALTER TABLE payment_links ADD COLUMN discount INTEGER NOT NULL DEFAULT 0",
            &[],
        )
        .await?;
    }
    if !cols.contains("items_json") {
        db.execute(
            "ALTER TABLE payment_links ADD COLUMN items_json TEXT NOT NULL DEFAULT '[]'",
            &[],
        )
        .await?;
    }

    let check_res = db
        .batch_query(&[
            DbStatement::new("SELECT value FROM settings WHERE key = 'fts_v1_ready'", vec![]),
            DbStatement::new("SELECT id FROM tx_global_stats WHERE id = 1", vec![]),
        ])
        .await?;

    let fts_ready = check_res
        .first()
        .and_then(|rows| rows.first())
        .and_then(|r| row_opt_str(r, "value"))
        .as_deref()
        == Some("1");
    let has_stats_row = check_res.get(1).is_some_and(|rows| !rows.is_empty());

    let mut followups = Vec::new();
    if !has_stats_row {
        followups.push(DbStatement::new(
            r#"INSERT OR IGNORE INTO tx_global_stats (id, total_count, wh_success_count, wh_failed_count)
         SELECT 1, COUNT(*),
           COALESCE(SUM(CASE WHEN webhook_status = 'success' THEN 1 ELSE 0 END), 0),
           COALESCE(SUM(CASE WHEN webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END), 0)
         FROM transactions"#,
            vec![],
        ));
    }
    if fts_ok && !fts_ready {
        followups.push(DbStatement::new(
            "INSERT INTO transactions_fts(transactions_fts) VALUES('rebuild')",
            vec![],
        ));
        followups.push(DbStatement::new(
            r#"INSERT INTO settings (key, value, updated_at) VALUES ('fts_v1_ready', '1', ?)
           ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at"#,
            vec![DbValue::Text(now_iso.to_string())],
        ));
    }
    if !followups.is_empty() {
        db.batch(&followups).await?;
    }

    if let Some(flags) = db.schema_flags() {
        flags.fts_available.store(fts_ok, Ordering::Relaxed);
        flags.initialized.store(true, Ordering::Release);
    }

    Ok(fts_ok)
}
