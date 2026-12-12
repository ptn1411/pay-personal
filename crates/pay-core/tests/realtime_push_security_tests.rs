mod support;

use futures_lite::future::block_on;
use pay_core::db::{
    delete_all_other_admin_push_subscriptions, delete_push_subscription,
    delete_push_subscription_by_id, delete_push_subscriptions_for_sessions,
    delete_staff_push_subscriptions, epoch_ms_to_iso, get_vapid_settings, list_push_subscriptions,
    save_vapid_settings_if_absent, upsert_push_subscription,
};
use pay_core::push_security::{
    build_lock_screen_push_payload, build_zone_candidates, encode_base64url,
    is_allowed_web_push_host, is_valid_email_routing_domain, normalize_domain_host,
    normalize_team_domain, parse_rs256_jwt, sanitize_email_local_part,
    validate_cf_access_jwt_claims, validate_google_id_token_claims,
    validate_push_subscription_input,
};
use pay_core::types::{TransactionDirection, TransactionRecord};
use serde_json::json;
use support::SqliteTestDb;

fn sample_p256dh() -> String {
    let mut bytes = vec![0x04u8];
    bytes.extend_from_slice(&[0x11u8; 64]);
    encode_base64url(&bytes)
}

fn sample_auth() -> String {
    encode_base64url(&[0x22u8; 16])
}

#[test]
fn push_subscriptions_crud_fifo_cap_and_role_isolation() {
    let db = SqliteTestDb::new_migrated();
    let p256dh = sample_p256dh();
    let auth = sample_auth();

    block_on(async {
        let admin_ep = "https://fcm.googleapis.com/fcm/send/admin-1";
        upsert_push_subscription(
            &db,
            admin_ep,
            &p256dh,
            &auth,
            "admin",
            Some("adm_s1"),
            Some("TestBrowser/1.0"),
            "2026-12-06T00:00:01.000Z",
        )
        .await
        .expect("upsert admin");

        // Staff cannot hijack an existing Admin endpoint
        let hijack = upsert_push_subscription(
            &db,
            admin_ep,
            &p256dh,
            &auth,
            "staff",
            None,
            None,
            "2026-12-06T00:00:02.000Z",
        )
        .await;
        assert!(hijack.is_err());

        // Insert 12 staff subscriptions -> max 10 retained FIFO
        for i in 1..=12 {
            let ts = epoch_ms_to_iso(1_700_000_000_000 + i * 1000);
            upsert_push_subscription(
                &db,
                &format!("https://updates.push.services.mozilla.com/wpush/v2/staff-{i}"),
                &p256dh,
                &auth,
                "staff",
                None,
                None,
                &ts,
            )
            .await
            .expect("upsert staff");
        }

        let staff_rows = list_push_subscriptions(&db, "staff", 20, "2026-12-06T00:00:00.000Z")
            .await
            .unwrap();
        assert_eq!(staff_rows.len(), 10);
        // Oldest 2 (staff-1, staff-2) evicted
        assert!(staff_rows.iter().all(|r| !r.endpoint.ends_with("/staff-1")));
        assert!(staff_rows.iter().all(|r| !r.endpoint.ends_with("/staff-2")));
        assert!(staff_rows.iter().any(|r| r.endpoint.ends_with("/staff-12")));

        // Delete by id
        let first_id = staff_rows[0].id;
        assert!(
            delete_push_subscription_by_id(&db, first_id, "2026-12-06T00:00:00.000Z")
                .await
                .unwrap()
        );
        let staff_after_id = list_push_subscriptions(&db, "staff", 20, "2026-12-06T00:00:00.000Z")
            .await
            .unwrap();
        assert_eq!(staff_after_id.len(), 9);

        // Delete by endpoint with wrong role fails, right role succeeds
        assert!(
            !delete_push_subscription(&db, admin_ep, Some("staff"), "2026-12-06T00:00:00.000Z")
                .await
                .unwrap()
        );
        // Add second admin session subscription
        upsert_push_subscription(
            &db,
            "https://web.push.apple.com/admin-2",
            &p256dh,
            &auth,
            "admin",
            Some("adm_s2"),
            None,
            "2026-12-06T00:00:05.000Z",
        )
        .await
        .unwrap();

        delete_push_subscriptions_for_sessions(
            &db,
            &["adm_s1".to_string()],
            "2026-12-06T00:00:06.000Z",
        )
        .await
        .unwrap();
        let admins = list_push_subscriptions(&db, "admin", 20, "2026-12-06T00:00:06.000Z")
            .await
            .unwrap();
        assert_eq!(admins.len(), 1);
        assert_eq!(admins[0].session_id.as_deref(), Some("adm_s2"));

        delete_all_other_admin_push_subscriptions(&db, Some("adm_s2"), "2026-12-06T00:00:07.000Z")
            .await
            .unwrap();
        assert_eq!(
            list_push_subscriptions(&db, "admin", 20, "2026-12-06T00:00:07.000Z")
                .await
                .unwrap()
                .len(),
            1
        );

        delete_staff_push_subscriptions(&db, "2026-12-06T00:00:08.000Z")
            .await
            .unwrap();
        assert!(
            list_push_subscriptions(&db, "staff", 20, "2026-12-06T00:00:08.000Z")
                .await
                .unwrap()
                .is_empty()
        );

        // VAPID settings persistence
        assert!(get_vapid_settings(&db, "2026-12-06T00:00:00.000Z")
            .await
            .unwrap()
            .is_none());
        let saved = save_vapid_settings_if_absent(
            &db,
            "pub_key_1",
            "{\"kty\":\"EC\"}",
            "2026-12-06T00:00:00.000Z",
        )
        .await
        .unwrap();
        assert_eq!(saved.0, "pub_key_1");
        let saved2 = save_vapid_settings_if_absent(
            &db,
            "pub_key_2",
            "{\"kty\":\"EC2\"}",
            "2026-12-06T00:00:01.000Z",
        )
        .await
        .unwrap();
        assert_eq!(saved2.0, "pub_key_1");
    });
}

