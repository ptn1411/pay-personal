import type { MobileQuickNavItem } from './mobile-quick-nav';
import type { DashboardLayoutConfig } from './dashboard-layout';
export type TransactionDirection = 'credit' | 'debit';
export type WebhookPayloadFormat = 'sepay' | 'standard' | 'custom';
export type WebhookAuthType = 'hmac' | 'api_key' | 'bearer' | 'none';
export type InboundChannel = 'email' | 'webhook';

export interface ParsedTransactionResult {
  is_transaction: boolean;
  bank_code: string;
  bank_name: string;
  amount: number;
  transaction_type: TransactionDirection;
  order_id: string | null;
  reference_code: string | null;
  account_number: string | null;
  sender_name: string | null;
  sender_account: string | null;
  sender_bank: string | null;
  transaction_date: string | null;
  balance_after: number | null;
  description: string | null;
  raw_fields: Record<string, string>;
}

export interface ForwardConfirmationResult {
  isConfirmation: boolean;
  requestedBy: string | null;
  confirmationCode: string | null;
  confirmationLink: string | null;
}

export interface TransactionTagRecord {
  id: number;
  name: string;
  color: string;
  count?: number;
  created_at: string;
}

export interface TransactionRecord {
  id: number;
  order_id: string | null;
  reference_code: string | null;
  amount: number;
  bank_code: string;
  bank_name: string;
  account_number: string | null;
  sender_name: string | null;
  transaction_type: TransactionDirection;
  transaction_date: string;
  description: string | null;
  balance_after: number | null;
  source: string;
  webhook_status: string;
  exclude_from_report?: boolean;
  raw_data: string | null;
  created_at: string;
  deliveries?: WebhookDeliveryRecord[];
  tags?: TransactionTagRecord[];
  linked_debt?: {
    id: number;
    direction: DebtDirection;
    counterparty_name: string;
    title: string;
    status: DebtStatus;
    remaining_amount: number;
    link_role: 'origin' | 'payment';
  } | null;
}

export interface UpdateTransactionInput {
  amount?: number;
  transaction_type?: TransactionDirection;
  bank_code?: string;
  bank_name?: string;
  account_number?: string | null;
  order_id?: string | null;
  reference_code?: string | null;
  sender_name?: string | null;
  description?: string | null;
  balance_after?: number | null;
  transaction_date?: string;
  exclude_from_report?: boolean;
  resend_webhooks?: boolean;
  tag_ids?: number[];
}

export interface InboundEventRecord {
  id: number;
  channel: string;
  external_event_id: string;
  status: string;
  sender: string | null;
  recipient: string | null;
  subject: string | null;
  preview: string | null;
  payload_json: string | null;
  has_body?: boolean;
  error_message: string | null;
  transaction_id: number | null;
  received_at: string;
  processed_at: string | null;
}

