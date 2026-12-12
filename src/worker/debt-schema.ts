// Runtime bootstrap for existing deployments. Kept in sync with 0011_debts.sql by the schema test.
export const debtSchema = [
  `CREATE TABLE IF NOT EXISTS debts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  direction TEXT NOT NULL CHECK (direction IN ('lend', 'borrow')),
  counterparty_name TEXT NOT NULL,
  counterparty_phone TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  principal_amount INTEGER NOT NULL CHECK (principal_amount > 0),
  paid_amount INTEGER NOT NULL DEFAULT 0 CHECK (paid_amount BETWEEN 0 AND principal_amount),
  interest_rate REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'partial', 'settled', 'cancelled')),
  started_at TEXT NOT NULL,
  due_date TEXT,
  settled_at TEXT,
  linked_transaction_id INTEGER UNIQUE REFERENCES transactions(id) ON DELETE SET NULL,
  auto_transaction INTEGER NOT NULL DEFAULT 0,
  request_id TEXT UNIQUE,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);`,
  `CREATE INDEX IF NOT EXISTS idx_debts_dir_status ON debts(direction, status, id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_debts_due ON debts(due_date);`,
  `CREATE INDEX IF NOT EXISTS idx_debts_counterparty ON debts(counterparty_name);`,
  `CREATE TABLE IF NOT EXISTS debt_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  debt_id INTEGER NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  paid_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  linked_transaction_id INTEGER UNIQUE REFERENCES transactions(id) ON DELETE SET NULL,
  auto_transaction INTEGER NOT NULL DEFAULT 0,
  request_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (debt_id) REFERENCES debts(id) ON DELETE CASCADE
);`,
  `CREATE INDEX IF NOT EXISTS idx_debt_payments_debt ON debt_payments(debt_id, paid_at DESC, id DESC);`,
  `CREATE TRIGGER IF NOT EXISTS debt_origin_guard BEFORE INSERT ON debts
WHEN NEW.linked_transaction_id IS NOT NULL BEGIN
  SELECT RAISE(ABORT, 'debt_link_invalid') WHERE NEW.auto_transaction = 1 OR
    EXISTS (SELECT 1 FROM debt_payments WHERE linked_transaction_id = NEW.linked_transaction_id) OR
    NOT EXISTS (SELECT 1 FROM transactions WHERE id = NEW.linked_transaction_id
      AND amount = NEW.principal_amount
      AND transaction_type = CASE NEW.direction WHEN 'lend' THEN 'debit' ELSE 'credit' END);
END;`,
  `CREATE TRIGGER IF NOT EXISTS debt_payment_guard BEFORE INSERT ON debt_payments BEGIN
  SELECT RAISE(ABORT, 'debt_payment_invalid') WHERE NOT EXISTS (
    SELECT 1 FROM debts WHERE id = NEW.debt_id AND status IN ('open','partial')
      AND NEW.amount <= principal_amount - paid_amount AND NEW.paid_at >= started_at
  );
  SELECT RAISE(ABORT, 'debt_link_invalid') WHERE NEW.linked_transaction_id IS NOT NULL AND (
    NEW.auto_transaction = 1 OR
    EXISTS (SELECT 1 FROM debts WHERE linked_transaction_id = NEW.linked_transaction_id) OR
    NOT EXISTS (SELECT 1 FROM transactions t JOIN debts d ON d.id = NEW.debt_id
      WHERE t.id = NEW.linked_transaction_id AND t.amount = NEW.amount
      AND t.transaction_type = CASE d.direction WHEN 'lend' THEN 'credit' ELSE 'debit' END)
  );
END;`,
  `CREATE TRIGGER IF NOT EXISTS debt_transaction_guard BEFORE UPDATE OF amount, transaction_type ON transactions
WHEN (OLD.amount <> NEW.amount OR OLD.transaction_type <> NEW.transaction_type)
 AND (EXISTS (SELECT 1 FROM debts WHERE linked_transaction_id = OLD.id)
 OR EXISTS (SELECT 1 FROM debt_payments WHERE linked_transaction_id = OLD.id))
BEGIN
  SELECT RAISE(ABORT, 'debt_link_invalid');
END;`,
  `CREATE TRIGGER IF NOT EXISTS debt_origin_cash AFTER INSERT ON debts
WHEN NEW.auto_transaction = 1 BEGIN
  INSERT INTO transactions (amount,bank_code,bank_name,sender_name,transaction_type,transaction_date,description,source,webhook_status)
    VALUES (NEW.principal_amount,'CASH','Sổ vay nợ',NEW.counterparty_name,
      CASE NEW.direction WHEN 'lend' THEN 'debit' ELSE 'credit' END,
      strftime('%Y-%m-%dT%H:%M:%fZ',NEW.started_at,'-7 hours'),
      CASE NEW.direction WHEN 'lend' THEN '[Cho vay] ' ELSE '[Đi vay] ' END || NEW.counterparty_name || ' - ' || NEW.title,
      'debt','no_endpoint');
  UPDATE debts SET linked_transaction_id = last_insert_rowid() WHERE id = NEW.id;
END;`,
  `CREATE TRIGGER IF NOT EXISTS debt_paid AFTER INSERT ON debt_payments BEGIN
  UPDATE debts SET paid_amount = paid_amount + NEW.amount,
    status = CASE WHEN paid_amount + NEW.amount = principal_amount THEN 'settled' ELSE 'partial' END,
    settled_at = CASE WHEN paid_amount + NEW.amount = principal_amount THEN
      (SELECT MAX(paid_at) FROM debt_payments WHERE debt_id = NEW.debt_id) END,
    updated_at = NEW.created_at
    WHERE id = NEW.debt_id;
  INSERT INTO transactions (amount,bank_code,bank_name,sender_name,transaction_type,transaction_date,description,source,webhook_status)
    SELECT NEW.amount,'CASH','Sổ vay nợ',counterparty_name,
      CASE direction WHEN 'lend' THEN 'credit' ELSE 'debit' END,
      strftime('%Y-%m-%dT%H:%M:%fZ',NEW.paid_at,'-7 hours'),
      CASE direction WHEN 'lend' THEN '[Thu nợ] ' ELSE '[Trả nợ] ' END || counterparty_name || ' - ' || title,
      'debt','no_endpoint' FROM debts WHERE id = NEW.debt_id AND NEW.auto_transaction = 1;
  UPDATE debt_payments SET linked_transaction_id = last_insert_rowid() WHERE id = NEW.id AND NEW.auto_transaction = 1;
END;`,
  `CREATE TRIGGER IF NOT EXISTS debt_payment_undo AFTER DELETE ON debt_payments BEGIN
  UPDATE debts SET paid_amount = paid_amount - OLD.amount, settled_at = NULL,
    status = CASE WHEN status = 'cancelled' THEN 'cancelled' WHEN paid_amount = OLD.amount THEN 'open' ELSE 'partial' END,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE id = OLD.debt_id;
  DELETE FROM transactions WHERE OLD.auto_transaction = 1 AND id = OLD.linked_transaction_id AND source = 'debt';
END;`,
  `CREATE TRIGGER IF NOT EXISTS debt_origin_undo AFTER DELETE ON debts BEGIN
  DELETE FROM transactions WHERE OLD.auto_transaction = 1 AND id = OLD.linked_transaction_id AND source = 'debt';
END;`,
];

const ready = new WeakSet<D1Database>();

export async function ensureDebtSchema(db: D1Database) {
  if (ready.has(db)) return;
  const installed = await db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='debt_origin_undo'").first();
  if (!installed) await db.batch(debtSchema.map(sql => db.prepare(sql)));
  ready.add(db);
}
