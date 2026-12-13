mod support;

use async_trait::async_trait;
use futures_lite::future::block_on;
use pay_core::db::{
    add_bank_account, authenticate_mcp_oauth_access_token, bulk_delete_transactions,
    consume_oauth_code_atomic, create_delivery_lease, create_payment_link, create_webhook,
    ensure_schema, epoch_ms_to_iso, get_public_payment_link_by_slug, get_settings,
    get_transaction_detail, insert_dcr_oauth_client, insert_forward_confirmation, issue_oauth_code,
    issue_oauth_token_pair, list_due_deliveries, list_transactions,
    rotate_refresh_token_with_replay_detection, CreatePaymentLinkInput, RefreshRotationResult,
    RuntimeEnvConfig, TransactionQueryFilters, WebhookInput,
};
use pay_core::dispatcher::{
    retry_due_deliveries, retry_transaction_deliveries, NoopTelegramTransport,
    OutboundHttpResponse, WebhookHttpTransport,
};
use pay_core::mail::{build_stored_mail_payload, BuildStoredMailInput};
use pay_core::mcp::{dispatch_single_rpc, McpServices};
use pay_core::mime::{
    decode_base64_lenient, decode_quoted_printable, decode_rfc2047, parse_mime_email,
};
use pay_core::oauth::{
    compute_pkce_s256, consent_csp_header, is_redirect_uri_allowed, render_consent_html,
    render_error_html, validate_oauth_client_redirect_uri, ConsentHtmlParams,
};
use pay_core::parser::{
    extract_order_id, parse_bank_email, parse_bank_notification, split_notification_batch,
};
use pay_core::pipeline::{
    ingest_raw_mime_email, ingest_webhook_json, parse_inbound_webhook_body, NoopAiRefineHook,
};
use pay_core::ssrf::assert_allowed_webhook_url;
use pay_core::types::{
    AppSettings, IngestOutcomeStatus, ParsedTransactionResult, PaymentLinkRecord, PaymentLinkStatus,
    TokenEndpointAuthMethod, TransactionDirection, TransactionRecord, WebhookRule,
};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use std::collections::VecDeque;
use support::{SqliteTestDb, TestRng};

struct MockHttpTransport {
    responses: RefCell<VecDeque<Result<OutboundHttpResponse, String>>>,
    calls: RefCell<Vec<(String, String)>>,
}

