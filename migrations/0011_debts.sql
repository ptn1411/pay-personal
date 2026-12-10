-- Quản lý Vay / Nợ (Debts & Loans)
CREATE TABLE IF NOT EXISTS debts (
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
);

CREATE INDEX IF NOT EXISTS idx_debts_dir_status ON debts(direction, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_debts_due ON debts(due_date);
CREATE INDEX IF NOT EXISTS idx_debts_counterparty ON debts(counterparty_name);

CREATE TABLE IF NOT EXISTS debt_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  debt_id INTEGER NOT NULL,
  amount REAL NOT NULL CHECK (amount > 0),
  paid_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  linked_transaction_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (debt_id) REFERENCES debts(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_debt_payments_debt ON debt_payments(debt_id, paid_at DESC, id DESC);
