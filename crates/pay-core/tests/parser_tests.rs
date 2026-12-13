use pay_core::parser::{
    decode_html_entities, extract_forward_confirmation, extract_order_id, parse_bank_email,
    parse_bank_notification, split_notification_batch,
};
use pay_core::types::TransactionDirection;

#[test]
fn cake_outgoing_debit_and_interest_emails() {
    let debit_html = r#"<table>
      <tr><td>Tài khoản chuyển</td><td>0901234567 - Tài khoản thanh toán</td></tr>
      <tr><td>Tài khoản nhận</td><td>VQRQDEMO0001</td></tr>
      <tr><td>Tên người nhận</td><td>LE VAN C</td></tr>
      <tr><td>Ngân hàng nhận</td><td>MBBank</td></tr>
      <tr><td>Loại giao dịch</td><td>Chuyển tiền ngoài CAKE</td></tr>
      <tr><td>Mã giao dịch</td><td>530300001</td></tr>
      <tr><td>Ngày giờ giao dịch</td><td>21/11/2026, 07:46:06</td></tr>
      <tr><td>Số tiền</td><td>-36.000 đ</td></tr>
      <tr><td>Phí giao dịch</td><td>0 đ</td></tr>
      <tr><td>Nội dung giao dịch</td><td>DYQKGEBZX</td></tr>
    </table>"#;

    let res = parse_bank_email(
        "no-reply@cake.vn",
        "[CAKE] Thông báo giao dịch thành công",
        None,
        Some(debit_html),
        None,
    );
    assert!(res.is_transaction);
    assert_eq!(res.bank_code, "CAKE");
    assert_eq!(res.transaction_type, TransactionDirection::Debit);
    assert_eq!(res.amount, 36_000);
    assert_eq!(res.account_number.as_deref(), Some("0901234567"));
    assert_eq!(res.sender_account.as_deref(), Some("VQRQDEMO0001"));
    assert_eq!(res.reference_code.as_deref(), Some("530300001"));
    assert_eq!(
        res.transaction_date.as_deref(),
        Some("2026-11-21T07:46:06+07:00")
    );

    let interest_html = r#"<table>
      <tr><td>Tài khoản</td><td>0901234567 - Tài khoản thanh toán</td></tr>
      <tr><td>Loại giao dịch</td><td>Trả lãi tài khoản thanh toán</td></tr>
      <tr><td>Mã giao dịch</td><td>520900001</td></tr>
      <tr><td>Ngày giờ giao dịch</td><td>2026-11-01 11:46:55</td></tr>
      <tr><td>Số tiền</td><td>+7 đ</td></tr>
      <tr><td>Nội dung giao dịch</td><td>Trả lãi tài khoản thanh toán</td></tr>
    </table>"#;
    let res2 = parse_bank_email(
        "no-reply@cake.vn",
        "Trả lãi tài khoản thanh toán",
        None,
        Some(interest_html),
        None,
    );
    assert!(res2.is_transaction);
    assert_eq!(res2.bank_code, "CAKE");
    assert_eq!(res2.transaction_type, TransactionDirection::Credit);
    assert_eq!(res2.amount, 7);
    assert_eq!(res2.account_number.as_deref(), Some("0901234567"));
    assert_eq!(res2.reference_code.as_deref(), Some("520900001"));
    assert_eq!(
        res2.transaction_date.as_deref(),
        Some("2026-11-01T11:46:55+07:00")
    );
    assert_eq!(res2.order_id, None);
}

