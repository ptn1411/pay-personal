use pay_core::banks::{find_bank, VIETQR_BANKS};
use pay_core::deeplinks::{
    build_android_intent_uri, build_ios_launch_uri, find_bank_deeplink, get_ordered_bank_deeplinks,
    BANK_APP_DEEPLINKS,
};
use pay_core::halftone::{
    build_default_halftone_art_grid, clamp_dark_rgb, dither_rgba_to_halftone,
    is_protected_qr_module, pack_dark_bits, pack_rgb_grid, unpack_dark_bits, unpack_rgb_grid,
    CANONICAL_HALFTONE_GRID_W,
};
use pay_core::qr_png::{render_vietqr_png, render_vietqr_svg, RenderVietQrPngOptions};
use pay_core::types::{HalftoneDitherMethod, QrStudioTemplate};
use pay_core::vietqr::{
    build_vietqr_image_url, crc16, generate_vietqr_payload, get_smart_vnd_suggestions,
    normalize_account_number, VietQrPayloadParams,
};

#[test]
fn vietqr_banks_catalog_and_emvco_payloads() {
    assert_eq!(VIETQR_BANKS.len(), 40);
    assert_eq!(find_bank(Some("TPB")).unwrap().bin, "970423");
    assert_eq!(find_bank(Some("Vietcombank")).unwrap().code, "VCB");
    assert_eq!(find_bank(Some("970416")).unwrap().code, "ACB");
    assert_eq!(find_bank(Some("Cake by VPBank")).unwrap().code, "CAKE");

    let dynamic_qr = generate_vietqr_payload(VietQrPayloadParams {
        bin: "970423",
        account_number: "1234567890",
        amount: Some(150_000.0),
        add_info: Some("DH1024"),
        service_code: None,
    })
    .unwrap();
    assert!(dynamic_qr.starts_with("000201010212"));
    assert!(dynamic_qr.contains("A000000727"));
    assert!(dynamic_qr.contains("1234567890"));
    assert!(dynamic_qr.contains("5406150000"));
    assert!(dynamic_qr.contains("0806DH1024"));
    let body_without_crc = &dynamic_qr[..dynamic_qr.len() - 4];
    assert_eq!(&dynamic_qr[dynamic_qr.len() - 4..], crc16(body_without_crc));

    let static_qr = generate_vietqr_payload(VietQrPayloadParams {
        bin: "970416",
        account_number: "10203040",
        amount: None,
        add_info: None,
        service_code: None,
    })
    .unwrap();
    assert!(static_qr.starts_with("000201010211"));

    let img_url = build_vietqr_image_url(
        "ACB",
        "10203040",
        Some("NGUYEN VAN A"),
        Some(50_000.0),
        Some("DH999"),
        None,
    );
    assert!(img_url.contains("https://img.vietqr.io/image/ACB-10203040-compact2.png"));
    assert!(img_url.contains("amount=50000"));
    assert!(img_url.contains("addInfo=DH999"));

    assert_eq!(
        get_smart_vnd_suggestions(35.0),
        vec![35_000, 350_000, 3_500_000, 35_000_000]
    );
    assert_eq!(
        get_smart_vnd_suggestions(125.0),
        vec![125_000, 1_250_000, 12_500_000, 125_000_000]
    );
    assert_eq!(
        get_smart_vnd_suggestions(5.0),
        vec![5_000, 50_000, 500_000, 5_000_000]
    );
    assert_eq!(get_smart_vnd_suggestions(0.0), Vec::<i64>::new());
    assert_eq!(get_smart_vnd_suggestions(150_000.0), Vec::<i64>::new());

    assert_eq!(
        normalize_account_number(Some(" 6923\u{00A0}8686-888. ")),
        "69238686888"
    );
    assert_eq!(
        normalize_account_number(Some("**** 8686 888")),
        "****8686888"
    );
    assert_eq!(normalize_account_number(None), "");

    let spaced = generate_vietqr_payload(VietQrPayloadParams {
        bin: "970423",
        account_number: "6923 8686 888",
        amount: Some(10_000.0),
        add_info: Some("TEST"),
        service_code: None,
    })
    .unwrap();
    let clean = generate_vietqr_payload(VietQrPayloadParams {
        bin: "970423",
        account_number: "69238686888",
        amount: Some(10_000.0),
        add_info: Some("TEST"),
        service_code: None,
    })
    .unwrap();
    assert_eq!(spaced, clean);
}

