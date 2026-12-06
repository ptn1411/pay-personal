mod support;

use futures_lite::future::block_on;
use pay_core::db::{
    ensure_schema, normalize_json_value, row_i64, row_opt_str, DbExecutor, DbValue,
};
use serde_json::{Number, Value};
use support::SqliteTestDb;

#[test]
fn runs_all_nine_migrations_and_verifies_fts5_and_stats_triggers() {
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
