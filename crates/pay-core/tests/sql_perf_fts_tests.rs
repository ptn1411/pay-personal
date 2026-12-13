mod support;

use futures_lite::future::block_on;
use pay_core::db::transactions::DASHBOARD_ACCOUNT_ACTIVITY_SQL;
use pay_core::db::{
    build_fts_match_query, build_transaction_where, bulk_delete_transactions, ensure_schema,
    epoch_ms_to_iso, get_dashboard_summary, list_sepay_api_transactions, list_transactions,
    DbExecutor, DbStatement, DbValue, SepayApiTxFilters, TransactionQueryFilters,
    TX_SUMMARY_COLUMNS,
};
use support::SqliteTestDb;

async fn seed_25k_transactions(db: &SqliteTestDb) {
    let base_ms = 1_796_385_600_000i64; // 2026-12-04T12:00:00Z approx
    let now_iso = epoch_ms_to_iso(base_ms);
    ensure_schema(db, &now_iso).await.unwrap();

    let banks = [
        ("VCB", "Vietcombank", "0011001234567"),
        ("MB", "MB Bank", "0901234567"),
        ("ACB", "ACB", "88889999"),
        ("TCB", "Techcombank", "19033334444"),
        ("BIDV", "BIDV", "2151000888"),
    ];
    let statuses = [
        "success", "success", "success", "failed", "pending", "dead", "partial",
    ];
    let raw_blob = serde_json::json!({
        "gateway": "BENCH",
        "payload": "x".repeat(420),
    })
    .to_string();

    let total_rows = 25_000usize;
    let chunk_size = 250usize;
    let mut stmts = Vec::with_capacity(total_rows / chunk_size);

    for start in (0..total_rows).step_by(chunk_size) {
        let end = (start + chunk_size).min(total_rows);
        let mut placeholders = Vec::with_capacity(end - start);
        let mut params = Vec::with_capacity((end - start) * 15);
        for i in start..end {
            let is_old_vpb = i == 100;
            let is_needle = i == 12_345;
            let (b_code, b_name, b_acc) = if is_old_vpb {
                ("VPB", "VPBank", "77776666")
            } else {
                banks[i % banks.len()]
            };
            let tx_type = if i % 7 == 0 { "debit" } else { "credit" };
            let wh_status = statuses[i % statuses.len()];
            let tx_date = epoch_ms_to_iso(base_ms - ((total_rows - i) as i64) * 30_000);
            let order_id = if is_needle {
                "DH992026".to_string()
            } else {
                format!("ORD{}", 100_000 + i)
            };
            let ref_code = if is_needle {
                "FT26000999".to_string()
            } else {
                format!("REF{}", 200_000 + i)
            };
            let sender = if is_needle {
                "Nguyễn Văn An".to_string()
            } else {
                format!("Khách Hàng {}", i % 500)
            };
            let desc = if is_needle {
                "Thanh toan don hang DH992026 cho Nguyễn Văn An".to_string()
            } else {
                format!("Chuyen khoan don {order_id} noi dung giao dich mau {i}")
            };
            let bal = if is_old_vpb {
                Some(12_345_678i64)
            } else if i % 3 == 0 {
                Some(50_000_000 + i as i64)
            } else {
                None
            };

            placeholders.push("(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
            params.push(DbValue::Text(order_id));
            params.push(DbValue::Text(ref_code));
            params.push(DbValue::Integer(10_000 + ((i % 500) as i64) * 1000));
            params.push(DbValue::Text(b_code.to_string()));
            params.push(DbValue::Text(b_name.to_string()));
            params.push(DbValue::Text(b_acc.to_string()));
            params.push(DbValue::Text(sender));
            params.push(DbValue::Text(tx_type.to_string()));
            params.push(DbValue::Text(tx_date.clone()));
            params.push(DbValue::Text(desc));
            params.push(DbValue::from(bal));
            params.push(DbValue::Text(
                if i % 2 == 0 { "email" } else { "webhook" }.to_string(),
            ));
            params.push(DbValue::Text(wh_status.to_string()));
            params.push(DbValue::Text(raw_blob.clone()));
            params.push(DbValue::Text(tx_date));
        }
        stmts.push(DbStatement::new(
            format!(
                "INSERT INTO transactions (order_id, reference_code, amount, bank_code, bank_name, account_number, sender_name, transaction_type, transaction_date, description, balance_after, source, webhook_status, raw_data, created_at) VALUES {}",
                placeholders.join(", ")
            ),
            params,
        ));
    }

    for batch_slice in stmts.chunks(25) {
        db.batch(batch_slice).await.unwrap();
    }
}

#[test]
fn dashboard_preserves_latest_event_and_balance_across_masked_accounts_ties_and_nulls() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let now_ms = 1_796_385_600_000;
        ensure_schema(&db, &epoch_ms_to_iso(now_ms)).await.unwrap();
        db.exec_script(
            "INSERT INTO bank_accounts (bank_code, bank_bin, bank_name, account_number, account_holder)
             VALUES ('VCB', '970436', 'Vietcombank', '00110010', 'SHOP');
             INSERT INTO transactions
               (amount, bank_code, bank_name, account_number, transaction_date, balance_after, exclude_from_report)
             VALUES
               (100, 'VCB', 'Vietcombank', '00110010', '2026-12-02T12:00:00.000Z', 1234, 0),
               (100, 'VCB', 'Vietcombank', '00110010', '2026-12-02T12:00:00.000Z', 0, 0),
               (100, 'VCB', 'Vietcombank', '***0010', '2026-12-01T12:00:00.000Z', 5678, 0),
               (100, 'VCB', 'Vietcombank', '***0010', '2026-12-04T12:00:00.000Z', NULL, 1),
               (100, 'VCB', 'Vietcombank', '00220020', '2026-12-02T12:00:00.000Z', NULL, 0),
               (100, 'MB', 'MB Bank', NULL, '2026-12-01T12:00:00.000Z', 4321, 0),
               (100, 'MB', 'MB Bank', NULL, '2026-12-02T12:00:00.000Z', NULL, 0);",
        )
        .await
        .unwrap();

        let dash = get_dashboard_summary(&db, now_ms).await.unwrap();
        assert_eq!(dash.today_count, 0);
        assert_eq!(dash.account_summaries.len(), 3);
        for (bank, number, last_at, balance) in [
            ("VCB", Some("00110010"), "2026-12-04T12:00:00.000Z", Some(0)),
            ("VCB", Some("00220020"), "2026-12-02T12:00:00.000Z", None),
            ("MB", None, "2026-12-02T12:00:00.000Z", Some(4321)),
        ] {
            let row = dash
                .account_summaries
                .iter()
                .find(|a| a.bank_code == bank && number.is_none_or(|n| a.account_number == n))
                .expect("account in dashboard");
            assert_eq!(row.last_tx_at.as_deref(), Some(last_at));
            assert_eq!(row.latest_balance, balance);
        }
    });
}

