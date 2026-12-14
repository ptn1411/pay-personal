mod support;

use pay_core::ai_classifier::{
    apply_classified_payload, build_classifier_prompts, should_invoke_ai_fallback, DEFAULT_AI_MODEL,
};
use pay_core::catalog::{
    build_catalog_ai_prompts, catalog_mapping_preset, format_bill_code, inspect_catalog_payload,
    merge_catalog_items, normalize_catalog_payload, parse_catalog_price, parse_quick_menu_lines,
    read_by_dot_path, sanitize_dot_path, sanitize_receipt_logo_data_url, sanitize_receipt_style,
    CATALOG_MAPPING_PRESETS_LIST, RECEIPT_TEMPLATE_IDS,
};
use pay_core::db::{
    get_settings, mask_customer_name, redact_settings_for_client, update_settings, DbExecutor,
    RuntimeEnvConfig,
};
use pay_core::openai_compat::{
    build_upstream_http_error_message, extract_open_ai_text_and_json, mask_secret_preview,
    parse_openai_models_response, resolve_open_ai_endpoints, resolve_origin_bound_secret,
    resolve_submitted_ai_api_key,
};
use pay_core::parser::parse_bank_notification;
use pay_core::types::{
    BillSeqMode, CatalogFieldMapping, CatalogItem, CatalogMappingPreset, ParsedTransactionResult,
    ReceiptDividerSetting, ReceiptFontStyle, ReceiptHeaderAlign, ReceiptLogoShape,
    ReceiptStyleConfig, ReceiptTemplateId, SystemVersionSource, TransactionDirection,
    TransactionRecord,
};
use pay_core::version::{
    fallback_version_status, is_newer_semver, normalize_upstream_repo,
    parse_github_package_json_status, parse_github_release_status, parse_semver,
    sanitize_release_notes, sanitize_release_url, APP_VERSION, DEFAULT_UPSTREAM_REPO,
};
use pay_core::vn_speech::{
    amount_to_vietnamese_words, build_transaction_speech_text, build_transaction_tts_prompt,
    clean_text_for_speech, segment_vietnamese_chunks, segment_vietnamese_sentences,
    spoken_bank_name, spoken_order_code, SPOKEN_BANK_MAP,
};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};
use support::SqliteTestDb;

