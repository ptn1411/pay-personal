mod support;

use futures_lite::future::block_on;
use pay_core::crypto::sha256_hex;
use pay_core::db::{
    create_open_api_key, create_payment_link, delete_open_api_key, get_open_api_key_record,
    get_open_api_payment_link_by_slug_or_order, list_open_api_key_records,
    load_active_api_keys_by_hash, query_open_api_payment_links, query_open_api_transactions,
    touch_api_key_last_used, update_open_api_key, add_bank_account, CreatePaymentLinkInput,
    DbExecutor, DbValue,
};
use pay_core::open_api::{
    build_mask_prefix, build_open_api_v1_spec, compute_effective_payment_link_status,
    has_open_api_scope, is_forbidden_query_param, is_link_visible_to_key, is_tx_visible_to_key,
    is_valid_subprotocol_key, matches_if_none_match, resolve_cors_origin_for_key,
    sanitize_banks_input, sanitize_origins_input, sanitize_prefixes_input, sanitize_scopes_input,
    to_open_api_bank_account, to_open_api_payment_link, to_open_api_transaction, OPEN_API_SCOPES,
};
use pay_core::types::{
    BankAccountRecord, OpenApiKeyFilterConfig, OpenApiScope, PaymentLinkRecord, PaymentLinkStatus,
    TransactionDirection, TransactionRecord,
};
use serde_json::json;
use support::{SqliteTestDb, TestRng};

#[test]
fn scopes_and_mask_prefix_match_contract() {
    assert_eq!(OPEN_API_SCOPES.len(), 4);
    assert!(has_open_api_scope(
        &[OpenApiScope::TransactionsRead],
        &[OpenApiScope::TransactionsRead, OpenApiScope::LinksRead]
    ));
    assert!(!has_open_api_scope(
        &[OpenApiScope::LinksRead],
        &[OpenApiScope::LinksWrite]
    ));
    let prefix = build_mask_prefix("ppk_0123456789abcdef");
    assert_eq!(prefix, "ppk_012345••••cdef");
}

#[test]
fn tx_and_link_visibility_filters_and_privacy_masking() {
    let filter_restricted = OpenApiKeyFilterConfig {
        id: 1,
        name: "Restricted".into(),
        scopes: vec![OpenApiScope::TransactionsRead, OpenApiScope::LinksRead],
        allowed_banks: vec!["MB".into()],
        order_prefixes: vec!["DH".into()],
        allowed_origins: vec!["https://pos.example.com".into()],
        allow_sensitive: false,
    };

    let credit_tx = TransactionRecord {
        id: 10,
        order_id: Some("DH1024".into()),
        reference_code: Some("FT123".into()),
        amount: 50_000,
        bank_code: "MB".into(),
        bank_name: "MBBank".into(),
        account_number: Some("0987654321".into()),
        sender_name: Some("NGUYEN VAN A".into()),
        transaction_type: TransactionDirection::Credit,
        transaction_date: "2026-12-06 10:00:00".into(),
        description: Some("DH1024 thanh toan".into()),
        balance_after: Some(1_500_000),
        source: "email".into(),
        webhook_status: "sent".into(),
        raw_data: None,
        created_at: "2026-12-06T03:00:00.000Z".into(),
        tags: None,
        exclude_from_report: false,
        deliveries: None,
    };
    let debit_tx = TransactionRecord {
        transaction_type: TransactionDirection::Debit,
        ..credit_tx.clone()
    };
    let other_bank_tx = TransactionRecord {
        bank_code: "VCB".into(),
        ..credit_tx.clone()
    };
    let other_prefix_tx = TransactionRecord {
        order_id: Some("VIP999".into()),
        ..credit_tx.clone()
    };

    assert!(is_tx_visible_to_key(&credit_tx, &filter_restricted));
    assert!(!is_tx_visible_to_key(&debit_tx, &filter_restricted));
    assert!(!is_tx_visible_to_key(&other_bank_tx, &filter_restricted));
    assert!(!is_tx_visible_to_key(&other_prefix_tx, &filter_restricted));

    // Privacy masking hides balance_after when allow_sensitive = false
    let masked = to_open_api_transaction(&credit_tx, false);
    assert_eq!(masked.balance_after, None);

    let full = to_open_api_transaction(&credit_tx, true);
    assert_eq!(full.balance_after, Some(1_500_000));
}

