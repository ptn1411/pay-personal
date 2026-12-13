mod support;

use async_trait::async_trait;
use futures_lite::future::block_on;
use pay_core::db::{
    create_webhook, epoch_ms_to_iso, get_transaction_detail, update_webhook,
    webhooks::update_webhook_with_ladi, RuntimeEnvConfig, WebhookInput,
};
use pay_core::dispatcher::{
    direct::redact_endpoint, dispatch_with_endpoint, execute_delivery_by_id, retry_due_deliveries,
    retry_transaction_deliveries, send_test_webhook, NoopTelegramTransport, OutboundHttpResponse,
    TestWebhookResult, WebhookHttpTransport, MAX_RESPONSE_BYTES,
};
use pay_core::mcp::redact_webhook_rule_for_mcp;
use pay_core::pipeline::{ingest_webhook_json, NoopAiRefineHook, PendingTxDispatch};
use pay_core::types::{TransactionRecord, WebhookRule};
use serde_json::{json, Value};
use std::cell::RefCell;
use support::{SqliteTestDb, TestRng};

const NOW: i64 = 1_797_130_000_000;
const SHOP: &str = "https://store.example/callback/shop-fixture";
const BOT: &str = "https://open.larksuite.com/open-apis/bot/v2/hook/mock-lark-provider";

struct Mock<'a> {
    db: &'a SqliteTestDb,
    calls: RefCell<Vec<Value>>,
    reply: RefCell<Option<(u16, String)>>,
}

impl<'a> Mock<'a> {
    fn new(db: &'a SqliteTestDb) -> Self {
        Self {
            db,
            calls: RefCell::new(vec![]),
            reply: RefCell::new(None),
        }
    }
    fn respond(&self, status: u16, body: impl Into<String>) {
        *self.reply.borrow_mut() = Some((status, body.into()));
    }
}