#[test]
fn push_host_allowlist_key_validation_and_lockscreen_payload_privacy() {
    assert!(is_allowed_web_push_host("fcm.googleapis.com"));
    assert!(is_allowed_web_push_host("wns2-sg2p.notify.windows.com"));
    assert!(is_allowed_web_push_host("updates.push.services.mozilla.com"));
    assert!(is_allowed_web_push_host("web.push.apple.com"));
    assert!(!is_allowed_web_push_host("evil-attacker.example"));
    assert!(!is_allowed_web_push_host("script.google.com"));
    assert!(!is_allowed_web_push_host("notify.windows.com"));

    let p256dh = sample_p256dh();
    let auth = sample_auth();

    assert!(validate_push_subscription_input(
        "https://fcm.googleapis.com/fcm/send/abc",
        &p256dh,
        &auth,
        false
    )
    .is_ok());

    // Arbitrary public HTTPS host blocked when !allow_local
    assert!(validate_push_subscription_input(
        "https://evil.example/push",
        &p256dh,
        &auth,
        false
    )
    .is_err());

    // SSRF IP blocked
    assert!(validate_push_subscription_input(
        "https://127.0.0.1/push",
        &p256dh,
        &auth,
        false
    )
    .is_err());

    // Bad p256dh prefix / length & bad auth length
    let mut bad_prefix = vec![0x02u8];
    bad_prefix.extend_from_slice(&[0x11u8; 64]);
    assert!(validate_push_subscription_input(
        "https://fcm.googleapis.com/fcm/send/abc",
        &encode_base64url(&bad_prefix),
        &auth,
        false
    )
    .is_err());
    assert!(validate_push_subscription_input(
        "https://fcm.googleapis.com/fcm/send/abc",
        &p256dh,
        &encode_base64url(&[1u8; 15]),
        false
    )
    .is_err());

    let tx = TransactionRecord {
        id: 42,
        order_id: Some("DH505".to_string()),
        reference_code: Some("FT1".to_string()),
        amount: 180_000,
        bank_code: "TPB".to_string(),
        bank_name: "TPBank".to_string(),
        account_number: Some("69238686888".to_string()),
        sender_name: Some("NGUYEN VAN A".to_string()),
        transaction_type: TransactionDirection::Credit,
        transaction_date: "2026-12-06T00:00:00.000Z".to_string(),
        description: Some("DH505 khach chuyen tien".to_string()),
        balance_after: Some(99_000_000),
        source: "webhook".to_string(),
        webhook_status: "pending".to_string(),
        raw_data: Some("{\"secret\":1}".to_string()),
        created_at: "2026-12-06T00:00:00.000Z".to_string(),
        tags: None,
        exclude_from_report: false,
        deliveries: None,
    };
    let payload = build_lock_screen_push_payload(&tx, "/staff/stf_tok");
    let json = serde_json::to_string(&payload).unwrap();
    assert!(!json.contains("99000000"));
    assert!(!json.contains("balance_after"));
    assert!(payload.title.contains("180.000"));
    assert!(payload.body.contains("DH505"));
    assert_eq!(payload.tag.as_deref(), Some("tx-42"));
    assert_eq!(payload.url.as_deref(), Some("/staff/stf_tok"));
}

