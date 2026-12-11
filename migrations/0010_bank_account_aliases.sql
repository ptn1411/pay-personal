CREATE TABLE IF NOT EXISTS bank_account_aliases (
    account_id INTEGER NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    bank_code TEXT NOT NULL,
    alias_key TEXT NOT NULL,
    alias TEXT NOT NULL,
    PRIMARY KEY (account_id, position),
    UNIQUE (bank_code, alias_key)
  );
