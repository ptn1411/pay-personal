mod support;

use futures_lite::future::block_on;
use pay_core::db::{
    ensure_schema, normalize_json_value, row_i64, row_opt_str, DbExecutor, DbValue,
};
use serde_json::{Number, Value};
use support::SqliteTestDb;

#[test]
fn runs_all_migrations_and_verifies_fts5_and_stats_triggers() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let fts_ok = ensure_schema(&db, "2026-12-06T00:00:00.000Z")
            .await
            .expect("ensure_schema");
        assert!(fts_ok);

        // Verify all expected tables exist
        let tables = db
            .query_all(
                "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name",
                &[],
            )
            .await
            .expect("query tables");
        let names: Vec<String> = tables
            .iter()
            .filter_map(|r| row_opt_str(r, "name"))
            .collect();
        for expected in [
            "settings",
            "inbound_events",
            "transactions",
            "transactions_fts",
            "tx_global_stats",
            "webhooks",
            "webhook_deliveries",
            "bank_accounts",
            "auth_rate_limits",
            "payment_links",
            "mcp_oauth_clients",
            "mcp_oauth_codes",
            "mcp_oauth_tokens",
            "admin_sessions",
            "push_subscriptions",
            "api_keys",
            "bank_account_aliases",
            "debts",
            "debt_payments",
            "transaction_tags",
            "transaction_tag_links",
            "admin_passkeys",
            "passkey_challenges",
        ] {
            assert!(
                names.iter().any(|n| n == expected),
                "missing table {expected}, got {names:?}"
            );
        }

        // Insert a transaction and check both FTS5 (diacritic-insensitive) and tx_global_stats triggers
        db.execute(
            r#"INSERT INTO transactions (
                order_id, reference_code, amount, bank_code, bank_name, account_number,
                sender_name, transaction_type, transaction_date, description, source, webhook_status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
            &[
                DbValue::Text("DH1001".to_string()),
                DbValue::Text("REF001".to_string()),
                DbValue::Integer(150_000),
                DbValue::Text("TPB".to_string()),
                DbValue::Text("TPBank".to_string()),
                DbValue::Text("69238686888".to_string()),
                DbValue::Text("Nguyễn Văn An".to_string()),
                DbValue::Text("credit".to_string()),
                DbValue::Text("2026-12-06T07:00:00.000Z".to_string()),
                DbValue::Text("Thanh toán đơn hàng DH1001".to_string()),
                DbValue::Text("webhook".to_string()),
                DbValue::Text("success".to_string()),
                DbValue::Text("2026-12-06T07:00:00.000Z".to_string()),
            ],
        )
        .await
        .expect("insert tx");

        let stats = db
            .query_one("SELECT * FROM tx_global_stats WHERE id = 1", &[])
            .await
            .expect("query stats")
            .expect("stats row");
        assert_eq!(row_i64(&stats, "total_count"), 1);
        assert_eq!(row_i64(&stats, "wh_success_count"), 1);
        assert_eq!(row_i64(&stats, "wh_failed_count"), 0);

        // Diacritic-insensitive FTS5 lookup
        let fts_hits = db
            .query_all(
                "SELECT rowid FROM transactions_fts WHERE transactions_fts MATCH '\"nguyen\"*'",
                &[],
            )
            .await
            .expect("fts query");
        assert_eq!(fts_hits.len(), 1);
    });
}