#[test]
fn extracts_order_ids_across_interbank_wrappers_and_custom_prefixes() {
    let cases = [
        (
            "MBVCB.12345678901.6307BFTVGLFQJZ74.ORD247ZDD82VFGUU.CT tu 1012345678 NGUYEN VAN A toi 0901234567 TRAN THI B tai CAKE",
            Some("ORD247ZDD82VFGUU"),
        ),
        ("ORD247KMEEBDJBKQ FT26324030740000", Some("ORD247KMEEBDJBKQ")),
        ("ZP262880979081 PAY247ZID6479EIW", Some("PAY247ZID6479EIW")),
        ("O5CH7KQFIG3E DH247570BH0BRO5", Some("DH247570BH0BRO5")),
        ("IBFT SHOP2471ODW0JGU9I", Some("SHOP2471ODW0JGU9I")),
        ("QR - INV247HHJBOGYE5O", Some("INV247HHJBOGYE5O")),
        ("ORDER999888", Some("ORDER999888")),
        ("NGUYEN VAN A chuyen tien", None),
        ("Chuyen khoan tu Cake", None),
        ("NAP SHOP", None),
    ];
    let defaults = vec!["DH".to_string(), "ORD".to_string(), "PAY".to_string()];
    for (desc, expected) in cases {
        assert_eq!(
            extract_order_id(Some(desc), &defaults, None).as_deref(),
            expected,
            "failed for {desc}"
        );
    }

    let custom = vec!["X_".to_string(), "Z9901".to_string()];
    assert_eq!(
        extract_order_id(Some("ND: X_12345"), &custom, None).as_deref(),
        Some("X_12345")
    );
    assert_eq!(
        extract_order_id(Some("ND: Z9901AB"), &custom, None).as_deref(),
        Some("Z9901AB")
    );
}

#[test]
fn acb_credit_debit_and_phone_rejection() {
    let custom = vec!["DH".to_string()];
    let res = parse_bank_email(
        "mailalert@acb.com.vn",
        "ACB - Dich vu bao so du tu dong",
        Some("Kính gửi Quý khách hàng. ACB trân trọng thông báo tài khoản 10203040 của Quý khách đã thay đổi số dư như sau: Số dư mới của tài khoản trên là: 50,000.00 VND tính đến 16/09/2026. Giao dịch mới nhất:Ghi có +10,000.00 VND. Nội dung giao dịch: TRAN THI B CHUYEN TIEN DH8899 GD 6259TESTREF00001 160926-20:50:34."),
        None,
        Some(&custom),
    );
    assert!(res.is_transaction);
    assert_eq!(res.bank_code, "ACB");
    assert_eq!(res.amount, 10_000);
    assert_eq!(res.transaction_type, TransactionDirection::Credit);
    assert_eq!(res.account_number.as_deref(), Some("10203040"));
    assert_eq!(res.order_id.as_deref(), Some("DH8899"));
    assert_eq!(res.reference_code.as_deref(), Some("6259TESTREF00001"));
    assert_eq!(res.balance_after, Some(50_000));

    let debit_acb = parse_bank_email(
        "mailalert@acb.com.vn",
        "ACB-Dich vu bao so du tu dong",
        Some("ACB trân trọng thông báo tài khoản 10203040 đã thay đổi số dư. Số dư mới của tài khoản trên là: 40,000.00 VND. Giao dịch mới nhất:Ghi nợ -10,000.00 VND. Nội dung giao dịch: CHUYEN TIEN DEN +84988888888 GD 99887766AABB 261126-09:15:00."),
        None,
        None,
    );
    assert!(debit_acb.is_transaction);
    assert_eq!(debit_acb.transaction_type, TransactionDirection::Debit);
    assert_eq!(debit_acb.amount, 10_000);

    let phone_sms = parse_bank_notification(
        "ACB",
        None,
        "So dien thoai +84988888888 chuyen tien thanh toan 50.000 VND ND: DH10",
        None,
    );
    assert_eq!(phone_sms.amount, 50_000);
    assert_eq!(phone_sms.order_id.as_deref(), Some("DH10"));
}

