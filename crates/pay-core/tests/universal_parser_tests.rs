mod support;

use futures_lite::future::block_on;
use pay_core::db::{
    get_universal_parser_config, list_inbound_events, save_universal_parser_config,
    InboundEventFilters, RuntimeEnvConfig,
};
use pay_core::pipeline::{evaluate_notification_pipeline, ingest_universal_payload, NoopAiRefineHook};
use pay_core::types::{AiTestMode, IngestOutcomeStatus, UniversalDirection, UniversalParserConfig};
use pay_core::universal_parser::{
    adapt_input_source, compile_template_to_regex, parse_flexible_amount, parse_flexible_datetime,
    run_universal_parser_engine, sanitize_universal_parser_rule_input,
    universal_parser_presets_json, validate_safe_regex,
};
use serde_json::{json, Map, Value};
use support::{SqliteTestDb, TestRng};

#[test]
fn universal_parser_adapters_redos_template_builder_and_priority_fallback() {
    // 1. Input Source Adapters
    let android = adapt_input_source(
        &json!({
            "message": "APP: ACB ONE\nTITLE: Biến động số dư\nBIG: ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: AUTO1A2B3C\nTEXT: [not_text]"
        }),
        None,
        None,
    );
    assert_eq!(android.source, "android_notification");
    assert_eq!(android.sender, "ACB ONE");
    assert!(android.normalized_text.contains("+ 250,000"));

    let tg = adapt_input_source(
        &json!({
            "update_id": 99123,
            "message": {
                "message_id": 42,
                "date": 1796556420,
                "chat": { "id": -10012345, "title": "Payment Alerts" },
                "from": { "username": "pay_forward_bot" },
                "text": "BANK IN + 450.50 USD TX: TG_889900"
            }
        }),
        None,
        None,
    );
    assert_eq!(tg.source, "telegram");
    assert_eq!(tg.sender, "pay_forward_bot");
    assert_eq!(tg.external_event_id, "tg:-10012345:42");

    // 2. ReDoS guard parity
    assert!(!validate_safe_regex("(.+)+").safe);
    assert!(!validate_safe_regex("([0-9]+)*").safe);
    assert!(!validate_safe_regex(r"(\d+)\s+\1").safe);
    assert!(!validate_safe_regex(r"(?<=TK\s)\d+").safe);
    assert!(!validate_safe_regex(r"(?=TK)\d+").safe);
    assert!(!validate_safe_regex(".*a.*b.*c.*d.*e").safe);
    assert!(validate_safe_regex(
        r"ACB:\s*TK\s+(?P<account>\d+)\((?<currency>[A-Z]{3})\)\s*(?<amount>[+-]\s*[0-9.,]+)"
    )
    .safe);

    // 3. Template mode + ACB sample parsing
    let tpl = compile_template_to_regex(
        "ACB: TK {account}({currency}) {amount} luc {occurredAt}. So du {balance}. GD: {description}",
    )
    .expect("compile template");
    assert!(tpl.contains("(?<account>"));

    let tpl_map: Map<String, Value> = serde_json::from_value(json!({
        "name": "ACB Template Rule",
        "mode": "template",
        "template_pattern": "ACB: TK {account}({currency}) {amount} luc {occurredAt}. So du {balance}. GD: {description}",
        "sources": ["sms", "webhook"],
        "priority": 300
    }))
    .unwrap();
    let tpl_rule =
        sanitize_universal_parser_rule_input(&tpl_map, None, "owner_a", "2026-12-06T12:00:00Z")
            .expect("rule");

    let cfg = UniversalParserConfig {
        schema_version: 1,
        builtin_fallback_enabled: false,
        rules: vec![tpl_rule],
        saved_samples: vec![],
    };
    let prefixes = vec![
        "DH".to_string(),
        "ORD".to_string(),
        "PAY".to_string(),
        "AUTO".to_string(),
    ];
    let res = run_universal_parser_engine(
        &json!({
            "message": "ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: CONG TY CO PHAN CONG NGHE PHAN MEM MAU VIET CK, 990011223344-09001112223-AUTO1A2B3C"
        }),
        Some("sms"),
        None,
        Some("owner_a"),
        &cfg,
        None,
        &prefixes,
        &|| 0.0,
    );
    assert!(res.matched);
    assert!(res.validation.valid);
    assert_eq!(res.normalized.amount, Some(250000.0));
    assert_eq!(res.normalized.currency.as_deref(), Some("VND"));
    assert_eq!(res.normalized.direction, UniversalDirection::In);
    assert_eq!(res.normalized.account.as_deref(), Some("10203040"));
    assert_eq!(res.normalized.balance, Some(15250000.0));
    assert_eq!(
        res.normalized.occurred_at.as_deref(),
        Some("2026-12-03T09:15:00+07:00")
    );
    assert_eq!(res.order_id.as_deref(), Some("AUTO1A2B3C"));

    // 4. Priority fallback when high-priority rule fails validation
    let high_map: Map<String, Value> = serde_json::from_value(json!({
        "id": "rule_high",
        "name": "High Strict",
        "mode": "regex",
        "regex_pattern": r"PAY\s+(?<amount>[0-9.,]+)\s+(?<currency>[A-Z]{3})",
        "required_fields": ["amount", "transactionId"],
        "priority": 500
    }))
    .unwrap();
    let high_rule =
        sanitize_universal_parser_rule_input(&high_map, None, "u1", "2026-12-06T01:00:00Z")
            .unwrap();

    let low_map: Map<String, Value> = serde_json::from_value(json!({
        "id": "rule_low",
        "name": "Low Mapped",
        "mode": "regex",
        "regex_pattern": r"PAY\s+([0-9.,]+)\s+([A-Z]{3})\s+ND:([^\r\n]+)",
        "field_mappings": { "1": "amount", "2": "currency", "3": "description" },
        "priority": 100
    }))
    .unwrap();
    let low_rule =
        sanitize_universal_parser_rule_input(&low_map, None, "u1", "2026-12-06T01:00:00Z")
            .unwrap();

    let cfg2 = UniversalParserConfig {
        schema_version: 1,
        builtin_fallback_enabled: false,
        rules: vec![high_rule, low_rule],
        saved_samples: vec![],
    };
    let res2 = run_universal_parser_engine(
        &Value::String("PAY 125.50 USD ND: Invoice 99".to_string()),
        Some("telegram"),
        None,
        Some("u1"),
        &cfg2,
        None,
        &prefixes,
        &|| 0.0,
    );
    assert!(res2.matched);
    assert_eq!(
        res2.matched_rule.as_ref().map(|r| r.id.as_str()),
        Some("rule_low")
    );
    assert_eq!(res2.normalized.amount, Some(125.5));
    assert_eq!(res2.normalized.currency.as_deref(), Some("USD"));
    assert_eq!(res2.rule_traces.len(), 2);

    // Builder preset works cleanly
    let presets = universal_parser_presets_json();
    let builder_val = presets
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["mode"] == "builder")
        .unwrap()
        .as_object()
        .unwrap()
        .clone();
    let builder_rule =
        sanitize_universal_parser_rule_input(&builder_val, None, "u1", "2026-12-06T01:00:00Z")
            .unwrap();
    let cfg3 = UniversalParserConfig {
        schema_version: 1,
        builtin_fallback_enabled: false,
        rules: vec![builder_rule],
        saved_samples: vec![],
    };
    let res3 = run_universal_parser_engine(
        &Value::String(
            "TK: 99887766\nSố tiền: -125.000 VND\nSố dư: 875.000 VND\nMã GD: FT26330099\nNội dung: Rut ATM"
                .to_string(),
        ),
        Some("android_notification"),
        None,
        Some("u1"),
        &cfg3,
        None,
        &prefixes,
        &|| 0.0,
    );
    assert!(res3.matched);
    assert_eq!(res3.normalized.amount, Some(125000.0));
    assert_eq!(res3.normalized.direction, UniversalDirection::Out);

    assert_eq!(parse_flexible_amount(Some("+ 1.500.000 đ")).0, Some(1500000.0));
    assert_eq!(
        parse_flexible_datetime(Some("021226-18:30:45")).as_deref(),
        Some("2026-12-02T18:30:45+07:00")
    );
}