#[test]
fn catalog_presets_dot_path_price_normalization_and_bill_codes() {
    assert_eq!(CATALOG_MAPPING_PRESETS_LIST.len(), 6);
    assert_eq!(
        catalog_mapping_preset(CatalogMappingPreset::Shopify).price_path,
        "variants.0.price"
    );
    assert_eq!(
        catalog_mapping_preset(CatalogMappingPreset::Airtable).items_path,
        "records"
    );

    assert_eq!(parse_catalog_price(Some(&json!("35000.00")), 1.0), 35_000);
    assert_eq!(parse_catalog_price(Some(&json!("125.000 đ")), 1.0), 125_000);
    assert_eq!(parse_catalog_price(Some(&json!("1,500,000")), 1.0), 1_500_000);
    assert_eq!(parse_catalog_price(Some(&json!("29.5")), 1000.0), 29_500);

    let normalized = normalize_catalog_payload(
        &json!({
            "products": [
                { "title": "Cà phê muối", "regular_price": "35000.00", "sku": "CF01", "category": "Đồ uống" },
                { "ten_mon": "Trà đào cam sả", "gia": "40.000 đ", "ma": "TD02" },
                { "title": "   " }
            ]
        }),
        None,
    );
    assert_eq!(normalized.len(), 2);
    assert_eq!(normalized[0].name, "Cà phê muối");
    assert_eq!(normalized[0].price, 35_000);
    assert_eq!(normalized[0].sku.as_deref(), Some("CF01"));
    assert_eq!(normalized[1].name, "Trà đào cam sả");
    assert_eq!(normalized[1].price, 40_000);
    assert_eq!(normalized[1].sku.as_deref(), Some("TD02"));

    // 400-item cap
    let many: Vec<Value> = (1..=450)
        .map(|i| json!({ "name": format!("Item {i}"), "price": i * 1000 }))
        .collect();
    assert_eq!(normalize_catalog_payload(&Value::Array(many), None).len(), 400);

    // Quick menu lines & 300-item cap
    let quick = parse_quick_menu_lines(
        "Cà phê sữa đá - 29k\nCombo cắt gội | 150.000\nDịch vụ VIP: 1.5tr",
    );
    assert_eq!(quick.len(), 3);
    assert_eq!(quick[0].name, "Cà phê sữa đá");
    assert_eq!(quick[0].price, 29_000);
    assert_eq!(quick[1].name, "Combo cắt gội");
    assert_eq!(quick[1].price, 150_000);
    assert_eq!(quick[2].name, "Dịch vụ VIP");
    assert_eq!(quick[2].price, 1_500_000);

    let many_lines = (1..=350)
        .map(|i| format!("Mon {i} - {}k", i))
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(parse_quick_menu_lines(&many_lines).len(), 300);

    // Prototype pollution & dot-path guards
    assert_eq!(sanitize_dot_path(Some("__proto__.polluted")), "");
    assert_eq!(sanitize_dot_path(Some("constructor.prototype.x")), "");
    assert_eq!(sanitize_dot_path(Some("variants[0].price")), "variants.0.price");

    let obj = json!({ "nested": { "label": "OK" } });
    assert_eq!(read_by_dot_path(&obj, "nested.label"), Some(&json!("OK")));
    assert_eq!(read_by_dot_path(&obj, "__proto__"), None);
    assert_eq!(read_by_dot_path(&obj, "toString"), None);

    // Shopify inspection
    let shopify_payload = json!({
        "products": [{
            "id": 101,
            "title": "Áo thun Cotton",
            "product_type": "Thời trang",
            "variants": [{ "price": "199000.00", "sku": "AT-01" }]
        }]
    });
    let shopify_cfg = catalog_mapping_preset(CatalogMappingPreset::Shopify);
    let report = inspect_catalog_payload(&shopify_payload, Some(&shopify_cfg));
    assert!(report.detected_array_paths.contains(&"products".to_string()));
    assert!(report.sample_keys.contains(&"variants.0.price".to_string()));
    assert_eq!(report.count, 1);
    assert_eq!(report.items[0].price, 199_000);
    assert_eq!(report.items[0].sku.as_deref(), Some("AT-01"));
    assert_eq!(report.items[0].category.as_deref(), Some("Thời trang"));

    // Custom Airtable Vietnamese mapping with multiplier=1000
    let airtable = json!({
        "records": [
            { "id": "rec1", "fields": { "Tên món": "Bạc xỉu", "Giá": 32, "ĐVT": "Ly" } },
            { "id": "rec2", "fields": { "Tên món": "Cà phê muối", "Giá": "29.5", "ĐVT": "Ly" } }
        ]
    });
    let custom_cfg = CatalogFieldMapping {
        preset: CatalogMappingPreset::Custom,
        items_path: "records".to_string(),
        name_path: "fields.Tên món".to_string(),
        price_path: "fields.Giá".to_string(),
        sku_path: String::new(),
        category_path: String::new(),
        unit_path: "fields.ĐVT".to_string(),
        price_multiplier: 1000.0,
    };
    let custom_items = normalize_catalog_payload(&airtable, Some(&custom_cfg));
    assert_eq!(custom_items.len(), 2);
    assert_eq!(custom_items[0].price, 32_000);
    assert_eq!(custom_items[1].price, 29_500);
    assert_eq!(custom_items[1].unit.as_deref(), Some("Ly"));

    // Bill codes
    let mut seed: u32 = 12345;
    let mut rng = |buf: &mut [u8]| {
        for b in buf.iter_mut() {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            *b = (seed >> 24) as u8;
        }
    };
    assert_eq!(
        format_bill_code("cafe", BillSeqMode::Counter, 7, 0, &mut rng),
        "CAFE0007"
    );
    // 2026-12-04T05:00:00Z -> 12:00 UTC+7 -> 0412
    let dec4_ms = 1_796_360_400_000_i64;
    let date_code = format_bill_code("hd", BillSeqMode::DateRandom, 1, dec4_ms, &mut rng);
    assert!(date_code.starts_with("HD0412") && date_code.len() == 9);
    let rand_code = format_bill_code("bill", BillSeqMode::Random, 1, dec4_ms, &mut rng);
    assert!(rand_code.starts_with("BILL") && rand_code.len() == 9);

    // Prompts & merge
    let prompts = build_catalog_ai_prompts("https://pay.shop.vn/");
    assert_eq!(prompts.len(), 3);
    assert!(prompts[1]
        .script
        .as_deref()
        .unwrap_or("")
        .contains("ContentService.MimeType.JSON"));
    assert!(prompts[2].prompt.contains("https://pay.shop.vn/api/mcp"));

    let merged = merge_catalog_items(
        &[CatalogItem {
            id: "1".to_string(),
            name: "Nước suối".to_string(),
            price: 10_000,
            sku: None,
            category: None,
            unit: None,
        }],
        &[
            CatalogItem {
                id: "2".to_string(),
                name: "nước suối".to_string(),
                price: 10_000,
                sku: None,
                category: None,
                unit: None,
            },
            CatalogItem {
                id: "3".to_string(),
                name: "Bánh ngọt".to_string(),
                price: 25_000,
                sku: None,
                category: None,
                unit: None,
            },
        ],
    );
    assert_eq!(merged.len(), 2);
}

