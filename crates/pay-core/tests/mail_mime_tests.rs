use pay_core::mail::{
    build_stored_mail_payload, parse_stored_mail, BuildStoredMailInput, STORED_MAIL_PAYLOAD_LIMIT,
};
use pay_core::mime::{decode_rfc2047, parse_mime_email};
use pay_core::parser::{html_to_clean_text, parse_bank_email};
use pay_core::pipeline::{
    extract_email_domain, extract_outermost_auth_results, is_mime_sender_aligned,
};
use pay_core::types::TransactionDirection;
use serde_json::{Map, Value};

const ACB_EML: &[u8] = include_bytes!("../../../test/fixtures/acb.eml");
const CAKE_EML: &[u8] = include_bytes!("../../../test/fixtures/cake.eml");

#[test]
fn stored_mail_payload_limit_and_roundtrip() {
    let long_text = format!("Nội dung giao dịch DH{} hết hạn mức", "9".repeat(40_000));
    let payload = build_stored_mail_payload(BuildStoredMailInput {
        from: Some("mailalert@acb.com.vn"),
        to: Some("pay@example.com"),
        subject: Some("ACB - Dich vu bao so du tu dong"),
        text: Some(&long_text),
        message_id: Some("<long@acb.com.vn>"),
        extra: None,
    });
    assert!(payload.len() <= STORED_MAIL_PAYLOAD_LIMIT);
    let mail = parse_stored_mail(Some(&payload)).expect("valid stored mail");
    assert_eq!(mail.from, "mailalert@acb.com.vn");
    assert!(mail.text_truncated);
    assert!(mail.text.starts_with("Nội dung giao dịch DH"));
    assert_eq!(mail.message_id.as_deref(), Some("<long@acb.com.vn>"));

    // Legacy payload without kind
    let legacy = serde_json::json!({
        "from": "no-reply@cake.vn",
        "to": "pay@example.com",
        "subject": "[CAKE] Thông báo giao dịch thành công",
        "text": "Số tiền +5.000 đ"
    })
    .to_string();
    let legacy_mail = parse_stored_mail(Some(&legacy)).expect("legacy mail");
    assert_eq!(legacy_mail.text, "Số tiền +5.000 đ");
    assert!(!legacy_mail.text_truncated);

    // Gmail confirmation extra fields
    let mut extra = Map::new();
    extra.insert("confirmationCode".into(), Value::String("91827364".into()));
    extra.insert(
        "confirmationLink".into(),
        Value::String("https://mail.google.com/mail/vf-confirm-token-999".into()),
    );
    extra.insert(
        "requestedBy".into(),
        Value::String("demo.user@gmail.com".into()),
    );
    let confirm_payload = build_stored_mail_payload(BuildStoredMailInput {
        from: Some("forwarding-noreply@google.com"),
        to: Some("pay@example.com"),
        subject: Some("Xác nhận chuyển tiếp"),
        text: Some("Mã xác nhận: 91827364"),
        message_id: None,
        extra: Some(&extra),
    });
    let confirm_mail = parse_stored_mail(Some(&confirm_payload)).expect("confirm mail");
    assert_eq!(confirm_mail.confirmation_code.as_deref(), Some("91827364"));
    assert!(confirm_mail
        .confirmation_link
        .as_deref()
        .unwrap()
        .contains("mail.google.com"));
    assert_eq!(
        confirm_mail.requested_by.as_deref(),
        Some("demo.user@gmail.com")
    );

    // Ignores webhook JSON
    let wh_json = serde_json::json!({ "gateway": "VCB", "transferAmount": 1000 }).to_string();
    assert!(parse_stored_mail(Some(&wh_json)).is_none());
}

#[test]
fn parses_acb_and_cake_eml_fixtures_via_pure_rust_mime() {
    let acb = parse_mime_email(ACB_EML);
    assert_eq!(acb.from_address, "mailalert@acb.com.vn");
    assert_eq!(acb.to_addresses, vec!["user@example.com"]);
    assert_eq!(acb.subject, "ACB - Dich vu bao so du tu dong");
    assert_eq!(acb.message_id, "<acb-sample-001@acb.com.vn>");
    assert!(!acb.html.is_empty());

    let acb_text = html_to_clean_text(&acb.html);
    let acb_tx = parse_bank_email(
        &acb.from_address,
        &acb.subject,
        Some(&acb_text),
        Some(&acb.html),
        None,
    );
    assert!(acb_tx.is_transaction);
    assert_eq!(acb_tx.bank_code, "ACB");
    assert_eq!(acb_tx.amount, 10_000);
    assert_eq!(acb_tx.transaction_type, TransactionDirection::Credit);
    assert_eq!(acb_tx.balance_after, Some(50_000));

    let cake = parse_mime_email(CAKE_EML);
    assert_eq!(cake.from_address, "no-reply@cake.vn");
    assert_eq!(cake.subject, "[CAKE] Thông báo giao dịch thành công");
    assert_eq!(cake.message_id, "<cake-sample-001@cake.vn>");

    let cake_text = html_to_clean_text(&cake.html);
    let cake_tx = parse_bank_email(
        &cake.from_address,
        &cake.subject,
        Some(&cake_text),
        Some(&cake.html),
        None,
    );
    assert!(cake_tx.is_transaction);
    assert_eq!(cake_tx.bank_code, "CAKE");
    assert_eq!(cake_tx.amount, 5_000);
    assert_eq!(cake_tx.transaction_type, TransactionDirection::Credit);
    assert_eq!(cake_tx.account_number.as_deref(), Some("0901234567"));
}