#[test]
fn universal_parser_db_and_pipeline_integration() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mut rng = TestRng::new(42);
        let env_cfg = RuntimeEnvConfig {
            admin_password: "test-admin-password".to_string(),
            session_secret: "test-session-secret".to_string(),
            ingest_secret: "pp_live_rust_ingest".to_string(),
            allow_local_webhooks: true,
            ..Default::default()
        };
        let now_ms: i64 = 1_796_563_200_000;
        let now_iso = "2026-12-06T12:00:00.000Z";

        let rule_map: Map<String, Value> = json!({
            "id": "rule_tg_rust",
            "name": "Telegram Pay",
            "mode": "template",
            "template_pattern": "TG PAY {amount} {currency} ID:{transactionId} ND:{description}",
            "sources": ["telegram"],
            "priority": 100,
            "direction_mode": "in",
            "required_fields": ["amount", "transactionId"]
        })
        .as_object()
        .unwrap()
        .clone();
        let rule =
            sanitize_universal_parser_rule_input(&rule_map, None, "default", now_iso).unwrap();

        let cfg = UniversalParserConfig {
            schema_version: 1,
            builtin_fallback_enabled: true,
            rules: vec![rule],
            saved_samples: vec![],
        };
        let saved = save_universal_parser_config(&db, &cfg, now_iso, now_ms)
            .await
            .expect("save_universal_parser_config");
        assert_eq!(saved.rules.len(), 1);
        let loaded = get_universal_parser_config(&db, now_iso, now_ms)
            .await
            .expect("get_universal_parser_config");
        assert_eq!(loaded.rules[0].id, "rule_tg_rust");

        // 1. Custom rule commit + dedupe via ingest_universal_payload
        let tg_payload = json!({
            "update_id": 8801,
            "message": {
                "message_id": 501,
                "chat": { "username": "PayBot" },
                "text": "TG PAY 185,000 VND ID:TX501 ND:DH8811 thanh toan"
            }
        });
        let raw = tg_payload.to_string();
        let r1 = ingest_universal_payload(
            &db,
            &env_cfg,
            &raw,
            &tg_payload,
            Some("telegram"),
            None,
            Some("default"),
            None,
            None,
            now_ms,
            &|| 0.0,
            &mut |b| rng.fill(b),
        )
        .await
        .expect("ingest tg");
        assert_eq!(r1.outcome.status, IngestOutcomeStatus::Processed);
        assert_eq!(r1.outcome.transaction.as_ref().unwrap().amount, 185_000);
        assert_eq!(
            r1.outcome.transaction.as_ref().unwrap().order_id.as_deref(),
            Some("DH8811")
        );

        let r2 = ingest_universal_payload(
            &db,
            &env_cfg,
            &raw,
            &tg_payload,
            Some("telegram"),
            None,
            Some("default"),
            None,
            None,
            now_ms + 500,
            &|| 0.0,
            &mut |b| rng.fill(b),
        )
        .await
        .expect("ingest tg dedupe");
        assert_eq!(r2.outcome.status, IngestOutcomeStatus::Duplicate);

        // 2. Both ACB samples via built-in fallback in ingest_universal_payload
        let acb_broken = "ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: CONG TY CO PHAN CONG NGHE PHAN MEM MAU VIET CK, 990011223344-09001112223-AUTO1A2B3C";
        let r_acb1 = ingest_universal_payload(
            &db,
            &env_cfg,
            acb_broken,
            &Value::String(acb_broken.to_string()),
            Some("android_notification"),
            Some("ACB"),
            Some("default"),
            None,
            None,
            now_ms + 1000,
            &|| 0.0,
            &mut |b| rng.fill(b),
        )
        .await
        .expect("ingest acb1");
        assert_eq!(r_acb1.outcome.status, IngestOutcomeStatus::Processed);
        assert_eq!(r_acb1.outcome.transaction.as_ref().unwrap().amount, 250_000);
        assert_eq!(
            r_acb1.outcome.transaction.as_ref().unwrap().order_id.as_deref(),
            Some("AUTO1A2B3C")
        );

        let acb_good = "ACB: TK 10203040(VND) + 250,000 luc 18:30 02/12/2026. So du 15,000,000. GD: AUTO9F8E7D6C5B GD 1122IBT9xYZ000AB 021226-18:30:45";
        let r_acb2 = ingest_universal_payload(
            &db,
            &env_cfg,
            acb_good,
            &Value::String(acb_good.to_string()),
            Some("sms"),
            Some("ACB"),
            Some("default"),
            None,
            None,
            now_ms + 2000,
            &|| 0.0,
            &mut |b| rng.fill(b),
        )
        .await
        .expect("ingest acb2");
        assert_eq!(r_acb2.outcome.status, IngestOutcomeStatus::Processed);
        assert_eq!(r_acb2.outcome.transaction.as_ref().unwrap().amount, 250_000);
        assert_eq!(
            r_acb2.outcome.transaction.as_ref().unwrap().order_id.as_deref(),
            Some("AUTO9F8E7D6C5B")
        );

        // 3. Invalid payload logs error_message in inbound_events and does not create transaction
        let no_fb = UniversalParserConfig {
            schema_version: 1,
            builtin_fallback_enabled: false,
            rules: vec![],
            saved_samples: vec![],
        };
        let bad = ingest_universal_payload(
            &db,
            &env_cfg,
            "not a tx",
            &Value::String("not a tx".to_string()),
            Some("telegram"),
            None,
            Some("default"),
            None,
            Some(&no_fb),
            now_ms + 3000,
            &|| 0.0,
            &mut |b| rng.fill(b),
        )
        .await
        .expect("ingest bad");
        assert_eq!(bad.outcome.status, IngestOutcomeStatus::Skipped);
        assert!(bad.outcome.transaction.is_none());

        let skipped_events = list_inbound_events(
            &db,
            InboundEventFilters {
                status: Some("skipped"),
                limit: Some(10),
                include_payload: true,
                channel: Some("telegram"),
            },
            now_iso,
        )
        .await
        .expect("list_inbound_events");
        assert!(!skipped_events.is_empty());
        assert!(skipped_events[0].error_message.is_some());
    });
}

