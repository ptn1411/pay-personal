mod support;

use futures_lite::future::block_on;
use pay_core::db::{epoch_ms_to_iso, save_universal_parser_config, RuntimeEnvConfig};
use pay_core::parser::{parse_bank_email, parse_bank_notification, parse_numeric_vnd};
use pay_core::pipeline::{compute_event_key, ingest_webhook_json, IngestBatchResult, NoopAiRefineHook};
use pay_core::types::{
    IngestOutcomeStatus, ParsedTransactionResult, TransactionDirection, UniversalParserConfig,
};
use pay_core::universal_parser::{
    adapt_input_source, normalize_notification_input, parse_flexible_amount, parse_flexible_datetime,
    run_universal_parser_engine, sanitize_universal_parser_rule_input, universal_to_legacy_parsed,
};
use serde_json::{json, Value};
use support::{SqliteTestDb, TestRng};

const NOW: i64 = 1_796_500_000_000;

fn cake(time: &str, balance: &str) -> ParsedTransactionResult {
    let html = format!(
        "<table><tr><td>Số tiền</td><td>-50.000 VND</td></tr>\
         <tr><td>Ngày giờ giao dịch</td><td>{time}</td></tr>\
         <tr><td>Số dư mới</td><td>{balance}</td></tr></table>"
    );
    parse_bank_email("fixture@example.test", "[CAKE] Giao dịch mẫu", None, Some(&html), None)
}

fn config(input: Value) -> UniversalParserConfig {
    let rule = sanitize_universal_parser_rule_input(
        input.as_object().unwrap(), None, "default", &epoch_ms_to_iso(NOW),
    ).unwrap();
    UniversalParserConfig {
        schema_version: 1,
        builtin_fallback_enabled: false,
        rules: vec![rule],
        saved_samples: vec![],
    }
}

#[test]
fn local_and_zoned_instants_match_the_vietnam_clock() {
    for (raw, expected) in [
        ("2024-02-29T17:30:15Z", "2024-03-01T00:30:15+07:00"),
        ("2025-01-01T01:05:30.250+09:00", "2024-12-31T23:05:30.250+07:00"),
        ("2026-12-31T16:00-0500", "2027-01-01T04:00:00+07:00"),
        ("2026-12-03 09:15:00", "2026-12-03T09:15:00+07:00"),
        ("29/02/24;8:05", "2024-02-29T08:05:00+07:00"),
        ("8:05:09 29/02/2024", "2024-02-29T08:05:09+07:00"),
    ] {
        assert_eq!(parse_flexible_datetime(Some(raw)).as_deref(), Some(expected), "{raw}");
        assert_eq!(cake(raw, "0").transaction_date.as_deref(), Some(expected), "{raw}");
    }
}

#[test]
fn invalid_clocks_do_not_roll_over_and_date_only_is_for_cards() {
    for raw in [
        "29/02/2025 09:15", "31/04/2026 09:15", "2026-02-29T09:15Z",
        "25:00 03/12/2026", "03/12/2026 09:60", "2026-12-03T09:15:65+07:00",
        "2026-12-03T09:15:00+25:00",
    ] {
        assert!(parse_flexible_datetime(Some(raw)).is_none(), "{raw}");
        assert!(cake(raw, "0").transaction_date.is_none(), "{raw}");
    }
    assert_eq!(cake("29/02/2024", "").transaction_date.as_deref(), Some("2024-02-29T00:00:00+07:00"));
    assert!(cake("ND: 29/02/2024", "").transaction_date.is_none());
    assert!(parse_flexible_datetime(Some("29/02/2024")).is_none());
    assert_eq!(parse_flexible_datetime(Some("290224-08:01:02")).as_deref(), Some("2024-02-29T08:01:02+07:00"));
    assert!(parse_flexible_datetime(Some("290225-08:01:02")).is_none());
}

