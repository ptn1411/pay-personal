pub(crate) mod allocations;
pub mod auth;
pub mod executor;
pub mod inbound;
pub mod iphone;
pub mod links_accounts;
pub mod oauth_store;
pub mod open_api_store;
pub mod push;
pub mod schema;
pub mod settings;
pub mod transactions;
pub mod webhooks;

pub use auth::{
    check_login_rate_limit, clear_login_failures, consume_action_rate_limit,
    create_admin_session_record, epoch_ms_to_iso, list_active_admin_sessions,
    parse_iso_to_epoch_ms, prune_expired_auth_artifacts, record_login_failure,
    revoke_admin_session_by_id, revoke_admin_session_by_id_with_info,
    revoke_admin_session_by_session_id, revoke_google_admin_sessions,
    revoke_other_admin_sessions, touch_admin_session, validate_tracked_admin_session,
    validate_tracked_admin_session_with_touch, CreateAdminSessionInput,
};
pub use executor::{
    normalize_json_row, normalize_json_row_in_place, normalize_json_value,
    normalize_json_value_in_place, row_bool, row_i64, row_opt_i64, row_opt_str, row_str_or_empty,
    DbError, DbExecResult, DbExecutor, DbRow, DbStatement, DbValue, IsolateCache, SchemaFlags,
    ISOLATE_CACHE_TTL_MS,
};
pub use inbound::{
    claim_inbound_event, dismiss_inbound_event, get_inbound_event, insert_forward_confirmation,
    list_inbound_events, map_inbound_row, mark_inbound_event_duplicate,
    mark_inbound_event_skipped, save_inbound_email_snapshot, ClaimInboundResult,
    InboundEventFilters,
};
pub use links_accounts::{
    add_bank_account, cancel_payment_link, create_payment_link, delete_bank_account,
    delete_payment_link, expire_due_payment_links, get_active_api_key_order_prefixes,
    get_next_scheduled_work_epoch_ms, get_public_payment_link_by_slug, list_payment_links,
    map_payment_link_row, mask_customer_name, parse_order_items_json, parse_order_items_value,
    reconcile_payment_link_for_transaction, set_default_bank_account, CreatePaymentLinkInput,
};
pub use push::{
    delete_all_other_admin_push_subscriptions, delete_push_subscription,
    delete_push_subscription_by_id, delete_push_subscriptions_for_sessions,
    delete_staff_push_subscriptions, get_vapid_settings, list_push_subscriptions,
    save_vapid_settings_if_absent, upsert_push_subscription, PushSubscriptionRow,
    MAX_PUSH_SUBS_PER_ROLE,
};
pub use schema::ensure_schema;
pub use settings::{
    get_or_create_internal_session_secret, get_settings, get_universal_parser_config,
    is_masked_secret_placeholder, list_bank_accounts, map_bank_account_row,
    mark_generated_admin_password_claimed, mask_secret_preview, normalize_email_items,
    redact_settings_for_client, resolve_allowed_admin_emails, resolve_google_client_id,
    resolve_origin_bound_secret, resolve_runtime_secrets, sanitize_bill_prefix,
    sanitize_catalog_mapping, sanitize_dot_path, sanitize_receipt_logo_data_url,
    sanitize_receipt_style, save_universal_parser_config, update_custom_admin_password,
    update_custom_admin_password_with_hash, update_settings, validate_telegram_bot_token,
    verify_admin_password_input, RuntimeEnvConfig, RuntimeSecrets,
};
pub use transactions::{
    build_fts_match_query, build_transaction_where, bulk_delete_transactions, delete_transaction,
    escape_csv_cell, export_transactions_csv, get_dashboard_summary, get_transaction_detail,
    get_transaction_summary_row, list_sepay_api_transactions, list_staff_credit_transactions,
    list_transactions, map_transaction_row, update_transaction, ListTransactionsResult,
    SepayApiTxFilters, TransactionQueryFilters, UpdateTransactionError, UpdateTransactionOutcome,
    TX_SUMMARY_COLUMNS,
};
pub use oauth_store::{
    authenticate_mcp_oauth_access_token, consume_oauth_code_atomic,
    create_manual_mcp_oauth_client, delete_mcp_oauth_client, ensure_prev_refresh_column,
    insert_dcr_oauth_client, issue_oauth_code, issue_oauth_token_pair, list_mcp_oauth_clients,
    list_mcp_oauth_sessions, resolve_dcr_oauth_client, revoke_mcp_oauth_session,
    revoke_oauth_token, rotate_refresh_token_with_replay_detection,
    AuthenticatedMcpOauthToken, OauthCodeRow, OauthTokenRow, RefreshRotationResult,
};
pub use open_api_store::{
    create_open_api_key, delete_open_api_key, get_open_api_key_record,
    get_open_api_payment_link_by_slug_or_order, list_open_api_key_records,
    load_active_api_keys_by_hash, query_open_api_payment_links, query_open_api_transactions,
    touch_api_key_last_used, update_open_api_key, CachedApiKey,
};
pub use webhooks::{
    create_delivery_lease, create_webhook, delete_webhook, get_delivery_by_id, get_webhook_by_id,
    list_deliveries, list_due_deliveries, list_webhooks, map_delivery_row, map_webhook_row,
    recompute_transaction_webhook_status, reset_deliveries_for_retry_lease,
    set_transaction_webhook_status, update_webhook, WebhookInput,
};