#[async_trait(?Send)]
impl WebhookHttpTransport for Mock<'_> {
    async fn send_http(
        &self,
        url: &str,
        method: &str,
        headers: &[(String, String)],
        body: Option<&str>,
    ) -> Result<OutboundHttpResponse, String> {
        assert_eq!(method, "POST");
        if url == BOT || url == SHOP {
            assert_eq!(
                headers,
                &[("Content-Type".into(), "application/json".into())]
            );
        }
        if url == SHOP {
            let claimed = self.db.conn.borrow().query_row(
                "SELECT count(*) FROM webhook_deliveries WHERE status='dead'
                 AND error_code='REVIEW_REQUIRED' AND attempt_number=1 AND last_attempt_at IS NOT NULL",
                [], |row| row.get::<_, i64>(0)).unwrap();
            assert_eq!(claimed, 1, "must have an attempted receipt before sending");
        }
        self.calls
            .borrow_mut()
            .push(serde_json::from_str(body.unwrap()).unwrap());
        let (status, body) = self
            .reply
            .borrow_mut()
            .take()
            .unwrap_or_else(|| (200, r#"{"code":0,"success":true}"#.into()));
        if status == 0 {
            return Err(format!("fixture failure at {url}"));
        }
        Ok(OutboundHttpResponse {
            status,
            body,
            location: None,
        })
    }
}

fn bank() -> Value {
    json!({"bank_code":"ACB","account_number":"0012345678","amount":150000,"transaction_type":"credit",
        "transaction_date":"2026-12-13T08:43:00+07:00","reference_code":"BANK-123456",
        "description":"Chuyen khoan LDP1301 FT12345","order_id":"LDP1301"})
}

fn input(kind: &str) -> WebhookInput {
    let ladi = kind == "ladipage";
    WebhookInput {
        name: Some(kind.into()),
        url: (!ladi).then(|| {
            if kind == "lark" {
                BOT.into()
            } else {
                "https://shop.example/receipt".into()
            }
        }),
        payload_format: Some(kind.into()),
        auth_type: Some("none".into()),
        is_active: Some(true),
        filter_banks: Some(json!(["ACB"])),
        filter_account: Some("0012345678".into()),
        code_prefixes: ladi.then(|| json!(["LDP"])),
        only_with_code: Some(ladi),
        require_sepay_ack: Some(kind == "sepay"),
        ..Default::default()
    }
}

async fn create(db: &SqliteTestDb, input: WebhookInput) -> WebhookRule {
    create_webhook(db, &input, &epoch_ms_to_iso(NOW))
        .await
        .unwrap()
}

async fn activate(db: &SqliteTestDb, draft: &WebhookRule) -> WebhookRule {
    assert!(!draft.is_active);
    update_webhook_with_ladi(
        db,
        draft.id,
        &WebhookInput {
            is_active: Some(true),
            ..Default::default()
        },
        &epoch_ms_to_iso(NOW),
        false,
        Some(SHOP),
    )
    .await
    .unwrap()
    .unwrap()
}

async fn preview(mock: &Mock<'_>, rule: &WebhookRule) -> TestWebhookResult {
    let mut rng = TestRng::new(44);
    send_test_webhook(mock, rule, &Default::default(), false, &|| NOW, &mut |b| {
        rng.fill(b)
    })
    .await
}

async fn ingest(db: &SqliteTestDb, raw: Value, origin: Option<&'static str>) -> PendingTxDispatch {
    let mut rng = TestRng::new(333);
    let cfg = RuntimeEnvConfig {
        ingest_origin: origin,
        staff_ingress: true,
        ..Default::default()
    };
    let mut result = ingest_webhook_json(
        db,
        &cfg,
        &raw.to_string(),
        raw.as_object().unwrap(),
        &NoopAiRefineHook,
        NOW,
        &mut |b| rng.fill(b),
    )
    .await
    .unwrap();
    result.pending_dispatches.pop().expect("fresh transaction")
}

async fn dispatch(
    mock: &Mock<'_>,
    item: &PendingTxDispatch,
    url: Option<&str>,
) -> TransactionRecord {
    dispatch_with_endpoint(
        mock.db,
        mock,
        &NoopTelegramTransport,
        &item.tx,
        &item.settings,
        false,
        &|| NOW,
        item.bank_input.as_ref(),
        url,
    )
    .await
    .unwrap();
    get_transaction_detail(mock.db, item.tx.id, &epoch_ms_to_iso(NOW))
        .await
        .unwrap()
        .unwrap()
}

#[test]
fn lark_signs_at_send_time_and_retries_with_a_fresh_timestamp() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mock = Mock::new(&db);
        let draft = create(
            &db,
            WebhookInput {
                auth_type: Some("hmac".into()),
                secret_key: Some("fixture-only-key".into()),
                ..input("lark")
            },
        )
        .await;
        assert!(!preview(&mock, &draft).await.ok);
        assert!(mock.calls.borrow().is_empty());
        let rule = activate(&db, &draft).await;
        let mut public = rule.clone();
        redact_endpoint(&mut public);
        assert_eq!(public.url, "open.larksuite.com/…");
        assert_eq!(redact_webhook_rule_for_mcp(rule).url, public.url);
        let item = ingest(&db, bank(), None).await;
        mock.respond(
            200,
            r#"{"code":19021,"StatusCode":0,"msg":"fixture-provider-reply"}"#,
        );
        let tx = dispatch(&mock, &item, None).await;
        let receipt = &tx.deliveries.as_ref().unwrap()[0];
        assert_eq!(receipt.error_code.as_deref(), Some("INVALID_LARK_ACK"));
        assert_eq!(
            receipt.url,
            "lark:004ec5b03e20e9186d163c3ceccaeb0bf8e570a0216c029854a203cdebf9fc66"
        );
        let first = mock.calls.borrow()[0].clone();
        assert_eq!(
            first["sign"],
            "se+YjDkJI8bdY1D34vDiDUJPeImTiLOuk0Bvaoyxn88="
        );
        assert_eq!(first["timestamp"], "1797130000");
        let log = serde_json::to_string(receipt).unwrap();
        for hidden in [
            BOT,
            "fixture-only-key",
            "fixture-provider-reply",
            "0012345678",
            "LDP1301",
            "sign",
            "Số dư",
        ] {
            assert!(!log.contains(hidden));
        }
        let next = execute_delivery_by_id(&db, &mock, receipt.id, false, &|| NOW + 7_000)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(next.status, "success");
        assert_ne!(first["sign"], mock.calls.borrow()[1]["sign"]);
        assert_eq!(mock.calls.borrow()[1]["timestamp"], "1797130007");
    });
}

#[test]
fn lark_filters_exactly_and_honors_balance_opt_in_then_cancels_stale_retries() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mock = Mock::new(&db);
        let draft = create(
            &db,
            WebhookInput {
                custom_template: Some("summary_balance".into()),
                ..input("lark")
            },
        )
        .await;
        let rule = activate(&db, &draft).await;
        let mut item = ingest(&db, bank(), None).await;
        item.tx.account_number = Some("90012345678".into());
        dispatch(&mock, &item, None).await;
        assert!(mock.calls.borrow().is_empty());
        item.tx.account_number = Some("0012345678".into());
        item.tx.balance_after = Some(0);
        mock.respond(503, "retry");
        let tx = dispatch(&mock, &item, None).await;
        assert!(mock.calls.borrow()[0]["content"]["text"]
            .as_str()
            .unwrap()
            .contains("Số dư: 0"));
        let patch = serde_json::from_value(json!({"custom_template":null})).unwrap();
        let changed = update_webhook(&db, rule.id, &patch, &epoch_ms_to_iso(NOW + 1), false)
            .await
            .unwrap()
            .unwrap();
        assert!(changed.custom_template.is_none());
        let id = tx.deliveries.unwrap()[0].id;
        let stale = execute_delivery_by_id(&db, &mock, id, false, &|| NOW + 10_000)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stale.error_code.as_deref(), Some("SUPERSEDED"));
        assert_eq!(mock.calls.borrow().len(), 1);
        mock.respond(200, r#"{"StatusCode":0}"#);
        let preview = preview(&mock, &changed).await;
        assert!(
            preview.ok
                && preview.payload["content"]["text"]
                    .as_str()
                    .unwrap()
                    .contains("[THỬ]")
        );
    });
}