#[test]
fn zero_balance_is_neither_a_missing_value_nor_a_payment() {
    for balance in ["0", "0 VND", "0,00 đ", "0.00 ₫"] {
        let parsed = cake("03/12/2026 09:15", balance);
        assert_eq!(parsed.amount, 50000);
        assert_eq!(parsed.balance_after, Some(0), "{balance}");
    }
    for unknown in ["", "N/A", "0,50 VND"] {
        assert_eq!(cake("03/12/2026 09:15", unknown).balance_after, None);
    }
    assert_eq!(parse_flexible_amount(Some("0 VND")).0, None);
    let exact = "9,007,199,254,740,991 VND";
    let too_large = "9,007,199,254,740,993 VND";
    assert_eq!(parse_numeric_vnd(Some(exact)).0, 9_007_199_254_740_991);
    assert_eq!(parse_numeric_vnd(Some(too_large)).0, 0);
    assert_eq!(parse_flexible_amount(Some(too_large)).0, None);
}

#[test]
fn debit_to_zero_survives_acb_timo_and_generic_banks() {
    for (sender, text) in [
        ("ACB", "ACB: TK 10000001(VND) -50,000 luc 09:15 03/12/2026. So du 0. GD: MAU"),
        ("TIMO", "Tài khoản 10000001 vừa giảm 50.000 VND. Số dư hiện tại: 0 VND"),
        ("VCB", "TK VCB 10000001 -50,000 VND. SD: 0 VND. ND: MAU"),
    ] {
        let tx = parse_bank_notification(sender, None, text, None);
        assert_eq!(tx.amount, 50000, "{sender}");
        assert_eq!(tx.transaction_type, TransactionDirection::Debit, "{sender}");
        assert_eq!(tx.balance_after, Some(0), "{sender}");
    }
    let vcb = |v: &str| parse_bank_notification("VCB", None,
        &format!("TK VCB 10000001 -50,000 VND. SD: {v} VND. ND: MAU"), None);
    assert_eq!(vcb("1,250.00").balance_after, Some(1250));
    assert_eq!(vcb("0,50").balance_after, None);
    let acb = parse_bank_notification("ACB", None,
        "ACB: TK 10000001(VND) -50,000 luc 2024-02-29T17:30:15.250Z. So du 0. GD: MAU 310424-12:00:00", None);
    assert_eq!(acb.transaction_date.as_deref(), Some("2024-03-01T00:30:15.250+07:00"));
}

#[test]
fn template_accepts_explicit_zero_and_keeps_the_timestamp_zone() {
    let cfg = config(json!({
        "name": "Mẫu giao dịch", "mode": "template",
        "template_pattern": "GD: {amount} VND. SD: {balance} VND. Luc: {occurredAt}",
        "required_fields": ["amount", "balance", "occurredAt"]
    }));
    let result = run_universal_parser_engine(
        &json!("GD: -50000 VND. SD: 0 VND. Luc: 2024-02-29T18:15:00Z"),
        Some("sms"), None, None, &cfg, None, &[], &|| 0.0,
    );
    assert!(result.validation.valid);
    assert_eq!(result.normalized.amount, Some(50000.0));
    assert_eq!(result.normalized.balance, Some(0.0));
    assert_eq!(result.normalized.occurred_at.as_deref(), Some("2024-03-01T01:15:00+07:00"));
    assert_eq!(universal_to_legacy_parsed(&result, &[]).balance_after, Some(0));
}

#[test]
fn telegram_seconds_and_ios_cleanup_keep_the_original_message() {
    let tg = |date: i64| adapt_input_source(&json!({"message": {"text": "Mẫu", "date": date}}), None, None);
    assert_eq!(tg(1_704_067_200).occurred_at_hint.as_deref(), Some("2024-01-01T00:00:00.000Z"));
    assert!(tg(9_007_199_254_740_991).occurred_at_hint.is_none());
    let raw = "Chi\u{00a0}–50.000 VND";
    let env = adapt_input_source(&json!({"platform": "ios", "text": raw}), None, None);
    assert_eq!(env.raw_message, raw);
    assert!(env.stripped_ios_noise);
    assert_eq!(env.normalized_text, "Chi -50.000 VND");
    assert_eq!(normalize_notification_input(raw, ""), env.normalized_text);
}