#[test]
fn upgrade_from_0009_preserves_links_and_totals_across_cold_starts() {
    let files = support::migrations();
    let mut db = SqliteTestDb::new_empty();
    db.migrate(&files[..9]);
    db.conn.borrow().execute_batch(
        "INSERT INTO bank_accounts(id,bank_code,bank_bin,bank_name,account_number,account_holder)
          VALUES(1,'VCB','970436','VCB','001','Fixture');
         INSERT INTO transactions(id,amount,bank_code,bank_name,account_number,transaction_date)
          VALUES(1,100000,'VCB','VCB','001','2026-12-01');
         INSERT INTO payment_links(id,slug,order_code,title,expected_amount,paid_amount,status,
             bank_code,bank_bin,bank_name,account_number,account_holder,matched_tx_id,created_at,updated_at)
          VALUES(1,'legacy','DH1','Fixture',150000,100000,'underpaid',
             'VCB','970436','VCB','001','Fixture',1,'2026-12-01','2026-12-01');
         INSERT INTO inbound_events(channel,external_event_id,status,transaction_id,received_at)
          VALUES('email','kept','processed',1,'2026-12-01'),
                ('email','orphan','processed',99,'2026-12-01');",
    ).unwrap();

    db.migrate(&files[9..12]);
    // 0012 introduced tags; its worker bootstrapped the visibility column separately.
    db.conn.borrow().execute_batch(
        "ALTER TABLE transactions ADD COLUMN exclude_from_report INTEGER NOT NULL DEFAULT 0;
         UPDATE transactions SET exclude_from_report=1 WHERE id=1;
         INSERT INTO bank_account_aliases VALUES(1,0,'VCB','fixture','Fixture');
         INSERT INTO transaction_tags(id,name) VALUES(1,'Fixture');
         INSERT INTO transaction_tag_links(transaction_id,tag_id) VALUES(1,1);
         INSERT INTO debts(id,direction,counterparty_name,title,principal_amount,started_at,linked_transaction_id)
           VALUES(1,'borrow','Fixture','Borrowed',100000,'2026-12-01',1);
         INSERT INTO debt_payments(debt_id,amount,paid_at,auto_transaction)
           VALUES(1,25000,'2026-12-02',1);",
    ).unwrap();

    db.migrate(&files[12..]);
    for _ in 0..2 {
        // A fresh isolate must really re-run bootstrap, not use the previous schema cache.
        db.flags = Default::default();
        assert!(block_on(ensure_schema(&db, "2026-12-12T00:00:00.000Z")).unwrap());
        let conn = db.conn.borrow();
        let count = |sql: &str| conn.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
        let exactly_one = |sql: &str| assert_eq!(count(sql), 1, "{sql}");
        assert_eq!(count("SELECT COUNT(*) FROM transactions"), 2);
        assert_eq!(count("SELECT total_count FROM tx_global_stats WHERE id=1"), 2);
        exactly_one(
            "SELECT COUNT(*) FROM bank_account_aliases WHERE account_id=1 AND alias_key='fixture'",
        );
        exactly_one(
            "SELECT COUNT(*) FROM transaction_tag_links l JOIN transactions t ON t.id=l.transaction_id
             WHERE l.tag_id=1 AND t.id=1 AND t.exclude_from_report=1 AND t.amount=100000",
        );
        exactly_one(
            "SELECT COUNT(*) FROM debts d JOIN debt_payments p ON p.debt_id=d.id
             JOIN transactions t ON t.id=p.linked_transaction_id WHERE d.linked_transaction_id=1
             AND d.status='partial' AND d.paid_amount=25000 AND t.amount=25000 AND t.transaction_type='debit'",
        );
        exactly_one(
            "SELECT COUNT(*) FROM inbound_events
             WHERE external_event_id='kept' AND transaction_id=1 AND status='processed'",
        );
        exactly_one(
            "SELECT COUNT(*) FROM inbound_events
             WHERE external_event_id='orphan' AND transaction_id IS NULL AND status='skipped'",
        );
        exactly_one(
            "SELECT COUNT(*) FROM payment_links
             WHERE matched_tx_id=1 AND paid_amount=100000 AND status='underpaid'",
        );
        if files.len() >= 15 {
            // A last-transfer pointer alone is not proof of an individual allocation.
            assert_eq!(count("SELECT COUNT(*) FROM payment_allocations"), 0);
        }
        assert_eq!(count("SELECT COUNT(*) FROM pragma_foreign_key_check"), 0);
    }
}

#[test]
fn ensure_schema_bootstraps_empty_database_idempotently() {
    block_on(async {
        let db = SqliteTestDb::new_empty();
        let fts1 = ensure_schema(&db, "2026-12-06T00:00:00.000Z")
            .await
            .expect("first ensure_schema");
        assert!(fts1);
        let fts2 = ensure_schema(&db, "2026-12-06T00:00:01.000Z")
            .await
            .expect("second ensure_schema");
        assert!(fts2);
    });
}

#[test]
fn normalizes_whole_f64_json_numbers_to_i64() {
    let f64_whole = Value::Number(Number::from_f64(123.0).unwrap());
    let normalized = normalize_json_value(f64_whole);
    assert_eq!(normalized.as_i64(), Some(123));

    let f64_frac = Value::Number(Number::from_f64(12.5).unwrap());
    let norm_frac = normalize_json_value(f64_frac);
    assert_eq!(norm_frac.as_i64(), None);
    assert_eq!(norm_frac.as_f64(), Some(12.5));
}