#[test]
fn ladipage_only_activates_against_a_pinned_worker_endpoint_and_previews_locally() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mock = Mock::new(&db);
        let mut input = input("ladipage");
        input.url = Some(SHOP.into());
        assert!(create_webhook(&db, &input, &epoch_ms_to_iso(NOW))
            .await
            .is_err());
        input.url = None;
        let draft = create(&db, input).await;
        assert_eq!(draft.url, "ladipage:disabled");
        let patch = WebhookInput {
            is_active: Some(true),
            ..Default::default()
        };
        assert!(
            update_webhook(&db, draft.id, &patch, &epoch_ms_to_iso(NOW), false)
                .await
                .is_err()
        );
        let rule = activate(&db, &draft).await;
        assert!(!rule.url.contains("shop-fixture"));
        assert_eq!(
            redact_webhook_rule_for_mcp(rule.clone()).url,
            "LadiPage Ecom Store"
        );
        let changed = "https://store.example/other-shop";
        assert!(update_webhook_with_ladi(
            &db,
            rule.id,
            &patch,
            &epoch_ms_to_iso(NOW),
            false,
            Some(changed)
        )
        .await
        .is_err());
        assert!(!preview(&mock, &rule).await.ok);
        let item = ingest(&db, bank(), None).await;
        dispatch(&mock, &item, Some(changed)).await;
        assert!(mock.calls.borrow().is_empty());
    });
}

#[test]
fn ladipage_claims_one_receipt_across_overlapping_rules_and_duplicate_dispatch() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mock = Mock::new(&db);
        for _ in 0..2 {
            let draft = create(&db, input("ladipage")).await;
            activate(&db, &draft).await;
        }
        let item = ingest(&db, bank(), None).await;
        let tx = dispatch(&mock, &item, Some(SHOP)).await;
        assert_eq!(tx.webhook_status, "success");
        let deliveries = tx.deliveries.unwrap();
        assert_eq!(deliveries.len(), 1);
        assert!(!serde_json::to_string(&deliveries)
            .unwrap()
            .contains("shop-fixture"));
        let duplicate = dispatch(&mock, &item, Some(SHOP)).await;
        assert_eq!(duplicate.deliveries.unwrap().len(), 1);
        assert!(
            execute_delivery_by_id(&db, &mock, deliveries[0].id, false, &|| NOW + 5000)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            *mock.calls.borrow(),
            vec![
                json!({"content":bank()["description"],"transferAmount":150000,"transferType":"in"})
            ]
        );
    });
}

#[test]
fn ladipage_unknown_result_is_terminal_even_on_manual_or_scheduled_retry() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mock = Mock::new(&db);
        let draft = create(&db, input("ladipage")).await;
        activate(&db, &draft).await;
        let item = ingest(&db, bank(), None).await;
        mock.respond(0, "");
        let tx = dispatch(&mock, &item, Some(SHOP)).await;
        let row = &tx.deliveries.as_ref().unwrap()[0];
        assert_eq!(row.status, "dead");
        assert!(!serde_json::to_string(row).unwrap().contains("shop-fixture"));
        retry_transaction_deliveries(
            &db,
            &mock,
            &NoopTelegramTransport,
            &tx,
            &item.settings,
            false,
            &|| NOW + 65_000,
        )
        .await
        .unwrap();
        assert_eq!(
            retry_due_deliveries(&db, &mock, false, &|| NOW + 90_000)
                .await
                .unwrap()
                .0,
            0
        );
        assert_eq!(mock.calls.borrow().len(), 1);
    });
}

#[test]
fn ladipage_skips_simulation_manual_and_ambiguous_or_incomplete_bank_evidence() {
    block_on(async {
        for origin in [Some("simulation"), Some("manual"), None] {
            let db = SqliteTestDb::new_migrated();
            let mock = Mock::new(&db);
            let draft = create(&db, input("ladipage")).await;
            activate(&db, &draft).await;
            let mut raw = bank();
            if origin.is_none() {
                raw["description"] = json!("LDP1301 ldp1302");
            }
            let item = ingest(&db, raw, origin).await;
            dispatch(&mock, &item, Some(SHOP)).await;
            assert!(mock.calls.borrow().is_empty());
            if origin.is_none() {
                let mut item = item;
                item.bank_input = None;
                dispatch(&mock, &item, Some(SHOP)).await;
                assert!(mock.calls.borrow().is_empty());
            }
        }
    });
}

