mod support;

use futures_lite::future::block_on;
use pay_core::crypto::sha256_hex;
use pay_core::db::{
    ensure_schema, iphone::{self, CreateDevice, DeviceError, Notification},
    row_i64, row_str_or_empty, DbExecutor,
};
use support::{SqliteTestDb, TestRng};

const NOW: &str = "2026-12-13T11:00:00.000Z";
const LATER: &str = "2026-12-13T11:01:01.000Z";
const MESSAGE: &str = "ACB trân trọng thông báo tài khoản 10203040 của Quý khách đã thay đổi số dư: Số dư mới là: 15,250,000.00 VND. Giao dịch mới nhất:Ghi có +250,000.00 VND. Nội dung giao dịch: NGUYEN VAN A CHUYEN TIEN DH202688 GD 6259TESTREF00001 261126-14:20:10.";

async fn seed(db: &SqliteTestDb) {
    ensure_schema(db, NOW).await.unwrap();
    db.exec_script(
        "INSERT INTO bank_accounts(id,bank_code,bank_bin,bank_name,account_number,account_holder,created_at)
            VALUES (1,'ACB','970416','ACB','10203040','TEST','2026-12-01'),
                   (2,'ACB','970416','ACB','99203040','TEST','2026-12-01'),
                   (3,'VCB','970436','VCB','10203040','TEST','2026-12-01');"
    ).await.unwrap();
}

async fn submit(db: &SqliteTestDb, key: &str, input: Notification, time: &str) -> Result<&'static str, DeviceError> {
    let grant = iphone::authorize(db, key, time).await?;
    iphone::observe(db, grant, input, time).await
}

fn registration(account: i64) -> CreateDevice {
    CreateDevice { name: "  Quầy số một ".to_owned(), bank_account_id: account }
}

async fn key(db: &SqliteTestDb, account: i64, n: u64) -> (i64, String) {
    let mut rng = TestRng::new(n);
    iphone::create(db, registration(account), NOW, &mut |b| rng.fill(b)).await.unwrap()
}

fn notification(id: &str, body: &str) -> Notification {
    Notification { event_id: id.to_string(), message: body.to_string() }
}

#[test]
fn isolated_inbox_never_calls_settlement_or_exposes_secrets() {
    block_on(async {
        // Also exercise schema bootstrap independently of Wrangler migrations.
        let db = SqliteTestDb::new_empty();
        seed(&db).await;
        let (device, token) = key(&db, 1, 17).await;
        assert!(iphone::valid_key_format(&token));
        let stored = db.query_one("SELECT * FROM iphone_devices", &[]).await.unwrap().unwrap();
        assert_eq!(row_str_or_empty(&stored, "key_hash"), sha256_hex(&token));
        assert!(!format!("{stored:?}").contains(&token));
        assert_eq!(row_str_or_empty(&stored, "name"), "Quầy số một");
        let input = notification("event-0001", MESSAGE);
        assert_eq!(submit(&db, &token, input, NOW).await, Ok("review"));
        let listed = iphone::list(&db, LATER).await.unwrap();
        assert_eq!(listed.observations.len(), 1);
        assert_eq!(row_i64(&listed.observations[0], "device_id"), device);
        assert_eq!(row_i64(&listed.observations[0], "amount"), 250_000);
        assert_eq!(row_str_or_empty(&listed.devices[0], "last_seen_at"), NOW);
        let json = serde_json::to_string(&listed).unwrap();
        for hidden in [&token, &sha256_hex(&token), "10203040", "NGUYEN VAN", "6259TESTREF00001", "payload_hash"] {
            assert!(!json.contains(hidden), "exposed a private field");
        }
        for table in ["transactions", "payment_allocations", "inbound_events", "webhook_deliveries"] {
            assert!(db.query_all(&format!("SELECT * FROM {table}"), &[]).await.unwrap().is_empty());
        }
    });
}