#[test]
fn receipt_templates_style_sanitization_and_logo_data_url_security() {
    assert_eq!(RECEIPT_TEMPLATE_IDS.len(), 10);
    let uniq: HashSet<String> = RECEIPT_TEMPLATE_IDS
        .iter()
        .map(|id| serde_json::to_string(id).unwrap())
        .collect();
    assert_eq!(uniq.len(), 10);

    let clean = sanitize_receipt_style(&json!({
        "template": "luxury_frame",
        "accent_color": "#7C2D12",
        "font_style": "serif",
        "header_align": "left",
        "divider_style": "ornament",
        "show_logo": true,
        "logo_shape": "circle",
        "logo_size": 200,
        "custom_tagline": "  Tiệm bánh thủ công  ",
        "stamp_label": "đã thanh toán"
    }));
    assert_eq!(
        clean,
        ReceiptStyleConfig {
            template: ReceiptTemplateId::LuxuryFrame,
            accent_color: "#7c2d12".to_string(),
            font_style: ReceiptFontStyle::Serif,
            header_align: ReceiptHeaderAlign::Left,
            divider_style: ReceiptDividerSetting::Ornament,
            show_logo: true,
            logo_shape: ReceiptLogoShape::Circle,
            logo_size: 96,
            custom_tagline: "Tiệm bánh thủ công".to_string(),
            stamp_label: "ĐÃ THANH TOÁN".to_string(),
        }
    );

    assert_eq!(
        sanitize_receipt_style(&json!({ "template": "unknown", "accent_color": "red" })),
        ReceiptStyleConfig::default()
    );

    let valid_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    assert_eq!(sanitize_receipt_logo_data_url(Some(valid_png)), valid_png);
    assert_eq!(
        sanitize_receipt_logo_data_url(Some("javascript:alert(1)")),
        ""
    );
    assert_eq!(
        sanitize_receipt_logo_data_url(Some(
            "data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4="
        )),
        ""
    );
    assert_eq!(
        sanitize_receipt_logo_data_url(Some("data:text/html;base64,PGgxPmg8L2gxPg==")),
        ""
    );
}

