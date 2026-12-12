-- Credit card support on bank_accounts (Phase 1 + Phase 2)
ALTER TABLE bank_accounts ADD COLUMN account_type TEXT NOT NULL DEFAULT 'bank';
ALTER TABLE bank_accounts ADD COLUMN credit_limit INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bank_accounts ADD COLUMN statement_day INTEGER;
ALTER TABLE bank_accounts ADD COLUMN payment_due_day INTEGER;
ALTER TABLE bank_accounts ADD COLUMN last_due_notified_cycle TEXT;
ALTER TABLE bank_accounts ADD COLUMN cashback_rate_pct REAL NOT NULL DEFAULT 0;
ALTER TABLE bank_accounts ADD COLUMN cashback_cap_monthly INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bank_accounts ADD COLUMN due_reminder_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bank_accounts ADD COLUMN due_reminder_days_before INTEGER NOT NULL DEFAULT 3;

CREATE TABLE IF NOT EXISTS credit_card_installments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  total_amount INTEGER NOT NULL,
  total_months INTEGER NOT NULL,
  monthly_amount INTEGER NOT NULL,
  paid_months INTEGER NOT NULL DEFAULT 0,
  start_date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cc_installments_card ON credit_card_installments(card_id, status);
