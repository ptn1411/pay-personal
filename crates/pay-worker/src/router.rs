use axum::body::Body;
use axum::extract::FromRequestParts;
use axum::routing::{any, delete, get, options, patch, post, put};
use axum::Router;
use http::{header, HeaderValue, Method, Request, Response, StatusCode};
use std::cell::OnceCell;
use std::sync::Arc;

#[derive(Clone)]
pub struct State<T>(pub T);

impl<S, T> FromRequestParts<S> for State<T>
where
    S: Send + Sync,
    T: Clone + Send + Sync + 'static,
{
    type Rejection = StatusCode;

    async fn from_request_parts(
        parts: &mut http::request::Parts,
        _state: &S,
    ) -> Result<Self, Self::Rejection> {
        parts
            .extensions
            .get::<T>()
            .cloned()
            .map(State)
            .ok_or(StatusCode::INTERNAL_SERVER_ERROR)
    }
}

thread_local! {
    static APP_ROUTER: OnceCell<Router<()>> = const { OnceCell::new() };
}

pub fn get_router() -> Router<()> {
    APP_ROUTER.with(|cell| cell.get_or_init(build_router_inner).clone())
}

use crate::env::AppEnv;
use crate::middleware::{apply_security_headers, error_json, json_response};
use crate::routes::{
    ai_vision_catalog, data_management, ledger_shared, health_auth, ingest, ledger_admin, mcp, oauth, open_api, public_checkout,
    iphone, qr_public, realtime_security_push, sepay_pull, named_staff, staff, universal_parser,
};

#[derive(Clone)]
pub struct AppState {
    pub env: AppEnv,
    pub ctx: Option<Arc<worker::Context>>,
}

impl AppState {
    pub fn spawn_pending_dispatches(&self, dispatches: Vec<pay_core::pipeline::PendingTxDispatch>) {
        if dispatches.is_empty() {
            return;
        }
        let env = self.env.clone();
        if let Some(ref ctx) = self.ctx {
            ctx.wait_until(crate::http_dispatch::run_pending_dispatches(env, dispatches));
        } else {
            wasm_bindgen_futures::spawn_local(crate::http_dispatch::run_pending_dispatches(
                env,
                dispatches,
            ));
        }
    }
}