#[test]
fn universal_parser_acb_preset_matches_with_and_without_dots() {
    let presets = universal_parser_presets_json();
    let acb_val = presets
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["bank_code"] == "ACB")
        .unwrap()
        .as_object()
        .unwrap()
        .clone();
    let acb_rule =
        sanitize_universal_parser_rule_input(&acb_val, None, "owner_acb", "2026-12-08T21:00:00Z")
            .unwrap();
    let cfg = UniversalParserConfig {
        schema_version: 1,
        builtin_fallback_enabled: false,
        rules: vec![acb_rule],
        saved_samples: vec![],
    };
    let prefixes = vec!["DH".to_string(), "ORD".to_string(), "PAY".to_string()];

    for payload in [
        "ACB: TK 26420041 ( VND ) + 360,000 luc 20:57 08/12/2026. So du 43,914,325. GD: GHI NO AUTO8B3A8C4886",
        "ACB: TK 26420041(VND) + 360,000 luc 20:57 08/12/2026. So du 43,914,325. GD: 160925989257 0377733251 AUTO8B3A8C4886 GD 6342BIDVELQ4BYZI 081226-20:57:27",
        "ACB: TK 26420041(VND) + 360,000 luc 20:57 08/12/2026 So du 43,914,325. GD: 160925989257 0377733251 AUTO8B3A8C4886 GD 6342BIDVELQ4BYZI 081226-20:57:27",
        "ACB: TK 26420041(VND) + 360,000 luc 20:57 08/12/2026 So du 43,914,325 GD: 160925989257 0377733251 AUTO8B3A8C4886 GD 6342BIDVELQ4BYZI 081226-20:57:27",
    ] {
        let res = run_universal_parser_engine(
            &Value::String(payload.to_string()),
            Some("android_notification"),
            None,
            Some("owner_acb"),
            &cfg,
            None,
            &prefixes,
            &|| 0.0,
        );
        assert!(res.matched, "preset should match: {payload}");
        assert_eq!(res.normalized.amount, Some(360000.0));
        assert_eq!(res.normalized.balance, Some(43914325.0));
        assert_eq!(res.normalized.direction, UniversalDirection::In);
        assert_eq!(res.normalized.account.as_deref(), Some("26420041"));
        assert_eq!(res.order_id.as_deref(), Some("AUTO8B3A8C4886"));
    }
}