#[test]
fn vietnamese_speech_amounts_banks_prompts_and_segmentation() {
    assert_eq!(SPOKEN_BANK_MAP.len(), 27);
    assert_eq!(amount_to_vietnamese_words(0), "không đồng");
    assert_eq!(amount_to_vietnamese_words(5), "năm đồng");
    assert_eq!(amount_to_vietnamese_words(15), "mười lăm đồng");
    assert_eq!(amount_to_vietnamese_words(21), "hai mươi mốt đồng");
    assert_eq!(amount_to_vietnamese_words(25), "hai mươi lăm đồng");
    assert_eq!(amount_to_vietnamese_words(105), "một trăm linh năm đồng");
    assert_eq!(
        amount_to_vietnamese_words(284_416),
        "hai trăm tám mươi bốn nghìn bốn trăm mười sáu đồng"
    );
    assert_eq!(amount_to_vietnamese_words(1_000_000), "một triệu đồng");
    assert_eq!(
        amount_to_vietnamese_words(1_015_000),
        "một triệu không trăm mười lăm nghìn đồng"
    );
    assert_eq!(amount_to_vietnamese_words(1_000_000_000), "một tỷ đồng");
    assert_eq!(
        amount_to_vietnamese_words(1_000_005_000),
        "một tỷ không trăm linh năm nghìn đồng"
    );
    assert_eq!(
        amount_to_vietnamese_words(-50_000),
        "âm năm mươi nghìn đồng"
    );

    assert_eq!(spoken_bank_name("acb"), "A Cê Bê");
    assert_eq!(spoken_order_code("DH-1024"), "D H 1 0 2 4");

    let mk_tx = |amount, transaction_type, bank_name: &str, order_id: Option<&str>| TransactionRecord {
        id: 1,
        order_id: order_id.map(ToString::to_string),
        reference_code: None,
        amount,
        bank_code: "TPB".to_string(),
        bank_name: bank_name.to_string(),
        account_number: None,
        sender_name: None,
        transaction_type,
        transaction_date: "2026-12-06T00:00:00Z".to_string(),
        description: None,
        balance_after: None,
        source: "webhook".to_string(),
        webhook_status: "none".to_string(),
        raw_data: None,
        created_at: "2026-12-06T00:00:00Z".to_string(),
        tags: None,
        exclude_from_report: false,
        deliveries: None,
    };

    assert_eq!(
        build_transaction_speech_text(
            &mk_tx(250_000, TransactionDirection::Credit, "MoMo", Some("DH1024")),
            true,
            true
        ),
        "Đã nhận hai trăm năm mươi nghìn đồng vào MoMo, mã đơn DH1024"
    );
    assert_eq!(
        build_transaction_speech_text(
            &mk_tx(120_000, TransactionDirection::Debit, "TPBank", None),
            true,
            true
        ),
        "Đã chi một trăm hai mươi nghìn đồng từ TPBank"
    );
    assert_eq!(
        build_transaction_speech_text(
            &mk_tx(500_000, TransactionDirection::Credit, "ACB", Some("ORD99")),
            false,
            false
        ),
        "Đã nhận năm trăm nghìn đồng"
    );
    assert_eq!(
        build_transaction_tts_prompt(
            &mk_tx(284_416, TransactionDirection::Credit, "ACB", Some("DH1024")),
            true,
            true
        ),
        "Đã nhận hai trăm tám mươi bốn nghìn bốn trăm mười sáu đồng vào A Cê Bê, mã đơn D H 1 0 2 4"
    );

    assert_eq!(
        clean_text_for_speech("<p>Xin   chào <strong>bạn</strong>!</p><script>alert(1)</script>"),
        "Xin chào bạn!"
    );

    let text = "Đã nhận hai trăm nghìn đồng vào Vietcombank. Giao dịch mã đơn DH1024 đã hoàn tất! Cảm ơn quý khách.";
    let sentences = segment_vietnamese_sentences(text, 200);
    assert_eq!(
        sentences,
        vec![
            "Đã nhận hai trăm nghìn đồng vào Vietcombank.",
            "Giao dịch mã đơn DH1024 đã hoàn tất!",
            "Cảm ơn quý khách."
        ]
    );

    let long_sentence = "Đơn hàng gồm rất nhiều sản phẩm, bao gồm trà sữa trân châu đường đen, cà phê muối, bánh mì thịt nướng đặc biệt, và nước ép cam tươi nguyên chất.";
    let split = segment_vietnamese_sentences(long_sentence, 60);
    assert!(split.len() >= 3);
    for part in &split {
        assert!(part.chars().count() <= 60);
    }
    assert_eq!(split.join(" "), long_sentence);

    let coalesced = segment_vietnamese_chunks(text, 85);
    assert_eq!(coalesced.len(), 2);
    assert!(coalesced[0].chars().count() <= 85);
}