pub fn build_router_inner() -> Router {

    Router::new()
        .route(
            "/api/telegram/webhook",
            post(crate::routes::telegram::handle),
        )
        .route(
            "/api/telegram/webhook-info",
            get(crate::routes::telegram::handle),
        )
        .route(
            "/api/telegram/setup-webhook",
            post(crate::routes::telegram::handle),
        )
        .route(
            "/api/telegram/remove-webhook",
            post(crate::routes::telegram::handle),
        )
        .route("/api/health", get(health_auth::get_health))
        .route("/api/auth/me", get(health_auth::get_auth_me))
        .route(
            "/api/auth/claim-bootstrap",
            post(health_auth::post_claim_bootstrap),
        )
        .route("/api/auth/login", post(health_auth::post_login))
        .route("/api/auth/passkeys/login/options", post(health_auth::post_login))
        .route("/api/auth/passkeys/login/verify", post(health_auth::post_login))
        .route("/api/auth/passkeys", get(health_auth::manage_passkeys))
        .route("/api/auth/passkeys/register/options", post(health_auth::manage_passkeys))
        .route("/api/auth/passkeys/register/verify", post(health_auth::manage_passkeys))
        .route("/api/auth/passkeys/{id}", delete(health_auth::manage_passkeys))
        .route("/api/auth/google", post(realtime_security_push::post_auth_google))
        .route("/api/auth/logout", post(health_auth::post_logout))
        .route("/api/auth/sessions", get(health_auth::get_sessions))
        .route(
            "/api/auth/sessions/revoke-others",
            post(health_auth::post_revoke_other_sessions),
        )
        .route(
            "/api/auth/sessions/{id}",
            delete(health_auth::delete_session_by_id),
        )
        .route("/api/auth/password", post(health_auth::post_change_password))
        .route("/api/banks", get(qr_public::get_banks))
        .route("/api/public/legal", get(qr_public::get_public_legal))
        .route("/api/realtime/ws", get(realtime_security_push::get_realtime_ws))
        .route("/api/public/pay/{slug}", get(public_checkout::get_public_pay))
        .route(
            "/api/public/pay/{slug}/ws",
            get(realtime_security_push::get_public_pay_ws),
        )
        .route(
            "/api/push/vapid-public-key",
            get(realtime_security_push::get_vapid_public_key),
        )
        .route(
            "/api/push/subscribe",
            post(realtime_security_push::post_push_subscribe),
        )
        .route(
            "/api/push/unsubscribe",
            post(realtime_security_push::post_push_unsubscribe),
        )
        .route("/api/push/test", post(realtime_security_push::post_push_test))
        .route(
            "/api/email-routing/auto-bind",
            post(realtime_security_push::post_email_routing_auto_bind),
        )
        .route("/img", get(qr_public::get_qr_png))
        .route("/qr.png", get(qr_public::get_qr_png))
        .route("/api/qr.png", get(qr_public::get_qr_png))
        .route("/api/qr/img", get(qr_public::get_qr_svg))
        // Device observations are review-only. They never enter bank ingest.
        .route("/api/admin/iphone-devices", get(iphone::list).post(iphone::create))
        .route("/api/admin/iphone-devices/{id}/revoke", post(iphone::revoke))
        .route("/api/ingest/iphone", post(iphone::observe))
        // Ingest endpoints
        .route("/api/ingest/webhook", post(ingest::post_ingest_webhook))
        .route("/api/ingest/email", post(ingest::post_ingest_email))
        // Named sessions do not authorize the shared staff feed, or vice versa.
        .route("/api/staff/auth/login", post(named_staff::session))
        .route("/api/staff/auth/me", get(named_staff::session))
        .route("/api/staff/auth/password", post(named_staff::session))
        .route("/api/staff/auth/logout", post(named_staff::session))
        .route("/api/staff/history", get(named_staff::session))
        .route("/api/admin/staff/users", get(named_staff::admin).post(named_staff::admin))
        .route("/api/admin/staff/users/{id}/{action}", post(named_staff::admin))
        // Staff feed
        .route("/api/staff/feed", get(staff::get_staff_feed))
        // SePay Pull API parity routes
        .route(
            "/api/sepay/transactions/list",
            options(sepay_pull::options_sepay_cors).get(sepay_pull::get_sepay_transactions_list),
        )
        .route(
            "/userapi/transactions/list",
            options(sepay_pull::options_sepay_cors).get(sepay_pull::get_sepay_transactions_list),
        )
        .route(
            "/userapi/v2/transactions",
            options(sepay_pull::options_sepay_cors).get(sepay_pull::get_sepay_transactions_list),
        )
        .route(
            "/api/sepay/transactions/details/{id}",
            options(sepay_pull::options_sepay_cors).get(sepay_pull::get_sepay_transaction_details),
        )
        .route(
            "/userapi/transactions/details/{id}",
            options(sepay_pull::options_sepay_cors).get(sepay_pull::get_sepay_transaction_details),
        )
        .route(
            "/api/sepay/bankaccounts/list",
            options(sepay_pull::options_sepay_cors).get(sepay_pull::get_sepay_bankaccounts_list),
        )
        .route(
            "/userapi/bankaccounts/list",
            options(sepay_pull::options_sepay_cors).get(sepay_pull::get_sepay_bankaccounts_list),
        )
        // Admin dashboard, ledger, webhooks, bank accounts, payment links, settings, sandbox
        .route("/api/dashboard", get(ledger_admin::get_dashboard))
        .route("/api/closeout", get(ledger_shared::handle))
        .route("/api/closeout/export.csv", get(ledger_shared::handle))
        .route("/api/transaction-tags", get(ledger_shared::handle).post(ledger_shared::handle))
        .route("/api/transaction-tags/{id}", delete(ledger_shared::handle))
        .route("/api/transactions/{id}/tags", axum::routing::put(ledger_shared::handle))
        .route("/api/transactions/bulk-tag", post(ledger_shared::handle))
        .route("/api/settings/report-exclude-apply", post(ledger_shared::handle))
        .route("/api/debts", get(ledger_shared::handle).post(ledger_shared::handle))
        .route("/api/debts/export.csv", get(ledger_shared::handle))
        .route(
            "/api/debts/{id}",
            get(ledger_shared::handle)
                .put(ledger_shared::handle)
                .patch(ledger_shared::handle)
                .delete(ledger_shared::handle),
        )
        .route("/api/debts/{id}/payments", post(ledger_shared::handle))
        .route("/api/debts/{id}/payments/{payment}", delete(ledger_shared::handle))
        .route("/api/preferences", get(data_management::handle).put(data_management::handle))
        .route("/api/credit-cards", get(data_management::handle).post(data_management::handle))
        .route("/api/precious", get(data_management::handle).put(data_management::handle))
        .route("/api/data/domains", get(data_management::handle).post(data_management::handle))
        .route("/api/data/{action}", post(data_management::handle))
        .route("/api/transactions/import", post(data_management::handle))
        .route("/api/transactions", get(ledger_admin::get_transactions).post(ledger_shared::handle))
        .route("/api/known-accounts", get(ledger_shared::handle))
        .route(
            "/api/transactions/export.csv",
            get(ledger_admin::get_transactions_export_csv),
        )
        .route(
            "/api/transactions/bulk-delete",
            post(ledger_admin::post_transactions_bulk_delete),
        )
        .route(
            "/api/transactions/{id}",
            get(ledger_admin::get_transaction_by_id)
                .patch(ledger_admin::patch_transaction_by_id)
                .put(ledger_admin::patch_transaction_by_id)
                .delete(ledger_admin::delete_transaction_by_id),
        )
        .route(
            "/api/transactions/{id}/retry",
            post(ledger_admin::post_transaction_retry),
        )
        .route("/api/inbound-events", get(ledger_shared::handle))
        .route("/api/inbound-events/{id}", get(ledger_shared::handle).delete(ledger_shared::handle))
        .route("/api/inbound-events/bulk-delete", post(ledger_shared::handle))
        .route("/api/inbound-events/bulk-reparse", post(ledger_shared::handle))
        .route("/api/inbound-events/{id}/mark-spam", post(ledger_shared::handle))
        .route("/api/inbound-events/{id}/reparse", post(ledger_shared::handle))
        .route(
            "/api/inbound-events/{id}/dismiss",
            post(ledger_admin::post_inbound_event_dismiss),
        )
        .route(
            "/api/webhooks",
            get(ledger_admin::get_webhooks).post(ledger_admin::post_webhook),
        )
        .route(
            "/api/webhooks/{id}",
            put(ledger_admin::put_webhook).delete(ledger_admin::delete_webhook_by_id),
        )
        .route(
            "/api/webhooks/{id}/test",
            post(ledger_admin::post_webhook_test),
        )
        .route("/api/deliveries", get(ledger_admin::get_deliveries))
        .route(
            "/api/deliveries/{id}/retry",
            post(ledger_admin::post_delivery_retry),
        )
        .route(
            "/api/bank-accounts",
            get(ledger_admin::get_bank_accounts).post(ledger_admin::post_bank_account),
        )
        .route(
            "/api/bank-accounts/{id}/default",
            post(ledger_admin::post_bank_account_default)
                .put(ledger_admin::post_bank_account_default),
        )
        .route(
            "/api/bank-accounts/{id}",
            delete(ledger_admin::delete_bank_account_by_id).put(ledger_admin::put_bank_account),
        )
        .route(
            "/api/payment-links",
            get(ledger_admin::get_payment_links).post(ledger_admin::post_payment_link),
        )
        .route(
            "/api/payment-links/{id}/cancel",
            post(ledger_admin::post_payment_link_cancel),
        )
        .route(
            "/api/payment-links/{id}",
            delete(ledger_admin::delete_payment_link_by_id),
        )
        .route(
            "/api/halftone/preset",
            get(ledger_admin::get_halftone_presets).post(ledger_admin::post_halftone_preset),
        )
        .route(
            "/api/halftone/preset/{id}",
            delete(ledger_admin::delete_halftone_preset_by_id),
        )
        .route(
            "/api/settings",
            get(ledger_admin::get_settings_route).put(ledger_admin::put_settings_route),
        )
        .route(
            "/api/settings/rotate-keys",
            post(ledger_admin::post_settings_rotate_keys),
        )
        .route(
            "/api/settings/test-telegram",
            post(ledger_admin::post_settings_test_telegram),
        )
        .route(
            "/api/sandbox/simulate",
            post(ledger_admin::post_sandbox_simulate),
        )
        // Universal Notification Parser Engine & Multi-source Ingest
        .route(
            "/api/ingest/universal",
            post(universal_parser::post_ingest_universal),
        )
        .route(
            "/api/parser/config",
            get(universal_parser::get_parser_config).put(universal_parser::put_parser_config),
        )
        .route("/api/parser/rules", post(universal_parser::post_parser_rule))
        .route(
            "/api/parser/rules/{id}",
            put(universal_parser::put_parser_rule_by_id)
                .delete(universal_parser::delete_parser_rule_by_id),
        )
        .route(
            "/api/parser/rules/{id}/toggle",
            post(universal_parser::post_parser_rule_toggle),
        )
        .route(
            "/api/parser/rules/{id}/restore-version",
            post(universal_parser::post_parser_rule_restore_version),
        )
        .route(
            "/api/parser/samples",
            post(universal_parser::post_parser_sample),
        )
        .route(
            "/api/parser/samples/{id}",
            delete(universal_parser::delete_parser_sample_by_id),
        )
        .route("/api/parser/test", post(universal_parser::post_parser_test))
        .route(
            "/api/parser/ai-generate",
            post(universal_parser::post_parser_ai_generate),
        )
        .route("/api/parser/logs", get(universal_parser::get_parser_logs))
        // M4: AI, Vision, TTS, Catalog, Updater & Settings AI/Logo endpoints
        .route("/api/system/version", get(ai_vision_catalog::get_system_version))
        .route("/api/system/diagnostics", get(ai_vision_catalog::get_system_diagnostics))
        .route("/api/tts", get(ai_vision_catalog::get_tts))
        .route(
            "/api/staff/verify-receipt",
            post(ai_vision_catalog::post_staff_verify_receipt),
        )
        .route(
            "/api/vision/verify-receipt",
            post(ai_vision_catalog::post_vision_verify_receipt),
        )
        .route(
            "/api/vision/scan-menu",
            post(ai_vision_catalog::post_vision_scan_menu),
        )
        .route("/api/catalog/items", get(ai_vision_catalog::get_catalog_items))
        .route("/api/catalog/test", post(ai_vision_catalog::post_catalog_test))
        .route(
            "/api/settings/fetch-logo",
            post(ai_vision_catalog::post_settings_fetch_logo),
        )
        .route(
            "/api/settings/ai-models",
            post(ai_vision_catalog::post_settings_ai_models),
        )
        .route(
            "/api/settings/test-ai",
            post(ai_vision_catalog::post_settings_test_ai),
        )
        // M5: Open API v1 & Admin Key Management
        .route(
            "/api/v1/openapi.json",
            get(open_api::get_open_api_v1_spec).options(open_api::options_open_api_v1_cors),
        )
        .route(
            "/api/v1/stream",
            get(open_api::get_open_api_stream).options(open_api::options_open_api_v1_cors),
        )
        .route(
            "/api/v1/events",
            get(open_api::get_open_api_events).options(open_api::options_open_api_v1_cors),
        )
        .route(
            "/api/v1/transactions",
            get(open_api::get_open_api_transactions).options(open_api::options_open_api_v1_cors),
        )
        .route(
            "/api/v1/transactions/{id}",
            get(open_api::get_open_api_transaction_detail)
                .options(open_api::options_open_api_v1_cors),
        )
        .route(
            "/api/v1/bank-accounts",
            get(open_api::get_open_api_bank_accounts)
                .options(open_api::options_open_api_v1_cors),
        )
        .route(
            "/api/v1/payment-links",
            get(open_api::get_open_api_payment_links)
                .post(open_api::post_open_api_payment_links)
                .options(open_api::options_open_api_v1_cors),
        )
        .route(
            "/api/v1/payment-links/{slug_or_order}",
            get(open_api::get_open_api_payment_link_detail)
                .options(open_api::options_open_api_v1_cors),
        )
        .route(
            "/api/v1/payment-links/{slug_or_order}/cancel",
            post(open_api::post_open_api_payment_link_cancel)
                .options(open_api::options_open_api_v1_cors),
        )
        .route(
            "/api/open-api/keys",
            get(open_api::get_admin_open_api_keys).post(open_api::post_admin_open_api_key),
        )
        .route(
            "/api/open-api/keys/{id}",
            patch(open_api::patch_admin_open_api_key)
                .delete(open_api::delete_admin_open_api_key),
        )
        .route(
            "/api/open-api/keys/{id}/test-event",
            post(open_api::post_admin_open_api_key_test_event),
        )
        // M5: OAuth 2.1 + PKCE + DCR + CIMD + Admin Session/Client CRUD
        .route(
            "/.well-known/oauth-protected-resource",
            get(oauth::get_oauth_protected_resource).options(oauth::options_oauth_cors),
        )
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(oauth::get_oauth_protected_resource).options(oauth::options_oauth_cors),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(oauth::get_oauth_authorization_server).options(oauth::options_oauth_cors),
        )
        .route(
            "/.well-known/openid-configuration",
            get(oauth::get_oauth_authorization_server).options(oauth::options_oauth_cors),
        )
        .route(
            "/oauth/register",
            post(oauth::post_oauth_register).options(oauth::options_oauth_cors),
        )
        .route(
            "/oauth/authorize",
            any(oauth::handle_oauth_authorize),
        )
        .route(
            "/oauth/token",
            post(oauth::post_oauth_token).options(oauth::options_oauth_cors),
        )
        .route(
            "/oauth/revoke",
            post(oauth::post_oauth_revoke).options(oauth::options_oauth_cors),
        )
        .route(
            "/api/mcp/oauth/sessions",
            get(oauth::get_admin_mcp_oauth_sessions),
        )
        .route(
            "/api/mcp/oauth/sessions/{id}",
            delete(oauth::delete_admin_mcp_oauth_session),
        )
        .route(
            "/api/mcp/oauth/clients",
            get(oauth::get_admin_mcp_oauth_clients).post(oauth::post_admin_mcp_oauth_client),
        )
        .route(
            "/api/mcp/oauth/clients/{client_id}",
            delete(oauth::delete_admin_mcp_oauth_client),
        )
        // M5: MCP Server, ChatGPT Actions & Isolated Widget Preview
        .route("/mcp", any(mcp::handle_mcp_endpoint))
        .route("/api/mcp", any(mcp::handle_mcp_endpoint))
        .route("/openapi.json", any(mcp::get_mcp_openapi_json))
        .route("/api/gpt/actions/{tool}", any(mcp::handle_gpt_action))
        .route("/api/mcp/widget-preview", get(mcp::get_mcp_widget_preview))
        .fallback(fallback_handler)
        .layer(axum::middleware::map_response(normalize_router_response))
}

