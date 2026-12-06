mod support;

use futures_lite::future::block_on;
use pay_core::crypto::{
    hash_password_pbkdf2, hmac_sha256_hex, sha256_hex, sign_admin_session, timing_safe_equal_str,
    verify_admin_session, verify_admin_session_decoded, verify_password_pbkdf2,
    verify_webhook_signature, AdminSessionMeta,
};
use pay_core::db::{
    check_login_rate_limit, clear_login_failures, consume_action_rate_limit,
    create_admin_session_record, ensure_schema, epoch_ms_to_iso, get_settings,
    list_active_admin_sessions, mark_generated_admin_password_claimed, prune_expired_auth_artifacts,
    record_login_failure, resolve_allowed_admin_emails, resolve_google_client_id,
    resolve_runtime_secrets, revoke_admin_session_by_id, revoke_admin_session_by_session_id,
    revoke_other_admin_sessions, row_opt_str, touch_admin_session, update_custom_admin_password,
    validate_tracked_admin_session, validate_tracked_admin_session_with_touch,
    verify_admin_password_input, CreateAdminSessionInput, DbExecutor, DbValue, RuntimeEnvConfig,
};
use pay_core::types::{AdminAuthMethod, AdminPasswordSource};
use support::{SqliteTestDb, TestRng};