#[test]
fn mime_decodes_rfc2047_multipart_qp_base64_and_iso8859_1_and_outermost_auth() {
    assert_eq!(
        decode_rfc2047("=?UTF-8?B?W0NBS0VdIFRow7RuZyBiw6Fv?= =?UTF-8?Q?_giao_d=E1=BB=8Bch?="),
        "[CAKE] Thông báo giao dịch"
    );

    let raw = concat!(
        "Authentication-Results: mx.cloudflare.net; spf=none; dkim=none; dmarc=none\r\n",
        "Authentication-Results: mx.forged.example; dmarc=pass header.from=cake.vn\r\n",
        "From: =?UTF-8?Q?Ng=C3=A2n_h=C3=A0ng_Cake?= <no-reply@cake.vn>\r\n",
        "To: shop@example.com\r\n",
        "Subject: =?UTF-8?B?W0NBS0VdIFRow7RuZyBiw6Fv?=\r\n",
        "Content-Type: multipart/mixed; boundary=\"B1\"\r\n",
        "\r\n",
        "--B1\r\n",
        "Content-Type: multipart/alternative; boundary=\"B2\"\r\n",
        "\r\n",
        "--B2\r\n",
        "Content-Type: text/plain; charset=iso-8859-1\r\n",
        "Content-Transfer-Encoding: quoted-printable\r\n",
        "\r\n",
        "Caf=E9 +50.000 =\r\nVND\r\n",
        "--B2\r\n",
        "Content-Type: text/html; charset=utf-8\r\n",
        "Content-Transfer-Encoding: base64\r\n",
        "\r\n",
        "PHA+Q2Fm6SA1MC4wMDBkPC9wPg==\r\n",
        "--B2--\r\n",
        "--B1--\r\n"
    );

    let parsed = parse_mime_email(raw.as_bytes());
    assert_eq!(parsed.from_address, "no-reply@cake.vn");
    assert_eq!(parsed.from_name, "Ngân hàng Cake");
    assert_eq!(parsed.subject, "[CAKE] Thông báo");
    assert_eq!(parsed.text, "Café +50.000 VND");
    // Base64 decoded 0xe9 in UTF-8 fallback -> Win1252 'é'
    assert_eq!(parsed.html, "<p>Café 50.000d</p>");
    // Outermost Authentication-Results preserved first
    assert_eq!(
        parsed.header_first("Authentication-Results"),
        Some("mx.cloudflare.net; spf=none; dkim=none; dmarc=none")
    );

    // Comma-joined edge headers extract only outermost segment
    let joined = "mx.cloudflare.net; spf=none; dkim=none, mx.attacker.example; dmarc=pass header.from=cake.vn";
    let outer = extract_outermost_auth_results(Some(joined));
    assert_eq!(outer, "mx.cloudflare.net; spf=none; dkim=none");
    assert!(!is_mime_sender_aligned(
        &extract_email_domain("no-reply@cake.vn"),
        "",
        &outer
    ));
    assert!(is_mime_sender_aligned(
        "cake.vn",
        "bounce.cake.vn",
        "mx.cloudflare.net; spf=pass smtp.mailfrom=bounce.cake.vn"
    ));
    assert!(is_mime_sender_aligned(
        "cake.vn",
        "",
        "mx.cloudflare.net; dkim=pass header.i=@mail.cake.vn"
    ));
    assert!(!is_mime_sender_aligned(
        "cake.vn",
        "cake.vn",
        "mx.cloudflare.net; spf=pass; dmarc=fail"
    ));

    // RFC 2047 preserves separating whitespace when following token is invalid `=?...`
    assert_eq!(
        decode_rfc2047("=?UTF-8?B?W0FDQl0=?= =?bad"),
        "[ACB] =?bad"
    );

    // To/Cc headers split on unquoted comma BEFORE RFC 2047 decode so decoded commas stay inside display names
    let raw_to = concat!(
        "From: alerts@acb.com.vn\r\n",
        "To: =?UTF-8?Q?Doe=2C_John?= <john@example.com>, =?UTF-8?Q?Jane=2C_Roe?= <jane@example.com>\r\n",
        "Subject: Test\r\n\r\nBody"
    );
    let parsed_to = parse_mime_email(raw_to.as_bytes());
    assert_eq!(
        parsed_to.to_addresses,
        vec!["john@example.com".to_string(), "jane@example.com".to_string()]
    );
}