#[test]
fn ios_shortcut_zero_width_redos_wildcard_pipeline_and_cross_account_dedupe() {
    // 1. iOS Shortcut adapter strips zero-width & normalizes source/ios_shortcut
    let env_ios = adapt_input_source(
        &json!({
            "title": "iPhone",
            "message": "TPBank:\u{200B} +250,000\u{FEFF} VND\u{202F}ND: DH9001 Ma GD: REF9001"
        }),
        None,
        None,
    );
    assert_eq!(env_ios.source, "ios_shortcut");
    assert!(env_ios.stripped_ios_noise);
    assert!(!env_ios.normalized_text.contains('\u{200B}'));
    assert!(!env_ios.normalized_text.contains('\u{FEFF}'));

    // Wildcard source "*" rule matches ios_shortcut
    let mut wild_map = Map::new();
    wild_map.insert("id".into(), json!("upr_wild_ios"));
    wild_map.insert("name".into(), json!("Wildcard iOS"));
    wild_map.insert("mode".into(), json!("regex"));
    wild_map.insert(
        "regex_pattern".into(),
        json!(r"TPBank:\s*\+(?<amount>[0-9,]+)\s*VND\s*ND:\s*(?<description>\S+)\s*Ma GD:\s*(?<transaction_id>[A-Z0-9]+)"),
    );
    wild_map.insert("sources".into(), json!(["*"]));
    let wild_rule =
        sanitize_universal_parser_rule_input(&wild_map, None, "default", "2026-12-10T00:00:00Z")
            .unwrap();
    let wild_cfg = UniversalParserConfig {
        schema_version: 1,
        builtin_fallback_enabled: false,
        rules: vec![wild_rule],
        saved_samples: vec![],
    };
    let wild_res = run_universal_parser_engine(
        &Value::String(env_ios.raw_message.clone()),
        Some(&env_ios.source),
        None,
        Some("default"),
        &wild_cfg,
        None,
        &["DH".to_string()],
        &|| 0.0,
    );
    assert!(wild_res.matched);
    assert_eq!(wild_res.normalized.amount, Some(250_000.0));

    // 2. F-001 ReDoS / lookaround / backreference / length validation
    assert!(!validate_safe_regex("(a+)+").safe);
    assert!(!validate_safe_regex("(?=abc)123").safe);
    assert!(!validate_safe_regex(r"(a)\1").safe);

    // 3. 5-stage pipeline + F-004 cross-account reference_code dedupe isolation
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let env_cfg = RuntimeEnvConfig::default();
        let now_ms = 1_796_556_420_000i64;
        let mut rng = TestRng::new(0x55AA_1234u64);

        let eval = evaluate_notification_pipeline(
            &db,
            &env_cfg,
            &NoopAiRefineHook,
            &json!({
                "title": "iPhone",
                "message": "TPBank: +150,000 VND TK 00112233 ND: DH9100 Ref: FT9999001"
            }),
            None,
            None,
            None,
            Some("default"),
            None,
            None,
            None,
            None,
            AiTestMode::Auto,
            now_ms,
            &|| 0.0,
            &mut |b| rng.fill(b),
        )
        .await
        .expect("evaluate pipeline");
        assert_eq!(eval.stages.preprocessing.source, "ios_shortcut");
        assert!(!eval.stages.preprocessing.stripped_ios_noise);
        assert!(eval.ai_prompts.classifier_system.contains("iOS/iPhone"));
        assert!(eval.ai_prompts.rule_generator.contains("ios_shortcut"));

        // Commit TPB account 00112233 ref FT9999001 -> Processed
        let p1 = "TPBank: +150,000 VND TK 00112233 ND: DH9100 So GD: FT9999001";
        let r1 = ingest_universal_payload(
            &db,
            &env_cfg,
            p1,
            &Value::String(p1.to_string()),
            Some("ios_shortcut"),
            Some("TPBank"),
            Some("default"),
            None,
            None,
            now_ms,
            &|| 0.0,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert_eq!(r1.outcome.status, IngestOutcomeStatus::Processed);

        // Commit DIFFERENT account 99887766 same ref FT9999001 -> Processed (F-004 isolated!)
        let p2 = "TPBank: +150,000 VND TK 99887766 ND: DH9101 So GD: FT9999001";
        let r2 = ingest_universal_payload(
            &db,
            &env_cfg,
            p2,
            &Value::String(p2.to_string()),
            Some("sms"),
            Some("TPBank"),
            Some("default"),
            None,
            None,
            now_ms + 1000,
            &|| 0.0,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert_eq!(r2.outcome.status, IngestOutcomeStatus::Processed);

        // A masked receipt is equivalent only via one configured receiving account.
        pay_core::db::add_bank_account(
            &db, "TPB", "00112233", "DEMO", None, true,
            &pay_core::db::epoch_ms_to_iso(now_ms),
        ).await.unwrap();
        let p3 = "TPBank: +150,000 VND TK ****2233 ND: DH9100 So GD: FT9999001";
        let r3 = ingest_universal_payload(
            &db,
            &env_cfg,
            p3,
            &Value::String(p3.to_string()),
            Some("email"),
            Some("TPBank"),
            Some("default"),
            None,
            None,
            now_ms + 2000,
            &|| 0.0,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert_eq!(r3.outcome.status, IngestOutcomeStatus::Duplicate);
    });
}