#[test]
fn version_semver_upstream_repo_and_release_sanitization() {
    let pkg_raw = include_str!("../../../package.json");
    let pkg: Value = serde_json::from_str(pkg_raw).expect("valid package.json");
    assert_eq!(pkg["version"].as_str(), Some(APP_VERSION));
    assert!(is_newer_semver("1.6.0", APP_VERSION));
    assert!(!is_newer_semver(APP_VERSION, &format!("v{APP_VERSION}")));

    assert!(parse_semver("v1.3.7-rc.1+build42").is_some());
    assert!(is_newer_semver("1.2.0", "v1.3.0"));
    assert!(is_newer_semver("1.2.0", "1.10.0"));
    assert!(!is_newer_semver("1.2.0", "1.2.0"));
    assert!(!is_newer_semver("1.2.0", "1.1.9"));
    assert!(!is_newer_semver("1.2.0", "1.3.0-rc.1"));
    assert!(!is_newer_semver("1.2.0", "nightly"));
    assert!(is_newer_semver("1.3.0-rc.1", "1.3.0"));

    assert_eq!(
        normalize_upstream_repo(Some("evil.com/../../x")),
        DEFAULT_UPSTREAM_REPO
    );
    assert_eq!(
        normalize_upstream_repo(Some("myuser/my-fork")),
        "myuser/my-fork"
    );

    assert_eq!(
        sanitize_release_url(Some("https://evil.example/phish"), DEFAULT_UPSTREAM_REPO),
        "https://github.com/ptn1411/pay-personal/releases"
    );
    assert_eq!(
        sanitize_release_url(
            Some("https://github.com/ptn1411/pay-personal/releases/tag/v1.5.0"),
            DEFAULT_UPSTREAM_REPO
        ),
        "https://github.com/ptn1411/pay-personal/releases/tag/v1.5.0"
    );

    let long_notes = "a".repeat(2500);
    let capped = sanitize_release_notes(Some(&long_notes)).unwrap();
    assert_eq!(capped.len(), 2000);
    assert!(capped.ends_with("..."));

    let current = parse_semver(APP_VERSION).expect("valid app version");
    let next_version = format!("{}.{}.{}", current.major, current.minor, current.patch + 1);
    let rel_status = parse_github_release_status(
        &json!({
            "tag_name": format!("v{next_version}"),
            "name": format!("Pay Personal v{next_version}"),
            "body": "### Mới\n- Web Push",
            "html_url": "https://evil.example/phish",
            "draft": false,
            "prerelease": false,
            "published_at": "2026-12-05T10:00:00Z"
        }),
        DEFAULT_UPSTREAM_REPO,
        "2026-12-06T00:00:00Z",
    )
    .unwrap();
    assert_eq!(rel_status.latest_version, next_version);
    assert!(rel_status.update_available);
    assert_eq!(rel_status.source, SystemVersionSource::GithubRelease);
    assert_eq!(
        rel_status.release_url,
        "https://github.com/ptn1411/pay-personal/releases"
    );

    // Draft/prerelease ignored
    assert!(parse_github_release_status(
        &json!({ "tag_name": "v1.7.0-rc.1", "prerelease": true }),
        DEFAULT_UPSTREAM_REPO,
        "2026-12-06T00:00:00Z"
    )
    .is_none());

    let pkg_status = parse_github_package_json_status(
        &json!({ "version": next_version }),
        DEFAULT_UPSTREAM_REPO,
        "2026-12-06T00:00:00Z",
    )
    .unwrap();
    assert_eq!(pkg_status.source, SystemVersionSource::GithubPackageJson);
    assert!(pkg_status.update_available);

    let fb = fallback_version_status(DEFAULT_UPSTREAM_REPO, "2026-12-06T00:00:00Z", "HTTP 403");
    assert_eq!(fb.source, SystemVersionSource::Fallback);
    assert!(!fb.update_available);
    assert_eq!(fb.check_error.as_deref(), Some("HTTP 403"));
}

