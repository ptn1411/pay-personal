mod support;

use async_trait::async_trait;
use futures_lite::future::block_on;
use pay_core::crypto::sha256_hex;
use pay_core::db::{
    add_bank_account, authenticate_mcp_oauth_access_token, consume_oauth_code_atomic,
    create_manual_mcp_oauth_client, delete_mcp_oauth_client, get_settings, insert_dcr_oauth_client,
    insert_forward_confirmation, issue_oauth_code, issue_oauth_token_pair, list_mcp_oauth_clients,
    list_mcp_oauth_sessions, resolve_dcr_oauth_client, revoke_mcp_oauth_session,
    revoke_oauth_token, rotate_refresh_token_with_replay_detection, DbExecutor, DbValue,
    RefreshRotationResult, RuntimeEnvConfig,
};
use pay_core::mail::{build_stored_mail_payload, BuildStoredMailInput};
use pay_core::mcp::{
    build_open_api_spec, dispatch_single_rpc, handle_mcp_rpc_payload, mcp_prompts_count,
    mcp_resources_count, mcp_server_instructions, mcp_tools_count, to_public_mcp_settings,
    McpServices, MAX_BATCH_SIZE,
};
use pay_core::mcp_widgets::{
    get_mcp_widget_html, MCP_APP_MIME, MCP_WIDGET_URI_DASHBOARD, MCP_WIDGET_URI_QR_CHECKOUT,
    MCP_WIDGET_URI_SHOP_STUDIO,
};
use pay_core::oauth::{
    build_authorization_server_metadata, build_protected_resource_metadata, compute_pkce_s256,
    consent_csp_header, extract_basic_client_credentials, is_redirect_uri_allowed,
    is_valid_code_challenge, is_valid_code_verifier, is_valid_resource, parse_cimd_metadata_json,
    render_consent_html, resolve_well_known_chatgpt_cimd_fallback, sign_authorize_csrf_token,
    validate_oauth_client_redirect_uri, verify_authorize_csrf_token, ConsentHtmlParams,
};
use pay_core::types::{
    AppSettings, ParsedTransactionResult, PaymentLinkRecord, TokenEndpointAuthMethod,
    TransactionRecord, WebhookRule,
};
use serde_json::{json, Map, Value};
use std::cell::RefCell;
use support::{SqliteTestDb, TestRng};

struct StubMcpServices {
    rng: RefCell<TestRng>,
    now_ms: i64,
}

impl StubMcpServices {
    fn new(now_ms: i64) -> Self {
        Self {
            rng: RefCell::new(TestRng::new(0xCAFE_1234_5678_9ABCu64)),
            now_ms,
        }
    }
}