#[test]
fn timo_html_and_generic_sms_without_hijacking() {
    let timo_html = r#"
      <div class="template__body">
        <p><span class="customer-name">Nguyen Van A</span> thân mến,</p>
        <p>Tài khoản Spend Account vừa tăng 125.000 VND vào 17/09/2026 07:30. Số dư hiện tại: 525.000 VND.</p>
        <p>Mô tả: ORD-20260917-8899 FT26253904002496.</p>
      </div>
    "#;
    let res = parse_bank_email(
        "support@timo.vn",
        "Thông báo biến động số dư Timo",
        None,
        Some(timo_html),
        None,
    );
    assert!(res.is_transaction);
    assert_eq!(res.bank_code, "TIMO");
    assert_eq!(res.amount, 125_000);
    assert_eq!(res.order_id.as_deref(), Some("ORD-20260917-8899"));
    assert_eq!(res.reference_code.as_deref(), Some("FT26253904002496"));
    assert_eq!(res.balance_after, Some(525_000));

    let vcb = parse_bank_notification(
        "Vietcombank",
        None,
        "VCB: So du TK 0071001234567 +250,000VND. ND: Mua banh sinh nhat cake ORD5566",
        Some(&["ORD".to_string()]),
    );
    assert_eq!(vcb.bank_code, "VCB");
    assert_eq!(vcb.amount, 250_000);
    assert_eq!(vcb.order_id.as_deref(), Some("ORD5566"));

    let mb = parse_bank_notification(
        "MBBank",
        None,
        "TK 0123456789|GD: +1,500,000VND 26/11/26 15:00|SD: 12,000,000VND|ND: Cafe can ACB DH202699",
        Some(&["DH".to_string()]),
    );
    assert_eq!(mb.bank_code, "MB");
    assert_eq!(mb.amount, 1_500_000);
    assert_eq!(mb.order_id.as_deref(), Some("DH202699"));
}

#[test]
fn iphone_agribank_tpbank_batch_split_and_vcb_nfd() {
    let agri_out = parse_bank_notification(
        "Webhook",
        None,
        "Agribank: 21:00 26/11/2026 Tài khoản 1900123456789: -20,000VND. Nội dung giao dịch: 777186-TPB;1234567890;NGUYEN VAN A chuyen tien. Số dư cuối: 56,056VND",
        None,
    );
    assert!(agri_out.is_transaction);
    assert_eq!(agri_out.bank_code, "VBA");
    assert_eq!(agri_out.transaction_type, TransactionDirection::Debit);
    assert_eq!(agri_out.amount, 20_000);
    assert_eq!(agri_out.account_number.as_deref(), Some("1900123456789"));
    assert_eq!(agri_out.balance_after, Some(56_056));
    assert_eq!(
        agri_out.transaction_date.as_deref(),
        Some("2026-11-26T21:00:00+07:00")
    );
    assert_eq!(agri_out.reference_code.as_deref(), Some("777186"));

    let tp_in = parse_bank_notification(
        "Webhook",
        None,
        "(TPBank): 26/11/26;21:00TK: xxxx4567890PS:+20.000VNDSD: 83.049VNDSD KHA DUNG: 83.049VNDND: TPB;1234567890;NGUYEN VAN A chuyen tienSO GD: 667ITC1260000011",
        None,
    );
    assert!(tp_in.is_transaction);
    assert_eq!(tp_in.bank_code, "TPB");
    assert_eq!(tp_in.amount, 20_000);
    assert_eq!(tp_in.account_number.as_deref(), Some("xxxx4567890"));
    assert_eq!(tp_in.balance_after, Some(83_049));
    assert_eq!(tp_in.reference_code.as_deref(), Some("667ITC1260000011"));

    let raw_blob = "Agribank: 21:00 26/11/2026 Tài khoản 1900123456789: -20,000VND. Nội dung giao dịch: 777186-TPB;1234567890;NGUYEN VAN A chuyen tien. Số dư cuối: 56,056VND (TPBank): 26/11/26;21:00TK: xxxx4567890PS:+20.000VNDSD: 83.049VNDSD KHA DUNG: 83.049VNDND: TPB;1234567890;NGUYEN VAN A chuyen tienSO GD: 667ITC1260000011Agribank thông báoAgribank: 20:59 26/11/2026 Tài khoản 1900123456789: +20,000VND. Nội dung giao dịch: NGUYEN VAN A chuyen tien. Số dư cuối: 76,056VNDAgribank thông báoAgribank: 20:56 26/11/2026 Tài khoản 1900123456789: -10,000VND. Nội dung giao dịch: 978591-TPB;1234567890;NGUYEN VAN A chuyen tien. Số dư cuối: 66,056VND";
    let parts = split_notification_batch(raw_blob);
    assert_eq!(parts.len(), 4);

    let vcb_nfd = "Thông báo VCB\nSố dư TK VCB 0071000123456 +150,000 VND lu\u{0301}c 01-12-2026 09:05:00. Sô\u{0301} dư 2,500,000 VND. Ref 9900VCBDEMO01.DH1001.20261201.090500.19001234567.NGUYEN VAN B.970426";
    let vcb = parse_bank_notification(
        "Vietcombank",
        Some("Vietcombank"),
        vcb_nfd,
        Some(&["DH".to_string()]),
    );
    assert!(vcb.is_transaction);
    assert_eq!(vcb.bank_code, "VCB");
    assert_eq!(vcb.amount, 150_000);
    assert_eq!(vcb.account_number.as_deref(), Some("0071000123456"));
    assert_eq!(vcb.balance_after, Some(2_500_000));
    assert_eq!(vcb.reference_code.as_deref(), Some("9900VCBDEMO01"));
    assert_eq!(vcb.order_id.as_deref(), Some("DH1001"));
    assert_eq!(vcb.sender_account.as_deref(), Some("19001234567"));
    assert_eq!(vcb.sender_name.as_deref(), Some("NGUYEN VAN B"));
    assert_eq!(vcb.sender_bank.as_deref(), Some("MSB"));
}

