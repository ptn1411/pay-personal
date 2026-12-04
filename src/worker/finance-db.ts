import {
  calculateRolloverAmount,
  categorizeTransaction,
  computeBudgetProgress,
  computeCashFlowAnalytics,
  computeFinanceDedupeHash,
  computeGoalProgress,
  maskAccountIdentifier,
  parseFinanceStatementCsv,
} from '../shared/finance-engine';
import {
  DEFAULT_FINANCE_CATEGORIES,
  DEFAULT_NOTIFICATION_PREFS,
  FINANCE_PLAN_LIMITS,
  type AssetRecord,
  type AssetValuationPoint,
  type BillRecord,
  type BudgetRecord,
  type CashFlowAnalyticsReport,
  type DebtPaymentRecord,
  type DebtRecord,
  type FamilyGroupRecord,
  type FamilyMemberRecord,
  type FinanceAccountType,
  type FinanceAlertItem,
  type FinanceBillKind,
  type FinanceCategoryKind,
  type FinanceCategoryRecord,
  type FinanceDashboardSummary,
  type FinanceDebtDirection,
  type FinanceDebtKind,
  type FinanceFeatureKey,
  type FinanceGoalKind,
  type FinanceLocale,
  type FinanceNotificationRecord,
  type FinancePeriod,
  type FinancePlanTier,
  type FinanceRecurringFrequency,
  type FinanceRuleRecord,
  type FinanceTransactionRecord,
  type FinanceTxSource,
  type FinanceTxType,
  type FinanceUserProfile,
  type FinancialAccountRecord,
  type NotificationPrefs,
  type RecurringTransactionRecord,
  type SavingsGoalRecord,
  type TransactionAttachmentRecord,
  type TxEditHistoryEntry,
} from '../shared/finance-types';
import type { TransactionRecord } from '../shared/types';
import { escapeHtml, sendTelegramMessage } from './dispatcher';
import type { Env } from './env';
import { encryptSensitiveField, hashIpForAudit, hashPasswordPbkdf2, newFinanceId } from './finance-crypto';

const initializedFinanceDbs = new WeakSet<object>();

