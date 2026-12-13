mod support;

use futures_lite::future::block_on;
use pay_core::db::{ensure_schema, epoch_ms_to_iso, RuntimeEnvConfig};
use pay_core::pipeline::{ingest_webhook_json, NoopAiRefineHook};
use serde_json::json;
use support::{migrations, SqliteTestDb, TestRng};

const NOW: i64 = 1_796_500_000_000;

#[test]
fn upgrade_from_iphone_preserves_devices_and_grants_no_historical_access() {
    let files = migrations();
    let db = SqliteTestDb::new_empty();
    db.migrate(&files[..16]);
    db.conn
        .borrow()
        .execute_batch(
            "INSERT INTO iphone_devices(name,key_hash,bank_code,account_number,created_at)
          VALUES('test',hex(zeroblob(32)),'ACB','1020304','2026-01-01');
         INSERT INTO transactions(bank_code,bank_name,account_number,source,amount,transaction_date)
          VALUES('ACB','ACB','1020304','webhook',12345,'2026-01-01');",
        )
        .unwrap();
    db.migrate(&files[16..17]);
    db.migrate(&files[16..17]);
    block_on(ensure_schema(&db, &epoch_ms_to_iso(NOW))).unwrap();
    let conn = db.conn.borrow();
    for (table, expected) in [
        ("iphone_devices", 1),
        ("transactions", 1),
        ("staff_users", 0),
        ("staff_account_grants", 0),
        ("staff_credit_proofs", 0),
        ("staff_sessions", 0),
    ] {
        let count: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, expected, "{table}");
    }
}

#[test]
fn only_trusted_opt_in_ingress_attests_a_new_unambiguous_credit() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        ensure_schema(&db, &epoch_ms_to_iso(NOW)).await.unwrap();
        db.conn.borrow().execute_batch(
            "INSERT INTO bank_accounts(bank_code,bank_name,bank_bin,account_number,account_holder,created_at)
                VALUES('ACB','ACB','970416','1020304','TEST','2026-01-01T00:00:00.000Z');"
        ).unwrap();
        let mut rng = TestRng::new(405);
        for (id, enabled, origin, direction, number) in [
            (1, false, None, "in", "1020304"),
            (1, true, None, "in", "1020304"),
            (2, true, Some("simulation"), "in", "1020304"),
            (3, true, None, "out", "1020304"),
            (4, true, None, "in", "***0304"),
            (5, true, None, "in", "1020304"),
            (5, true, None, "in", "1020304"),
        ] {
            let env = RuntimeEnvConfig {
                staff_ingress: enabled,
                ingest_origin: origin,
                ..Default::default()
            };
            let data = json!({"id":id,"gateway":"ACB","transferType":direction,"transferAmount":10000+id,
                "content":"DH7101","accountNumber":number,"staffIngress":true,"referenceCode":format!("TESTREF{id}")});
            ingest_webhook_json(
                &db,
                &env,
                &data.to_string(),
                data.as_object().unwrap(),
                &NoopAiRefineHook,
                NOW,
                &mut |b| rng.fill(b),
            )
            .await
            .unwrap();
        }
        let conn = db.conn.borrow();
        let result: (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), MAX(amount) FROM staff_credit_proofs",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(result, (1, 10005));
    });
}