#[test]
fn sepay_account_filter_uses_exact_short_values_and_normalized_literal_suffixes() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let now = "2026-12-04T12:00:00.000Z";
        ensure_schema(&db, now).await.unwrap();
        db.exec_script(
            "INSERT INTO transactions (id, amount, bank_code, bank_name, account_number, transaction_date)
             VALUES (1, 100, 'VCB', 'VCB', '0012345678', '2026-12-03'),
                    (2, 100, 'VCB', 'VCB', '***345678', '2026-12-03'),
                    (3, 100, 'VCB', 'VCB', '678', '2026-12-03'),
                    (4, 100, 'VCB', 'VCB', '0022995678', '2026-12-03'),
                    (5, 100, 'VCB', 'VCB', 'SHOP_01', '2026-12-03'),
                    (6, 100, 'VCB', 'VCB', 'SHOPX01', '2026-12-03');",
        )
        .await
        .unwrap();
        for (account, expected) in [
            ("678", vec![3]),
            ("5678", vec![4, 2, 1]),
            (" 0012.345-678 ", vec![2, 1]),
            ("SHOP_01", vec![5]),
        ] {
            let filters = SepayApiTxFilters {
                account_number: Some(account),
                ..Default::default()
            };
            let rows = list_sepay_api_transactions(&db, filters, now)
                .await
                .unwrap();
            assert_eq!(rows.iter().map(|tx| tx.id).collect::<Vec<_>>(), expected);
        }
    });
}