#[test]
fn email_routing_domain_and_zone_candidates_helpers() {
    assert_eq!(
        normalize_domain_host("https://Notify.MyShop.VN/"),
        "notify.myshop.vn"
    );
    assert!(is_valid_email_routing_domain("notify.myshop.vn"));
    assert!(is_valid_email_routing_domain("myshop.vn"));
    assert!(!is_valid_email_routing_domain("localhost"));
    assert!(!is_valid_email_routing_domain("bad domain.vn"));

    assert_eq!(
        build_zone_candidates("notify.myshop.vn"),
        vec!["notify.myshop.vn", "myshop.vn"]
    );
    assert_eq!(
        build_zone_candidates("a.b.myshop.vn"),
        vec!["a.b.myshop.vn", "b.myshop.vn", "myshop.vn"]
    );
    assert_eq!(sanitize_email_local_part(Some(" Pay+Bank@foo.vn ")), "pay+bank");
    assert_eq!(sanitize_email_local_part(None), "pay");
}

#[test]
fn jwt_and_claims_validation_for_google_and_cf_access() {
    assert_eq!(
        normalize_team_domain("https://myshop.cloudflareaccess.com/abc"),
        "myshop.cloudflareaccess.com"
    );
    assert_eq!(
        normalize_team_domain("myshop"),
        "myshop.cloudflareaccess.com"
    );
    assert_eq!(normalize_team_domain("evil host!"), "");

    let now = 1_700_000_000i64;
    let client_id = "123.apps.googleusercontent.com";
    let header = encode_base64url(br#"{"alg":"RS256","kid":"k1"}"#);
    let payload_val = json!({
        "iss": "https://accounts.google.com",
        "aud": client_id,
        "exp": now + 600,
        "iat": now - 10,
        "email": "  Owner@Example.COM ",
        "email_verified": true,
        "name": "Nam"
    });
    let payload_b64 = encode_base64url(payload_val.to_string().as_bytes());
    let sig_b64 = encode_base64url(&[1u8, 2, 3, 4]);
    let parsed = parse_rs256_jwt(&format!("{header}.{payload_b64}.{sig_b64}")).unwrap();
    assert_eq!(parsed.kid.as_deref(), Some("k1"));
    let claims = validate_google_id_token_claims(&parsed.payload, client_id, now).unwrap();
    assert_eq!(claims.email, "owner@example.com");
    assert_eq!(claims.name.as_deref(), Some("Nam"));

    // Reject HS256
    let hs_hdr = encode_base64url(br#"{"alg":"HS256"}"#);
    assert!(parse_rs256_jwt(&format!("{hs_hdr}.{payload_b64}.{sig_b64}")).is_err());

    // Reject expired, unverified email, future iat, wrong aud
    assert!(validate_google_id_token_claims(
        &json!({ "iss": "accounts.google.com", "aud": client_id, "exp": now - 1, "iat": now - 100, "email": "a@b.com", "email_verified": true }),
        client_id,
        now
    )
    .is_err());
    assert!(validate_google_id_token_claims(
        &json!({ "iss": "accounts.google.com", "aud": client_id, "exp": now + 600, "iat": now, "email": "a@b.com", "email_verified": false }),
        client_id,
        now
    )
    .is_err());
    assert!(validate_google_id_token_claims(
        &json!({ "iss": "accounts.google.com", "aud": client_id, "exp": now + 1000, "iat": now + 600, "email": "a@b.com", "email_verified": true }),
        client_id,
        now
    )
    .is_err());
    assert!(validate_google_id_token_claims(
        &json!({ "iss": "accounts.google.com", "aud": "wrong", "exp": now + 600, "iat": now, "email": "a@b.com", "email_verified": true }),
        client_id,
        now
    )
    .is_err());

    // CF Access claims
    let access_ok = validate_cf_access_jwt_claims(
        &json!({
            "iss": "https://myshop.cloudflareaccess.com",
            "aud": ["aud-1"],
            "exp": now + 300,
            "email": "owner@myshop.vn"
        }),
        "myshop.cloudflareaccess.com",
        "aud-1",
        now,
    );
    assert_eq!(access_ok, Ok(Some("owner@myshop.vn".to_string())));

    assert!(validate_cf_access_jwt_claims(
        &json!({
            "iss": "https://myshop.cloudflareaccess.com",
            "aud": ["wrong-aud"],
            "exp": now + 300
        }),
        "myshop.cloudflareaccess.com",
        "aud-1",
        now,
    )
    .is_err());
}