#[test]
fn derived_event_keys_use_normalized_time_and_keep_unknown_balance_distinct() {
    let zoned = cake("2024-02-29T17:30:15Z", "0 VND");
    let local = cake("01/03/24 00:30:15", "0");
    let unknown = cake("01/03/24 00:30:15", "");
    let key = |src: &str, parsed: &ParsedTransactionResult| compute_event_key(src, "", parsed, NOW);
    assert_eq!(key("email", &zoned), key("email", &local));
    assert_ne!(key("email", &zoned), key("email", &unknown));
    assert_ne!(key("email", &zoned), key("manual", &zoned));
    assert_eq!(compute_event_key("email", "fixture-01", &local, NOW), "fixture-01");
}

async fn ingest(db: &SqliteTestDb, id: &str, text: &str) -> IngestBatchResult {
    let mut rng = TestRng::new(318);
    let payload = json!({"message": text, "event_id": id});
    ingest_webhook_json(
        db, &RuntimeEnvConfig::default(), &payload.to_string(), payload.as_object().unwrap(),
        &NoopAiRefineHook, NOW, &mut |bytes| rng.fill(bytes),
    ).await.unwrap()
}

#[test]
fn unmatched_rules_skip_single_and_batch_receipts_without_posting_money() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mut cfg = config(json!({
            "name": "Mẫu ACB", "mode": "regex", "bank_code": "ACB",
            "regex_pattern": r"ACB: TK (?<account>[0-9]+)\(VND\) (?<amount>[+0-9,]+)",
            "include_keywords": ["MAU"]
        }));
        save_universal_parser_config(&db, &cfg, &epoch_ms_to_iso(NOW), NOW).await.unwrap();
        let ok = "ACB: TK 10000001(VND) +50,000 luc 09:15 03/12/2026. So du 50,000. GD: MAU";
        let other = "ACB: TK 10000001(VND) +60,000 luc 09:16 03/12/2026. So du 110,000. GD: KHAC";
        let single = ingest(&db, "single", other).await;
        assert_eq!(single.outcome.status, IngestOutcomeStatus::Skipped);
        assert!(single.outcome.transaction.is_none() && single.pending_dispatches.is_empty());
        let batch = ingest(&db, "batch", &format!("{ok}\n{other}")).await;
        assert_eq!(batch.outcome.batch_count, Some(2));
        assert_eq!(batch.outcome.processed_count, Some(1));
        assert_eq!(batch.pending_dispatches.len(), 1);
        let statuses = batch.outcome.results.unwrap();
        assert_eq!(statuses[0].status, IngestOutcomeStatus::Processed);
        assert_eq!(statuses[0].transaction.as_ref().unwrap().amount, 50000);
        assert_eq!(statuses[1].status, IngestOutcomeStatus::Skipped);
        assert!(statuses[1].transaction.is_none());
        let counts: (i64, i64) = db.conn.borrow().query_row(
            "SELECT (SELECT COUNT(*) FROM transactions),
                    (SELECT COUNT(*) FROM inbound_events WHERE status='skipped' AND length(error_message)>0)",
            [], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(counts, (1, 2));

        cfg.builtin_fallback_enabled = true;
        save_universal_parser_config(&db, &cfg, &epoch_ms_to_iso(NOW), NOW).await.unwrap();
        let fallback = ingest(&db, "fallback", other).await;
        assert_eq!(fallback.outcome.status, IngestOutcomeStatus::Processed);
        assert_eq!(fallback.outcome.transaction.unwrap().amount, 60000);
    });
}