#[test]
fn verifies_25k_row_explain_plans_stats_triggers_fts_and_chunked_bulk_delete() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        seed_25k_transactions(&db).await;

        let now_ms = 1_796_385_600_000i64;
        let now_iso = epoch_ms_to_iso(now_ms);

        // 1. tx_global_stats O(1) parity
        let stats = db
            .query_one(
                "SELECT total_count, wh_success_count, wh_failed_count FROM tx_global_stats WHERE id = 1",
                &[],
            )
            .await
            .unwrap()
            .unwrap();
        let exact = db
            .query_one(
                "SELECT COUNT(*) AS total_count, COALESCE(SUM(CASE WHEN webhook_status = 'success' THEN 1 ELSE 0 END), 0) AS wh_ok, COALESCE(SUM(CASE WHEN webhook_status IN ('failed', 'dead', 'partial') THEN 1 ELSE 0 END), 0) AS wh_fail FROM transactions",
                &[],
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stats.get("total_count").and_then(|v| v.as_i64()), Some(25_000));
        assert_eq!(stats.get("total_count"), exact.get("total_count"));
        assert_eq!(stats.get("wh_success_count"), exact.get("wh_ok"));
        assert_eq!(stats.get("wh_failed_count"), exact.get("wh_fail"));

        // 2. EXPLAIN QUERY PLAN assertions
        let explain_detail = |rows: Vec<pay_core::db::DbRow>| -> String {
            rows.iter()
                .filter_map(|r| r.get("detail").and_then(|v| v.as_str()))
                .collect::<Vec<_>>()
                .join(" | ")
        };

        let fts_plan = explain_detail(
            db.query_all(
                &format!(
                    "EXPLAIN QUERY PLAN SELECT {TX_SUMMARY_COLUMNS} FROM transactions WHERE id IN (SELECT rowid FROM transactions_fts WHERE transactions_fts MATCH ?) ORDER BY transaction_date DESC, id DESC LIMIT 30"
                ),
                &[DbValue::Text("\"nguyen\"* AND \"van\"* AND \"an\"*".into())],
            )
            .await
            .unwrap(),
        );
        assert!(fts_plan.contains("SCAN transactions_fts VIRTUAL TABLE INDEX"));

        let default_plan = explain_detail(
            db.query_all(
                &format!(
                    "EXPLAIN QUERY PLAN SELECT {TX_SUMMARY_COLUMNS} FROM transactions ORDER BY transaction_date DESC, id DESC LIMIT 30 OFFSET 0"
                ),
                &[],
            )
            .await
            .unwrap(),
        );
        assert!(default_plan.contains("USING INDEX idx_transactions_date"));
        assert!(!default_plan.contains("TEMP B-TREE"));

        let reconcile_plan = explain_detail(
            db.query_all(
                "EXPLAIN QUERY PLAN SELECT id, order_code FROM payment_links WHERE order_code = ? AND status IN ('pending', 'underpaid', 'expired') LIMIT 1",
                &[DbValue::Text("DH992026".into())],
            )
            .await
            .unwrap(),
        );
        assert!(
            reconcile_plan.contains("idx_payment_links_order_code")
                || reconcile_plan.contains("sqlite_autoindex_payment_links_")
        );

        let account_plan = explain_detail(
            db.query_all(
                &format!("EXPLAIN QUERY PLAN {DASHBOARD_ACCOUNT_ACTIVITY_SQL}"),
                &[],
            )
            .await
            .unwrap(),
        );
        assert!(account_plan.contains("USING COVERING INDEX idx_transactions_acc_date"));
        assert!(
            account_plan.contains("SEARCH transactions USING INDEX idx_transactions_acc_bal_date")
        );
        assert!(!account_plan.contains("TEMP B-TREE"));

        // 3. Vietnamese diacritic-insensitive FTS5 search
        let fts_res = list_transactions(
            &db,
            &TransactionQueryFilters {
                search: Some("nguyen van an".into()),
                page: Some(1),
                limit: Some(20),
                ..Default::default()
            },
            &now_iso,
        )
        .await
        .unwrap();
        assert_eq!(fts_res.total, 1);
        assert_eq!(fts_res.data[0].order_id.as_deref(), Some("DH992026"));
        assert_eq!(fts_res.data[0].sender_name.as_deref(), Some("Nguyễn Văn An"));
        assert!(fts_res.data[0].raw_data.is_none());

        // 4. Dashboard summary finds VPB balance 24,900 rows back
        let dash = get_dashboard_summary(&db, now_ms).await.unwrap();
        assert_eq!(dash.total_count, 25_000);
        let vpb = dash
            .account_summaries
            .iter()
            .find(|a| a.bank_code == "VPB" && a.account_number == "77776666")
            .expect("vpb summary");
        assert_eq!(vpb.latest_balance, Some(12_345_678));

        // 5. build_fts_match_query & LIKE fallback
        assert_eq!(build_fts_match_query(""), None);
        assert_eq!(build_fts_match_query("a"), None);
        assert_eq!(build_fts_match_query("---"), None);
        assert_eq!(build_fts_match_query("***1234"), None);
        assert_eq!(build_fts_match_query("xxx8899"), None);
        assert_eq!(
            build_fts_match_query("Nguyen Van An").as_deref(),
            Some("\"Nguyen\"* AND \"Van\"* AND \"An\"*")
        );
        let (where_like, _) = build_transaction_where(
            &TransactionQueryFilters {
                search: Some("100%".into()),
                ..Default::default()
            },
            false,
        );
        assert!(where_like.contains("ESCAPE '\\'"));

        // 6. Chunked bulk delete (> 90 IDs -> 250 IDs across 3 chunks of <= 90)
        let ids_to_delete: Vec<i64> = (1..=250).collect();
        let deleted = bulk_delete_transactions(&db, &ids_to_delete, &now_iso)
            .await
            .unwrap();
        assert_eq!(deleted, 250);
        let after_stats = db
            .query_one(
                "SELECT total_count FROM tx_global_stats WHERE id = 1",
                &[],
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            after_stats.get("total_count").and_then(|v| v.as_i64()),
            Some(24_750)
        );
    });
}