#[test]
fn deeplinks_and_halftone_invariants() {
    assert_eq!(BANK_APP_DEEPLINKS.len(), 35);
    let mb = find_bank_deeplink(Some("mb")).unwrap();
    assert!(mb.autofill);
    assert_eq!(build_ios_launch_uri(mb), Some("mbbank://"));
    assert!(
        build_android_intent_uri(mb, "https://pay.example.com/pay/abc123")
            .contains("package=com.mbmobile;S.browser_fallback_url=")
    );

    let ordered = get_ordered_bank_deeplinks(&[Some("timo"), Some("VCB")]);
    assert_eq!(ordered[0].app_id, "timo");
    assert_eq!(ordered[1].app_id, "vcb");
    assert_eq!(ordered.len(), BANK_APP_DEEPLINKS.len());

    let bright_clamped = clamp_dark_rgb([240, 230, 120]);
    let y = 0.299 * (bright_clamped[0] as f64)
        + 0.587 * (bright_clamped[1] as f64)
        + 0.114 * (bright_clamped[2] as f64);
    assert!(y <= 121.0);

    assert!(is_protected_qr_module(0, 0, 29, None));
    assert!(is_protected_qr_module(28, 0, 29, None));
    assert!(is_protected_qr_module(0, 28, 29, None));
    assert!(is_protected_qr_module(8, 21, 29, None));

    let bits = build_default_halftone_art_grid(
        CANONICAL_HALFTONE_GRID_W as usize,
        HalftoneDitherMethod::Floyd,
        1.25,
        0.0,
    );
    assert_eq!(
        bits.len(),
        (CANONICAL_HALFTONE_GRID_W * CANONICAL_HALFTONE_GRID_W) as usize
    );
    let packed = pack_dark_bits(&bits);
    let unpacked = unpack_dark_bits(&packed, bits.len());
    assert_eq!(unpacked, bits);

    let rgb = vec![[10, 20, 30], [40, 50, 60]];
    let rgb_packed = pack_rgb_grid(&rgb);
    assert_eq!(unpack_rgb_grid(Some(&rgb_packed), 2), Some(rgb));

    let rgba = vec![128u8; 8 * 8 * 4];
    for method in [
        HalftoneDitherMethod::Floyd,
        HalftoneDitherMethod::Atkinson,
        HalftoneDitherMethod::Bayer,
        HalftoneDitherMethod::Threshold,
    ] {
        let res = dither_rgba_to_halftone(&rgba, 8, method, 1.25, 0.0);
        assert_eq!(res.len(), 64);
    }
}

#[test]
fn qr_png_all_templates_and_svg_render() {
    let payload = generate_vietqr_payload(VietQrPayloadParams {
        bin: "970423",
        account_number: "69238686888",
        amount: Some(120_000.0),
        add_info: Some("HD001"),
        service_code: None,
    })
    .unwrap();

    for tpl in [
        QrStudioTemplate::Sepay,
        QrStudioTemplate::Standee,
        QrStudioTemplate::Compact,
        QrStudioTemplate::Qronly,
        QrStudioTemplate::Halftone,
    ] {
        let png = render_vietqr_png(&RenderVietQrPngOptions {
            payload: &payload,
            template: tpl,
            bank_code: "TPB",
            bank_short_name: Some("TPBank"),
            account_number: "69238686888",
            account_holder: Some("PHAM THANH NAM"),
            amount: Some(120_000),
            add_info: Some("HD001"),
            shop_name: Some("Pay Personal"),
            badge: Some("PAY"),
            dither: None,
            contrast: None,
            brightness: None,
            color_mode: None,
            fg_color: None,
            bg_color: None,
            preset: None,
        })
        .unwrap();
        assert_eq!(&png[0..4], &[137, 80, 78, 71]);
        assert!(png.len() > 200);
    }

    let svg = render_vietqr_svg(&payload).unwrap();
    assert!(svg.starts_with("<svg "));
    assert!(svg.contains(r#"width="320""#));
    assert!(svg.contains("#0b1426"));
}
