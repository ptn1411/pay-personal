import { normalizeReportExcludeRules, shouldAutoExcludeFromReport } from '../shared/report-exclude';
import type {
  AccountBalanceSummary,
  AdminAuthMethod,
  AdminPasswordSource,
  AdminSessionRecord,
  AiProviderMode,
  AppSettings,
  ReportExcludeRule,
  BankAccountRecord,
  KnownAccountOption,
  BillSeqMode,
  CatalogItem,
  CreateDebtInput,
  CreateDebtPaymentInput,
  DashboardSummary,
  DebtDirection,
  DebtPaymentRecord,
  DebtRecord,
  DebtStatus,
  DebtSummary,
  UpdateDebtInput,
  HalftonePreset,
  InboundEventRecord,
  McpOauthClientRecord,
  McpToolGroupId,
  OrderLineItem,
  PaymentLinkRecord,
  PaymentLinkStatus,
  PublicPaymentCheckout,
  TransactionDirection,
  TransactionRecord,
  TransactionTagRecord,
  UniversalParserConfig,
  WebhookDeliveryRecord,
  WebhookRule,
} from '../shared/types';
import {
  DEFAULT_UNIVERSAL_PARSER_CONFIG,
  parseUniversalParserConfigJson,
} from '../shared/universal-parser';
import { DEFAULT_AUTHORIZED_EMAIL_SENDERS, findBank } from '../shared/banks';
import { matchSavedBankAccount, normalizeAccountNumber, parseAccountAliases } from '../shared/vietqr';
import { sanitizeHalftonePreset } from '../shared/halftone';
import {
  DEFAULT_CATALOG_MAPPING,
  DEFAULT_RECEIPT_STYLE,
  normalizeCatalogPayload,
  sanitizeBillPrefix,
  sanitizeCatalogMapping,
  sanitizeReceiptLogoDataUrl,
  sanitizeReceiptStyle,
} from '../shared/catalog';
import {
  generateRandomSecret,
  hashPasswordPbkdf2,
  sha256Hex,
  timingSafeEqualStr,
  verifyPasswordPbkdf2,
} from './crypto';
import { assertAllowedWebhookUrl } from './dispatcher';
import type { Env } from './env';
import {
  isMaskedSecretPlaceholder,
  maskSecretPreview,
  resolveOpenAiEndpoints,
  resolveOriginBoundSecret,
  resolveSubmittedAiApiKey,
} from './openai-compat';

export function redactSettingsForClient(settings: AppSettings): AppSettings {
  return {
    ...settings,
    ai_custom_has_key: Boolean(settings.ai_custom_api_key),
    ai_custom_api_key: maskSecretPreview(settings.ai_custom_api_key),
    catalog_api_key: maskSecretPreview(settings.catalog_api_key),
    telegram_bot_token: maskSecretPreview(settings.telegram_bot_token),
    telegram_webhook_has_secret: Boolean(settings.telegram_webhook_secret),
    telegram_webhook_secret: '',
  };
}

const initializedDbs = new WeakSet<object>();
const inFlightSchemaPromises = new WeakMap<object, Promise<void>>();
const ftsAvailableDbs = new WeakSet<object>();

export const TX_SUMMARY_COLUMNS =
  'id, order_id, reference_code, amount, bank_code, bank_name, account_number, sender_name, transaction_type, transaction_date, description, balance_after, source, webhook_status, exclude_from_report, created_at';

const CACHE_TTL_MS = 5000;
const KNOWN_ACCOUNTS_CACHE_TTL_MS = 30_000;
const settingsCache = new WeakMap<object, Map<string, { value: AppSettings; expiresAt: number }>>();
const secretsCache = new WeakMap<object, Map<string, { value: RuntimeSecrets; expiresAt: number }>>();
const universalParserCache = new WeakMap<object, { value: UniversalParserConfig; expiresAt: number }>();
const bankAccountsCache = new WeakMap<object, { value: BankAccountRecord[]; expiresAt: number }>();
const knownAccountsCache = new WeakMap<object, { value: KnownAccountOption[]; expiresAt: number }>();
const dashboardCache = new WeakMap<object, { value: DashboardSummary; expiresAt: number }>();

function getEnvSignature(env: Env): string {
  return `${env.ADMIN_PASSWORD || ''}|${env.SESSION_SECRET || ''}|${env.INGEST_SECRET || ''}`;
}

/** Invalidate cached bank accounts list for a D1 instance after mutation. */
export function invalidateBankAccountsCache(db: D1Database): void {
  const dbKey = db as unknown as object;
  bankAccountsCache.delete(dbKey);
  knownAccountsCache.delete(dbKey);
  dashboardCache.delete(dbKey);
}

/** Invalidate short-lived dashboard and known-account caches after transaction mutations. */
export function invalidateTransactionCaches(db: D1Database): void {
  const dbKey = db as unknown as object;
  knownAccountsCache.delete(dbKey);
  dashboardCache.delete(dbKey);
}

/** Invalidate in-isolate micro-caches for settings and runtime secrets on a D1 instance. */
export function invalidateSettingsCache(db: D1Database): void {
  const dbKey = db as unknown as object;
  settingsCache.delete(dbKey);
  secretsCache.delete(dbKey);
  universalParserCache.delete(dbKey);
  bankAccountsCache.delete(dbKey);
  knownAccountsCache.delete(dbKey);
  dashboardCache.delete(dbKey);
}

/** Whether FTS5 full-text search is active on the given D1 instance. */
export function isFtsAvailable(db: D1Database): boolean {
  return ftsAvailableDbs.has(db as unknown as object);
}

