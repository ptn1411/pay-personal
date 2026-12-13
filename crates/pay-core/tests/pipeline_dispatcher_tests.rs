mod support;

use async_trait::async_trait;
use futures_lite::future::block_on;
use pay_core::db::{
    create_payment_link, create_webhook, ensure_schema, epoch_ms_to_iso, export_transactions_csv,
    get_settings, get_transaction_detail, list_inbound_events, list_payment_links,
    list_transactions, list_webhooks, update_transaction, CreatePaymentLinkInput, DbExecutor,
    DbValue, InboundEventFilters, RuntimeEnvConfig, TransactionQueryFilters,
    UpdateTransactionError, WebhookInput,
};
use pay_core::dispatcher::{
    dispatch_webhooks_for_transaction, retry_due_deliveries, retry_transaction_deliveries,
    send_test_webhook, NoopTelegramTransport, OutboundHttpResponse, WebhookHttpTransport,
    MAX_ATTEMPTS, RETRY_DELAYS_SECONDS,
};
use pay_core::pipeline::{
    dispatch_pending_inline, ingest_raw_mime_email, ingest_webhook_json,
    parse_inbound_webhook_body, NoopAiRefineHook,
};
use pay_core::ssrf::assert_allowed_webhook_url;
use pay_core::types::{IngestOutcomeStatus, PaymentLinkStatus};
use serde_json::Map;
use std::cell::RefCell;
use std::collections::VecDeque;
use support::{SqliteTestDb, TestRng};

type RecordedHttpCall = (String, String, Vec<(String, String)>, Option<String>);

struct MockHttpTransport {
    responses: RefCell<VecDeque<Result<OutboundHttpResponse, String>>>,
    calls: RefCell<Vec<RecordedHttpCall>>,
}

impl MockHttpTransport {
    fn with_responses(items: Vec<Result<OutboundHttpResponse, String>>) -> Self {
        Self {
            responses: RefCell::new(items.into()),
            calls: RefCell::new(Vec::new()),
        }
    }
}

#[async_trait(?Send)]
impl WebhookHttpTransport for MockHttpTransport {
    async fn send_http(
        &self,
        url: &str,
        method: &str,
        headers: &[(String, String)],
        body: Option<&str>,
    ) -> Result<OutboundHttpResponse, String> {
        self.calls.borrow_mut().push((
            url.to_string(),
            method.to_string(),
            headers.to_vec(),
            body.map(ToString::to_string),
        ));
        self.responses
            .borrow_mut()
            .pop_front()
            .unwrap_or_else(|| {
                Ok(OutboundHttpResponse {
                    status: 200,
                    body: r#"{"success":true}"#.to_string(),
                    location: None,
                })
            })
    }
}

#[test]
fn ssrf_guard_blocks_all_private_and_metadata_vectors() {
    for bad in [
        "http://example.com/hook",
        "https://user:pass@example.com/hook",
        "https://localhost/hook",
        "https://sub.localhost/hook",
        "https://printer.local/hook",
        "https://metadata.google.internal/computeMetadata/v1/",
        "https://10.0.0.1.arpa/hook",
        "https://127.0.0.1/hook",
        "https://10.20.30.40/hook",
        "https://172.16.0.5/hook",
        "https://192.168.1.10/hook",
        "https://169.254.169.254/latest/meta-data",
        "https://100.64.0.1/tailscale",
        "https://192.0.2.1/test",
        "https://198.18.0.1/bench",
        "https://224.0.0.1/multicast",
        "https://[::1]/hook",
        "https://[::]/hook",
        "https://[fc00::1]/hook",
        "https://[fd12:3456::1]/hook",
        "https://[fe80::1]/hook",
        "https://[ff02::1]/hook",
        "https://[::ffff:127.0.0.1]/hook",
        "https://[::ffff:0:127.0.0.1]/hook",
        "https://[2002:7f00:0001::1]/hook",
        "https://[2001:db8::1]/hook",
        "https://[2001::1]/hook",
        "https://[64:ff9b::10.0.0.1]/hook",
        "https://[100::1]/hook",
    ] {
        assert!(
            assert_allowed_webhook_url(bad, false).is_err(),
            "Expected SSRF block for {bad}"
        );
    }

    assert!(assert_allowed_webhook_url("https://shop.example.com/webhook", false).is_ok());
    assert!(assert_allowed_webhook_url("http://localhost:8787/hook", true).is_ok());
}