export interface WebhookRule {
  id: number;
  name: string;
  url: string;
  http_method: string;
  payload_format: WebhookPayloadFormat;
  auth_type: WebhookAuthType;
  secret_key: string | null;
  api_key: string | null;
  extra_headers: string | null;
  custom_template: string | null;
  filter_type: 'credit' | 'debit' | 'both';
  filter_banks: string[];
  filter_account: string | null;
  code_prefixes: string[];
  only_with_code: boolean;
  min_amount: number;
  require_sepay_ack: boolean;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface WebhookDeliveryRecord {
  id: number;
  transaction_id: number | null;
  webhook_id: number;
  webhook_name: string;
  url: string;
  payload_json: string;
  request_headers_json: string | null;
  status: 'pending' | 'success' | 'failed' | 'dead';
  response_code: number | null;
  response_body: string | null;
  response_time_ms: number | null;
  error_code: string | null;
  error_message: string | null;
  attempt_number: number;
  next_attempt_at: string;
  last_attempt_at: string | null;
  created_at: string;
}

export type BankAccountType = 'bank' | 'credit_card' | 'ewallet';

export interface BankAccountRecord {
  id: number;
  bank_code: string;
  bank_bin: string;
  bank_name: string;
  account_number: string;
  account_holder: string;
  default_prefix: string;
  aliases?: string[];
  account_type?: BankAccountType;
  credit_limit?: number;
  statement_day?: number | null;
  payment_due_day?: number | null;
  cashback_rate_pct?: number;
  cashback_cap_monthly?: number;
  due_reminder_enabled?: boolean;
  due_reminder_days_before?: number;
  is_default: boolean;
  created_at: string;
}

export interface CreditCardInstallmentRecord {
  id: number;
  card_id: number;
  title: string;
  total_amount: number;
  total_months: number;
  monthly_amount: number;
  paid_months: number;
  start_date: string;
  note: string;
  status: 'active' | 'completed';
  created_at: string;
}

export interface CreditCardSummary {
  card: BankAccountRecord;
  credit_limit: number;
  statement_day: number;
  payment_due_day: number | null;
  cashback_rate_pct: number;
  cashback_cap_monthly: number;
  estimated_cashback: number;
  billed_amount: number;
  unbilled_amount: number;
  total_debt: number;
  available_credit: number;
  utilization_pct: number;
  installment_monthly_due: number;
  installment_remaining_total: number;
  installments: CreditCardInstallmentRecord[];
  statement_date: string;
  next_statement_date: string;
  due_date: string;
  days_until_due: number;
  due_reminder_enabled: boolean;
  due_reminder_days_before: number;
  cycle_key: string;
  recent_transactions: TransactionRecord[];
}

export type PaymentLinkStatus = 'pending' | 'underpaid' | 'paid' | 'overpaid' | 'expired' | 'cancelled';

export interface OrderLineItem {
  name: string;
  qty: number;
  price: number;
}

export interface PaymentLinkRecord {
  id: number;
  slug: string;
  order_code: string;
  title: string;
  customer_name: string | null;
  expected_amount: number;
  paid_amount: number;
  discount: number;
  items: OrderLineItem[];
  status: PaymentLinkStatus;
  bank_code: string;
  bank_bin: string;
  bank_name: string;
  account_number: string;
  account_holder: string;
  matched_tx_id: number | null;
  expires_at: string | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicPaymentCheckout {
  slug: string;
  order_code: string;
  title: string;
  customer_name: string | null;
  expected_amount: number;
  paid_amount: number;
  remaining_amount: number;
  discount: number;
  items: OrderLineItem[];
  status: PaymentLinkStatus;
  bank_code: string;
  bank_bin: string;
  bank_name: string;
  account_number: string;
  account_holder: string;
  expires_at: string | null;
  paid_at: string | null;
  app_title: string;
  shop_phone?: string;
  shop_address?: string;
  shop_email?: string;
  shop_tax_id?: string;
  shop_refund_policy?: string;
  checkout_tax_note?: string;
  receipt_footer?: string;
  receipt_logo?: string;
  receipt_style?: ReceiptStyleConfig;
}

export interface PublicLegalInfo {
  app_title: string;
  shop_name: string;
  shop_tax_id: string;
  shop_address: string;
  shop_phone: string;
  shop_email: string;
  shop_refund_policy: string;
  checkout_tax_note: string;
  policy_version: string;
  features: {
    ai_enabled: boolean;
    ai_custom_provider: boolean;
    telegram_enabled: boolean;
    google_auth_enabled: boolean;
    mcp_enabled: boolean;
    turnstile_enabled: boolean;
  };
}

export type QrStudioTemplate = 'sepay' | 'standee' | 'compact' | 'qronly' | 'halftone';
export type HalftoneDitherMethod = 'floyd' | 'atkinson' | 'bayer' | 'threshold';
export type HalftoneColorMode = 'custom' | 'bank' | 'photo';

export interface HalftonePreset {
  preset_id: string;
  name: string;
  grid_w: number;
  dither: HalftoneDitherMethod;
  contrast: number;
  brightness: number;
  color_mode: HalftoneColorMode;
  fg: string;
  bg: string;
  bits_pack: string;
  rgb_pack?: string;
  created_at: string;
}

export interface CounterOrderDraft {
  order_code: string;
  title: string;
  customer_name?: string;
  bank_code: string;
  account_number: string;
  account_holder: string;
  amount: number;
  discount?: number;
  items?: OrderLineItem[];
}

export interface AccountBalanceSummary {
  bank_code: string;
  bank_name: string;
  account_number: string;
  account_holder: string | null;
  latest_balance: number | null;
  today_credit: number;
  today_debit: number;
  today_count: number;
  last_tx_at: string | null;
}

export type BillSeqMode = 'date_random' | 'counter' | 'random';

export interface CatalogItem {
  id: string;
  name: string;
  price: number;
  sku?: string;
  category?: string;
  unit?: string;
}

export type CatalogMappingPreset = 'auto' | 'woocommerce' | 'shopify' | 'airtable' | 'sheets' | 'custom';

export interface CatalogFieldMapping {
  preset: CatalogMappingPreset;
  items_path: string;
  name_path: string;
  price_path: string;
  sku_path: string;
  category_path: string;
  unit_path: string;
  price_multiplier: number;
}

export type ReceiptTemplateId =
  | 'classic_thermal'
  | 'modern_card'
  | 'ticket_stub'
  | 'vintage_stamp'
  | 'luxury_frame'
  | 'minimal_nordic'
  | 'bold_street'
  | 'corporate_invoice'
  | 'pastel_ribbon'
  | 'dark_vip';

export type ReceiptFontStyle = 'sans' | 'mono' | 'serif';
export type ReceiptDividerStyle = 'dashed' | 'dotted' | 'solid' | 'double' | 'ornament';
export type ReceiptLogoShape = 'rounded' | 'circle' | 'square';

export interface ReceiptStyleConfig {
  template: ReceiptTemplateId;
  accent_color: string;
  font_style: ReceiptFontStyle;
  header_align: 'auto' | 'center' | 'left';
  divider_style: 'auto' | ReceiptDividerStyle;
  show_logo: boolean;
  logo_shape: ReceiptLogoShape;
  logo_size: number;
  custom_tagline: string;
  stamp_label: string;
}

export type AdminAuthMethod = 'password' | 'google' | 'passkey' | 'cf_access';

export interface AdminPasskey {
  id: number;
  name: string;
  rp_id: string;
  created_at: string;
  last_used_at: string | null;
}
export type AdminPasswordSource = 'env' | 'custom' | 'generated';
export type McpToolGroupId = 'ledger' | 'pos_qr' | 'studio' | 'ops';
export type AiProviderMode = 'workers_ai' | 'openai_compatible';
export type TelegramHiddenRoutingMode = 'same' | 'parallel' | 'only_hidden';

export interface AdminSessionRecord {
  id: number;
  session_id: string;
  auth_method: AdminAuthMethod;
  user_email: string | null;
  ip_address: string | null;
  user_agent: string | null;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  is_current: boolean;
}

export interface McpOauthClientRecord {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: 'none' | 'client_secret_post' | 'client_secret_basic';
  active_tokens: number;
  last_used_at: string | null;
  created_at: string;
}

export interface AppSettings {
  ingest_api_key: string;
  ingest_hmac_secret: string;
  order_prefixes: string[];
  strict_email_whitelist: boolean;
  allowed_email_senders: string[];
  telegram_bot_token: string;
  telegram_chat_id: string;
  telegram_enabled: boolean;
  telegram_allowed_users: string[];
  telegram_webhook_secret?: string;
  telegram_webhook_has_secret?: boolean;
  telegram_qr_ttl_minutes: number;
  telegram_hidden_chat_id?: string;
  telegram_hidden_mode?: TelegramHiddenRoutingMode;
  report_exclude_rules?: ReportExcludeRule[];
  ai_fallback_enabled: boolean;
  ai_model: string;
  ai_provider: AiProviderMode;
  ai_custom_base_url: string;
  ai_custom_api_key: string;
  ai_custom_has_key?: boolean;
  ai_custom_text_model: string;
  ai_custom_vision_model: string;
  ai_workers_fallback: boolean;
  ai_fallback_telegram_notify?: boolean;
  credit_card_reminder_time?: string;
  auto_create_credit_cards?: boolean;
  search_debounce_ms?: number;
  dedupe_window_seconds?: number;
  precious_cron_minutes?: number;
  precious_last_sync_at?: string;
  precious_telegram_enabled?: boolean;
  precious_telegram_start_hour?: number;
  precious_telegram_end_hour?: number;
  precious_telegram_interval_minutes?: number;
  precious_telegram_min_change_pct?: number;
  precious_telegram_schedule_mode?: 'interval' | 'hourly' | 'daily' | 'weekly' | 'monthly';
  precious_telegram_minute?: number;
  precious_telegram_hour?: number;
  precious_telegram_weekday?: number;
  precious_telegram_monthday?: number;
  precious_telegram_last_sent_at?: string;
  precious_telegram_last_snapshot?: string;
  precious_telegram_quote_codes?: string[];
  precious_pinned_quote_codes?: string[];
  dashboard_layout?: DashboardLayoutConfig;
  mobile_quick_nav?: MobileQuickNavItem[];
  chart_image_scale?: number;
  backup_s3_endpoint?: string;
  backup_s3_region?: string;
  backup_s3_bucket?: string;
  backup_s3_prefix?: string;
  backup_s3_access_key?: string;
  backup_s3_secret_key?: string;
  backup_s3_has_secret?: boolean;
  staff_viewer_enabled: boolean;
  staff_viewer_token: string;
  staff_allowed_banks: string[];
  shop_name: string;
  shop_phone: string;
  shop_address: string;
  shop_email: string;
  shop_tax_id: string;
  shop_refund_policy: string;
  checkout_tax_note: string;
  public_mask_customer_name: boolean;
  receipt_footer: string;
  qr_subtitle: string;
  qr_preset_tags: string[];
  bill_prefix: string;
  bill_seq_mode: BillSeqMode;
  bill_next_seq: number;
  catalog_api_url: string;
  catalog_api_key: string;
  catalog_mapping: CatalogFieldMapping;
  catalog_preset_items: CatalogItem[];
  receipt_logo: string;
  receipt_style: ReceiptStyleConfig;
  halftone_presets: HalftonePreset[];
  mcp_enabled: boolean;
  mcp_allow_write: boolean;
  mcp_api_key: string;
  mcp_disabled_groups: McpToolGroupId[];
  google_auth_enabled: boolean;
  google_client_id: string;
  admin_allowed_emails: string[];
  inbound_email_address: string;
  email_backup_forward_to: string;
  domain_lock_enabled: boolean;
  allowed_domains: string[];
}

export interface EdgeCapabilities {
  ai_bound: boolean;
  realtime_bound: boolean;
  turnstile_configured: boolean;
  access_configured: boolean;
  google_tts_configured: boolean;
  smart_placement: boolean;
}

export interface PublicPaymentLinkRealtimeSnapshot {
  slug: string;
  order_code: string;
  status: PaymentLinkStatus;
  expected_amount: number;
  paid_amount: number;
  remaining_amount: number;
  paid_at: string | null;
  updated_at: string;
}

export interface RealtimeEventPayload {
  type: 'connected' | 'transaction.created' | 'transaction.updated' | 'payment_link.updated' | 'pong';
  online?: number;
  recent?: TransactionRecord[];
  transaction?: TransactionRecord;
  payment_link?: PublicPaymentLinkRealtimeSnapshot;
  timestamp?: string;
}

export interface DashboardSummary {
  today_credit: number;
  today_debit: number;
  today_count: number;
  total_count: number;
  webhook_success_count: number;
  webhook_failed_count: number;
  webhook_success_rate: number;
  active_webhooks_count: number;
  daily_series: Array<{
    date: string;
    credit: number;
    debit: number;
    count: number;
  }>;
  pending_confirmations: InboundEventRecord[];
  recent_transactions: TransactionRecord[];
  account_summaries: AccountBalanceSummary[];
}

export interface McpOauthSessionRecord {
  id: number;
  client_id: string;
  client_name: string;
  scope: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
}

export type ReceiptVerificationVerdict =
  | 'matched_ledger'
  | 'pending_unverified'
  | 'account_mismatch';

export interface ReceiptVerificationExtracted {
  amount: number | null;
  bank_code: string | null;
  recipient_account: string | null;
  transfer_content: string | null;
  reference_code: string | null;
  transfer_time: string | null;
  confidence: number;
}

export interface ReceiptVerificationResult {
  verdict: ReceiptVerificationVerdict;
  verdict_label: string;
  advisory_only: true;
  auto_credited: false;
  model_used: string;
  extracted: ReceiptVerificationExtracted;
  matched_account: {
    id: number;
    bank_code: string;
    bank_name: string;
    account_number: string;
    account_holder: string;
  } | null;
  matched_transaction: {
    id: string;
    bank_code: string;
    account_number: string;
    amount: number;
    order_id: string | null;
    content: string;
    transaction_date: string;
  } | null;
  warnings: string[];
}

export interface ScannedMenuResult {
  model_used: string;
  items: Array<{
    name: string;
    price: number;
    category: string;
  }>;
  lines_text: string;
  warnings: string[];
}

export interface SystemVersionStatus {
  current_version: string;
  latest_version: string;
  update_available: boolean;
  upstream_repo: string;
  release_url: string;
  release_name: string | null;
  release_notes: string | null;
  published_at: string | null;
  checked_at: string;
  cached: boolean;
  source: 'github_release' | 'github_package_json' | 'fallback';
  check_error?: string;
}

export type UniversalDirection = 'IN' | 'OUT' | 'UNKNOWN';
export type UniversalRuleMode = 'regex' | 'template' | 'builder';
export type UniversalDirectionMode = 'auto' | 'in' | 'out';
export type UniversalFieldName =
  | 'amount'
  | 'currency'
  | 'direction'
  | 'transactionId'
  | 'account'
  | 'description'
  | 'balance'
  | 'occurredAt'
  | 'senderName'
  | 'orderId';

export interface UniversalParsedTransaction {
  amount: number | null;
  currency: string | null;
  direction: UniversalDirection;
  transactionId: string | null;
  account: string | null;
  description: string | null;
  balance: number | null;
  occurredAt: string | null;
  source: string;
  rawMessage: string;
}

export interface BuilderFieldExtractor {
  field: UniversalFieldName;
  prefix: string;
  suffix: string;
  kind: 'amount' | 'digits' | 'token' | 'datetime' | 'line';
  required?: boolean;
}

export interface UniversalParserRuleVersion {
  version: number;
  updated_at: string;
  name: string;
  mode: UniversalRuleMode;
  regex_pattern: string;
  template_pattern: string;
  builder_fields: BuilderFieldExtractor[];
  field_mappings: Record<string, UniversalFieldName>;
  sources: string[];
  sender_filter: string;
  include_keywords: string[];
  exclude_keywords: string[];
  direction_mode: UniversalDirectionMode;
  currency: string;
  bank_code: string;
  bank_name: string;
  priority: number;
  case_insensitive: boolean;
  required_fields: UniversalFieldName[];
}

export interface UniversalParserRule extends UniversalParserRuleVersion {
  id: string;
  owner_id: string;
  enabled: boolean;
  created_at: string;
  previous_versions: UniversalParserRuleVersion[];
}

export interface UniversalParserSample {
  id: string;
  owner_id: string;
  name: string;
  source: string;
  sender: string;
  rawMessage: string;
  expectedAmount: number | null;
  created_at: string;
}

export interface UniversalParserConfig {
  schema_version: number;
  builtin_fallback_enabled: boolean;
  rules: UniversalParserRule[];
  saved_samples: UniversalParserSample[];
}

export interface UniversalValidationResult {
  valid: boolean;
  missing_fields: string[];
  invalid_fields: string[];
  warnings: string[];
}

export interface UniversalRuleTrace {
  rule_id: string;
  rule_name: string;
  priority: number;
  mode: UniversalRuleMode;
  version: number;
  skipped_reason?: string | null;
  matched: boolean;
  valid: boolean;
  captures: Record<string, string>;
  validation_errors: string[];
  elapsed_ms: number;
}

export interface UniversalParserEngineResult {
  matched: boolean;
  used_builtin_fallback: boolean;
  matched_rule: {
    id: string;
    name: string;
    version: number;
    priority: number;
    mode: UniversalRuleMode;
    bank_code: string;
    bank_name: string;
  } | null;
  normalized: UniversalParsedTransaction;
  validation: UniversalValidationResult;
  bank_code: string;
  bank_name: string;
  order_id: string | null;
  sender_name: string | null;
  rule_traces: UniversalRuleTrace[];
}

export type BugReportCategory = 'parser_mismatch' | 'ui_crash' | 'api_webhook' | 'feedback';

export interface SystemDiagnosticsSnapshot {
  app_version: string;
  upstream_repo: string;
  generated_at: string;
  fts5_active: boolean;
  strict_email_whitelist: boolean;
  allowed_senders_count: number;
  ai_provider: AiProviderMode;
  ai_fallback_enabled: boolean;
  universal_builtin_fallback: boolean;
  universal_active_rules_count: number;
  universal_total_rules_count: number;
  bank_accounts_count: number;
  active_webhooks_count: number;
  failed_deliveries_24h: number;
  skipped_inbound_24h: number;
  mcp_enabled: boolean;
  staff_viewer_enabled: boolean;
  edge_capabilities: EdgeCapabilities;
}

export interface ClientErrorLogEntry {
  id: number;
  timestamp: string;
  kind: 'runtime' | 'unhandled_rejection' | 'api_5xx' | 'network' | 'ui_crash';
  message: string;
  source?: string;
  status?: number;
  stack?: string;
}

export interface BugReportInitialContext {
  category?: BugReportCategory;
  title?: string;
  description?: string;
  sourceChannel?: string;
  sender?: string;
  sampleText?: string;
  parsedSummary?: string;
  errorStack?: string;
  activeTab?: string;
}

export interface ReportExcludeRule {
  id: string;
  name: string;
  enabled: boolean;
  keyword?: string;
  bank_code?: string;
  account_number?: string;
  transaction_type?: 'all' | 'credit' | 'debit';
}

export type DebtDirection = 'lend' | 'borrow';

export type DebtStatus = 'open' | 'partial' | 'settled' | 'cancelled';

export interface DebtPaymentRecord {
  id: number;
  debt_id: number;
  amount: number;
  paid_at: string;
  note: string;
  linked_transaction_id: number | null;
  created_at: string;
}

export interface DebtRecord {
  id: number;
  direction: DebtDirection;
  counterparty_name: string;
  counterparty_phone: string;
  title: string;
  principal_amount: number;
  paid_amount: number;
  remaining_amount: number;
  interest_rate: number;
  status: DebtStatus;
  started_at: string;
  due_date: string | null;
  settled_at: string | null;
  linked_transaction_id: number | null;
  note: string;
  created_at: string;
  updated_at: string;
  is_overdue: boolean;
  is_due_soon: boolean;
  payments_count?: number;
  payments?: DebtPaymentRecord[];
}

export interface DebtSummary {
  total_lend_principal: number;
  total_lend_remaining: number;
  total_borrow_principal: number;
  total_borrow_remaining: number;
  net_balance: number;
  open_lend_count: number;
  open_borrow_count: number;
  overdue_count: number;
  due_soon_count: number;
  settled_count: number;
}

export interface CreateDebtInput {
  request_id?: string | null;
  direction: DebtDirection;
  counterparty_name: string;
  counterparty_phone?: string;
  title: string;
  principal_amount: number;
  interest_rate?: number;
  started_at?: string;
  due_date?: string | null;
  note?: string;
  linked_transaction_id?: number | null;
  create_transaction?: boolean;
}

export interface UpdateDebtInput {
  direction?: DebtDirection;
  counterparty_name?: string;
  counterparty_phone?: string;
  title?: string;
  principal_amount?: number;
  interest_rate?: number;
  started_at?: string;
  due_date?: string | null;
  note?: string;
  status?: DebtStatus;
}

export interface CreateDebtPaymentInput {
  request_id?: string | null;
  amount: number;
  paid_at?: string;
  note?: string;
  linked_transaction_id?: number | null;
  create_transaction?: boolean;
}

export interface KnownAccountOption {
  id: string;
  bank_code: string;
  bank_name: string;
  account_number: string;
  account_holder: string | null;
  aliases?: string[];
  account_type?: BankAccountType;
  is_saved: boolean;
  is_default: boolean;
}

export type AiTestMode = 'auto' | 'force' | 'off';

export interface ParserAiStatus {
  ai_bound: boolean;
  ai_runtime_available: boolean;
  ai_fallback_enabled: boolean;
  ai_provider: AiProviderMode;
  ai_model: string;
  ai_custom_text_model: string;
  ai_workers_fallback: boolean;
}

export interface DuplicateCheckPreview {
  would_be_duplicate: boolean;
  reason: 'idempotency_key' | 'reference_code' | 'order_window_10m' | 'balance_window' | 'cross_channel_window' | null;
  matched_transaction_id: number | null;
  derived_event_key: string;
}

export interface PipelineAiStageReport {
  ai_bound: boolean;
  ai_runtime_available: boolean;
  ai_fallback_enabled: boolean;
  ai_mode: AiTestMode;
  should_invoke_fallback: boolean;
  invoked: boolean;
  used_ai: boolean;
  provider: 'openai_compatible' | 'workers_ai' | 'workers_ai_fallback' | 'none';
  model: string;
  latency_ms?: number;
  endpoint_used?: string;
  ai_reason?: string;
  ai_error?: string;
  raw_output?: string;
  prompt: {
    system: string;
    user: string;
  };
}

export interface NotificationPipelineStages {
  preprocessing: {
    source: string;
    sender: string;
    subject: string;
    raw_length: number;
    normalized_text: string;
    stripped_ios_noise: boolean;
    batch_segments: number;
  };
  regex_engine: {
    matched: boolean;
    matched_rule_name: string | null;
    used_builtin_fallback: boolean;
    rule_traces_count: number;
    regex_amount: number;
    regex_bank_code: string;
    regex_direction: 'credit' | 'debit';
    regex_reference_code: string | null;
    regex_order_id: string | null;
  };
  workers_ai: PipelineAiStageReport;
  validation_and_dedupe: {
    valid: boolean;
    errors: string[];
    duplicate_check: DuplicateCheckPreview;
  };
}

export interface AiGeneratedRuleOutcome {
  ok: boolean;
  rules: UniversalParserRule[];
  dry_run: UniversalParserEngineResult | null;
  saved: boolean;
  provider_used: 'openai_compatible' | 'workers_ai' | 'workers_ai_fallback' | 'none';
  model_used: string;
  latency_ms: number;
  prompt_used: string;
  raw_reply: string;
  error?: string;
}

export interface FullBackupPayload {
  format: 'pay-personal-backup';
  version: 1;
  exported_at: string;
  include_secrets: boolean;
  counts: Record<string, number>;
  tables: Record<string, Array<Record<string, unknown>>>;
}

export interface S3BackupItem {
  key: string;
  lastModified: string;
  size: number;
}

export interface RestoreBackupResult {
  restored_at: string;
  counts: Record<string, number>;
}


export type PreciousAssetType = 'gold' | 'silver' | 'fx' | 'world';
export type PreciousTradeAction = 'buy' | 'sell';

export interface PreciousQuoteRecord {
  code: string;
  asset_type: PreciousAssetType;
  name: string;
  unit: string;
  buy_price: number;
  sell_price: number;
  change_buy: number;
  change_sell: number;
  source_name: string;
  source_code?: string | null;
  sync_status?: 'ok' | 'error';
  sync_error?: string | null;
  is_manual: boolean;
  updated_at: string;
}

export interface PreciousPriceSourceConfig {
  item_code?: string;
  item_name?: string;
  unit?: string;
  buy_path?: string;
  sell_path?: string;
  scale_multiplier?: number;
}

export interface PreciousPriceSourceRecord {
  id: number;
  code: string;
  name: string;
  asset_type: PreciousAssetType;
  source_kind: 'builtin' | 'custom_json';
  url: string;
  enabled: boolean;
  config: PreciousPriceSourceConfig;
  last_status: string | null;
  last_error: string | null;
  last_fetched_at: string | null;
  created_at: string;
}

export interface PreciousHoldingRecord {
  id: number;
  asset_type: 'gold' | 'silver' | 'fx';
  action: PreciousTradeAction;
  quote_code: string;
  brand_name: string;
  quantity: number;
  unit: string;
  unit_price: number;
  total_amount: number;
  trade_date: string;
  note: string | null;
  image_data_url?: string | null;
  is_hidden?: boolean;
  linked_transaction_id?: number | null;
  created_at: string;
  updated_at: string;
}

export interface PreciousAssetSummary {
  asset_type: 'gold' | 'silver' | 'fx';
  total_cost: number;
  current_value: number;
  total_quantity: number;
  buy_count: number;
  sell_count: number;
  avg_cost_price: number;
  avg_market_price: number;
  pnl_amount: number;
  pnl_pct: number;
}

export interface PreciousOverviewResponse {
  quotes: PreciousQuoteRecord[];
  holdings: PreciousHoldingRecord[];
  sources: PreciousPriceSourceRecord[];
  summaries: Record<'gold' | 'silver' | 'fx', PreciousAssetSummary>;
  cron_minutes: number;
  last_sync_at: string | null;
}