const BOOTSTRAP_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS inbound_events (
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
  )`,
  `CREATE TABLE IF NOT EXISTS transactions (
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
    exclude_from_report INTEGER NOT NULL DEFAULT 0,
    raw_data TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS webhooks (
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
  )`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (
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
  )`,
  `CREATE TABLE IF NOT EXISTS bank_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bank_code TEXT NOT NULL,
    bank_bin TEXT NOT NULL,
    bank_name TEXT NOT NULL,
    account_number TEXT NOT NULL,
    account_holder TEXT NOT NULL,
    default_prefix TEXT NOT NULL DEFAULT 'DH',
    aliases_json TEXT NOT NULL DEFAULT '[]',
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_rate_limits (
    ip TEXT PRIMARY KEY,
    fail_count INTEGER NOT NULL DEFAULT 0,
    window_start INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS payment_links (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_payment_links_order_code ON payment_links(order_code)`,
  `CREATE INDEX IF NOT EXISTS idx_payment_links_status ON payment_links(status)`,
  `CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_secret_hash TEXT,
    client_name TEXT NOT NULL,
    redirect_uris_json TEXT NOT NULL,
    token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    scope TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    resource TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_codes_expires ON mcp_oauth_codes(expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_active ON mcp_oauth_tokens(revoked_at, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_client_active ON mcp_oauth_tokens(client_id, revoked_at, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_prev_rt ON mcp_oauth_tokens(previous_refresh_token_hash) WHERE previous_refresh_token_hash IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS admin_sessions (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_admin_sessions_active ON admin_sessions(revoked_at, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_admin_sessions_lookup ON admin_sessions(revoked_at, expires_at, last_used_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions(transaction_date DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_order_id ON transactions(order_id)`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_bank_code ON transactions(bank_code)`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_type_date_id ON transactions(transaction_type, transaction_date DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_bank_type_date ON transactions(bank_code, transaction_type, transaction_date DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_acc_date ON transactions(bank_code, account_number, transaction_date DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_acc_bal_date ON transactions(bank_code, account_number, transaction_date DESC, id DESC) WHERE balance_after IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_date_cover ON transactions(transaction_date, transaction_type, bank_code, account_number, amount)`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_wh_status ON transactions(webhook_status)`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_dedupe_v2 ON transactions(bank_code, transaction_type, amount, order_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_transactions_ref ON transactions(reference_code) WHERE reference_code IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_events_received_at ON inbound_events(received_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_events_status_id ON inbound_events(status, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_inbound_events_channel_status_id ON inbound_events(channel, status, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_deliveries_tx ON webhook_deliveries(transaction_id, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_deliveries_retry ON webhook_deliveries(status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS idx_deliveries_created ON webhook_deliveries(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_payment_links_pending_expires ON payment_links(expires_at) WHERE status = 'pending' AND expires_at IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_window ON auth_rate_limits(window_start)`,
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    session_id TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_push_subs_role ON push_subscriptions(role)`,
  `CREATE INDEX IF NOT EXISTS idx_push_subs_session ON push_subscriptions(session_id) WHERE session_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS api_keys (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys(is_active, id DESC)`,
  `CREATE TABLE IF NOT EXISTS transaction_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    color TEXT NOT NULL DEFAULT '#2563eb',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS transaction_tag_links (
    transaction_id INTEGER NOT NULL,
    tag_id INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (transaction_id, tag_id),
    FOREIGN KEY (transaction_id) REFERENCES transactions(id) ON DELETE CASCADE,
    FOREIGN KEY (tag_id) REFERENCES transaction_tags(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tag_links_tag ON transaction_tag_links(tag_id, transaction_id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_tag_links_tx ON transaction_tag_links(transaction_id)`,
  `CREATE TABLE IF NOT EXISTS telegram_qr_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL,
    message_id INTEGER NOT NULL,
    payment_link_id INTEGER,
    order_code TEXT NOT NULL,
    expected_amount INTEGER NOT NULL DEFAULT 0,
    ttl_minutes INTEGER NOT NULL DEFAULT 10,
    status TEXT NOT NULL DEFAULT 'pending',
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tg_qr_pending ON telegram_qr_sessions(status, expires_at)`,
  `CREATE TABLE IF NOT EXISTS debts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    direction TEXT NOT NULL CHECK (direction IN ('lend', 'borrow')),
    counterparty_name TEXT NOT NULL,
    counterparty_phone TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    principal_amount REAL NOT NULL CHECK (principal_amount > 0),
    paid_amount REAL NOT NULL DEFAULT 0,
    interest_rate REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'partial', 'settled', 'cancelled')),
    started_at TEXT NOT NULL,
    due_date TEXT,
    settled_at TEXT,
    linked_transaction_id INTEGER,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_debts_dir_status ON debts(direction, status, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_debts_due ON debts(due_date)`,
  `CREATE INDEX IF NOT EXISTS idx_debts_counterparty ON debts(counterparty_name)`,
  `CREATE TABLE IF NOT EXISTS debt_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    debt_id INTEGER NOT NULL,
    amount REAL NOT NULL CHECK (amount > 0),
    paid_at TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    linked_transaction_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY (debt_id) REFERENCES debts(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_debt_payments_debt ON debt_payments(debt_id, paid_at DESC, id DESC)`,
  `CREATE TABLE IF NOT EXISTS tx_global_stats (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    total_count INTEGER NOT NULL DEFAULT 0,
    wh_success_count INTEGER NOT NULL DEFAULT 0,
    wh_failed_count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TRIGGER IF NOT EXISTS trg_tx_stats_ai AFTER INSERT ON transactions BEGIN
    INSERT OR IGNORE INTO tx_global_stats (id, total_count, wh_success_count, wh_failed_count) VALUES (1, 0, 0, 0);
    UPDATE tx_global_stats
    SET total_count = total_count + 1,
        wh_success_count = wh_success_count + CASE WHEN NEW.webhook_status = 'success' THEN 1 ELSE 0 END,
        wh_failed_count = wh_failed_count + CASE WHEN NEW.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END
    WHERE id = 1;
  END`,
  `CREATE TRIGGER IF NOT EXISTS trg_tx_stats_ad AFTER DELETE ON transactions BEGIN
    UPDATE tx_global_stats
    SET total_count = MAX(0, total_count - 1),
        wh_success_count = MAX(0, wh_success_count - CASE WHEN OLD.webhook_status = 'success' THEN 1 ELSE 0 END),
        wh_failed_count = MAX(0, wh_failed_count - CASE WHEN OLD.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END)
    WHERE id = 1;
  END`,
  `CREATE TRIGGER IF NOT EXISTS trg_tx_stats_au_wh AFTER UPDATE OF webhook_status ON transactions
  WHEN OLD.webhook_status IS NOT NEW.webhook_status BEGIN
    UPDATE tx_global_stats
    SET wh_success_count = MAX(0, wh_success_count
          - CASE WHEN OLD.webhook_status = 'success' THEN 1 ELSE 0 END
          + CASE WHEN NEW.webhook_status = 'success' THEN 1 ELSE 0 END),
        wh_failed_count = MAX(0, wh_failed_count
          - CASE WHEN OLD.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END
          + CASE WHEN NEW.webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END)
    WHERE id = 1;
  END`,
];

const FTS_BOOTSTRAP_STATEMENTS = [
  `CREATE VIRTUAL TABLE IF NOT EXISTS transactions_fts USING fts5(
    order_id,
    reference_code,
    account_number,
    sender_name,
    description,
    content='transactions',
    content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  )`,
  `CREATE TRIGGER IF NOT EXISTS trg_transactions_fts_ai AFTER INSERT ON transactions BEGIN
    INSERT INTO transactions_fts(rowid, order_id, reference_code, account_number, sender_name, description)
    VALUES (NEW.id, NEW.order_id, NEW.reference_code, NEW.account_number, NEW.sender_name, NEW.description);
  END`,
  `CREATE TRIGGER IF NOT EXISTS trg_transactions_fts_ad AFTER DELETE ON transactions BEGIN
    INSERT INTO transactions_fts(transactions_fts, rowid, order_id, reference_code, account_number, sender_name, description)
    VALUES ('delete', OLD.id, OLD.order_id, OLD.reference_code, OLD.account_number, OLD.sender_name, OLD.description);
  END`,
  `CREATE TRIGGER IF NOT EXISTS trg_transactions_fts_au AFTER UPDATE OF order_id, reference_code, account_number, sender_name, description ON transactions BEGIN
    INSERT INTO transactions_fts(transactions_fts, rowid, order_id, reference_code, account_number, sender_name, description)
    VALUES ('delete', OLD.id, OLD.order_id, OLD.reference_code, OLD.account_number, OLD.sender_name, OLD.description);
    INSERT INTO transactions_fts(rowid, order_id, reference_code, account_number, sender_name, description)
    VALUES (NEW.id, NEW.order_id, NEW.reference_code, NEW.account_number, NEW.sender_name, NEW.description);
  END`,
];

const LOGIN_WINDOW_SEC = 15 * 60;
const LOGIN_MAX_FAILS = 8;

export async function checkLoginRateLimit(
  db: D1Database,
  ip: string,
): Promise<{ allowed: boolean; retryAfterSec: number }> {
  await ensureSchema(db);
  const nowSec = Math.floor(Date.now() / 1000);
  const row = await db
    .prepare('SELECT fail_count, window_start FROM auth_rate_limits WHERE ip = ?')
    .bind(ip)
    .first<{ fail_count: number; window_start: number }>();
  if (!row) return { allowed: true, retryAfterSec: 0 };
  const elapsed = nowSec - Number(row.window_start || 0);
  if (elapsed >= LOGIN_WINDOW_SEC) return { allowed: true, retryAfterSec: 0 };
  if (Number(row.fail_count || 0) >= LOGIN_MAX_FAILS) {
    return { allowed: false, retryAfterSec: Math.max(1, LOGIN_WINDOW_SEC - elapsed) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export async function recordLoginFailure(db: D1Database, ip: string): Promise<void> {
  await ensureSchema(db);
  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO auth_rate_limits (ip, fail_count, window_start)
       VALUES (?, 1, ?)
       ON CONFLICT(ip) DO UPDATE SET
         fail_count = CASE
           WHEN excluded.window_start - auth_rate_limits.window_start >= ? THEN 1
           ELSE auth_rate_limits.fail_count + 1
         END,
         window_start = CASE
           WHEN excluded.window_start - auth_rate_limits.window_start >= ? THEN excluded.window_start
           ELSE auth_rate_limits.window_start
         END`,
    )
    .bind(ip, nowSec, LOGIN_WINDOW_SEC, LOGIN_WINDOW_SEC)
    .run();

  await db
    .prepare('DELETE FROM auth_rate_limits WHERE window_start < ?')
    .bind(nowSec - LOGIN_WINDOW_SEC * 2)
    .run();
}

export async function clearLoginFailures(db: D1Database, ip: string): Promise<void> {
  await ensureSchema(db);
  await db.prepare('DELETE FROM auth_rate_limits WHERE ip = ?').bind(ip).run();
}

/**
 * Atomic fixed-window request counter using `auth_rate_limits` for non-login sensitive endpoints
 * (e.g., AI Vision quota or push subscription churn protection).
 */
export async function consumeActionRateLimit(
  db: D1Database,
  bucketKey: string,
  maxCount: number,
  windowSec: number,
): Promise<{ allowed: boolean; retryAfterSec: number }> {
  await ensureSchema(db);
  const nowSec = Math.floor(Date.now() / 1000);
  const row = await db
    .prepare(
      `INSERT INTO auth_rate_limits (ip, fail_count, window_start)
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
       RETURNING fail_count, window_start`,
    )
    .bind(bucketKey, nowSec, windowSec, windowSec)
    .first<{ fail_count: number; window_start: number }>();

  const count = Number(row?.fail_count || 1);
  const windowStart = Number(row?.window_start || nowSec);
  if (count > maxCount) {
    const elapsed = Math.max(0, nowSec - windowStart);
    return { allowed: false, retryAfterSec: Math.max(1, windowSec - elapsed) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export async function ensureSchema(db: D1Database): Promise<void> {
  const dbKey = db as unknown as object;
  if (initializedDbs.has(dbKey)) return;
  const existingPromise = inFlightSchemaPromises.get(dbKey);
  if (existingPromise) return existingPromise;

  const initPromise = runEnsureSchema(db, dbKey).finally(() => {
    inFlightSchemaPromises.delete(dbKey);
  });
  inFlightSchemaPromises.set(dbKey, initPromise);
  return initPromise;
}

async function runEnsureSchema(db: D1Database, dbKey: object): Promise<void> {
  if (initializedDbs.has(dbKey)) return;

  // Ensure older mcp_oauth_tokens tables have previous_refresh_token_hash before creating idx_mcp_oauth_tokens_prev_rt
  const oauthInfo = await db.prepare('PRAGMA table_info(mcp_oauth_tokens)').all<{ name: string }>();
  if (oauthInfo.results.length > 0 && !oauthInfo.results.some((r) => String(r.name) === 'previous_refresh_token_hash')) {
    await db.prepare('ALTER TABLE mcp_oauth_tokens ADD COLUMN previous_refresh_token_hash TEXT').run();
  }

  await db.batch(BOOTSTRAP_STATEMENTS.map((sql) => db.prepare(sql)));

  let ftsOk = false;
  try {
    await db.batch(FTS_BOOTSTRAP_STATEMENTS.map((sql) => db.prepare(sql)));
    ftsOk = true;
    ftsAvailableDbs.add(dbKey);
  } catch {
    // Exotic SQLite shim lacking FTS5: fall back to escaped LIKE transparently
    ftsOk = false;
  }

  // Migrate older databases that created bank_accounts without aliases_json
  const bankAccInfo = await db.prepare('PRAGMA table_info(bank_accounts)').all<{ name: string }>();
  if (bankAccInfo.results.length > 0 && !bankAccInfo.results.some((r) => String(r.name) === 'aliases_json')) {
    await db.prepare("ALTER TABLE bank_accounts ADD COLUMN aliases_json TEXT NOT NULL DEFAULT '[]'").run();
  }

  // Migrate older databases that created transactions without exclude_from_report
  const txInfo = await db.prepare('PRAGMA table_info(transactions)').all<{ name: string }>();
  if (txInfo.results.length > 0 && !txInfo.results.some((r) => String(r.name) === 'exclude_from_report')) {
    await db.prepare('ALTER TABLE transactions ADD COLUMN exclude_from_report INTEGER NOT NULL DEFAULT 0').run();
  }

  // Migrate older databases that created payment_links prior to 0004
  const { results } = await db.prepare('PRAGMA table_info(payment_links)').all<{ name: string }>();
  const cols = new Set(results.map((r) => String(r.name)));
  if (!cols.has('discount')) {
    await db.prepare('ALTER TABLE payment_links ADD COLUMN discount INTEGER NOT NULL DEFAULT 0').run();
  }
  if (!cols.has('items_json')) {
    await db.prepare("ALTER TABLE payment_links ADD COLUMN items_json TEXT NOT NULL DEFAULT '[]'").run();
  }

  const [ftsFlagRes, statsRowRes] = await db.batch([
    db.prepare("SELECT value FROM settings WHERE key = 'fts_v1_ready'"),
    db.prepare('SELECT id FROM tx_global_stats WHERE id = 1'),
  ]);
  const ftsReady = String((ftsFlagRes.results[0] as { value?: string } | undefined)?.value || '') === '1';
  const hasStatsRow = statsRowRes.results.length > 0;

  const initFollowups: D1PreparedStatement[] = [];
  if (!hasStatsRow) {
    initFollowups.push(
      db.prepare(
        `INSERT OR IGNORE INTO tx_global_stats (id, total_count, wh_success_count, wh_failed_count)
         SELECT 1, COUNT(*),
           COALESCE(SUM(CASE WHEN webhook_status = 'success' THEN 1 ELSE 0 END), 0),
           COALESCE(SUM(CASE WHEN webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END), 0)
         FROM transactions`,
      ),
    );
  }
  if (ftsOk && !ftsReady) {
    initFollowups.push(
      db.prepare("INSERT INTO transactions_fts(transactions_fts) VALUES('rebuild')"),
      db
        .prepare(
          `INSERT INTO settings (key, value, updated_at) VALUES ('fts_v1_ready', '1', ?)
           ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
        )
        .bind(new Date().toISOString()),
    );
  }
  if (initFollowups.length > 0) {
    await db.batch(initFollowups);
  }

  initializedDbs.add(dbKey);
}

function parseOrderItems(raw: unknown): OrderLineItem[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      return [];
    }
  }
  return list
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const obj = item as Record<string, unknown>;
      const name = String(obj.name || '').trim().slice(0, 120);
      const qty = Math.max(1, Math.min(9999, Math.floor(Number(obj.qty) || 1)));
      const price = Math.max(0, Math.round(Number(obj.price) || 0));
      if (!name) return null;
      return { name, qty, price };
    })
    .filter((v): v is OrderLineItem => v !== null)
    .slice(0, 100);
}

function parseHalftonePresets(raw: unknown): HalftonePreset[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      return [];
    }
  }
  return list
    .map((p) => sanitizeHalftonePreset(p))
    .filter((p): p is HalftonePreset => p !== null)
    .slice(0, 20);
}

function parseJsonArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseJsonObjectArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function mapWebhookRow(row: Record<string, unknown>): WebhookRule {
  return {
    id: Number(row.id),
    name: String(row.name || ''),
    url: String(row.url || ''),
    http_method: String(row.http_method || 'POST'),
    payload_format: (row.payload_format as WebhookRule['payload_format']) || 'sepay',
    auth_type: (row.auth_type as WebhookRule['auth_type']) || 'hmac',
    secret_key: row.secret_key ? String(row.secret_key) : null,
    api_key: row.api_key ? String(row.api_key) : null,
    extra_headers: row.extra_headers ? String(row.extra_headers) : null,
    custom_template: row.custom_template ? String(row.custom_template) : null,
    filter_type: (row.filter_type as WebhookRule['filter_type']) || 'credit',
    filter_banks: parseJsonArray(row.filter_banks),
    filter_account: row.filter_account ? String(row.filter_account) : null,
    code_prefixes: parseJsonArray(row.code_prefixes),
    only_with_code: Boolean(Number(row.only_with_code)),
    min_amount: Number(row.min_amount || 0),
    require_sepay_ack: Boolean(Number(row.require_sepay_ack)),
    is_active: Boolean(Number(row.is_active)),
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || ''),
  };
}

function mapTransactionRow(row: Record<string, unknown>): TransactionRecord {
  return {
    id: Number(row.id),
    order_id: row.order_id ? String(row.order_id) : null,
    reference_code: row.reference_code ? String(row.reference_code) : null,
    amount: Number(row.amount || 0),
    bank_code: String(row.bank_code || 'OTHER'),
    bank_name: String(row.bank_name || 'Ngân hàng'),
    account_number: row.account_number ? String(row.account_number) : null,
    sender_name: row.sender_name ? String(row.sender_name) : null,
    transaction_type: row.transaction_type === 'debit' ? 'debit' : 'credit',
    transaction_date: String(row.transaction_date || ''),
    description: row.description ? String(row.description) : null,
    balance_after: row.balance_after !== null && row.balance_after !== undefined ? Number(row.balance_after) : null,
    source: String(row.source || 'email'),
    webhook_status: String(row.webhook_status || 'pending'),
    exclude_from_report: Boolean(Number(row.exclude_from_report || 0)),
    raw_data: row.raw_data ? String(row.raw_data) : null,
    created_at: String(row.created_at || ''),
  };
}

function mapDeliveryRow(row: Record<string, unknown>): WebhookDeliveryRecord {
  return {
    id: Number(row.id),
    transaction_id: row.transaction_id !== null && row.transaction_id !== undefined ? Number(row.transaction_id) : null,
    webhook_id: Number(row.webhook_id),
    webhook_name: String(row.webhook_name || ''),
    url: String(row.url || ''),
    payload_json: String(row.payload_json || '{}'),
    request_headers_json: row.request_headers_json ? String(row.request_headers_json) : null,
    status: (row.status as WebhookDeliveryRecord['status']) || 'pending',
    response_code: row.response_code !== null && row.response_code !== undefined ? Number(row.response_code) : null,
    response_body: row.response_body ? String(row.response_body) : null,
    response_time_ms: row.response_time_ms !== null && row.response_time_ms !== undefined ? Number(row.response_time_ms) : null,
    error_code: row.error_code ? String(row.error_code) : null,
    error_message: row.error_message ? String(row.error_message) : null,
    attempt_number: Number(row.attempt_number || 0),
    next_attempt_at: String(row.next_attempt_at || ''),
    last_attempt_at: row.last_attempt_at ? String(row.last_attempt_at) : null,
    created_at: String(row.created_at || ''),
  };
}

export async function getOrCreateInternalSessionSecret(db: D1Database): Promise<string> {
  await ensureSchema(db);
  const existing = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind('internal_session_secret')
    .first<string>('value');
  if (existing && existing.trim()) return existing.trim();

  const generated = generateRandomSecret('sess_', 32);
  const now = new Date().toISOString();
  await db
    .prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
    .bind('internal_session_secret', generated, now)
    .run();
  const stored = await db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .bind('internal_session_secret')
    .first<string>('value');
  return stored?.trim() || generated;
}

export interface RuntimeSecrets {
  adminPassword: string;
  adminPasswordHash: string | null;
  passwordSource: AdminPasswordSource;
  sessionSecret: string;
  adminPasswordGenerated: boolean;
  adminPasswordClaimed: boolean;
}

const VALID_MCP_TOOL_GROUPS = new Set<McpToolGroupId>(['ledger', 'pos_qr', 'studio', 'ops']);
const ADMIN_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function normalizeEmailItems(raw: unknown): { valid: string[]; invalid: string[] } {
  const list = Array.isArray(raw)
    ? raw.map((item) => String(item))
    : typeof raw === 'string'
      ? raw.split(/[\s,;]+/)
      : [];
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const item of list) {
    const clean = item.trim().toLowerCase();
    if (!clean) continue;
    if (!ADMIN_EMAIL_REGEX.test(clean)) {
      invalid.push(clean);
      continue;
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      valid.push(clean);
    }
  }
  return { valid, invalid };
}

async function readOrCreateSetting(db: D1Database, key: string, create: () => string): Promise<string> {
  const existing = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<string>('value');
  if (existing && existing.trim()) return existing.trim();
  const created = create();
  const now = new Date().toISOString();
  await db
    .prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
    .bind(key, created, now)
    .run();
  const stored = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<string>('value');
  return stored?.trim() || created;
}

export async function markGeneratedAdminPasswordClaimed(db: D1Database): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
    .bind('generated_admin_password_claimed', 'true', new Date().toISOString())
    .run();
  invalidateSettingsCache(db);
}

/** Admin password and session key: env -> custom PBKDF2 hash -> generated once in D1. */
export async function resolveRuntimeSecrets(db: D1Database, env: Env): Promise<RuntimeSecrets> {
  await ensureSchema(db);
  const dbKey = db as unknown as object;
  const envSig = getEnvSignature(env);
  const nowMs = Date.now();
  const cachedByEnv = secretsCache.get(dbKey);
  const cachedEntry = cachedByEnv?.get(envSig);
  if (cachedEntry && nowMs < cachedEntry.expiresAt) {
    return cachedEntry.value;
  }

  const envAdmin = env.ADMIN_PASSWORD?.trim() || '';
  const envSession = env.SESSION_SECRET?.trim() || '';

  const { results } = await db
    .prepare(
      `SELECT key, value FROM settings WHERE key IN (
        'internal_session_secret',
        'admin_password_hash',
        'generated_admin_password',
        'generated_admin_password_claimed'
      )`,
    )
    .all<{ key: string; value: string }>();
  const map = new Map<string, string>();
  for (const r of results) map.set(r.key, r.value);

  let baseSecret = envSession || map.get('internal_session_secret')?.trim() || '';
  if (!baseSecret) {
    baseSecret = await getOrCreateInternalSessionSecret(db);
  }

  let resolved: RuntimeSecrets;
  if (envAdmin) {
    const passDigest = await sha256Hex(`admin-pass-bind:${envAdmin}`);
    resolved = {
      adminPassword: envAdmin,
      adminPasswordHash: null,
      passwordSource: 'env',
      sessionSecret: `${baseSecret}:${passDigest}`,
      adminPasswordGenerated: false,
      adminPasswordClaimed: false,
    };
  } else {
    const customHash = map.get('admin_password_hash')?.trim() || '';
    if (customHash) {
      const passDigest = await sha256Hex(`admin-pass-bind:${customHash}`);
      resolved = {
        adminPassword: '__custom_hash__',
        adminPasswordHash: customHash,
        passwordSource: 'custom',
        sessionSecret: `${baseSecret}:${passDigest}`,
        adminPasswordGenerated: false,
        adminPasswordClaimed: true,
      };
    } else {
      let adminPassword = map.get('generated_admin_password')?.trim() || '';
      const existedBefore = Boolean(adminPassword);
      if (!adminPassword) {
        adminPassword = await readOrCreateSetting(db, 'generated_admin_password', () =>
          generateRandomSecret('pp_', 12),
        );
      }
      let isClaimed = map.get('generated_admin_password_claimed') === 'true';
      if (existedBefore && !isClaimed) {
        const priorActivity = await db
          .prepare(
            `SELECT (
              EXISTS(SELECT 1 FROM admin_sessions LIMIT 1) OR
              EXISTS(SELECT 1 FROM bank_accounts LIMIT 1) OR
              EXISTS(SELECT 1 FROM transactions LIMIT 1) OR
              EXISTS(SELECT 1 FROM payment_links LIMIT 1) OR
              EXISTS(SELECT 1 FROM webhooks LIMIT 1) OR
              EXISTS(SELECT 1 FROM inbound_events LIMIT 1) OR
              EXISTS(SELECT 1 FROM mcp_oauth_tokens LIMIT 1) OR
              EXISTS(SELECT 1 FROM settings WHERE (key = 'shop_name' AND value != '') OR (key = 'google_auth_enabled' AND value = 'true') LIMIT 1)
            ) AS active`,
          )
          .first<{ active: number }>();
        if (Number(priorActivity?.active || 0) === 1) {
          await db
            .prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
            .bind('generated_admin_password_claimed', 'true', new Date().toISOString())
            .run();
          isClaimed = true;
        }
      }
      const passDigest = await sha256Hex(`admin-pass-bind:${adminPassword}`);
      resolved = {
        adminPassword,
        adminPasswordHash: null,
        passwordSource: 'generated',
        sessionSecret: `${baseSecret}:${passDigest}`,
        adminPasswordGenerated: true,
        adminPasswordClaimed: isClaimed,
      };
    }
  }

  let mapForDb = cachedByEnv;
  if (!mapForDb) {
    mapForDb = new Map();
    secretsCache.set(dbKey, mapForDb);
  }
  mapForDb.set(envSig, { value: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
  return resolved;
}

export async function verifyAdminPasswordInput(
  supplied: string,
  secrets: RuntimeSecrets,
): Promise<boolean> {
  if (typeof supplied !== 'string' || !supplied) return false;
  if (secrets.passwordSource === 'custom' && secrets.adminPasswordHash) {
    return verifyPasswordPbkdf2(supplied, secrets.adminPasswordHash);
  }
  if (!secrets.adminPassword || secrets.adminPassword === '__custom_hash__') {
    return false;
  }
  return timingSafeEqualStr(supplied, secrets.adminPassword);
}

export async function updateCustomAdminPassword(
  db: D1Database,
  env: Env,
  newPassword: string,
): Promise<void> {
  await ensureSchema(db);
  if (env.ADMIN_PASSWORD?.trim()) {
    throw new Error('Mật khẩu quản trị đang được khoá bởi biến môi trường ADMIN_PASSWORD');
  }
  if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128) {
    throw new Error('Mật khẩu mới phải có độ dài từ 8 đến 128 ký tự');
  }
  const hash = await hashPasswordPbkdf2(newPassword);
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .bind('admin_password_hash', hash, now),
    db
      .prepare(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .bind('generated_admin_password_claimed', 'true', now),
    db.prepare('DELETE FROM settings WHERE key = ?').bind('generated_admin_password'),
  ]);
  invalidateSettingsCache(db);
}

export function resolveAllowedAdminEmails(settings: AppSettings, env: Env): string[] {
  const fromSettings = normalizeEmailItems(settings.admin_allowed_emails).valid;
  const fromEnv = normalizeEmailItems(env.ADMIN_ALLOWED_EMAILS || '').valid;
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const email of [...fromSettings, ...fromEnv]) {
    if (!seen.has(email)) {
      seen.add(email);
      merged.push(email);
    }
  }
  return merged;
}

export function resolveGoogleClientId(settings: AppSettings, env: Env): string {
  return settings.google_client_id.trim() || env.GOOGLE_CLIENT_ID?.trim() || '';
}

export async function getSettings(db: D1Database, env: Env): Promise<AppSettings> {
  await ensureSchema(db);
  const dbKey = db as unknown as object;
  const envSig = getEnvSignature(env);
  const nowMs = Date.now();
  const cachedByEnv = settingsCache.get(dbKey);
  const cachedEntry = cachedByEnv?.get(envSig);
  if (cachedEntry && nowMs < cachedEntry.expiresAt) {
    return cachedEntry.value;
  }

  const { results } = await db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
  const map = new Map<string, string>();
  for (const r of results) map.set(r.key, r.value);

  const now = new Date().toISOString();
  let apiKey = map.get('ingest_api_key');
  let hmacSecret = map.get('ingest_hmac_secret');
  let staffToken = map.get('staff_viewer_token');
  let mcpApiKey = map.get('mcp_api_key');

  const missingDefaults: Array<[string, string]> = [];
  if (!apiKey) {
    apiKey = env.INGEST_SECRET?.trim() || generateRandomSecret('pp_live_', 16);
    missingDefaults.push(['ingest_api_key', apiKey]);
  }
  if (!hmacSecret) {
    hmacSecret = env.INGEST_SECRET?.trim() || generateRandomSecret('whsec_', 16);
    missingDefaults.push(['ingest_hmac_secret', hmacSecret]);
  }
  if (!staffToken) {
    staffToken = generateRandomSecret('stf_', 16);
    missingDefaults.push(['staff_viewer_token', staffToken]);
  }
  if (!mcpApiKey) {
    mcpApiKey = generateRandomSecret('mcp_live_', 16);
    missingDefaults.push(['mcp_api_key', mcpApiKey]);
  }

  if (missingDefaults.length > 0) {
    await db.batch(
      missingDefaults.map(([k, v]) =>
        db.prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').bind(k, v, now),
      ),
    );
    const keyList = missingDefaults.map(() => '?').join(', ');
    const reread = await db
      .prepare(`SELECT key, value FROM settings WHERE key IN (${keyList})`)
      .bind(...missingDefaults.map(([k]) => k))
      .all<{ key: string; value: string }>();
    for (const r of reread.results) {
      if (r.key === 'ingest_api_key' && r.value) apiKey = r.value;
      if (r.key === 'ingest_hmac_secret' && r.value) hmacSecret = r.value;
      if (r.key === 'staff_viewer_token' && r.value) staffToken = r.value;
      if (r.key === 'mcp_api_key' && r.value) mcpApiKey = r.value;
    }
  }

  const prefixes = map.has('order_prefixes')
    ? parseJsonArray(map.get('order_prefixes'))
    : ['DH', 'HD', 'ORD', 'PAY', 'TT'];

  const allowedSenders = map.has('allowed_email_senders')
    ? parseJsonArray(map.get('allowed_email_senders'))
    : [...DEFAULT_AUTHORIZED_EMAIL_SENDERS];

  const staffAllowedBanks = map.has('staff_allowed_banks')
    ? parseJsonArray(map.get('staff_allowed_banks')).map((s) => s.toUpperCase())
    : [];

  const billPrefix = sanitizeBillPrefix(map.get('bill_prefix'), 'HD');
  const rawBillMode = map.get('bill_seq_mode');
  const billSeqMode: BillSeqMode =
    rawBillMode === 'counter' || rawBillMode === 'random' || rawBillMode === 'date_random'
      ? rawBillMode
      : 'date_random';
  const rawNextSeq = Number(map.get('bill_next_seq') || 1);
  const billNextSeq = Number.isFinite(rawNextSeq) ? Math.max(1, Math.floor(rawNextSeq)) : 1;

  let catalogPresetItems: CatalogItem[] = [];
  if (map.has('catalog_preset_items')) {
    try {
      catalogPresetItems = normalizeCatalogPayload(JSON.parse(map.get('catalog_preset_items') || '[]'));
    } catch {
      catalogPresetItems = [];
    }
  }

  let catalogMapping = DEFAULT_CATALOG_MAPPING;
  if (map.has('catalog_mapping')) {
    try {
      catalogMapping = sanitizeCatalogMapping(JSON.parse(map.get('catalog_mapping') || '{}'));
    } catch {
      catalogMapping = DEFAULT_CATALOG_MAPPING;
    }
  }

  let receiptStyle = DEFAULT_RECEIPT_STYLE;
  if (map.has('receipt_style')) {
    try {
      receiptStyle = sanitizeReceiptStyle(JSON.parse(map.get('receipt_style') || '{}'));
    } catch {
      receiptStyle = DEFAULT_RECEIPT_STYLE;
    }
  }
  const receiptLogo = sanitizeReceiptLogoDataUrl(map.get('receipt_logo'));
  const halftonePresets = map.has('halftone_presets')
    ? parseHalftonePresets(map.get('halftone_presets'))
    : [];
  const mcpDisabledGroups = map.has('mcp_disabled_groups')
    ? Array.from(
        new Set(
          parseJsonArray(map.get('mcp_disabled_groups')).filter((g): g is McpToolGroupId =>
            VALID_MCP_TOOL_GROUPS.has(g as McpToolGroupId),
          ),
        ),
      )
    : [];
  const adminAllowedEmails = map.has('admin_allowed_emails')
    ? normalizeEmailItems(parseJsonArray(map.get('admin_allowed_emails'))).valid
    : [];

  const resolvedSettings: AppSettings = {
    ingest_api_key: apiKey,
    ingest_hmac_secret: hmacSecret,
    order_prefixes: prefixes.length > 0 ? prefixes : ['DH', billPrefix],
    strict_email_whitelist: map.has('strict_email_whitelist')
      ? map.get('strict_email_whitelist') === 'true'
      : true,
    allowed_email_senders: allowedSenders,
    telegram_bot_token: map.get('telegram_bot_token') || '',
    telegram_chat_id: map.get('telegram_chat_id') || '',
    telegram_enabled: map.get('telegram_enabled') === 'true',
    telegram_allowed_users: parseJsonArray(map.get('telegram_allowed_users')),
    telegram_webhook_secret: map.get('telegram_webhook_secret') || '',
    telegram_webhook_has_secret: Boolean(map.get('telegram_webhook_secret')),
    telegram_qr_ttl_minutes: Math.min(1440, Math.max(1, Number(map.get('telegram_qr_ttl_minutes') || 10) || 10)),
    telegram_hidden_chat_id: map.get('telegram_hidden_chat_id') || '',
    telegram_hidden_mode:
      map.get('telegram_hidden_mode') === 'parallel' || map.get('telegram_hidden_mode') === 'only_hidden'
        ? (map.get('telegram_hidden_mode') as 'parallel' | 'only_hidden')
        : 'same',
    report_exclude_rules: map.has('report_exclude_rules')
      ? normalizeReportExcludeRules(parseJsonObjectArray(map.get('report_exclude_rules')))
      : [],
    ai_fallback_enabled: map.has('ai_fallback_enabled')
      ? map.get('ai_fallback_enabled') === 'true'
      : true,
    ai_model:
      !map.get('ai_model')?.trim() || ['@cf/meta/llama-3.1-8b-instruct-fp8', '@cf/qwen/qwen3-30b-a3b-fp8', '@cf/google/gemma-3-12b-it'].includes(map.get('ai_model')!.trim())
        ? '@cf/meta/llama-3.2-3b-instruct'
        : map.get('ai_model')!.trim(),
    ai_provider: map.get('ai_provider') === 'openai_compatible' ? 'openai_compatible' : 'workers_ai',
    ai_custom_base_url: map.get('ai_custom_base_url') ?? '',
    ai_custom_api_key: map.get('ai_custom_api_key') ?? '',
    ai_custom_has_key: Boolean(map.get('ai_custom_api_key')),
    ai_custom_text_model: map.get('ai_custom_text_model')?.trim() || '',
    ai_custom_vision_model: map.get('ai_custom_vision_model')?.trim() || '',
    ai_workers_fallback: map.has('ai_workers_fallback')
      ? map.get('ai_workers_fallback') === 'true'
      : true,
    ai_fallback_telegram_notify: map.get('ai_fallback_telegram_notify') === 'true',
    staff_viewer_enabled: map.get('staff_viewer_enabled') === 'true',
    staff_viewer_token: staffToken,
    staff_allowed_banks: staffAllowedBanks,
    shop_name: map.get('shop_name') ?? '',
    shop_phone: map.get('shop_phone') ?? '',
    shop_address: map.get('shop_address') ?? '',
    shop_email: map.get('shop_email') ?? '',
    shop_tax_id: map.get('shop_tax_id') ?? '',
    shop_refund_policy: map.get('shop_refund_policy') ?? '',
    checkout_tax_note: map.get('checkout_tax_note') ?? '',
    public_mask_customer_name: map.get('public_mask_customer_name') !== 'false',
    receipt_footer: map.get('receipt_footer') ?? 'Cảm ơn Quý khách và hẹn gặp lại!',
    qr_subtitle: map.get('qr_subtitle') ?? 'Quét mã VietQR để thanh toán',
    qr_preset_tags: map.has('qr_preset_tags')
      ? parseJsonArray(map.get('qr_preset_tags'))
      : ['THANH TOAN', 'BAN 01', 'BAN 02', 'MANG VE'],
    bill_prefix: billPrefix,
    bill_seq_mode: billSeqMode,
    bill_next_seq: billNextSeq,
    catalog_api_url: map.get('catalog_api_url') ?? '',
    catalog_api_key: map.get('catalog_api_key') ?? '',
    catalog_mapping: catalogMapping,
    catalog_preset_items: catalogPresetItems,
    receipt_logo: receiptLogo,
    receipt_style: receiptStyle,
    halftone_presets: halftonePresets,
    mcp_enabled: map.has('mcp_enabled') ? map.get('mcp_enabled') === 'true' : true,
    mcp_allow_write: map.has('mcp_allow_write') ? map.get('mcp_allow_write') === 'true' : true,
    mcp_api_key: mcpApiKey,
    mcp_disabled_groups: mcpDisabledGroups,
    google_auth_enabled: map.get('google_auth_enabled') === 'true',
    google_client_id: (map.get('google_client_id') ?? '').trim(),
    admin_allowed_emails: adminAllowedEmails,
    inbound_email_address: map.get('inbound_email_address') ?? '',
    email_backup_forward_to: map.get('email_backup_forward_to') ?? '',
  };

  let mapForDb = cachedByEnv;
  if (!mapForDb) {
    mapForDb = new Map();
    settingsCache.set(dbKey, mapForDb);
  }
  mapForDb.set(envSig, { value: resolvedSettings, expiresAt: Date.now() + CACHE_TTL_MS });
  return resolvedSettings;
}

export async function updateSettings(
  db: D1Database,
  patch: Partial<AppSettings>,
  env: Env,
): Promise<AppSettings> {
  await ensureSchema(db);
  const now = new Date().toISOString();
  const entries: Array<[string, string]> = [];

  if (patch.ingest_api_key !== undefined) {
    if (typeof patch.ingest_api_key !== 'string') {
      throw new Error('Khoá X-Api-Key không hợp lệ');
    }
    const cleanKey = patch.ingest_api_key.trim();
    if (cleanKey.length < 12) {
      throw new Error('Khoá X-Api-Key phải có ít nhất 12 ký tự để đảm bảo an toàn');
    }
    entries.push(['ingest_api_key', cleanKey]);
  }
  if (patch.ingest_hmac_secret !== undefined) {
    if (typeof patch.ingest_hmac_secret !== 'string') {
      throw new Error('Khoá HMAC Secret không hợp lệ');
    }
    const cleanSecret = patch.ingest_hmac_secret.trim();
    if (cleanSecret.length < 12) {
      throw new Error('Khoá HMAC Secret phải có ít nhất 12 ký tự để đảm bảo an toàn');
    }
    entries.push(['ingest_hmac_secret', cleanSecret]);
  }
  if (patch.order_prefixes !== undefined) {
    if (!Array.isArray(patch.order_prefixes)) {
      throw new Error('Danh sách tiền tố mã đơn phải là một mảng');
    }
    const clean = patch.order_prefixes.map((p) => String(p).trim().toUpperCase()).filter(Boolean);
    entries.push(['order_prefixes', JSON.stringify(clean)]);
  }
  if (patch.strict_email_whitelist !== undefined) {
    entries.push(['strict_email_whitelist', patch.strict_email_whitelist ? 'true' : 'false']);
  }
  if (patch.allowed_email_senders !== undefined) {
    if (!Array.isArray(patch.allowed_email_senders)) {
      throw new Error('Danh sách email cho phép phải là một mảng');
    }
    const clean = patch.allowed_email_senders.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
    entries.push(['allowed_email_senders', JSON.stringify(clean)]);
  }
  if (patch.telegram_bot_token !== undefined) {
    if (typeof patch.telegram_bot_token !== 'string') {
      throw new Error('Telegram Bot Token không hợp lệ');
    }
    const cleanToken = patch.telegram_bot_token.trim();
    if (!isMaskedSecretPlaceholder(cleanToken)) {
      if (cleanToken && !/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(cleanToken)) {
        throw new Error('Telegram Bot Token không đúng định dạng từ @BotFather');
      }
      entries.push(['telegram_bot_token', cleanToken]);
    }
  }
  if (patch.telegram_chat_id !== undefined) {
    if (typeof patch.telegram_chat_id !== 'string') {
      throw new Error('Telegram Chat ID không hợp lệ');
    }
    entries.push(['telegram_chat_id', patch.telegram_chat_id.trim()]);
  }
  if (patch.telegram_enabled !== undefined) {
    entries.push(['telegram_enabled', patch.telegram_enabled ? 'true' : 'false']);
  }
  if (patch.telegram_allowed_users !== undefined) {
    const rawList = Array.isArray(patch.telegram_allowed_users)
      ? patch.telegram_allowed_users
      : String(patch.telegram_allowed_users || '').split(/[\s,;]+/);
    const cleanUsers = Array.from(
      new Set(rawList.map((u) => String(u).trim()).filter((u) => /^-?\d{4,20}$/.test(u))),
    );
    entries.push(['telegram_allowed_users', JSON.stringify(cleanUsers)]);
  }
  if (patch.telegram_webhook_secret !== undefined) {
    const cleanSec = String(patch.telegram_webhook_secret || '').trim();
    if (cleanSec) entries.push(['telegram_webhook_secret', cleanSec]);
  }
  if (patch.telegram_qr_ttl_minutes !== undefined) {
    const ttl = Math.min(1440, Math.max(1, Math.round(Number(patch.telegram_qr_ttl_minutes) || 10)));
    entries.push(['telegram_qr_ttl_minutes', String(ttl)]);
  }
  if (patch.telegram_hidden_chat_id !== undefined) {
    entries.push(['telegram_hidden_chat_id', String(patch.telegram_hidden_chat_id || '').trim()]);
  }
  if (patch.telegram_hidden_mode !== undefined) {
    const rawMode = String(patch.telegram_hidden_mode || '').trim();
    const cleanMode = rawMode === 'parallel' || rawMode === 'only_hidden' ? rawMode : 'same';
    entries.push(['telegram_hidden_mode', cleanMode]);
  }
  if (patch.report_exclude_rules !== undefined) {
    const cleanRules = normalizeReportExcludeRules(patch.report_exclude_rules);
    entries.push(['report_exclude_rules', JSON.stringify(cleanRules)]);
  }
  if (patch.ai_fallback_enabled !== undefined) {
    entries.push(['ai_fallback_enabled', patch.ai_fallback_enabled ? 'true' : 'false']);
  }
  if (patch.ai_model !== undefined) {
    if (typeof patch.ai_model !== 'string') {
      throw new Error('Tên model Workers AI không hợp lệ');
    }
    const cleanModel = patch.ai_model.trim();
    if (!cleanModel || cleanModel.length > 120 || !/^@(?:cf|hf)\/[a-zA-Z0-9._/-]+$/.test(cleanModel)) {
      throw new Error('Model Workers AI phải bắt đầu bằng @cf/ hoặc @hf/');
    }
    entries.push(['ai_model', cleanModel]);
  }
  const hasCustomAiPatch =
    patch.ai_provider !== undefined ||
    patch.ai_custom_base_url !== undefined ||
    patch.ai_custom_api_key !== undefined ||
    patch.ai_custom_text_model !== undefined ||
    patch.ai_custom_vision_model !== undefined ||
    patch.ai_workers_fallback !== undefined ||
    patch.ai_fallback_telegram_notify !== undefined;
  if (hasCustomAiPatch) {
    const allowLocal = env.ALLOW_LOCAL_WEBHOOKS === 'true';
    const currentAiSettings = await getSettings(db, env);

    let nextProvider: AiProviderMode = currentAiSettings.ai_provider;
    if (patch.ai_provider !== undefined) {
      if (patch.ai_provider !== 'workers_ai' && patch.ai_provider !== 'openai_compatible') {
        throw new Error('Nguồn AI không hợp lệ');
      }
      nextProvider = patch.ai_provider;
      entries.push(['ai_provider', nextProvider]);
    }

    let nextBaseUrl = currentAiSettings.ai_custom_base_url;
    if (patch.ai_custom_base_url !== undefined) {
      if (typeof patch.ai_custom_base_url !== 'string') {
        throw new Error('Base URL API AI không hợp lệ');
      }
      nextBaseUrl = patch.ai_custom_base_url.trim().slice(0, 400);
      if (nextBaseUrl) {
        resolveOpenAiEndpoints(nextBaseUrl, allowLocal);
      }
      entries.push(['ai_custom_base_url', nextBaseUrl]);
    }

    if (patch.ai_custom_api_key !== undefined && typeof patch.ai_custom_api_key !== 'string') {
      throw new Error('API Key AI không hợp lệ');
    }
    const keyResolution = resolveSubmittedAiApiKey({
      storedBaseUrl: currentAiSettings.ai_custom_base_url,
      storedApiKey: currentAiSettings.ai_custom_api_key,
      targetBaseUrl: nextBaseUrl,
      submittedApiKey: patch.ai_custom_api_key,
      allowLocal,
    });
    if (keyResolution.shouldUpdate) {
      entries.push(['ai_custom_api_key', keyResolution.apiKey]);
    }

    let nextTextModel = currentAiSettings.ai_custom_text_model;
    if (patch.ai_custom_text_model !== undefined) {
      if (typeof patch.ai_custom_text_model !== 'string') {
        throw new Error('Tên Text Model không hợp lệ');
      }
      nextTextModel = patch.ai_custom_text_model.trim();
      if (nextTextModel.length > 160 || /[\s\u0000-\u001f\u007f]/.test(nextTextModel)) {
        throw new Error('Tên Text Model không hợp lệ (tối đa 160 ký tự, không chứa khoảng trắng)');
      }
      entries.push(['ai_custom_text_model', nextTextModel]);
    }

    if (patch.ai_custom_vision_model !== undefined) {
      if (typeof patch.ai_custom_vision_model !== 'string') {
        throw new Error('Tên Vision Model không hợp lệ');
      }
      const nextVisionModel = patch.ai_custom_vision_model.trim();
      if (nextVisionModel.length > 160 || /[\s\u0000-\u001f\u007f]/.test(nextVisionModel)) {
        throw new Error('Tên Vision Model không hợp lệ (tối đa 160 ký tự, không chứa khoảng trắng)');
      }
      entries.push(['ai_custom_vision_model', nextVisionModel]);
    }

    if (patch.ai_workers_fallback !== undefined) {
      entries.push(['ai_workers_fallback', patch.ai_workers_fallback ? 'true' : 'false']);
    }
    if (patch.ai_fallback_telegram_notify !== undefined) {
      entries.push(['ai_fallback_telegram_notify', patch.ai_fallback_telegram_notify ? 'true' : 'false']);
    }

    if (
      nextProvider === 'openai_compatible' &&
      (patch.ai_provider !== undefined || patch.ai_custom_base_url !== undefined || patch.ai_custom_text_model !== undefined) &&
      (!nextBaseUrl || !nextTextModel)
    ) {
      throw new Error('Vui lòng nhập Base URL và Tên Model trước khi lưu chế độ API AI riêng');
    }
  }
  if (patch.staff_viewer_enabled !== undefined) {
    entries.push(['staff_viewer_enabled', patch.staff_viewer_enabled ? 'true' : 'false']);
  }
  if (patch.staff_viewer_token !== undefined) {
    if (typeof patch.staff_viewer_token !== 'string' || patch.staff_viewer_token.trim().length < 16) {
      throw new Error('Mã chia sẻ thu ngân phải có ít nhất 16 ký tự');
    }
    entries.push(['staff_viewer_token', patch.staff_viewer_token.trim()]);
  }
  if (patch.staff_allowed_banks !== undefined) {
    if (!Array.isArray(patch.staff_allowed_banks)) {
      throw new Error('Danh sách ngân hàng thu ngân phải là một mảng');
    }
    const cleanBanks = patch.staff_allowed_banks.map((b) => String(b).trim().toUpperCase()).filter(Boolean);
    entries.push(['staff_allowed_banks', JSON.stringify(cleanBanks)]);
  }
  if (patch.shop_name !== undefined) {
    entries.push(['shop_name', String(patch.shop_name).trim().slice(0, 80)]);
  }
  if (patch.shop_phone !== undefined) {
    entries.push(['shop_phone', String(patch.shop_phone).trim().slice(0, 40)]);
  }
  if (patch.shop_address !== undefined) {
    entries.push(['shop_address', String(patch.shop_address).trim().slice(0, 160)]);
  }
  if (patch.shop_email !== undefined) {
    entries.push(['shop_email', String(patch.shop_email).trim().slice(0, 120)]);
  }
  if (patch.shop_tax_id !== undefined) {
    entries.push(['shop_tax_id', String(patch.shop_tax_id).trim().slice(0, 40)]);
  }
  if (patch.shop_refund_policy !== undefined) {
    entries.push(['shop_refund_policy', String(patch.shop_refund_policy).trim().slice(0, 500)]);
  }
  if (patch.checkout_tax_note !== undefined) {
    entries.push(['checkout_tax_note', String(patch.checkout_tax_note).trim().slice(0, 160)]);
  }
  if (patch.public_mask_customer_name !== undefined) {
    entries.push(['public_mask_customer_name', Boolean(patch.public_mask_customer_name) ? 'true' : 'false']);
  }
  if (patch.receipt_footer !== undefined) {
    entries.push(['receipt_footer', String(patch.receipt_footer).trim().slice(0, 160)]);
  }
  if (patch.qr_subtitle !== undefined) {
    entries.push(['qr_subtitle', String(patch.qr_subtitle).trim().slice(0, 120)]);
  }
  if (patch.qr_preset_tags !== undefined) {
    if (!Array.isArray(patch.qr_preset_tags)) {
      throw new Error('Danh sách mẫu nội dung QR phải là một mảng');
    }
    const cleanTags = Array.from(
      new Set(
        patch.qr_preset_tags
          .map((t) => String(t).trim().toUpperCase().slice(0, 32))
          .filter(Boolean),
      ),
    ).slice(0, 20);
    entries.push(['qr_preset_tags', JSON.stringify(cleanTags)]);
  }
  if (patch.bill_prefix !== undefined) {
    const cleanBillPrefix = sanitizeBillPrefix(patch.bill_prefix, '');
    if (!cleanBillPrefix) {
      throw new Error('Tiền tố số hoá đơn chỉ gồm chữ cái không dấu hoặc số (tối đa 10 ký tự)');
    }
    entries.push(['bill_prefix', cleanBillPrefix]);
    if (patch.order_prefixes === undefined) {
      const current = await getSettings(db, env);
      if (!current.order_prefixes.includes(cleanBillPrefix)) {
        entries.push(['order_prefixes', JSON.stringify([...current.order_prefixes, cleanBillPrefix])]);
      }
    }
  }
  if (patch.bill_seq_mode !== undefined) {
    if (patch.bill_seq_mode !== 'date_random' && patch.bill_seq_mode !== 'counter' && patch.bill_seq_mode !== 'random') {
      throw new Error('Kiểu tạo số hoá đơn không hợp lệ');
    }
    entries.push(['bill_seq_mode', patch.bill_seq_mode]);
  }
  if (patch.bill_next_seq !== undefined) {
    const seq = Math.floor(Number(patch.bill_next_seq));
    if (!Number.isFinite(seq) || seq < 1 || seq > 9_999_999) {
      throw new Error('Số thứ tự hoá đơn tiếp theo phải nằm trong khoảng 1 đến 9.999.999');
    }
    entries.push(['bill_next_seq', String(seq)]);
  }
  if (patch.catalog_api_url !== undefined || patch.catalog_api_key !== undefined) {
    const allowLocal = env.ALLOW_LOCAL_WEBHOOKS === 'true';
    const currentCatalogSettings = await getSettings(db, env);
    let nextCatalogUrl = currentCatalogSettings.catalog_api_url;

    if (patch.catalog_api_url !== undefined) {
      const cleanCatalogUrl = String(patch.catalog_api_url || '').trim().slice(0, 500);
      if (cleanCatalogUrl) {
        assertAllowedWebhookUrl(cleanCatalogUrl, allowLocal);
      }
      nextCatalogUrl = cleanCatalogUrl;
      entries.push(['catalog_api_url', cleanCatalogUrl]);
    }

    if (patch.catalog_api_key !== undefined && typeof patch.catalog_api_key !== 'string') {
      throw new Error('API Key nguồn sản phẩm không hợp lệ');
    }

    const catalogKeyRes = resolveOriginBoundSecret({
      storedUrl: currentCatalogSettings.catalog_api_url,
      storedSecret: currentCatalogSettings.catalog_api_key,
      targetUrl: nextCatalogUrl,
      submittedSecret: patch.catalog_api_key,
      allowLocal,
      secretLabel: 'API Key nguồn sản phẩm',
    });
    if (catalogKeyRes.shouldUpdate) {
      entries.push(['catalog_api_key', catalogKeyRes.secret]);
    }
  }
  if (patch.catalog_mapping !== undefined) {
    entries.push(['catalog_mapping', JSON.stringify(sanitizeCatalogMapping(patch.catalog_mapping))]);
  }
  if (patch.catalog_preset_items !== undefined) {
    if (!Array.isArray(patch.catalog_preset_items)) {
      throw new Error('Danh sách món / dịch vụ phải là một mảng');
    }
    const cleanItems = normalizeCatalogPayload(patch.catalog_preset_items).slice(0, 300);
    entries.push(['catalog_preset_items', JSON.stringify(cleanItems)]);
  }
  if (patch.receipt_logo !== undefined) {
    if (typeof patch.receipt_logo !== 'string') {
      throw new Error('Dữ liệu logo hoá đơn không hợp lệ');
    }
    const trimmedLogo = patch.receipt_logo.trim();
    if (!trimmedLogo) {
      entries.push(['receipt_logo', '']);
    } else {
      const cleanLogo = sanitizeReceiptLogoDataUrl(trimmedLogo);
      if (!cleanLogo) {
        throw new Error('Ảnh logo không hợp lệ hoặc vượt quá dung lượng cho phép (tối đa ~100KB PNG/JPG/WebP)');
      }
      entries.push(['receipt_logo', cleanLogo]);
    }
  }
  if (patch.receipt_style !== undefined) {
    const cleanStyle = sanitizeReceiptStyle(patch.receipt_style);
    entries.push(['receipt_style', JSON.stringify(cleanStyle)]);
  }
  if (patch.halftone_presets !== undefined) {
    const cleanPresets = parseHalftonePresets(patch.halftone_presets);
    entries.push(['halftone_presets', JSON.stringify(cleanPresets)]);
  }
  if (patch.mcp_enabled !== undefined) {
    entries.push(['mcp_enabled', patch.mcp_enabled ? 'true' : 'false']);
  }
  if (patch.mcp_allow_write !== undefined) {
    entries.push(['mcp_allow_write', patch.mcp_allow_write ? 'true' : 'false']);
  }
  if (patch.mcp_api_key !== undefined) {
    if (typeof patch.mcp_api_key !== 'string' || patch.mcp_api_key.trim().length < 16) {
      throw new Error('Khoá MCP API Key phải có ít nhất 16 ký tự');
    }
    entries.push(['mcp_api_key', patch.mcp_api_key.trim()]);
  }
  if (patch.mcp_disabled_groups !== undefined) {
    if (!Array.isArray(patch.mcp_disabled_groups)) {
      throw new Error('Danh sách nhóm công cụ MCP bị tắt phải là một mảng');
    }
    const cleanGroups: McpToolGroupId[] = [];
    const seenGroups = new Set<McpToolGroupId>();
    for (const rawGroup of patch.mcp_disabled_groups) {
      const group = String(rawGroup).trim() as McpToolGroupId;
      if (!VALID_MCP_TOOL_GROUPS.has(group)) {
        throw new Error(`Nhóm công cụ MCP không hợp lệ: ${group}`);
      }
      if (!seenGroups.has(group)) {
        seenGroups.add(group);
        cleanGroups.push(group);
      }
    }
    entries.push(['mcp_disabled_groups', JSON.stringify(cleanGroups)]);
  }
  if (patch.google_auth_enabled !== undefined) {
    entries.push(['google_auth_enabled', patch.google_auth_enabled ? 'true' : 'false']);
  }
  if (patch.google_client_id !== undefined) {
    if (typeof patch.google_client_id !== 'string') {
      throw new Error('Google Client ID không hợp lệ');
    }
    const cleanClientId = patch.google_client_id.trim();
    if (cleanClientId && (cleanClientId.length > 256 || /[\s\u0000-\u001f\u007f]/.test(cleanClientId))) {
      throw new Error('Google Client ID không hợp lệ');
    }
    entries.push(['google_client_id', cleanClientId]);
  }
  if (patch.admin_allowed_emails !== undefined) {
    if (!Array.isArray(patch.admin_allowed_emails)) {
      throw new Error('Danh sách email quản trị được phép phải là một mảng');
    }
    const { valid, invalid } = normalizeEmailItems(patch.admin_allowed_emails);
    if (invalid.length > 0) {
      throw new Error(`Email quản trị không hợp lệ: ${invalid[0]}`);
    }
    entries.push(['admin_allowed_emails', JSON.stringify(valid.slice(0, 50))]);
  }
  let nextInboundEmail: string | undefined;
  let nextBackupForward: string | undefined;
  if (patch.inbound_email_address !== undefined) {
    const cleanAddr = String(patch.inbound_email_address).trim().toLowerCase().slice(0, 120);
    if (cleanAddr && !/^(?:\*|[^\s@]+)@[^\s@]+\.[a-z0-9-]{2,}$/i.test(cleanAddr)) {
      throw new Error('Địa chỉ email nhận biến động cố định không hợp lệ');
    }
    nextInboundEmail = cleanAddr;
    entries.push(['inbound_email_address', cleanAddr]);
  }
  if (patch.email_backup_forward_to !== undefined) {
    const cleanFwd = String(patch.email_backup_forward_to).trim().toLowerCase().slice(0, 120);
    if (cleanFwd && !/^[^\s@]+@[^\s@]+\.[a-z0-9-]{2,}$/i.test(cleanFwd)) {
      throw new Error('Địa chỉ email nhận bản sao dự phòng không hợp lệ');
    }
    nextBackupForward = cleanFwd;
    entries.push(['email_backup_forward_to', cleanFwd]);
  }

  if (nextInboundEmail !== undefined || nextBackupForward !== undefined) {
    const currentSettings = await getSettings(db, env);
    const effectiveInbound = (nextInboundEmail ?? currentSettings.inbound_email_address).trim().toLowerCase();
    const effectiveBackup = (nextBackupForward ?? currentSettings.email_backup_forward_to).trim().toLowerCase();
    if (effectiveInbound && effectiveBackup) {
      if (effectiveInbound === effectiveBackup) {
        throw new Error('Email dự phòng không được trùng với địa chỉ nhận biến động cố định (tránh lặp mail)');
      }
      if (effectiveInbound.startsWith('*@')) {
        const catchAllDomain = effectiveInbound.slice(2);
        if (catchAllDomain && effectiveBackup.endsWith(`@${catchAllDomain}`)) {
          throw new Error('Email dự phòng không được thuộc tên miền đang bật Catch-all (tránh lặp mail)');
        }
      }
    }
  }

  if (entries.length > 0) {
    await db.batch(
      entries.map(([k, v]) =>
        db
          .prepare(
            'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
          )
          .bind(k, v, now),
      ),
    );
    invalidateSettingsCache(db);
  }

  return getSettings(db, env);
}

/** Load Universal Notification Parser JSON config from settings (with 5s isolate cache). */
export async function getUniversalParserConfig(db: D1Database): Promise<UniversalParserConfig> {
  await ensureSchema(db);
  const dbKey = db as unknown as object;
  const cached = universalParserCache.get(dbKey);
  const nowMs = Date.now();
  if (cached && cached.expiresAt > nowMs) {
    return cached.value;
  }
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = 'universal_parser_config' LIMIT 1")
    .first<{ value?: string }>();
  const config = row?.value ? parseUniversalParserConfigJson(row.value) : { ...DEFAULT_UNIVERSAL_PARSER_CONFIG };
  universalParserCache.set(dbKey, { value: config, expiresAt: nowMs + CACHE_TTL_MS });
  return config;
}

/** Persist Universal Notification Parser JSON config into settings and refresh isolate cache. */
export async function saveUniversalParserConfig(
  db: D1Database,
  config: UniversalParserConfig,
): Promise<UniversalParserConfig> {
  await ensureSchema(db);
  const normalized = parseUniversalParserConfigJson(JSON.stringify(config));
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    )
    .bind('universal_parser_config', JSON.stringify(normalized), nowIso)
    .run();
  universalParserCache.set(db as unknown as object, {
    value: normalized,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
  return normalized;
}

export interface TransactionQueryFilters {
  page?: number;
  limit?: number;
  search?: string;
  bank_code?: string;
  type?: string;
  source?: string;
  webhook_status?: string;
  date_from?: string;
  date_to?: string;
  tag_id?: number;
  exclude_hidden?: boolean;
  report_visibility?: 'all' | 'visible' | 'hidden';
}

function vnDateStartUtcIso(ymd: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd.trim())) return null;
  const d = new Date(`${ymd.trim()}T00:00:00.000+07:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function vnDateEndUtcIso(ymd: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd.trim())) return null;
  const d = new Date(`${ymd.trim()}T23:59:59.999+07:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Extract safe FTS5 prefix-AND query tokens (length >= 2) or return null to fall back to LIKE. */
export function buildFtsMatchQuery(rawSearch: string): string | null {
  const trimmed = rawSearch.trim();
  if (trimmed.length <= 1) return null;
  // Short masked suffixes (e.g. ***1234, xxx8899, XX1234) need substring LIKE matching
  if (/^[xX*_-]+\d{2,6}$/.test(trimmed)) return null;
  const rawTokens = trimmed.match(/[\p{L}\p{N}_-]+/gu);
  if (!rawTokens || rawTokens.length === 0) return null;
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    const core = tok.replace(/[_-]+/g, '');
    if (core.length < 2) continue;
    const clean = tok.replace(/"/g, '');
    if (clean) tokens.push(`"${clean}"*`);
    if (tokens.length >= 10) break;
  }
  return tokens.length > 0 ? tokens.join(' AND ') : null;
}

export function buildTransactionWhere(
  filters: TransactionQueryFilters,
  useFts = false,
): { whereSql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filters.bank_code) {
    clauses.push('bank_code = ?');
    params.push(filters.bank_code.toUpperCase());
  }
  if (filters.type === 'credit' || filters.type === 'debit') {
    clauses.push('transaction_type = ?');
    params.push(filters.type);
  }
  if (filters.source) {
    clauses.push('source = ?');
    params.push(filters.source);
  }
  if (filters.webhook_status) {
    clauses.push('webhook_status = ?');
    params.push(filters.webhook_status);
  }
  if (filters.date_from) {
    const startIso = vnDateStartUtcIso(filters.date_from) || `${filters.date_from}T00:00:00.000Z`;
    clauses.push('transaction_date >= ?');
    params.push(startIso);
  }
  if (filters.date_to) {
    const endIso = vnDateEndUtcIso(filters.date_to) || `${filters.date_to}T23:59:59.999Z`;
    clauses.push('transaction_date <= ?');
    params.push(endIso);
  }
  if (filters.tag_id && Number.isInteger(Number(filters.tag_id)) && Number(filters.tag_id) > 0) {
    clauses.push('id IN (SELECT transaction_id FROM transaction_tag_links WHERE tag_id = ?)');
    params.push(Number(filters.tag_id));
  }
  if (filters.report_visibility === 'hidden') {
    clauses.push('COALESCE(exclude_from_report, 0) = 1');
  } else if (filters.report_visibility === 'visible' || filters.exclude_hidden) {
    clauses.push('COALESCE(exclude_from_report, 0) = 0');
  }
  if (filters.search?.trim()) {
    const rawSearch = filters.search.trim();
    const ftsQuery = useFts ? buildFtsMatchQuery(rawSearch) : null;
    if (ftsQuery) {
      clauses.push('id IN (SELECT rowid FROM transactions_fts WHERE transactions_fts MATCH ?)');
      params.push(ftsQuery);
    } else {
      const escaped = rawSearch.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const like = `%${escaped}%`;
      clauses.push(
        "(order_id LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR account_number LIKE ? ESCAPE '\\' OR reference_code LIKE ? ESCAPE '\\' OR sender_name LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like, like, like);
    }
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

export async function listTransactions(
  db: D1Database,
  filters: TransactionQueryFilters,
): Promise<{ data: TransactionRecord[]; total: number; page: number; limit: number }> {
  await ensureSchema(db);
  const page = Math.max(1, Number(filters.page || 1));
  const limit = Math.min(200, Math.max(1, Number(filters.limit || 30)));
  const offset = (page - 1) * limit;
  const { whereSql, params } = buildTransactionWhere(filters, ftsAvailableDbs.has(db as unknown as object));

  const countStmt =
    whereSql === ''
      ? db.prepare('SELECT total_count AS cnt FROM tx_global_stats WHERE id = 1')
      : db.prepare(`SELECT COUNT(*) AS cnt FROM transactions ${whereSql}`).bind(...params);

  const dataStmt = db
    .prepare(
      `SELECT ${TX_SUMMARY_COLUMNS} FROM transactions ${whereSql} ORDER BY transaction_date DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .bind(...params, limit, offset);

  const [countRes, dataRes] = await db.batch([countStmt, dataStmt]);
  const countRow = countRes.results[0] as { cnt?: number } | undefined;
  const rows = (dataRes.results as Record<string, unknown>[]).map(mapTransactionRow);
  await attachTagsToTransactions(db, rows);

  return {
    data: rows,
    total: Number(countRow?.cnt || 0),
    page,
    limit,
  };
}

export async function getTransactionDetail(db: D1Database, id: number): Promise<TransactionRecord | null> {
  await ensureSchema(db);
  const [txRes, delivRes] = await db.batch([
    db.prepare('SELECT * FROM transactions WHERE id = ?').bind(id),
    db.prepare('SELECT * FROM webhook_deliveries WHERE transaction_id = ? ORDER BY id DESC').bind(id),
  ]);
  const row = (txRes.results?.[0] as Record<string, unknown> | undefined) ?? null;
  if (!row) return null;
  const tx = mapTransactionRow(row);
  tx.deliveries = ((delivRes.results || []) as Record<string, unknown>[]).map(mapDeliveryRow);
  await attachTagsToTransactions(db, [tx]);
  const originDebt = await db
    .prepare(
      'SELECT id, direction, counterparty_name, title, status, principal_amount, paid_amount FROM debts WHERE linked_transaction_id = ? ORDER BY id DESC LIMIT 1',
    )
    .bind(id)
    .first<Record<string, unknown>>();
  if (originDebt) {
    tx.linked_debt = {
      id: Number(originDebt.id),
      direction: originDebt.direction === 'borrow' ? 'borrow' : 'lend',
      counterparty_name: String(originDebt.counterparty_name || ''),
      title: String(originDebt.title || ''),
      status: String(originDebt.status || 'open') as DebtStatus,
      remaining_amount: Math.max(0, Number(originDebt.principal_amount || 0) - Number(originDebt.paid_amount || 0)),
      link_role: 'origin',
    };
  } else {
    const payDebt = await db
      .prepare(
        `SELECT d.id, d.direction, d.counterparty_name, d.title, d.status, d.principal_amount, d.paid_amount
         FROM debt_payments p
         JOIN debts d ON d.id = p.debt_id
         WHERE p.linked_transaction_id = ?
         ORDER BY p.id DESC LIMIT 1`,
      )
      .bind(id)
      .first<Record<string, unknown>>();
    if (payDebt) {
      tx.linked_debt = {
        id: Number(payDebt.id),
        direction: payDebt.direction === 'borrow' ? 'borrow' : 'lend',
        counterparty_name: String(payDebt.counterparty_name || ''),
        title: String(payDebt.title || ''),
        status: String(payDebt.status || 'open') as DebtStatus,
        remaining_amount: Math.max(0, Number(payDebt.principal_amount || 0) - Number(payDebt.paid_amount || 0)),
        link_role: 'payment',
      };
    } else {
      tx.linked_debt = null;
    }
  }
  return tx;
}

const ALLOWED_TAG_COLORS = new Set([
  '#2563eb', '#059669', '#d97706', '#dc2626', '#7c3aed', '#db2777', '#0891b2', '#475569',
]);

async function attachTagsToTransactions(db: D1Database, txs: TransactionRecord[]): Promise<void> {
  if (txs.length === 0) return;
  const ids = txs.map((t) => t.id);
  const map = new Map<number, TransactionTagRecord[]>();
  for (const t of txs) {
    t.tags = [];
    map.set(t.id, t.tags);
  }
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT tl.transaction_id, tg.id, tg.name, tg.color, tg.created_at
         FROM transaction_tag_links tl
         JOIN transaction_tags tg ON tg.id = tl.tag_id
         WHERE tl.transaction_id IN (${placeholders})
         ORDER BY tg.name ASC`,
      )
      .bind(...chunk)
      .all<Record<string, unknown>>();
    for (const r of results) {
      const list = map.get(Number(r.transaction_id));
      if (list) {
        list.push({
          id: Number(r.id),
          name: String(r.name || ''),
          color: String(r.color || '#2563eb'),
          created_at: String(r.created_at || ''),
        });
      }
    }
  }
}

export async function listTransactionTags(db: D1Database): Promise<TransactionTagRecord[]> {
  await ensureSchema(db);
  const { results } = await db
    .prepare(
      `SELECT tg.id, tg.name, tg.color, tg.created_at, COUNT(tl.transaction_id) AS tx_count
       FROM transaction_tags tg
       LEFT JOIN transaction_tag_links tl ON tl.tag_id = tg.id
       GROUP BY tg.id
       ORDER BY tg.name ASC`,
    )
    .all<Record<string, unknown>>();
  return results.map((r) => ({
    id: Number(r.id),
    name: String(r.name || ''),
    color: String(r.color || '#2563eb'),
    count: Number(r.tx_count || 0),
    created_at: String(r.created_at || ''),
  }));
}

export async function createTransactionTag(
  db: D1Database,
  input: { name: string; color?: string },
): Promise<TransactionTagRecord> {
  await ensureSchema(db);
  const name = String(input.name || '').replace(/\s+/g, ' ').trim();
  if (!name) throw new TransactionValidationError('Tên thẻ không được để trống');
  if (name.length > 40) throw new TransactionValidationError('Tên thẻ tối đa 40 ký tự');
  const rawColor = String(input.color || '#2563eb').trim().toLowerCase();
  const color = /^#[0-9a-f]{6}$/.test(rawColor) ? rawColor : ALLOWED_TAG_COLORS.has(rawColor) ? rawColor : '#2563eb';
  const existing = await db
    .prepare('SELECT id, name, color, created_at FROM transaction_tags WHERE name = ? LIMIT 1')
    .bind(name)
    .first<Record<string, unknown>>();
  if (existing) {
    return {
      id: Number(existing.id),
      name: String(existing.name),
      color: String(existing.color),
      created_at: String(existing.created_at),
    };
  }
  const nowIso = new Date().toISOString();
  const res = await db
    .prepare('INSERT INTO transaction_tags (name, color, created_at) VALUES (?, ?, ?)')
    .bind(name, color, nowIso)
    .run();
  return {
    id: Number(res.meta.last_row_id),
    name,
    color,
    count: 0,
    created_at: nowIso,
  };
}

export async function deleteTransactionTag(db: D1Database, tagId: number): Promise<boolean> {
  await ensureSchema(db);
  await db.prepare('DELETE FROM transaction_tag_links WHERE tag_id = ?').bind(tagId).run();
  const res = await db.prepare('DELETE FROM transaction_tags WHERE id = ?').bind(tagId).run();
  return Number(res.meta.changes || 0) > 0;
}

export async function setTransactionTags(db: D1Database, txId: number, tagIds: number[]): Promise<TransactionTagRecord[]> {
  await ensureSchema(db);
  const cleanTagIds = Array.from(
    new Set(tagIds.map((v) => Math.floor(Number(v))).filter((v) => Number.isInteger(v) && v > 0)),
  ).slice(0, 30);
  const statements: D1PreparedStatement[] = [
    db.prepare('DELETE FROM transaction_tag_links WHERE transaction_id = ?').bind(txId),
  ];
  const nowIso = new Date().toISOString();
  for (const tagId of cleanTagIds) {
    statements.push(
      db
        .prepare('INSERT OR IGNORE INTO transaction_tag_links (transaction_id, tag_id, created_at) VALUES (?, ?, ?)')
        .bind(txId, tagId, nowIso),
    );
  }
  await db.batch(statements);
  const detail = await getTransactionDetail(db, txId);
  return detail?.tags || [];
}

export async function bulkTagTransactions(
  db: D1Database,
  txIds: number[],
  tagId: number,
  action: 'add' | 'remove' = 'add',
): Promise<number> {
  await ensureSchema(db);
  const cleanTxIds = Array.from(
    new Set(txIds.map((v) => Math.floor(Number(v))).filter((v) => Number.isInteger(v) && v > 0)),
  ).slice(0, 200);
  if (cleanTxIds.length === 0 || !Number.isInteger(tagId) || tagId <= 0) return 0;
  const nowIso = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];
  if (action === 'remove') {
    for (let i = 0; i < cleanTxIds.length; i += 90) {
      const chunk = cleanTxIds.slice(i, i + 90);
      const placeholders = chunk.map(() => '?').join(', ');
      statements.push(
        db
          .prepare(`DELETE FROM transaction_tag_links WHERE tag_id = ? AND transaction_id IN (${placeholders})`)
          .bind(tagId, ...chunk),
      );
    }
  } else {
    for (const txId of cleanTxIds) {
      statements.push(
        db
          .prepare('INSERT OR IGNORE INTO transaction_tag_links (transaction_id, tag_id, created_at) VALUES (?, ?, ?)')
          .bind(txId, tagId, nowIso),
      );
    }
  }
  await db.batch(statements);
  return cleanTxIds.length;
}

export class TransactionValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransactionValidationError';
  }
}

function normalizeNullableStringPatch(
  raw: unknown,
  existingVal: string | null,
  maxLen: number,
  uppercase = false,
): string | null {
  if (raw === undefined) return existingVal;
  if (raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const bounded = trimmed.slice(0, maxLen);
  return uppercase ? bounded.toUpperCase() : bounded;
}

function normalizeTransactionDatePatch(raw: unknown, existingIso: string): string {
  if (raw === undefined) return existingIso;
  const s = String(raw ?? '').trim();
  if (!s) throw new TransactionValidationError('Thời gian giao dịch không hợp lệ');
  let normalized = s;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) {
    normalized = `${s}:00+07:00`;
  } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/.test(s)) {
    normalized = `${s.replace(' ', 'T')}+07:00`;
  }
  if (!Number.isFinite(Date.parse(normalized))) {
    throw new TransactionValidationError('Thời gian giao dịch không hợp lệ');
  }
  return normalized;
}

export interface CreateManualTransactionInput {
  transaction_type: 'credit' | 'debit';
  amount: number;
  bank_code?: string;
  bank_name?: string;
  account_number?: string | null;
  description?: string;
  transaction_date?: string;
  sender_name?: string | null;
  exclude_from_report?: boolean;
}

export async function createManualTransaction(
  db: D1Database,
  input: CreateManualTransactionInput,
): Promise<TransactionRecord> {
  await ensureSchema(db);
  const amount = Math.round(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Số tiền phải là số dương lớn hơn 0');
  }
  const direction: 'credit' | 'debit' = input.transaction_type === 'credit' ? 'credit' : 'debit';
  const rawCode = String(input.bank_code || 'CASH').trim().toUpperCase() || 'CASH';
  const bankInfo = rawCode === 'CASH' ? null : findBank(rawCode);
  const bankCode = bankInfo?.code || rawCode;
  let bankName = String(input.bank_name || '').trim() || (bankCode === 'CASH' ? 'Tiền mặt / Ghi tay' : bankInfo?.shortName || bankCode);
  let accountNumber = input.account_number ? normalizeAccountNumber(input.account_number) : null;

  if (bankCode !== 'CASH') {
    const saved = await listBankAccounts(db);
    const matched = matchSavedBankAccount(bankCode, accountNumber, saved);
    if (matched) {
      accountNumber = normalizeAccountNumber(matched.account_number);
      if (!input.bank_name?.trim()) bankName = matched.bank_name;
    }
  }

  const nowIso = new Date().toISOString();
  const txDateIso = (() => {
    if (input.transaction_date?.trim()) {
      const parsedMs = Date.parse(input.transaction_date.trim());
      if (Number.isFinite(parsedMs)) return new Date(parsedMs).toISOString();
    }
    return nowIso;
  })();

  const description = String(input.description || '').trim().slice(0, 300) || (direction === 'credit' ? 'Thu tiền thủ công' : 'Chi tiền thủ công');
  const senderName = input.sender_name ? String(input.sender_name).trim().slice(0, 120) : null;
  const excludeFlag = input.exclude_from_report ? 1 : 0;

  const ins = await db
    .prepare(
      `INSERT INTO transactions (
        order_id, reference_code, amount, bank_code, bank_name, account_number,
        sender_name, transaction_type, transaction_date, description, balance_after,
        source, webhook_status, exclude_from_report, raw_data, created_at
      ) VALUES (NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'manual', 'no_endpoint', ?, ?, ?)`,
    )
    .bind(
      amount,
      bankCode,
      bankName,
      accountNumber,
      senderName,
      direction,
      txDateIso,
      description,
      excludeFlag,
      JSON.stringify({ source: 'manual', bank_code: bankCode, account_number: accountNumber }),
      nowIso,
    )
    .run();

  const txId = Number(ins.meta.last_row_id);
  invalidateTransactionCaches(db);
  const detail = await getTransactionDetail(db, txId);
  if (!detail) throw new Error('Không thể đọc lại giao dịch vừa tạo');
  return detail;
}

export async function updateTransaction(
  db: D1Database,
  id: number,
  patch: Record<string, unknown>,
): Promise<{
  transaction: TransactionRecord;
  updated_payment_links: PaymentLinkRecord[];
  core_changed: boolean;
} | null> {
  await ensureSchema(db);
  const existing = await getTransactionDetail(db, id);
  if (!existing) return null;

  let nextAmount = existing.amount;
  if (patch.amount !== undefined) {
    const n = Number(patch.amount);
    const rounded = Math.round(n);
    if (!Number.isFinite(n) || rounded <= 0 || rounded > 1_000_000_000_000) {
      throw new TransactionValidationError('Số tiền giao dịch phải là số nguyên lớn hơn 0');
    }
    nextAmount = rounded;
  }

  let nextType: TransactionDirection = existing.transaction_type;
  if (patch.transaction_type !== undefined) {
    const rawType = String(patch.transaction_type ?? '').trim().toLowerCase();
    if (rawType !== 'credit' && rawType !== 'debit') {
      throw new TransactionValidationError('Loại giao dịch không hợp lệ');
    }
    nextType = rawType;
  }

  let nextBankCode = existing.bank_code;
  if (patch.bank_code !== undefined) {
    const code = String(patch.bank_code ?? '').trim().toUpperCase().slice(0, 24);
    if (!code) {
      throw new TransactionValidationError('Mã ngân hàng không được để trống');
    }
    nextBankCode = code;
  }

  let nextBankName = existing.bank_name;
  if (patch.bank_name !== undefined && String(patch.bank_name ?? '').trim()) {
    nextBankName = String(patch.bank_name).trim().slice(0, 80);
  } else if (nextBankCode !== existing.bank_code) {
    nextBankName = findBank(nextBankCode)?.shortName || nextBankCode;
  }

  const nextAccount = normalizeNullableStringPatch(patch.account_number, existing.account_number, 40);
  const nextOrderId = normalizeNullableStringPatch(patch.order_id, existing.order_id, 64, true);
  const nextRef = normalizeNullableStringPatch(patch.reference_code, existing.reference_code, 80);
  const nextSender = normalizeNullableStringPatch(patch.sender_name, existing.sender_name, 120);
  const nextDescription = normalizeNullableStringPatch(patch.description, existing.description, 500);

  let nextBalance = existing.balance_after;
  if (patch.balance_after !== undefined) {
    if (patch.balance_after === null || patch.balance_after === '') {
      nextBalance = null;
    } else {
      const nb = Number(patch.balance_after);
      const roundedBal = Math.round(nb);
      if (!Number.isFinite(nb) || roundedBal < 0 || roundedBal > 10_000_000_000_000) {
        throw new TransactionValidationError('Số dư sau giao dịch không hợp lệ');
      }
      nextBalance = roundedBal;
    }
  }

  const nextDate = normalizeTransactionDatePatch(patch.transaction_date, existing.transaction_date);
  const nextExcludeFromReport =
    patch.exclude_from_report !== undefined
      ? Boolean(patch.exclude_from_report)
      : Boolean(existing.exclude_from_report);

  const coreChanged =
    nextAmount !== existing.amount ||
    nextType !== existing.transaction_type ||
    nextBankCode !== existing.bank_code ||
    nextBankName !== existing.bank_name ||
    nextAccount !== existing.account_number ||
    nextOrderId !== existing.order_id ||
    nextRef !== existing.reference_code ||
    nextSender !== existing.sender_name ||
    nextDescription !== existing.description ||
    nextBalance !== existing.balance_after ||
    nextDate !== existing.transaction_date;

  await db
    .prepare(
      `UPDATE transactions
       SET amount = ?, transaction_type = ?, bank_code = ?, bank_name = ?, account_number = ?,
           order_id = ?, reference_code = ?, sender_name = ?, description = ?, balance_after = ?, transaction_date = ?,
           exclude_from_report = ?
       WHERE id = ?`,
    )
    .bind(
      nextAmount,
      nextType,
      nextBankCode,
      nextBankName,
      nextAccount,
      nextOrderId,
      nextRef,
      nextSender,
      nextDescription,
      nextBalance,
      nextDate,
      nextExcludeFromReport ? 1 : 0,
      id,
    )
    .run();

  const updatedLinks: PaymentLinkRecord[] = [];
  const nextTx: TransactionRecord = {
    ...existing,
    amount: nextAmount,
    transaction_type: nextType,
    bank_code: nextBankCode,
    bank_name: nextBankName,
    account_number: nextAccount,
    order_id: nextOrderId,
    reference_code: nextRef,
    sender_name: nextSender,
    description: nextDescription,
    balance_after: nextBalance,
    transaction_date: nextDate,
    exclude_from_report: nextExcludeFromReport,
  };

  const prevLinkRow = await db
    .prepare("SELECT * FROM payment_links WHERE matched_tx_id = ? AND status != 'cancelled' LIMIT 1")
    .bind(id)
    .first<Record<string, unknown>>();
  const nowIso = new Date().toISOString();

  if (prevLinkRow) {
    const prevLink = mapPaymentLinkRow(prevLinkRow);
    const oldContrib = existing.transaction_type === 'credit' ? Math.max(0, existing.amount) : 0;
    const stillMatches =
      nextTx.transaction_type === 'credit' &&
      (!nextTx.order_id || nextTx.order_id.toUpperCase() === prevLink.order_code.toUpperCase());
    const nextPaid = Math.max(0, prevLink.paid_amount - oldContrib + (stillMatches ? nextTx.amount : 0));

    let nextStatus: PaymentLinkStatus;
    if (nextPaid <= 0) {
      nextStatus = prevLink.expires_at && prevLink.expires_at <= nowIso ? 'expired' : 'pending';
    } else if (prevLink.expected_amount <= 0) {
      nextStatus = 'paid';
    } else if (nextPaid < prevLink.expected_amount) {
      nextStatus = 'underpaid';
    } else if (nextPaid > prevLink.expected_amount) {
      nextStatus = 'overpaid';
    } else {
      nextStatus = 'paid';
    }

    const isFullyPaid =
      prevLink.expected_amount <= 0 ? nextPaid > 0 : nextPaid >= prevLink.expected_amount;
    const nextMatchedTxId =
      nextPaid <= 0
        ? null
        : stillMatches
          ? id
          : prevLink.matched_tx_id === id
            ? null
            : prevLink.matched_tx_id;
    const nextPaidAt = nextPaid <= 0 ? null : isFullyPaid ? prevLink.paid_at || nowIso : prevLink.paid_at;

    await db
      .prepare(
        `UPDATE payment_links
         SET paid_amount = ?, status = ?, matched_tx_id = ?, paid_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(nextPaid, nextStatus, nextMatchedTxId, nextPaidAt, nowIso, prevLink.id)
      .run();

    const refreshedPrevLink = await db
      .prepare('SELECT * FROM payment_links WHERE id = ?')
      .bind(prevLink.id)
      .first<Record<string, unknown>>();
    if (refreshedPrevLink) {
      updatedLinks.push(mapPaymentLinkRow(refreshedPrevLink));
    }

    if (!stillMatches && nextTx.transaction_type === 'credit') {
      const newlyMatched = await reconcilePaymentLinkForTransaction(db, nextTx);
      if (newlyMatched) updatedLinks.push(newlyMatched);
    }
  } else if (nextTx.transaction_type === 'credit') {
    const newlyMatched = await reconcilePaymentLinkForTransaction(db, nextTx);
    if (newlyMatched) updatedLinks.push(newlyMatched);
  }

  if (Array.isArray(patch.tag_ids)) {
    await setTransactionTags(db, id, patch.tag_ids as number[]);
  }
  invalidateTransactionCaches(db);
  const updatedDetail = await getTransactionDetail(db, id);
  return {
    transaction: updatedDetail ?? nextTx,
    updated_payment_links: updatedLinks,
    core_changed: coreChanged,
  };
}

export async function exportTransactionsCsv(db: D1Database, filters: TransactionQueryFilters): Promise<string> {
  await ensureSchema(db);
  const { whereSql, params } = buildTransactionWhere(filters, ftsAvailableDbs.has(db as unknown as object));
  const { results } = await db
    .prepare(`SELECT ${TX_SUMMARY_COLUMNS} FROM transactions ${whereSql} ORDER BY transaction_date DESC, id DESC LIMIT 5000`)
    .bind(...params)
    .all<Record<string, unknown>>();

  const escapeCsv = (val: unknown) => {
    if (val === null || val === undefined) return '';
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
    let str = String(val);
    // Neutralize spreadsheet formula execution (=, +, -, @, leading whitespace/tab/CR/LF) when opened in Excel / Calc
    if (/^[\t\r\n ]*[=+\-@]/.test(str) || /^[\t\r\n]/.test(str)) {
      str = `'${str}`;
    }
    if (/[",\r\n]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
    return str;
  };

  const headers = [
    'ID',
    'Thời gian',
    'Ngân hàng',
    'Số tài khoản',
    'Loại',
    'Số tiền (VND)',
    'Mã đơn',
    'Mã tham chiếu',
    'Người gửi',
    'Nội dung',
    'Nguồn',
    'Trạng thái Webhook',
    'Ẩn báo cáo',
  ];

  const lines = [headers.join(',')];
  for (const r of results) {
    const tx = mapTransactionRow(r);
    lines.push(
      [
        tx.id,
        tx.transaction_date,
        tx.bank_code,
        tx.account_number || '',
        tx.transaction_type,
        tx.amount,
        tx.order_id || '',
        tx.reference_code || '',
        tx.sender_name || '',
        tx.description || '',
        tx.source,
        tx.webhook_status,
        tx.exclude_from_report ? 'Có' : 'Không',
      ]
        .map(escapeCsv)
        .join(','),
    );
  }
  return `\uFEFF${lines.join('\r\n')}`;
}

function getVietnamDateString(date: Date): string {
  const vn = new Date(date.getTime() + 7 * 3600 * 1000);
  return vn.toISOString().slice(0, 10);
}

function parseAliasesColumn(raw: unknown): string[] {
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const arr = JSON.parse(raw) as unknown;
      if (Array.isArray(arr)) return parseAccountAliases(arr.map((x) => String(x ?? '')));
    } catch {
      // fall through
    }
  }
  return parseAccountAliases(typeof raw === 'string' ? raw : '');
}

function mapBankAccountRow(r: Record<string, unknown>): BankAccountRecord {
  return {
    id: Number(r.id),
    bank_code: String(r.bank_code),
    bank_bin: String(r.bank_bin),
    bank_name: String(r.bank_name),
    account_number: normalizeAccountNumber(r.account_number as string | null | undefined),
    account_holder: String(r.account_holder),
    default_prefix: String(r.default_prefix || 'DH'),
    aliases: parseAliasesColumn(r.aliases_json),
    is_default: Boolean(Number(r.is_default)),
    created_at: String(r.created_at || ''),
  };
}

function resolveAccountSummaryEntry(
  accSummaryMap: Map<string, AccountBalanceSummary>,
  rawBankCode: string,
  rawAccountNumber: string | null | undefined,
  fallbackBankName?: string | null,
  savedAccounts?: BankAccountRecord[],
): { key: string; entry: AccountBalanceSummary } {
  const code = String(rawBankCode || 'OTHER').toUpperCase();
  const rawAcc = normalizeAccountNumber(rawAccountNumber);

  let targetKey: string | undefined;
  if (savedAccounts && savedAccounts.length > 0) {
    const matched = matchSavedBankAccount(code, rawAcc, savedAccounts);
    if (matched) {
      const candidateKey = `${matched.bank_code.toUpperCase()}::${normalizeAccountNumber(matched.account_number)}`;
      if (accSummaryMap.has(candidateKey)) {
        targetKey = candidateKey;
      }
    }
  }

  if (!targetKey && rawAcc) {
    const exactKey = `${code}::${rawAcc}`;
    if (accSummaryMap.has(exactKey)) {
      targetKey = exactKey;
    } else {
      const maskedSuffix = rawAcc.match(/^[xX*]+(\d{2,})$/)?.[1];
      if (maskedSuffix) {
        for (const [k, item] of accSummaryMap.entries()) {
          if (item.bank_code.toUpperCase() === code && normalizeAccountNumber(item.account_number).endsWith(maskedSuffix)) {
            targetKey = k;
            break;
          }
        }
      }
    }
  }

  if (!targetKey) {
    targetKey = `${code}::${rawAcc || 'DEFAULT'}`;
    if (!accSummaryMap.has(targetKey)) {
      accSummaryMap.set(targetKey, {
        bank_code: code,
        bank_name: fallbackBankName?.trim() || findBank(code)?.shortName || code,
        account_number: rawAcc || 'Chưa rõ STK',
        account_holder: null,
        latest_balance: null,
        today_credit: 0,
        today_debit: 0,
        today_count: 0,
        last_tx_at: null,
      });
    }
  }

  return { key: targetKey, entry: accSummaryMap.get(targetKey)! };
}

export async function getDashboardSummary(db: D1Database): Promise<DashboardSummary> {
  await ensureSchema(db);
  const dbKey = db as unknown as object;
  const nowMs = Date.now();
  const cachedDash = dashboardCache.get(dbKey);
  if (cachedDash && cachedDash.expiresAt > nowMs) {
    return cachedDash.value;
  }
  const now = new Date(nowMs);
  const todayVn = getVietnamDateString(now);
  const sevenDaysAgo = new Date(now.getTime() - 6 * 24 * 3600 * 1000);
  const sevenDaysYmd = getVietnamDateString(sevenDaysAgo);
  const sevenDaysStartIso = vnDateStartUtcIso(sevenDaysYmd) || `${sevenDaysYmd}T00:00:00.000Z`;

  const [
    statsRes,
    activeWhRes,
    recentRes,
    weekAggRes,
    confirmationRes,
    savedAccountsRes,
    lastTxRes,
    rankedBalRes,
  ] = await db.batch([
    db.prepare('SELECT total_count, wh_success_count, wh_failed_count FROM tx_global_stats WHERE id = 1'),
    db.prepare('SELECT COUNT(*) AS cnt FROM webhooks WHERE is_active = 1'),
    db.prepare(`SELECT ${TX_SUMMARY_COLUMNS} FROM transactions ORDER BY transaction_date DESC, id DESC LIMIT 10`),
    db
      .prepare(
        `SELECT
          substr(datetime(transaction_date, '+7 hours'), 1, 10) AS vn_day,
          transaction_type,
          bank_code,
          COALESCE(account_number, '') AS acc_num,
          SUM(amount) AS total_amt,
          COUNT(*) AS tx_cnt
         FROM transactions
         WHERE transaction_date >= ?
           AND COALESCE(exclude_from_report, 0) = 0
         GROUP BY vn_day, transaction_type, bank_code, acc_num`,
      )
      .bind(sevenDaysStartIso),
    db.prepare(
      `SELECT id, channel, external_event_id, status, sender, recipient, subject, preview, payload_json, error_message, transaction_id, received_at, processed_at
       FROM inbound_events
       WHERE status = 'forward_confirmation'
       ORDER BY id DESC LIMIT 5`,
    ),
    db.prepare('SELECT * FROM bank_accounts ORDER BY is_default DESC, id ASC'),
    db.prepare(
      'SELECT bank_code, account_number, MAX(transaction_date) AS last_tx_at FROM transactions GROUP BY bank_code, account_number',
    ),
    db.prepare(
      `WITH ranked_bal AS (
        SELECT bank_code, account_number, bank_name, balance_after, transaction_date,
          ROW_NUMBER() OVER (PARTITION BY bank_code, account_number ORDER BY transaction_date DESC, id DESC) AS rn
        FROM transactions
        WHERE balance_after IS NOT NULL
      )
      SELECT bank_code, account_number, bank_name, balance_after, transaction_date
      FROM ranked_bal
      WHERE rn = 1`,
    ),
  ]);

  const totalRow = statsRes.results[0] as
    | { total_count?: number; wh_success_count?: number; wh_failed_count?: number }
    | undefined;
  const activeWhRow = activeWhRes.results[0] as { cnt?: number } | undefined;
  const savedAccounts = (savedAccountsRes.results as Record<string, unknown>[]).map(mapBankAccountRow);
  const recentTxs = (recentRes.results as Record<string, unknown>[]).map(mapTransactionRow);

  const seriesMap = new Map<string, { date: string; credit: number; debit: number; count: number }>();
  for (let i = 6; i >= 0; i--) {
    const d = getVietnamDateString(new Date(now.getTime() - i * 24 * 3600 * 1000));
    seriesMap.set(d, { date: d, credit: 0, debit: 0, count: 0 });
  }

  const accSummaryMap = new Map<string, AccountBalanceSummary>();
  for (const acc of savedAccounts) {
    const cleanAcc = normalizeAccountNumber(acc.account_number);
    const key = `${acc.bank_code.toUpperCase()}::${cleanAcc}`;
    accSummaryMap.set(key, {
      bank_code: acc.bank_code,
      bank_name: acc.bank_name,
      account_number: cleanAcc,
      account_holder: acc.account_holder,
      latest_balance: null,
      today_credit: 0,
      today_debit: 0,
      today_count: 0,
      last_tx_at: null,
    });
  }

  // Fallback bank_name lookup from recent transactions
  const recentBankNameByCode = new Map<string, string>();
  for (const tx of recentTxs) {
    const code = tx.bank_code.toUpperCase();
    if (!recentBankNameByCode.has(code) && tx.bank_name) {
      recentBankNameByCode.set(code, tx.bank_name);
    }
  }

  for (const r of lastTxRes.results as Array<{ bank_code: string; account_number: string | null; last_tx_at: string }>) {
    const code = String(r.bank_code || 'OTHER').toUpperCase();
    const { entry } = resolveAccountSummaryEntry(
      accSummaryMap,
      code,
      r.account_number,
      recentBankNameByCode.get(code),
      savedAccounts,
    );
    if (!entry.last_tx_at || (r.last_tx_at && r.last_tx_at > entry.last_tx_at)) {
      entry.last_tx_at = r.last_tx_at;
    }
  }

  const latestBalanceDates = new Map<string, string>();
  for (const r of rankedBalRes.results as Array<{
    bank_code: string;
    account_number: string | null;
    bank_name: string | null;
    balance_after: number | null;
    transaction_date: string;
  }>) {
    if (r.balance_after === null || r.balance_after === undefined) continue;
    const { key, entry } = resolveAccountSummaryEntry(accSummaryMap, r.bank_code, r.account_number, r.bank_name, savedAccounts);
    const prevBalDate = latestBalanceDates.get(key);
    if (!prevBalDate || r.transaction_date > prevBalDate) {
      latestBalanceDates.set(key, r.transaction_date);
      entry.latest_balance = Number(r.balance_after);
    }
  }

  let todayCredit = 0;
  let todayDebit = 0;
  let todayCount = 0;

  for (const r of weekAggRes.results as Array<{
    vn_day: string;
    transaction_type: string;
    bank_code: string;
    acc_num: string;
    total_amt: number;
    tx_cnt: number;
  }>) {
    const amt = Number(r.total_amt || 0);
    const cnt = Number(r.tx_cnt || 0);
    const bucket = seriesMap.get(r.vn_day);
    if (bucket) {
      if (r.transaction_type === 'debit') bucket.debit += amt;
      else bucket.credit += amt;
      bucket.count += cnt;
    }
    if (r.vn_day === todayVn) {
      if (r.transaction_type === 'debit') todayDebit += amt;
      else todayCredit += amt;
      todayCount += cnt;

      const code = String(r.bank_code || 'OTHER').toUpperCase();
      const { entry } = resolveAccountSummaryEntry(
        accSummaryMap,
        code,
        r.acc_num,
        recentBankNameByCode.get(code),
        savedAccounts,
      );
      if (r.transaction_type === 'debit') entry.today_debit += amt;
      else entry.today_credit += amt;
      entry.today_count += cnt;
    }
  }

  const whOk = Number(totalRow?.wh_success_count || 0);
  const whFail = Number(totalRow?.wh_failed_count || 0);
  const whDenom = whOk + whFail;
  const successRate = whDenom > 0 ? Math.round((whOk / whDenom) * 100) : 100;

  const summary: DashboardSummary = {
    today_credit: todayCredit,
    today_debit: todayDebit,
    today_count: todayCount,
    total_count: Number(totalRow?.total_count || 0),
    webhook_success_count: whOk,
    webhook_failed_count: whFail,
    webhook_success_rate: successRate,
    active_webhooks_count: Number(activeWhRow?.cnt || 0),
    daily_series: Array.from(seriesMap.values()),
    pending_confirmations: (confirmationRes.results as Record<string, unknown>[]).map((r) => mapInboundRow(r, true)),
    recent_transactions: recentTxs,
    account_summaries: Array.from(accSummaryMap.values()),
  };
  dashboardCache.set(dbKey, { value: summary, expiresAt: nowMs + CACHE_TTL_MS });
  return summary;
}

export async function listWebhooks(db: D1Database, onlyActive = false): Promise<WebhookRule[]> {
  await ensureSchema(db);
  const sql = onlyActive
    ? 'SELECT * FROM webhooks WHERE is_active = 1 ORDER BY id ASC'
    : 'SELECT * FROM webhooks ORDER BY id DESC';
  const { results } = await db.prepare(sql).all<Record<string, unknown>>();
  return results.map(mapWebhookRow);
}

export async function getWebhookById(db: D1Database, id: number): Promise<WebhookRule | null> {
  await ensureSchema(db);
  const row = await db.prepare('SELECT * FROM webhooks WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return row ? mapWebhookRow(row) : null;
}

const VALID_PAYLOAD_FORMATS = new Set(['sepay', 'standard', 'custom']);
const VALID_AUTH_TYPES = new Set(['hmac', 'api_key', 'bearer', 'none']);
const VALID_FILTER_TYPES = new Set(['credit', 'debit', 'both']);

function sanitizeStringArray(val: unknown, fieldName: string): string[] {
  if (val === undefined || val === null) return [];
  if (!Array.isArray(val)) throw new Error(`Trường ${fieldName} phải là một mảng chuỗi`);
  return val.map((s) => String(s).trim().toUpperCase()).filter(Boolean);
}

export async function createWebhook(db: D1Database, input: Partial<WebhookRule>): Promise<WebhookRule> {
  await ensureSchema(db);
  const now = new Date().toISOString();
  const payloadFormat = input.payload_format || 'sepay';
  const authType = input.auth_type || 'hmac';
  const filterType = input.filter_type || 'credit';
  if (!VALID_PAYLOAD_FORMATS.has(payloadFormat)) throw new Error('Định dạng payload_format không hợp lệ');
  if (!VALID_AUTH_TYPES.has(authType)) throw new Error('Loại xác thực auth_type không hợp lệ');
  if (!VALID_FILTER_TYPES.has(filterType)) throw new Error('Loại lọc filter_type không hợp lệ');
  const filterBanks = sanitizeStringArray(input.filter_banks, 'filter_banks');
  const codePrefixes = sanitizeStringArray(input.code_prefixes, 'code_prefixes');
  const rawMinAmt = Number(input.min_amount || 0);
  const minAmount = Number.isFinite(rawMinAmt) ? Math.max(0, rawMinAmt) : 0;

  const res = await db
    .prepare(
      `INSERT INTO webhooks (
        name, url, http_method, payload_format, auth_type, secret_key, api_key,
        extra_headers, custom_template, filter_type, filter_banks, filter_account,
        code_prefixes, only_with_code, min_amount, require_sepay_ack, is_active,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      String(input.name || 'Webhook').trim(),
      String(input.url || '').trim(),
      String(input.http_method || 'POST').toUpperCase(),
      payloadFormat,
      authType,
      input.secret_key ?? null,
      input.api_key ?? null,
      input.extra_headers ?? null,
      input.custom_template ?? null,
      filterType,
      JSON.stringify(filterBanks),
      typeof input.filter_account === 'string' ? input.filter_account.trim() || null : null,
      JSON.stringify(codePrefixes),
      input.only_with_code ? 1 : 0,
      minAmount,
      input.require_sepay_ack ? 1 : 0,
      input.is_active === undefined ? 1 : input.is_active ? 1 : 0,
      now,
      now,
    )
    .run();
  const created = await getWebhookById(db, Number(res.meta.last_row_id));
  if (!created) throw new Error('Không thể tạo webhook');
  return created;
}

export async function updateWebhook(
  db: D1Database,
  id: number,
  patch: Partial<WebhookRule>,
  allowLocal = false,
): Promise<WebhookRule | null> {
  const existing = await getWebhookById(db, id);
  if (!existing) return null;

  const cleanPatchSecret =
    patch.secret_key !== undefined &&
    (patch.secret_key === null || !isMaskedSecretPlaceholder(String(patch.secret_key)))
      ? patch.secret_key
      : undefined;
  const cleanPatchApiKey =
    patch.api_key !== undefined &&
    (patch.api_key === null || !isMaskedSecretPlaceholder(String(patch.api_key)))
      ? patch.api_key
      : undefined;

  const merged = {
    ...existing,
    ...patch,
    secret_key: cleanPatchSecret !== undefined ? cleanPatchSecret : existing.secret_key,
    api_key: cleanPatchApiKey !== undefined ? cleanPatchApiKey : existing.api_key,
  };
  if (!VALID_PAYLOAD_FORMATS.has(merged.payload_format)) throw new Error('Định dạng payload_format không hợp lệ');
  if (!VALID_AUTH_TYPES.has(merged.auth_type)) throw new Error('Loại xác thực auth_type không hợp lệ');
  if (!VALID_FILTER_TYPES.has(merged.filter_type)) throw new Error('Loại lọc filter_type không hợp lệ');
  const filterBanks = sanitizeStringArray(merged.filter_banks, 'filter_banks');
  const codePrefixes = sanitizeStringArray(merged.code_prefixes, 'code_prefixes');
  const rawMinAmt = Number(merged.min_amount || 0);
  const minAmount = Number.isFinite(rawMinAmt) ? Math.max(0, rawMinAmt) : 0;

  if (patch.url !== undefined) {
    const newOrigin = assertAllowedWebhookUrl(String(merged.url || '').trim(), allowLocal).origin.toLowerCase();
    let oldOrigin: string | null = null;
    try {
      oldOrigin = assertAllowedWebhookUrl(String(existing.url || '').trim(), allowLocal).origin.toLowerCase();
    } catch {
      oldOrigin = null;
    }
    if (oldOrigin !== newOrigin) {
      const carriesApiKey =
        Boolean(existing.api_key && existing.api_key.trim()) &&
        cleanPatchApiKey === undefined &&
        (merged.auth_type === 'api_key' || merged.auth_type === 'bearer');
      const carriesSecretKey =
        Boolean(existing.secret_key && existing.secret_key.trim()) &&
        cleanPatchSecret === undefined &&
        merged.auth_type === 'hmac';
      const carriesExtraHeaders =
        Boolean(existing.extra_headers && existing.extra_headers.trim()) && patch.extra_headers === undefined;
      if (carriesApiKey || carriesSecretKey || carriesExtraHeaders) {
        throw new Error(
          'Khi đổi tên miền URL đích của Webhook, vui lòng nhập lại khoá xác thực / extra_headers tương ứng (hoặc chuyển sang auth_type = none) để bảo vệ thông tin bí mật',
        );
      }
    }
  }

  const now = new Date().toISOString();

  await db
    .prepare(
      `UPDATE webhooks SET
        name = ?, url = ?, http_method = ?, payload_format = ?, auth_type = ?,
        secret_key = ?, api_key = ?, extra_headers = ?, custom_template = ?,
        filter_type = ?, filter_banks = ?, filter_account = ?, code_prefixes = ?,
        only_with_code = ?, min_amount = ?, require_sepay_ack = ?, is_active = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      String(merged.name).trim(),
      String(merged.url).trim(),
      String(merged.http_method || 'POST').toUpperCase(),
      merged.payload_format,
      merged.auth_type,
      merged.secret_key ?? null,
      merged.api_key ?? null,
      merged.extra_headers ?? null,
      merged.custom_template ?? null,
      merged.filter_type,
      JSON.stringify(filterBanks),
      typeof merged.filter_account === 'string' ? merged.filter_account.trim() || null : null,
      JSON.stringify(codePrefixes),
      merged.only_with_code ? 1 : 0,
      minAmount,
      merged.require_sepay_ack ? 1 : 0,
      merged.is_active ? 1 : 0,
      now,
      id,
    )
    .run();

  return getWebhookById(db, id);
}

export async function listDeliveries(
  db: D1Database,
  limit = 50,
  status?: string,
): Promise<WebhookDeliveryRecord[]> {
  await ensureSchema(db);
  const capped = Math.min(200, Math.max(1, limit));
  if (status) {
    const { results } = await db
      .prepare('SELECT * FROM webhook_deliveries WHERE status = ? ORDER BY id DESC LIMIT ?')
      .bind(status, capped)
      .all<Record<string, unknown>>();
    return results.map(mapDeliveryRow);
  }
  const { results } = await db
    .prepare('SELECT * FROM webhook_deliveries ORDER BY id DESC LIMIT ?')
    .bind(capped)
    .all<Record<string, unknown>>();
  return results.map(mapDeliveryRow);
}

function mapInboundRow(row: Record<string, unknown>, includePayload: boolean): InboundEventRecord {
  const payload = row.payload_json == null || row.payload_json === '' ? null : String(row.payload_json);
  const hasBodyFlag = row.has_body == null ? null : Number(row.has_body) === 1;
  const rawTxId = row.transaction_id == null ? null : Number(row.transaction_id);
  const txExists = row.tx_exists == null ? true : Number(row.tx_exists) === 1;
  const orphanedTx = rawTxId !== null && !txExists;
  const rawStatus = String(row.status || '');
  const resolvedStatus =
    orphanedTx && (rawStatus === 'processed' || rawStatus === 'duplicate') ? 'skipped' : rawStatus;
  return {
    id: Number(row.id),
    channel: String(row.channel || ''),
    external_event_id: String(row.external_event_id || ''),
    status: resolvedStatus,
    sender: row.sender == null ? null : String(row.sender),
    recipient: row.recipient == null ? null : String(row.recipient),
    subject: row.subject == null ? null : String(row.subject),
    preview: row.preview == null ? null : String(row.preview),
    payload_json: includePayload ? payload : null,
    has_body: hasBodyFlag ?? Boolean(payload && payload.length > 2),
    error_message:
      row.error_message != null
        ? String(row.error_message)
        : orphanedTx
          ? 'Giao dịch liên kết đã bị xóa'
          : null,
    transaction_id: orphanedTx ? null : rawTxId,
    received_at: String(row.received_at || ''),
    processed_at: orphanedTx ? null : row.processed_at == null ? null : String(row.processed_at),
  };
}

export async function listInboundEvents(
  db: D1Database,
  filters: {
    channel?: string;
    status?: string;
    box?: 'inbox' | 'spam';
    q?: string;
    limit?: number;
    offset?: number;
    includePayload?: boolean;
  } = {},
): Promise<InboundEventRecord[]> {
  await ensureSchema(db);
  const includePayload = filters.includePayload !== false;
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.channel) {
    clauses.push('e.channel = ?');
    params.push(filters.channel);
  }
  if (filters.box === 'inbox') {
    clauses.push(
      "(e.status NOT IN ('skipped', 'rejected_spoof') AND NOT (e.transaction_id IS NOT NULL AND t.id IS NULL AND e.status IN ('processed', 'duplicate')))",
    );
  } else if (filters.box === 'spam') {
    clauses.push(
      "(e.status IN ('skipped', 'rejected_spoof') OR (e.transaction_id IS NOT NULL AND t.id IS NULL AND e.status IN ('processed', 'duplicate')))",
    );
  }
  if (filters.status) {
    if (filters.status === 'skipped') {
      clauses.push("(e.status = 'skipped' OR (e.transaction_id IS NOT NULL AND t.id IS NULL AND e.status IN ('processed', 'duplicate')))");
    } else if (filters.status === 'processed' || filters.status === 'duplicate') {
      clauses.push('e.status = ? AND (e.transaction_id IS NULL OR t.id IS NOT NULL)');
      params.push(filters.status);
    } else {
      clauses.push('e.status = ?');
      params.push(filters.status);
    }
  }
  if (filters.q && filters.q.trim()) {
    const escaped = filters.q.trim().replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    const like = `%${escaped}%`;
    clauses.push(
      "(COALESCE(e.sender, '') LIKE ? ESCAPE '\\' OR COALESCE(e.recipient, '') LIKE ? ESCAPE '\\' OR COALESCE(e.subject, '') LIKE ? ESCAPE '\\' OR COALESCE(e.preview, '') LIKE ? ESCAPE '\\' OR COALESCE(e.error_message, '') LIKE ? ESCAPE '\\')",
    );
    params.push(like, like, like, like, like);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(200, Math.max(1, Number(filters.limit || 50)));
  const offset = Math.max(0, Math.floor(Number(filters.offset || 0)));
  const columns = includePayload
    ? 'e.*, CASE WHEN t.id IS NOT NULL THEN 1 ELSE 0 END AS tx_exists'
    : `e.id, e.channel, e.external_event_id, e.status, e.sender, e.recipient, e.subject, e.preview, e.error_message, e.transaction_id, e.received_at, e.processed_at,
       CASE WHEN e.payload_json IS NOT NULL AND length(e.payload_json) > 2 THEN 1 ELSE 0 END AS has_body,
       CASE WHEN t.id IS NOT NULL THEN 1 ELSE 0 END AS tx_exists`;
  const { results } = await db
    .prepare(
      `SELECT ${columns} FROM inbound_events e LEFT JOIN transactions t ON t.id = e.transaction_id ${whereSql} ORDER BY e.id DESC LIMIT ? OFFSET ?`,
    )
    .bind(...params, limit, offset)
    .all<Record<string, unknown>>();
  return results.map((row) => mapInboundRow(row, includePayload));
}

export async function getInboundEvent(db: D1Database, id: number): Promise<InboundEventRecord | null> {
  await ensureSchema(db);
  const row = await db
    .prepare(
      'SELECT e.*, CASE WHEN t.id IS NOT NULL THEN 1 ELSE 0 END AS tx_exists FROM inbound_events e LEFT JOIN transactions t ON t.id = e.transaction_id WHERE e.id = ?',
    )
    .bind(id)
    .first<Record<string, unknown>>();
  if (!row) return null;
  if (row.transaction_id != null && Number(row.tx_exists) === 0) {
    await db
      .prepare(
        "UPDATE inbound_events SET status = CASE WHEN status IN ('processed', 'duplicate') THEN 'skipped' ELSE status END, transaction_id = NULL, error_message = COALESCE(error_message, 'Giao dịch liên kết đã bị xóa'), processed_at = NULL WHERE id = ?",
      )
      .bind(id)
      .run();
  }
  return mapInboundRow(row, true);
}

async function deleteTransactionsByIds(db: D1Database, txIds: number[]): Promise<number> {
  const cleanTxIds = Array.from(
    new Set(txIds.map((v) => Math.floor(Number(v))).filter((v) => Number.isInteger(v) && v > 0)),
  );
  if (cleanTxIds.length === 0) return 0;
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < cleanTxIds.length; i += 90) {
    const chunk = cleanTxIds.slice(i, i + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    statements.push(
      db
        .prepare(
          `UPDATE inbound_events SET status = 'skipped', transaction_id = NULL, error_message = 'Giao dịch liên kết đã bị xóa', processed_at = NULL WHERE transaction_id IN (${placeholders})`,
        )
        .bind(...chunk),
      db.prepare(`DELETE FROM transaction_tag_links WHERE transaction_id IN (${placeholders})`).bind(...chunk),
      db.prepare(`DELETE FROM webhook_deliveries WHERE transaction_id IN (${placeholders})`).bind(...chunk),
      db.prepare(`DELETE FROM transactions WHERE id IN (${placeholders})`).bind(...chunk),
    );
  }
  await db.batch(statements);
  invalidateTransactionCaches(db);
  return cleanTxIds.length;
}

export async function deleteInboundEvent(
  db: D1Database,
  id: number,
  options: { deleteTransaction?: boolean } = {},
): Promise<{ deleted: boolean; deletedTransactions: number }> {
  await ensureSchema(db);
  let deletedTransactions = 0;
  if (options.deleteTransaction) {
    const row = await db
      .prepare('SELECT transaction_id FROM inbound_events WHERE id = ?')
      .bind(id)
      .first<{ transaction_id: number | null }>();
    if (row?.transaction_id) {
      deletedTransactions = await deleteTransactionsByIds(db, [Number(row.transaction_id)]);
    }
  }
  const res = await db.prepare('DELETE FROM inbound_events WHERE id = ?').bind(id).run();
  return { deleted: Number(res.meta.changes || 0) > 0, deletedTransactions };
}

export async function bulkDeleteInboundEvents(
  db: D1Database,
  options: { ids?: number[]; channel?: string; status?: string; all?: boolean; deleteTransaction?: boolean },
): Promise<{ deleted: number; deletedTransactions: number }> {
  await ensureSchema(db);
  if (Array.isArray(options.ids) && options.ids.length > 0) {
    const cleanIds = Array.from(
      new Set(options.ids.map((v) => Math.floor(Number(v))).filter((v) => Number.isInteger(v) && v > 0)),
    ).slice(0, 200);
    if (cleanIds.length === 0) return { deleted: 0, deletedTransactions: 0 };
    const placeholders = cleanIds.map(() => '?').join(', ');
    let deletedTransactions = 0;
    if (options.deleteTransaction) {
      const { results } = await db
        .prepare(`SELECT DISTINCT transaction_id FROM inbound_events WHERE id IN (${placeholders}) AND transaction_id IS NOT NULL`)
        .bind(...cleanIds)
        .all<{ transaction_id: number }>();
      deletedTransactions = await deleteTransactionsByIds(
        db,
        results.map((r) => Number(r.transaction_id)),
      );
    }
    const res = await db
      .prepare(`DELETE FROM inbound_events WHERE id IN (${placeholders})`)
      .bind(...cleanIds)
      .run();
    return { deleted: Number(res.meta.changes || 0), deletedTransactions };
  }

  const clauses: string[] = [];
  const params: unknown[] = [];
  if (options.channel) {
    clauses.push('channel = ?');
    params.push(options.channel);
  }
  if (options.status) {
    clauses.push('status = ?');
    params.push(options.status);
  }
  if (clauses.length === 0 && !options.all) {
    return { deleted: 0, deletedTransactions: 0 };
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  let deletedTransactions = 0;
  if (options.deleteTransaction) {
    const txWhere = clauses.length > 0 ? `${whereSql} AND transaction_id IS NOT NULL` : 'WHERE transaction_id IS NOT NULL';
    const { results } = await db
      .prepare(`SELECT DISTINCT transaction_id FROM inbound_events ${txWhere}`)
      .bind(...params)
      .all<{ transaction_id: number }>();
    deletedTransactions = await deleteTransactionsByIds(
      db,
      results.map((r) => Number(r.transaction_id)),
    );
  }
  const res = await db
    .prepare(`DELETE FROM inbound_events ${whereSql}`)
    .bind(...params)
    .run();
  return { deleted: Number(res.meta.changes || 0), deletedTransactions };
}

export async function listKnownAccounts(db: D1Database): Promise<KnownAccountOption[]> {
  await ensureSchema(db);
  const dbKey = db as unknown as object;
  const now = Date.now();
  const cached = knownAccountsCache.get(dbKey);
  if (cached && cached.expiresAt > now) {
    return cached.value.map((a) => ({ ...a }));
  }
  const saved = await listBankAccounts(db);
  const seen = new Set<string>();
  const out: KnownAccountOption[] = [];

  for (const acc of saved) {
    const code = acc.bank_code.trim().toUpperCase();
    const num = normalizeAccountNumber(acc.account_number);
    if (!code || !num) continue;
    const key = `${code}::${num.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `saved:${acc.id}`,
      bank_code: code,
      bank_name: acc.bank_name,
      account_number: num,
      account_holder: acc.account_holder || null,
      aliases: acc.aliases || [],
      is_saved: true,
      is_default: acc.is_default,
    });
  }

  const { results } = await db
    .prepare(
      `SELECT bank_code, MAX(bank_name) AS bank_name, account_number
       FROM transactions
       WHERE account_number IS NOT NULL
         AND TRIM(account_number) != ''
         AND bank_code IS NOT NULL
         AND bank_code NOT IN ('', 'CASH', 'OTHER', 'cash', 'other')
       GROUP BY bank_code, account_number
       ORDER BY bank_code ASC, account_number ASC`,
    )
    .all<Record<string, unknown>>();

  for (const row of results) {
    const code = String(row.bank_code || '').trim().toUpperCase();
    const num = normalizeAccountNumber(row.account_number as string | null | undefined);
    if (!code || !num) continue;
    if (matchSavedBankAccount(code, num, saved)) continue;
    const key = `${code}::${num.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const bankName = String(row.bank_name || '').trim() || findBank(code)?.shortName || code;
    out.push({
      id: `tx:${code}:${num}`,
      bank_code: code,
      bank_name: bankName,
      account_number: num,
      account_holder: null,
      is_saved: false,
      is_default: false,
    });
  }

  knownAccountsCache.set(dbKey, { value: out.map((a) => ({ ...a })), expiresAt: now + KNOWN_ACCOUNTS_CACHE_TTL_MS });
  return out;
}

export async function listBankAccounts(db: D1Database): Promise<BankAccountRecord[]> {
  await ensureSchema(db);
  const dbKey = db as unknown as object;
  const now = Date.now();
  const cached = bankAccountsCache.get(dbKey);
  if (cached && cached.expiresAt > now) {
    return cached.value.map((a) => ({ ...a }));
  }
  const { results } = await db
    .prepare('SELECT * FROM bank_accounts ORDER BY is_default DESC, id ASC')
    .all<Record<string, unknown>>();
  const mapped = results.map(mapBankAccountRow);
  bankAccountsCache.set(dbKey, { value: mapped.map((a) => ({ ...a })), expiresAt: now + CACHE_TTL_MS });
  return mapped;
}

export function mapPaymentLinkRow(row: Record<string, unknown>): PaymentLinkRecord {
  return {
    id: Number(row.id),
    slug: String(row.slug || ''),
    order_code: String(row.order_code || ''),
    title: String(row.title || ''),
    customer_name: row.customer_name ? String(row.customer_name) : null,
    expected_amount: Number(row.expected_amount || 0),
    paid_amount: Number(row.paid_amount || 0),
    discount: Math.max(0, Number(row.discount || 0)),
    items: parseOrderItems(row.items_json),
    status: (row.status as PaymentLinkStatus) || 'pending',
    bank_code: String(row.bank_code || ''),
    bank_bin: String(row.bank_bin || ''),
    bank_name: String(row.bank_name || ''),
    account_number: String(row.account_number || ''),
    account_holder: String(row.account_holder || ''),
    matched_tx_id: row.matched_tx_id !== null && row.matched_tx_id !== undefined ? Number(row.matched_tx_id) : null,
    expires_at: row.expires_at ? String(row.expires_at) : null,
    paid_at: row.paid_at ? String(row.paid_at) : null,
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || ''),
  };
}

async function expireOverduePaymentLinks(db: D1Database): Promise<void> {
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      "UPDATE payment_links SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?",
    )
    .bind(nowIso, nowIso)
    .run();
}

export async function createPaymentLink(
  db: D1Database,
  input: {
    title: string;
    order_code?: string;
    customer_name?: string | null;
    expected_amount?: number;
    discount?: number;
    items?: OrderLineItem[];
    bank_code: string;
    account_number: string;
    account_holder: string;
    expires_in_minutes?: number | null;
  },
): Promise<PaymentLinkRecord> {
  await ensureSchema(db);
  const bank = findBank(input.bank_code);
  if (!bank) throw new Error('Ngân hàng không hợp lệ');
  const accNum = normalizeAccountNumber(input.account_number);
  const accHolder = input.account_holder.trim().toUpperCase();
  if (!accNum || !accHolder) {
    throw new Error('Vui lòng nhập đầy đủ số tài khoản và tên chủ tài khoản');
  }

  const rawCode = (input.order_code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const orderCode = rawCode || `PAY${Math.floor(100000 + Math.random() * 900000)}`;
  const slug = generateRandomSecret('', 7)
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 12)
    .toLowerCase();
  const cleanItems = parseOrderItems(input.items || []);
  const discount = Math.max(0, Math.round(Number(input.discount || 0)));
  const itemsSubtotal = cleanItems.reduce((sum, it) => sum + it.qty * it.price, 0);
  const derivedAmount =
    input.expected_amount !== undefined && Number(input.expected_amount) > 0
      ? Math.round(Number(input.expected_amount))
      : Math.max(0, itemsSubtotal - discount);
  const expectedAmount = Math.max(0, derivedAmount);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresMinutes = Number(input.expires_in_minutes || 0);
  const expiresAt =
    Number.isFinite(expiresMinutes) && expiresMinutes > 0
      ? new Date(now.getTime() + expiresMinutes * 60 * 1000).toISOString()
      : null;

  try {
    const res = await db
      .prepare(
        `INSERT INTO payment_links (
          slug, order_code, title, customer_name, expected_amount, paid_amount, discount, items_json, status,
          bank_code, bank_bin, bank_name, account_number, account_holder,
          expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        slug,
        orderCode,
        input.title.trim() || `Thanh toán ${orderCode}`,
        input.customer_name?.trim() || null,
        expectedAmount,
        discount,
        JSON.stringify(cleanItems),
        bank.code,
        bank.bin,
        bank.shortName,
        accNum,
        accHolder,
        expiresAt,
        nowIso,
        nowIso,
      )
      .run();
    const row = await db
      .prepare('SELECT * FROM payment_links WHERE id = ?')
      .bind(Number(res.meta.last_row_id))
      .first<Record<string, unknown>>();
    if (!row) throw new Error('Không thể tạo link thanh toán');
    return mapPaymentLinkRow(row);
  } catch (err) {
    if (err instanceof Error && /unique/i.test(err.message)) {
      throw new Error(`Mã đơn ${orderCode} đã tồn tại. Vui lòng chọn mã khác.`);
    }
    throw err;
  }
}

export async function listPaymentLinks(
  db: D1Database,
  filters: { status?: string; limit?: number } = {},
): Promise<PaymentLinkRecord[]> {
  await ensureSchema(db);
  await expireOverduePaymentLinks(db);
  const limit = Math.min(200, Math.max(1, Number(filters.limit || 60)));
  if (filters.status) {
    const { results } = await db
      .prepare('SELECT * FROM payment_links WHERE status = ? ORDER BY id DESC LIMIT ?')
      .bind(filters.status, limit)
      .all<Record<string, unknown>>();
    return results.map(mapPaymentLinkRow);
  }
  const { results } = await db
    .prepare('SELECT * FROM payment_links ORDER BY id DESC LIMIT ?')
    .bind(limit)
    .all<Record<string, unknown>>();
  return results.map(mapPaymentLinkRow);
}

export function maskCustomerName(name: string | null): string | null {
  const trimmed = (name || '').trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/\s+/);
  if (parts.length === 1) {
    const word = parts[0];
    return word.length <= 2 ? `${word[0]}*` : `${word[0]}***`;
  }
  if (parts.length === 2) {
    return `${parts[0][0]}*** ${parts[1]}`;
  }
  return `${parts[0]} *** ${parts[parts.length - 1]}`;
}

export async function getPublicPaymentLinkBySlug(
  db: D1Database,
  slug: string,
  appTitle: string,
  settings?: AppSettings,
): Promise<PublicPaymentCheckout | null> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT * FROM payment_links WHERE slug = ?')
    .bind(slug.trim().toLowerCase())
    .first<Record<string, unknown>>();
  if (!row) return null;
  const link = mapPaymentLinkRow(row);
  const nowIso = new Date().toISOString();
  if (link.status === 'pending' && link.expires_at && link.expires_at < nowIso) {
    await db
      .prepare("UPDATE payment_links SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'")
      .bind(nowIso, link.id)
      .run();
    link.status = 'expired';
    link.updated_at = nowIso;
  }
  const remaining =
    link.expected_amount > 0 ? Math.max(0, link.expected_amount - link.paid_amount) : 0;
  const maskedCustomerName =
    settings?.public_mask_customer_name === false
      ? link.customer_name
      : maskCustomerName(link.customer_name);
  return {
    slug: link.slug,
    order_code: link.order_code,
    title: link.title,
    customer_name: maskedCustomerName,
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
    app_title: appTitle,
    ...(settings
      ? {
          shop_phone: settings.shop_phone,
          shop_address: settings.shop_address,
          shop_email: settings.shop_email,
          shop_tax_id: settings.shop_tax_id,
          shop_refund_policy: settings.shop_refund_policy,
          checkout_tax_note: settings.checkout_tax_note,
          receipt_footer: settings.receipt_footer,
          receipt_logo: settings.receipt_logo,
          receipt_style: settings.receipt_style,
        }
      : {}),
  };
}

export async function cancelPaymentLink(db: D1Database, id: number): Promise<PaymentLinkRecord | null> {
  await ensureSchema(db);
  const nowIso = new Date().toISOString();
  await db
    .prepare("UPDATE payment_links SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('pending', 'underpaid', 'expired')")
    .bind(nowIso, id)
    .run();
  const row = await db.prepare('SELECT * FROM payment_links WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return row ? mapPaymentLinkRow(row) : null;
}

export async function reconcilePaymentLinkForTransaction(
  db: D1Database,
  tx: TransactionRecord,
): Promise<PaymentLinkRecord | null> {
  if (tx.transaction_type !== 'credit' || tx.amount <= 0) return null;
  await ensureSchema(db);

  let matchedLinkId: number | null = null;
  if (tx.order_id?.trim()) {
    const row = await db
      .prepare(
        "SELECT id, order_code FROM payment_links WHERE order_code = ? AND status IN ('pending', 'underpaid', 'expired') LIMIT 1",
      )
      .bind(tx.order_id.trim().toUpperCase())
      .first<{ id: number; order_code: string }>();
    if (row) matchedLinkId = Number(row.id);
  }

  if (matchedLinkId === null && tx.description?.trim()) {
    const upperDesc = tx.description.toUpperCase();
    const tokenSet = new Set<string>();
    for (const tok of upperDesc.match(/[A-Z0-9_-]+/g) || []) tokenSet.add(tok);
    for (const tok of upperDesc.match(/[A-Z0-9_]+/g) || []) tokenSet.add(tok);

    if (tokenSet.size > 0) {
      const { results } = await db
        .prepare("SELECT id, order_code FROM payment_links WHERE status IN ('pending', 'underpaid', 'expired') ORDER BY id DESC LIMIT 100")
        .all<{ id: number; order_code: string }>();
      for (const candidate of results) {
        const code = String(candidate.order_code || '').trim().toUpperCase();
        if (code && tokenSet.has(code)) {
          matchedLinkId = Number(candidate.id);
          break;
        }
      }
    }
  }

  if (matchedLinkId === null) return null;
  const linkId = matchedLinkId;
  const roundedAmount = Math.round(tx.amount);
  const nowIso = new Date().toISOString();

  const upd = await db
    .prepare(
      `UPDATE payment_links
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
       WHERE id = ? AND status IN ('pending', 'underpaid', 'expired')`,
    )
    .bind(roundedAmount, roundedAmount, roundedAmount, tx.id, roundedAmount, nowIso, nowIso, linkId)
    .run();

  if (Number(upd.meta.changes || 0) === 0) {
    return null;
  }

  const updated = await db
    .prepare('SELECT * FROM payment_links WHERE id = ?')
    .bind(linkId)
    .first<Record<string, unknown>>();
  const mappedLink = updated ? mapPaymentLinkRow(updated) : null;
  if (mappedLink && !tx.order_id?.trim()) {
    await db
      .prepare("UPDATE transactions SET order_id = ? WHERE id = ? AND (order_id IS NULL OR order_id = '')")
      .bind(mappedLink.order_code, tx.id)
      .run()
      .catch(() => {});
    tx.order_id = mappedLink.order_code;
  }
  return mappedLink;
}

export async function listSepayApiTransactions(
  db: D1Database,
  params: {
    account_number?: string;
    transaction_date_min?: string;
    transaction_date_max?: string;
    since_id?: number;
    limit?: number;
    reference_number?: string;
    amount_in?: number;
    amount_out?: number;
  },
): Promise<TransactionRecord[]> {
  await ensureSchema(db);
  const clauses: string[] = [];
  const bindings: unknown[] = [];

  if (params.account_number?.trim()) {
    const acc = params.account_number.trim();
    const cleanAcc = normalizeAccountNumber(acc);
    const suffix = cleanAcc.slice(-6);
    if (suffix.length >= 4) {
      const escapedSuffix = suffix.replace(/[\\%_]/g, '\\$&');
      clauses.push("(account_number = ? OR account_number LIKE ? ESCAPE '\\')");
      bindings.push(acc, `%${escapedSuffix}`);
    } else {
      clauses.push('account_number = ?');
      bindings.push(acc);
    }
  }
  if (params.since_id && Number.isFinite(params.since_id)) {
    clauses.push('id > ?');
    bindings.push(Math.floor(params.since_id));
  }
  if (params.reference_number?.trim()) {
    clauses.push('reference_code = ?');
    bindings.push(params.reference_number.trim());
  }
  if (params.amount_in !== undefined && Number.isFinite(params.amount_in) && params.amount_in > 0) {
    clauses.push("transaction_type = 'credit' AND amount = ?");
    bindings.push(Math.round(params.amount_in));
  }
  if (params.amount_out !== undefined && Number.isFinite(params.amount_out) && params.amount_out > 0) {
    clauses.push("transaction_type = 'debit' AND amount = ?");
    bindings.push(Math.round(params.amount_out));
  }
  if (params.transaction_date_min?.trim()) {
    const dMin = new Date(params.transaction_date_min.trim().replace(' ', 'T') + (params.transaction_date_min.includes('T') || params.transaction_date_min.includes('+') ? '' : '+07:00'));
    if (!Number.isNaN(dMin.getTime())) {
      clauses.push('transaction_date >= ?');
      bindings.push(dMin.toISOString());
    }
  }
  if (params.transaction_date_max?.trim()) {
    const dMax = new Date(params.transaction_date_max.trim().replace(' ', 'T') + (params.transaction_date_max.includes('T') || params.transaction_date_max.includes('+') ? '' : '+07:00'));
    if (!Number.isNaN(dMax.getTime())) {
      clauses.push('transaction_date <= ?');
      bindings.push(dMax.toISOString());
    }
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(200, Math.max(1, Number(params.limit || 50)));
  const { results } = await db
    .prepare(`SELECT ${TX_SUMMARY_COLUMNS} FROM transactions ${whereSql} ORDER BY id DESC LIMIT ?`)
    .bind(...bindings, limit)
    .all<Record<string, unknown>>();
  return results.map(mapTransactionRow);
}

export async function listStaffCreditTransactions(
  db: D1Database,
  allowedBanks: string[],
  limit = 40,
): Promise<TransactionRecord[]> {
  await ensureSchema(db);
  const capped = Math.min(100, Math.max(1, limit));
  const normalizedBanks = allowedBanks.map((b) => b.trim().toUpperCase()).filter(Boolean);
  let sql = `SELECT ${TX_SUMMARY_COLUMNS} FROM transactions WHERE transaction_type = 'credit'`;
  const bindings: unknown[] = [];

  if (normalizedBanks.length > 0) {
    sql += ` AND bank_code IN (${normalizedBanks.map(() => '?').join(', ')})`;
    bindings.push(...normalizedBanks);
  }
  sql += ' ORDER BY transaction_date DESC, id DESC LIMIT ?';
  bindings.push(capped);

  const { results } = await db
    .prepare(sql)
    .bind(...bindings)
    .all<Record<string, unknown>>();
  return results.map((r) => ({
    ...mapTransactionRow(r),
    balance_after: null,
    raw_data: null,
  }));
}

export interface McpOauthSessionRow {
  id: number;
  client_id: string;
  client_name: string;
  scope: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
}

export async function listMcpOauthSessions(db: D1Database): Promise<McpOauthSessionRow[]> {
  await ensureSchema(db);
  const nowIso = new Date().toISOString();
  const { results } = await db
    .prepare(
      `SELECT id, client_id, client_name, scope, created_at, expires_at, last_used_at
       FROM mcp_oauth_tokens
       WHERE revoked_at IS NULL AND expires_at > ?
       ORDER BY id DESC`,
    )
    .bind(nowIso)
    .all<Record<string, unknown>>();
  return results.map((r) => ({
    id: Number(r.id),
    client_id: String(r.client_id || ''),
    client_name: String(r.client_name || ''),
    scope: String(r.scope || 'mcp:read'),
    created_at: String(r.created_at || ''),
    expires_at: String(r.expires_at || ''),
    last_used_at: r.last_used_at ? String(r.last_used_at) : null,
  }));
}

export async function revokeMcpOauthSession(db: D1Database, id: number): Promise<boolean> {
  await ensureSchema(db);
  if (!Number.isInteger(id) || id <= 0) return false;
  const nowIso = new Date().toISOString();
  const res = await db
    .prepare('UPDATE mcp_oauth_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .bind(nowIso, id)
    .run();
  return Number(res.meta.changes || 0) > 0;
}

function mapAdminSessionRow(
  row: Record<string, unknown>,
  currentSessionId?: string | null,
): AdminSessionRecord {
  const sessionId = String(row.session_id || '');
  const rawMethod = String(row.auth_method || 'password');
  const authMethod: AdminAuthMethod =
    rawMethod === 'google' || rawMethod === 'cf_access' ? rawMethod : 'password';
  return {
    id: Number(row.id),
    session_id: sessionId,
    auth_method: authMethod,
    user_email: row.user_email ? String(row.user_email) : null,
    ip_address: row.ip_address ? String(row.ip_address) : null,
    user_agent: row.user_agent ? String(row.user_agent) : null,
    created_at: String(row.created_at || ''),
    last_used_at: String(row.last_used_at || ''),
    expires_at: String(row.expires_at || ''),
    is_current: Boolean(currentSessionId && sessionId === currentSessionId),
  };
}

export async function createAdminSessionRecord(
  db: D1Database,
  input: {
    sessionId: string;
    rawToken: string;
    authMethod: AdminAuthMethod;
    userEmail?: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    ttlSeconds?: number;
    expiresAt?: string;
  },
): Promise<AdminSessionRecord> {
  await ensureSchema(db);
  const sessionId = input.sessionId.trim();
  if (!sessionId || !input.rawToken) {
    throw new Error('sessionId và rawToken không được rỗng');
  }
  const tokenHash = await sha256Hex(input.rawToken);
  const now = new Date();
  const nowIso = now.toISOString();
  const ttl = input.ttlSeconds ?? 7 * 24 * 3600;
  const expiresAt = input.expiresAt ?? new Date(now.getTime() + ttl * 1000).toISOString();
  const userEmail = input.userEmail ? input.userEmail.trim().toLowerCase().slice(0, 160) : null;
  const ipAddress = input.ipAddress ? input.ipAddress.trim().slice(0, 128) : null;
  const userAgent = input.userAgent ? input.userAgent.trim().slice(0, 512) : null;

  const res = await db
    .prepare(
      `INSERT INTO admin_sessions (
        session_id, session_token_hash, auth_method, user_email, ip_address, user_agent,
        created_at, last_used_at, expires_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(
      sessionId,
      tokenHash,
      input.authMethod,
      userEmail,
      ipAddress,
      userAgent,
      nowIso,
      nowIso,
      expiresAt,
    )
    .run();

  return {
    id: Number(res.meta.last_row_id || 0),
    session_id: sessionId,
    auth_method: input.authMethod,
    user_email: userEmail,
    ip_address: ipAddress,
    user_agent: userAgent,
    created_at: nowIso,
    last_used_at: nowIso,
    expires_at: expiresAt,
    is_current: true,
  };
}

export async function validateTrackedAdminSessionWithTouch(
  db: D1Database,
  sessionId: string,
  rawToken: string,
): Promise<{ active: boolean; needsTouch: boolean }> {
  await ensureSchema(db);
  const cleanId = (sessionId || '').trim();
  if (!cleanId || !rawToken) return { active: false, needsTouch: false };
  const tokenHash = await sha256Hex(rawToken);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const row = await db
    .prepare(
      `SELECT id, last_used_at FROM admin_sessions
       WHERE session_id = ? AND session_token_hash = ? AND revoked_at IS NULL AND expires_at > ?
       LIMIT 1`,
    )
    .bind(cleanId, tokenHash, nowIso)
    .first<{ id: number; last_used_at: string | null }>();
  if (!row) return { active: false, needsTouch: false };
  const lastUsedMs = row.last_used_at ? Date.parse(row.last_used_at) : NaN;
  const needsTouch = !Number.isFinite(lastUsedMs) || nowMs - lastUsedMs >= 60_000;
  return { active: true, needsTouch };
}

export async function validateTrackedAdminSession(
  db: D1Database,
  sessionId: string,
  rawToken: string,
): Promise<boolean> {
  const { active } = await validateTrackedAdminSessionWithTouch(db, sessionId, rawToken);
  return active;
}

export async function touchAdminSession(db: D1Database, sessionId: string): Promise<void> {
  await ensureSchema(db);
  const cleanId = (sessionId || '').trim();
  if (!cleanId) return;
  await db
    .prepare('UPDATE admin_sessions SET last_used_at = ? WHERE session_id = ? AND revoked_at IS NULL')
    .bind(new Date().toISOString(), cleanId)
    .run();
}

export async function listActiveAdminSessions(
  db: D1Database,
  currentSessionId?: string | null,
): Promise<AdminSessionRecord[]> {
  await ensureSchema(db);
  const nowIso = new Date().toISOString();
  const { results } = await db
    .prepare(
      `SELECT id, session_id, auth_method, user_email, ip_address, user_agent, created_at, last_used_at, expires_at
       FROM admin_sessions
       WHERE revoked_at IS NULL AND expires_at > ?
       ORDER BY last_used_at DESC, id DESC`,
    )
    .bind(nowIso)
    .all<Record<string, unknown>>();
  return results.map((row) => mapAdminSessionRow(row, currentSessionId));
}

export async function revokeAdminSessionByIdWithInfo(
  db: D1Database,
  id: number,
): Promise<{ revoked: boolean; sessionId: string | null }> {
  await ensureSchema(db);
  if (!Number.isInteger(id) || id <= 0) return { revoked: false, sessionId: null };
  const nowIso = new Date().toISOString();
  const [selectRes, updateRes] = await db.batch([
    db.prepare('SELECT session_id FROM admin_sessions WHERE id = ? AND revoked_at IS NULL').bind(id),
    db.prepare('UPDATE admin_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(nowIso, id),
  ]);
  const revoked = Number(updateRes.meta.changes || 0) > 0;
  const firstRow = selectRes.results[0] as { session_id?: string } | undefined;
  const sessionId = revoked && firstRow?.session_id ? String(firstRow.session_id) : null;
  return { revoked, sessionId };
}

export async function revokeAdminSessionById(db: D1Database, id: number): Promise<boolean> {
  const { revoked } = await revokeAdminSessionByIdWithInfo(db, id);
  return revoked;
}

/** Revoke active Google admin sessions globally or outside allowedEmails, returning revoked session_ids. */
export async function revokeGoogleAdminSessions(
  db: D1Database,
  allowedEmails: string[] | null,
): Promise<string[]> {
  await ensureSchema(db);
  const nowIso = new Date().toISOString();
  const cleanAllowed = Array.isArray(allowedEmails)
    ? Array.from(new Set(allowedEmails.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)))
    : [];

  let selectSql = "SELECT session_id FROM admin_sessions WHERE auth_method = 'google' AND revoked_at IS NULL";
  let updateSql = "UPDATE admin_sessions SET revoked_at = ? WHERE auth_method = 'google' AND revoked_at IS NULL";
  const filterParams: unknown[] = [];

  if (cleanAllowed.length > 0) {
    const placeholders = cleanAllowed.map(() => '?').join(', ');
    const emailClause = ` AND (user_email IS NULL OR LOWER(user_email) NOT IN (${placeholders}))`;
    selectSql += emailClause;
    updateSql += emailClause;
    filterParams.push(...cleanAllowed);
  }

  const [selectRes, updateRes] = await db.batch([
    db.prepare(selectSql).bind(...filterParams),
    db.prepare(updateSql).bind(nowIso, ...filterParams),
  ]);
  if (Number(updateRes.meta.changes || 0) === 0) return [];
  return (selectRes.results as Array<{ session_id?: string }>)
    .map((r) => String(r.session_id || ''))
    .filter(Boolean);
}

export async function expireDuePaymentLinks(db: D1Database): Promise<PaymentLinkRecord[]> {
  await ensureSchema(db);
  const nowIso = new Date().toISOString();
  const { results } = await db
    .prepare(
      "SELECT * FROM payment_links WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC LIMIT 50",
    )
    .bind(nowIso)
    .all<Record<string, unknown>>();
  if (results.length === 0) return [];

  const expiredList: PaymentLinkRecord[] = [];
  const updates: D1PreparedStatement[] = [];
  for (const row of results) {
    const link = mapPaymentLinkRow(row);
    updates.push(
      db
        .prepare("UPDATE payment_links SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'pending'")
        .bind(nowIso, link.id),
    );
    expiredList.push({ ...link, status: 'expired', updated_at: nowIso });
  }
  await db.batch(updates);
  return expiredList;
}

export async function getNextScheduledWorkEpochMs(db: D1Database): Promise<number | null> {
  await ensureSchema(db);
  const [delivRow, linkRow] = await db.batch([
    db.prepare("SELECT MIN(next_attempt_at) as next_at FROM webhook_deliveries WHERE status = 'pending'"),
    db.prepare(
      "SELECT MIN(expires_at) as next_at FROM payment_links WHERE status = 'pending' AND expires_at IS NOT NULL",
    ),
  ]);
  const candidates = [
    (delivRow.results[0] as { next_at?: string | null } | undefined)?.next_at,
    (linkRow.results[0] as { next_at?: string | null } | undefined)?.next_at,
  ]
    .map((iso) => (iso ? Date.parse(iso) : NaN))
    .filter((ms) => Number.isFinite(ms));
  if (candidates.length === 0) return null;
  return Math.min(...candidates);
}

/** Clean up expired OAuth codes, stale login rate limits, and expired/revoked tokens/sessions older than 7 days. */
export async function pruneExpiredAuthArtifacts(db: D1Database): Promise<void> {
  await ensureSchema(db);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowSec = Math.floor(nowMs / 1000);
  const cutoff7dIso = new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();

  await db.batch([
    db.prepare('DELETE FROM mcp_oauth_codes WHERE expires_at < ?').bind(nowIso),
    db.prepare('DELETE FROM auth_rate_limits WHERE window_start < ?').bind(nowSec - LOGIN_WINDOW_SEC * 2),
    db
      .prepare(
        `DELETE FROM mcp_oauth_tokens
         WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
            OR (expires_at < ? AND (refresh_expires_at IS NULL OR refresh_expires_at < ?))`,
      )
      .bind(cutoff7dIso, cutoff7dIso, cutoff7dIso),
    db
      .prepare(
        `DELETE FROM admin_sessions
         WHERE (revoked_at IS NOT NULL AND revoked_at < ?)
            OR expires_at < ?`,
      )
      .bind(cutoff7dIso, cutoff7dIso),
  ]);
}

export async function revokeAdminSessionBySessionId(db: D1Database, sessionId: string): Promise<boolean> {
  await ensureSchema(db);
  const cleanId = (sessionId || '').trim();
  if (!cleanId) return false;
  const nowIso = new Date().toISOString();
  const res = await db
    .prepare('UPDATE admin_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL')
    .bind(nowIso, cleanId)
    .run();
  return Number(res.meta.changes || 0) > 0;
}

export async function revokeOtherAdminSessions(
  db: D1Database,
  keepSessionId?: string | null,
): Promise<number> {
  await ensureSchema(db);
  const nowIso = new Date().toISOString();
  const keep = (keepSessionId || '').trim();
  const res = keep
    ? await db
        .prepare('UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND session_id != ?')
        .bind(nowIso, keep)
        .run()
    : await db
        .prepare('UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL')
        .bind(nowIso)
        .run();
  return Number(res.meta.changes || 0);
}

const VALID_OAUTH_CLIENT_AUTH_METHODS = new Set<McpOauthClientRecord['token_endpoint_auth_method']>([
  'none',
  'client_secret_post',
  'client_secret_basic',
]);

function normalizeManualOauthRedirectUri(rawUri: string): string {
  const trimmed = String(rawUri || '').trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes('#') || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error('redirect_uri không hợp lệ');
  }
  if (trimmed === 'https://chatgpt.com/aip/*' || trimmed === 'https://chat.openai.com/aip/*') {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('redirect_uri không đúng định dạng URL');
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error('redirect_uri không được chứa thông tin đăng nhập hoặc fragment');
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
  if (parsed.protocol === 'https:') {
    assertAllowedWebhookUrl(trimmed, false);
    return parsed.toString();
  }
  if (parsed.protocol === 'http:' && isLoopback) {
    return parsed.toString();
  }
  throw new Error('redirect_uri chỉ hỗ trợ https:// công khai hoặc http://127.0.0.1 / http://localhost');
}

export async function listMcpOauthClients(db: D1Database): Promise<McpOauthClientRecord[]> {
  await ensureSchema(db);
  const nowIso = new Date().toISOString();
  const { results } = await db
    .prepare(
      `SELECT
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
       ORDER BY c.created_at DESC`,
    )
    .bind(nowIso)
    .all<Record<string, unknown>>();

  return results.map((r) => {
    const rawMethod = String(r.token_endpoint_auth_method || 'none');
    const authMethod: McpOauthClientRecord['token_endpoint_auth_method'] = VALID_OAUTH_CLIENT_AUTH_METHODS.has(
      rawMethod as McpOauthClientRecord['token_endpoint_auth_method'],
    )
      ? (rawMethod as McpOauthClientRecord['token_endpoint_auth_method'])
      : 'none';
    return {
      client_id: String(r.client_id || ''),
      client_name: String(r.client_name || ''),
      redirect_uris: parseJsonArray(r.redirect_uris_json),
      token_endpoint_auth_method: authMethod,
      active_tokens: Number(r.active_tokens || 0),
      last_used_at: r.last_used_at ? String(r.last_used_at) : null,
      created_at: String(r.created_at || ''),
    };
  });
}

export async function createManualMcpOauthClient(
  db: D1Database,
  input: {
    client_name: string;
    redirect_uris: string[];
    token_endpoint_auth_method?: McpOauthClientRecord['token_endpoint_auth_method'];
  },
): Promise<{ client: McpOauthClientRecord; clientSecret?: string }> {
  await ensureSchema(db);
  const clientName = String(input.client_name || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 100);
  if (!clientName) {
    throw new Error('Tên OAuth Client không được để trống');
  }
  if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0 || input.redirect_uris.length > 20) {
    throw new Error('Danh sách redirect_uris phải có từ 1 đến 20 đường dẫn hợp lệ');
  }
  const cleanUris = Array.from(new Set(input.redirect_uris.map(normalizeManualOauthRedirectUri)));
  const authMethod = input.token_endpoint_auth_method ?? 'none';
  if (!VALID_OAUTH_CLIENT_AUTH_METHODS.has(authMethod)) {
    throw new Error('token_endpoint_auth_method không hợp lệ');
  }

  const clientId = generateRandomSecret('mcp_cli_', 12);
  const clientSecret = authMethod === 'none' ? undefined : generateRandomSecret('mcp_sec_', 24);
  const clientSecretHash = clientSecret ? await sha256Hex(clientSecret) : null;
  const createdAt = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO mcp_oauth_clients (
        client_id, client_secret_hash, client_name, redirect_uris_json, token_endpoint_auth_method, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(clientId, clientSecretHash, clientName, JSON.stringify(cleanUris), authMethod, createdAt)
    .run();

  return {
    client: {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: cleanUris,
      token_endpoint_auth_method: authMethod,
      active_tokens: 0,
      last_used_at: null,
      created_at: createdAt,
    },
    ...(clientSecret ? { clientSecret } : {}),
  };
}

export async function deleteMcpOauthClient(db: D1Database, clientId: string): Promise<boolean> {
  await ensureSchema(db);
  const cleanId = (clientId || '').trim();
  if (!cleanId) return false;
  const nowIso = new Date().toISOString();
  const [delClient] = await db.batch([
    db.prepare('DELETE FROM mcp_oauth_clients WHERE client_id = ?').bind(cleanId),
    db
      .prepare('UPDATE mcp_oauth_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL')
      .bind(nowIso, cleanId),
    db.prepare('DELETE FROM mcp_oauth_codes WHERE client_id = ?').bind(cleanId),
  ]);
  return Number(delClient.meta.changes || 0) > 0;
}


export async function applyReportExcludeRulesToExistingTransactions(
  db: D1Database,
  rules: ReportExcludeRule[],
): Promise<{ matched: number; updated: number }> {
  await ensureSchema(db);
  const enabledRules = normalizeReportExcludeRules(rules).filter((r) => r.enabled);
  if (enabledRules.length === 0) return { matched: 0, updated: 0 };

  const { results } = await db
    .prepare(
      `SELECT id, bank_code, bank_name, account_number, sender_name, order_id, description, transaction_type, exclude_from_report
       FROM transactions
       WHERE COALESCE(exclude_from_report, 0) = 0
       ORDER BY id DESC
       LIMIT 2000`,
    )
    .all<Record<string, unknown>>();

  const toExcludeIds: number[] = [];
  for (const row of results) {
    if (
      shouldAutoExcludeFromReport(
        {
          bank_code: row.bank_code ? String(row.bank_code) : null,
          bank_name: row.bank_name ? String(row.bank_name) : null,
          account_number: row.account_number ? String(row.account_number) : null,
          sender_name: row.sender_name ? String(row.sender_name) : null,
          order_id: row.order_id ? String(row.order_id) : null,
          description: row.description ? String(row.description) : null,
          transaction_type: row.transaction_type ? String(row.transaction_type) : null,
        },
        enabledRules,
      )
    ) {
      toExcludeIds.push(Number(row.id));
    }
  }

  let updated = 0;
  for (let i = 0; i < toExcludeIds.length; i += 80) {
    const chunk = toExcludeIds.slice(i, i + 80);
    const placeholders = chunk.map(() => '?').join(', ');
    const res = await db
      .prepare(`UPDATE transactions SET exclude_from_report = 1 WHERE id IN (${placeholders})`)
      .bind(...chunk)
      .run();
    updated += Number(res.meta.changes || 0);
  }
  return { matched: toExcludeIds.length, updated };
}


// ── Quản lý Vay / Nợ (Debts & Loans) ─────────────────────────────────────────

function todayVnIsoDate(): string {
  const now = new Date(Date.now() + 7 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function mapDebtPaymentRow(row: Record<string, unknown>): DebtPaymentRecord {
  return {
    id: Number(row.id),
    debt_id: Number(row.debt_id),
    amount: Number(row.amount || 0),
    paid_at: String(row.paid_at || ''),
    note: String(row.note || ''),
    linked_transaction_id: row.linked_transaction_id != null ? Number(row.linked_transaction_id) : null,
    created_at: String(row.created_at || ''),
  };
}

function mapDebtRow(row: Record<string, unknown>, todayIso = todayVnIsoDate()): DebtRecord {
  const principal = Math.max(0, Number(row.principal_amount || 0));
  const paid = Math.max(0, Number(row.paid_amount || 0));
  const remaining = Math.max(0, principal - paid);
  const status = (String(row.status || 'open') as DebtStatus);
  const dueDate = row.due_date ? String(row.due_date) : null;
  const active = status === 'open' || status === 'partial';
  const soonLimit = addDaysIso(todayIso, 7);
  const isOverdue = Boolean(active && dueDate && dueDate < todayIso);
  const isDueSoon = Boolean(active && dueDate && dueDate >= todayIso && dueDate <= soonLimit);

  return {
    id: Number(row.id),
    direction: (row.direction === 'borrow' ? 'borrow' : 'lend') as DebtDirection,
    counterparty_name: String(row.counterparty_name || ''),
    counterparty_phone: String(row.counterparty_phone || ''),
    title: String(row.title || ''),
    principal_amount: principal,
    paid_amount: paid,
    remaining_amount: remaining,
    interest_rate: Math.max(0, Number(row.interest_rate || 0)),
    status,
    started_at: String(row.started_at || todayIso),
    due_date: dueDate,
    settled_at: row.settled_at ? String(row.settled_at) : null,
    linked_transaction_id: row.linked_transaction_id != null ? Number(row.linked_transaction_id) : null,
    note: String(row.note || ''),
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || ''),
    is_overdue: isOverdue,
    is_due_soon: isDueSoon,
    payments_count: row.payments_count != null ? Number(row.payments_count) : undefined,
  };
}

async function insertDebtLinkedTransaction(
  db: D1Database,
  opts: {
    amount: number;
    transaction_type: 'credit' | 'debit';
    description: string;
    sender_name: string;
    tx_date_iso?: string;
  },
): Promise<number> {
  const nowIso = new Date().toISOString();
  const txDate = opts.tx_date_iso ? `${opts.tx_date_iso.slice(0, 10)}T12:00:00.000Z` : nowIso;
  const ref = `DEBT-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const res = await db
    .prepare(
      `INSERT INTO transactions (
        order_id, reference_code, amount, bank_code, bank_name, account_number,
        sender_name, transaction_type, transaction_date, description, balance_after,
        source, webhook_status, exclude_from_report, raw_data, created_at
      ) VALUES (NULL, ?, ?, 'CASH', 'Sổ Vay/Nợ', NULL, ?, ?, ?, ?, NULL, 'debt', 'no_endpoint', 0, ?, ?)`,
    )
    .bind(
      ref,
      Math.round(opts.amount),
      opts.sender_name || null,
      opts.transaction_type,
      txDate,
      opts.description,
      opts.description,
      nowIso,
    )
    .run();
  return Number(res.meta.last_row_id);
}

export async function listDebts(
  db: D1Database,
  filters?: {
    direction?: string;
    status?: string;
    q?: string;
  },
): Promise<{ items: DebtRecord[]; summary: DebtSummary }> {
  await ensureSchema(db);
  const todayIso = todayVnIsoDate();
  const rowsRes = await db
    .prepare(
      `SELECT d.*,
        (SELECT COUNT(*) FROM debt_payments p WHERE p.debt_id = d.id) AS payments_count
       FROM debts d
       ORDER BY
         CASE WHEN d.status IN ('open', 'partial') THEN 0 ELSE 1 END ASC,
         CASE WHEN d.due_date IS NOT NULL AND d.due_date < ? AND d.status IN ('open', 'partial') THEN 0 ELSE 1 END ASC,
         COALESCE(d.due_date, '9999-12-31') ASC,
         d.id DESC`,
    )
    .bind(todayIso)
    .all();

  const allItems = (rowsRes.results || []).map((r) => mapDebtRow(r as Record<string, unknown>, todayIso));

  const summary: DebtSummary = {
    total_lend_principal: 0,
    total_lend_remaining: 0,
    total_borrow_principal: 0,
    total_borrow_remaining: 0,
    net_balance: 0,
    open_lend_count: 0,
    open_borrow_count: 0,
    overdue_count: 0,
    due_soon_count: 0,
    settled_count: 0,
  };

  for (const item of allItems) {
    if (item.status === 'settled') summary.settled_count += 1;
    if (item.status === 'cancelled') continue;
    if (item.direction === 'lend') {
      summary.total_lend_principal += item.principal_amount;
      summary.total_lend_remaining += item.remaining_amount;
      if (item.status === 'open' || item.status === 'partial') summary.open_lend_count += 1;
    } else {
      summary.total_borrow_principal += item.principal_amount;
      summary.total_borrow_remaining += item.remaining_amount;
      if (item.status === 'open' || item.status === 'partial') summary.open_borrow_count += 1;
    }
    if (item.is_overdue) summary.overdue_count += 1;
    if (item.is_due_soon) summary.due_soon_count += 1;
  }
  summary.net_balance = summary.total_lend_remaining - summary.total_borrow_remaining;

  const dir = filters?.direction?.trim();
  const st = filters?.status?.trim();
  const q = filters?.q?.trim().toLowerCase();

  const filtered = allItems.filter((item) => {
    if (dir === 'lend' || dir === 'borrow') {
      if (item.direction !== dir) return false;
    }
    if (st === 'active') {
      if (item.status !== 'open' && item.status !== 'partial') return false;
    } else if (st === 'overdue') {
      if (!item.is_overdue) return false;
    } else if (st === 'due_soon') {
      if (!item.is_due_soon) return false;
    } else if (st === 'open' || st === 'partial' || st === 'settled' || st === 'cancelled') {
      if (item.status !== st) return false;
    }
    if (q) {
      const hay = `${item.counterparty_name} ${item.counterparty_phone} ${item.title} ${item.note}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return { items: filtered, summary };
}

export async function getDebtById(db: D1Database, id: number): Promise<DebtRecord | null> {
  await ensureSchema(db);
  const row = await db.prepare('SELECT * FROM debts WHERE id = ?').bind(id).first();
  if (!row) return null;
  const paymentsRes = await db
    .prepare('SELECT * FROM debt_payments WHERE debt_id = ? ORDER BY paid_at DESC, id DESC')
    .bind(id)
    .all();
  const debt = mapDebtRow(row as Record<string, unknown>);
  debt.payments = (paymentsRes.results || []).map((r) => mapDebtPaymentRow(r as Record<string, unknown>));
  debt.payments_count = debt.payments.length;
  return debt;
}

export async function createDebt(db: D1Database, input: CreateDebtInput): Promise<DebtRecord> {
  await ensureSchema(db);
  const direction: DebtDirection = input.direction === 'borrow' ? 'borrow' : 'lend';
  const counterpartyName = String(input.counterparty_name || '').trim();
  const title = String(input.title || '').trim();
  const principal = Math.round(Number(input.principal_amount || 0));
  if (!counterpartyName) throw new Error('Vui lòng nhập tên người vay / cho vay');
  if (!title) throw new Error('Vui lòng nhập tiêu đề / nội dung khoản vay');
  if (!Number.isFinite(principal) || principal <= 0) throw new Error('Số tiền gốc phải lớn hơn 0');

  const counterpartyPhone = String(input.counterparty_phone || '').trim();
  const interestRate = Math.max(0, Number(input.interest_rate || 0));
  const startedAt = (input.started_at || todayVnIsoDate()).slice(0, 10);
  const dueDate = input.due_date ? String(input.due_date).slice(0, 10) : null;
  const note = String(input.note || '').trim();
  const nowIso = new Date().toISOString();

  let linkedTxId: number | null = input.linked_transaction_id ? Number(input.linked_transaction_id) : null;
  if (input.create_transaction && !linkedTxId) {
    const txType: 'credit' | 'debit' = direction === 'borrow' ? 'credit' : 'debit';
    const prefix = direction === 'lend' ? 'Cho vay' : 'Đi vay';
    linkedTxId = await insertDebtLinkedTransaction(db, {
      amount: principal,
      transaction_type: txType,
      description: `[${prefix}] ${counterpartyName} - ${title}`,
      sender_name: counterpartyName,
      tx_date_iso: startedAt,
    });
  }

  const ins = await db
    .prepare(
      `INSERT INTO debts (
        direction, counterparty_name, counterparty_phone, title,
        principal_amount, paid_amount, interest_rate, status,
        started_at, due_date, settled_at, linked_transaction_id, note, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 0, ?, 'open', ?, ?, NULL, ?, ?, ?, ?)`,
    )
    .bind(
      direction,
      counterpartyName,
      counterpartyPhone,
      title,
      principal,
      interestRate,
      startedAt,
      dueDate,
      linkedTxId,
      note,
      nowIso,
      nowIso,
    )
    .run();

  const created = await getDebtById(db, Number(ins.meta.last_row_id));
  if (!created) throw new Error('Không thể tạo khoản vay/nợ');
  return created;
}

export async function updateDebt(db: D1Database, id: number, patch: UpdateDebtInput): Promise<DebtRecord | null> {
  await ensureSchema(db);
  const existing = await getDebtById(db, id);
  if (!existing) return null;

  const direction: DebtDirection = patch.direction ? (patch.direction === 'borrow' ? 'borrow' : 'lend') : existing.direction;
  const counterpartyName = patch.counterparty_name !== undefined ? String(patch.counterparty_name).trim() : existing.counterparty_name;
  const counterpartyPhone = patch.counterparty_phone !== undefined ? String(patch.counterparty_phone).trim() : existing.counterparty_phone;
  const title = patch.title !== undefined ? String(patch.title).trim() : existing.title;
  const principal = patch.principal_amount !== undefined ? Math.round(Number(patch.principal_amount)) : existing.principal_amount;
  const interestRate = patch.interest_rate !== undefined ? Math.max(0, Number(patch.interest_rate || 0)) : existing.interest_rate;
  const startedAt = patch.started_at !== undefined ? String(patch.started_at).slice(0, 10) : existing.started_at;
  const dueDate = patch.due_date !== undefined ? (patch.due_date ? String(patch.due_date).slice(0, 10) : null) : existing.due_date;
  const note = patch.note !== undefined ? String(patch.note).trim() : existing.note;

  if (!counterpartyName) throw new Error('Tên đối tác không được để trống');
  if (!title) throw new Error('Tiêu đề khoản vay không được để trống');
  if (!Number.isFinite(principal) || principal <= 0) throw new Error('Số tiền gốc phải lớn hơn 0');

  let nextStatus: DebtStatus = existing.status;
  let settledAt: string | null = existing.settled_at;
  if (patch.status === 'cancelled') {
    nextStatus = 'cancelled';
  } else if (patch.status === 'settled') {
    nextStatus = 'settled';
    settledAt = settledAt || todayVnIsoDate();
  } else if (patch.status === 'open' || existing.status !== 'cancelled') {
    if (existing.paid_amount >= principal) {
      nextStatus = 'settled';
      settledAt = settledAt || todayVnIsoDate();
    } else if (existing.paid_amount > 0) {
      nextStatus = 'partial';
      settledAt = null;
    } else {
      nextStatus = 'open';
      settledAt = null;
    }
  }

  await db
    .prepare(
      `UPDATE debts
       SET direction = ?, counterparty_name = ?, counterparty_phone = ?, title = ?,
           principal_amount = ?, interest_rate = ?, status = ?, started_at = ?,
           due_date = ?, settled_at = ?, note = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      direction,
      counterpartyName,
      counterpartyPhone,
      title,
      principal,
      interestRate,
      nextStatus,
      startedAt,
      dueDate,
      settledAt,
      note,
      new Date().toISOString(),
      id,
    )
    .run();

  return getDebtById(db, id);
}

export async function deleteDebt(db: D1Database, id: number): Promise<boolean> {
  await ensureSchema(db);
  await db.prepare('DELETE FROM debt_payments WHERE debt_id = ?').bind(id).run();
  const res = await db.prepare('DELETE FROM debts WHERE id = ?').bind(id).run();
  return Number(res.meta.changes || 0) > 0;
}

async function recalculateDebtTotals(db: D1Database, debtId: number): Promise<DebtRecord | null> {
  const debtRow = await db.prepare('SELECT * FROM debts WHERE id = ?').bind(debtId).first();
  if (!debtRow) return null;
  const sumRow = await db
    .prepare('SELECT COALESCE(SUM(amount), 0) AS total_paid FROM debt_payments WHERE debt_id = ?')
    .bind(debtId)
    .first();
  const totalPaid = Math.max(0, Number((sumRow as Record<string, unknown> | null)?.total_paid || 0));
  const principal = Math.max(0, Number((debtRow as Record<string, unknown>).principal_amount || 0));
  const currentStatus = String((debtRow as Record<string, unknown>).status || 'open');

  let nextStatus: DebtStatus = currentStatus === 'cancelled' ? 'cancelled' : 'open';
  let settledAt: string | null = null;
  if (currentStatus !== 'cancelled') {
    if (totalPaid >= principal) {
      nextStatus = 'settled';
      settledAt = String((debtRow as Record<string, unknown>).settled_at || todayVnIsoDate());
    } else if (totalPaid > 0) {
      nextStatus = 'partial';
    } else {
      nextStatus = 'open';
    }
  }

  await db
    .prepare('UPDATE debts SET paid_amount = ?, status = ?, settled_at = ?, updated_at = ? WHERE id = ?')
    .bind(totalPaid, nextStatus, settledAt, new Date().toISOString(), debtId)
    .run();

  return getDebtById(db, debtId);
}

export async function addDebtPayment(
  db: D1Database,
  debtId: number,
  input: CreateDebtPaymentInput,
): Promise<DebtRecord | null> {
  await ensureSchema(db);
  const debt = await getDebtById(db, debtId);
  if (!debt) return null;

  const amount = Math.round(Number(input.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Số tiền trả/thu phải lớn hơn 0');

  const paidAt = (input.paid_at || todayVnIsoDate()).slice(0, 10);
  const note = String(input.note || '').trim();
  const nowIso = new Date().toISOString();

  let linkedTxId: number | null = input.linked_transaction_id ? Number(input.linked_transaction_id) : null;
  if (input.create_transaction && !linkedTxId) {
    // Cho vay (lend) -> thu nợ về = credit; Đi vay (borrow) -> trả nợ = debit
    const txType: 'credit' | 'debit' = debt.direction === 'lend' ? 'credit' : 'debit';
    const prefix = debt.direction === 'lend' ? 'Thu nợ' : 'Trả nợ';
    linkedTxId = await insertDebtLinkedTransaction(db, {
      amount,
      transaction_type: txType,
      description: `[${prefix}] ${debt.counterparty_name} - ${debt.title}${note ? ` (${note})` : ''}`,
      sender_name: debt.counterparty_name,
      tx_date_iso: paidAt,
    });
  }

  await db
    .prepare(
      `INSERT INTO debt_payments (debt_id, amount, paid_at, note, linked_transaction_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(debtId, amount, paidAt, note, linkedTxId, nowIso)
    .run();

  return recalculateDebtTotals(db, debtId);
}

export async function deleteDebtPayment(
  db: D1Database,
  debtId: number,
  paymentId: number,
): Promise<DebtRecord | null> {
  await ensureSchema(db);
  const res = await db
    .prepare('DELETE FROM debt_payments WHERE id = ? AND debt_id = ?')
    .bind(paymentId, debtId)
    .run();
  if (Number(res.meta.changes || 0) === 0) return getDebtById(db, debtId);
  return recalculateDebtTotals(db, debtId);
}

export async function exportDebtsCsv(
  db: D1Database,
  filters?: { direction?: string; status?: string; q?: string },
): Promise<string> {
  const { items } = await listDebts(db, filters);
  const esc = (v: unknown): string => {
    const s = String(v ?? '').replace(/\r?\n/g, ' ');
    return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const statusLabel: Record<DebtStatus, string> = {
    open: 'Chưa trả',
    partial: 'Trả một phần',
    settled: 'Đã tất toán',
    cancelled: 'Đã huỷ',
  };
  const header = [
    'ID',
    'Loại',
    'Đối tác',
    'SĐT / Liên hệ',
    'Khoản vay',
    'Tiền gốc',
    'Đã trả/thu',
    'Còn lại',
    'Lãi suất (%/năm)',
    'Trạng thái',
    'Ngày bắt đầu',
    'Hạn trả',
    'Ngày tất toán',
    'Ghi chú',
  ].join(',');
  const lines = items.map((d) =>
    [
      d.id,
      d.direction === 'lend' ? 'Cho vay (Phải thu)' : 'Đi vay (Phải trả)',
      esc(d.counterparty_name),
      esc(d.counterparty_phone),
      esc(d.title),
      d.principal_amount,
      d.paid_amount,
      d.remaining_amount,
      d.interest_rate,
      esc(d.is_overdue ? `${statusLabel[d.status]} (Quá hạn)` : statusLabel[d.status]),
      d.started_at,
      d.due_date || '',
      d.settled_at || '',
      esc(d.note),
    ].join(','),
  );
  return `\uFEFF${[header, ...lines].join('\n')}`;
}

export { mapDeliveryRow, mapTransactionRow, mapWebhookRow };