#[test]
fn compute_effective_payment_link_status_zero_write_expiry() {
    let link = PaymentLinkRecord {
        id: 1,
        slug: "abc12345".into(),
        order_code: "DH001".into(),
        title: "Don 1".into(),
        customer_name: None,
        expected_amount: 100_000,
        paid_amount: 0,
        discount: 0,
        items: Vec::new(),
        status: PaymentLinkStatus::Pending,
        bank_code: "MB".into(),
        bank_bin: "970422".into(),
        bank_name: "MBBank".into(),
        account_number: "0987654321".into(),
        account_holder: "SHOP".into(),
        matched_tx_id: None,
        expires_at: Some("2026-12-06T01:00:00.000Z".into()),
        paid_at: None,
        created_at: "2026-12-06T00:00:00.000Z".into(),
        updated_at: "2026-12-06T00:00:00.000Z".into(),
    };
    assert_eq!(
        compute_effective_payment_link_status(&link, "2026-12-06T02:00:00.000Z"),
        PaymentLinkStatus::Expired
    );
    assert_eq!(
        compute_effective_payment_link_status(&link, "2026-12-06T00:30:00.000Z"),
        PaymentLinkStatus::Pending
    );
    let paid = PaymentLinkRecord {
        status: PaymentLinkStatus::Paid,
        ..link
    };
    assert_eq!(
        compute_effective_payment_link_status(&paid, "2026-12-06T05:00:00.000Z"),
        PaymentLinkStatus::Paid
    );
}

#[test]
fn key_sanitizers_cors_subprotocol_and_forbidden_query() {
    assert!(sanitize_scopes_input(&json!(["transactions:read", "links:write"])).is_ok());
    assert!(sanitize_scopes_input(&json!([])).is_err());
    assert!(sanitize_scopes_input(&json!(["invalid:scope"])).is_err());

    assert_eq!(
        sanitize_banks_input(Some(&json!(["mb", "vcb", "MB"]))).unwrap(),
        vec!["MB".to_string(), "VCB".to_string()]
    );
    assert_eq!(
        sanitize_prefixes_input(Some(&json!(["dh", "hd "]))).unwrap(),
        vec!["DH".to_string(), "HD".to_string()]
    );
    assert_eq!(
        sanitize_origins_input(Some(&json!(["https://pos.example.com/shop"])))
            .unwrap(),
        vec!["https://pos.example.com".to_string()]
    );
    assert_eq!(
        sanitize_origins_input(Some(&json!(["*"]))).unwrap(),
        vec!["*".to_string()]
    );
    assert!(sanitize_origins_input(Some(&json!(["ftp://bad.example.com"]))).is_err());

    let allowed = vec!["https://pos.example.com".to_string()];
    assert_eq!(
        resolve_cors_origin_for_key(
            Some("https://pos.example.com"),
            "https://pay.example.com",
            &allowed
        ),
        (true, Some("https://pos.example.com".to_string()))
    );
    assert_eq!(
        resolve_cors_origin_for_key(
            Some("https://evil.example.com"),
            "https://pay.example.com",
            &allowed
        ),
        (false, None)
    );

    // WebSocket subprotocol: pay-v1 + ppk_... allowed, bearer.ppk_... rejected
    assert!(is_valid_subprotocol_key("ppk_abcdef123456"));
    assert!(!is_valid_subprotocol_key("bearer.ppk_abcdef123456"));

    assert!(is_forbidden_query_param("api_key", "ppk_123"));
    assert!(is_forbidden_query_param("token", "abc"));
    assert!(is_forbidden_query_param("key", "abc"));
    assert!(!is_forbidden_query_param("since_id", "5"));

    // Weak / mixed-case ETag If-None-Match parity
    assert!(matches_if_none_match(Some("\"abc\""), "\"abc\""));
    assert!(matches_if_none_match(Some("W/\"abc\""), "\"abc\""));
    assert!(matches_if_none_match(Some("w/\"abc\""), "\"abc\""));
    assert!(matches_if_none_match(Some("\"other\", w/\"abc\""), "W/\"abc\""));
    assert!(matches_if_none_match(Some("*"), "\"abc\""));
    assert!(!matches_if_none_match(Some("W/\"xyz\""), "\"abc\""));
    assert!(!matches_if_none_match(None, "\"abc\""));
}

#[test]
fn open_api_v1_spec_has_expected_endpoints() {
    let spec = build_open_api_v1_spec("https://pay.example.com", "Pay Test");
    assert_eq!(spec["openapi"], "3.1.0");
    let paths = spec["paths"].as_object().expect("paths object");
    for required_path in [
        "/api/v1/events",
        "/api/v1/transactions",
        "/api/v1/transactions/{id}",
        "/api/v1/bank-accounts",
        "/api/v1/payment-links",
        "/api/v1/payment-links/{slug_or_order}",
        "/api/v1/payment-links/{slug_or_order}/cancel",
    ] {
        assert!(paths.contains_key(required_path), "missing {required_path}");
    }
}

