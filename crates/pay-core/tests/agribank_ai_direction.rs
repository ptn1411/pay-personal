use pay_core::ai_classifier::{apply_classified_payload, should_invoke_ai_fallback};
use pay_core::parser::parse_bank_notification;
use pay_core::types::TransactionDirection;
use serde_json::{json, Map, Value};
use unicode_normalization::UnicodeNormalization;

fn response(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

#[test]
fn agribank_purchase_receipt_stays_debit_even_with_an_ai_credit_reply() {
    for (raw_amount, amount, invoice) in [
        ("421,400", 421400, "261213000000000"),
        ("179,200", 179200, "SPOS00000000"),
    ] {
        let message = format!("Agribank thông báo\r\nQuý khách đã thanh toán thành công số tiền {raw_amount} VND cho CUA HANG THU, số hóa đơn {invoice}. Số điện thoại hỗ trợ: 1900000000.");
        for text in [message.clone(), message.nfd().collect()] {
            let parsed = parse_bank_notification("iOS Shortcut", None, &text, None);
            assert_eq!(parsed.bank_code, "VBA");
            assert_eq!(parsed.amount, amount);
            assert_eq!(parsed.transaction_type, TransactionDirection::Debit);
            assert!(!should_invoke_ai_fallback(&parsed, "", &text));
            let model = response(
                json!({"is_transaction":true,"amount":amount,"transaction_type":"credit"}),
            );
            let final_record = apply_classified_payload(&model, &text, &[], &parsed).unwrap();
            assert!(!final_record.used_ai);
            assert_eq!(
                final_record.result.transaction_type,
                TransactionDirection::Debit
            );
        }
    }
}

#[test]
fn model_cannot_create_a_credit_without_an_explicit_direction() {
    let text = "Thông báo kiểm thử không có giao dịch.";
    let empty = parse_bank_notification("iOS Shortcut", None, text, None);
    assert!(!empty.is_transaction);
    for model in [
        json!({"is_transaction":true,"amount":300000}),
        json!({"is_transaction":true,"amount":300000,"transaction_type":"UNKNOWN"}),
        json!({"is_transaction":true,"amount":300000,"transaction_type":null}),
    ] {
        let final_record = apply_classified_payload(&response(model), text, &[], &empty).unwrap();
        assert!(!final_record.used_ai);
        assert!(!final_record.result.is_transaction);
    }
    let model =
        response(json!({"is_transaction":true,"amount":300000,"transaction_type":"credit"}));
    let final_record = apply_classified_payload(&model, text, &[], &empty).unwrap();
    assert!(final_record.used_ai);
    assert!(final_record.result.is_transaction);
    assert_eq!(
        final_record.result.transaction_type,
        TransactionDirection::Credit
    );
}

#[test]
fn synthetic_bank_debit_cannot_trigger_a_credit_only_woocommerce_rule() {
    use pay_core::dispatcher::{build_sepay_payload, match_webhook_rule};
    use pay_core::types::{TransactionRecord, WebhookRule};

    let sample = "Agribank thông báo\nQuý khách đã thanh toán thành công số tiền 179,200 VND cho CUA HANG THU, số hóa đơn SPOS00000000.";
    let parsed = parse_bank_notification("iOS Shortcut", None, sample, None);
    let model =
        response(json!({"is_transaction": true, "amount": 179200, "transaction_type": "credit"}));
    let final_record = apply_classified_payload(&model, sample, &[], &parsed).unwrap();
    let tx: TransactionRecord = serde_json::from_value(json!({
        "id": 1, "order_id": "DH123", "amount": final_record.result.amount,
        "bank_code": "VBA", "bank_name": "Agribank", "transaction_type": final_record.result.transaction_type,
        "transaction_date": "2026-12-13T06:00:00Z", "source": "webhook",
        "webhook_status": "pending", "created_at": "2026-12-13T06:00:00Z"
    })).unwrap();
    let rule: WebhookRule = serde_json::from_value(json!({
        "id": 1, "name": "Credit-only fixture", "url": "https://woo.example.invalid/",
        "http_method": "POST", "payload_format": "sepay", "auth_type": "none",
        "filter_type": "credit", "filter_banks": [], "code_prefixes": [],
        "only_with_code": true, "min_amount": 0, "require_sepay_ack": true,
        "is_active": true, "created_at": "", "updated_at": ""
    }))
    .unwrap();
    assert!(!match_webhook_rule(&rule, &tx).0);
    assert_eq!(
        serde_json::to_value(build_sepay_payload(&tx, None, 0)).unwrap()["transferType"],
        "out"
    );
}