export const FINANCE_DDL_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT,
    password_salt TEXT,
    plan_tier TEXT NOT NULL DEFAULT 'free',
    locale TEXT NOT NULL DEFAULT 'vi',
    currency TEXT NOT NULL DEFAULT 'VND',
    notification_prefs_json TEXT NOT NULL DEFAULT '{"new_transaction":true,"new_income":true,"budget_exceeded":true,"bill_due":true,"debt_due":true,"goal_milestone":true,"sync_error":true,"channels":{"in_app":true,"telegram":true,"email":false,"web_push":false}}',
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS family_groups (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    invite_code TEXT NOT NULL UNIQUE,
    shared_fund_balance INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'VND',
    privacy_mode TEXT NOT NULL DEFAULT 'strict',
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS family_members (
    id TEXT PRIMARY KEY,
    family_group_id TEXT NOT NULL REFERENCES family_groups(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    invited_email TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    status TEXT NOT NULL DEFAULT 'active',
    joined_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE(family_group_id, invited_email)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_family_members_user ON family_members(user_id, status)`,
  `CREATE TABLE IF NOT EXISTS financial_accounts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    family_group_id TEXT REFERENCES family_groups(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    provider_name TEXT NOT NULL,
    provider_code TEXT,
    account_type TEXT NOT NULL DEFAULT 'bank',
    currency TEXT NOT NULL DEFAULT 'VND',
    balance INTEGER NOT NULL DEFAULT 0,
    initial_balance INTEGER NOT NULL DEFAULT 0,
    masked_number TEXT,
    connection_status TEXT NOT NULL DEFAULT 'manual',
    last_synced_at TEXT,
    legacy_bank_account_id INTEGER,
    is_archived INTEGER NOT NULL DEFAULT 0,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_fin_accounts_user ON financial_accounts(user_id, deleted_at, is_archived)`,
  `CREATE INDEX IF NOT EXISTS idx_fin_accounts_legacy ON financial_accounts(user_id, legacy_bank_account_id)`,
  `CREATE INDEX IF NOT EXISTS idx_fin_accounts_family ON financial_accounts(family_group_id, deleted_at)`,
  `CREATE TABLE IF NOT EXISTS bank_connections (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES financial_accounts(id) ON DELETE CASCADE,
    source_type TEXT NOT NULL DEFAULT 'email',
    provider_code TEXT,
    encrypted_identifier TEXT,
    account_suffix TEXT,
    sync_status TEXT NOT NULL DEFAULT 'active',
    last_synced_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bank_connections_user ON bank_connections(user_id, account_id)`,
  `CREATE TABLE IF NOT EXISTS transaction_categories (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    parent_id TEXT REFERENCES transaction_categories(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    name_en TEXT,
    kind TEXT NOT NULL DEFAULT 'expense',
    icon TEXT NOT NULL DEFAULT 'tag',
    color TEXT NOT NULL DEFAULT '#1d70e8',
    is_system INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tx_categories_user ON transaction_categories(user_id, kind, deleted_at)`,
  `CREATE TABLE IF NOT EXISTS transaction_rules (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category_id TEXT NOT NULL REFERENCES transaction_categories(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    match_field TEXT NOT NULL DEFAULT 'any',
    pattern TEXT NOT NULL,
    tx_type TEXT,
    priority INTEGER NOT NULL DEFAULT 10,
    is_active INTEGER NOT NULL DEFAULT 1,
    hit_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tx_rules_user ON transaction_rules(user_id, is_active, priority)`,
  `CREATE TABLE IF NOT EXISTS recurring_transactions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES financial_accounts(id) ON DELETE CASCADE,
    to_account_id TEXT REFERENCES financial_accounts(id) ON DELETE SET NULL,
    category_id TEXT REFERENCES transaction_categories(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'VND',
    tx_type TEXT NOT NULL DEFAULT 'expense',
    frequency TEXT NOT NULL DEFAULT 'monthly',
    next_run_date TEXT NOT NULL,
    last_run_at TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    notes TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_recurring_tx_due ON recurring_transactions(user_id, is_active, next_run_date)`,
  `CREATE TABLE IF NOT EXISTS finance_transactions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES financial_accounts(id) ON DELETE CASCADE,
    transfer_to_account_id TEXT REFERENCES financial_accounts(id) ON DELETE SET NULL,
    transfer_peer_tx_id TEXT,
    legacy_tx_id INTEGER,
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'VND',
    tx_type TEXT NOT NULL,
    transfer_direction TEXT,
    category_id TEXT REFERENCES transaction_categories(id) ON DELETE SET NULL,
    description TEXT NOT NULL DEFAULT '',
    counterparty TEXT,
    transacted_at TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual',
    bank_ref_id TEXT,
    dedupe_hash TEXT NOT NULL,
    verification_status TEXT NOT NULL DEFAULT 'verified',
    notes TEXT,
    recurring_id TEXT REFERENCES recurring_transactions(id) ON DELETE SET NULL,
    family_group_id TEXT REFERENCES family_groups(id) ON DELETE SET NULL,
    edit_history_json TEXT NOT NULL DEFAULT '[]',
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE(user_id, dedupe_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_fin_tx_user_date ON finance_transactions(user_id, transacted_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_fin_tx_account_date ON finance_transactions(user_id, account_id, transacted_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_fin_tx_category ON finance_transactions(user_id, category_id)`,
  `CREATE INDEX IF NOT EXISTS idx_fin_tx_legacy ON finance_transactions(user_id, legacy_tx_id)`,
  `CREATE INDEX IF NOT EXISTS idx_fin_tx_family ON finance_transactions(family_group_id, transacted_at DESC)`,
  `CREATE TABLE IF NOT EXISTS transaction_attachments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    transaction_id TEXT NOT NULL REFERENCES finance_transactions(id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    data_url TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tx_attachments_tx ON transaction_attachments(user_id, transaction_id)`,
  `CREATE TABLE IF NOT EXISTS budgets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    family_group_id TEXT REFERENCES family_groups(id) ON DELETE SET NULL,
    month TEXT NOT NULL,
    name TEXT NOT NULL,
    total_limit INTEGER NOT NULL DEFAULT 0,
    rollover_enabled INTEGER NOT NULL DEFAULT 0,
    rollover_amount INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'VND',
    alert_thresholds_json TEXT NOT NULL DEFAULT '[50,80,100]',
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_budgets_user_month ON budgets(user_id, month, deleted_at)`,
  `CREATE TABLE IF NOT EXISTS budget_categories (
    id TEXT PRIMARY KEY,
    budget_id TEXT NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category_id TEXT NOT NULL REFERENCES transaction_categories(id) ON DELETE CASCADE,
    limit_amount INTEGER NOT NULL,
    rollover_amount INTEGER NOT NULL DEFAULT 0,
    alerted_level INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE(budget_id, category_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_budget_categories_budget ON budget_categories(budget_id, user_id)`,
  `CREATE TABLE IF NOT EXISTS bills (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    family_group_id TEXT REFERENCES family_groups(id) ON DELETE SET NULL,
    account_id TEXT REFERENCES financial_accounts(id) ON DELETE SET NULL,
    category_id TEXT REFERENCES transaction_categories(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    bill_kind TEXT NOT NULL DEFAULT 'other',
    expected_amount INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'VND',
    due_date TEXT NOT NULL,
    billing_cycle TEXT NOT NULL DEFAULT 'monthly',
    remind_days_before INTEGER NOT NULL DEFAULT 3,
    status TEXT NOT NULL DEFAULT 'pending',
    last_paid_at TEXT,
    notes TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bills_user_due ON bills(user_id, status, due_date)`,
  `CREATE TABLE IF NOT EXISTS savings_goals (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    family_group_id TEXT REFERENCES family_groups(id) ON DELETE SET NULL,
    linked_account_id TEXT REFERENCES financial_accounts(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    goal_kind TEXT NOT NULL DEFAULT 'custom',
    target_amount INTEGER NOT NULL,
    current_amount INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'VND',
    start_date TEXT NOT NULL,
    target_date TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    notes TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_savings_goals_user ON savings_goals(user_id, status, deleted_at)`,
  `CREATE TABLE IF NOT EXISTS savings_contributions (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES savings_goals(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT REFERENCES financial_accounts(id) ON DELETE SET NULL,
    transaction_id TEXT REFERENCES finance_transactions(id) ON DELETE SET NULL,
    amount INTEGER NOT NULL,
    contributed_at TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_savings_contrib_goal ON savings_contributions(goal_id, user_id)`,
  `CREATE TABLE IF NOT EXISTS debts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    debt_kind TEXT NOT NULL DEFAULT 'bank_loan',
    direction TEXT NOT NULL DEFAULT 'payable',
    principal_amount INTEGER NOT NULL,
    current_balance INTEGER NOT NULL,
    interest_bps INTEGER NOT NULL DEFAULT 0,
    minimum_monthly_payment INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'VND',
    start_date TEXT NOT NULL,
    due_date TEXT,
    counterparty TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    notes TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_debts_user ON debts(user_id, direction, status, deleted_at)`,
  `CREATE TABLE IF NOT EXISTS debt_payments (
    id TEXT PRIMARY KEY,
    debt_id TEXT NOT NULL REFERENCES debts(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT REFERENCES financial_accounts(id) ON DELETE SET NULL,
    transaction_id TEXT REFERENCES finance_transactions(id) ON DELETE SET NULL,
    total_amount INTEGER NOT NULL,
    principal_amount INTEGER NOT NULL,
    interest_amount INTEGER NOT NULL,
    balance_after INTEGER NOT NULL,
    paid_at TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_debt_payments_debt ON debt_payments(debt_id, user_id)`,
  `CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    linked_account_id TEXT REFERENCES financial_accounts(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    asset_kind TEXT NOT NULL DEFAULT 'other',
    current_value INTEGER NOT NULL,
    purchase_value INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'VND',
    acquired_at TEXT,
    valuation_history_json TEXT NOT NULL DEFAULT '[]',
    notes TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_assets_user ON assets(user_id, asset_kind, deleted_at)`,
  `CREATE TABLE IF NOT EXISTS account_snapshots (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT REFERENCES financial_accounts(id) ON DELETE CASCADE,
    snapshot_date TEXT NOT NULL,
    balance INTEGER NOT NULL,
    total_assets INTEGER NOT NULL DEFAULT 0,
    total_debts INTEGER NOT NULL DEFAULT 0,
    net_worth INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE(user_id, account_id, snapshot_date)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_account_snapshots_user_date ON account_snapshots(user_id, snapshot_date DESC)`,
  `CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info',
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    related_entity_type TEXT,
    related_entity_id TEXT,
    is_read INTEGER NOT NULL DEFAULT 0,
    channels_sent_json TEXT NOT NULL DEFAULT '["in_app"]',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS import_jobs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES financial_accounts(id) ON DELETE CASCADE,
    source_format TEXT NOT NULL DEFAULT 'csv',
    file_name TEXT NOT NULL,
    total_rows INTEGER NOT NULL DEFAULT 0,
    imported_count INTEGER NOT NULL DEFAULT 0,
    duplicate_count INTEGER NOT NULL DEFAULT 0,
    transfer_count INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'completed',
    errors_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_import_jobs_user ON import_jobs(user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    ip_hash TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id, created_at DESC)`,
];

export class FinanceServiceError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function ensureFinanceSchema(db: D1Database): Promise<void> {
  if (initializedFinanceDbs.has(db as unknown as object)) return;
  for (const sql of FINANCE_DDL_STATEMENTS) {
    await db.prepare(sql).run();
  }
  initializedFinanceDbs.add(db as unknown as object);
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapUserRow(row: Record<string, unknown>): FinanceUserProfile {
  const tier = String(row.plan_tier || 'free') as FinancePlanTier;
  const prefs = safeJsonParse<Partial<NotificationPrefs>>(row.notification_prefs_json, {});
  return {
    id: String(row.id),
    email: String(row.email),
    display_name: String(row.display_name || 'Người dùng'),
    plan_tier: tier in FINANCE_PLAN_LIMITS ? tier : 'free',
    locale: row.locale === 'en' ? 'en' : 'vi',
    currency: String(row.currency || 'VND'),
    notification_prefs: {
      ...DEFAULT_NOTIFICATION_PREFS,
      ...prefs,
      channels: { ...DEFAULT_NOTIFICATION_PREFS.channels, ...(prefs.channels || {}) },
    },
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapAccountRow(row: Record<string, unknown>): FinancialAccountRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    family_group_id: row.family_group_id ? String(row.family_group_id) : null,
    name: String(row.name),
    provider_name: String(row.provider_name || 'Khác'),
    provider_code: row.provider_code ? String(row.provider_code) : null,
    account_type: (row.account_type ? String(row.account_type) : 'bank') as FinanceAccountType,
    currency: String(row.currency || 'VND'),
    balance: Number(row.balance || 0),
    initial_balance: Number(row.initial_balance || 0),
    masked_number: row.masked_number ? String(row.masked_number) : null,
    connection_status: (row.connection_status ? String(row.connection_status) : 'manual') as FinancialAccountRecord['connection_status'],
    last_synced_at: row.last_synced_at ? String(row.last_synced_at) : null,
    legacy_bank_account_id: row.legacy_bank_account_id !== null && row.legacy_bank_account_id !== undefined ? Number(row.legacy_bank_account_id) : null,
    is_archived: Boolean(row.is_archived),
    total_inflow: row.total_inflow !== undefined ? Number(row.total_inflow) : undefined,
    total_outflow: row.total_outflow !== undefined ? Number(row.total_outflow) : undefined,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapCategoryRow(row: Record<string, unknown>): FinanceCategoryRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    parent_id: row.parent_id ? String(row.parent_id) : null,
    name: String(row.name),
    name_en: row.name_en ? String(row.name_en) : null,
    kind: row.kind === 'income' ? 'income' : 'expense',
    icon: String(row.icon || 'tag'),
    color: String(row.color || '#1d70e8'),
    is_system: Boolean(row.is_system),
    sort_order: Number(row.sort_order || 0),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapRuleRow(row: Record<string, unknown>): FinanceRuleRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    category_id: String(row.category_id),
    name: String(row.name),
    match_field: (row.match_field === 'description' || row.match_field === 'counterparty' ? row.match_field : 'any'),
    pattern: String(row.pattern),
    tx_type: row.tx_type ? (String(row.tx_type) as FinanceTxType) : null,
    priority: Number(row.priority || 10),
    is_active: Boolean(row.is_active),
    hit_count: Number(row.hit_count || 0),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapFinanceTxRow(row: Record<string, unknown>): FinanceTransactionRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    account_id: String(row.account_id),
    transfer_to_account_id: row.transfer_to_account_id ? String(row.transfer_to_account_id) : null,
    transfer_peer_tx_id: row.transfer_peer_tx_id ? String(row.transfer_peer_tx_id) : null,
    legacy_tx_id: row.legacy_tx_id !== null && row.legacy_tx_id !== undefined ? Number(row.legacy_tx_id) : null,
    amount: Number(row.amount || 0),
    currency: String(row.currency || 'VND'),
    tx_type: (row.tx_type ? String(row.tx_type) : 'expense') as FinanceTxType,
    transfer_direction: row.transfer_direction === 'in' || row.transfer_direction === 'out' ? row.transfer_direction : null,
    category_id: row.category_id ? String(row.category_id) : null,
    description: String(row.description || ''),
    counterparty: row.counterparty ? String(row.counterparty) : null,
    transacted_at: String(row.transacted_at),
    source: (row.source ? String(row.source) : 'manual') as FinanceTxSource,
    bank_ref_id: row.bank_ref_id ? String(row.bank_ref_id) : null,
    dedupe_hash: String(row.dedupe_hash),
    verification_status: (row.verification_status ? String(row.verification_status) : 'verified') as FinanceTransactionRecord['verification_status'],
    notes: row.notes ? String(row.notes) : null,
    recurring_id: row.recurring_id ? String(row.recurring_id) : null,
    family_group_id: row.family_group_id ? String(row.family_group_id) : null,
    edit_history: safeJsonParse<TxEditHistoryEntry[]>(row.edit_history_json, []),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapBillRow(row: Record<string, unknown>): BillRecord {
  const dueDate = String(row.due_date);
  const nowVn = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const daysDiff = Math.round(
    (new Date(`${dueDate}T00:00:00Z`).getTime() - new Date(`${nowVn}T00:00:00Z`).getTime()) / 86_400_000,
  );
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    family_group_id: row.family_group_id ? String(row.family_group_id) : null,
    account_id: row.account_id ? String(row.account_id) : null,
    category_id: row.category_id ? String(row.category_id) : null,
    name: String(row.name),
    bill_kind: String(row.bill_kind || 'other') as FinanceBillKind,
    expected_amount: Number(row.expected_amount || 0),
    currency: String(row.currency || 'VND'),
    due_date: dueDate,
    billing_cycle: String(row.billing_cycle || 'monthly') as BillRecord['billing_cycle'],
    remind_days_before: Number(row.remind_days_before || 3),
    status: String(row.status || 'pending') as BillRecord['status'],
    last_paid_at: row.last_paid_at ? String(row.last_paid_at) : null,
    notes: row.notes ? String(row.notes) : null,
    days_until_due: daysDiff,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapDebtRow(row: Record<string, unknown>): DebtRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    name: String(row.name),
    debt_kind: String(row.debt_kind || 'bank_loan') as FinanceDebtKind,
    direction: row.direction === 'receivable' ? 'receivable' : 'payable',
    principal_amount: Number(row.principal_amount || 0),
    current_balance: Number(row.current_balance || 0),
    interest_bps: Number(row.interest_bps || 0),
    minimum_monthly_payment: Number(row.minimum_monthly_payment || 0),
    currency: String(row.currency || 'VND'),
    start_date: String(row.start_date),
    due_date: row.due_date ? String(row.due_date) : null,
    counterparty: row.counterparty ? String(row.counterparty) : null,
    status: row.status === 'paid_off' ? 'paid_off' : 'active',
    notes: row.notes ? String(row.notes) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapAssetRow(row: Record<string, unknown>): AssetRecord {
  return {
    id: String(row.id),
    user_id: String(row.user_id),
    linked_account_id: row.linked_account_id ? String(row.linked_account_id) : null,
    name: String(row.name),
    asset_kind: String(row.asset_kind || 'other') as AssetRecord['asset_kind'],
    current_value: Number(row.current_value || 0),
    purchase_value: Number(row.purchase_value || 0),
    currency: String(row.currency || 'VND'),
    acquired_at: row.acquired_at ? String(row.acquired_at) : null,
    valuation_history: safeJsonParse<AssetValuationPoint[]>(row.valuation_history_json, []),
    notes: row.notes ? String(row.notes) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function addIntervalToIsoDate(isoDate: string, freq: FinanceRecurringFrequency): string {
  const clean = isoDate.slice(0, 10);
  const d = new Date(`${clean}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  if (freq === 'daily') d.setUTCDate(d.getUTCDate() + 1);
  else if (freq === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  else if (freq === 'quarterly') d.setUTCMonth(d.getUTCMonth() + 3);
  else if (freq === 'yearly') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}

export function assertPlanAllows(tier: FinancePlanTier, feature: FinanceFeatureKey): void {
  const cap = FINANCE_PLAN_LIMITS[tier] || FINANCE_PLAN_LIMITS.free;
  if (!cap[feature]) {
    throw new FinanceServiceError(
      403,
      `Tính năng này yêu cầu nâng cấp từ gói ${cap.name}. Mở Cài đặt -> Gói dịch vụ để kích hoạt.`,
    );
  }
}

export async function recordFinanceAudit(
  db: D1Database,
  params: {
    userId: string;
    actorUserId?: string;
    action: string;
    entityType: string;
    entityId?: string | null;
    metadata?: Record<string, unknown>;
    clientIp?: string;
  },
): Promise<void> {
  const id = newFinanceId('aud');
  const ipHash = params.clientIp ? await hashIpForAudit(params.clientIp) : null;
  await db
    .prepare(
      `INSERT INTO audit_logs (id, user_id, actor_user_id, action, entity_type, entity_id, metadata_json, ip_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      params.userId,
      params.actorUserId || params.userId,
      params.action,
      params.entityType,
      params.entityId || null,
      JSON.stringify(params.metadata || {}),
      ipHash,
      new Date().toISOString(),
    )
    .run();
}

export async function seedUserCategories(db: D1Database, userId: string): Promise<void> {
  const existing = await db
    .prepare('SELECT COUNT(*) as cnt FROM transaction_categories WHERE user_id = ? AND deleted_at IS NULL')
    .bind(userId)
    .first<{ cnt: number }>();
  if ((existing?.cnt || 0) > 0) return;

  const now = new Date().toISOString();
  const statements = DEFAULT_FINANCE_CATEGORIES.map((cat, idx) =>
    db
      .prepare(
        `INSERT OR IGNORE INTO transaction_categories (
          id, user_id, parent_id, name, name_en, kind, icon, color, is_system, sort_order, created_at, updated_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .bind(`${userId}_cat_${cat.slug}`, userId, cat.name, cat.name_en, cat.kind, cat.icon, cat.color, idx + 1, now, now),
  );
  await db.batch(statements);
}

export async function getFinanceUserById(db: D1Database, userId: string): Promise<FinanceUserProfile | null> {
  await ensureFinanceSchema(db);
  const row = await db
    .prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL')
    .bind(userId)
    .first<Record<string, unknown>>();
  return row ? mapUserRow(row) : null;
}

export async function hasPendingFamilyInviteForEmail(db: D1Database, email: string): Promise<boolean> {
  await ensureFinanceSchema(db);
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return false;
  const row = await db
    .prepare(
      `SELECT fm.id
       FROM family_members fm
       JOIN family_groups fg ON fg.id = fm.family_group_id
       WHERE LOWER(fm.invited_email) = LOWER(?)
         AND fm.user_id IS NULL
         AND fm.status = 'invited'
         AND fg.deleted_at IS NULL
       LIMIT 1`,
    )
    .bind(cleanEmail)
    .first<{ id: string }>();
  return Boolean(row?.id);
}

export async function createFinanceUser(
  db: D1Database,
  params: {
    email: string;
    password: string;
    display_name?: string;
    plan_tier?: FinancePlanTier;
    locale?: FinanceLocale;
  },
): Promise<FinanceUserProfile> {
  await ensureFinanceSchema(db);
  const cleanEmail = params.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new FinanceServiceError(400, 'Email không đúng định dạng');
  }
  if (!params.password || params.password.length < 8) {
    throw new FinanceServiceError(400, 'Mật khẩu phải có ít nhất 8 ký tự');
  }

  const existing = await db
    .prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND deleted_at IS NULL')
    .bind(cleanEmail)
    .first<{ id: string }>();
  if (existing) {
    throw new FinanceServiceError(409, 'Email này đã được đăng ký tài khoản Pay Finance');
  }

  const userId = newFinanceId('usr');
  const { hashHex, saltHex } = await hashPasswordPbkdf2(params.password);
  const now = new Date().toISOString();
  const tier: FinancePlanTier = params.plan_tier && params.plan_tier in FINANCE_PLAN_LIMITS ? params.plan_tier : 'free';
  const locale: FinanceLocale = params.locale === 'en' ? 'en' : 'vi';

  await db
    .prepare(
      `INSERT INTO users (id, email, display_name, password_hash, password_salt, plan_tier, locale, currency, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'VND', ?, ?)`,
    )
    .bind(
      userId,
      cleanEmail,
      (params.display_name || cleanEmail.split('@')[0]).trim().slice(0, 80),
      hashHex,
      saltHex,
      tier,
      locale,
      now,
      now,
    )
    .run();

  await seedUserCategories(db, userId);

  // Link any pending family invitations addressed to this email
  await db
    .prepare("UPDATE family_members SET user_id = ?, status = 'active', joined_at = ?, updated_at = ? WHERE LOWER(invited_email) = LOWER(?) AND user_id IS NULL")
    .bind(userId, now, now, cleanEmail)
    .run();

  const created = await getFinanceUserById(db, userId);
  if (!created) throw new FinanceServiceError(500, 'Không thể khởi tạo hồ sơ người dùng');
  return created;
}

export async function ensureOwnerFinanceProfile(
  db: D1Database,
  email?: string | null,
  cryptoSecret = 'owner-local-key',
): Promise<FinanceUserProfile> {
  await ensureFinanceSchema(db);
  const ownerId = 'usr_owner';
  const now = new Date().toISOString();
  const cleanEmail = (email && email.includes('@') ? email : 'owner@paypersonal.local').toLowerCase();

  let row = await db
    .prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL')
    .bind(ownerId)
    .first<Record<string, unknown>>();

  if (!row) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO users (id, email, display_name, plan_tier, locale, currency, created_at, updated_at)
         VALUES (?, ?, ?, 'family', 'vi', 'VND', ?, ?)`,
      )
      .bind(ownerId, cleanEmail, 'Chủ tài khoản Pay Personal', now, now)
      .run();
    row = await db
      .prepare('SELECT * FROM users WHERE id = ?')
      .bind(ownerId)
      .first<Record<string, unknown>>();
  }

  await seedUserCategories(db, ownerId);

  // Auto-link any legacy bank_accounts created in Pay Personal Settings if not linked yet
  const legacyAccounts = await db
    .prepare('SELECT * FROM bank_accounts ORDER BY is_default DESC, id ASC')
    .all<Record<string, unknown>>();

  for (const leg of legacyAccounts.results) {
    const legId = Number(leg.id);
    const already = await db
      .prepare('SELECT id FROM financial_accounts WHERE user_id = ? AND legacy_bank_account_id = ? LIMIT 1')
      .bind(ownerId, legId)
      .first<{ id: string }>();
    if (already) continue;

    const accId = newFinanceId('acc');
    const accNum = String(leg.account_number || '');
    const bankCode = String(leg.bank_code || '');
    const bankName = String(leg.bank_name || bankCode);
    const holder = String(leg.account_holder || '');
    const masked = maskAccountIdentifier(accNum);

    await db
      .prepare(
        `INSERT INTO financial_accounts (
          id, user_id, name, provider_name, provider_code, account_type, currency,
          balance, initial_balance, masked_number, connection_status, last_synced_at,
          legacy_bank_account_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'bank', 'VND', 0, 0, ?, 'connected', ?, ?, ?, ?)`,
      )
      .bind(
        accId,
        ownerId,
        `${bankName} (${masked || holder})`.slice(0, 80),
        bankName,
        bankCode,
        masked || null,
        now,
        legId,
        now,
        now,
      )
      .run();

    const encryptedId = accNum ? await encryptSensitiveField(accNum, cryptoSecret) : '';
    await db
      .prepare(
        `INSERT INTO bank_connections (
          id, user_id, account_id, source_type, provider_code, encrypted_identifier, account_suffix, sync_status, last_synced_at, created_at, updated_at
        ) VALUES (?, ?, ?, 'email', ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .bind(newFinanceId('con'), ownerId, accId, bankCode, encryptedId, accNum.slice(-4), now, now, now)
      .run();
  }

  if (!row) throw new FinanceServiceError(500, 'Không khởi tạo được tài khoản Pay Finance');
  return mapUserRow(row);
}

export async function updateFinanceUserProfile(
  db: D1Database,
  userId: string,
  patch: {
    display_name?: string;
    locale?: FinanceLocale;
    currency?: string;
    plan_tier?: FinancePlanTier;
    notification_prefs?: Partial<NotificationPrefs>;
  },
): Promise<FinanceUserProfile> {
  const current = await getFinanceUserById(db, userId);
  if (!current) throw new FinanceServiceError(404, 'Không tìm thấy tài khoản người dùng');

  const now = new Date().toISOString();
  const nextName = patch.display_name !== undefined ? patch.display_name.trim().slice(0, 80) || current.display_name : current.display_name;
  const nextLocale: FinanceLocale = patch.locale === 'en' ? 'en' : patch.locale === 'vi' ? 'vi' : current.locale;
  const nextCurrency = patch.currency ? String(patch.currency).trim().toUpperCase().slice(0, 6) || 'VND' : current.currency;
  const nextTier: FinancePlanTier =
    patch.plan_tier && patch.plan_tier in FINANCE_PLAN_LIMITS ? patch.plan_tier : current.plan_tier;
  const nextPrefs: NotificationPrefs = patch.notification_prefs
    ? {
        ...current.notification_prefs,
        ...patch.notification_prefs,
        channels: {
          ...current.notification_prefs.channels,
          ...(patch.notification_prefs.channels || {}),
        },
      }
    : current.notification_prefs;

  await db
    .prepare(
      `UPDATE users SET display_name = ?, locale = ?, currency = ?, plan_tier = ?, notification_prefs_json = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(nextName, nextLocale, nextCurrency, nextTier, JSON.stringify(nextPrefs), now, userId)
    .run();

  return (await getFinanceUserById(db, userId))!;
}

export async function listFinancialAccounts(db: D1Database, userId: string): Promise<FinancialAccountRecord[]> {
  await ensureFinanceSchema(db);
  const { results } = await db
    .prepare(
      `SELECT a.*,
        COALESCE((SELECT SUM(t.amount) FROM finance_transactions t WHERE t.account_id = a.id AND t.deleted_at IS NULL AND (t.tx_type = 'income' OR (t.tx_type = 'transfer' AND t.transfer_direction = 'in'))), 0) AS total_inflow,
        COALESCE((SELECT SUM(t.amount) FROM finance_transactions t WHERE t.account_id = a.id AND t.deleted_at IS NULL AND (t.tx_type = 'expense' OR (t.tx_type = 'transfer' AND t.transfer_direction = 'out'))), 0) AS total_outflow
       FROM financial_accounts a
       WHERE a.user_id = ? AND a.deleted_at IS NULL
       ORDER BY a.is_archived ASC, a.created_at ASC`,
    )
    .bind(userId)
    .all<Record<string, unknown>>();
  return results.map(mapAccountRow);
}

export async function createFinancialAccount(
  db: D1Database,
  user: FinanceUserProfile,
  input: {
    name: string;
    provider_name?: string;
    provider_code?: string | null;
    account_type: FinanceAccountType;
    currency?: string;
    initial_balance?: number;
    account_number?: string;
    connection_source?: string;
  },
  cryptoSecret = 'pf-account-secret',
): Promise<FinancialAccountRecord> {
  const existing = await listFinancialAccounts(db, user.id);
  const limit = FINANCE_PLAN_LIMITS[user.plan_tier].maxAccounts;
  if (limit > 0 && existing.filter((a) => !a.is_archived).length >= limit) {
    throw new FinanceServiceError(
      403,
      `Gói ${FINANCE_PLAN_LIMITS[user.plan_tier].name} chỉ hỗ trợ tối đa ${limit} tài khoản. Hãy nâng cấp Plus/Pro để thêm không giới hạn.`,
    );
  }

  const name = String(input.name || '').trim().slice(0, 80);
  if (!name) throw new FinanceServiceError(400, 'Vui lòng nhập tên tài khoản');

  const initBal = Math.round(Number(input.initial_balance || 0));
  if (!Number.isFinite(initBal)) throw new FinanceServiceError(400, 'Số dư ban đầu không hợp lệ');

  const accId = newFinanceId('acc');
  const now = new Date().toISOString();
  const rawAccNum = String(input.account_number || '').trim();
  const masked = maskAccountIdentifier(rawAccNum);
  const connStatus = input.connection_source && input.connection_source !== 'manual' ? 'connected' : 'manual';

  await db
    .prepare(
      `INSERT INTO financial_accounts (
        id, user_id, name, provider_name, provider_code, account_type, currency,
        balance, initial_balance, masked_number, connection_status, last_synced_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      accId,
      user.id,
      name,
      (input.provider_name || 'Tài khoản cá nhân').trim().slice(0, 60),
      input.provider_code ? input.provider_code.trim().toUpperCase().slice(0, 20) : null,
      input.account_type || 'bank',
      (input.currency || user.currency || 'VND').toUpperCase().slice(0, 6),
      initBal,
      initBal,
      masked || null,
      connStatus,
      connStatus === 'connected' ? now : null,
      now,
      now,
    )
    .run();

  if (connStatus === 'connected' || rawAccNum) {
    const encrypted = rawAccNum ? await encryptSensitiveField(rawAccNum, cryptoSecret) : '';
    await db
      .prepare(
        `INSERT INTO bank_connections (
          id, user_id, account_id, source_type, provider_code, encrypted_identifier, account_suffix, sync_status, last_synced_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .bind(
        newFinanceId('con'),
        user.id,
        accId,
        input.connection_source || 'manual',
        input.provider_code ? input.provider_code.trim().toUpperCase().slice(0, 20) : null,
        encrypted,
        rawAccNum.slice(-4) || null,
        now,
        now,
        now,
      )
      .run();
  }

  await upsertDailyAccountSnapshot(db, user.id, accId);
  await recordFinanceAudit(db, {
    userId: user.id,
    action: 'account.create',
    entityType: 'financial_accounts',
    entityId: accId,
    metadata: { account_type: input.account_type },
  });

  const rows = await listFinancialAccounts(db, user.id);
  return rows.find((r) => r.id === accId)!;
}

async function assertFamilyGroupAccess(
  db: D1Database,
  userId: string,
  familyGroupId: string | null | undefined,
): Promise<void> {
  const cleanId = familyGroupId?.trim();
  if (!cleanId) return;
  const row = await db
    .prepare(
      `SELECT fg.id
       FROM family_groups fg
       LEFT JOIN family_members fm ON fm.family_group_id = fg.id AND fm.user_id = ? AND fm.status = 'active'
       WHERE fg.id = ? AND fg.deleted_at IS NULL
         AND (fg.owner_user_id = ? OR fm.user_id IS NOT NULL)
       LIMIT 1`,
    )
    .bind(userId, cleanId, userId)
    .first<{ id: string }>();
  if (!row) {
    throw new FinanceServiceError(403, 'Bạn không có quyền gắn dữ liệu vào nhóm gia đình này');
  }
}

async function assertAccountOwned(
  db: D1Database,
  userId: string,
  accountId: string | null | undefined,
): Promise<void> {
  const cleanId = accountId?.trim();
  if (!cleanId) return;
  const row = await db
    .prepare('SELECT id FROM financial_accounts WHERE id = ? AND user_id = ? AND deleted_at IS NULL LIMIT 1')
    .bind(cleanId, userId)
    .first<{ id: string }>();
  if (!row) {
    throw new FinanceServiceError(404, 'Không tìm thấy tài khoản thuộc quyền sở hữu của bạn');
  }
}

async function assertCategoryOwned(
  db: D1Database,
  userId: string,
  categoryId: string | null | undefined,
): Promise<void> {
  const cleanId = categoryId?.trim();
  if (!cleanId) return;
  const row = await db
    .prepare('SELECT id FROM transaction_categories WHERE id = ? AND user_id = ? AND deleted_at IS NULL LIMIT 1')
    .bind(cleanId, userId)
    .first<{ id: string }>();
  if (!row) {
    throw new FinanceServiceError(404, 'Không tìm thấy danh mục hợp lệ của bạn');
  }
}

export async function updateFinancialAccount(
  db: D1Database,
  userId: string,
  accountId: string,
  patch: { name?: string; provider_name?: string; is_archived?: boolean; family_group_id?: string | null },
): Promise<FinancialAccountRecord> {
  const row = await db
    .prepare('SELECT * FROM financial_accounts WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(accountId, userId)
    .first<Record<string, unknown>>();
  if (!row) throw new FinanceServiceError(404, 'Không tìm thấy tài khoản tài chính');

  if (patch.family_group_id) {
    await assertFamilyGroupAccess(db, userId, patch.family_group_id);
  }

  const now = new Date().toISOString();
  const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 80) || String(row.name) : String(row.name);
  const nextProv =
    patch.provider_name !== undefined ? patch.provider_name.trim().slice(0, 60) || String(row.provider_name) : String(row.provider_name);
  const nextArch = patch.is_archived !== undefined ? (patch.is_archived ? 1 : 0) : Number(row.is_archived || 0);
  const nextFam = patch.family_group_id !== undefined ? patch.family_group_id : (row.family_group_id ? String(row.family_group_id) : null);

  await db
    .prepare('UPDATE financial_accounts SET name = ?, provider_name = ?, is_archived = ?, family_group_id = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(nextName, nextProv, nextArch, nextFam, now, accountId, userId)
    .run();

  const rows = await listFinancialAccounts(db, userId);
  return rows.find((r) => r.id === accountId)!;
}

export async function adjustAccountBalance(
  db: D1Database,
  userId: string,
  accountId: string,
  targetBalance: number,
  note?: string,
): Promise<FinancialAccountRecord> {
  const row = await db
    .prepare('SELECT * FROM financial_accounts WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(accountId, userId)
    .first<Record<string, unknown>>();
  if (!row) throw new FinanceServiceError(404, 'Không tìm thấy tài khoản tài chính');

  const cleanTarget = Math.round(Number(targetBalance));
  if (!Number.isFinite(cleanTarget)) throw new FinanceServiceError(400, 'Số dư mới không hợp lệ');

  const currentBal = Number(row.balance || 0);
  const delta = cleanTarget - currentBal;
  const now = new Date().toISOString();

  await db
    .prepare('UPDATE financial_accounts SET balance = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(cleanTarget, now, accountId, userId)
    .run();

  if (delta !== 0) {
    const categories = await listCategories(db, userId);
    const txType: FinanceTxType = delta > 0 ? 'income' : 'expense';
    const picked = categorizeTransaction({ description: note || 'Điều chỉnh số dư', tx_type: txType }, categories);
    await db
      .prepare(
        `INSERT INTO finance_transactions (
          id, user_id, account_id, amount, currency, tx_type, category_id,
          description, counterparty, transacted_at, source, dedupe_hash, verification_status, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Điều chỉnh số dư', ?, 'manual', ?, 'verified', ?, ?, ?)`,
      )
      .bind(
        newFinanceId('ftx'),
        userId,
        accountId,
        Math.abs(delta),
        String(row.currency || 'VND'),
        txType,
        picked.category_id,
        note?.trim() || `Điều chỉnh số dư tài khoản ${String(row.name)}`,
        now,
        `adj:${accountId}:${now}:${delta}`,
        note?.trim() || null,
        now,
        now,
      )
      .run();
  }

  await upsertDailyAccountSnapshot(db, userId, accountId);
  await recordFinanceAudit(db, {
    userId,
    action: 'account.adjust_balance',
    entityType: 'financial_accounts',
    entityId: accountId,
    metadata: { prev: currentBal, next: cleanTarget },
  });

  const rows = await listFinancialAccounts(db, userId);
  return rows.find((r) => r.id === accountId)!;
}

export async function deleteFinancialAccount(db: D1Database, userId: string, accountId: string): Promise<void> {
  const row = await db
    .prepare('SELECT id FROM financial_accounts WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(accountId, userId)
    .first<{ id: string }>();
  if (!row) throw new FinanceServiceError(404, 'Không tìm thấy tài khoản tài chính');
  const now = new Date().toISOString();
  await db.batch([
    db.prepare('UPDATE financial_accounts SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(now, now, accountId, userId),
    db.prepare('UPDATE finance_transactions SET deleted_at = ?, updated_at = ? WHERE account_id = ? AND user_id = ?').bind(now, now, accountId, userId),
  ]);
  await recordFinanceAudit(db, {
    userId,
    action: 'account.delete',
    entityType: 'financial_accounts',
    entityId: accountId,
  });
}

export async function listCategories(db: D1Database, userId: string): Promise<FinanceCategoryRecord[]> {
  await seedUserCategories(db, userId);
  const { results } = await db
    .prepare('SELECT * FROM transaction_categories WHERE user_id = ? AND deleted_at IS NULL ORDER BY kind ASC, sort_order ASC, name ASC')
    .bind(userId)
    .all<Record<string, unknown>>();
  return results.map(mapCategoryRow);
}

export async function createCategory(
  db: D1Database,
  userId: string,
  input: { name: string; name_en?: string; kind: FinanceCategoryKind; parent_id?: string | null; icon?: string; color?: string },
): Promise<FinanceCategoryRecord> {
  const name = String(input.name || '').trim().slice(0, 60);
  if (!name) throw new FinanceServiceError(400, 'Tên danh mục không được để trống');
  if (input.parent_id) {
    const parent = await db
      .prepare('SELECT id FROM transaction_categories WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
      .bind(input.parent_id, userId)
      .first();
    if (!parent) throw new FinanceServiceError(404, 'Danh mục cha không tồn tại');
  }
  const id = newFinanceId('cat');
  const now = new Date().toISOString();
  const color = /^#[0-9a-fA-F]{6}$/.test(String(input.color || '')) ? String(input.color) : '#1d70e8';
  await db
    .prepare(
      `INSERT INTO transaction_categories (id, user_id, parent_id, name, name_en, kind, icon, color, is_system, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 50, ?, ?)`,
    )
    .bind(
      id,
      userId,
      input.parent_id || null,
      name,
      input.name_en ? input.name_en.trim().slice(0, 60) : null,
      input.kind === 'income' ? 'income' : 'expense',
      String(input.icon || 'tag').slice(0, 30),
      color,
      now,
      now,
    )
    .run();
  const row = await db.prepare('SELECT * FROM transaction_categories WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return mapCategoryRow(row!);
}

export async function deleteCategory(db: D1Database, userId: string, categoryId: string): Promise<void> {
  const row = await db
    .prepare('SELECT id, is_system FROM transaction_categories WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(categoryId, userId)
    .first<{ id: string; is_system: number }>();
  if (!row) throw new FinanceServiceError(404, 'Không tìm thấy danh mục');
  if (row.is_system) throw new FinanceServiceError(400, 'Không thể xóa danh mục hệ thống mặc định');
  const now = new Date().toISOString();
  await db
    .prepare('UPDATE transaction_categories SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(now, now, categoryId, userId)
    .run();
}

export async function listRules(db: D1Database, userId: string): Promise<FinanceRuleRecord[]> {
  await ensureFinanceSchema(db);
  const { results } = await db
    .prepare('SELECT * FROM transaction_rules WHERE user_id = ? ORDER BY priority ASC, created_at ASC')
    .bind(userId)
    .all<Record<string, unknown>>();
  return results.map(mapRuleRow);
}

export async function createRule(
  db: D1Database,
  userId: string,
  input: { name: string; pattern: string; category_id: string; match_field?: 'description' | 'counterparty' | 'any'; tx_type?: FinanceTxType | null; priority?: number },
): Promise<FinanceRuleRecord> {
  const pattern = String(input.pattern || '').trim().slice(0, 100);
  const name = String(input.name || pattern).trim().slice(0, 80);
  if (!pattern || !input.category_id) {
    throw new FinanceServiceError(400, 'Cần từ khóa nhận diện và danh mục đích');
  }
  const cat = await db
    .prepare('SELECT id FROM transaction_categories WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(input.category_id, userId)
    .first();
  if (!cat) throw new FinanceServiceError(404, 'Danh mục không tồn tại');

  const id = newFinanceId('rul');
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO transaction_rules (id, user_id, category_id, name, match_field, pattern, tx_type, priority, is_active, hit_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
    )
    .bind(
      id,
      userId,
      input.category_id,
      name,
      input.match_field === 'description' || input.match_field === 'counterparty' ? input.match_field : 'any',
      pattern,
      input.tx_type || null,
      Math.max(1, Math.min(999, Math.round(Number(input.priority || 10)))),
      now,
      now,
    )
    .run();
  const row = await db.prepare('SELECT * FROM transaction_rules WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return mapRuleRow(row!);
}

export async function deleteRule(db: D1Database, userId: string, ruleId: string): Promise<void> {
  await db.prepare('DELETE FROM transaction_rules WHERE id = ? AND user_id = ?').bind(ruleId, userId).run();
}

async function createFinanceNotification(
  db: D1Database,
  env: Env | undefined,
  params: {
    userId: string;
    kind: string;
    severity: 'info' | 'warning' | 'critical' | 'success';
    title: string;
    body: string;
    entityType?: string;
    entityId?: string;
  },
): Promise<void> {
  const user = await getFinanceUserById(db, params.userId);
  if (!user) return;
  const id = newFinanceId('ntf');
  const now = new Date().toISOString();
  const channels = ['in_app'];

  if (user.notification_prefs.channels.telegram && params.userId === 'usr_owner' && env) {
    try {
      const botToken = await db.prepare("SELECT value FROM settings WHERE key = 'telegram_bot_token'").first<string>('value');
      const chatId = await db.prepare("SELECT value FROM settings WHERE key = 'telegram_chat_id'").first<string>('value');
      const enabled = await db.prepare("SELECT value FROM settings WHERE key = 'telegram_enabled'").first<string>('value');
      if (enabled === 'true' && botToken && chatId) {
        const res = await sendTelegramMessage(
          botToken,
          chatId,
          `<b>${escapeHtml(params.title)}</b>\n${escapeHtml(params.body)}`,
        );
        if (res.ok) channels.push('telegram');
      }
    } catch {
      // non-fatal
    }
  }

  await db
    .prepare(
      `INSERT INTO notifications (id, user_id, kind, severity, title, body, related_entity_type, related_entity_id, is_read, channels_sent_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    )
    .bind(
      id,
      params.userId,
      params.kind,
      params.severity,
      params.title.slice(0, 120),
      params.body.slice(0, 400),
      params.entityType || null,
      params.entityId || null,
      JSON.stringify(channels),
      now,
    )
    .run();
}

async function checkBudgetThresholdsAfterExpense(
  db: D1Database,
  env: Env | undefined,
  userId: string,
  transactedAt: string,
  categoryId: string | null,
): Promise<void> {
  if (!categoryId) return;
  const user = await getFinanceUserById(db, userId);
  if (!user || !user.notification_prefs.budget_exceeded) return;
  const month = transactedAt.slice(0, 7);
  const budgets = await listBudgets(db, userId, month);
  for (const b of budgets) {
    const cat = b.categories.find((c) => c.category_id === categoryId);
    if (!cat || cat.alert_level === 0) continue;
    const row = await db
      .prepare('SELECT id, alerted_level FROM budget_categories WHERE id = ? AND user_id = ?')
      .bind(cat.id, userId)
      .first<{ id: string; alerted_level: number }>();
    if (row && cat.alert_level > Number(row.alerted_level || 0)) {
      await db
        .prepare('UPDATE budget_categories SET alerted_level = ?, updated_at = ? WHERE id = ?')
        .bind(cat.alert_level, new Date().toISOString(), cat.id)
        .run();
      await createFinanceNotification(db, env, {
        userId,
        kind: 'budget_exceeded',
        severity: cat.alert_level >= 100 ? 'critical' : 'warning',
        title: `Ngân sách "${cat.category_name}" đạt ${cat.alert_level}%`,
        body: `Đã chi ${cat.spent_amount.toLocaleString('vi-VN')} đ / hạn mức ${cat.effective_limit.toLocaleString('vi-VN')} đ trong tháng ${month}.`,
        entityType: 'budgets',
        entityId: b.id,
      });
    }
  }
}

export async function upsertDailyAccountSnapshot(db: D1Database, userId: string, accountId: string): Promise<void> {
  const acc = await db
    .prepare('SELECT id, balance FROM financial_accounts WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(accountId, userId)
    .first<{ id: string; balance: number }>();
  if (!acc) return;

  const [balSum, standaloneAssets, payableDebt, receivableDebt] = await Promise.all([
    db
      .prepare('SELECT COALESCE(SUM(balance), 0) as s FROM financial_accounts WHERE user_id = ? AND deleted_at IS NULL AND is_archived = 0')
      .bind(userId)
      .first<{ s: number }>(),
    db
      .prepare('SELECT COALESCE(SUM(current_value), 0) as s FROM assets WHERE user_id = ? AND deleted_at IS NULL AND linked_account_id IS NULL')
      .bind(userId)
      .first<{ s: number }>(),
    db
      .prepare("SELECT COALESCE(SUM(current_balance), 0) as s FROM debts WHERE user_id = ? AND deleted_at IS NULL AND status = 'active' AND direction = 'payable'")
      .bind(userId)
      .first<{ s: number }>(),
    db
      .prepare("SELECT COALESCE(SUM(current_balance), 0) as s FROM debts WHERE user_id = ? AND deleted_at IS NULL AND status = 'active' AND direction = 'receivable'")
      .bind(userId)
      .first<{ s: number }>(),
  ]);

  const totalAssets = Number(balSum?.s || 0) + Number(standaloneAssets?.s || 0) + Number(receivableDebt?.s || 0);
  const totalDebts = Number(payableDebt?.s || 0);
  const netWorth = totalAssets - totalDebts;
  const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO account_snapshots (id, user_id, account_id, snapshot_date, balance, total_assets, total_debts, net_worth, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, account_id, snapshot_date) DO UPDATE SET
         balance = excluded.balance,
         total_assets = excluded.total_assets,
         total_debts = excluded.total_debts,
         net_worth = excluded.net_worth`,
    )
    .bind(newFinanceId('snp'), userId, accountId, today, Number(acc.balance || 0), totalAssets, totalDebts, netWorth, now)
    .run();
}

async function getCounterpartyHistoryMap(db: D1Database, userId: string): Promise<Record<string, string>> {
  const { results } = await db
    .prepare(
      `SELECT LOWER(TRIM(counterparty)) as cp, category_id
       FROM finance_transactions
       WHERE user_id = ? AND deleted_at IS NULL AND counterparty IS NOT NULL AND counterparty != '' AND category_id IS NOT NULL
       ORDER BY transacted_at DESC LIMIT 200`,
    )
    .bind(userId)
    .all<{ cp: string; category_id: string }>();
  const map: Record<string, string> = {};
  for (const r of results) {
    if (r.cp && !map[r.cp]) map[r.cp] = r.category_id;
  }
  return map;
}

export async function listFinanceTransactions(
  db: D1Database,
  userId: string,
  filters: {
    search?: string;
    account_id?: string;
    tx_type?: FinanceTxType;
    category_id?: string;
    date_from?: string;
    date_to?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{ data: FinanceTransactionRecord[]; total: number }> {
  await ensureFinanceSchema(db);
  const where: string[] = ['user_id = ?', 'deleted_at IS NULL'];
  const binds: unknown[] = [userId];

  if (filters.account_id) {
    where.push('account_id = ?');
    binds.push(filters.account_id);
  }
  if (filters.tx_type) {
    where.push('tx_type = ?');
    binds.push(filters.tx_type);
  }
  if (filters.category_id) {
    where.push('category_id = ?');
    binds.push(filters.category_id);
  }
  if (filters.date_from) {
    where.push('transacted_at >= ?');
    binds.push(filters.date_from);
  }
  if (filters.date_to) {
    where.push('transacted_at <= ?');
    binds.push(filters.date_to.length === 10 ? `${filters.date_to}T23:59:59.999Z` : filters.date_to);
  }
  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim()}%`;
    where.push('(description LIKE ? OR COALESCE(counterparty, \'\') LIKE ? OR COALESCE(bank_ref_id, \'\') LIKE ? OR COALESCE(notes, \'\') LIKE ?)');
    binds.push(q, q, q, q);
  }

  const whereSql = where.join(' AND ');
  const countRow = await db
    .prepare(`SELECT COUNT(*) as cnt FROM finance_transactions WHERE ${whereSql}`)
    .bind(...binds)
    .first<{ cnt: number }>();

  const limit = Math.min(500, Math.max(1, Number(filters.limit || 100)));
  const offset = Math.max(0, Number(filters.offset || 0));

  const { results } = await db
    .prepare(`SELECT * FROM finance_transactions WHERE ${whereSql} ORDER BY transacted_at DESC, created_at DESC LIMIT ? OFFSET ?`)
    .bind(...binds, limit, offset)
    .all<Record<string, unknown>>();

  const txs = results.map(mapFinanceTxRow);
  if (txs.length > 0 && txs.length <= 100) {
    const { results: attRows } = await db
      .prepare('SELECT * FROM transaction_attachments WHERE user_id = ? ORDER BY created_at DESC LIMIT 300')
      .bind(userId)
      .all<Record<string, unknown>>();
    const byTx = new Map<string, TransactionAttachmentRecord[]>();
    for (const a of attRows) {
      const tid = String(a.transaction_id);
      const list = byTx.get(tid) || [];
      list.push({
        id: String(a.id),
        user_id: String(a.user_id),
        transaction_id: tid,
        file_name: String(a.file_name),
        mime_type: String(a.mime_type),
        size_bytes: Number(a.size_bytes || 0),
        data_url: String(a.data_url),
        created_at: String(a.created_at),
      });
      byTx.set(tid, list);
    }
    for (const tx of txs) {
      tx.attachments = byTx.get(tx.id) || [];
    }
  }

  return { data: txs, total: Number(countRow?.cnt || 0) };
}

export async function createFinanceTransaction(
  db: D1Database,
  env: Env | undefined,
  userId: string,
  input: {
    account_id: string;
    to_account_id?: string | null;
    amount: number;
    tx_type: FinanceTxType;
    category_id?: string | null;
    description?: string;
    counterparty?: string | null;
    transacted_at?: string;
    source?: FinanceTxSource;
    bank_ref_id?: string | null;
    notes?: string | null;
    family_group_id?: string | null;
    legacy_tx_id?: number | null;
    skip_balance_delta?: boolean;
    override_balance_after?: number | null;
    attachment?: { file_name: string; mime_type: string; data_url: string } | null;
  },
): Promise<{ transaction: FinanceTransactionRecord; peer_transaction?: FinanceTransactionRecord | null; duplicate: boolean }> {
  await ensureFinanceSchema(db);
  const amount = Math.round(Number(input.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new FinanceServiceError(400, 'Số tiền giao dịch phải lớn hơn 0');
  }

  const accRow = await db
    .prepare('SELECT * FROM financial_accounts WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(input.account_id, userId)
    .first<Record<string, unknown>>();
  if (!accRow) throw new FinanceServiceError(404, 'Không tìm thấy tài khoản nguồn');

  await assertFamilyGroupAccess(db, userId, input.family_group_id);
  await assertCategoryOwned(db, userId, input.category_id);

  const txType: FinanceTxType =
    input.tx_type === 'income' || input.tx_type === 'transfer' ? input.tx_type : 'expense';
  const transactedAt = input.transacted_at && !Number.isNaN(new Date(input.transacted_at).getTime())
    ? new Date(input.transacted_at).toISOString()
    : new Date().toISOString();
  const description = String(input.description || '').trim().slice(0, 400);
  const counterparty = input.counterparty ? String(input.counterparty).trim().slice(0, 120) : null;
  const bankRef = input.bank_ref_id ? String(input.bank_ref_id).trim().slice(0, 64) : null;
  const now = new Date().toISOString();

  if (txType === 'transfer') {
    const toAccId = input.to_account_id?.trim();
    if (!toAccId || toAccId === input.account_id) {
      throw new FinanceServiceError(400, 'Chuyển khoản nội bộ cần chọn 2 tài khoản khác nhau của bạn');
    }
    const toAccRow = await db
      .prepare('SELECT * FROM financial_accounts WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
      .bind(toAccId, userId)
      .first<Record<string, unknown>>();
    if (!toAccRow) throw new FinanceServiceError(404, 'Không tìm thấy tài khoản nhận chuyển nội bộ');

    const outHash = computeFinanceDedupeHash({
      account_id: input.account_id,
      tx_type: 'transfer',
      transfer_direction: 'out',
      amount,
      transacted_at: transactedAt,
      bank_ref_id: bankRef,
      description: description || `Chuyển nội bộ sang ${String(toAccRow.name)}`,
    });
    const dup = await db
      .prepare('SELECT * FROM finance_transactions WHERE user_id = ? AND dedupe_hash = ? AND deleted_at IS NULL')
      .bind(userId, outHash)
      .first<Record<string, unknown>>();
    if (dup) {
      return { transaction: mapFinanceTxRow(dup), duplicate: true };
    }

    const outId = newFinanceId('ftx');
    const inId = newFinanceId('ftx');
    const inHash = computeFinanceDedupeHash({
      account_id: toAccId,
      tx_type: 'transfer',
      transfer_direction: 'in',
      amount,
      transacted_at: transactedAt,
      bank_ref_id: bankRef,
      description: description || `Nhận nội bộ từ ${String(accRow.name)}`,
    });

    const outDesc = description || `Chuyển nội bộ → ${String(toAccRow.name)}`;
    const inDesc = description || `Nhận nội bộ ← ${String(accRow.name)}`;

    await db.batch([
      db
        .prepare(
          `INSERT INTO finance_transactions (
            id, user_id, account_id, transfer_to_account_id, transfer_peer_tx_id, amount, currency,
            tx_type, transfer_direction, category_id, description, counterparty, transacted_at, source,
            bank_ref_id, dedupe_hash, verification_status, notes, family_group_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'transfer', 'out', NULL, ?, ?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?)`,
        )
        .bind(
          outId,
          userId,
          input.account_id,
          toAccId,
          inId,
          amount,
          String(accRow.currency || 'VND'),
          outDesc,
          String(toAccRow.name),
          transactedAt,
          input.source || 'manual',
          bankRef,
          outHash,
          input.notes || null,
          input.family_group_id || null,
          now,
          now,
        ),
      db
        .prepare(
          `INSERT INTO finance_transactions (
            id, user_id, account_id, transfer_to_account_id, transfer_peer_tx_id, amount, currency,
            tx_type, transfer_direction, category_id, description, counterparty, transacted_at, source,
            bank_ref_id, dedupe_hash, verification_status, notes, family_group_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'transfer', 'in', NULL, ?, ?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?)`,
        )
        .bind(
          inId,
          userId,
          toAccId,
          input.account_id,
          outId,
          amount,
          String(toAccRow.currency || 'VND'),
          inDesc,
          String(accRow.name),
          transactedAt,
          input.source || 'manual',
          bankRef,
          inHash,
          input.notes || null,
          input.family_group_id || null,
          now,
          now,
        ),
      db
        .prepare('UPDATE financial_accounts SET balance = balance - ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .bind(amount, now, input.account_id, userId),
      db
        .prepare('UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .bind(amount, now, toAccId, userId),
    ]);

    await Promise.all([upsertDailyAccountSnapshot(db, userId, input.account_id), upsertDailyAccountSnapshot(db, userId, toAccId)]);

    const outRow = await db.prepare('SELECT * FROM finance_transactions WHERE id = ?').bind(outId).first<Record<string, unknown>>();
    const inRow = await db.prepare('SELECT * FROM finance_transactions WHERE id = ?').bind(inId).first<Record<string, unknown>>();
    return { transaction: mapFinanceTxRow(outRow!), peer_transaction: inRow ? mapFinanceTxRow(inRow) : null, duplicate: false };
  }

  // Standard income / expense
  const dedupeHash = input.legacy_tx_id
    ? `legacy:${input.legacy_tx_id}`
    : computeFinanceDedupeHash({
        account_id: input.account_id,
        tx_type: txType,
        amount,
        transacted_at: transactedAt,
        bank_ref_id: bankRef,
        description,
      });

  const existingDup = await db
    .prepare('SELECT * FROM finance_transactions WHERE user_id = ? AND dedupe_hash = ? AND deleted_at IS NULL')
    .bind(userId, dedupeHash)
    .first<Record<string, unknown>>();
  if (existingDup) {
    return { transaction: mapFinanceTxRow(existingDup), duplicate: true };
  }

  const [categories, rules, historyMap] = await Promise.all([
    listCategories(db, userId),
    listRules(db, userId),
    getCounterpartyHistoryMap(db, userId),
  ]);

  let resolvedCatId = input.category_id || null;
  let matchedRuleId: string | undefined;
  if (!resolvedCatId) {
    const autoCat = categorizeTransaction({ description, counterparty, tx_type: txType }, categories, rules, historyMap);
    resolvedCatId = autoCat.category_id;
    matchedRuleId = autoCat.matched_rule_id;
  }

  const txId = newFinanceId('ftx');
  await db
    .prepare(
      `INSERT INTO finance_transactions (
        id, user_id, account_id, legacy_tx_id, amount, currency, tx_type, category_id,
        description, counterparty, transacted_at, source, bank_ref_id, dedupe_hash,
        verification_status, notes, family_group_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?, ?, ?)`,
    )
    .bind(
      txId,
      userId,
      input.account_id,
      input.legacy_tx_id || null,
      amount,
      String(accRow.currency || 'VND'),
      txType,
      resolvedCatId,
      description,
      counterparty,
      transactedAt,
      input.source || 'manual',
      bankRef,
      dedupeHash,
      input.notes || null,
      input.family_group_id || null,
      now,
      now,
    )
    .run();

  if (matchedRuleId) {
    await db
      .prepare('UPDATE transaction_rules SET hit_count = hit_count + 1, updated_at = ? WHERE id = ? AND user_id = ?')
      .bind(now, matchedRuleId, userId)
      .run();
  }

  if (input.attachment && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(input.attachment.data_url) && input.attachment.data_url.length <= 220_000) {
    await db
      .prepare(
        `INSERT INTO transaction_attachments (id, user_id, transaction_id, file_name, mime_type, size_bytes, data_url, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        newFinanceId('att'),
        userId,
        txId,
        input.attachment.file_name.slice(0, 80),
        input.attachment.mime_type.slice(0, 40),
        input.attachment.data_url.length,
        input.attachment.data_url,
        now,
      )
      .run();
  }

  if (!input.skip_balance_delta) {
    if (input.override_balance_after !== null && input.override_balance_after !== undefined && Number.isFinite(input.override_balance_after)) {
      await db
        .prepare('UPDATE financial_accounts SET balance = ?, last_synced_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .bind(Math.round(input.override_balance_after), now, now, input.account_id, userId)
        .run();
    } else {
      const signedDelta = txType === 'income' ? amount : -amount;
      await db
        .prepare('UPDATE financial_accounts SET balance = balance + ?, last_synced_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .bind(signedDelta, now, now, input.account_id, userId)
        .run();
    }
  }

  await upsertDailyAccountSnapshot(db, userId, input.account_id);

  if (txType === 'expense') {
    await checkBudgetThresholdsAfterExpense(db, env, userId, transactedAt, resolvedCatId);
  } else if (txType === 'income') {
    const user = await getFinanceUserById(db, userId);
    if (user?.notification_prefs.new_income) {
      await createFinanceNotification(db, env, {
        userId,
        kind: 'new_income',
        severity: 'success',
        title: `Thu nhập mới +${amount.toLocaleString('vi-VN')} đ`,
        body: description || `Tài khoản ${String(accRow.name)} vừa nhận tiền.`,
        entityType: 'finance_transactions',
        entityId: txId,
      });
    }
  }

  await recordFinanceAudit(db, {
    userId,
    action: 'transaction.create',
    entityType: 'finance_transactions',
    entityId: txId,
    metadata: { tx_type: txType, source: input.source || 'manual' },
  });

  const row = await db.prepare('SELECT * FROM finance_transactions WHERE id = ?').bind(txId).first<Record<string, unknown>>();
  return { transaction: mapFinanceTxRow(row!), duplicate: false };
}

export async function updateFinanceTransaction(
  db: D1Database,
  userId: string,
  txId: string,
  patch: {
    amount?: number;
    category_id?: string | null;
    description?: string;
    counterparty?: string | null;
    notes?: string | null;
    verification_status?: FinanceTransactionRecord['verification_status'];
  },
): Promise<FinanceTransactionRecord> {
  const row = await db
    .prepare('SELECT * FROM finance_transactions WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(txId, userId)
    .first<Record<string, unknown>>();
  if (!row) throw new FinanceServiceError(404, 'Không tìm thấy giao dịch');

  if (patch.category_id !== undefined && patch.category_id !== null) {
    await assertCategoryOwned(db, userId, patch.category_id);
  }

  const cur = mapFinanceTxRow(row);
  const changed: string[] = [];
  const nextAmount = patch.amount !== undefined ? Math.round(Number(patch.amount)) : cur.amount;
  if (!Number.isFinite(nextAmount) || nextAmount <= 0) {
    throw new FinanceServiceError(400, 'Số tiền phải lớn hơn 0');
  }
  if (nextAmount !== cur.amount) changed.push('amount');
  const nextCat = patch.category_id !== undefined ? patch.category_id : cur.category_id;
  if (nextCat !== cur.category_id) changed.push('category_id');
  const nextDesc = patch.description !== undefined ? patch.description.trim().slice(0, 400) : cur.description;
  if (nextDesc !== cur.description) changed.push('description');
  const nextCp = patch.counterparty !== undefined ? (patch.counterparty?.trim().slice(0, 120) || null) : cur.counterparty;
  if (nextCp !== cur.counterparty) changed.push('counterparty');
  const nextNotes = patch.notes !== undefined ? (patch.notes?.trim().slice(0, 400) || null) : cur.notes;
  if (nextNotes !== cur.notes) changed.push('notes');
  const nextVer = patch.verification_status ?? cur.verification_status;

  const now = new Date().toISOString();
  const history = [
    ...cur.edit_history,
    {
      edited_at: now,
      changed_fields: changed.length > 0 ? changed : ['metadata'],
      prev_amount: cur.amount,
      prev_category_id: cur.category_id,
      prev_description: cur.description,
    },
  ].slice(-25);

  await db
    .prepare(
      `UPDATE finance_transactions
       SET amount = ?, category_id = ?, description = ?, counterparty = ?, notes = ?, verification_status = ?, edit_history_json = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
    )
    .bind(nextAmount, nextCat, nextDesc, nextCp, nextNotes, nextVer, JSON.stringify(history), now, txId, userId)
    .run();

  if (nextAmount !== cur.amount && cur.tx_type !== 'transfer') {
    const diff = nextAmount - cur.amount;
    const balDelta = cur.tx_type === 'income' ? diff : -diff;
    await db
      .prepare('UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .bind(balDelta, now, cur.account_id, userId)
      .run();
    await upsertDailyAccountSnapshot(db, userId, cur.account_id);
  }

  await recordFinanceAudit(db, {
    userId,
    action: 'transaction.update',
    entityType: 'finance_transactions',
    entityId: txId,
    metadata: { changed },
  });

  const updated = await db.prepare('SELECT * FROM finance_transactions WHERE id = ?').bind(txId).first<Record<string, unknown>>();
  return mapFinanceTxRow(updated!);
}

export async function deleteFinanceTransaction(db: D1Database, userId: string, txId: string): Promise<void> {
  const row = await db
    .prepare('SELECT * FROM finance_transactions WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(txId, userId)
    .first<Record<string, unknown>>();
  if (!row) throw new FinanceServiceError(404, 'Không tìm thấy giao dịch');

  const tx = mapFinanceTxRow(row);
  const now = new Date().toISOString();

  await db
    .prepare('UPDATE finance_transactions SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(now, now, txId, userId)
    .run();

  if (tx.tx_type === 'transfer') {
    const accDelta = tx.transfer_direction === 'out' ? tx.amount : -tx.amount;
    await db
      .prepare('UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .bind(accDelta, now, tx.account_id, userId)
      .run();
    if (tx.transfer_peer_tx_id) {
      const peerRow = await db
        .prepare('SELECT * FROM finance_transactions WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
        .bind(tx.transfer_peer_tx_id, userId)
        .first<Record<string, unknown>>();
      if (peerRow) {
        const peer = mapFinanceTxRow(peerRow);
        const peerDelta = peer.transfer_direction === 'out' ? peer.amount : -peer.amount;
        await db.batch([
          db.prepare('UPDATE finance_transactions SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(now, now, peer.id, userId),
          db.prepare('UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE id = ? AND user_id = ?').bind(peerDelta, now, peer.account_id, userId),
        ]);
      }
    }
  } else {
    const reverseDelta = tx.tx_type === 'income' ? -tx.amount : tx.amount;
    await db
      .prepare('UPDATE financial_accounts SET balance = balance + ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .bind(reverseDelta, now, tx.account_id, userId)
      .run();
  }

  await upsertDailyAccountSnapshot(db, userId, tx.account_id);
  await recordFinanceAudit(db, {
    userId,
    action: 'transaction.delete',
    entityType: 'finance_transactions',
    entityId: txId,
  });
}

export async function importCsvTransactions(
  db: D1Database,
  env: Env | undefined,
  user: FinanceUserProfile,
  params: { account_id: string; csv_text: string; file_name?: string },
): Promise<{
  job_id: string;
  total_rows: number;
  imported_count: number;
  duplicate_count: number;
  error_count: number;
  errors: Array<{ rowNumber: number; message: string }>;
}> {
  const acc = await db
    .prepare('SELECT id FROM financial_accounts WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(params.account_id, user.id)
    .first();
  if (!acc) throw new FinanceServiceError(404, 'Không tìm thấy tài khoản nhập sao kê');

  const parsed = parseFinanceStatementCsv(params.csv_text);
  let importedCount = 0;
  let duplicateCount = 0;

  for (const r of parsed.rows) {
    const outcome = await createFinanceTransaction(db, env, user.id, {
      account_id: params.account_id,
      amount: r.amount,
      tx_type: r.tx_type,
      description: r.description,
      counterparty: r.counterparty,
      transacted_at: r.transacted_at,
      source: 'csv',
      bank_ref_id: r.bank_ref_id,
    });
    if (outcome.duplicate) duplicateCount += 1;
    else importedCount += 1;
  }

  const jobId = newFinanceId('imp');
  await db
    .prepare(
      `INSERT INTO import_jobs (id, user_id, account_id, source_format, file_name, total_rows, imported_count, duplicate_count, transfer_count, error_count, status, errors_json, created_at)
       VALUES (?, ?, ?, 'csv', ?, ?, ?, ?, 0, ?, 'completed', ?, ?)`,
    )
    .bind(
      jobId,
      user.id,
      params.account_id,
      (params.file_name || 'statement.csv').slice(0, 120),
      parsed.totalRows,
      importedCount,
      duplicateCount,
      parsed.errors.length,
      JSON.stringify(parsed.errors.slice(0, 30)),
      new Date().toISOString(),
    )
    .run();

  return {
    job_id: jobId,
    total_rows: parsed.totalRows,
    imported_count: importedCount,
    duplicate_count: duplicateCount,
    error_count: parsed.errors.length,
    errors: parsed.errors,
  };
}

/** Synchronizes an ingested Pay Personal bank transaction into owner's Pay Finance ledger with auto-transfer pairing. */
export async function syncIngestedTransactionToFinance(
  db: D1Database,
  env: Env,
  tx: TransactionRecord,
): Promise<{ synced: boolean; paired_transfer: boolean; finance_tx_id?: string }> {
  const owner = await ensureOwnerFinanceProfile(db, null, env.SESSION_SECRET || env.ADMIN_PASSWORD || 'owner-secret');

  // Skip if already synced
  const already = await db
    .prepare('SELECT id FROM finance_transactions WHERE user_id = ? AND legacy_tx_id = ? LIMIT 1')
    .bind(owner.id, tx.id)
    .first<{ id: string }>();
  if (already) return { synced: false, paired_transfer: false, finance_tx_id: already.id };

  const accounts = await listFinancialAccounts(db, owner.id);
  const accSuffix = (tx.account_number || '').slice(-4);
  let targetAcc = accounts.find(
    (a) =>
      (a.provider_code || '').toUpperCase() === (tx.bank_code || '').toUpperCase() &&
      (!accSuffix || (a.masked_number || '').endsWith(accSuffix)),
  );

  if (!targetAcc) {
    targetAcc = await createFinancialAccount(
      db,
      owner,
      {
        name: `${tx.bank_name} (${maskAccountIdentifier(tx.account_number) || 'Chính'})`,
        provider_name: tx.bank_name,
        provider_code: tx.bank_code,
        account_type: 'bank',
        currency: 'VND',
        initial_balance: 0,
        account_number: tx.account_number || undefined,
        connection_source: tx.source,
      },
      env.SESSION_SECRET || env.ADMIN_PASSWORD || 'owner-secret',
    );
  }

  const incomingType: FinanceTxType = tx.transaction_type === 'debit' ? 'expense' : 'income';
  const expectedPeerType: FinanceTxType = incomingType === 'income' ? 'expense' : 'income';
  const txTimeMs = new Date(tx.transaction_date).getTime() || Date.now();
  const minWindow = new Date(txTimeMs - 30 * 60_000).toISOString();
  const maxWindow = new Date(txTimeMs + 30 * 60_000).toISOString();

  // Check if a reciprocal transaction arrived on a different account of the owner within 30 minutes
  const { results: candidatePeers } = await db
    .prepare(
      `SELECT * FROM finance_transactions
       WHERE user_id = ? AND deleted_at IS NULL AND account_id != ? AND tx_type = ? AND amount = ?
         AND transacted_at >= ? AND transacted_at <= ?
       ORDER BY transacted_at DESC LIMIT 5`,
    )
    .bind(owner.id, targetAcc.id, expectedPeerType, Math.round(tx.amount), minWindow, maxWindow)
    .all<Record<string, unknown>>();

  const result = await createFinanceTransaction(db, env, owner.id, {
    account_id: targetAcc.id,
    amount: Math.round(tx.amount),
    tx_type: incomingType,
    description: tx.description || tx.order_id || '',
    counterparty: tx.sender_name || null,
    transacted_at: tx.transaction_date,
    source: (tx.source === 'email' || tx.source === 'webhook' || tx.source === 'android' || tx.source === 'ios'
      ? tx.source
      : 'legacy_sync') as FinanceTxSource,
    bank_ref_id: tx.reference_code || null,
    legacy_tx_id: tx.id,
    override_balance_after: tx.balance_after,
  });

  let paired = false;
  if (!result.duplicate && candidatePeers.length > 0) {
    const peer = mapFinanceTxRow(candidatePeers[0]);
    const now = new Date().toISOString();
    const newDir = incomingType === 'expense' ? 'out' : 'in';
    const peerDir = newDir === 'out' ? 'in' : 'out';

    await db.batch([
      db
        .prepare(
          `UPDATE finance_transactions
           SET tx_type = 'transfer', transfer_direction = ?, transfer_to_account_id = ?, transfer_peer_tx_id = ?, category_id = NULL, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .bind(newDir, peer.account_id, peer.id, now, result.transaction.id, owner.id),
      db
        .prepare(
          `UPDATE finance_transactions
           SET tx_type = 'transfer', transfer_direction = ?, transfer_to_account_id = ?, transfer_peer_tx_id = ?, category_id = NULL, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .bind(peerDir, targetAcc.id, result.transaction.id, now, peer.id, owner.id),
    ]);
    paired = true;
  }

  return { synced: true, paired_transfer: paired, finance_tx_id: result.transaction.id };
}

export async function listBudgets(db: D1Database, userId: string, month?: string): Promise<BudgetRecord[]> {
  await ensureFinanceSchema(db);
  const where = month ? 'user_id = ? AND month = ? AND deleted_at IS NULL' : 'user_id = ? AND deleted_at IS NULL';
  const binds = month ? [userId, month] : [userId];
  const [{ results: budgetRows }, categories, { data: txs }] = await Promise.all([
    db.prepare(`SELECT * FROM budgets WHERE ${where} ORDER BY month DESC, created_at DESC`).bind(...binds).all<Record<string, unknown>>(),
    listCategories(db, userId),
    listFinanceTransactions(db, userId, { limit: 500 }),
  ]);

  const out: BudgetRecord[] = [];
  for (const row of budgetRows) {
    const budgetId = String(row.id);
    const { results: allocRows } = await db
      .prepare('SELECT * FROM budget_categories WHERE budget_id = ? AND user_id = ?')
      .bind(budgetId, userId)
      .all<Record<string, unknown>>();
    const allocations = allocRows.map((a) => ({
      id: String(a.id),
      category_id: String(a.category_id),
      limit_amount: Number(a.limit_amount || 0),
      rollover_amount: Number(a.rollover_amount || 0),
    }));
    out.push(
      computeBudgetProgress(
        {
          id: budgetId,
          user_id: String(row.user_id),
          family_group_id: row.family_group_id ? String(row.family_group_id) : null,
          month: String(row.month),
          name: String(row.name),
          total_limit: Number(row.total_limit || 0),
          rollover_enabled: Boolean(row.rollover_enabled),
          rollover_amount: Number(row.rollover_amount || 0),
          currency: String(row.currency || 'VND'),
          alert_thresholds: safeJsonParse<number[]>(row.alert_thresholds_json, [50, 80, 100]),
          created_at: String(row.created_at),
          updated_at: String(row.updated_at),
        },
        allocations,
        txs,
        categories,
      ),
    );
  }
  return out;
}

export async function upsertBudget(
  db: D1Database,
  user: FinanceUserProfile,
  input: {
    month: string;
    name: string;
    total_limit?: number;
    rollover_enabled?: boolean;
    family_group_id?: string | null;
    categories: Array<{ category_id: string; limit_amount: number }>;
  },
): Promise<BudgetRecord> {
  if (!/^\d{4}-\d{2}$/.test(input.month)) {
    throw new FinanceServiceError(400, 'Tháng ngân sách phải theo định dạng YYYY-MM');
  }
  if (input.rollover_enabled) {
    assertPlanAllows(user.plan_tier, 'budgetsRollover');
  }
  await assertFamilyGroupAccess(db, user.id, input.family_group_id);
  for (const item of input.categories) {
    const lim = Math.max(0, Math.round(Number(item.limit_amount || 0)));
    if (!item.category_id || lim <= 0) continue;
    await assertCategoryOwned(db, user.id, item.category_id);
  }
  const now = new Date().toISOString();

  // Compute previous month rollover carryover when enabled
  let prevBudgetRollover = 0;
  const prevCatRollover = new Map<string, number>();
  if (input.rollover_enabled) {
    const [yr, mo] = input.month.split('-').map(Number);
    const prevDate = new Date(Date.UTC(yr, mo - 2, 1));
    const prevMonth = prevDate.toISOString().slice(0, 7);
    const prevBudgets = await listBudgets(db, user.id, prevMonth);
    if (prevBudgets[0]) {
      const pb = prevBudgets[0];
      prevBudgetRollover = calculateRolloverAmount(pb.total_limit, pb.rollover_amount, pb.total_spent);
      for (const c of pb.categories) {
        prevCatRollover.set(c.category_id, calculateRolloverAmount(c.limit_amount, c.rollover_amount, c.spent_amount));
      }
    }
  }

  const existing = await db
    .prepare('SELECT id FROM budgets WHERE user_id = ? AND month = ? AND deleted_at IS NULL LIMIT 1')
    .bind(user.id, input.month)
    .first<{ id: string }>();

  const budgetId = existing?.id || newFinanceId('bdg');
  const totalLimit = Math.max(
    0,
    Math.round(
      input.total_limit !== undefined
        ? Number(input.total_limit)
        : input.categories.reduce((s, c) => s + Math.max(0, Number(c.limit_amount || 0)), 0),
    ),
  );

  if (existing) {
    await db
      .prepare('UPDATE budgets SET name = ?, total_limit = ?, rollover_enabled = ?, rollover_amount = ?, family_group_id = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .bind(input.name.trim().slice(0, 80) || `Ngân sách ${input.month}`, totalLimit, input.rollover_enabled ? 1 : 0, prevBudgetRollover, input.family_group_id || null, now, budgetId, user.id)
      .run();
    await db.prepare('DELETE FROM budget_categories WHERE budget_id = ? AND user_id = ?').bind(budgetId, user.id).run();
  } else {
    await db
      .prepare(
        `INSERT INTO budgets (id, user_id, family_group_id, month, name, total_limit, rollover_enabled, rollover_amount, currency, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        budgetId,
        user.id,
        input.family_group_id || null,
        input.month,
        input.name.trim().slice(0, 80) || `Ngân sách ${input.month}`,
        totalLimit,
        input.rollover_enabled ? 1 : 0,
        prevBudgetRollover,
        user.currency,
        now,
        now,
      )
      .run();
  }

  for (const item of input.categories) {
    const lim = Math.max(0, Math.round(Number(item.limit_amount || 0)));
    if (!item.category_id || lim <= 0) continue;
    await db
      .prepare(
        `INSERT INTO budget_categories (id, budget_id, user_id, category_id, limit_amount, rollover_amount, alerted_level, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .bind(newFinanceId('bct'), budgetId, user.id, item.category_id, lim, prevCatRollover.get(item.category_id) || 0, now, now)
      .run();
  }

  const budgets = await listBudgets(db, user.id, input.month);
  return budgets.find((b) => b.id === budgetId)!;
}

export async function deleteBudget(db: D1Database, userId: string, budgetId: string): Promise<void> {
  await db
    .prepare('UPDATE budgets SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(new Date().toISOString(), new Date().toISOString(), budgetId, userId)
    .run();
}

export async function listBills(db: D1Database, userId: string): Promise<BillRecord[]> {
  await ensureFinanceSchema(db);
  const { results } = await db
    .prepare('SELECT * FROM bills WHERE user_id = ? AND deleted_at IS NULL ORDER BY status ASC, due_date ASC')
    .bind(userId)
    .all<Record<string, unknown>>();
  return results.map(mapBillRow);
}

export async function createBill(
  db: D1Database,
  user: FinanceUserProfile,
  input: {
    name: string;
    bill_kind?: FinanceBillKind;
    expected_amount: number;
    due_date: string;
    billing_cycle?: BillRecord['billing_cycle'];
    account_id?: string | null;
    category_id?: string | null;
    remind_days_before?: number;
    family_group_id?: string | null;
    notes?: string | null;
  },
): Promise<BillRecord> {
  const name = String(input.name || '').trim().slice(0, 80);
  const amount = Math.round(Number(input.expected_amount || 0));
  if (!name || !Number.isFinite(amount) || amount <= 0 || !/^\d{4}-\d{2}-\d{2}/.test(input.due_date || '')) {
    throw new FinanceServiceError(400, 'Cần nhập tên hóa đơn, số tiền dự kiến > 0 và ngày đến hạn (YYYY-MM-DD)');
  }
  await assertFamilyGroupAccess(db, user.id, input.family_group_id);
  await assertAccountOwned(db, user.id, input.account_id);
  await assertCategoryOwned(db, user.id, input.category_id);
  const id = newFinanceId('bil');
  const now = new Date().toISOString();
  const dueDay = input.due_date.slice(0, 10);
  const todayDay = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const initStatus = dueDay < todayDay ? 'overdue' : 'pending';

  await db
    .prepare(
      `INSERT INTO bills (
        id, user_id, family_group_id, account_id, category_id, name, bill_kind,
        expected_amount, currency, due_date, billing_cycle, remind_days_before, status, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      user.id,
      input.family_group_id || null,
      input.account_id || null,
      input.category_id || null,
      name,
      input.bill_kind || 'other',
      amount,
      user.currency,
      dueDay,
      input.billing_cycle || 'monthly',
      Math.max(0, Math.min(30, Number(input.remind_days_before ?? 3))),
      initStatus,
      input.notes?.trim() || null,
      now,
      now,
    )
    .run();

  const row = await db.prepare('SELECT * FROM bills WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return mapBillRow(row!);
}

export async function markBillPaid(
  db: D1Database,
  env: Env | undefined,
  userId: string,
  billId: string,
  params: { account_id?: string | null; paid_amount?: number; paid_at?: string } = {},
): Promise<BillRecord> {
  const row = await db
    .prepare('SELECT * FROM bills WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(billId, userId)
    .first<Record<string, unknown>>();
  if (!row) throw new FinanceServiceError(404, 'Không tìm thấy hóa đơn');

  const bill = mapBillRow(row);
  const now = new Date().toISOString();
  const paidAt = params.paid_at || now;
  const amount = Math.round(Number(params.paid_amount || bill.expected_amount));
  const useAccId = params.account_id ?? bill.account_id;

  if (useAccId && amount > 0) {
    await createFinanceTransaction(db, env, userId, {
      account_id: useAccId,
      amount,
      tx_type: 'expense',
      category_id: bill.category_id,
      description: `Thanh toán hóa đơn: ${bill.name}`,
      counterparty: bill.name,
      transacted_at: paidAt,
      source: 'manual',
    });
  }

  if (bill.billing_cycle === 'once') {
    await db
      .prepare("UPDATE bills SET status = 'paid', last_paid_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(paidAt, now, billId, userId)
      .run();
  } else {
    const nextDue = addIntervalToIsoDate(bill.due_date, bill.billing_cycle as FinanceRecurringFrequency);
    await db
      .prepare("UPDATE bills SET status = 'pending', due_date = ?, last_paid_at = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(nextDue, paidAt, now, billId, userId)
      .run();
  }

  const updated = await db.prepare('SELECT * FROM bills WHERE id = ?').bind(billId).first<Record<string, unknown>>();
  return mapBillRow(updated!);
}

export async function deleteBill(db: D1Database, userId: string, billId: string): Promise<void> {
  await db
    .prepare('UPDATE bills SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(new Date().toISOString(), new Date().toISOString(), billId, userId)
    .run();
}

export async function listGoals(db: D1Database, userId: string): Promise<SavingsGoalRecord[]> {
  await ensureFinanceSchema(db);
  const { results } = await db
    .prepare('SELECT * FROM savings_goals WHERE user_id = ? AND deleted_at IS NULL ORDER BY status ASC, target_date ASC')
    .bind(userId)
    .all<Record<string, unknown>>();
  return results.map((r) =>
    computeGoalProgress({
      id: String(r.id),
      user_id: String(r.user_id),
      family_group_id: r.family_group_id ? String(r.family_group_id) : null,
      linked_account_id: r.linked_account_id ? String(r.linked_account_id) : null,
      name: String(r.name),
      goal_kind: String(r.goal_kind || 'custom') as FinanceGoalKind,
      target_amount: Number(r.target_amount || 0),
      current_amount: Number(r.current_amount || 0),
      currency: String(r.currency || 'VND'),
      start_date: String(r.start_date),
      target_date: String(r.target_date),
      status: String(r.status || 'active') as SavingsGoalRecord['status'],
      notes: r.notes ? String(r.notes) : null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }),
  );
}

export async function createGoal(
  db: D1Database,
  user: FinanceUserProfile,
  input: {
    name: string;
    goal_kind?: FinanceGoalKind;
    target_amount: number;
    current_amount?: number;
    target_date: string;
    linked_account_id?: string | null;
    family_group_id?: string | null;
    notes?: string | null;
  },
): Promise<SavingsGoalRecord> {
  const name = String(input.name || '').trim().slice(0, 80);
  const target = Math.round(Number(input.target_amount || 0));
  const current = Math.max(0, Math.round(Number(input.current_amount || 0)));
  if (!name || !Number.isFinite(target) || target <= 0 || !/^\d{4}-\d{2}-\d{2}/.test(input.target_date || '')) {
    throw new FinanceServiceError(400, 'Cần nhập tên mục tiêu, số tiền mục tiêu > 0 và ngày dự kiến');
  }
  await assertFamilyGroupAccess(db, user.id, input.family_group_id);
  await assertAccountOwned(db, user.id, input.linked_account_id);
  const id = newFinanceId('gol');
  const now = new Date().toISOString();
  const startDay = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  await db
    .prepare(
      `INSERT INTO savings_goals (
        id, user_id, family_group_id, linked_account_id, name, goal_kind,
        target_amount, current_amount, currency, start_date, target_date, status, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      user.id,
      input.family_group_id || null,
      input.linked_account_id || null,
      name,
      input.goal_kind || 'custom',
      target,
      current,
      user.currency,
      startDay,
      input.target_date.slice(0, 10),
      current >= target ? 'completed' : 'active',
      input.notes?.trim() || null,
      now,
      now,
    )
    .run();

  const goals = await listGoals(db, user.id);
  return goals.find((g) => g.id === id)!;
}

export async function contributeToGoal(
  db: D1Database,
  env: Env | undefined,
  userId: string,
  goalId: string,
  input: { amount: number; account_id?: string | null; note?: string },
): Promise<SavingsGoalRecord> {
  const row = await db
    .prepare('SELECT * FROM savings_goals WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(goalId, userId)
    .first<Record<string, unknown>>();
  if (!row) throw new FinanceServiceError(404, 'Không tìm thấy mục tiêu tiết kiệm');

  await assertAccountOwned(db, userId, input.account_id);

  const amount = Math.round(Number(input.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) throw new FinanceServiceError(400, 'Số tiền góp mục tiêu phải > 0');

  const now = new Date().toISOString();
  const nextCurrent = Number(row.current_amount || 0) + amount;
  const target = Number(row.target_amount || 0);
  const nextStatus = nextCurrent >= target ? 'completed' : 'active';

  await db.batch([
    db
      .prepare('UPDATE savings_goals SET current_amount = ?, status = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .bind(nextCurrent, nextStatus, now, goalId, userId),
    db
      .prepare(
        `INSERT INTO savings_contributions (id, goal_id, user_id, account_id, amount, contributed_at, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(newFinanceId('sco'), goalId, userId, input.account_id || null, amount, now, input.note?.trim() || null, now),
  ]);

  if (nextStatus === 'completed') {
    await createFinanceNotification(db, env, {
      userId,
      kind: 'goal_milestone',
      severity: 'success',
      title: `Hoàn thành mục tiêu "${String(row.name)}"`,
      body: `Bạn đã đạt ${nextCurrent.toLocaleString('vi-VN')} đ / ${target.toLocaleString('vi-VN')} đ.`,
      entityType: 'savings_goals',
      entityId: goalId,
    });
  }

  const goals = await listGoals(db, userId);
  return goals.find((g) => g.id === goalId)!;
}

export async function deleteGoal(db: D1Database, userId: string, goalId: string): Promise<void> {
  await db
    .prepare('UPDATE savings_goals SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(new Date().toISOString(), new Date().toISOString(), goalId, userId)
    .run();
}

export async function listDebts(db: D1Database, userId: string): Promise<DebtRecord[]> {
  await ensureFinanceSchema(db);
  const { results } = await db
    .prepare('SELECT * FROM debts WHERE user_id = ? AND deleted_at IS NULL ORDER BY status ASC, interest_bps DESC, current_balance DESC')
    .bind(userId)
    .all<Record<string, unknown>>();
  return results.map(mapDebtRow);
}

export async function createDebt(
  db: D1Database,
  user: FinanceUserProfile,
  input: {
    name: string;
    debt_kind?: FinanceDebtKind;
    direction?: FinanceDebtDirection;
    principal_amount: number;
    current_balance?: number;
    interest_rate_pct?: number;
    minimum_monthly_payment?: number;
    due_date?: string | null;
    counterparty?: string | null;
    notes?: string | null;
  },
): Promise<DebtRecord> {
  const name = String(input.name || '').trim().slice(0, 80);
  const principal = Math.round(Number(input.principal_amount || 0));
  const current = Math.max(0, Math.round(Number(input.current_balance ?? principal)));
  if (!name || !Number.isFinite(principal) || principal <= 0) {
    throw new FinanceServiceError(400, 'Cần nhập tên khoản vay/nợ và số tiền gốc > 0');
  }
  const interestBps = Math.max(0, Math.min(20_000, Math.round(Number(input.interest_rate_pct || 0) * 100)));
  const minPay = Math.max(0, Math.round(Number(input.minimum_monthly_payment || 0)));
  const id = newFinanceId('dbt');
  const now = new Date().toISOString();
  const startDay = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);

  await db
    .prepare(
      `INSERT INTO debts (
        id, user_id, name, debt_kind, direction, principal_amount, current_balance,
        interest_bps, minimum_monthly_payment, currency, start_date, due_date, counterparty, status, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      user.id,
      name,
      input.debt_kind || 'bank_loan',
      input.direction === 'receivable' ? 'receivable' : 'payable',
      principal,
      current,
      interestBps,
      minPay,
      user.currency,
      startDay,
      input.due_date ? input.due_date.slice(0, 10) : null,
      input.counterparty?.trim() || null,
      current === 0 ? 'paid_off' : 'active',
      input.notes?.trim() || null,
      now,
      now,
    )
    .run();

  const row = await db.prepare('SELECT * FROM debts WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return mapDebtRow(row!);
}

export async function recordDebtPayment(
  db: D1Database,
  env: Env | undefined,
  userId: string,
  debtId: string,
  input: { total_amount: number; principal_amount?: number; interest_amount?: number; account_id?: string | null; note?: string },
): Promise<{ debt: DebtRecord; payment: DebtPaymentRecord }> {
  const row = await db
    .prepare('SELECT * FROM debts WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(debtId, userId)
    .first<Record<string, unknown>>();
  if (!row) throw new FinanceServiceError(404, 'Không tìm thấy khoản vay/nợ');

  const debt = mapDebtRow(row);
  const totalAmount = Math.round(Number(input.total_amount || 0));
  if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
    throw new FinanceServiceError(400, 'Số tiền thanh toán nợ phải > 0');
  }
  const estMonthlyInterest = Math.round((debt.current_balance * debt.interest_bps) / (12 * 10_000));
  const interestPart =
    input.interest_amount !== undefined
      ? Math.max(0, Math.min(totalAmount, Math.round(input.interest_amount)))
      : Math.min(totalAmount, estMonthlyInterest);
  const principalPart =
    input.principal_amount !== undefined
      ? Math.max(0, Math.round(input.principal_amount))
      : Math.max(0, totalAmount - interestPart);

  const nextBalance = Math.max(0, debt.current_balance - principalPart);
  const nextStatus = nextBalance === 0 ? 'paid_off' : 'active';
  const now = new Date().toISOString();
  const payId = newFinanceId('dpy');

  let txId: string | null = null;
  if (input.account_id) {
    const res = await createFinanceTransaction(db, env, userId, {
      account_id: input.account_id,
      amount: totalAmount,
      tx_type: debt.direction === 'receivable' ? 'income' : 'expense',
      description: `${debt.direction === 'receivable' ? 'Thu hồi khoản cho vay' : 'Trả nợ'}: ${debt.name}`,
      counterparty: debt.counterparty || debt.name,
      transacted_at: now,
      source: 'manual',
    });
    txId = res.transaction.id;
  }

  await db.batch([
    db
      .prepare('UPDATE debts SET current_balance = ?, status = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .bind(nextBalance, nextStatus, now, debtId, userId),
    db
      .prepare(
        `INSERT INTO debt_payments (id, debt_id, user_id, account_id, transaction_id, total_amount, principal_amount, interest_amount, balance_after, paid_at, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(payId, debtId, userId, input.account_id || null, txId, totalAmount, principalPart, interestPart, nextBalance, now, input.note?.trim() || null, now),
  ]);

  const [updatedDebt, payRow] = await Promise.all([
    db.prepare('SELECT * FROM debts WHERE id = ?').bind(debtId).first<Record<string, unknown>>(),
    db.prepare('SELECT * FROM debt_payments WHERE id = ?').bind(payId).first<Record<string, unknown>>(),
  ]);
  return {
    debt: mapDebtRow(updatedDebt!),
    payment: {
      id: String(payRow!.id),
      debt_id: String(payRow!.debt_id),
      user_id: String(payRow!.user_id),
      account_id: payRow!.account_id ? String(payRow!.account_id) : null,
      transaction_id: payRow!.transaction_id ? String(payRow!.transaction_id) : null,
      total_amount: Number(payRow!.total_amount),
      principal_amount: Number(payRow!.principal_amount),
      interest_amount: Number(payRow!.interest_amount),
      balance_after: Number(payRow!.balance_after),
      paid_at: String(payRow!.paid_at),
      note: payRow!.note ? String(payRow!.note) : null,
      created_at: String(payRow!.created_at),
    },
  };
}

export async function deleteDebt(db: D1Database, userId: string, debtId: string): Promise<void> {
  await db
    .prepare('UPDATE debts SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(new Date().toISOString(), new Date().toISOString(), debtId, userId)
    .run();
}

export async function listAssets(db: D1Database, userId: string): Promise<AssetRecord[]> {
  await ensureFinanceSchema(db);
  const { results } = await db
    .prepare('SELECT * FROM assets WHERE user_id = ? AND deleted_at IS NULL ORDER BY current_value DESC, created_at DESC')
    .bind(userId)
    .all<Record<string, unknown>>();
  return results.map(mapAssetRow);
}

export async function createAsset(
  db: D1Database,
  user: FinanceUserProfile,
  input: {
    name: string;
    asset_kind: AssetRecord['asset_kind'];
    current_value: number;
    purchase_value?: number;
    linked_account_id?: string | null;
    notes?: string | null;
  },
): Promise<AssetRecord> {
  const name = String(input.name || '').trim().slice(0, 80);
  const val = Math.max(0, Math.round(Number(input.current_value || 0)));
  if (!name || !Number.isFinite(val)) throw new FinanceServiceError(400, 'Cần nhập tên tài sản và giá trị hợp lệ');

  await assertAccountOwned(db, user.id, input.linked_account_id);

  const id = newFinanceId('ast');
  const now = new Date().toISOString();
  const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const history: AssetValuationPoint[] = [{ date: today, value: val, note: 'Khởi tạo' }];

  await db
    .prepare(
      `INSERT INTO assets (id, user_id, linked_account_id, name, asset_kind, current_value, purchase_value, currency, acquired_at, valuation_history_json, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      user.id,
      input.linked_account_id || null,
      name,
      input.asset_kind || 'other',
      val,
      Math.max(0, Math.round(Number(input.purchase_value ?? val))),
      user.currency,
      today,
      JSON.stringify(history),
      input.notes?.trim() || null,
      now,
      now,
    )
    .run();

  const row = await db.prepare('SELECT * FROM assets WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return mapAssetRow(row!);
}

export async function updateAssetValuation(
  db: D1Database,
  userId: string,
  assetId: string,
  newValue: number,
  note?: string,
): Promise<AssetRecord> {
  const row = await db
    .prepare('SELECT * FROM assets WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .bind(assetId, userId)
    .first<Record<string, unknown>>();
  if (!row) throw new FinanceServiceError(404, 'Không tìm thấy tài sản');
  const asset = mapAssetRow(row);
  const val = Math.max(0, Math.round(Number(newValue)));
  const today = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const nextHistory = [...asset.valuation_history, { date: today, value: val, note: note?.trim() || 'Cập nhật định giá' }].slice(-40);
  const now = new Date().toISOString();

  await db
    .prepare('UPDATE assets SET current_value = ?, valuation_history_json = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(val, JSON.stringify(nextHistory), now, assetId, userId)
    .run();
  const updated = await db.prepare('SELECT * FROM assets WHERE id = ?').bind(assetId).first<Record<string, unknown>>();
  return mapAssetRow(updated!);
}

export async function deleteAsset(db: D1Database, userId: string, assetId: string): Promise<void> {
  await db
    .prepare('UPDATE assets SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(new Date().toISOString(), new Date().toISOString(), assetId, userId)
    .run();
}

export async function listRecurringTransactions(db: D1Database, userId: string): Promise<RecurringTransactionRecord[]> {
  await ensureFinanceSchema(db);
  const { results } = await db
    .prepare('SELECT * FROM recurring_transactions WHERE user_id = ? AND deleted_at IS NULL ORDER BY next_run_date ASC')
    .bind(userId)
    .all<Record<string, unknown>>();
  return results.map((r) => ({
    id: String(r.id),
    user_id: String(r.user_id),
    account_id: String(r.account_id),
    to_account_id: r.to_account_id ? String(r.to_account_id) : null,
    category_id: r.category_id ? String(r.category_id) : null,
    title: String(r.title),
    amount: Number(r.amount || 0),
    currency: String(r.currency || 'VND'),
    tx_type: String(r.tx_type || 'expense') as FinanceTxType,
    frequency: String(r.frequency || 'monthly') as FinanceRecurringFrequency,
    next_run_date: String(r.next_run_date),
    last_run_at: r.last_run_at ? String(r.last_run_at) : null,
    is_active: Boolean(r.is_active),
    notes: r.notes ? String(r.notes) : null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  }));
}

export async function createRecurringTransaction(
  db: D1Database,
  user: FinanceUserProfile,
  input: {
    title: string;
    account_id: string;
    to_account_id?: string | null;
    category_id?: string | null;
    amount: number;
    tx_type: FinanceTxType;
    frequency: FinanceRecurringFrequency;
    next_run_date: string;
    notes?: string | null;
  },
): Promise<RecurringTransactionRecord> {
  const title = String(input.title || '').trim().slice(0, 80);
  const amount = Math.round(Number(input.amount || 0));
  if (!title || !Number.isFinite(amount) || amount <= 0 || !input.account_id) {
    throw new FinanceServiceError(400, 'Cần nhập tên giao dịch định kỳ, tài khoản và số tiền > 0');
  }
  await assertAccountOwned(db, user.id, input.account_id);
  await assertAccountOwned(db, user.id, input.to_account_id);
  await assertCategoryOwned(db, user.id, input.category_id);
  const id = newFinanceId('rec');
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO recurring_transactions (id, user_id, account_id, to_account_id, category_id, title, amount, currency, tx_type, frequency, next_run_date, is_active, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    )
    .bind(
      id,
      user.id,
      input.account_id,
      input.to_account_id || null,
      input.category_id || null,
      title,
      amount,
      user.currency,
      input.tx_type || 'expense',
      input.frequency || 'monthly',
      input.next_run_date.slice(0, 10),
      input.notes?.trim() || null,
      now,
      now,
    )
    .run();
  const list = await listRecurringTransactions(db, user.id);
  return list.find((r) => r.id === id)!;
}

export async function deleteRecurringTransaction(db: D1Database, userId: string, recId: string): Promise<void> {
  await db
    .prepare('UPDATE recurring_transactions SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .bind(new Date().toISOString(), new Date().toISOString(), recId, userId)
    .run();
}

export async function listNotifications(db: D1Database, userId: string): Promise<FinanceNotificationRecord[]> {
  await ensureFinanceSchema(db);
  const { results } = await db
    .prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 60')
    .bind(userId)
    .all<Record<string, unknown>>();
  return results.map((r) => ({
    id: String(r.id),
    user_id: String(r.user_id),
    kind: String(r.kind),
    severity: (r.severity ? String(r.severity) : 'info') as FinanceNotificationRecord['severity'],
    title: String(r.title),
    body: String(r.body),
    related_entity_type: r.related_entity_type ? String(r.related_entity_type) : null,
    related_entity_id: r.related_entity_id ? String(r.related_entity_id) : null,
    is_read: Boolean(r.is_read),
    channels_sent: safeJsonParse<string[]>(r.channels_sent_json, ['in_app']),
    created_at: String(r.created_at),
  }));
}

export async function markNotificationRead(db: D1Database, userId: string, notifId: string | 'all'): Promise<void> {
  if (notifId === 'all') {
    await db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').bind(userId).run();
    return;
  }
  await db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?').bind(notifId, userId).run();
}

export async function listFamilyGroupsForUser(db: D1Database, userId: string): Promise<{
  groups: FamilyGroupRecord[];
  shared_accounts: FinancialAccountRecord[];
  shared_budgets: BudgetRecord[];
  shared_bills: BillRecord[];
  shared_goals: SavingsGoalRecord[];
  shared_transactions: FinanceTransactionRecord[];
}> {
  await ensureFinanceSchema(db);
  const { results: memberships } = await db
    .prepare(
      `SELECT DISTINCT g.*
       FROM family_groups g
       LEFT JOIN family_members m ON m.family_group_id = g.id
       WHERE g.deleted_at IS NULL AND (g.owner_user_id = ? OR (m.user_id = ? AND m.status = 'active'))`,
    )
    .bind(userId, userId)
    .all<Record<string, unknown>>();

  const groups: FamilyGroupRecord[] = [];
  const groupIds: string[] = [];

  for (const g of memberships) {
    const gid = String(g.id);
    groupIds.push(gid);
    const { results: memRows } = await db
      .prepare('SELECT * FROM family_members WHERE family_group_id = ? ORDER BY created_at ASC')
      .bind(gid)
      .all<Record<string, unknown>>();
    const members: FamilyMemberRecord[] = memRows.map((m) => ({
      id: String(m.id),
      family_group_id: gid,
      user_id: m.user_id ? String(m.user_id) : null,
      invited_email: String(m.invited_email),
      display_name: String(m.display_name),
      role: String(m.role || 'member') as FamilyMemberRecord['role'],
      status: String(m.status || 'active') as FamilyMemberRecord['status'],
      joined_at: m.joined_at ? String(m.joined_at) : null,
      created_at: String(m.created_at),
    }));
    groups.push({
      id: gid,
      owner_user_id: String(g.owner_user_id),
      name: String(g.name),
      invite_code: String(g.invite_code),
      shared_fund_balance: Number(g.shared_fund_balance || 0),
      currency: String(g.currency || 'VND'),
      privacy_mode: g.privacy_mode === 'shared_totals' ? 'shared_totals' : 'strict',
      members,
      created_at: String(g.created_at),
    });
  }

  if (groupIds.length === 0) {
    return { groups: [], shared_accounts: [], shared_budgets: [], shared_bills: [], shared_goals: [], shared_transactions: [] };
  }

  const placeholders = groupIds.map(() => '?').join(',');
  // STRICT PRIVACY: ONLY return accounts/transactions/bills/goals where family_group_id IN (groupIds).
  // Other members' personal (non-shared) rows remain completely invisible!
  const [accRes, billRes, goalRes, txRes] = await Promise.all([
    db.prepare(`SELECT * FROM financial_accounts WHERE family_group_id IN (${placeholders}) AND deleted_at IS NULL`).bind(...groupIds).all<Record<string, unknown>>(),
    db.prepare(`SELECT * FROM bills WHERE family_group_id IN (${placeholders}) AND deleted_at IS NULL ORDER BY due_date ASC`).bind(...groupIds).all<Record<string, unknown>>(),
    db.prepare(`SELECT * FROM savings_goals WHERE family_group_id IN (${placeholders}) AND deleted_at IS NULL`).bind(...groupIds).all<Record<string, unknown>>(),
    db.prepare(`SELECT * FROM finance_transactions WHERE family_group_id IN (${placeholders}) AND deleted_at IS NULL ORDER BY transacted_at DESC LIMIT 50`).bind(...groupIds).all<Record<string, unknown>>(),
  ]);

  return {
    groups,
    shared_accounts: accRes.results.map(mapAccountRow),
    shared_budgets: [],
    shared_bills: billRes.results.map(mapBillRow),
    shared_goals: goalRes.results.map((r) =>
      computeGoalProgress({
        id: String(r.id),
        user_id: String(r.user_id),
        family_group_id: r.family_group_id ? String(r.family_group_id) : null,
        linked_account_id: r.linked_account_id ? String(r.linked_account_id) : null,
        name: String(r.name),
        goal_kind: String(r.goal_kind || 'custom') as FinanceGoalKind,
        target_amount: Number(r.target_amount || 0),
        current_amount: Number(r.current_amount || 0),
        currency: String(r.currency || 'VND'),
        start_date: String(r.start_date),
        target_date: String(r.target_date),
        status: String(r.status || 'active') as SavingsGoalRecord['status'],
        notes: r.notes ? String(r.notes) : null,
        created_at: String(r.created_at),
        updated_at: String(r.updated_at),
      }),
    ),
    shared_transactions: txRes.results.map(mapFinanceTxRow),
  };
}

export async function createFamilyGroup(
  db: D1Database,
  user: FinanceUserProfile,
  input: { name: string; shared_fund_balance?: number },
): Promise<FamilyGroupRecord> {
  assertPlanAllows(user.plan_tier, 'familyGroups');
  const name = String(input.name || '').trim().slice(0, 80);
  if (!name) throw new FinanceServiceError(400, 'Vui lòng nhập tên nhóm gia đình');
  const gid = newFinanceId('fam');
  const inviteCode = `FAM-${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  const now = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `INSERT INTO family_groups (id, owner_user_id, name, invite_code, shared_fund_balance, currency, privacy_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'strict', ?, ?)`,
      )
      .bind(gid, user.id, name, inviteCode, Math.max(0, Math.round(Number(input.shared_fund_balance || 0))), user.currency, now, now),
    db
      .prepare(
        `INSERT INTO family_members (id, family_group_id, user_id, invited_email, display_name, role, status, joined_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'owner', 'active', ?, ?, ?)`,
      )
      .bind(newFinanceId('fmem'), gid, user.id, user.email, user.display_name, now, now, now),
  ]);

  const data = await listFamilyGroupsForUser(db, user.id);
  return data.groups.find((g) => g.id === gid)!;
}

export async function inviteOrJoinFamilyGroup(
  db: D1Database,
  user: FinanceUserProfile,
  input: { invite_code?: string; family_group_id?: string; invite_email?: string; role?: 'admin' | 'member' | 'viewer' },
): Promise<FamilyGroupRecord> {
  const now = new Date().toISOString();
  if (input.invite_code) {
    const grp = await db
      .prepare('SELECT * FROM family_groups WHERE UPPER(invite_code) = UPPER(?) AND deleted_at IS NULL')
      .bind(input.invite_code.trim())
      .first<Record<string, unknown>>();
    if (!grp) throw new FinanceServiceError(404, 'Mã mời nhóm gia đình không hợp lệ');
    const gid = String(grp.id);
    await db
      .prepare(
        `INSERT INTO family_members (id, family_group_id, user_id, invited_email, display_name, role, status, joined_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'member', 'active', ?, ?, ?)
         ON CONFLICT(family_group_id, invited_email) DO UPDATE SET user_id = excluded.user_id, status = 'active', joined_at = excluded.joined_at, updated_at = excluded.updated_at`,
      )
      .bind(newFinanceId('fmem'), gid, user.id, user.email, user.display_name, now, now, now)
      .run();
    const res = await listFamilyGroupsForUser(db, user.id);
    return res.groups.find((g) => g.id === gid)!;
  }

  if (!input.family_group_id || !input.invite_email) {
    throw new FinanceServiceError(400, 'Cần mã mời để tham gia hoặc ID nhóm + email để mời thành viên');
  }
  assertPlanAllows(user.plan_tier, 'familyGroups');
  const ownGroup = await db
    .prepare('SELECT id FROM family_groups WHERE id = ? AND owner_user_id = ? AND deleted_at IS NULL')
    .bind(input.family_group_id, user.id)
    .first();
  if (!ownGroup) throw new FinanceServiceError(403, 'Chỉ trưởng nhóm mới có quyền mời thành viên');

  const cleanEmail = input.invite_email.trim().toLowerCase();
  const targetUser = await db
    .prepare('SELECT id, display_name FROM users WHERE LOWER(email) = LOWER(?) AND deleted_at IS NULL')
    .bind(cleanEmail)
    .first<{ id: string; display_name: string }>();

  await db
    .prepare(
      `INSERT INTO family_members (id, family_group_id, user_id, invited_email, display_name, role, status, joined_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(family_group_id, invited_email) DO UPDATE SET role = excluded.role, updated_at = excluded.updated_at`,
    )
    .bind(
      newFinanceId('fmem'),
      input.family_group_id,
      targetUser?.id || null,
      cleanEmail,
      targetUser?.display_name || cleanEmail.split('@')[0],
      input.role || 'member',
      targetUser ? 'active' : 'invited',
      targetUser ? now : null,
      now,
      now,
    )
    .run();

  const res = await listFamilyGroupsForUser(db, user.id);
  return res.groups.find((g) => g.id === input.family_group_id)!;
}

export async function getCashFlowReportForUser(
  db: D1Database,
  userId: string,
  period: FinancePeriod = 'month',
  accountIdFilter?: string | null,
): Promise<CashFlowAnalyticsReport> {
  const [{ data: txs }, accounts, categories, assets, debts, bills, recurring, snapRows] = await Promise.all([
    listFinanceTransactions(db, userId, { limit: 500 }),
    listFinancialAccounts(db, userId),
    listCategories(db, userId),
    listAssets(db, userId),
    listDebts(db, userId),
    listBills(db, userId),
    listRecurringTransactions(db, userId),
    db
      .prepare('SELECT snapshot_date, MAX(net_worth) as net_worth, MAX(total_assets) as total_assets, MAX(total_debts) as total_debts FROM account_snapshots WHERE user_id = ? GROUP BY snapshot_date ORDER BY snapshot_date ASC LIMIT 90')
      .bind(userId)
      .all<{ snapshot_date: string; net_worth: number; total_assets: number; total_debts: number }>(),
  ]);

  return computeCashFlowAnalytics({
    transactions: txs,
    accounts,
    categories,
    assets,
    debts,
    bills,
    recurring,
    snapshots: snapRows.results,
    period,
    accountIdFilter,
  });
}

export async function getFinanceDashboard(
  db: D1Database,
  user: FinanceUserProfile,
  period: FinancePeriod = 'month',
): Promise<FinanceDashboardSummary> {
  const [cashflow, accounts, txList, bills, budgets, goals, debts, assets, notifs] = await Promise.all([
    getCashFlowReportForUser(db, user.id, period),
    listFinancialAccounts(db, user.id),
    listFinanceTransactions(db, user.id, { limit: 15 }),
    listBills(db, user.id),
    listBudgets(db, user.id),
    listGoals(db, user.id),
    listDebts(db, user.id),
    listAssets(db, user.id),
    listNotifications(db, user.id),
  ]);

  const activeAccounts = accounts.filter((a) => !a.is_archived);
  const totalBalance = activeAccounts.reduce((s, a) => s + a.balance, 0);
  const standaloneAssets = assets.filter((a) => !a.linked_account_id).reduce((s, a) => s + a.current_value, 0);
  const totalReceivables = debts.filter((d) => d.direction === 'receivable' && d.status === 'active').reduce((s, d) => s + d.current_balance, 0);
  const totalDebts = debts.filter((d) => d.direction === 'payable' && d.status === 'active').reduce((s, d) => s + d.current_balance, 0);
  const totalAssets = totalBalance + standaloneAssets + totalReceivables;
  const netWorth = totalAssets - totalDebts;

  const alerts: FinanceAlertItem[] = [];
  for (const b of bills) {
    if (b.status === 'overdue') {
      alerts.push({
        id: `alt_bill_${b.id}`,
        severity: 'critical',
        title: `Hóa đơn quá hạn: ${b.name}`,
        message: `Hạn ${b.due_date} · Số tiền ${b.expected_amount.toLocaleString('vi-VN')} đ`,
        target_tab: 'bills',
      });
    } else if (b.status === 'pending' && (b.days_until_due ?? 99) <= b.remind_days_before) {
      alerts.push({
        id: `alt_bill_soon_${b.id}`,
        severity: 'warning',
        title: `Sắp đến hạn: ${b.name}`,
        message: `Còn ${Math.max(0, b.days_until_due || 0)} ngày · ${b.expected_amount.toLocaleString('vi-VN')} đ`,
        target_tab: 'bills',
      });
    }
  }
  for (const bdg of budgets) {
    for (const c of bdg.categories) {
      if (c.alert_level >= 80) {
        alerts.push({
          id: `alt_bdg_${c.id}`,
          severity: c.alert_level >= 100 ? 'critical' : 'warning',
          title: `Ngân sách ${c.category_name} đạt ${c.utilization_pct}%`,
          message: `Đã dùng ${c.spent_amount.toLocaleString('vi-VN')} / ${c.effective_limit.toLocaleString('vi-VN')} đ`,
          target_tab: 'budgets',
        });
      }
    }
  }
  for (const acc of activeAccounts) {
    if (acc.connection_status === 'error') {
      alerts.push({
        id: `alt_acc_${acc.id}`,
        severity: 'warning',
        title: `Lỗi đồng bộ tài khoản ${acc.name}`,
        message: 'Kiểm tra lại kết nối nhận Email / Webhook.',
        target_tab: 'accounts',
      });
    }
  }

  return {
    profile: user,
    period,
    total_account_balance: totalBalance,
    total_assets: totalAssets,
    total_receivables: totalReceivables,
    total_debts: totalDebts,
    net_worth: netWorth,
    period_income: cashflow.total_income,
    period_expense: cashflow.total_expense,
    net_cashflow: cashflow.net_cashflow,
    savings_rate_pct: cashflow.savings_rate_pct,
    projected_eom_balance: cashflow.projected_eom_balance,
    cashflow,
    accounts: activeAccounts,
    recent_transactions: txList.data.slice(0, 10),
    upcoming_bills: bills.filter((b) => b.status !== 'paid').slice(0, 8),
    budgets,
    goals,
    alerts: alerts.slice(0, 10),
    unread_notifications_count: notifs.filter((n) => !n.is_read).length,
  };
}

/** Runs on Worker cron: marks overdue bills, creates bill reminder notifications, executes due recurring transactions. */
export async function runScheduledFinanceTasks(db: D1Database, env?: Env): Promise<void> {
  await ensureFinanceSchema(db);
  const todayDay = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const now = new Date().toISOString();

  await db
    .prepare("UPDATE bills SET status = 'overdue', updated_at = ? WHERE deleted_at IS NULL AND status = 'pending' AND due_date < ?")
    .bind(now, todayDay)
    .run();

  const { results: dueRecurring } = await db
    .prepare('SELECT * FROM recurring_transactions WHERE deleted_at IS NULL AND is_active = 1 AND next_run_date <= ? LIMIT 50')
    .bind(todayDay)
    .all<Record<string, unknown>>();

  for (const rec of dueRecurring) {
    try {
      await createFinanceTransaction(db, env, String(rec.user_id), {
        account_id: String(rec.account_id),
        to_account_id: rec.to_account_id ? String(rec.to_account_id) : null,
        amount: Number(rec.amount || 0),
        tx_type: String(rec.tx_type || 'expense') as FinanceTxType,
        category_id: rec.category_id ? String(rec.category_id) : null,
        description: String(rec.title),
        transacted_at: now,
        source: 'recurring',
        bank_ref_id: `REC:${String(rec.id)}:${String(rec.next_run_date)}`,
      });
      const nextDate = addIntervalToIsoDate(String(rec.next_run_date), String(rec.frequency || 'monthly') as FinanceRecurringFrequency);
      await db
        .prepare('UPDATE recurring_transactions SET next_run_date = ?, last_run_at = ?, updated_at = ? WHERE id = ?')
        .bind(nextDate, now, now, String(rec.id))
        .run();
    } catch {
      // keep cron resilient
    }
  }
}

export async function exportUserPrivacyBackup(db: D1Database, userId: string): Promise<Record<string, unknown>> {
  const [profile, accounts, categories, rules, txs, budgets, bills, goals, debts, assets] = await Promise.all([
    getFinanceUserById(db, userId),
    listFinancialAccounts(db, userId),
    listCategories(db, userId),
    listRules(db, userId),
    listFinanceTransactions(db, userId, { limit: 500 }),
    listBudgets(db, userId),
    listBills(db, userId),
    listGoals(db, userId),
    listDebts(db, userId),
    listAssets(db, userId),
  ]);
  await recordFinanceAudit(db, { userId, action: 'privacy.export', entityType: 'users', entityId: userId });
  return {
    exported_at: new Date().toISOString(),
    schema_version: 'pay_finance_v1',
    profile,
    accounts,
    categories,
    rules,
    transactions: txs.data,
    budgets,
    bills,
    goals,
    debts,
    assets,
  };
}

export async function restoreUserPrivacyBackup(
  db: D1Database,
  user: FinanceUserProfile,
  backup: Record<string, unknown>,
  cryptoSecret = 'pf-restore-secret',
): Promise<{
  restored_accounts: number;
  restored_transactions: number;
  restored_goals: number;
  restored_bills: number;
}> {
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
    throw new FinanceServiceError(400, 'Tệp sao lưu JSON không hợp lệ');
  }

  const accIdMap = new Map<string, string>();
  const existingAccounts = await listFinancialAccounts(db, user.id);
  const existingByName = new Map(existingAccounts.map((a) => [a.name.toLowerCase(), a.id]));

  let restoredAccounts = 0;
  const rawAccounts = Array.isArray(backup.accounts) ? (backup.accounts as Array<Record<string, unknown>>) : [];
  for (const rawAcc of rawAccounts.slice(0, 60)) {
    const oldId = String(rawAcc.id || '');
    const accName = String(rawAcc.name || '').trim();
    if (!accName) continue;
    const hitId = existingByName.get(accName.toLowerCase());
    if (hitId) {
      if (oldId) accIdMap.set(oldId, hitId);
      continue;
    }
    const created = await createFinancialAccount(
      db,
      user,
      {
        name: accName,
        provider_name: typeof rawAcc.provider_name === 'string' ? rawAcc.provider_name : accName,
        provider_code: typeof rawAcc.provider_code === 'string' ? rawAcc.provider_code : null,
        account_type: (typeof rawAcc.account_type === 'string' ? rawAcc.account_type : 'bank') as FinanceAccountType,
        currency: typeof rawAcc.currency === 'string' ? rawAcc.currency : user.currency,
        initial_balance: Number(rawAcc.balance ?? rawAcc.initial_balance ?? 0),
        connection_source: rawAcc.connection_status === 'connected' ? 'email' : 'manual',
      },
      cryptoSecret,
    );
    if (oldId) accIdMap.set(oldId, created.id);
    existingByName.set(accName.toLowerCase(), created.id);
    restoredAccounts += 1;
  }

  const fallbackAccId = existingAccounts[0]?.id || Array.from(accIdMap.values())[0] || '';
  const existingCats = await listCategories(db, user.id);
  const catByName = new Map(existingCats.map((c) => [`${c.kind}:${c.name.toLowerCase()}`, c.id]));
  const catIdMap = new Map<string, string>();

  const rawCats = Array.isArray(backup.categories) ? (backup.categories as Array<Record<string, unknown>>) : [];
  for (const rc of rawCats.slice(0, 100)) {
    const oldCatId = String(rc.id || '');
    const kind: FinanceCategoryKind = rc.kind === 'income' ? 'income' : 'expense';
    const cname = String(rc.name || '').trim();
    if (!cname) continue;
    const existingCat = catByName.get(`${kind}:${cname.toLowerCase()}`);
    if (existingCat) {
      if (oldCatId) catIdMap.set(oldCatId, existingCat);
    } else {
      const createdCat = await createCategory(db, user.id, {
        name: cname,
        name_en: typeof rc.name_en === 'string' ? rc.name_en : undefined,
        kind,
        color: typeof rc.color === 'string' ? rc.color : undefined,
      });
      if (oldCatId) catIdMap.set(oldCatId, createdCat.id);
      catByName.set(`${kind}:${cname.toLowerCase()}`, createdCat.id);
    }
  }

  let restoredTxs = 0;
  const rawTxs = Array.isArray(backup.transactions) ? (backup.transactions as Array<Record<string, unknown>>) : [];
  for (const rtx of rawTxs.slice(0, 500)) {
    const targetAccId = accIdMap.get(String(rtx.account_id || '')) || fallbackAccId;
    if (!targetAccId) continue;
    const txType: FinanceTxType =
      rtx.tx_type === 'income' || rtx.tx_type === 'transfer' ? rtx.tx_type : 'expense';
    if (txType === 'transfer' && rtx.transfer_direction === 'in') continue;
    const toAccId = rtx.transfer_to_account_id ? accIdMap.get(String(rtx.transfer_to_account_id)) || null : null;
    if (txType === 'transfer' && (!toAccId || toAccId === targetAccId)) continue;
    const amt = Math.round(Number(rtx.amount || 0));
    if (!Number.isFinite(amt) || amt <= 0) continue;

    const outcome = await createFinanceTransaction(db, undefined, user.id, {
      account_id: targetAccId,
      to_account_id: toAccId,
      amount: amt,
      tx_type: txType,
      category_id: rtx.category_id ? catIdMap.get(String(rtx.category_id)) || null : null,
      description: typeof rtx.description === 'string' ? rtx.description : '',
      counterparty: typeof rtx.counterparty === 'string' ? rtx.counterparty : null,
      transacted_at: typeof rtx.transacted_at === 'string' ? rtx.transacted_at : undefined,
      source: 'manual',
      bank_ref_id: typeof rtx.bank_ref_id === 'string' ? rtx.bank_ref_id : null,
      notes: typeof rtx.notes === 'string' ? rtx.notes : null,
      skip_balance_delta: txType !== 'transfer',
    });
    if (!outcome.duplicate) restoredTxs += 1;
  }

  let restoredBills = 0;
  if (FINANCE_PLAN_LIMITS[user.plan_tier].bills && Array.isArray(backup.bills)) {
    for (const rb of (backup.bills as Array<Record<string, unknown>>).slice(0, 50)) {
      try {
        await createBill(db, user, {
          name: String(rb.name || ''),
          expected_amount: Number(rb.expected_amount || 0),
          due_date: String(rb.due_date || new Date().toISOString().slice(0, 10)),
          billing_cycle: (typeof rb.billing_cycle === 'string' ? rb.billing_cycle : 'monthly') as BillRecord['billing_cycle'],
          account_id: rb.account_id ? accIdMap.get(String(rb.account_id)) || null : null,
        });
        restoredBills += 1;
      } catch {
        // skip invalid rows
      }
    }
  }

  let restoredGoals = 0;
  if (FINANCE_PLAN_LIMITS[user.plan_tier].goals && Array.isArray(backup.goals)) {
    for (const rg of (backup.goals as Array<Record<string, unknown>>).slice(0, 50)) {
      try {
        await createGoal(db, user, {
          name: String(rg.name || ''),
          target_amount: Number(rg.target_amount || 0),
          current_amount: Number(rg.current_amount || 0),
          target_date: String(rg.target_date || new Date().toISOString().slice(0, 10)),
          linked_account_id: rg.linked_account_id ? accIdMap.get(String(rg.linked_account_id)) || null : null,
        });
        restoredGoals += 1;
      } catch {
        // skip invalid rows
      }
    }
  }

  await recordFinanceAudit(db, {
    userId: user.id,
    action: 'privacy.restore',
    entityType: 'users',
    entityId: user.id,
    metadata: { restoredAccounts, restoredTxs, restoredBills, restoredGoals },
  });

  return {
    restored_accounts: restoredAccounts,
    restored_transactions: restoredTxs,
    restored_goals: restoredGoals,
    restored_bills: restoredBills,
  };
}

export async function permanentlyDeleteFinanceUser(db: D1Database, userId: string): Promise<void> {
  if (userId === 'usr_owner') {
    // For shared owner SSO profile, clear finance tables cleanly without removing Pay Personal merchant tables
    await db.batch([
      db.prepare('DELETE FROM transaction_attachments WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM finance_transactions WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM budget_categories WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM budgets WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM bills WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM savings_contributions WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM savings_goals WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM debt_payments WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM debts WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM assets WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM account_snapshots WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM recurring_transactions WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM bank_connections WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM financial_accounts WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM transaction_rules WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM notifications WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM import_jobs WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM audit_logs WHERE user_id = ?').bind(userId),
    ]);
    return;
  }
  await db.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
}
