CREATE TABLE IF NOT EXISTS precious_price_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  asset_type TEXT NOT NULL DEFAULT 'gold',
  source_kind TEXT NOT NULL DEFAULT 'builtin',
  url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  last_status TEXT,
  last_error TEXT,
  last_fetched_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS precious_quotes (
  code TEXT PRIMARY KEY,
  asset_type TEXT NOT NULL,
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  buy_price REAL NOT NULL DEFAULT 0,
  sell_price REAL NOT NULL DEFAULT 0,
  change_buy REAL NOT NULL DEFAULT 0,
  change_sell REAL NOT NULL DEFAULT 0,
  source_name TEXT NOT NULL,
  source_code TEXT,
  sync_status TEXT NOT NULL DEFAULT 'ok',
  sync_error TEXT,
  is_manual INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS precious_holdings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_type TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'buy',
  quote_code TEXT NOT NULL,
  brand_name TEXT NOT NULL,
  quantity REAL NOT NULL,
  unit TEXT NOT NULL,
  unit_price REAL NOT NULL,
  total_amount REAL NOT NULL,
  trade_date TEXT NOT NULL,
  note TEXT,
  image_data_url TEXT,
  is_hidden INTEGER NOT NULL DEFAULT 0,
  linked_transaction_id INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_precious_holdings_type_date
  ON precious_holdings (asset_type, trade_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_precious_holdings_tx ON precious_holdings (linked_transaction_id);