#[test]
fn two_layer_dedupe_macrodroid_custom_prefixes_and_reconciliation() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let env_cfg = RuntimeEnvConfig {
            allow_local_webhooks: false,
            ..Default::default()
        };
        let mut rng = TestRng::new(101);
        let now_ms = 1_796_500_000_000i64;
        let now_iso = epoch_ms_to_iso(now_ms);
        ensure_schema(&db, &now_iso).await.unwrap();

        // Insert active API key with custom prefix X_
        db.execute(
            "INSERT INTO api_keys (name, key_hash, key_prefix, scopes_json, allowed_banks_json, order_prefixes_json, allowed_origins_json, allow_sensitive, is_active, created_at, updated_at) VALUES ('ShopX', 'h1', 'ppk_1', '[\"transactions:read\"]', '[]', '[\"X_\"]', '[]', 0, 1, ?, ?)",
            &[DbValue::Text(now_iso.clone()), DbValue::Text(now_iso.clone())],
        )
        .await
        .unwrap();

        // Create payment link for partial -> paid -> overpaid checks
        let link = pay_core::db::create_payment_link(
            &db,
            pay_core::db::CreatePaymentLinkInput {
                title: "Race Order".to_string(),
                order_code: Some("RACE01".to_string()),
                customer_name: Some("Nguyen Van A".to_string()),
                expected_amount: Some(200_000),
                discount: None,
                items: vec![],
                bank_code: "TPB".to_string(),
                account_number: "69238686888".to_string(),
                account_holder: "PHAM THANH NAM".to_string(),
                expires_in_minutes: Some(60),
            },
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();

        // Layer 1 + Layer 2 dedupe on same message
        let body1 = serde_json::json!({
            "event_id": "dup-1",
            "sender": "TPB",
            "message": "TPBank: +120.000 VND vao TK 69238686888. Noi dung: RACE01 dot 1"
        });
        let map1 = body1.as_object().unwrap();
        let res1 = ingest_webhook_json(
            &db,
            &env_cfg,
            &body1.to_string(),
            map1,
            &NoopAiRefineHook,
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert_eq!(res1.outcome.status, IngestOutcomeStatus::Processed);

        // Same external_event_id -> Layer 1 duplicate
        let res2 = ingest_webhook_json(
            &db,
            &env_cfg,
            &body1.to_string(),
            map1,
            &NoopAiRefineHook,
            now_ms + 1000,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert_eq!(res2.outcome.status, IngestOutcomeStatus::Duplicate);

        // Different external_event_id, same (bank, type, amount, order_id) within 10 min -> Layer 2 duplicate
        let body3 = serde_json::json!({
            "event_id": "dup-2",
            "sender": "TPB",
            "message": "TPBank: +120.000 VND vao TK 69238686888. Noi dung: RACE01 dot 1"
        });
        let res3 = ingest_webhook_json(
            &db,
            &env_cfg,
            &body3.to_string(),
            body3.as_object().unwrap(),
            &NoopAiRefineHook,
            now_ms + 2000,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert_eq!(res3.outcome.status, IngestOutcomeStatus::Duplicate);

        // Verify payment link wasn't double credited
        let pub1 = pay_core::db::get_public_payment_link_by_slug(
            &db,
            &link.slug,
            "Pay",
            None,
            &epoch_ms_to_iso(now_ms + 3000),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(pub1.paid_amount, 120_000);
        assert_eq!(pub1.remaining_amount, 80_000);
        assert_eq!(pub1.status, PaymentLinkStatus::Underpaid);

        // Second transfer completes and overpays
        let body4 = serde_json::json!({
            "event_id": "part-2",
            "sender": "TPB",
            "message": "TPBank: +100.000 VND vao TK 69238686888. Noi dung: RACE01 dot 2"
        });
        let res4 = ingest_webhook_json(
            &db,
            &env_cfg,
            &body4.to_string(),
            body4.as_object().unwrap(),
            &NoopAiRefineHook,
            now_ms + 4000,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert_eq!(res4.outcome.status, IngestOutcomeStatus::Processed);

        let pub2 = pay_core::db::get_public_payment_link_by_slug(
            &db,
            &link.slug,
            "Pay",
            None,
            &epoch_ms_to_iso(now_ms + 5000),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(pub2.paid_amount, 220_000);
        assert_eq!(pub2.status, PaymentLinkStatus::Overpaid);

        // MacroDroid text envelope + iOS Shortcuts raw newline JSON salvage + custom X_ prefix
        let macro_raw = "APP: TPBank\nTITLE: Biến động số dư\nBIG: TK 69238686888 +55.000 VND ND: X_AB1 thanh toan\nTEXT: [not_text]";
        let macro_map = parse_inbound_webhook_body(macro_raw, "text/plain").unwrap();
        let macro_res = ingest_webhook_json(
            &db,
            &env_cfg,
            macro_raw,
            &macro_map,
            &NoopAiRefineHook,
            now_ms + 6000,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert_eq!(macro_res.outcome.status, IngestOutcomeStatus::Processed);
        assert_eq!(
            macro_res
                .outcome
                .transaction
                .as_ref()
                .and_then(|t| t.order_id.as_deref()),
            Some("X_AB1")
        );

        let salvaged = "{\n\"sender\":\"ACB\",\n\"message\":\"ACB: TK 10203040 +77.000 VND\nND: DH7701\"\n}";
        let salvaged_map = parse_inbound_webhook_body(salvaged, "application/json").unwrap();
        assert!(salvaged_map.contains_key("message"));
    });
}

#[test]
fn raw_mime_spoof_rejection_and_dispatcher_lease_backoff_and_apps_script_redirect() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let env_cfg = RuntimeEnvConfig::default();
        let mut rng = TestRng::new(202);
        let clock_ms = RefCell::new(1_796_500_000_000i64);
        let now_fn = || *clock_ms.borrow();
        let now_iso = epoch_ms_to_iso(now_fn());
        ensure_schema(&db, &now_iso).await.unwrap();

        // 1. Spoofed MAIL FROM:<> email with forged inner Authentication-Results is rejected
        let spoof_raw = concat!(
            "From: Cake Bank <no-reply@cake.vn>\r\n",
            "To: pay@notify.myshop.vn\r\n",
            "Subject: [CAKE] Thong bao giao dich thanh cong\r\n",
            "Message-ID: <spoof-null-001@evil.example>\r\n",
            "Authentication-Results: mx.attacker.example; spf=pass smtp.mailfrom=cake.vn; dkim=pass header.d=cake.vn; dmarc=pass header.from=cake.vn\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n\r\n",
            "Tai khoan nhan: 0901234567\r\nSo tien: +9.900.000 d\r\nNoi dung giao dich: DH999999\r\n"
        );
        let spoof_res = ingest_raw_mime_email(
            &db,
            &env_cfg,
            spoof_raw.as_bytes(),
            Some(""),
            Some("pay@notify.myshop.vn"),
            Some("mx.cloudflare.net; spf=none; dkim=none; dmarc=none"),
            true,
            &NoopAiRefineHook,
            now_fn(),
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert_eq!(spoof_res.outcome.status, IngestOutcomeStatus::RejectedSpoof);
        let rejected_list = list_inbound_events(
            &db,
            InboundEventFilters {
                status: Some("rejected_spoof"),
                include_payload: false,
                ..Default::default()
            },
            &now_iso,
        )
        .await
        .unwrap();
        assert_eq!(rejected_list.len(), 1);

        // 2. Create webhook rule & verify Apps Script 302 redirect + SSRF block
        let rule_ok = create_webhook(
            &db,
            &WebhookInput {
                name: Some("Apps Script".into()),
                url: Some("https://script.google.com/macros/s/demo/exec".into()),
                payload_format: Some("sepay".into()),
                auth_type: Some("hmac".into()),
                secret_key: Some("whsec_test_123456".into()),
                require_sepay_ack: Some(true),
                ..Default::default()
            },
            &now_iso,
        )
        .await
        .unwrap();

        let transport_redirect = MockHttpTransport::with_responses(vec![
            Ok(OutboundHttpResponse {
                status: 302,
                body: String::new(),
                location: Some("https://script.googleusercontent.com/macros/echo?k=1".into()),
            }),
            Ok(OutboundHttpResponse {
                status: 200,
                body: r#"{"success":true}"#.into(),
                location: None,
            }),
            Ok(OutboundHttpResponse {
                status: 302,
                body: String::new(),
                location: Some("https://169.254.169.254/latest/meta-data".into()),
            }),
        ]);
        let test_ok = send_test_webhook(
            &transport_redirect,
            &rule_ok,
            &Map::new(),
            false,
            &now_fn,
            &mut |b| rng.fill(b),
        )
        .await;
        assert!(test_ok.ok);
        assert_eq!(test_ok.status, Some(200));

        let test_ssrf = send_test_webhook(
            &transport_redirect,
            &rule_ok,
            &Map::new(),
            false,
            &now_fn,
            &mut |b| rng.fill(b),
        )
        .await;
        assert!(!test_ssrf.ok);
        assert!(test_ssrf
            .error
            .as_deref()
            .unwrap()
            .contains("Webhook target nội bộ bị chặn"));

        // 3. Verify 30s lease & 8-attempt backoff -> dead
        let sepay_body = serde_json::json!({
            "id": 9001,
            "gateway": "TPBank",
            "accountNumber": "69238686888",
            "transferType": "in",
            "transferAmount": 150000,
            "content": "DH8080 thanh toan"
        });
        let mut batch = ingest_webhook_json(
            &db,
            &env_cfg,
            &sepay_body.to_string(),
            sepay_body.as_object().unwrap(),
            &NoopAiRefineHook,
            now_fn(),
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        let tx = batch.pending_dispatches[0].tx.clone();
        let settings = batch.pending_dispatches[0].settings.clone();

        // Manually insert lease row to verify retry_due_deliveries skips active 30s lease
        let lease_iso = epoch_ms_to_iso(now_fn() + 30_000);
        let leased_id = pay_core::db::create_delivery_lease(
            &db,
            tx.id,
            rule_ok.id,
            &rule_ok.name,
            &rule_ok.url,
            "{}",
            &lease_iso,
            &now_iso,
        )
        .await
        .unwrap();
        let mock_502 = MockHttpTransport::with_responses(vec![
            Ok(OutboundHttpResponse {
                status: 502,
                body: "Bad Gateway".into(),
                location: None,
            });
            10
        ]);
        let (due_count, _) = retry_due_deliveries(&db, &mock_502, false, &now_fn)
            .await
            .unwrap();
        assert_eq!(due_count, 0);
        assert_eq!(mock_502.calls.borrow().len(), 0);

        // Also retry_transaction_deliveries skips active lease
        let tx_with_lease = get_transaction_detail(&db, tx.id, &now_iso).await.unwrap().unwrap();
        retry_transaction_deliveries(
            &db,
            &mock_502,
            &NoopTelegramTransport,
            &tx_with_lease,
            &settings,
            false,
            &now_fn,
        )
        .await
        .unwrap();
        assert_eq!(mock_502.calls.borrow().len(), 0);

        // Delete manual lease and run real 8-attempt backoff
        db.execute(
            "DELETE FROM webhook_deliveries WHERE id = ?",
            &[DbValue::Integer(leased_id)],
        )
        .await
        .unwrap();
        dispatch_pending_inline(&db, &mock_502, &NoopTelegramTransport, &mut batch, &now_fn)
            .await
            .unwrap();
        let detail1 = get_transaction_detail(&db, tx.id, &now_iso).await.unwrap().unwrap();
        let d1 = &detail1.deliveries.as_ref().unwrap()[0];
        assert_eq!(d1.attempt_number, 1);
        assert_eq!(d1.status, "pending");

        // Advance through attempts 2..=8 using exact RETRY_DELAYS_SECONDS
        for expected_attempt in 2..=MAX_ATTEMPTS {
            let delay = RETRY_DELAYS_SECONDS[(expected_attempt - 1) as usize];
            *clock_ms.borrow_mut() += delay * 1000 + 1;
            let (cnt, updated_txs) = retry_due_deliveries(&db, &mock_502, false, &now_fn)
                .await
                .unwrap();
            assert_eq!(cnt, 1);
            assert_eq!(updated_txs, vec![tx.id]);
        }
        let detail_dead = get_transaction_detail(&db, tx.id, &now_iso).await.unwrap().unwrap();
        let d_dead = &detail_dead.deliveries.as_ref().unwrap()[0];
        assert_eq!(d_dead.attempt_number, 8);
        assert_eq!(d_dead.status, "dead");
        assert_eq!(detail_dead.webhook_status, "failed");

        // 4. CSV export BOM + CRLF + formula escaping
        db.execute(
            "INSERT INTO transactions (order_id, reference_code, amount, bank_code, bank_name, account_number, sender_name, transaction_type, transaction_date, description, source, webhook_status, created_at) VALUES ('DH1', 'FT1', 10000, 'ACB', 'ACB', '102030', ?, 'credit', ?, ?, 'webhook', 'success', ?)",
            &[
                DbValue::Text("\n=CMD()".into()),
                DbValue::Text(now_iso.clone()),
                DbValue::Text(" =SUM(A1:A2)".into()),
                DbValue::Text(now_iso.clone()),
            ],
        )
        .await
        .unwrap();
        let csv = export_transactions_csv(&db, &TransactionQueryFilters::default(), &now_iso)
            .await
            .unwrap();
        assert!(csv.starts_with('\u{FEFF}'));
        assert!(csv.contains("\r\n"));
        assert!(csv.contains("'\n=CMD()"));
        assert!(csv.contains("' =SUM(A1:A2)"));

        // Unused import check
        let _ = (
            list_transactions(&db, &TransactionQueryFilters::default(), &now_iso).await,
            list_webhooks(&db, false, &now_iso).await,
            dispatch_webhooks_for_transaction,
        );
    });
}

#[test]
fn update_transaction_reconciles_fts_payment_links_and_supersedes_pending_deliveries() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let env_cfg = RuntimeEnvConfig {
            allow_local_webhooks: false,
            ..Default::default()
        };
        let mut rng = TestRng::new(777);
        let now_ms = 1_796_740_700_000i64;
        let now_iso = epoch_ms_to_iso(now_ms);
        ensure_schema(&db, &now_iso).await.unwrap();

        let empty_patch = Map::new();
        assert!(matches!(
            update_transaction(&db, 999_999, &empty_patch, false, &now_iso).await,
            Err(UpdateTransactionError::NotFound)
        ));

        let settings = get_settings(&db, &env_cfg, &now_iso, &mut |b| rng.fill(b))
            .await
            .unwrap();

        create_payment_link(
            &db,
            CreatePaymentLinkInput {
                title: "Don chinh sua #153".to_string(),
                order_code: Some("EDIT153".to_string()),
                customer_name: Some("Khach hang A".to_string()),
                expected_amount: Some(360_000),
                discount: None,
                items: vec![],
                bank_code: "ACB".to_string(),
                account_number: "26420041".to_string(),
                account_holder: "PHAM THANH NAM".to_string(),
                expires_in_minutes: Some(120),
            },
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();

        create_webhook(
            &db,
            &WebhookInput {
                name: Some("Order Hook".to_string()),
                url: Some("https://shop.example.com/webhook".to_string()),
                payload_format: Some("standard".to_string()),
                auth_type: Some("none".to_string()),
                ..Default::default()
            },
            &now_iso,
        )
        .await
        .unwrap();

        let body = serde_json::json!({
            "event_id": "edit-153",
            "sender": "ACB",
            "message": "ACB: +160925989257 VND vao TK 26420041. GD: AUTO8B3A8C4886"
        });
        let ingest_res = ingest_webhook_json(
            &db,
            &env_cfg,
            &body.to_string(),
            body.as_object().unwrap(),
            &NoopAiRefineHook,
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        let tx_id = ingest_res
            .outcome
            .transaction
            .expect("created transaction")
            .id;

        // Seed a stale pending delivery simulating an earlier failed attempt before admin fixed the amount
        db.execute(
            "INSERT INTO webhook_deliveries (transaction_id, webhook_id, webhook_name, url, payload_json, status, error_code, error_message, attempt_number, next_attempt_at, created_at)
             VALUES (?, 1, 'Order Hook', 'https://shop.example.com/webhook', '{\"amount\":160925989257}', 'pending', 'HTTP_500', 'Server busy', 1, ?, ?)",
            &[
                DbValue::Integer(tx_id),
                DbValue::Text(now_iso.clone()),
                DbValue::Text(now_iso.clone()),
            ],
        )
        .await
        .unwrap();

        let bad_amount = serde_json::json!({ "amount": 0 });
        assert!(matches!(
            update_transaction(&db, tx_id, bad_amount.as_object().unwrap(), false, &now_iso).await,
            Err(UpdateTransactionError::Validation(_))
        ));

        let bad_date = serde_json::json!({ "transaction_date": "invalid-date" });
        assert!(matches!(
            update_transaction(&db, tx_id, bad_date.as_object().unwrap(), false, &now_iso).await,
            Err(UpdateTransactionError::Validation(_))
        ));

        let fix_patch = serde_json::json!({
            "amount": 360_000,
            "order_id": "edit153",
            "transaction_date": "2026-12-08T20:57",
            "description": "Da sua so tien don EDIT153 cho khach",
            "resend_webhooks": true
        });
        let outcome = update_transaction(
            &db,
            tx_id,
            fix_patch.as_object().unwrap(),
            true,
            &now_iso,
        )
        .await
        .unwrap();
        assert!(outcome.core_changed);
        assert_eq!(outcome.transaction.amount, 360_000);
        assert_eq!(outcome.transaction.order_id.as_deref(), Some("EDIT153"));
        assert_eq!(
            outcome.transaction.transaction_date,
            "2026-12-08T20:57:00+07:00"
        );
        assert_eq!(outcome.updated_payment_links.len(), 1);
        assert_eq!(outcome.updated_payment_links[0].status, PaymentLinkStatus::Paid);
        assert_eq!(outcome.updated_payment_links[0].paid_amount, 360_000);

        // Stale delivery must be SUPERSEDED
        let stale_deliveries = outcome.transaction.deliveries.as_ref().unwrap();
        assert_eq!(stale_deliveries.len(), 1);
        assert_eq!(stale_deliveries[0].status, "dead");
        assert_eq!(stale_deliveries[0].error_code.as_deref(), Some("SUPERSEDED"));

        // FTS5 index should reflect edited order_id & description
        let fts_hits = list_transactions(
            &db,
            &TransactionQueryFilters {
                search: Some("EDIT153".to_string()),
                ..Default::default()
            },
            &now_iso,
        )
        .await
        .unwrap();
        assert_eq!(fts_hits.data.len(), 1);
        assert_eq!(fts_hits.data[0].amount, 360_000);

        // Resend webhook using updated detail -> webhook_status should reach 'success', NOT 'partial'
        let transport = MockHttpTransport::with_responses(vec![Ok(OutboundHttpResponse {
            status: 200,
            body: r#"{"ok":true}"#.to_string(),
            location: None,
        })]);
        let refreshed = get_transaction_detail(&db, tx_id, &now_iso)
            .await
            .unwrap()
            .unwrap();
        dispatch_webhooks_for_transaction(
            &db,
            &transport,
            &NoopTelegramTransport,
            &refreshed,
            &settings,
            false,
            &|| now_ms + 1_000,
        )
        .await
        .unwrap();

        let after_dispatch = get_transaction_detail(&db, tx_id, &now_iso)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after_dispatch.webhook_status, "success");
        assert_eq!(transport.calls.borrow().len(), 1);
        let sent_body = transport.calls.borrow()[0].3.clone().unwrap();
        assert!(sent_body.contains("360000"), "Expected updated amount in webhook payload: {sent_body}");

        // Editing amount down without resend_webhooks reconciles payment link to underpaid
        let underpay_patch = serde_json::json!({ "amount": 180_000 });
        let underpay_outcome = update_transaction(
            &db,
            tx_id,
            underpay_patch.as_object().unwrap(),
            false,
            &now_iso,
        )
        .await
        .unwrap();
        assert_eq!(
            underpay_outcome.updated_payment_links[0].status,
            PaymentLinkStatus::Underpaid
        );
        let links = list_payment_links(&db, None, 20, &now_iso).await.unwrap();
        assert_eq!(links[0].paid_amount, 180_000);
        assert_eq!(links[0].status, PaymentLinkStatus::Underpaid);
    });
}

#[test]
fn ppwc_signed_bank_evidence_retry_and_untrusted_inputs() {
    block_on(async {
        use pay_core::dispatcher::execute_delivery_by_id;
        use serde_json::{json, Value};

        let db = SqliteTestDb::new_migrated();
        let now = 1_797_130_000_000i64;
        let iso = epoch_ms_to_iso(now);
        let mut rng = TestRng::new(123);
        let secret = "synthetic-bank-fixture-only".repeat(2);
        ensure_schema(&db, &iso).await.unwrap();
        let rule = create_webhook(
            &db,
            &WebhookInput {
                name: Some("PPWC".into()),
                url: Some("https://example.invalid/wp-json/pay-personal/v1/webhook".into()),
                payload_format: Some("custom".into()),
                auth_type: Some("hmac".into()),
                secret_key: Some(secret.clone()),
                filter_account: Some("0012345678".into()),
                filter_banks: Some(json!(["ACB"])),
                custom_template: Some(r#"{"ppwc_version":1,"id":{{id}},"source":"{{source}}","transaction_type":"{{transaction_type}}","bank_code":"{{bank_code}}","account_number":"{{account_number}}","reference_code":"{{bank_reference}}","transaction_date":"{{bank_timestamp}}","amount":{{amount}},"order_id":"{{bank_order_id}}","description":"{{description}}"}"#.into()),
                ..Default::default()
            },
            &iso,
        )
        .await
        .unwrap();
        let transport = MockHttpTransport::with_responses(vec![]);
        let base = json!({
            "account_number": "0012345678", "bank_code": "ACB",
            "transaction_type": "credit", "amount": 150000,
            "transaction_date": "2026-12-13T08:43:00+07:00",
            "description": "Thanh toán \"PP0000000042123456\"\n{{source}}",
            "order_id": "PP0000000042123456", "reference_code": "BANK-123456"
        });
        let cfg = RuntimeEnvConfig::default();
        let mut batch = ingest_webhook_json(
            &db, &cfg, &base.to_string(), base.as_object().unwrap(),
            &NoopAiRefineHook, now, &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        dispatch_pending_inline(&db, &transport, &NoopTelegramTransport, &mut batch, &|| now)
            .await
            .unwrap();
        let tx = batch.outcome.transaction.unwrap();
        let delivery_id = tx.deliveries.as_ref().unwrap()[0].id;
        execute_delivery_by_id(&db, &transport, delivery_id, false, &|| now + 7000)
            .await
            .unwrap();
        {
            let seen = transport.calls.borrow();
            assert_eq!(seen.len(), 2);
            assert_eq!(seen[0].3, seen[1].3);
            let mut expected = base.clone();
            expected["ppwc_version"] = json!(1);
            expected["source"] = json!("webhook");
            expected["id"] = json!(tx.id);
            for (i, (_, _, headers, body)) in seen.iter().enumerate() {
                let raw = body.as_ref().unwrap();
                assert_eq!(serde_json::from_str::<Value>(raw).unwrap(), expected);
                let ts = now / 1000 + 7 * i as i64;
                let sig = pay_core::crypto::hmac_sha256_hex(&secret, &format!("{ts}.{raw}")).unwrap();
                assert!(headers.contains(&("X-SePay-Timestamp".into(), ts.to_string())));
                assert!(headers.contains(&("X-SePay-Signature".into(), format!("sha256={sig}"))));
            }
        }
        let settings = get_settings(&db, &cfg, &iso, &mut |b| rng.fill(b)).await.unwrap();
        dispatch_webhooks_for_transaction(
            &db, &transport, &NoopTelegramTransport, &tx, &settings, false, &|| now,
        ).await.unwrap();
        for (i, origin) in [Some("manual"), Some("simulation"), None].into_iter().enumerate() {
            let mut body = base.clone();
            body["reference_code"] = json!(format!("OTHER-{i}"));
            if origin.is_none() {
                body["account_number"] = json!("90012345678");
            }
            let config = RuntimeEnvConfig { ingest_origin: origin, ..Default::default() };
            let mut batch = ingest_webhook_json(
                &db, &config, &body.to_string(), body.as_object().unwrap(),
                &NoopAiRefineHook, now, &mut |b| rng.fill(b),
            )
            .await
            .unwrap();
            assert_eq!(batch.outcome.status, IngestOutcomeStatus::Processed);
            dispatch_pending_inline(&db, &transport, &NoopTelegramTransport, &mut batch, &|| now)
                .await
                .unwrap();
        }
        assert_eq!(transport.calls.borrow().len(), 2);
        assert!(send_test_webhook(
            &transport, &rule, base.as_object().unwrap(), false, &|| now, &mut |b| rng.fill(b),
        ).await.ok);
        let test: Value = serde_json::from_str(transport.calls.borrow()[2].3.as_ref().unwrap()).unwrap();
        assert_eq!(test["source"], "simulation");
        assert_eq!(test["reference_code"], "");
        for (i, patch) in [
            json!({"reference_code": null}), json!({"source": "manual"}),
            json!({"currency": "USD"}), json!({"amount": 20000.5}),
            json!({"transaction_date": ""}), json!({"transfer_type": "out"}),
            json!({"transaction_id": "FAKE42"}),
        ].into_iter().enumerate() {
            let mut body = base.clone();
            body["reference_code"] = json!(format!("REVIEW-{i}"));
            body["amount"] = json!(200000 + i);
            body.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
            let mut batch = ingest_webhook_json(
                &db, &cfg, &body.to_string(), body.as_object().unwrap(),
                &NoopAiRefineHook, now, &mut |b| rng.fill(b),
            )
            .await
            .unwrap();
            dispatch_pending_inline(&db, &transport, &NoopTelegramTransport, &mut batch, &|| now)
                .await
                .unwrap();
            let event: Value = serde_json::from_str(transport.calls.borrow()[3+i].3.as_ref().unwrap()).unwrap();
            assert_eq!(event["reference_code"], "");
            if i > 0 { assert_eq!(event["source"], "unverified"); }
        }
    });
}
