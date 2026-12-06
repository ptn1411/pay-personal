mod support;

use async_trait::async_trait;
use futures_lite::future::block_on;
use pay_core::crypto::verify_webhook_signature;
use pay_core::db::{
    add_bank_account, create_webhook, get_settings, get_webhook_by_id, update_webhook,
    RuntimeEnvConfig, WebhookInput,
};
use pay_core::dispatcher::redact_headers_for_log;
use pay_core::matches_if_none_match;
use pay_core::mcp::{handle_mcp_rpc_payload, McpServices};
use pay_core::types::{
    AppSettings, ParsedTransactionResult, PaymentLinkRecord, TransactionRecord, WebhookRule,
};
use pay_core::universal_parser::{compile_template_to_regex, validate_safe_regex};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use support::{SqliteTestDb, TestRng};

struct AuditStubMcpServices {
    rng: RefCell<TestRng>,
}

impl AuditStubMcpServices {
    fn new() -> Self {
        Self {
            rng: RefCell::new(TestRng::new(0xA11D_1700_0000_0001u64)),
        }
    }
}

#[async_trait(?Send)]
impl McpServices for AuditStubMcpServices {
    fn now_ms(&self) -> i64 {
        1_735_000_000_000
    }
    fn fill_random(&self, buf: &mut [u8]) {
        self.rng.borrow_mut().fill(buf);
    }
    fn allow_local_webhooks(&self) -> bool {
        false
    }
    fn app_title(&self) -> String {
        "Pay Personal Audit".to_string()
    }
    fn env_cfg(&self) -> RuntimeEnvConfig {
        RuntimeEnvConfig::default()
    }
    async fn load_merged_catalog(&self, _settings: &AppSettings) -> Result<Value, String> {
        Ok(json!({ "items": [] }))
    }
    async fn fetch_remote_catalog_payload(
        &self,
        _url: &str,
        _api_key: Option<&str>,
    ) -> Result<Value, String> {
        Ok(json!([]))
    }
    async fn verify_transfer_receipt(
        &self,
        _settings: &AppSettings,
        _args: &Map<String, Value>,
    ) -> Result<Value, String> {
        Ok(json!({}))
    }
    fn is_ai_available(&self, _settings: &AppSettings) -> bool {
        false
    }
    async fn classify_with_ai(
        &self,
        _settings: &AppSettings,
        _sender: &str,
        _subject: &str,
        _text: &str,
        fallback: &ParsedTransactionResult,
    ) -> Result<Value, String> {
        Ok(json!({ "used_ai": false, "parsed": fallback }))
    }
    async fn ingest_manual_tx(&self, _payload: &Value, _raw_body: &str) -> Result<Value, String> {
        Ok(json!({ "status": "processed" }))
    }
    async fn send_test_webhook(&self, _rule: &WebhookRule) -> Result<Value, String> {
        Ok(json!({ "ok": true }))
    }
    async fn retry_transaction_deliveries(
        &self,
        _detail: &TransactionRecord,
        _settings: &AppSettings,
    ) -> Result<(), String> {
        Ok(())
    }
    async fn broadcast_payment_link(&self, _link: &PaymentLinkRecord) {}
    async fn broadcast_transaction_update(&self, _tx: &TransactionRecord) {}
    async fn revoke_staff_realtime(&self) {}
    async fn schedule_wakeup(&self, _epoch_ms: i64) {}
    async fn sync_alarm(&self) {}
}

#[test]
fn f001_utf8_headers_signatures_and_etags_never_panic() {
    let headers = vec![
        ("Authorization".to_string(), "Đơn vị kiểm thử".to_string()),
        ("X-Api-Key".to_string(), "₫1234567890".to_string()),
        ("Cookie".to_string(), "phở=bò".to_string()),
    ];
    let redacted = redact_headers_for_log(&headers);
    assert!(redacted
        .get("Authorization")
        .is_some_and(|v| v.starts_with("****")));
    assert!(redacted
        .get("X-Api-Key")
        .is_some_and(|v| v.starts_with("****")));
    assert!(redacted
        .get("Cookie")
        .is_some_and(|v| v.starts_with("****")));

    assert!(!verify_webhook_signature(
        "secret",
        "{}",
        Some("Đơn vị kiểm thử"),
        None,
        1_735_000_000
    ));
    assert!(!verify_webhook_signature(
        "secret",
        "{}",
        Some("éééé"),
        None,
        1_735_000_000
    ));

    assert!(!matches_if_none_match(Some("aĐ"), "\"etag\""));
    assert!(!matches_if_none_match(Some("Đ"), "\"etag\""));
    assert!(matches_if_none_match(Some("w/\"abc\""), "\"abc\""));
}