#[test]
fn negative_filters_momo_tpbank_and_forward_confirmation_and_entities() {
    let promo = parse_bank_notification(
        "TPBank",
        None,
        "HOÀN 10% siêu thị, ẩm thực Xài thẻ TPBank Visa Debit mỗi ngày để được hoàn 10% - TỐI ĐA 130.000đ/ tháng khi chi tiêu siêu thị và nhà hàng trên toàn quốc nha! Khám phá ngay!",
        None,
    );
    assert!(!promo.is_transaction);
    assert_eq!(promo.amount, 0);

    let momo_reminder = parse_bank_notification(
        "Iphone",
        None,
        "Hóa đơn đã đến kỳ thanh toán Hóa đơn CTĐL Lâm Đồng tháng này của bạn là 284.416đ. Nếu chưa thanh toán, chạm để thanh toán ngay nhé!",
        None,
    );
    assert!(!momo_reminder.is_transaction);

    let momo_in = parse_bank_notification(
        "Iphone",
        None,
        "MoMo: Bạn vừa nhận được 200.000đ từ NGUYEN VAN A. Lời nhắn: DH1024 thanh toan",
        None,
    );
    assert!(momo_in.is_transaction);
    assert_eq!(momo_in.bank_code, "MOMO");
    assert_eq!(momo_in.amount, 200_000);
    assert_eq!(momo_in.order_id.as_deref(), Some("DH1024"));

    let real_visa_spend = parse_bank_notification(
        "TPBank",
        None,
        "Giao dịch thẻ TPBank Visa Debit thành công: -130.000 VND tại Co.opmart. SD khả dụng: 2.000.000 VND",
        None,
    );
    assert!(real_visa_spend.is_transaction);
    assert_eq!(real_visa_spend.transaction_type, TransactionDirection::Debit);
    assert_eq!(real_visa_spend.amount, 130_000);

    let fwd = extract_forward_confirmation(
        "Nhóm Gmail <forwarding-noreply@google.com>",
        Some("Gmail Xác nhận chuyển tiếp – Nhận thư từ demo.user@gmail.com"),
        "demo.user@gmail.com đã yêu cầu tự động chuyển tiếp thư. https://mail-settings.google.com/mail/vf-sample-token-12345",
    );
    assert!(fwd.is_confirmation);
    assert_eq!(fwd.requested_by.as_deref(), Some("demo.user@gmail.com"));
    assert_eq!(
        fwd.confirmation_link.as_deref(),
        Some("https://mail-settings.google.com/mail/vf-sample-token-12345")
    );

    // Bounds-safe numeric HTML entity decoding (out-of-range codepoint does not panic)
    assert_eq!(decode_html_entities("&#99999999;ok&#65;&#x42;"), "okAB");
}

