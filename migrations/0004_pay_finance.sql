-- Pay Finance (Personal Finance Management) D1 Schema (22 tables)
-- Strict topological order for SQLite PRAGMA foreign_keys = ON compatibility.

-- 1. Users & Preferences
CREATE TABLE IF NOT EXISTS users (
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
);

-- 2. Family Groups
CREATE TABLE IF NOT EXISTS family_groups (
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
);

-- 3. Family Members
CREATE TABLE IF NOT EXISTS family_members (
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
);
CREATE INDEX IF NOT EXISTS idx_family_members_user ON family_members(user_id, status);

-- 4. Financial Accounts (Bank, Cash, E-Wallet, Savings, Investment, Custom)
CREATE TABLE IF NOT EXISTS financial_accounts (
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
);
CREATE INDEX IF NOT EXISTS idx_fin_accounts_user ON financial_accounts(user_id, deleted_at, is_archived);
CREATE INDEX IF NOT EXISTS idx_fin_accounts_legacy ON financial_accounts(user_id, legacy_bank_account_id);
CREATE INDEX IF NOT EXISTS idx_fin_accounts_family ON financial_accounts(family_group_id, deleted_at);

-- 5. Bank Connections (Metadata & encrypted identifier only; zero bank passwords/OTPs)
CREATE TABLE IF NOT EXISTS bank_connections (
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
);
CREATE INDEX IF NOT EXISTS idx_bank_connections_user ON bank_connections(user_id, account_id);

-- 6. Transaction Categories (Default + custom parent/subcategories)
CREATE TABLE IF NOT EXISTS transaction_categories (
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
);
CREATE INDEX IF NOT EXISTS idx_tx_categories_user ON transaction_categories(user_id, kind, deleted_at);

-- 7. Smart Categorization Rules
CREATE TABLE IF NOT EXISTS transaction_rules (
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
);
CREATE INDEX IF NOT EXISTS idx_tx_rules_user ON transaction_rules(user_id, is_active, priority);

-- 8. Recurring Transactions
CREATE TABLE IF NOT EXISTS recurring_transactions (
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
);
CREATE INDEX IF NOT EXISTS idx_recurring_tx_due ON recurring_transactions(user_id, is_active, next_run_date);

-- 9. Finance Transactions (Ledger with double-entry internal transfers & deduplication)
CREATE TABLE IF NOT EXISTS finance_transactions (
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
);
CREATE INDEX IF NOT EXISTS idx_fin_tx_user_date ON finance_transactions(user_id, transacted_at DESC);
CREATE INDEX IF NOT EXISTS idx_fin_tx_account_date ON finance_transactions(user_id, account_id, transacted_at DESC);
CREATE INDEX IF NOT EXISTS idx_fin_tx_category ON finance_transactions(user_id, category_id);
CREATE INDEX IF NOT EXISTS idx_fin_tx_legacy ON finance_transactions(user_id, legacy_tx_id);
CREATE INDEX IF NOT EXISTS idx_fin_tx_family ON finance_transactions(family_group_id, transacted_at DESC);

-- 10. Transaction Receipt Attachments
CREATE TABLE IF NOT EXISTS transaction_attachments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  transaction_id TEXT NOT NULL REFERENCES finance_transactions(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  data_url TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_tx_attachments_tx ON transaction_attachments(user_id, transaction_id);

-- 11. Monthly Budgets
CREATE TABLE IF NOT EXISTS budgets (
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
);
CREATE INDEX IF NOT EXISTS idx_budgets_user_month ON budgets(user_id, month, deleted_at);

-- 12. Budget Category Allocations
CREATE TABLE IF NOT EXISTS budget_categories (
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
);
CREATE INDEX IF NOT EXISTS idx_budget_categories_budget ON budget_categories(budget_id, user_id);

-- 13. Bills & Recurring Payment Schedules
CREATE TABLE IF NOT EXISTS bills (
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
);
CREATE INDEX IF NOT EXISTS idx_bills_user_due ON bills(user_id, status, due_date);

-- 14. Savings Goals
CREATE TABLE IF NOT EXISTS savings_goals (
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
);
CREATE INDEX IF NOT EXISTS idx_savings_goals_user ON savings_goals(user_id, status, deleted_at);

-- 15. Savings Goal Contributions
CREATE TABLE IF NOT EXISTS savings_contributions (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES savings_goals(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id TEXT REFERENCES financial_accounts(id) ON DELETE SET NULL,
  transaction_id TEXT REFERENCES finance_transactions(id) ON DELETE SET NULL,
  amount INTEGER NOT NULL,
  contributed_at TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_savings_contrib_goal ON savings_contributions(goal_id, user_id);

-- 16. Debts & Loans (Payable & Receivable)
CREATE TABLE IF NOT EXISTS debts (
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
);
CREATE INDEX IF NOT EXISTS idx_debts_user ON debts(user_id, direction, status, deleted_at);

-- 17. Debt Payments Ledger
CREATE TABLE IF NOT EXISTS debt_payments (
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
);
CREATE INDEX IF NOT EXISTS idx_debt_payments_debt ON debt_payments(debt_id, user_id);

-- 18. Assets & Net Worth Components
CREATE TABLE IF NOT EXISTS assets (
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
);
CREATE INDEX IF NOT EXISTS idx_assets_user ON assets(user_id, asset_kind, deleted_at);

-- 19. Daily Account & Net Worth Snapshots
CREATE TABLE IF NOT EXISTS account_snapshots (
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
);
CREATE INDEX IF NOT EXISTS idx_account_snapshots_user_date ON account_snapshots(user_id, snapshot_date DESC);

-- 20. Financial Notifications & Alerts
CREATE TABLE IF NOT EXISTS notifications (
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
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read, created_at DESC);

-- 21. CSV / Excel Statement Import Jobs
CREATE TABLE IF NOT EXISTS import_jobs (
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
);
CREATE INDEX IF NOT EXISTS idx_import_jobs_user ON import_jobs(user_id, created_at DESC);

-- 22. Security Audit Logs (PII-scrubbed, hashed IP)
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  ip_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id, created_at DESC);