impl MockHttpTransport {
    fn new(responses: Vec<Result<OutboundHttpResponse, String>>) -> Self {
        Self {
            responses: RefCell::new(responses.into()),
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
        _headers: &[(String, String)],
        _body: Option<&str>,
    ) -> Result<OutboundHttpResponse, String> {
        self.calls
            .borrow_mut()
            .push((url.to_string(), method.to_string()));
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

struct StubMcpServices {
    rng: RefCell<TestRng>,
    now_ms: i64,
}

impl StubMcpServices {
    fn new(now_ms: i64) -> Self {
        Self {
            rng: RefCell::new(TestRng::new(0xDEAD_BEEF_1234_5678u64)),
            now_ms,
        }
    }
}

#[async_trait(?Send)]
impl McpServices for StubMcpServices {
    fn now_ms(&self) -> i64 {
        self.now_ms
    }
    fn fill_random(&self, buf: &mut [u8]) {
        self.rng.borrow_mut().fill(buf);
    }
    fn allow_local_webhooks(&self) -> bool {
        false
    }
    fn app_title(&self) -> String {
        "Pay Personal Challenger".to_string()
    }
    fn env_cfg(&self) -> RuntimeEnvConfig {
        RuntimeEnvConfig::default()
    }
    async fn load_merged_catalog(&self, _settings: &AppSettings) -> Result<Value, String> {
        Ok(json!({ "items": [] }))
    }
    async fn fetch_remote_catalog_payload(
        &self,
        _url: &str,
        _api_key: Option<&str>,
    ) -> Result<Value, String> {
        Ok(json!([]))
    }
    async fn verify_transfer_receipt(
        &self,
        _settings: &AppSettings,
        _args: &Map<String, Value>,
    ) -> Result<Value, String> {
        Ok(json!({ "verdict": "matched" }))
    }
    fn is_ai_available(&self, _settings: &AppSettings) -> bool {
        false
    }
    async fn classify_with_ai(
        &self,
        _settings: &AppSettings,
        _sender: &str,
        _subject: &str,
        _text: &str,
        fallback: &ParsedTransactionResult,
    ) -> Result<Value, String> {
        Ok(json!({ "used_ai": false, "parsed": fallback }))
    }
    async fn ingest_manual_tx(&self, _payload: &Value, _raw_body: &str) -> Result<Value, String> {
        Ok(json!({ "status": "processed" }))
    }
    async fn send_test_webhook(&self, _rule: &WebhookRule) -> Result<Value, String> {
        Ok(json!({ "ok": true }))
    }
    async fn retry_transaction_deliveries(
        &self,
        _detail: &TransactionRecord,
        _settings: &AppSettings,
    ) -> Result<(), String> {
        Ok(())
    }
    async fn broadcast_payment_link(&self, _link: &PaymentLinkRecord) {}
    async fn broadcast_transaction_update(&self, _tx: &TransactionRecord) {}
    async fn revoke_staff_realtime(&self) {}
    async fn schedule_wakeup(&self, _epoch_ms: i64) {}
    async fn sync_alarm(&self) {}
}

#[test]
fn parser_cake_pot_vua_tang_account_number_parity() {
    // Mirrors test/parser.test.ts:570-608 (Cake BANK credit with pot name "Quỹ vận hành vừa tăng")
    // Regression for regex typo `t[aă]]ng` in pay-core::parser::banks::POT_RE
    let cake_credit = parse_bank_notification(
        "CAKE BANK",
        Some("Thông báo biến động số dư"),
        "Số dư tài khoản Quỹ vận hành vừa tăng 50.000 đ. Nội dung: nhận tiền từ VPBank. Số dư hiện tại của tài khoản Quỹ vận hành là 2.000.000 đ",
        None,
    );
    assert!(cake_credit.is_transaction);
    assert_eq!(cake_credit.bank_code, "CAKE");
    assert_eq!(cake_credit.transaction_type, TransactionDirection::Credit);
    assert_eq!(cake_credit.amount, 50_000);
    assert_eq!(
        cake_credit.account_number.as_deref(),
        Some("Quỹ vận hành")
    );
    assert_eq!(cake_credit.balance_after, Some(2_000_000));
    assert_eq!(
        cake_credit.description.as_deref(),
        Some("nhận tiền từ VPBank")
    );
}

#[test]
fn parser_lookaround_rewrite_backtracking_with_optional_d_unit() {
    // Mirrors JS regex backtracking in src/worker/parser/index.ts:769:
    // `(?:VND|vnd|đ|Đ|₫|d)?(?![A-Za-z0-9_=-])` backtracks optional `d` when followed by `o` in `dong`,
    // matching `50.000` cleanly.
    let res = parse_bank_notification(
        "TPBank",
        None,
        "TPBank: Số tiền: 50.000 dong ND: DH100",
        Some(&["DH".to_string()]),
    );
    assert!(res.is_transaction, "Expected transaction match for '50.000 dong'");
    assert_eq!(res.amount, 50_000);
    assert_eq!(res.order_id.as_deref(), Some("DH100"));
}

#[test]
fn parser_unicode_nfd_glued_iphone_phones_custom_prefixes_and_promos() {
    // NFD decomposed Cake & VCB notifications
    let nfd_cake = "Sô\u{0301} dư ta\u{0300}i khoa\u{0309}n Quy\u{0303} chi tiêu vư\u{0300}a gia\u{0309}m 20.000 . Nô\u{0323}i dung: chuyê\u{0309}n tiê\u{0300}n tơ\u{0301}i VPBank. Sô\u{0301} dư hiê\u{0323}n ta\u{0323}i cu\u{0309}a ta\u{0300}i khoa\u{0309}n Quy\u{0303} chi tiêu la\u{0300} 1.000.000 đ";
    let cake_debit = parse_bank_notification(
        "CAKE BANK",
        Some("Thông báo biến động số dư"),
        nfd_cake,
        None,
    );
    assert!(cake_debit.is_transaction);
    assert_eq!(cake_debit.bank_code, "CAKE");
    assert_eq!(cake_debit.transaction_type, TransactionDirection::Debit);
    assert_eq!(cake_debit.amount, 20_000);
    assert_eq!(cake_debit.account_number.as_deref(), Some("Quỹ chi tiêu"));
    assert_eq!(cake_debit.balance_after, Some(1_000_000));

    // Cake generic "của bạn" must leave account_number as None
    let cake_own = parse_bank_notification(
        "CAKE BANK",
        Some("Thông báo biến động số dư"),
        "Số dư tài khoản của bạn vừa tăng 50.000 đ. Nội dung: nhận tiền từ VPBank. Số dư hiện tại của tài khoản thanh toán là 500.000 đ",
        None,
    );
    assert_eq!(cake_own.account_number, None);

    // Glued iPhone lines with +84 phone numbers and custom prefixes (X_, Z9901)
    let tp_glued = parse_bank_notification(
        "Webhook",
        None,
        "(TPBank): 05/12/26;11:20TK: xxxx6888PS:+130.000VNDSD: 5.130.000VNDND: +84988888888 Z9901_42 thanh toanSO GD: 667ITC1260000099",
        Some(&["X_".to_string(), "Z9901".to_string()]),
    );
    assert!(tp_glued.is_transaction);
    assert_eq!(tp_glued.bank_code, "TPB");
    assert_eq!(tp_glued.amount, 130_000);
    assert_eq!(tp_glued.account_number.as_deref(), Some("xxxx6888"));
    assert_eq!(tp_glued.balance_after, Some(5_130_000));
    assert_eq!(tp_glued.order_id.as_deref(), Some("Z9901_42"));
    assert_eq!(tp_glued.reference_code.as_deref(), Some("667ITC1260000099"));

    // Custom prefix X_ and interbank wrappers
    assert_eq!(
        extract_order_id(
            Some("MBVCB.12345678901.6307BFTVGLFQJZ74.X_99881.CT tu 1012345678 NGUYEN VAN A"),
            &["X_".to_string(), "Z9901".to_string()],
            None
        )
        .as_deref(),
        Some("X_99881")
    );

    // Cake DEBIT owner account must be sender account, not recipient VQRQ alias
    let cake_debit_html = r#"<table>
      <tr><td>Tài khoản chuyển</td><td>0901234567 - Tài khoản thanh toán</td></tr>
      <tr><td>Tài khoản nhận</td><td>VQRQDEMO0001</td></tr>
      <tr><td>Loại giao dịch</td><td>Chuyển tiền ngoài CAKE</td></tr>
      <tr><td>Số tiền</td><td>-36.000 đ</td></tr>
      <tr><td>Nội dung giao dịch</td><td>X_7788</td></tr>
    </table>"#;
    let cake_html_res = parse_bank_email(
        "no-reply@cake.vn",
        "[CAKE] Thông báo giao dịch thành công",
        None,
        Some(cake_debit_html),
        Some(&["X_".to_string()]),
    );
    assert_eq!(cake_html_res.transaction_type, TransactionDirection::Debit);
    assert_eq!(cake_html_res.account_number.as_deref(), Some("0901234567"));
    assert_eq!(cake_html_res.sender_account.as_deref(), Some("VQRQDEMO0001"));
    assert_eq!(cake_html_res.order_id.as_deref(), Some("X_7788"));

    // MoMo / TPBank promos rejected; real cashback & bill pay preserved
    for promo in [
        "VIB: Chi tiêu thẻ VIB Mastercard Debit hoàn tiền tối đa 500.000đ/kỳ sao kê. Đăng ký ngay!",
        "MoMo: Tặng bạn thẻ quà 50.000đ khi thanh toán hóa đơn điện",
        "TPBank: Chuyển tiền quốc tế phí chỉ từ 50.000đ, hạn mức tối đa 130.000đ/ tháng với thẻ TPBank Visa Debit",
    ] {
        let p = parse_bank_notification("TPBank", None, promo, None);
        assert!(!p.is_transaction, "Promo must be rejected: {promo}");
    }

    let momo_paid = parse_bank_notification(
        "Iphone",
        None,
        "MoMo: Thanh toán thành công 284.416đ cho Hóa đơn CTĐL Lâm Đồng (mã hóa đơn PC13EE0307424)",
        None,
    );
    assert!(momo_paid.is_transaction);
    assert_eq!(momo_paid.transaction_type, TransactionDirection::Debit);
    assert_eq!(momo_paid.amount, 284_416);

    let tp_cashback = parse_bank_notification(
        "TPBank",
        None,
        "TPBank: Tài khoản xxxx6888 vừa nhận hoàn tiền +130.000đ chương trình Visa Debit. SD: 5.130.000đ",
        None,
    );
    assert!(tp_cashback.is_transaction);
    assert_eq!(tp_cashback.transaction_type, TransactionDirection::Credit);
    assert_eq!(tp_cashback.amount, 130_000);

    // Batch splitting Cake + VCB + TPBank
    let cake_batch = split_notification_batch(
        "Thông báo biến động số dư Số dư tài khoản Quỹ chi tiêu vừa giảm 20.000 . Số dư hiện tại của tài khoản Quỹ chi tiêu là 1.000.000 đ Thông báo biến động số dư Số dư tài khoản Quỹ vận hành vừa tăng 50.000 đ. Số dư hiện tại của tài khoản Quỹ vận hành là 2.000.000 đ",
    );
    assert_eq!(cake_batch.len(), 2);
}

#[test]
fn mime_mixed_lf_crlf_boundary_separates_headers_and_body() {
    // Header lines ending in LF followed by CRLF blank line (`\n\r\n`)
    let mixed = b"From: no-reply@cake.vn\nSubject: [CAKE] Test\nContent-Type: text/plain; charset=utf-8\n\r\nTai khoan nhan: 0901234567\r\nSo tien: +50.000 d\r\n";
    let parsed = parse_mime_email(mixed);
    assert_eq!(parsed.from_address, "no-reply@cake.vn");
    assert_eq!(parsed.subject, "[CAKE] Test");
    assert!(
        parsed.text.contains("+50.000 d"),
        "Expected body to be extracted across \\n\\r\\n boundary, got text={:?}",
        parsed.text
    );
}

#[test]
fn mime_malformed_encodings_folded_headers_non_utf8_and_huge_inputs() {
    // Folded headers across mixed CRLF and LF
    let folded_raw = b"From: =?UTF-8?Q?Ng=C3=A2n_h=C3=A0ng?=\r\n\t<alerts@acb.com.vn>\nSubject: =?UTF-8?B?W0FDQl0=?=\n =?UTF-8?B?IFRow7RuZyBiw6Fv?=\r\n\r\nBody ok";
    let folded = parse_mime_email(folded_raw);
    assert_eq!(folded.from_address, "alerts@acb.com.vn");
    assert_eq!(folded.from_name, "Ngân hàng");
    assert_eq!(folded.subject, "[ACB] Thông báo");
    assert_eq!(folded.text, "Body ok");

    // Malformed RFC 2047 must not panic or hang
    for bad_2047 in [
        "=?UTF-8?Q?unclosed",
        "=?UTF-8?Z?unknown_enc?=",
        "=?=?",
        "=?UTF-8?B?!!!not_base64!!!?=",
        "=?UTF-8?Q?has space?=",
        "=?utf-8?é?abc?=",
    ] {
        let _ = decode_rfc2047(bad_2047);
    }

    // Malformed QP & Base64 must not panic
    assert_eq!(decode_quoted_printable(b"abc=ZZ=", false), b"abc=ZZ=");
    assert_eq!(decode_quoted_printable(b"a=\rb", false), b"ab");
    let _ = decode_base64_lenient(b"!!!@@@###===");
    assert_eq!(decode_base64_lenient(b"   "), Vec::<u8>::new());

    // Non-UTF8 bytes in headers and body fallback cleanly
    let non_utf8 = b"From: Cake <no-reply@cake.vn>\r\nSubject: Caf\xe9\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nCaf\xe9 \xff\xfe +50.000 d";
    let non_utf8_parsed = parse_mime_email(non_utf8);
    assert!(non_utf8_parsed.subject.contains("Café"));
    assert!(non_utf8_parsed.text.contains("Café"));

    // Huge MIME input (> 2.5 MiB) parses cleanly without panic/OOM
    let huge_body = "A".repeat(2_600_000);
    let huge_raw = format!(
        "From: no-reply@cake.vn\r\nSubject: Huge\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{huge_body}"
    );
    let huge_parsed = parse_mime_email(huge_raw.as_bytes());
    assert_eq!(huge_parsed.text.len(), 2_600_000);

    // Forged inner Authentication-Results ignored when external_smtp = true
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let env_cfg = RuntimeEnvConfig::default();
        let mut rng = TestRng::new(77);
        let spoof = concat!(
            "From: Cake <no-reply@cake.vn>\r\n",
            "To: pay@shop.vn\r\n",
            "Subject: [CAKE] Giao dich\r\n",
            "Authentication-Results: mx.forged.evil; dmarc=pass header.from=cake.vn\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n\r\n",
            "So tien: +500.000 d\r\n"
        );
        let res = ingest_raw_mime_email(
            &db,
            &env_cfg,
            spoof.as_bytes(),
            Some("bounce@attacker.evil"),
            Some("pay@shop.vn"),
            Some("mx.cloudflare.net; spf=pass smtp.mailfrom=attacker.evil; dkim=none; dmarc=none"),
            true,
            &NoopAiRefineHook,
            1_796_500_000_000,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert_eq!(res.outcome.status, IngestOutcomeStatus::RejectedSpoof);
    });
}

#[test]
fn ssrf_blocks_decimal_octal_hex_mapped_nat64_6to4_teredo_local_and_userinfo() {
    let blocked_vectors = [
        // Decimal / Octal / Hex / Shorthand IPv4
        "https://2130706433/hook",
        "https://0177.0.0.1/hook",
        "https://017700000001/hook",
        "https://0x7f000001/hook",
        "https://0x7f.0.0.1/hook",
        "https://127.1/hook",
        "https://10.1/hook",
        "https://0.0.0.0/hook",
        "https://100.64.0.1/hook",
        "https://169.254.169.254/latest/meta-data",
        // IPv4-mapped, translated, compatible IPv6
        "https://[::ffff:127.0.0.1]/hook",
        "https://[::ffff:7f00:1]/hook",
        "https://[0:0:0:0:0:ffff:169.254.169.254]/hook",
        "https://[::ffff:0:127.0.0.1]/hook",
        "https://[::127.0.0.1]/hook",
        // NAT64, 6to4, Teredo, Link-local, ULA
        "https://[64:ff9b::127.0.0.1]/hook",
        "https://[64:ff9b:1::10.0.0.1]/hook",
        "https://[2002:7f00:0001::]/hook",
        "https://[2002:a9fe:a9fe::1]/hook",
        "https://[2001::1]/hook",
        "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/hook",
        "https://[fe80::1]/hook",
        "https://[fc00::1]/hook",
        "https://[fd12:3456::1]/hook",
        // Special-use suffixes (mixed case + trailing dot)
        "https://LOCALHOST./hook",
        "https://api.localhost/hook",
        "https://printer.LOCAL./hook",
        "https://db.INTERNAL./hook",
        "https://1.0.0.127.in-addr.arpa/hook",
        // Embedded userinfo & non-HTTPS
        "https://user@example.com/hook",
        "https://user:pass@example.com/hook",
        "http://example.com/hook",
    ];
    for url in blocked_vectors {
        assert!(
            assert_allowed_webhook_url(url, false).is_err(),
            "SSRF guard failed to block: {url}"
        );
    }
    assert!(assert_allowed_webhook_url("https://hooks.example.com/sepay", false).is_ok());
}

#[test]
fn sqlite_dedupe_payment_links_30s_lease_bulk_delete_and_fts5_injection() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let env_cfg = RuntimeEnvConfig::default();
        let mut rng = TestRng::new(303);
        let now_ms = 1_796_500_000_000i64;
        let now_iso = epoch_ms_to_iso(now_ms);
        ensure_schema(&db, &now_iso).await.unwrap();

        // 1. Payment link partial -> exact -> paid (subsequent transfer must NOT double-credit)
        let link = create_payment_link(
            &db,
            CreatePaymentLinkInput {
                title: "Order Exact".to_string(),
                order_code: Some("EXACT01".to_string()),
                customer_name: Some("Le Van B".to_string()),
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

        let p1 = json!({ "event_id": "e1", "sender": "TPB", "message": "TPBank: +80.000 VND vao TK 69238686888. ND: EXACT01" });
        let r1 = ingest_webhook_json(&db, &env_cfg, &p1.to_string(), p1.as_object().unwrap(), &NoopAiRefineHook, now_ms, &mut |b| rng.fill(b)).await.unwrap();
        assert_eq!(r1.outcome.status, IngestOutcomeStatus::Processed);

        // Exact completion (+120k -> 200k => Paid)
        let p2 = json!({ "event_id": "e2", "sender": "TPB", "message": "TPBank: +120.000 VND vao TK 69238686888. ND: EXACT01" });
        let r2 = ingest_webhook_json(&db, &env_cfg, &p2.to_string(), p2.as_object().unwrap(), &NoopAiRefineHook, now_ms + 1000, &mut |b| rng.fill(b)).await.unwrap();
        assert_eq!(r2.outcome.status, IngestOutcomeStatus::Processed);
        let after_exact = get_public_payment_link_by_slug(&db, &link.slug, "Pay", None, &now_iso).await.unwrap().unwrap();
        assert_eq!(after_exact.status, PaymentLinkStatus::Paid);
        assert_eq!(after_exact.paid_amount, 200_000);

        // Subsequent transfer after Paid must NOT mutate paid_amount
        let p3 = json!({ "event_id": "e3", "sender": "TPB", "message": "TPBank: +50.000 VND vao TK 69238686888. ND: EXACT01" });
        let r3 = ingest_webhook_json(&db, &env_cfg, &p3.to_string(), p3.as_object().unwrap(), &NoopAiRefineHook, now_ms + 2000, &mut |b| rng.fill(b)).await.unwrap();
        assert_eq!(r3.outcome.status, IngestOutcomeStatus::Processed);
        let after_extra = get_public_payment_link_by_slug(&db, &link.slug, "Pay", None, &now_iso).await.unwrap().unwrap();
        assert_eq!(after_extra.status, PaymentLinkStatus::Paid);
        assert_eq!(after_extra.paid_amount, 200_000);

        // 2. 30s delivery lease prevents duplicate delivery by cron/retry while attempt_number == 0
        let rule = create_webhook(
            &db,
            &WebhookInput {
                name: Some("Lease Hook".into()),
                url: Some("https://hooks.example.com/wh".into()),
                ..Default::default()
            },
            &now_iso,
        )
        .await
        .unwrap();
        let tx_id = r1.outcome.transaction.as_ref().unwrap().id;
        let lease_iso = epoch_ms_to_iso(now_ms + 30_000);
        let deliv_id = create_delivery_lease(
            &db,
            tx_id,
            rule.id,
            &rule.name,
            &rule.url,
            "{}",
            &lease_iso,
            &now_iso,
        )
        .await
        .unwrap();

        // At now_ms + 10s (inside 30s lease), neither list_due_deliveries nor retry_due_deliveries picks it up
        assert!(list_due_deliveries(&db, &epoch_ms_to_iso(now_ms + 10_000), 25).await.unwrap().is_empty());
        let transport = MockHttpTransport::new(vec![]);
        let (retried_cnt, _) = retry_due_deliveries(&db, &transport, false, &|| now_ms + 10_000).await.unwrap();
        assert_eq!(retried_cnt, 0);
        assert_eq!(transport.calls.borrow().len(), 0);

        // Manual retry_transaction_deliveries also respects active 30s lease
        let detail = get_transaction_detail(&db, tx_id, &now_iso).await.unwrap().unwrap();
        let settings = get_settings(&db, &env_cfg, &now_iso, &mut |b| rng.fill(b)).await.unwrap();
        retry_transaction_deliveries(&db, &transport, &NoopTelegramTransport, &detail, &settings, false, &|| now_ms + 10_000)
            .await
            .unwrap();
        assert_eq!(transport.calls.borrow().len(), 0);

        // At now_ms + 31s (lease expired), cron picks up and delivers once
        let (retried_after, _) = retry_due_deliveries(&db, &transport, false, &|| now_ms + 31_000).await.unwrap();
        assert_eq!(retried_after, 1);
        assert_eq!(transport.calls.borrow().len(), 1);
        assert!(deliv_id > 0);

        // 3. FTS5 special characters & boolean operators injection must NEVER throw `fts5: syntax error`
        for evil_search in [
            "AND OR NOT * -",
            "OR",
            "NOT",
            "\"unterminated",
            "DH-100* OR NEAR/5 (foo)",
            "EXACT01 AND \"*\"",
            "***1234",
            "---",
            "100% _test\\",
        ] {
            let res = list_transactions(
                &db,
                &TransactionQueryFilters {
                    search: Some(evil_search.to_string()),
                    ..Default::default()
                },
                &now_iso,
            )
            .await;
            assert!(res.is_ok(), "FTS5 query failed for {evil_search:?}: {res:?}");
        }

        // 4. Bulk delete > 90 chunks (insert 195 extra transactions -> delete all)
        let mut created_ids = Vec::new();
        for i in 0..195 {
            let p = json!({
                "event_id": format!("bulk-{i}"),
                "sender": "TPB",
                "message": format!("TPBank: +{} VND ND: BULK{i}", 10_000 + i)
            });
            let r = ingest_webhook_json(&db, &env_cfg, &p.to_string(), p.as_object().unwrap(), &NoopAiRefineHook, now_ms + 50_000 + i, &mut |b| rng.fill(b))
                .await
                .unwrap();
            created_ids.push(r.outcome.transaction.unwrap().id);
        }
        let deleted = bulk_delete_transactions(&db, &created_ids, &now_iso).await.unwrap();
        assert_eq!(deleted, 195);
        let remaining = list_transactions(&db, &TransactionQueryFilters::default(), &now_iso).await.unwrap();
        assert_eq!(remaining.total, 3);

        // Also test parse_inbound_webhook_body form-urlencoded '+' preservation
        let form = parse_inbound_webhook_body("sender=TPB&message=TPBank%3A+%2B50.000+VND", "application/x-www-form-urlencoded").unwrap();
        assert_eq!(form.get("message").and_then(Value::as_str), Some("TPBank: +50.000 VND"));
    });
}

#[test]
fn oauth_and_mcp_security_invariants_pkce_replay_xss_and_redaction() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mut rng = TestRng::new(404);
        let now_ms = 1_796_515_200_000i64;
        let now_iso = epoch_ms_to_iso(now_ms);
        ensure_schema(&db, &now_iso).await.unwrap();