#[test]
fn cake_pot_vua_tang_and_generic_cua_ban_parity() {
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

    let cake_own = parse_bank_notification(
        "CAKE BANK",
        Some("Thông báo biến động số dư"),
        "Số dư tài khoản của bạn vừa tăng 50.000 đ. Nội dung: nhận tiền từ VPBank. Số dư hiện tại của tài khoản thanh toán là 500.000 đ",
        None,
    );
    assert!(cake_own.is_transaction);
    assert_eq!(cake_own.bank_code, "CAKE");
    assert_eq!(cake_own.transaction_type, TransactionDirection::Credit);
    assert_eq!(cake_own.amount, 50_000);
    assert_eq!(cake_own.account_number, None);
    assert_eq!(cake_own.balance_after, Some(500_000));
    assert_eq!(
        cake_own.description.as_deref(),
        Some("nhận tiền từ VPBank")
    );
}

#[test]
fn acb_sms_tk_vnd_and_digits_after_gd_variants() {
    let m1 = parse_bank_notification(
        "ACB",
        None,
        "ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: CONG TY CO PHAN CONG NGHE PHAN MEM MAU VIET CK, 990011223344-09001112223-AUTO1A2B3C",
        None,
    );
    assert!(m1.is_transaction);
    assert_eq!(m1.bank_code, "ACB");
    assert_eq!(m1.account_number.as_deref(), Some("10203040"));
    assert_eq!(m1.amount, 250_000);
    assert_eq!(m1.transaction_type, TransactionDirection::Credit);
    assert_eq!(m1.balance_after, Some(15_250_000));
    assert_eq!(
        m1.transaction_date.as_deref(),
        Some("2026-12-03T09:15:00+07:00")
    );
    assert_eq!(
        m1.description.as_deref(),
        Some("CONG TY CO PHAN CONG NGHE PHAN MEM MAU VIET CK, 990011223344-09001112223-AUTO1A2B3C")
    );
    assert_eq!(
        m1.sender_name.as_deref(),
        Some("CONG TY CO PHAN CONG NGHE PHAN MEM MAU VIET")
    );
    assert_eq!(m1.reference_code.as_deref(), Some("990011223344"));
    assert_eq!(m1.order_id.as_deref(), Some("AUTO1A2B3C"));

    let m2 = parse_bank_notification(
        "ACB",
        None,
        "ACB: TK 10203040(VND) + 250,000 luc 18:30 02/12/2026. So du 15,000,000. GD: AUTO9F8E7D6C5B GD 1122IBT9xYZ000AB 021226-18:30:45",
        None,
    );
    assert!(m2.is_transaction);
    assert_eq!(m2.bank_code, "ACB");
    assert_eq!(m2.account_number.as_deref(), Some("10203040"));
    assert_eq!(m2.amount, 250_000);
    assert_eq!(m2.transaction_type, TransactionDirection::Credit);
    assert_eq!(m2.balance_after, Some(15_000_000));
    assert_eq!(
        m2.transaction_date.as_deref(),
        Some("2026-12-02T18:30:45+07:00")
    );
    assert_eq!(
        m2.description.as_deref(),
        Some("AUTO9F8E7D6C5B GD 1122IBT9xYZ000AB 021226-18:30:45")
    );
    assert_eq!(m2.reference_code.as_deref(), Some("1122IBT9xYZ000AB"));
    assert_eq!(m2.order_id.as_deref(), Some("AUTO9F8E7D6C5B"));
    assert_eq!(m2.sender_name, None);

    let adv_digits = parse_bank_notification(
        "Kiểm tra trực tiếp",
        Some("Kiểm tra trực tiếp"),
        "ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: 990011223344-09001112223-AUTO1A2B3C",
        None,
    );
    assert_eq!(adv_digits.bank_code, "ACB");
    assert_eq!(adv_digits.amount, 250_000);
    assert_eq!(adv_digits.reference_code.as_deref(), Some("990011223344"));
    assert_eq!(adv_digits.order_id.as_deref(), Some("AUTO1A2B3C"));

    let adv_unformatted = parse_bank_notification(
        "MacroDroid",
        None,
        "ACB: TK 10203040(VND) + 250000 luc 09:15 03/12/2026. So du 15,250,000. GD: DH1024",
        None,
    );
    assert_eq!(adv_unformatted.bank_code, "ACB");
    assert_eq!(adv_unformatted.amount, 250_000);
    assert_eq!(adv_unformatted.order_id.as_deref(), Some("DH1024"));

    let adv_debit = parse_bank_notification(
        "ACB",
        None,
        "ACB: TK 10203040(VND) - 150,000 luc 09:15 03/12/2026. So du 15,100,000. GD: CHUYEN KHOAN +999,000 VND",
        None,
    );
    assert!(adv_debit.is_transaction);
    assert_eq!(adv_debit.transaction_type, TransactionDirection::Debit);
    assert_eq!(adv_debit.amount, 150_000);
}