#[test]
fn vn_compliance_customer_masking_and_settings_redaction() {
    assert_eq!(mask_customer_name(None), None);
    assert_eq!(mask_customer_name(Some("")), None);
    assert_eq!(mask_customer_name(Some("   ")), None);
    assert_eq!(mask_customer_name(Some("An")).as_deref(), Some("A*"));
    assert_eq!(mask_customer_name(Some("Minh")).as_deref(), Some("M***"));
    assert_eq!(
        mask_customer_name(Some("Anh Minh")).as_deref(),
        Some("A*** Minh")
    );
    assert_eq!(
        mask_customer_name(Some("Nguyễn Văn An")).as_deref(),
        Some("Nguyễn *** An")
    );
    assert_eq!(
        mask_customer_name(Some("Phạm Thị Thu Hà")).as_deref(),
        Some("Phạm *** Hà")
    );

    futures_lite::future::block_on(async {
        let db = SqliteTestDb::new_migrated();
        let env = RuntimeEnvConfig::default();
        let mut seed: u8 = 7;
        let mut rng = |buf: &mut [u8]| {
            for b in buf.iter_mut() {
                seed = seed.wrapping_add(17);
                *b = seed;
            }
        };
        let patch: Map<String, Value> = serde_json::from_value(json!({
            "shop_name": "Tiệm Trà Mộc",
            "shop_tax_id": "0312345678",
            "ai_provider": "openai_compatible",
            "ai_custom_base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
            "ai_custom_api_key": "AIzaSyRealSecret987654",
            "ai_custom_text_model": "gemini-2.5-flash"
        }))
        .unwrap();
        let saved = update_settings(&db, &patch, &env, "2026-12-06T00:00:00Z", &mut rng)
            .await
            .expect("settings updated");
        let redacted = redact_settings_for_client(saved);
        assert_eq!(redacted.ai_custom_has_key, Some(true));
        assert_eq!(redacted.ai_custom_api_key, "AIz••••••••7654");
        let loaded = get_settings(&db, &env, "2026-12-06T00:00:00Z", &mut rng)
            .await
            .unwrap();
        assert_eq!(loaded.ai_custom_api_key, "AIzaSyRealSecret987654");
    });
}

#[test]
fn card_and_non_transaction_notices_do_not_need_ai() {
    let notices: Vec<Value> = serde_json::from_str(include_str!(
        "../../../test/fixtures/bank-notices.json"
    ))
    .unwrap();
    for notice in notices {
        let sender = notice["sender"].as_str().unwrap();
        let subject = notice["subject"].as_str().unwrap_or_default();
        let text = notice["text"].as_str().unwrap();
        let parsed = parse_bank_notification(sender, Some(subject), text, None);
        assert!(!should_invoke_ai_fallback(&parsed, subject, text), "{text}");
        let actual = serde_json::to_value(parsed).unwrap();
        for (field, expected) in notice["expected"].as_object().unwrap() {
            assert_eq!(&actual[field], expected, "{field}: {text}");
        }
    }
}

#[test]
fn ai_amount_shorthand_and_currency_cues() {
    let fallback = parse_bank_notification("Fixture", None, "Unknown", None);
    for text in ["500k", "1,5tr", "1.5TR", "2 triệu"] {
        assert!(should_invoke_ai_fallback(&fallback, "", text), "{text}");
    }
    for (amount, expected) in [
        (json!("500k"), 500_000),
        (json!("1,5tr"), 1_500_000),
        (json!(" 1.5 TR "), 1_500_000),
        (json!("2 triệu"), 2_000_000),
        (json!("2,5 nghìn"), 2_500),
        (json!("125000"), 125_000),
        (json!(125000), 125_000),
        (json!("-500k"), 0),
        (json!("1,5trabc"), 0),
        (json!("0tr"), 0),
        (json!("9999999999999k"), 0),
    ] {
        let data = json!({"is_transaction": true, "transaction_type": "credit", "amount": amount});
        let applied =
            apply_classified_payload(data.as_object().unwrap(), "Thông báo giao dịch", &[], &fallback)
                .unwrap();
        assert!(applied.used_ai);
        assert_eq!(applied.result.is_transaction, expected > 0, "{amount}");
        assert_eq!(applied.result.amount, expected, "{amount}");
    }
}