async fn normalize_router_response(mut resp: Response<Body>) -> Response<Body> {
    if resp.status() == StatusCode::SWITCHING_PROTOCOLS {
        return resp;
    }
    if resp.status() == StatusCode::METHOD_NOT_ALLOWED {
        return error_json(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
    }
    apply_security_headers(resp.headers_mut());
    resp
}

fn docs_shell_uri(method: &Method, uri: &http::Uri) -> Option<http::Uri> {
    if !matches!(*method, Method::GET | Method::HEAD) || !matches!(uri.path(), "/docs" | "/docs/") {
        return None;
    }
    let mut parts = uri.clone().into_parts();
    parts.path_and_query = Some(http::uri::PathAndQuery::from_static("/"));
    http::Uri::from_parts(parts).ok()
}

#[worker::send]
async fn fallback_handler(
    State(state): State<AppState>,
    method: Method,
    req: Request<Body>,
) -> Response<Body> {
    let path = req.uri().path().to_string();

    if path.starts_with("/api/v1/") || path == "/api/v1" {
        if method == Method::OPTIONS {
            return open_api::options_open_api_v1_cors().await;
        }
        return open_api::open_api_v1_not_found().await;
    }

    if path.starts_with("/api/")
        || path.starts_with("/userapi/")
        || path.starts_with("/oauth/")
        || path == "/oauth"
        || path.starts_with("/.well-known/")
        || path == "/mcp"
        || path.starts_with("/mcp/")
        || path == "/openapi.json"
        || path == "/img"
        || path == "/qr.png"
    {
        return error_json(StatusCode::NOT_FOUND, "API endpoint không tồn tại");
    }

    if let Some(assets) = state.env.assets() {
        let (parts, _body) = req.into_parts();
        let shell = docs_shell_uri(&method, &parts.uri).map(|uri| {
            let mut shell = parts.clone();
            shell.uri = uri;
            Request::from_parts(shell, worker::Body::empty())
        });
        let worker_req = Request::from_parts(parts, worker::Body::empty());
        if let Ok(mut asset_res) = assets.fetch_request(worker_req).await {
            // Some static bindings do not provide Workers Assets' SPA fallback.
            if asset_res.status() == StatusCode::NOT_FOUND {
                if let Some(shell) = shell {
                    if let Ok(res) = assets.fetch_request(shell).await {
                        asset_res = res;
                    }
                }
            }
            apply_security_headers(asset_res.headers_mut());
            if path == "/sw.js" {
                asset_res.headers_mut().insert(
                    header::CACHE_CONTROL,
                    HeaderValue::from_static("no-cache, no-store, must-revalidate"),
                );
                asset_res.headers_mut().insert(
                    "service-worker-allowed",
                    HeaderValue::from_static("/"),
                );
            } else if path == "/manifest.webmanifest" {
                asset_res.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/manifest+json; charset=utf-8"),
                );
            }
            let (res_parts, res_body) = asset_res.into_parts();
            return Response::from_parts(res_parts, Body::new(res_body));
        }
    }

    json_response(
        &serde_json::json!({
            "service": "pay-personal",
            "message": "Worker đang chạy. Biên dịch giao diện React bằng pnpm build để phục vụ Admin UI.",
        }),
        StatusCode::OK,
        &[],
    )
}

#[cfg(test)]
mod docs_tests {
    use super::*;

    #[test]
    fn only_docs_get_and_head_can_fall_back_to_the_same_origin_shell() {
        for path in ["/docs?view=api", "/docs/"] {
            let uri = format!("https://demo.invalid:7443{path}").parse().unwrap();
            for method in [Method::GET, Method::HEAD] {
                let shell = docs_shell_uri(&method, &uri).unwrap();
                assert_eq!(shell, "https://demo.invalid:7443/");
            }
            assert_eq!(docs_shell_uri(&Method::POST, &uri), None);
        }
        assert_eq!(docs_shell_uri(&Method::GET, &"/docs/x.js".parse().unwrap()), None);
    }

    #[test]
    fn public_spec_describes_the_native_stream_and_links() {
        let spec = pay_core::open_api::build_open_api_v1_spec("https://demo.invalid", "Demo");
        assert_eq!(spec["openapi"], "3.1.0");
        let paths = &spec["paths"];
        let summary = paths["/api/v1/stream"]["get"]["summary"].as_str().unwrap();
        assert!(summary.contains("links:read"));
        assert!(paths["/api/v1/payment-links"]["get"].is_object());
        assert!(paths["/api/v1/transactions"]["get"].is_object());
    }
}