#[test]
fn acb_real_world_tk_vnd_variants_without_false_sender_or_gd_hijack() {
    let expected_desc =
        "160925989257 0377733251 AUTO8B3A8C4886 GD 6342BIDVELQ4BYZI 081226-20:57:27";

    // Variant A: with period after date
    let with_dot = parse_bank_notification(
        "Thông báo điện thoại",
        None,
        "ACB: TK 26420041(VND) + 360,000 luc 20:57 08/12/2026. So du 43,914,325. GD: 160925989257 0377733251 AUTO8B3A8C4886 GD 6342BIDVELQ4BYZI 081226-20:57:27",
        None,
    );
    assert!(with_dot.is_transaction);
    assert_eq!(with_dot.bank_code, "ACB");
    assert_eq!(with_dot.account_number.as_deref(), Some("26420041"));
    assert_eq!(with_dot.amount, 360_000);
    assert_eq!(with_dot.transaction_type, TransactionDirection::Credit);
    assert_eq!(with_dot.balance_after, Some(43_914_325));
    assert_eq!(
        with_dot.transaction_date.as_deref(),
        Some("2026-12-08T20:57:27+07:00")
    );
    assert_eq!(with_dot.description.as_deref(), Some(expected_desc));
    assert_eq!(with_dot.reference_code.as_deref(), Some("6342BIDVELQ4BYZI"));
    assert_eq!(with_dot.order_id.as_deref(), Some("AUTO8B3A8C4886"));
    assert_eq!(with_dot.sender_name, None);

    // Variant B: screenshot notification (NO period after 08/12/2026)
    let no_dot_after_date = parse_bank_notification(
        "Thông báo điện thoại",
        None,
        "ACB: TK 26420041(VND) + 360,000 luc 20:57 08/12/2026 So du 43,914,325. GD: 160925989257 0377733251 AUTO8B3A8C4886 GD 6342BIDVELQ4BYZI 081226-20:57:27",
        None,
    );
    assert!(no_dot_after_date.is_transaction);
    assert_eq!(no_dot_after_date.bank_code, "ACB");
    assert_eq!(no_dot_after_date.account_number.as_deref(), Some("26420041"));
    assert_eq!(no_dot_after_date.amount, 360_000);
    assert_eq!(no_dot_after_date.transaction_type, TransactionDirection::Credit);
    assert_eq!(no_dot_after_date.balance_after, Some(43_914_325));
    assert_eq!(
        no_dot_after_date.transaction_date.as_deref(),
        Some("2026-12-08T20:57:27+07:00")
    );
    assert_eq!(no_dot_after_date.description.as_deref(), Some(expected_desc));
    assert_eq!(
        no_dot_after_date.reference_code.as_deref(),
        Some("6342BIDVELQ4BYZI")
    );
    assert_eq!(no_dot_after_date.order_id.as_deref(), Some("AUTO8B3A8C4886"));
    assert_eq!(no_dot_after_date.sender_name, None);

    // Variant C: no period after date AND no period before GD: AND "VND" inside GD description
    let no_dot_before_gd = parse_bank_notification(
        "Thông báo điện thoại",
        None,
        "ACB: TK 26420041(VND) + 360,000 luc 20:57 08/12/2026 So du 43,914,325 GD: 160925989257 THANH TOAN 360000 VND AUTO8B3A8C4886",
        None,
    );
    assert!(no_dot_before_gd.is_transaction);
    assert_eq!(no_dot_before_gd.bank_code, "ACB");
    assert_eq!(no_dot_before_gd.amount, 360_000);
    assert_eq!(no_dot_before_gd.balance_after, Some(43_914_325));
    assert_eq!(
        no_dot_before_gd.transaction_date.as_deref(),
        Some("2026-12-08T20:57:00+07:00")
    );
    assert_eq!(
        no_dot_before_gd.description.as_deref(),
        Some("160925989257 THANH TOAN 360000 VND AUTO8B3A8C4886")
    );
    assert_eq!(no_dot_before_gd.order_id.as_deref(), Some("AUTO8B3A8C4886"));
    assert_eq!(no_dot_before_gd.sender_name, None);

    // Variant D: MacroDroid multiline title before ACB: TK ... (without (VND))
    let macrodroid = parse_bank_notification(
        "MacroDroid",
        None,
        &format!(
            "Thông báo biến động số dư\nACB: TK 26420041 + 360,000 luc 20:57 08/12/2026. So du 43,914,325. GD: {expected_desc}"
        ),
        None,
    );
    assert!(macrodroid.is_transaction);
    assert_eq!(macrodroid.bank_code, "ACB");
    assert_eq!(macrodroid.amount, 360_000);
    assert_eq!(macrodroid.account_number.as_deref(), Some("26420041"));
    assert_eq!(macrodroid.order_id.as_deref(), Some("AUTO8B3A8C4886"));
    assert_eq!(macrodroid.reference_code.as_deref(), Some("6342BIDVELQ4BYZI"));
    assert_eq!(macrodroid.sender_name, None);

    // Generic parser defense-in-depth (no ACB anywhere)
    let generic_no_acb = parse_bank_notification(
        "Thông báo điện thoại",
        None,
        "TK 26420041 + 360,000 luc 20:57 08/12/2026 So du 43,914,325. GD: 160925989257 0377733251 AUTO8B3A8C4886",
        None,
    );
    assert!(generic_no_acb.is_transaction);
    assert_eq!(generic_no_acb.amount, 360_000);
    assert_eq!(generic_no_acb.balance_after, Some(43_914_325));
    assert_eq!(generic_no_acb.order_id.as_deref(), Some("AUTO8B3A8C4886"));
    assert_eq!(
        pay_core::parser::extract_order_id(Some(expected_desc), &[], None).as_deref(),
        Some("AUTO8B3A8C4886")
    );
}