#[test]
fn sha256_hmac_timing_safe_and_sepay_signatures() {
    let h = sha256_hex("hello-pay");
    assert_eq!(h.len(), 64);

    let sig = hmac_sha256_hex("secret123", r#"{"amount":5000}"#).expect("hmac");
    assert_eq!(sig.len(), 64);

    assert!(timing_safe_equal_str("abc123XYZ", "abc123XYZ"));
    assert!(!timing_safe_equal_str("abc123XYZ", "abc123XYz"));
    assert!(!timing_safe_equal_str("short", "much-longer-secret"));
    assert!(timing_safe_equal_str("", ""));

    let secret = "whsec_test_999";
    let body = r#"{"id":1,"transferAmount":250000}"#;
    let raw_sig = hmac_sha256_hex(secret, body).unwrap();
    let now_sec = 1_765_000_000;
    assert!(verify_webhook_signature(
        secret,
        body,
        Some(&format!("sha256={raw_sig}")),
        None,
        now_sec
    ));
    assert!(!verify_webhook_signature(
        secret,
        body,
        Some("sha256=deadbeef"),
        None,
        now_sec
    ));

    let ts = now_sec.to_string();
    let sepay_sig = hmac_sha256_hex(secret, &format!("{ts}.{body}")).unwrap();
    assert!(verify_webhook_signature(
        secret,
        body,
        Some(&format!("sha256={sepay_sig}")),
        Some(&ts),
        now_sec
    ));
    // Timestamp outside +/- 600s window fails SePay timestamped signature
    let stale_ts = (now_sec - 700).to_string();
    let stale_sig = hmac_sha256_hex(secret, &format!("{stale_ts}.{body}")).unwrap();
    assert!(!verify_webhook_signature(
        secret,
        body,
        Some(&format!("sha256={stale_sig}")),
        Some(&stale_ts),
        now_sec
    ));

    assert!(hmac_sha256_hex("", "payload").is_err());
    assert!(sign_admin_session("   ", 3600, None, now_sec).is_err());
}

#[test]
fn pbkdf2_password_hashing_and_iteration_bounds() {
    let mut rng = TestRng::new(0x1234_5678_9abc_def0);
    let mut fill = |b: &mut [u8]| rng.fill(b);
    let hash1 = hash_password_pbkdf2("MyS3curePass!", 10_000, &mut fill).unwrap();
    let hash2 = hash_password_pbkdf2("MyS3curePass!", 10_000, &mut fill).unwrap();
    assert!(hash1.starts_with("pbkdf2$10000$"));
    assert_ne!(hash1, hash2);

    assert!(verify_password_pbkdf2("MyS3curePass!", &hash1));
    assert!(!verify_password_pbkdf2("WrongPass!", &hash1));
    assert!(!verify_password_pbkdf2("", &hash1));

    let parts: Vec<&str> = hash1.split('$').collect();
    assert!(!verify_password_pbkdf2(
        "MyS3curePass!",
        &format!("pbkdf2$9999${}${}", parts[2], parts[3])
    ));
    assert!(!verify_password_pbkdf2(
        "MyS3curePass!",
        &format!("pbkdf2$500001${}${}", parts[2], parts[3])
    ));
    assert!(!verify_password_pbkdf2(
        "MyS3curePass!",
        "plain$10000$abcd$efgh"
    ));
    assert!(hash_password_pbkdf2("short", 500, &mut fill).is_err());
}

#[test]
fn admin_session_signing_decoding_and_expiry() {
    let now_sec = 1_765_000_000;
    let secret = "test-session-secret-123";
    let meta = AdminSessionMeta {
        jti: Some("adm_test_001".to_string()),
        email: Some("owner@example.com".to_string()),
        method: Some("google".to_string()),
    };
    let token = sign_admin_session(secret, 3600, Some(&meta), now_sec).unwrap();
    assert!(verify_admin_session(Some(&token), Some(secret), now_sec));
    assert!(!verify_admin_session(
        Some(&token),
        Some("wrong-secret"),
        now_sec
    ));
    assert!(!verify_admin_session(
        Some(&format!("{token}tampered")),
        Some(secret),
        now_sec
    ));

    let decoded = verify_admin_session_decoded(Some(&token), Some(secret), now_sec);
    assert!(decoded.valid);
    assert_eq!(decoded.jti.as_deref(), Some("adm_test_001"));
    assert_eq!(decoded.email.as_deref(), Some("owner@example.com"));
    assert_eq!(decoded.method.as_deref(), Some("google"));
    assert_eq!(decoded.exp, Some(now_sec + 3600));

    let legacy = sign_admin_session(secret, 3600, None, now_sec).unwrap();
    let decoded_legacy = verify_admin_session_decoded(Some(&legacy), Some(secret), now_sec);
    assert!(decoded_legacy.valid);
    assert_eq!(decoded_legacy.jti, None);

    let expired = sign_admin_session(secret, -5, Some(&meta), now_sec).unwrap();
    assert!(!verify_admin_session(Some(&expired), Some(secret), now_sec));
    assert!(!verify_admin_session(Some(&token), Some("   "), now_sec));
}

#[test]
fn runtime_secrets_custom_password_and_bootstrap_claim_lifecycle() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let env_no_pass = RuntimeEnvConfig::default();
        let mut rng = TestRng::new(0xdead_beef_cafe_babe);
        let mut fill = |b: &mut [u8]| rng.fill(b);
        let now_iso = "2026-12-06T07:00:00.000Z";

        let initial = resolve_runtime_secrets(&db, &env_no_pass, now_iso, &mut fill)
            .await
            .unwrap();
        assert_eq!(initial.password_source, AdminPasswordSource::Generated);
        assert!(initial.admin_password_generated);
        assert!(!initial.admin_password_claimed);
        assert!(initial.admin_password.starts_with("pp_"));
        assert!(verify_admin_password_input(&initial.admin_password, &initial));

        // Claim bootstrap marks claimed
        mark_generated_admin_password_claimed(&db, now_iso)
            .await
            .unwrap();
        let claimed = resolve_runtime_secrets(&db, &env_no_pass, now_iso, &mut fill)
            .await
            .unwrap();
        assert!(claimed.admin_password_claimed);

        // Length bounds 8..128
        assert!(
            update_custom_admin_password(&db, &env_no_pass, "short", now_iso, &mut fill)
                .await
                .is_err()
        );
        let too_long = "a".repeat(129);
        assert!(
            update_custom_admin_password(&db, &env_no_pass, &too_long, now_iso, &mut fill)
                .await
                .is_err()
        );

        // Custom PBKDF2 password removes generated_admin_password
        update_custom_admin_password(&db, &env_no_pass, "NewStrongPass#2026", now_iso, &mut fill)
            .await
            .unwrap();
        let gen_row = db
            .query_one(
                "SELECT value FROM settings WHERE key = ?",
                &[DbValue::Text("generated_admin_password".to_string())],
            )
            .await
            .unwrap();
        assert!(gen_row.is_none());

        let custom = resolve_runtime_secrets(&db, &env_no_pass, now_iso, &mut fill)
            .await
            .unwrap();
        assert_eq!(custom.password_source, AdminPasswordSource::Custom);
        assert_eq!(custom.admin_password, "__custom_hash__");
        assert!(custom
            .admin_password_hash
            .as_deref()
            .unwrap()
            .starts_with("pbkdf2$100000$"));
        assert!(verify_admin_password_input("NewStrongPass#2026", &custom));
        assert!(!verify_admin_password_input("__custom_hash__", &custom));
        assert!(!verify_admin_password_input("wrong-password", &custom));

        // Env lock overrides custom
        let env_locked = RuntimeEnvConfig {
            admin_password: "EnvLockedPassword!".to_string(),
            ..Default::default()
        };
        let env_secrets = resolve_runtime_secrets(&db, &env_locked, now_iso, &mut fill)
            .await
            .unwrap();
        assert_eq!(env_secrets.password_source, AdminPasswordSource::Env);
        assert!(verify_admin_password_input(
            "EnvLockedPassword!",
            &env_secrets
        ));
        assert!(!verify_admin_password_input(
            "NewStrongPass#2026",
            &env_secrets
        ));
        assert!(
            update_custom_admin_password(&db, &env_locked, "AnotherPass#2026", now_iso, &mut fill)
                .await
                .is_err()
        );
    });
}