#[test]
fn open_api_key_crud_and_queries_end_to_end() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mut rng = TestRng::new(0xDEAD_BEEF_CAFE_BABEu64);
        let now_ms = 1_796_515_200_000i64; // 2026-12-06T00:00:00Z
        let now_iso = "2026-12-06T00:00:00.000Z";

        add_bank_account(
            &db,
            "MB",
            "0987654321",
            "NGUYEN VAN A",
            Some("DH"),
            true,
            now_iso,
        )
        .await
        .expect("add bank");

        let body = json!({
            "name": "POS Quầy 1",
            "scopes": ["transactions:read", "links:read", "links:write", "events:stream"],
            "allowed_banks": ["MB"],
            "order_prefixes": ["DH"],
            "allowed_origins": ["https://pos.example.com"],
            "allow_sensitive": false,
        });
        let (created, raw_key) =
            create_open_api_key(&db, body.as_object().unwrap(), now_iso, &mut |b| rng.fill(b))
                .await
                .expect("create key");
        assert!(raw_key.starts_with("ppk_"));
        assert_eq!(created.key_prefix, build_mask_prefix(&raw_key));

        let hash = sha256_hex(&raw_key);
        let map = load_active_api_keys_by_hash(&db, now_iso)
            .await
            .expect("load active");
        let loaded = map.get(&hash).expect("found active key").clone();
        assert_eq!(loaded.id, created.id);
        assert_eq!(loaded.allowed_banks, vec!["MB".to_string()]);

        // Insert a transaction and verify filter + privacy masking
        db.execute(
            r#"INSERT INTO transactions (
                 order_id, reference_code, amount, bank_code, bank_name, account_number,
                 sender_name, transaction_type, transaction_date, description, balance_after,
                 source, webhook_status, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, 'credit', ?, ?, ?, 'email', 'sent', ?)"#,
            &[
                DbValue::Text("DH1001".into()),
                DbValue::Text("REF1001".into()),
                DbValue::Integer(120_000),
                DbValue::Text("MB".into()),
                DbValue::Text("MBBank".into()),
                DbValue::Text("0987654321".into()),
                DbValue::Text("KHACH A".into()),
                DbValue::Text("2026-12-06 07:00:00".into()),
                DbValue::Text("DH1001".into()),
                DbValue::Integer(9_000_000),
                DbValue::Text(now_iso.into()),
            ],
        )
        .await
        .expect("insert tx");

        let txs = query_open_api_transactions(
            &db,
            &loaded.filter_config(),
            0,
            None,
            None,
            None,
            20,
            now_iso,
        )
        .await
        .expect("query txs");
        assert_eq!(txs.len(), 1);
        let dto = to_open_api_transaction(&txs[0], loaded.allow_sensitive);
        assert_eq!(dto.balance_after, None);

        // Create payment link and look up by slug or order_code
        let pl = create_payment_link(
            &db,
            CreatePaymentLinkInput {
                title: "Don test".into(),
                order_code: Some("DH8888".into()),
                customer_name: Some("Tran B".into()),
                expected_amount: Some(50_000),
                discount: None,
                items: Vec::new(),
                bank_code: "MB".into(),
                account_number: "0987654321".into(),
                account_holder: "NGUYEN VAN A".into(),
                expires_in_minutes: Some(30),
            },
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .expect("create link");

        assert!(is_link_visible_to_key(&pl, &loaded.filter_config()));
        let by_slug = get_open_api_payment_link_by_slug_or_order(&db, &pl.slug, now_iso)
            .await
            .unwrap()
            .expect("by slug");
        let by_order = get_open_api_payment_link_by_slug_or_order(&db, "dh8888", now_iso)
            .await
            .unwrap()
            .expect("by order_code");
        assert_eq!(by_slug.id, by_order.id);

        let links_list = query_open_api_payment_links(&db, &loaded.filter_config(), None, 20, now_iso)
            .await
            .unwrap();
        assert_eq!(links_list.len(), 1);

        let link_dto = to_open_api_payment_link(&pl, "https://pay.example.com", now_iso);
        assert!(link_dto.vietqr_payload.contains("970422"));
        assert!(link_dto.checkout_url.ends_with(&pl.slug));

        let bank_dto = to_open_api_bank_account(
            &BankAccountRecord {
                aliases: vec![],
                id: 1,
                bank_code: "MB".into(),
                bank_bin: "970422".into(),
                bank_name: "MBBank".into(),
                account_number: "0987654321".into(),
                account_holder: "NGUYEN VAN A".into(),
                default_prefix: "DH".into(),
                is_default: true,
                created_at: now_iso.into(),
            },
            "https://pay.example.com",
        );
        assert!(bank_dto.qr_image_url.contains("bank=MB"));

        // Touch, list, update, delete
        touch_api_key_last_used(&db, created.id, "2026-12-06T00:20:00.000Z")
            .await
            .unwrap();
        let rec = get_open_api_key_record(&db, created.id, now_iso)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            rec.last_used_at.as_deref(),
            Some("2026-12-06T00:20:00.000Z")
        );

        let patch = json!({ "is_active": false, "name": "Disabled POS" });
        let updated = update_open_api_key(
            &db,
            created.id,
            patch.as_object().unwrap(),
            "2026-12-06T00:30:00.000Z",
        )
        .await
        .unwrap()
        .unwrap();
        assert!(!updated.record.is_active);
        assert!(!load_active_api_keys_by_hash(&db, now_iso)
            .await
            .unwrap()
            .contains_key(&hash));

        assert_eq!(
            list_open_api_key_records(&db, &Default::default(), now_iso)
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(delete_open_api_key(&db, created.id, now_iso).await.unwrap());
        assert!(list_open_api_key_records(&db, &Default::default(), now_iso)
            .await
            .unwrap()
            .is_empty());
    });
}