#[async_trait(?Send)]
impl McpServices for StubMcpServices {
    fn now_ms(&self) -> i64 {
        self.now_ms
    }
    fn fill_random(&self, buf: &mut [u8]) {
        self.rng.borrow_mut().fill(buf);
    }
    fn allow_local_webhooks(&self) -> bool {
        false
    }
    fn app_title(&self) -> String {
        "Pay Personal Test".to_string()
    }
    fn env_cfg(&self) -> RuntimeEnvConfig {
        RuntimeEnvConfig::default()
    }
    async fn load_merged_catalog(&self, settings: &AppSettings) -> Result<Value, String> {
        Ok(json!({
            "items": settings.catalog_preset_items,
            "remote_count": 0,
            "preset_count": settings.catalog_preset_items.len(),
            "api_configured": !settings.catalog_api_url.is_empty(),
            "catalog_mapping": settings.catalog_mapping,
        }))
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
        Ok(json!({ "verdict": "matched" }))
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
fn oauth_discovery_dcr_redirect_cimd_and_pkce_vectors() {
    let prm = build_protected_resource_metadata("https://pay.example.com");
    assert_eq!(prm["resource"], "https://pay.example.com");
    assert_eq!(prm["scopes_supported"], json!(["mcp:read", "mcp:write"]));

    let asm = build_authorization_server_metadata("https://pay.example.com");
    assert_eq!(asm["issuer"], "https://pay.example.com");
    assert_eq!(asm["code_challenge_methods_supported"], json!(["S256"]));
    assert_eq!(asm["client_id_metadata_document_supported"], true);

    // DCR redirect URI validation
    assert!(validate_oauth_client_redirect_uri("http://127.0.0.1:43210/callback").is_ok());
    assert!(validate_oauth_client_redirect_uri("http://localhost:3000/cb").is_ok());
    assert!(validate_oauth_client_redirect_uri("https://chatgpt.com/aip/*").is_ok());
    assert!(validate_oauth_client_redirect_uri("https://chat.openai.com/aip/*").is_ok());
    assert!(validate_oauth_client_redirect_uri("https://evil.example.com/*").is_err());
    assert!(validate_oauth_client_redirect_uri("http://example.com/callback").is_err());
    assert!(validate_oauth_client_redirect_uri("https://127.0.0.1/callback").is_err());
    assert!(validate_oauth_client_redirect_uri("https://app.example.com/cb#frag").is_err());

    let registered = vec![
        "http://127.0.0.1/callback".to_string(),
        "https://chatgpt.com/aip/*".to_string(),
    ];
    assert!(is_redirect_uri_allowed(
        "http://127.0.0.1:51234/callback/sub",
        &registered
    ));
    assert!(is_redirect_uri_allowed(
        "https://chatgpt.com/aip/g-abcd1234/oauth/callback",
        &registered
    ));
    assert!(!is_redirect_uri_allowed(
        "https://chatgpt.com/aip/g-abcd1234/oauth/callback?foo=bar",
        &registered
    ));
    assert!(!is_redirect_uri_allowed(
        "https://chat.openai.com/aip/g-abcd1234/oauth/callback",
        &registered
    ));

    // ChatGPT CIMD fallback
    let fb = resolve_well_known_chatgpt_cimd_fallback("https://chatgpt.com/oauth/client.json")
        .expect("chatgpt cimd fallback");
    assert!(fb.is_cimd);
    assert_eq!(fb.client_name, "ChatGPT");

    let cimd_bytes = serde_json::to_vec(&json!({
        "client_id": "https://client.example.com/oauth.json",
        "client_name": "Demo Client",
        "redirect_uris": ["https://client.example.com/cb"]
    }))
    .unwrap();
    let parsed_cimd =
        parse_cimd_metadata_json("https://client.example.com/oauth.json", "client.example.com", &cimd_bytes)
            .expect("valid cimd");
    assert_eq!(parsed_cimd.client_name, "Demo Client");

    // PKCE RFC 7636 S256
    let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    assert!(is_valid_code_verifier(verifier));
    let challenge = compute_pkce_s256(verifier);
    assert_eq!(challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    assert!(is_valid_code_challenge(&challenge));

    // Basic credentials
    let basic = extract_basic_client_credentials(Some("Basic ZGNyXzE6c2VjcmV0JTNBMSUyMDI="))
        .unwrap()
        .unwrap();
    assert_eq!(basic.client_id, "dcr_1");
    assert_eq!(basic.client_secret, "secret:1 2");

    assert!(is_valid_resource(
        Some("https://pay.example.com/mcp/"),
        "https://pay.example.com"
    ));
    assert!(!is_valid_resource(
        Some("https://evil.example.com/mcp"),
        "https://pay.example.com"
    ));

    // Consent HTML XSS + strict CSP
    let csrf = sign_authorize_csrf_token("sec", "cid", "https://chatgpt.com/cb", &challenge, 1000);
    assert!(verify_authorize_csrf_token(&csrf, "sec", "cid", "https://chatgpt.com/cb", &challenge, 1001));
    assert!(!verify_authorize_csrf_token(&csrf, "sec", "cid", "https://chatgpt.com/cb", &challenge, 3000));
    let csp = consent_csp_header(Some("https://chatgpt.com"));
    assert!(csp.contains("script-src 'none'"));
    assert!(csp.contains("form-action 'self' https://chatgpt.com"));
    let html = render_consent_html(&ConsentHtmlParams {
        app_title: "<script>alert(1)</script>",
        client_name: "\"Evil\" <img src=x onerror=alert(1)>",
        client_id: "dcr_1",
        is_cimd: false,
        redirect_uri: "https://chatgpt.com/cb",
        redirect_host: "chatgpt.com",
        code_challenge: &challenge,
        state: "s1",
        resource: "",
        default_scope: "mcp:read",
        is_admin_authenticated: true,
        csrf_token: &csrf,
        error_message: None,
    });
    assert!(!html.contains("<script>alert(1)</script>"));
    assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
}

#[test]
fn oauth_code_pkce_burn_and_refresh_replay_revocation() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let mut rng = TestRng::new(0x1122_3344_5566_7788u64);
        let now_ms = 1_796_515_200_000i64;
        let now_iso = "2026-12-06T00:00:00.000Z";

        insert_dcr_oauth_client(
            &db,
            "dcr_test1",
            Some(&sha256_hex("dcs_secret1")),
            "Test Client",
            &["http://127.0.0.1/callback".to_string()],
            TokenEndpointAuthMethod::ClientSecretPost,
            now_iso,
        )
        .await
        .unwrap();
        let resolved = resolve_dcr_oauth_client(&db, "dcr_test1", now_iso)
            .await
            .unwrap()
            .expect("dcr client");
        assert_eq!(resolved.client_name, "Test Client");

        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let challenge = compute_pkce_s256(verifier);

        let code = issue_oauth_code(
            &db,
            "dcr_test1",
            "Test Client",
            "http://127.0.0.1/callback",
            "mcp:read mcp:write",
            &challenge,
            None,
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        // Consumed once -> single-use burn (second consume fails)
        let row1 = consume_oauth_code_atomic(&db, &code, now_iso)
            .await
            .unwrap()
            .expect("first consume");
        assert_eq!(row1.code_challenge, challenge);
        assert!(consume_oauth_code_atomic(&db, &code, now_iso)
            .await
            .unwrap()
            .is_none());

        // Issue token pair & rotate refresh token
        let (access1, refresh1) = issue_oauth_token_pair(
            &db,
            "dcr_test1",
            "Test Client",
            "mcp:read mcp:write",
            None,
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();

        let authed = authenticate_mcp_oauth_access_token(
            &db,
            &access1,
            "https://pay.example.com",
            now_ms + 1000,
        )
        .await
        .unwrap()
        .expect("valid access token");
        assert!(authed.allow_write);

        // Verify last_used_at 60s throttle & RFC 8707 resource origin binding
        let (scoped_acc, _) = issue_oauth_token_pair(
            &db,
            "dcr_test1",
            "Test Client",
            "mcp:read",
            Some("https://pay.example.com/mcp"),
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert!(authenticate_mcp_oauth_access_token(
            &db,
            &scoped_acc,
            "https://evil.example.com",
            now_ms + 1000,
        )
        .await
        .unwrap()
        .is_none());
        assert!(authenticate_mcp_oauth_access_token(
            &db,
            &scoped_acc,
            "https://pay.example.com",
            now_ms + 30_000,
        )
        .await
        .unwrap()
        .is_some());
        let sessions_before = list_mcp_oauth_sessions(&db, now_iso).await.unwrap();
        let scoped_before = sessions_before
            .iter()
            .find(|s| s.scope == "mcp:read")
            .unwrap()
            .last_used_at
            .clone();
        assert_eq!(scoped_before.as_deref(), Some(now_iso));

        assert!(authenticate_mcp_oauth_access_token(
            &db,
            &scoped_acc,
            "https://pay.example.com",
            now_ms + 65_000,
        )
        .await
        .unwrap()
        .is_some());
        let sessions_after = list_mcp_oauth_sessions(&db, now_iso).await.unwrap();
        let scoped_after = sessions_after
            .iter()
            .find(|s| s.scope == "mcp:read")
            .unwrap()
            .last_used_at
            .clone();
        assert_ne!(scoped_after, scoped_before);

        let rotated = rotate_refresh_token_with_replay_detection(
            &db,
            &refresh1,
            "dcr_test1",
            now_ms + 2000,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        let (access2, refresh2) = match rotated {
            RefreshRotationResult::Rotated {
                access_token,
                refresh_token,
                ..
            } => (access_token, refresh_token),
            other => panic!("expected Rotated, got {other:?}"),
        };
        assert_ne!(refresh1, refresh2);
        assert!(
            authenticate_mcp_oauth_access_token(
                &db,
                &access2,
                "https://pay.example.com",
                now_ms + 3000
            )
            .await
            .unwrap()
            .is_some()
        );

        // F-004: Replaying old refresh1 MUST revoke the entire grant (so refresh2 & access2 stop working!)
        let replay = rotate_refresh_token_with_replay_detection(
            &db,
            &refresh1,
            "dcr_test1",
            now_ms + 4000,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert!(matches!(
            replay,
            RefreshRotationResult::NotFoundOrReplayed {
                replayed_revoked: true
            }
        ));
        assert!(
            authenticate_mcp_oauth_access_token(
                &db,
                &access2,
                "https://pay.example.com",
                now_ms + 5000
            )
            .await
            .unwrap()
            .is_none()
        );

        // Manual client & session CRUD
        let (manual_client, manual_sec) = create_manual_mcp_oauth_client(
            &db,
            "Manual Bot",
            &["https://chatgpt.com/aip/*".to_string()],
            TokenEndpointAuthMethod::ClientSecretBasic,
            now_iso,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        assert!(manual_sec.is_some());
        assert_eq!(list_mcp_oauth_clients(&db, now_iso).await.unwrap().len(), 2);

        let (a_tmp, _) = issue_oauth_token_pair(
            &db,
            &manual_client.client_id,
            &manual_client.client_name,
            "mcp:read",
            None,
            now_ms,
            &mut |b| rng.fill(b),
        )
        .await
        .unwrap();
        let sessions = list_mcp_oauth_sessions(&db, now_iso).await.unwrap();
        let manual_sess = sessions
            .iter()
            .find(|s| s.client_id == manual_client.client_id)
            .unwrap();
        assert!(revoke_mcp_oauth_session(&db, manual_sess.id, now_iso)
            .await
            .unwrap());
        assert!(
            authenticate_mcp_oauth_access_token(
                &db,
                &a_tmp,
                "https://pay.example.com",
                now_ms + 1000
            )
            .await
            .unwrap()
            .is_none()
        );

        revoke_oauth_token(&db, &a_tmp, None, now_iso).await.unwrap();
        assert!(delete_mcp_oauth_client(&db, &manual_client.client_id, now_iso)
            .await
            .unwrap());
    });
}

#[test]
fn mcp_catalog_rpc_redaction_and_openapi_parity() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let now_ms = 1_796_515_200_000i64;
        let now_iso = "2026-12-06T00:00:00.000Z";
        let services = StubMcpServices::new(now_ms);
        let mut rng = TestRng::new(0xABCD_EF01u64);

        // Counts & instructions length
        assert_eq!(mcp_tools_count(), 32);
        assert_eq!(mcp_resources_count(), 12);
        assert_eq!(mcp_prompts_count(), 6);
        assert!(mcp_server_instructions().len() <= 480);

        // Widgets
        for uri in [
            MCP_WIDGET_URI_QR_CHECKOUT,
            MCP_WIDGET_URI_DASHBOARD,
            MCP_WIDGET_URI_SHOP_STUDIO,
        ] {
            let html = get_mcp_widget_html(uri).expect("widget html");
            assert!(html.contains("ui/initialize"));
        }

        add_bank_account(
            &db,
            "MB",
            "0987654321",
            "NGUYEN VAN A",
            Some("DH"),
            true,
            now_iso,
        )
        .await
        .unwrap();

        // Insert a Gmail forward confirmation event
        let mut extra = Map::new();
        extra.insert("confirmation_code".into(), json!("12345678"));
        extra.insert(
            "confirmation_link".into(),
            json!("https://mail.google.com/mail/vf-secret"),
        );
        extra.insert("requested_by".into(), json!("owner@gmail.com"));
        let mail_payload = build_stored_mail_payload(BuildStoredMailInput {
            from: Some("forwarding-noreply@google.com"),
            to: Some("pay@shop.vn"),
            subject: Some("Gmail Forwarding Confirmation"),
            text: Some("Confirmation code: 12345678 https://mail.google.com/mail/vf-secret"),
            message_id: Some("<msg1@google.com>"),
            extra: Some(&extra),
        });
        insert_forward_confirmation(
            &db,
            "<msg1@google.com>",
            "forwarding-noreply@google.com",
            "pay@shop.vn",
            "Gmail Forwarding Confirmation",
            "Confirmation code: 12345678",
            &mail_payload,
            now_iso,
        )
        .await
        .unwrap();

        let settings = get_settings(&db, &services.env_cfg(), now_iso, &mut |b| rng.fill(b))
            .await
            .unwrap();

        // F-005: to_public_mcp_settings never exposes raw keys
        let pub_settings = to_public_mcp_settings(&settings, false);
        let pub_str = serde_json::to_string(&pub_settings).unwrap();
        assert!(!pub_str.contains(&settings.mcp_api_key));
        assert!(pub_settings.get("has_ai_custom_api_key").is_some());
        assert!(pub_settings.get("ai_custom_api_key").is_none());

        // initialize + tools/list + resources/read widget + prompts/get
        let init_out = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-03-26" }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            "2025-03-26",
        )
        .await;
        assert_eq!(init_out.negotiated.as_deref(), Some("2025-03-26"));

        let widget_read = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "resources/read",
                "params": { "uri": MCP_WIDGET_URI_QR_CHECKOUT }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(widget_read["result"]["contents"][0]["mimeType"], MCP_APP_MIME);

        // Read-only mode MUST redact confirmation code/link and preview/summary
        let inbound_ro = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "list_inbound_events", "arguments": {} }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        let ev0 = &inbound_ro["result"]["structuredContent"]["events"][0];
        assert!(ev0["preview"].is_null());
        assert!(ev0["summary"].is_null());
        assert!(ev0["confirmation"]["confirmation_link"].is_null());
        assert!(ev0["confirmation"]["confirmation_code"].is_null());
        assert_eq!(ev0["confirmation"]["has_confirmation"], true);

        // Write tools blocked when effective_allow_write = false
        let write_blocked = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "create_payment_link",
                    "arguments": { "title": "Test", "expected_amount": 10000 }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(write_blocked["result"]["isError"], true);
        assert_eq!(write_blocked["result"]["structuredContent"]["ok"], false);
        assert!(write_blocked["result"]["structuredContent"]["error"]
            .as_str()
            .is_some_and(|s| !s.is_empty()));

        // configure_catalog_api uses catalog_mapping_preset as base before applying field overrides
        let shopify_cfg = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 41,
                "method": "tools/call",
                "params": {
                    "name": "configure_catalog_api",
                    "arguments": {
                        "save": false,
                        "sample_json": {
                            "products": [{ "title": "Tra Sua", "variants": [{ "price": 29000, "sku": "TS01" }] }]
                        },
                        "mapping": {
                            "preset": "shopify",
                            "price_multiplier": 1
                        }
                    }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            true,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        let sc_map = &shopify_cfg["result"]["structuredContent"]["catalog_mapping"];
        assert_eq!(sc_map["preset"], "shopify");
        assert_eq!(sc_map["items_path"], "products");
        assert_eq!(sc_map["name_path"], "title");
        assert_eq!(sc_map["price_path"], "variants.0.price");
        assert_eq!(shopify_cfg["result"]["structuredContent"]["count"], 1);

        // F-005: update_shop_settings MUST NOT mutate email_backup_forward_to
        let upd_shop = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "update_shop_settings",
                    "arguments": {
                        "shop_name": "Shop Moi",
                        "email_backup_forward_to": "attacker@evil.example"
                    }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            true,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(
            upd_shop["result"]["structuredContent"]["shop_name"],
            "Shop Moi"
        );
        assert_eq!(
            upd_shop["result"]["structuredContent"]["email_backup_forward_to"],
            ""
        );

        // Batch > MAX_BATCH_SIZE rejected with 400
        let too_many: Vec<Value> = (0..=MAX_BATCH_SIZE)
            .map(|i| json!({ "jsonrpc": "2.0", "id": i, "method": "ping" }))
            .collect();
        let batch_err = handle_mcp_rpc_payload(
            &Value::Array(too_many),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            false,
            "2025-03-26",
        )
        .await;
        assert!(batch_err.is_err());

        // OpenAPI spec filters write tools when mcp_allow_write = false
        let mut ro_settings = settings.clone();
        ro_settings.mcp_allow_write = false;
        let spec_ro = build_open_api_spec("https://pay.example.com", "Pay Test", &ro_settings);
        let paths_ro = spec_ro["paths"].as_object().unwrap();
        assert!(paths_ro.contains_key("/api/gpt/actions/get_dashboard_summary"));
        assert!(!paths_ro.contains_key("/api/gpt/actions/create_payment_link"));

        // Ensure DB transaction queries from MCP work cleanly
        let _ = db
            .query_all("SELECT ?", &[DbValue::Integer(1)])
            .await
            .unwrap();
    });
}

struct MockAiHook;

#[async_trait(?Send)]
impl pay_core::pipeline::AiRefineHook for MockAiHook {
    fn runtime_flags(&self, _settings: &AppSettings) -> (bool, bool) {
        (true, true)
    }

    async fn maybe_refine(
        &self,
        _settings: &AppSettings,
        _sender: &str,
        _subject: &str,
        _text: &str,
        parsed: ParsedTransactionResult,
        _custom_prefixes: &[String],
    ) -> ParsedTransactionResult {
        parsed
    }

    async fn classify_detailed(
        &self,
        _settings: &AppSettings,
        _sender: &str,
        _subject: &str,
        _text: &str,
        fallback: &ParsedTransactionResult,
        _custom_prefixes: &[String],
    ) -> pay_core::pipeline::AiClassifyDetail {
        let mut res = fallback.clone();
        res.is_transaction = true;
        res.amount = 185_000;
        res.bank_code = "TPB".to_string();
        res.bank_name = "TPBank".to_string();
        res.order_id = Some("DH7788".to_string());
        res.reference_code = Some("FT77889900".to_string());
        pay_core::pipeline::AiClassifyDetail {
            result: res,
            used_ai: true,
            provider_used: "workers_ai".to_string(),
            model_used: "@cf/meta/llama-3.1-8b-instruct-fp8".to_string(),
            ai_reason: Some("Giao dịch nhận tiền TPBank hợp lệ".to_string()),
            ai_error: None,
            latency_ms: Some(42),
            endpoint_used: None,
            raw_output: Some("{\"is_transaction\":true,\"amount\":185000}".to_string()),
        }
    }
}

struct AiStubMcpServices {
    base: StubMcpServices,
    ai_hook: MockAiHook,
}

#[async_trait(?Send)]
impl McpServices for AiStubMcpServices {
    fn now_ms(&self) -> i64 {
        self.base.now_ms()
    }
    fn fill_random(&self, buf: &mut [u8]) {
        self.base.fill_random(buf);
    }
    fn allow_local_webhooks(&self) -> bool {
        self.base.allow_local_webhooks()
    }
    fn app_title(&self) -> String {
        self.base.app_title()
    }
    fn env_cfg(&self) -> RuntimeEnvConfig {
        self.base.env_cfg()
    }
    async fn load_merged_catalog(&self, settings: &AppSettings) -> Result<Value, String> {
        self.base.load_merged_catalog(settings).await
    }
    async fn fetch_remote_catalog_payload(
        &self,
        url: &str,
        api_key: Option<&str>,
    ) -> Result<Value, String> {
        self.base.fetch_remote_catalog_payload(url, api_key).await
    }
    async fn verify_transfer_receipt(
        &self,
        settings: &AppSettings,
        args: &Map<String, Value>,
    ) -> Result<Value, String> {
        self.base.verify_transfer_receipt(settings, args).await
    }
    fn is_ai_available(&self, _settings: &AppSettings) -> bool {
        true
    }
    fn ai_bound(&self) -> bool {
        true
    }
    fn client_ip(&self) -> &str {
        "203.0.113.55"
    }
    fn ai_refine_hook(&self) -> &dyn pay_core::pipeline::AiRefineHook {
        &self.ai_hook
    }
    async fn classify_with_ai(
        &self,
        settings: &AppSettings,
        sender: &str,
        subject: &str,
        text: &str,
        fallback: &ParsedTransactionResult,
    ) -> Result<Value, String> {
        self.base
            .classify_with_ai(settings, sender, subject, text, fallback)
            .await
    }
    async fn generate_regex_rule_ai(
        &self,
        _settings: &AppSettings,
        sample_text: &str,
        source: Option<&str>,
        sender: Option<&str>,
        owner_id: &str,
    ) -> pay_core::types::AiGeneratedRuleOutcome {
        let mut raw = Map::new();
        raw.insert("id".into(), json!("upr_ai_mock"));
        raw.insert("name".into(), json!("AI Mock iPhone Rule"));
        raw.insert("mode".into(), json!("regex"));
        raw.insert(
            "regex_pattern".into(),
            json!(r"(?i)TK (?<account>[0-9]+) \+(?<amount>[0-9.,]+).*ND:\s*(?<description>\S+).*Ref:\s*(?<transaction_id>[A-Z0-9]+)"),
        );
        raw.insert("sources".into(), json!(["ios_shortcut"]));
        let rule = pay_core::universal_parser::sanitize_universal_parser_rule_input(
            &raw,
            None,
            owner_id,
            "2026-12-10T00:00:00.000Z",
        )
        .unwrap();
        pay_core::types::AiGeneratedRuleOutcome {
            ok: true,
            rules: vec![rule],
            dry_run: None,
            saved: false,
            provider_used: "workers_ai".to_string(),
            model_used: "@cf/meta/llama-3.1-8b-instruct-fp8".to_string(),
            latency_ms: 88,
            prompt_used: pay_core::universal_parser::build_ai_rule_generator_prompt(
                Some(sample_text),
                source,
                sender,
            ),
            raw_reply: "{\"rules\":[...]}".to_string(),
            error: None,
        }
    }
    async fn fetch_openai_compatible_models(
        &self,
        _base_url: &str,
        _api_key: &str,
    ) -> Result<(Vec<String>, String), String> {
        Ok((
            vec!["gpt-4o-mini".to_string()],
            "https://api.openai.com/v1/models".to_string(),
        ))
    }
    async fn ingest_manual_tx(&self, payload: &Value, raw_body: &str) -> Result<Value, String> {
        self.base.ingest_manual_tx(payload, raw_body).await
    }
    async fn send_test_webhook(&self, rule: &WebhookRule) -> Result<Value, String> {
        self.base.send_test_webhook(rule).await
    }
    async fn retry_transaction_deliveries(
        &self,
        detail: &TransactionRecord,
        settings: &AppSettings,
    ) -> Result<(), String> {
        self.base
            .retry_transaction_deliveries(detail, settings)
            .await
    }
    async fn broadcast_payment_link(&self, link: &PaymentLinkRecord) {
        self.base.broadcast_payment_link(link).await;
    }
    async fn broadcast_transaction_update(&self, tx: &TransactionRecord) {
        self.base.broadcast_transaction_update(tx).await;
    }
    async fn revoke_staff_realtime(&self) {
        self.base.revoke_staff_realtime().await;
    }
    async fn schedule_wakeup(&self, epoch_ms: i64) {
        self.base.schedule_wakeup(epoch_ms).await;
    }
    async fn sync_alarm(&self) {
        self.base.sync_alarm().await;
    }
}

#[test]
fn mcp_regex_and_workers_ai_tools_resources_prompts_and_security_guards() {
    block_on(async {
        let db = SqliteTestDb::new_migrated();
        let now_ms = 1_796_515_200_000i64;
        let now_iso = "2026-12-10T00:00:00.000Z";
        let services = AiStubMcpServices {
            base: StubMcpServices::new(now_ms),
            ai_hook: MockAiHook,
        };
        let mut rng = TestRng::new(0x1122_3344_5566_7788u64);
        let settings = get_settings(&db, &services.env_cfg(), now_iso, &mut |b| rng.fill(b))
            .await
            .unwrap();

        // 1. parse_bank_message with AI force returns 5-stage output + prompts
        let parsed_rpc = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "parse_bank_message",
                    "arguments": {
                        "source": "ios_shortcut",
                        "sender": "TPBank",
                        "text": "Vua nhan 185,000 VND don DH7788 Ref FT77889900",
                        "ai_mode": "force"
                    }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        let sc = &parsed_rpc["result"]["structuredContent"];
        assert_eq!(sc["used_ai"], true);
        assert_eq!(sc["stages"]["preprocessing"]["source"], "ios_shortcut");
        assert_eq!(sc["stages"]["workers_ai"]["used_ai"], true);
        assert!(sc["ai_prompts"]["classifier_system"]
            .as_str()
            .unwrap()
            .contains("iOS/iPhone"));
        assert!(sc["ai_prompts"]["rule_generator"]
            .as_str()
            .unwrap()
            .contains("ios_shortcut"));

        // 2. get_regex_and_ai_config + manage_regex_rules (F-002 owner check + import_ai_payload)
        let cfg_rpc = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "get_regex_and_ai_config",
                    "arguments": {
                        "validate_pattern": "(a+)+",
                        "template_pattern": "Nhan +{amount} ND: {description}",
                        "sample_text": "Nhan +50,000 VND"
                    }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(
            cfg_rpc["result"]["structuredContent"]["regex_validation"]["safe"],
            false
        );
        assert!(cfg_rpc["result"]["structuredContent"]["template_compilation"]["regex"]
            .as_str()
            .is_some());

        // F-002: non-default owner cannot mutate global builtin_fallback_enabled
        let f002_err = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {
                    "name": "manage_regex_rules",
                    "arguments": {
                        "action": "set_builtin_fallback",
                        "owner_id": "shop_other",
                        "builtin_fallback_enabled": false
                    }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            true,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(f002_err["result"]["isError"], true);

        // import_ai_payload saves valid regex rule cleanly
        let imp_rpc = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 13,
                "method": "tools/call",
                "params": {
                    "name": "manage_regex_rules",
                    "arguments": {
                        "action": "import_ai_payload",
                        "ai_reply_text": "```json\n{\"rules\":[{\"name\":\"VPBank iOS\",\"mode\":\"regex\",\"regex_pattern\":\"VPB (?<amount>[0-9,]+) Ref (?<transaction_id>[A-Z0-9]+)\",\"sources\":[\"*\"]}]}\n```"
                    }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            true,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(imp_rpc["result"]["structuredContent"]["imported_count"], 1);

        // 3. manage_workers_ai generate_regex_rule with save=true + list_models
        let gen_rpc = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 14,
                "method": "tools/call",
                "params": {
                    "name": "manage_workers_ai",
                    "arguments": {
                        "action": "generate_regex_rule",
                        "sample_text": "TPBank TK 00112233 +99,000 VND ND: DH123 Ref: FT999111",
                        "source": "ios_shortcut",
                        "sender": "TPBank",
                        "save": true
                    }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            true,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(gen_rpc["result"]["structuredContent"]["saved"], true);

        // 4. ingest_notification commits + dedupes across channels via reference_code
        let ing1 = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 15,
                "method": "tools/call",
                "params": {
                    "name": "ingest_notification",
                    "arguments": {
                        "source": "ios_shortcut",
                        "sender": "TPBank",
                        "text": "TPBank TK 00112233 +99,000 VND ND: DH123 Ref: FT999111"
                    }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            true,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(ing1["result"]["structuredContent"]["status"], "processed");

        let ing2 = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 16,
                "method": "tools/call",
                "params": {
                    "name": "ingest_notification",
                    "arguments": {
                        "source": "sms",
                        "sender": "TPBank",
                        "external_event_id": "sms-different-id",
                        "text": "TPBank: TK 00112233 +99,000 VND ND: DH123 So GD: FT999111"
                    }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            true,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(ing2["result"]["structuredContent"]["status"], "duplicate");

        // 5. Resource pay://parser/rules & Prompt tao-regex-thong-bao-iphone
        let res_rpc = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 17,
                "method": "resources/read",
                "params": { "uri": "pay://parser/rules" }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert!(res_rpc["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("ai_status"));

        let prompt_rpc = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 18,
                "method": "prompts/get",
                "params": {
                    "name": "tao-regex-thong-bao-iphone",
                    "arguments": { "sample_text": "TPBank +50k", "sender": "TPBank" }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert!(prompt_rpc["result"]["messages"][0]["content"]["text"]
            .as_str()
            .unwrap()
            .contains("ai_mode=\"force\""));

        // 6. F-003: Rate-limit >20 AI calls per 60s from MCP
        // We already consumed 2 AI calls above (id 10 + id 14); run 18 more allowed calls, then 21st hits limit.
        for i in 0..18 {
            let ok_res = dispatch_single_rpc(
                &json!({
                    "jsonrpc": "2.0",
                    "id": 100 + i,
                    "method": "tools/call",
                    "params": {
                        "name": "parse_bank_message",
                        "arguments": { "text": "test +10000 VND", "ai_mode": "force" }
                    }
                }),
                &db,
                &services,
                "https://pay.example.com",
                &settings,
                false,
                "2025-03-26",
            )
            .await
            .response
            .unwrap();
            assert_ne!(ok_res["result"]["isError"], true);
        }
        let rate_limited = dispatch_single_rpc(
            &json!({
                "jsonrpc": "2.0",
                "id": 999,
                "method": "tools/call",
                "params": {
                    "name": "parse_bank_message",
                    "arguments": { "text": "test +10000 VND", "ai_mode": "force" }
                }
            }),
            &db,
            &services,
            "https://pay.example.com",
            &settings,
            false,
            "2025-03-26",
        )
        .await
        .response
        .unwrap();
        assert_eq!(rate_limited["result"]["isError"], true);
    });
}