#[test]
fn tracks_touches_lists_and_revokes_admin_sessions_and_rate_limits() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let now_ms = 1_765_000_000_000i64;
        let now_iso = epoch_ms_to_iso(now_ms);
        ensure_schema(&db, &now_iso).await.unwrap();

        let rec1 = create_admin_session_record(
            &db,
            CreateAdminSessionInput {
                session_id: "adm_s1",
                raw_token: "tok_raw_1",
                auth_method: AdminAuthMethod::Password,
                user_email: None,
                ip_address: Some("203.0.113.10"),
                user_agent: Some("Mozilla/5.0 Chrome/130"),
                ttl_seconds: Some(3600),
                expires_at: None,
            },
            now_ms,
        )
        .await
        .unwrap();
        let rec2 = create_admin_session_record(
            &db,
            CreateAdminSessionInput {
                session_id: "adm_s2",
                raw_token: "tok_raw_2",
                auth_method: AdminAuthMethod::Google,
                user_email: Some("Admin@Example.com"),
                ip_address: Some("203.0.113.20"),
                user_agent: Some("Mozilla/5.0 Safari/18"),
                ttl_seconds: Some(3600),
                expires_at: None,
            },
            now_ms,
        )
        .await
        .unwrap();
        create_admin_session_record(
            &db,
            CreateAdminSessionInput {
                session_id: "adm_s3",
                raw_token: "tok_raw_3",
                auth_method: AdminAuthMethod::Password,
                user_email: None,
                ip_address: None,
                user_agent: None,
                ttl_seconds: Some(3600),
                expires_at: None,
            },
            now_ms,
        )
        .await
        .unwrap();

        let row = db
            .query_one(
                "SELECT session_token_hash FROM admin_sessions WHERE session_id = ?",
                &[DbValue::Text("adm_s1".to_string())],
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            row_opt_str(&row, "session_token_hash").as_deref(),
            Some(sha256_hex("tok_raw_1").as_str())
        );

        assert!(validate_tracked_admin_session(&db, "adm_s1", "tok_raw_1", now_ms)
            .await
            .unwrap());
        assert!(!validate_tracked_admin_session(&db, "adm_s1", "wrong", now_ms)
            .await
            .unwrap());

        // Touch throttle: false at +10s, true at +61s
        let (active10, touch10) =
            validate_tracked_admin_session_with_touch(&db, "adm_s2", "tok_raw_2", now_ms + 10_000)
                .await
                .unwrap();
        assert!(active10);
        assert!(!touch10);

        let (active61, touch61) =
            validate_tracked_admin_session_with_touch(&db, "adm_s2", "tok_raw_2", now_ms + 61_000)
                .await
                .unwrap();
        assert!(active61);
        assert!(touch61);

        touch_admin_session(&db, "adm_s2", &epoch_ms_to_iso(now_ms + 61_000))
            .await
            .unwrap();

        let active = list_active_admin_sessions(&db, Some("adm_s2"), &epoch_ms_to_iso(now_ms + 61_000))
            .await
            .unwrap();
        assert_eq!(active.len(), 3);
        let cur = active.iter().find(|s| s.session_id == "adm_s2").unwrap();
        assert!(cur.is_current);
        assert_eq!(cur.user_email.as_deref(), Some("admin@example.com"));

        assert!(revoke_admin_session_by_id(&db, rec1.id, &now_iso).await.unwrap());
        assert!(!validate_tracked_admin_session(&db, "adm_s1", "tok_raw_1", now_ms)
            .await
            .unwrap());

        let revoked_others = revoke_other_admin_sessions(&db, Some(&rec2.session_id), &now_iso)
            .await
            .unwrap();
        assert_eq!(revoked_others, 1);
        assert!(!validate_tracked_admin_session(&db, "adm_s3", "tok_raw_3", now_ms)
            .await
            .unwrap());
        assert!(validate_tracked_admin_session(&db, "adm_s2", "tok_raw_2", now_ms)
            .await
            .unwrap());

        assert!(revoke_admin_session_by_session_id(&db, "adm_s2", &now_iso)
            .await
            .unwrap());
        assert!(list_active_admin_sessions(&db, Some("adm_s2"), &now_iso)
            .await
            .unwrap()
            .is_empty());

        // Sliding-window login rate limits + consume_action_rate_limit
        let now_sec = now_ms / 1000;
        for _ in 0..8 {
            let (allowed, _) = check_login_rate_limit(&db, "198.51.100.1", now_sec, &now_iso)
                .await
                .unwrap();
            assert!(allowed);
            record_login_failure(&db, "198.51.100.1", now_sec, &now_iso)
                .await
                .unwrap();
        }
        let (blocked, retry_after) = check_login_rate_limit(&db, "198.51.100.1", now_sec, &now_iso)
            .await
            .unwrap();
        assert!(!blocked);
        assert!(retry_after > 0);
        clear_login_failures(&db, "198.51.100.1", &now_iso)
            .await
            .unwrap();
        let (after_clear, _) = check_login_rate_limit(&db, "198.51.100.1", now_sec, &now_iso)
            .await
            .unwrap();
        assert!(after_clear);

        for i in 0..3 {
            let (ok, _) = consume_action_rate_limit(&db, "act:1", 2, 60, now_sec, &now_iso)
                .await
                .unwrap();
            if i < 2 {
                assert!(ok);
            } else {
                assert!(!ok);
            }
        }

        // Settings & Google allowed emails helpers
        let mut rng = TestRng::new(42);
        let mut fill = |b: &mut [u8]| rng.fill(b);
        let env = RuntimeEnvConfig {
            google_client_id: "env-google.apps.googleusercontent.com".to_string(),
            admin_allowed_emails: "EnvAdmin@Example.com, ops@example.com".to_string(),
            ..Default::default()
        };
        let settings = get_settings(&db, &env, &now_iso, &mut fill).await.unwrap();
        assert_eq!(
            resolve_google_client_id(&settings, &env),
            "env-google.apps.googleusercontent.com"
        );
        assert_eq!(
            resolve_allowed_admin_emails(&settings, &env),
            vec![
                "envadmin@example.com".to_string(),
                "ops@example.com".to_string()
            ]
        );

        // Prune expired artifacts (> 7 days old)
        let old_ms = now_ms - 10 * 24 * 3600 * 1000;
        create_admin_session_record(
            &db,
            CreateAdminSessionInput {
                session_id: "adm_stale",
                raw_token: "tok_stale",
                auth_method: AdminAuthMethod::Password,
                user_email: None,
                ip_address: None,
                user_agent: None,
                ttl_seconds: Some(60),
                expires_at: Some(&epoch_ms_to_iso(old_ms)),
            },
            old_ms,
        )
        .await
        .unwrap();
        prune_expired_auth_artifacts(&db, now_ms).await.unwrap();
        let stale_row = db
            .query_one(
                "SELECT COUNT(*) AS cnt FROM admin_sessions WHERE session_id = 'adm_stale'",
                &[],
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(pay_core::db::row_i64(&stale_row, "cnt"), 0);
    });
}