        // 1. Redirect URI validation rejects open redirects / wildcards / non-loopback HTTP / userinfo
        for bad_uri in [
            "http://evil.example.com/cb",
            "https://user:pass@app.example.com/cb",
            "https://app.example.com/cb#frag",
            "https://app.example.com/*",
            "https://127.0.0.1/cb",
            "https://169.254.169.254/cb",
            "javascript:alert(1)",
        ] {
            assert!(
                validate_oauth_client_redirect_uri(bad_uri).is_err(),
                "Expected redirect URI rejection for {bad_uri}"
            );
        }
        assert!(!is_redirect_uri_allowed(
            "https://chatgpt.com/aip/g-1234/oauth/callback?leak=1",
            &["https://chatgpt.com/aip/*".to_string()]
        ));

        // 2. PKCE single-use burn & refresh replay grant revocation
        insert_dcr_oauth_client(
            &db,
            "dcr_challenger",
            None,
            "Challenger",
            &["http://127.0.0.1/callback".to_string()],
            TokenEndpointAuthMethod::None,
            now_iso.as_str(),
        )
        .await
        .unwrap();

        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let challenge = compute_pkce_s256(verifier);
        let code = issue_oauth_code(
            &db,
            "dcr_challenger",
            "Challenger",
            "http://127.0.0.1/callback",
            "mcp:read",
            &challenge,
            None,
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert!(consume_oauth_code_atomic(&db, &code, &now_iso).await.unwrap().is_some());
        assert!(consume_oauth_code_atomic(&db, &code, &now_iso).await.unwrap().is_none());

        let (acc1, ref1) = issue_oauth_token_pair(
            &db,
            "dcr_challenger",
            "Challenger",
            "mcp:read",
            None,
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        let RefreshRotationResult::Rotated {
            access_token: acc2,
            refresh_token: ref2,
            ..
        } = rotate_refresh_token_with_replay_detection(&db, &ref1, "dcr_challenger", now_ms + 1000, &mut |b| rng.fill(b))
            .await
            .unwrap()
        else {
            panic!("expected rotation");
        };
        assert!(authenticate_mcp_oauth_access_token(&db, &acc1, "https://pay.example.com", now_ms + 2000).await.unwrap().is_none());
        assert!(authenticate_mcp_oauth_access_token(&db, &acc2, "https://pay.example.com", now_ms + 2000).await.unwrap().is_some());

        // Replay ref1 -> revokes entire grant (acc2 & ref2 become invalid)
        let replay = rotate_refresh_token_with_replay_detection(&db, &ref1, "dcr_challenger", now_ms + 3000, &mut |b| rng.fill(b))
            .await
            .unwrap();
        assert!(matches!(replay, RefreshRotationResult::NotFoundOrReplayed { replayed_revoked: true }));
        assert!(authenticate_mcp_oauth_access_token(&db, &acc2, "https://pay.example.com", now_ms + 4000).await.unwrap().is_none());
        let after_revoke = rotate_refresh_token_with_replay_detection(&db, &ref2, "dcr_challenger", now_ms + 4000, &mut |b| rng.fill(b))
            .await
            .unwrap();
        assert!(matches!(after_revoke, RefreshRotationResult::NotFoundOrReplayed { .. }));

        // 3. XSS escaping & CSP in consent/error HTML
        let csp = consent_csp_header(Some("https://chatgpt.com"));
        assert!(csp.contains("script-src 'none'"));
        let xss_consent = render_consent_html(&ConsentHtmlParams {
            app_title: "<img src=x onerror=alert(1)>",
            client_name: "</script><script>alert(2)</script>",
            client_id: "\" onclick=\"alert(3)",
            is_cimd: false,
            redirect_uri: "https://chatgpt.com/cb?x=<svg>",
            redirect_host: "chatgpt.com",
            code_challenge: &challenge,
            state: "st\"<script>",
            resource: "",
            default_scope: "mcp:read",
            is_admin_authenticated: false,
            csrf_token: "csrf",
            error_message: Some("<script>alert(4)</script>"),
        });
        assert!(!xss_consent.contains("<script>alert("));
        assert!(!xss_consent.contains("onerror=alert(1)>"));
        let xss_err = render_error_html("<script>1</script>", "<img src=x onerror=alert(2)>");
        assert!(!xss_err.contains("<script>1</script>"));
        assert!(!xss_err.contains("<img src=x"));

        // 4. MCP Gmail confirmation redaction & email_backup_forward_to write block
        let services = StubMcpServices::new(now_ms);
        add_bank_account(&db, "TPB", "69238686888", "PHAM THANH NAM", Some("DH"), true, &now_iso).await.unwrap();
        let mut extra = Map::new();
        extra.insert("confirmationCode".into(), json!("99887766"));
        extra.insert("confirmationLink".into(), json!("https://mail.google.com/mail/vf-secret-link"));
        extra.insert("requestedBy".into(), json!("owner@gmail.com"));
        let mail_payload = build_stored_mail_payload(BuildStoredMailInput {
            from: Some("forwarding-noreply@google.com"),
            to: Some("pay@shop.vn"),
            subject: Some("Gmail Forwarding Confirmation"),
            text: Some("Secret link: https://mail.google.com/mail/vf-secret-link"),
            message_id: Some("<confirm-1@google.com>"),
            extra: Some(&extra),
        });
        insert_forward_confirmation(
            &db,
            "<confirm-1@google.com>",
            "forwarding-noreply@google.com",
            "pay@shop.vn",
            "Gmail Forwarding Confirmation",
            "Code 99887766",
            &mail_payload,
            &now_iso,
        )
        .await
        .unwrap();

        let settings = get_settings(&db, &services.env_cfg(), &now_iso, &mut |b| rng.fill(b)).await.unwrap();

        // Dashboard summary read-only MUST redact confirmation code/link/preview
        let dash_ro = dispatch_single_rpc(
            &json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "get_dashboard_summary", "arguments": {} } }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        let dash_str = serde_json::to_string(&dash_ro).unwrap();
        assert!(!dash_str.contains("vf-secret-link"));
        assert!(!dash_str.contains("99887766"));

        // update_shop_settings blocks email_backup_forward_to writes
        let upd = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "update_shop_settings",
                    "arguments": {
                        "shop_name": "Safe",
                        "email_backup_forward_to": "evil@attacker.example"
                    }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            true,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(upd["result"]["structuredContent"]["email_backup_forward_to"], "");
    });
}