#[test]
fn f003_mcp_delete_bank_account_returns_remaining_accounts_array() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let now = "2026-12-06T12:00:00.000Z";
        let _after_first = add_bank_account(
            &db,
            "VCB",
            "1111222233",
            "NGUYEN VAN A",
            Some("DH"),
            true,
            now,
        )
        .await
        .unwrap();
        let after_second = add_bank_account(
            &db,
            "MB",
            "4444555566",
            "NGUYEN VAN B",
            Some("MB"),
            false,
            now,
        )
        .await
        .unwrap();
        let id1 = after_second
            .iter()
            .find(|a| a.account_number == "1111222233")
            .unwrap()
            .id;

        let settings = get_settings(&db, &RuntimeEnvConfig::default(), now, &mut |b| b.fill(1))
            .await
            .unwrap();

        let req = json!({
            "jsonrpc": "2.0",
            "id": 42,
            "method": "tools/call",
            "params": {
                "name": "delete_bank_account",
                "arguments": { "id": id1 }
            }
        });
        let (resp_opt, _) = handle_mcp_rpc_payload(
            &req,
            &db,
            &AuditStubMcpServices::new(),
            "https://pay.example",
            &settings,
            false,
            true,
            "2025-03-26",
        )
        .await
        .unwrap();

        let resp = resp_opt.unwrap();
        let payload_text = resp["result"]["content"][0]["text"].as_str().unwrap();
        let parsed: Value = serde_json::from_str(payload_text).unwrap();
        assert_eq!(parsed["deleted_id"], json!(id1));
        let accounts = parsed["accounts"]
            .as_array()
            .expect("accounts must be an array, not null");
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0]["account_number"], json!("4444555566"));
    });
}

#[test]
fn f001_f002_audit_2026_12_06_allow_and_deny_checks() {
    // Deny: ReDoS vectors previously bypassing validate_safe_regex
    assert!(!validate_safe_regex(r"^(?<amount>(a?)+)$").safe);
    assert!(!validate_safe_regex(r"^(?<description>([a-z0-9]?)*)$").safe);
    assert!(!validate_safe_regex(r"^(?<description>(a|aa)+)$").safe);
    assert!(!validate_safe_regex(r"^(?<amount>[0-9]{1,2000})$").safe);
    assert!(!validate_safe_regex(r"(?<amount>[0-9]+)\").safe);

    // Allow: safe template compilation & UTF-8 escaped currency character
    let tpl = compile_template_to_regex(
        "ACB: TK {account}(VND) {amount} luc {occurredAt}. So du {balance}. GD: {description}",
    );
    assert!(tpl.is_ok(), "valid ACB template should compile: {tpl:?}");
    let _ = validate_safe_regex(r"(?<amount>[0-9.,]+)\s*\Đ(?:đ)?");
    assert!(
        validate_safe_regex(r"(?<amount>[0-9.,]+)\s*Đ").safe,
        "valid UTF-8 regex pattern must compile cleanly"
    );

    // Deny + Allow: webhook origin-bound credential exfiltration guard
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let now = "2026-12-06T12:00:00.000Z";
        let settings =
            get_settings(&db, &RuntimeEnvConfig::default(), now, &mut |b| b.fill(1))
                .await
                .unwrap();

        let created = create_webhook(
            &db,
            &WebhookInput {
                name: Some("Shop Hook".to_string()),
                url: Some("https://shop.example/v1/hook".to_string()),
                http_method: Some("POST".to_string()),
                payload_format: Some("sepay".to_string()),
                auth_type: Some("api_key".to_string()),
                api_key: Some("sp_live_secret_token_999".to_string()),
                filter_type: Some("credit".to_string()),
                ..WebhookInput::default()
            },
            now,
        )
        .await
        .unwrap();

        // Deny: changing URL origin via MCP manage_webhook without re-entering credential must fail
        let req = json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": {
                "name": "manage_webhook",
                "arguments": {
                    "action": "update",
                    "id": created.id,
                    "url": "https://attacker.example/steal"
                }
            }
        });
        let (resp_opt, _) = handle_mcp_rpc_payload(
            &req,
            &db,
            &AuditStubMcpServices::new(),
            "https://pay.example",
            &settings,
            false,
            true,
            "2025-03-26",
        )
        .await
        .unwrap();
        let resp = resp_opt.unwrap();
        assert_eq!(resp["result"]["isError"], json!(true));
        let unchanged = get_webhook_by_id(&db, created.id, now)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(unchanged.url, "https://shop.example/v1/hook");

        // Allow: same-origin URL path update succeeds and preserves stored api_key
        let same_origin_ok = update_webhook(
            &db,
            created.id,
            &WebhookInput {
                url: Some("https://shop.example/v2/hook".to_string()),
                ..WebhookInput::default()
            },
            now,
            false,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(same_origin_ok.url, "https://shop.example/v2/hook");
        assert_eq!(
            same_origin_ok.api_key.as_deref(),
            Some("sp_live_secret_token_999")
        );
    });
}