#[test]
fn event_replay_reference_aliases_and_collision_are_distinct() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        seed(&db).await;
        let (_, a) = key(&db, 1, 21).await;
        let (_, b) = key(&db, 1, 22).await;
        let changed = MESSAGE.replace("+250,000", "+260,000");
        let other_ref = MESSAGE.replace("6259TESTREF00001", "6259TESTREF00002");
        assert_eq!(submit(&db, &a, notification("event-001", MESSAGE), NOW).await, Ok("review"));
        assert_eq!(submit(&db, &a, notification("event-001", MESSAGE), NOW).await, Ok("duplicate"));
        assert_eq!(submit(&db, &a, notification("event-001", &other_ref), NOW).await, Err(DeviceError::Conflict));
        assert_eq!(submit(&db, &b, notification("event-001", MESSAGE), NOW).await, Ok("duplicate"));
        assert_eq!(submit(&db, &b, notification("event-001", &other_ref), NOW).await, Err(DeviceError::Conflict));
        assert_eq!(submit(&db, &b, notification("event-002", &changed), NOW).await, Err(DeviceError::Conflict));
        assert_eq!(submit(&db, &b, notification("event-003", &other_ref), NOW).await, Ok("review"));
        let all = db.query_all("SELECT * FROM iphone_observations ORDER BY id", &[]).await.unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(row_i64(&all[1], "duplicate_of"), row_i64(&all[0], "id"));
        assert_eq!(row_str_or_empty(&all[0], "receipt_hash"), sha256_hex("ACB:10203040:6259TESTREF00001"));
        assert_eq!(row_str_or_empty(&all[0], "event_hash"), sha256_hex("event-001"));
        assert_eq!(row_str_or_empty(&all[0], "payload_hash"), sha256_hex(MESSAGE));
        assert_eq!(iphone::list(&db, NOW).await.unwrap().observations.len(), 2);
    });
}

#[test]
fn revoked_removed_changed_and_unrelated_bank_credentials_are_denied() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        seed(&db).await;
        let (id, a) = key(&db, 1, 111).await;
        let (_, b) = key(&db, 1, 112).await;
        let (_, c) = key(&db, 2, 113).await;
        let (_, d) = key(&db, 3, 114).await;
        let send = |key: String| {
            let db = &db;
            async move { submit(db, &key, notification("event-003", MESSAGE), LATER).await }
        };
        for bad in ["", "shared-ingest", "Bearer admin", &format!("ppi_{}", "1".repeat(64))] {
            assert_eq!(send(bad.to_string()).await, Err(DeviceError::Unauthorized));
        }
        assert_eq!(send(c).await, Err(DeviceError::Mismatch));
        assert_eq!(send(d).await, Err(DeviceError::Mismatch));
        let in_flight = iphone::authorize(&db, &a, NOW).await.unwrap();
        iphone::revoke(&db, id, NOW).await.unwrap();
        let revoked = iphone::observe(&db, in_flight, notification("stale-token", MESSAGE), LATER).await;
        assert_eq!(revoked, Err(DeviceError::Unauthorized));
        iphone::revoke(&db, id, LATER).await.unwrap();
        assert_eq!(send(a).await, Err(DeviceError::Unauthorized));
        assert_eq!(send(b.clone()).await, Ok("review"));
        db.execute("UPDATE bank_accounts SET account_number='00203040' WHERE id=1", &[]).await.unwrap();
        assert_eq!(send(b.clone()).await, Err(DeviceError::Unauthorized));
        db.execute("DELETE FROM bank_accounts WHERE id=1", &[]).await.unwrap();
        assert_eq!(send(b).await, Err(DeviceError::Unauthorized));
    });
}

#[test]
fn invalid_or_structured_inputs_and_rng_failure_are_rejected() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        seed(&db).await;
        assert_eq!(iphone::create(&db, registration(1), NOW, &mut |_| {}).await, Err(DeviceError::Unavailable));
        assert_eq!(iphone::create(&db, registration(999), NOW, &mut |b| b.fill(1)).await, Err(DeviceError::Mismatch));
        let (_, k) = key(&db, 1, 30).await;
        let invalid = serde_json::json!({"event_id":"example-123", "message":MESSAGE, "amount":500, "source":"webhook"});
        assert!(serde_json::from_value::<Notification>(invalid).is_err());
        assert_eq!(submit(&db, &k, notification("short", MESSAGE), NOW).await, Err(DeviceError::Invalid));
        assert_eq!(submit(&db, &k, notification("event-888", &"a".repeat(4097)), NOW).await, Err(DeviceError::Invalid));
        for invalid in [
            MESSAGE.replace("10203040", "****3040"),
            MESSAGE.replace("Ghi có +", "Ghi nợ -"),
            "VCB: TK 10203040 +15000VND. VCB: TK 10203040 +12000VND".into(),
            "Khuyến mại cuối tuần".into(),
        ] {
            assert_eq!(submit(&db, &k, notification("event-876", &invalid), NOW).await, Err(DeviceError::Mismatch));
        }
        assert!(iphone::list(&db, NOW).await.unwrap().observations.is_empty());
    });
}