#[test]
fn sepay_ack_uses_the_complete_bounded_json_not_the_diagnostic_prefix() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mock = Mock::new(&db);
        let rule = create(&db, input("sepay")).await;
        let item = ingest(&db, bank(), None).await;
        let body = json!({"note":"a".repeat(1800),"success":true}).to_string();
        mock.respond(201, &body);
        let tx = dispatch(&mock, &item, None).await;
        assert_eq!(tx.webhook_status, "success");
        assert_eq!(
            tx.deliveries.unwrap()[0]
                .response_body
                .as_ref()
                .unwrap()
                .len(),
            1000
        );
        mock.respond(201, &body);
        let result = preview(&mock, &rule).await;
        assert!(result.ok);
        assert_eq!(result.response_body.len(), 1500);
        let full = format!(
            "{:<width$}",
            r#"{"success":true}"#,
            width = MAX_RESPONSE_BYTES
        );
        mock.respond(200, &full);
        assert!(preview(&mock, &rule).await.ok);
        mock.respond(200, format!("{full} "));
        assert!(!preview(&mock, &rule).await.ok);
        mock.respond(200, r#"{"received":true}"#);
        assert!(!preview(&mock, &rule).await.ok);
        mock.respond(202, r#"{"success":true}"#);
        assert!(!preview(&mock, &rule).await.ok);
    });
}

#[test]
fn ladipage_and_woocommerce_share_the_exact_vnd_boundary() {
    block_on(async {
        const LIMIT: i64 = (1_i64 << 53) - 1;
        for amount in [LIMIT, LIMIT + 1] {
            let db = SqliteTestDb::new_migrated();
            let mock = Mock::new(&db);
            let draft = create(&db, input("ladipage")).await;
            activate(&db, &draft).await;
            create(
                &db,
                WebhookInput {
                    custom_template: Some(
                        r#"{"ppwc_version":1,"amount":{{amount}},"source":"{{source}}"}"#.into(),
                    ),
                    auth_type: Some("hmac".into()),
                    secret_key: Some("fixture-only-key-for-woocommerce-tests".into()),
                    ..input("custom")
                },
            )
            .await;
            // The parser also enforces this bound. Deliver directly from an in-memory
            // ledger fixture to check the dispatcher's own exact-integer contract.
            let mut item = ingest(&db, bank(), None).await;
            item.tx.amount = amount;
            item.bank_input
                .as_mut()
                .unwrap()
                .insert("amount".into(), json!(amount));
            db.conn
                .borrow()
                .execute(
                    "UPDATE transactions SET amount=? WHERE id=?",
                    [amount, item.tx.id],
                )
                .unwrap();
            let tx = dispatch(&mock, &item, Some(SHOP)).await;
            let seen = mock.calls.borrow();
            if amount == LIMIT {
                assert_eq!(seen.len(), 2);
                assert!(seen.iter().any(|body| body["transferAmount"] == LIMIT));
                assert!(seen
                    .iter()
                    .any(|body| body["source"] == "webhook" && body["amount"] == LIMIT));
                assert_eq!(tx.webhook_status, "success");
            } else {
                assert!(seen.is_empty());
                assert!(tx.deliveries.unwrap().is_empty());
            }
        }
    });
}

#[test]
fn batch_updates_the_aggregate_once_and_standalone_reloads_the_receipt() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mock = Mock::new(&db);
        create(&db, input("standard")).await;
        create(&db, input("sepay")).await;
        let item = ingest(&db, bank(), None).await;
        db.conn
            .borrow()
            .execute_batch(
                "CREATE TEMP TABLE updates (n INTEGER);
            CREATE TEMP TRIGGER count_updates AFTER UPDATE OF webhook_status ON transactions
            BEGIN INSERT INTO updates VALUES (1); END;",
            )
            .unwrap();
        let tx = dispatch(&mock, &item, None).await;
        assert_eq!(tx.webhook_status, "success");
        assert_eq!(tx.deliveries.as_ref().unwrap().len(), 2);
        let count = || {
            db.conn
                .borrow()
                .query_row("SELECT COUNT(*) FROM updates", [], |row| {
                    row.get::<_, i64>(0)
                })
                .unwrap()
        };
        assert_eq!(count(), 1);
        let id = tx.deliveries.unwrap()[0].id;
        let receipt = execute_delivery_by_id(&db, &mock, id, false, &|| NOW + 1000)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(receipt.attempt_number, 2);
        assert_eq!(count(), 2);
    });
}
