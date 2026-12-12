-- Sync telegram_qr_sessions table into D1 migrations (idempotent for both fresh and existing databases)

CREATE TABLE IF NOT EXISTS telegram_qr_sessions (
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
);

CREATE INDEX IF NOT EXISTS idx_tg_qr_pending ON telegram_qr_sessions(status, expires_at);