#[test]
fn openai_compat_endpoints_origin_bound_secrets_think_strip_and_classifier_gate() {
    assert_eq!(
        resolve_open_ai_endpoints("https://api.openai.com", false)
            .unwrap()
            .chat_completions_url,
        "https://api.openai.com/v1/chat/completions"
    );
    assert_eq!(
        resolve_open_ai_endpoints("https://api.openai.com/v1/", false)
            .unwrap()
            .chat_completions_url,
        "https://api.openai.com/v1/chat/completions"
    );
    assert_eq!(
        resolve_open_ai_endpoints("https://generativelanguage.googleapis.com/v1beta/openai", false)
            .unwrap()
            .chat_completions_url,
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
    );
    assert_eq!(
        resolve_open_ai_endpoints("https://openrouter.ai/api/v1", false)
            .unwrap()
            .models_url,
        "https://openrouter.ai/api/v1/models"
    );
    assert_eq!(
        resolve_open_ai_endpoints("https://proxy.myshop.vn/v1/chat/completions", false)
            .unwrap()
            .models_url,
        "https://proxy.myshop.vn/v1/models"
    );

    assert!(resolve_open_ai_endpoints("http://api.openai.com/v1", false).is_err());
    assert!(resolve_open_ai_endpoints("https://127.0.0.1/v1", false).is_err());
    assert!(resolve_open_ai_endpoints("https://169.254.169.254/v1", false).is_err());
    assert!(resolve_open_ai_endpoints("https://[::1]/v1", false).is_err());
    assert!(resolve_open_ai_endpoints("https://user:pass@api.openai.com/v1", false).is_err());

    // Origin-bound secret anti-exfiltration
    assert_eq!(mask_secret_preview("AIzaSyRealSecret987654"), "AIz••••••••7654");
    let same_origin_masked = resolve_submitted_ai_api_key(
        "https://generativelanguage.googleapis.com/v1beta/openai",
        "AIzaSyRealSecret987654",
        "https://generativelanguage.googleapis.com/v1beta/openai",
        Some("AIz••••••••7654"),
        false,
    )
    .unwrap();
    assert!(!same_origin_masked.0);
    assert_eq!(same_origin_masked.1, "AIzaSyRealSecret987654");

    assert!(resolve_origin_bound_secret(
        "https://generativelanguage.googleapis.com/v1beta/openai",
        "AIzaSyRealSecret987654",
        "https://attacker.example/v1",
        Some("AIz••••••••7654"),
        false,
        "API Key AI",
    )
    .is_err());

    assert!(resolve_origin_bound_secret(
        "https://generativelanguage.googleapis.com/v1beta/openai",
        "AIzaSyRealSecret987654",
        "https://attacker.example/v1",
        None,
        false,
        "API Key AI",
    )
    .is_err());

    // <think> stripping & fenced JSON extraction
    let (_txt, parsed_json) = extract_open_ai_text_and_json(&json!({
        "choices": [{
            "message": {
                "content": "<think>Kiểm tra ngữ cảnh ví đối tác</think>\n```json\n{\"is_transaction\":true,\"transaction_type\":\"credit\",\"amount\":185000,\"bank_code\":\"MOMO\",\"order_id\":\"DH2026\"}\n```"
            }
        }]
    }));
    let obj = parsed_json.expect("JSON extracted");
    assert_eq!(obj.get("amount"), Some(&json!(185000)));
    assert!(!_txt.contains("<think>"));

    // Gemini models/ stripping & 120 cap
    let models = parse_openai_models_response(
        &json!({
            "data": [
                { "id": "models/gemini-2.5-flash" },
                { "id": "models/gemini-2.5-pro" },
                { "id": "models/gemini-2.5-flash" }
            ]
        }),
        "generativelanguage.googleapis.com",
    );
    assert_eq!(models, vec!["gemini-2.5-flash", "gemini-2.5-pro"]);

    let many_models: Vec<Value> = (1..=150)
        .map(|i| json!({ "id": format!("model-{i}") }))
        .collect();
    assert_eq!(
        parse_openai_models_response(&json!({ "data": many_models }), "api.openai.com").len(),
        120
    );

    assert!(build_upstream_http_error_message(
        401,
        r#"{"error":{"message":"bad key sk-secret-999999"}}"#,
        Some("sk-secret-999999")
    )
    .contains("***"));

    // AI classifier anchor gate
    assert_eq!(DEFAULT_AI_MODEL, "@cf/meta/llama-3.2-3b-instruct");
    let ambiguous_text = "TPBank thông báo hạn mức chi tiêu thẻ của bạn là 130.000đ";
    let ambiguous_res = ParsedTransactionResult {
        is_transaction: true,
        bank_code: "TPB".to_string(),
        bank_name: "TPBank".to_string(),
        amount: 130_000,
        transaction_type: TransactionDirection::Credit,
        order_id: None,
        reference_code: None,
        account_number: None,
        sender_name: None,
        sender_account: None,
        sender_bank: None,
        transaction_date: None,
        balance_after: None,
        description: Some(ambiguous_text.to_string()),
        raw_fields: BTreeMap::new(),
    };
    assert!(should_invoke_ai_fallback(&ambiguous_res, "", ambiguous_text));

    let acb_text = "ACB: TK 10203040 +425.000 VND ND: DH7788";
    let acb_parsed = parse_bank_notification("ACB", None, acb_text, None);
    assert!(!should_invoke_ai_fallback(&acb_parsed, "", acb_text));

    let momo_text = "MoMo: Bạn vừa nhận được 200.000đ từ NGUYEN VAN A";
    let momo_parsed = parse_bank_notification("MoMo", None, momo_text, None);
    assert!(!should_invoke_ai_fallback(&momo_parsed, "", momo_text));

    let (sys_p, usr_p) = build_classifier_prompts("ShopeePay", "Thông báo", "Hoàn tất 185k DH2026");
    assert!(sys_p.contains("Vietnamese banking"));
    assert!(usr_p.contains("ShopeePay"));

    let fallback = parse_bank_notification("ShopeePay", None, "Ví báo thu hộ 185k DH2026", None);
    let applied = apply_classified_payload(
        &obj,
        "Ví đối tác báo hoàn tất thu hộ 185k cho đơn DH2026",
        &["DH".to_string()],
        &fallback,
    )
    .unwrap();
    assert!(applied.used_ai);
    assert!(applied.result.is_transaction);
    assert_eq!(applied.result.amount, 185_000);
    assert_eq!(applied.result.order_id.as_deref(), Some("DH2026"));

    // Legacy catalog_preset_items without id, with formatted VND strings or field aliases
    futures_lite::future::block_on(async {
        let db = SqliteTestDb::new_migrated();
        let env = RuntimeEnvConfig::default();
        let now = "2026-12-06T00:00:00.000Z";
        let mut rng = |buf: &mut [u8]| {
            for (i, b) in buf.iter_mut().enumerate() {
                *b = (i as u8).wrapping_add(7);
            }
        };
        let legacy_json = json!([
            { "ten_mon": "Bạc xỉu", "gia_ban": "35.000 đ", "ma": "BX01" },
            { "name": "Trà tắc", "price": "15000.00" }
        ])
        .to_string();
        db.execute(
            "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('catalog_preset_items', ?, ?)",
            &[
                pay_core::db::DbValue::Text(legacy_json),
                pay_core::db::DbValue::Text(now.to_string()),
            ],
        )
        .await
        .unwrap();
        let loaded = get_settings(&db, &env, now, &mut rng).await.unwrap();
        assert_eq!(loaded.catalog_preset_items.len(), 2);
        assert_eq!(loaded.catalog_preset_items[0].name, "Bạc xỉu");
        assert_eq!(loaded.catalog_preset_items[0].price, 35_000);
        assert_eq!(loaded.catalog_preset_items[0].sku.as_deref(), Some("BX01"));
        assert!(!loaded.catalog_preset_items[0].id.is_empty());

        let mut patch = Map::new();
        patch.insert(
            "catalog_preset_items".to_string(),
            json!([{ "title": "Combo sáng", "gia": "55.000 đ" }]),
        );
        let updated = update_settings(&db, &patch, &env, now, &mut rng).await.unwrap();
        assert_eq!(updated.catalog_preset_items.len(), 1);
        assert_eq!(updated.catalog_preset_items[0].name, "Combo sáng");
        assert_eq!(updated.catalog_preset_items[0].price, 55_000);
    });
}