#[test]
fn acb_direction_comes_from_bank_fields_only() {
    for (sign, memo, expected) in [
        ("-", "THANH TOAN THE CREDIT", TransactionDirection::Debit),
        ("-", "GHI CO DH1234", TransactionDirection::Debit),
        ("-", "Ghi có +900,000 VND", TransactionDirection::Debit),
        ("+", "GHI NO DH1234", TransactionDirection::Credit),
        ("+", "DEBIT -500,000", TransactionDirection::Credit),
    ] {
        for currency in ["(VND)", "( VND )", " ( vnd)", "(\u{a0}VND\u{a0})"] {
            let text = format!("TK 01020304{currency} {sign} 2,000.00 lúc 22:19:31 01/12/2026. Số dư 74,611. GD: {memo}");
            let tx = parse_bank_notification("", None, &text, None);
            assert_eq!(tx.bank_code, "ACB");
            assert_eq!(tx.account_number.as_deref(), Some("01020304"));
            assert_eq!(tx.transaction_type, expected, "{text}");
            assert_eq!(tx.amount, 2000);
            assert_eq!(tx.balance_after, Some(74611));
            assert_eq!(tx.description.as_deref(), Some(memo));
            assert_eq!(tx.transaction_date.as_deref(), Some("2026-12-01T22:19:31+07:00"));
            assert!(!pay_core::ai_classifier::should_invoke_ai_fallback(&tx, "", &text));
        }
    }
    let text = "ACB trân trọng thông báo tài khoản 10203040. Giao dịch mới nhất: Ghi nợ 2,000 VND. Nội dung giao dịch: CREDIT DH1234";
    let tx = parse_bank_notification("", None, text, None);
    assert_eq!(tx.amount, 2000);
    assert_eq!(tx.transaction_type, TransactionDirection::Debit);
}