#[test]
fn hundred_retries_do_not_pay_and_rate_budget_is_per_device() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        seed(&db).await;
        let (_, a) = key(&db, 1, 32).await;
        let (_, b) = key(&db, 1, 33).await;
        for i in 0..120 {
            let result = submit(&db, &a, notification("device-A-001", MESSAGE), NOW).await;
            assert_eq!(result, Ok(if i == 0 { "review" } else { "duplicate" }));
        }
        assert_eq!(submit(&db, &a, notification("device-A-002", MESSAGE), NOW).await, Err(DeviceError::Throttled));
        assert_eq!(submit(&db, &b, notification("device-B-001", MESSAGE), NOW).await, Ok("duplicate"));
        assert_eq!(submit(&db, &a, notification("device-A-002", MESSAGE), LATER).await, Ok("duplicate"));
        assert_eq!(iphone::list(&db, LATER).await.unwrap().observations.len(), 1);
        assert!(db.query_all("SELECT * FROM transactions", &[]).await.unwrap().is_empty());
    });
}

#[test]
fn missing_reference_does_not_merge_two_distinct_events() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        seed(&db).await;
        let (_, k) = key(&db, 1, 35).await;
        let plain = MESSAGE.split(" GD ").next().unwrap();
        for id in ["no-ref-0001", "no-ref-0002"] {
            assert_eq!(submit(&db, &k, notification(id, plain), NOW).await, Ok("review"));
        }
        let rows = iphone::list(&db, NOW).await.unwrap().observations;
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| row_str_or_empty(row, "reference_tail").is_empty()));
    });
}

#[test]
fn acb_complete_push_replay_needs_more_than_equal_amounts() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        seed(&db).await;
        let (_, a) = key(&db, 1, 41).await;
        let (_, b) = key(&db, 1, 42).await;
        let (_, c) = key(&db, 2, 43).await;
        let sms = "TK 10203040(VND) + 2,000 luc 22:19 01/12/2026. So du 74,611. GD: GHI NO DH1234";
        let weak = sms.replace(" So du 74,611.", "");
        for (token, id, text, status) in [
            (&a, "acb-sms-01", sms.to_string(), "review"),
            (&a, "acb-sms-02", sms.to_string(), "duplicate"),
            (&b, "acb-sms-03", sms.replace("(VND)", "( VND )"), "duplicate"),
            (&a, "acb-sms-04", sms.replace("74,611", "76,611"), "review"),
            (&a, "acb-sms-05", sms.replace("22:19", "22:20"), "review"),
            (&a, "acb-sms-06", sms.replace("DH1234", "DH1235"), "review"),
            (&c, "acb-sms-07", sms.replace("10203040", "99203040"), "review"),
            (&a, "acb-sms-09", weak.clone(), "review"),
            (&b, "acb-sms-10", weak, "review"),
            (&a, "acb-sms-11", sms.replace("luc 22:19", "lúc 22:19:31"), "review"),
            (&b, "acb-sms-12", sms.replace("luc 22:19", "lúc 22:19:31"), "duplicate"),
        ] {
            assert_eq!(submit(&db, token, notification(id, &text), NOW).await, Ok(status), "{id}");
        }
        let debit = sms.replace('+', "-").replace("GHI NO", "CREDIT");
        assert_eq!(submit(&db, &a, notification("acb-sms-08", &debit), NOW).await, Err(DeviceError::Mismatch));
        let changed = sms.replace("74,611", "76,611");
        assert_eq!(submit(&db, &b, notification("acb-sms-03", &changed), NOW).await, Err(DeviceError::Conflict));
        let rows = iphone::list(&db, NOW).await.unwrap().observations;
        assert_eq!(rows.len(), 8);
        assert!(rows.iter().all(|row| row_str_or_empty(row, "reference_tail").is_empty()));
        assert!(db.query_all("SELECT * FROM transactions", &[]).await.unwrap().is_empty());
    });
}
