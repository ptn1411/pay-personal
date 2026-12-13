use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransactionDirection {
    Credit,
    Debit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WebhookPayloadFormat {
    Sepay,
    Standard,
    Custom,
    Lark,
    LadiPage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WebhookAuthType {
    Hmac,
    ApiKey,
    Bearer,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InboundChannel {
    Email,
    Webhook,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedTransactionResult {
    pub is_transaction: bool,
    pub bank_code: String,
    pub bank_name: String,
    pub amount: i64,
    pub transaction_type: TransactionDirection,
    pub order_id: Option<String>,
    pub reference_code: Option<String>,
    pub account_number: Option<String>,
    pub sender_name: Option<String>,
    pub sender_account: Option<String>,
    pub sender_bank: Option<String>,
    pub transaction_date: Option<String>,
    pub balance_after: Option<i64>,
    pub description: Option<String>,
    pub raw_fields: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardConfirmationResult {
    pub is_confirmation: bool,
    pub requested_by: Option<String>,
    pub confirmation_code: Option<String>,
    pub confirmation_link: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WebhookDeliveryRecord {
    pub id: i64,
    pub transaction_id: Option<i64>,
    pub webhook_id: i64,
    pub webhook_name: String,
    pub url: String,
    pub payload_json: String,
    pub request_headers_json: Option<String>,
    pub status: String,
    pub response_code: Option<i64>,
    pub response_body: Option<String>,
    pub response_time_ms: Option<i64>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub attempt_number: i64,
    pub next_attempt_at: String,
    pub last_attempt_at: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TransactionTag {
    pub id: i64,
    pub name: String,
    pub color: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TransactionRecord {
    #[serde(default)]
    pub exclude_from_report: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<TransactionTag>>,
    pub id: i64,
    pub order_id: Option<String>,
    pub reference_code: Option<String>,
    pub amount: i64,
    pub bank_code: String,
    pub bank_name: String,
    pub account_number: Option<String>,
    pub sender_name: Option<String>,
    pub transaction_type: TransactionDirection,
    pub transaction_date: String,
    pub description: Option<String>,
    pub balance_after: Option<i64>,
    pub source: String,
    pub webhook_status: String,
    pub raw_data: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deliveries: Option<Vec<WebhookDeliveryRecord>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BankAccountRecord {
    #[serde(default)]
    pub aliases: Vec<String>,
    pub id: i64,
    pub bank_code: String,
    pub bank_bin: String,
    pub bank_name: String,
    pub account_number: String,
    pub account_holder: String,
    pub default_prefix: String,
    pub is_default: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PaymentLinkStatus {
    Pending,
    Underpaid,
    Paid,
    Overpaid,
    Expired,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrderLineItem {
    pub name: String,
    pub qty: i64,
    pub price: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PaymentLinkRecord {
    pub id: i64,
    pub slug: String,
    pub order_code: String,
    pub title: String,
    pub customer_name: Option<String>,
    pub expected_amount: i64,
    pub paid_amount: i64,
    pub discount: i64,
    pub items: Vec<OrderLineItem>,
    pub status: PaymentLinkStatus,
    pub bank_code: String,
    pub bank_bin: String,
    pub bank_name: String,
    pub account_number: String,
    pub account_holder: String,
    pub matched_tx_id: Option<i64>,
    pub expires_at: Option<String>,
    pub paid_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicLegalFeatures {
    pub ai_enabled: bool,
    pub ai_custom_provider: bool,
    pub telegram_enabled: bool,
    pub google_auth_enabled: bool,
    pub mcp_enabled: bool,
    pub turnstile_enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicLegalInfo {
    pub app_title: String,
    pub shop_name: String,
    pub shop_tax_id: String,
    pub shop_address: String,
    pub shop_phone: String,
    pub shop_email: String,
    pub shop_refund_policy: String,
    pub checkout_tax_note: String,
    pub policy_version: String,
    pub features: PublicLegalFeatures,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QrStudioTemplate {
    Sepay,
    Standee,
    Compact,
    Qronly,
    Halftone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HalftoneDitherMethod {
    Floyd,
    Atkinson,
    Bayer,
    Threshold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HalftoneColorMode {
    Custom,
    Bank,
    Photo,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HalftonePreset {
    pub preset_id: String,
    pub name: String,
    pub grid_w: u32,
    pub dither: HalftoneDitherMethod,
    pub contrast: f64,
    pub brightness: f64,
    pub color_mode: HalftoneColorMode,
    pub fg: String,
    pub bg: String,
    pub bits_pack: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rgb_pack: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BillSeqMode {
    DateRandom,
    Counter,
    Random,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogItem {
    pub id: String,
    pub name: String,
    pub price: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sku: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CatalogMappingPreset {
    Auto,
    Woocommerce,
    Shopify,
    Airtable,
    Sheets,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CatalogFieldMapping {
    pub preset: CatalogMappingPreset,
    pub items_path: String,
    pub name_path: String,
    pub price_path: String,
    pub sku_path: String,
    pub category_path: String,
    pub unit_path: String,
    pub price_multiplier: f64,
}

impl Default for CatalogFieldMapping {
    fn default() -> Self {
        Self {
            preset: CatalogMappingPreset::Auto,
            items_path: String::new(),
            name_path: String::new(),
            price_path: String::new(),
            sku_path: String::new(),
            category_path: String::new(),
            unit_path: String::new(),
            price_multiplier: 1.0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptTemplateId {
    ClassicThermal,
    ModernCard,
    TicketStub,
    VintageStamp,
    LuxuryFrame,
    MinimalNordic,
    BoldStreet,
    CorporateInvoice,
    PastelRibbon,
    DarkVip,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReceiptFontStyle {
    Sans,
    Mono,
    Serif,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReceiptDividerStyle {
    Dashed,
    Dotted,
    Solid,
    Double,
    Ornament,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReceiptHeaderAlign {
    Auto,
    Center,
    Left,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReceiptDividerSetting {
    Auto,
    Dashed,
    Dotted,
    Solid,
    Double,
    Ornament,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReceiptLogoShape {
    Rounded,
    Circle,
    Square,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReceiptStyleConfig {
    pub template: ReceiptTemplateId,
    pub accent_color: String,
    pub font_style: ReceiptFontStyle,
    pub header_align: ReceiptHeaderAlign,
    pub divider_style: ReceiptDividerSetting,
    pub show_logo: bool,
    pub logo_shape: ReceiptLogoShape,
    pub logo_size: u32,
    pub custom_tagline: String,
    pub stamp_label: String,
}

impl Default for ReceiptStyleConfig {
    fn default() -> Self {
        Self {
            template: ReceiptTemplateId::ClassicThermal,
            accent_color: "#1d4ed8".to_string(),
            font_style: ReceiptFontStyle::Sans,
            header_align: ReceiptHeaderAlign::Auto,
            divider_style: ReceiptDividerSetting::Auto,
            show_logo: true,
            logo_shape: ReceiptLogoShape::Rounded,
            logo_size: 56,
            custom_tagline: String::new(),
            stamp_label: String::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdminAuthMethod {
    Password,
    Passkey,
    Google,
    CfAccess,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AdminPasswordSource {
    Env,
    Custom,
    Generated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum McpToolGroupId {
    Ledger,
    PosQr,
    Studio,
    Ops,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiProviderMode {
    WorkersAi,
    OpenaiCompatible,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminSessionRecord {
    pub id: i64,
    pub session_id: String,
    pub auth_method: AdminAuthMethod,
    pub user_email: Option<String>,
    pub ip_address: Option<String>,
    pub user_agent: Option<String>,
    pub created_at: String,
    pub last_used_at: String,
    pub expires_at: String,
    pub is_current: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppSettings {
    pub ingest_api_key: String,
    pub ingest_hmac_secret: String,
    pub order_prefixes: Vec<String>,
    pub strict_email_whitelist: bool,
    pub allowed_email_senders: Vec<String>,
    pub telegram_bot_token: String,
    pub telegram_chat_id: String,
    pub telegram_enabled: bool,
    pub ai_fallback_enabled: bool,
    pub ai_model: String,
    pub ai_provider: AiProviderMode,
    pub ai_custom_base_url: String,
    pub ai_custom_api_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_custom_has_key: Option<bool>,
    pub ai_custom_text_model: String,
    pub ai_custom_vision_model: String,
    pub ai_workers_fallback: bool,
    #[serde(default)]
    pub ai_fallback_telegram_notify: bool,
    pub staff_viewer_enabled: bool,
    pub staff_viewer_token: String,
    pub staff_allowed_banks: Vec<String>,
    pub shop_name: String,
    pub shop_phone: String,
    pub shop_address: String,
    pub shop_email: String,
    pub shop_tax_id: String,
    pub shop_refund_policy: String,
    pub checkout_tax_note: String,
    pub public_mask_customer_name: bool,
    pub receipt_footer: String,
    pub qr_subtitle: String,
    #[serde(default)]
    pub report_exclude_rules: Vec<ReportExcludeRule>,
    pub qr_preset_tags: Vec<String>,
    pub bill_prefix: String,
    pub bill_seq_mode: BillSeqMode,
    pub bill_next_seq: i64,
    pub catalog_api_url: String,
    pub catalog_api_key: String,
    pub catalog_mapping: CatalogFieldMapping,
    pub catalog_preset_items: Vec<CatalogItem>,
    pub receipt_logo: String,
    pub receipt_style: ReceiptStyleConfig,
    pub halftone_presets: Vec<HalftonePreset>,
    pub mcp_enabled: bool,
    pub mcp_allow_write: bool,
    pub mcp_api_key: String,
    pub mcp_disabled_groups: Vec<McpToolGroupId>,
    pub google_auth_enabled: bool,
    pub google_client_id: String,
    pub admin_allowed_emails: Vec<String>,
    pub inbound_email_address: String,
    pub email_backup_forward_to: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeCapabilities {
    pub ai_bound: bool,
    pub realtime_bound: bool,
    pub turnstile_configured: bool,
    pub access_configured: bool,
    pub google_tts_configured: bool,
    pub smart_placement: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InboundEventRecord {
    pub id: i64,
    pub channel: String,
    pub external_event_id: String,
    pub status: String,
    pub sender: Option<String>,
    pub recipient: Option<String>,
    pub subject: Option<String>,
    pub preview: Option<String>,
    pub payload_json: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_body: Option<bool>,
    pub error_message: Option<String>,
    pub transaction_id: Option<i64>,
    pub received_at: String,
    pub processed_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WebhookFilterType {
    Credit,
    Debit,
    Both,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebhookRule {
    pub id: i64,
    pub name: String,
    pub url: String,
    pub http_method: String,
    pub payload_format: WebhookPayloadFormat,
    pub auth_type: WebhookAuthType,
    pub secret_key: Option<String>,
    pub api_key: Option<String>,
    pub extra_headers: Option<String>,
    pub custom_template: Option<String>,
    pub filter_type: WebhookFilterType,
    pub filter_banks: Vec<String>,
    pub filter_account: Option<String>,
    pub code_prefixes: Vec<String>,
    pub only_with_code: bool,
    pub min_amount: i64,
    pub require_sepay_ack: bool,
    pub is_active: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountBalanceSummary {
    pub bank_code: String,
    pub bank_name: String,
    pub account_number: String,
    pub account_holder: Option<String>,
    pub latest_balance: Option<i64>,
    pub today_credit: i64,
    pub today_debit: i64,
    pub today_count: i64,
    pub last_tx_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicPaymentCheckout {
    pub slug: String,
    pub order_code: String,
    pub title: String,
    pub customer_name: Option<String>,
    pub expected_amount: i64,
    pub paid_amount: i64,
    pub remaining_amount: i64,
    pub discount: i64,
    pub items: Vec<OrderLineItem>,
    pub status: PaymentLinkStatus,
    pub bank_code: String,
    pub bank_bin: String,
    pub bank_name: String,
    pub account_number: String,
    pub account_holder: String,
    pub expires_at: Option<String>,
    pub paid_at: Option<String>,
    pub app_title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shop_phone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shop_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shop_email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shop_tax_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shop_refund_policy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checkout_tax_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt_footer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt_logo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt_style: Option<ReceiptStyleConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicPaymentLinkRealtimeSnapshot {
    pub slug: String,
    pub order_code: String,
    pub status: PaymentLinkStatus,
    pub expected_amount: i64,
    pub paid_amount: i64,
    pub remaining_amount: i64,
    pub paid_at: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DailySeriesPoint {
    pub date: String,
    pub credit: i64,
    pub debit: i64,
    pub count: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DashboardSummary {
    pub today_credit: i64,
    pub today_debit: i64,
    pub today_count: i64,
    pub total_count: i64,
    pub webhook_success_count: i64,
    pub webhook_failed_count: i64,
    pub webhook_success_rate: i64,
    pub active_webhooks_count: i64,
    pub daily_series: Vec<DailySeriesPoint>,
    pub pending_confirmations: Vec<InboundEventRecord>,
    pub recent_transactions: Vec<TransactionRecord>,
    pub account_summaries: Vec<AccountBalanceSummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IngestOutcomeStatus {
    Processed,
    Duplicate,
    Skipped,
    ForwardConfirmation,
    RejectedSpoof,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IngestOutcome {
    pub status: IngestOutcomeStatus,
    pub message: String,
    pub duplicate: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transaction: Option<TransactionRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parsed: Option<ParsedTransactionResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub batch_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub processed_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duplicate_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub results: Option<Vec<IngestOutcome>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptVerificationVerdict {
    MatchedLedger,
    PendingUnverified,
    AccountMismatch,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReceiptVerificationExtracted {
    pub amount: Option<i64>,
    pub bank_code: Option<String>,
    pub recipient_account: Option<String>,
    pub transfer_content: Option<String>,
    pub reference_code: Option<String>,
    pub transfer_time: Option<String>,
    pub confidence: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReceiptVerificationMatchedAccount {
    pub id: i64,
    pub bank_code: String,
    pub bank_name: String,
    pub account_number: String,
    pub account_holder: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReceiptVerificationMatchedTransaction {
    pub id: String,
    pub bank_code: String,
    pub account_number: String,
    pub amount: i64,
    pub order_id: Option<String>,
    pub content: String,
    pub transaction_date: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReceiptVerificationResult {
    pub verdict: ReceiptVerificationVerdict,
    pub verdict_label: String,
    pub advisory_only: bool,
    pub auto_credited: bool,
    pub model_used: String,
    pub extracted: ReceiptVerificationExtracted,
    pub matched_account: Option<ReceiptVerificationMatchedAccount>,
    pub matched_transaction: Option<ReceiptVerificationMatchedTransaction>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScannedMenuItem {
    pub name: String,
    pub price: i64,
    pub category: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScannedMenuResult {
    pub model_used: String,
    pub items: Vec<ScannedMenuItem>,
    pub lines_text: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemVersionSource {
    GithubRelease,
    GithubPackageJson,
    Fallback,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemVersionStatus {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub upstream_repo: String,
    pub release_url: String,
    pub release_name: Option<String>,
    pub release_notes: Option<String>,
    pub published_at: Option<String>,
    pub checked_at: String,
    pub cached: bool,
    pub source: SystemVersionSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CatalogInspectionResult {
    pub items: Vec<CatalogItem>,
    pub count: usize,
    pub detected_array_paths: Vec<String>,
    pub sample_keys: Vec<String>,
    pub raw_sample: Vec<serde_json::Map<String, serde_json::Value>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MergedCatalogResult {
    pub items: Vec<CatalogItem>,
    pub remote_count: usize,
    pub preset_count: usize,
    pub api_configured: bool,
    pub catalog_mapping: CatalogFieldMapping,
    pub source_error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogAiPromptTemplate {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub script: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum OpenApiScope {
    #[serde(rename = "events:stream")]
    EventsStream,
    #[serde(rename = "transactions:read")]
    TransactionsRead,
    #[serde(rename = "links:read")]
    LinksRead,
    #[serde(rename = "links:write")]
    LinksWrite,
}

impl OpenApiScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::EventsStream => "events:stream",
            Self::TransactionsRead => "transactions:read",
            Self::LinksRead => "links:read",
            Self::LinksWrite => "links:write",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "events:stream" => Some(Self::EventsStream),
            "transactions:read" => Some(Self::TransactionsRead),
            "links:read" => Some(Self::LinksRead),
            "links:write" => Some(Self::LinksWrite),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiKeyRecord {
    pub id: i64,
    pub name: String,
    pub key_prefix: String,
    pub scopes: Vec<OpenApiScope>,
    pub allowed_banks: Vec<String>,
    pub order_prefixes: Vec<String>,
    pub allowed_origins: Vec<String>,
    pub allow_sensitive: bool,
    pub is_active: bool,
    pub online_sockets: usize,
    pub last_used_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiKeysMeta {
    pub total_online_sockets: usize,
    pub latest_event_id: i64,
    pub stream_url: String,
    pub openapi_url: String,
    pub docs_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiKeyFilterConfig {
    pub id: i64,
    pub name: String,
    pub scopes: Vec<OpenApiScope>,
    pub allowed_banks: Vec<String>,
    pub order_prefixes: Vec<String>,
    pub allowed_origins: Vec<String>,
    pub allow_sensitive: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiErrorResponse {
    pub error: String,
    pub code: String,
    pub status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiTransaction {
    pub id: i64,
    pub bank_code: String,
    pub bank_name: String,
    pub account_number: Option<String>,
    pub amount: i64,
    pub currency: String,
    pub transaction_type: TransactionDirection,
    pub order_code: Option<String>,
    pub reference_code: Option<String>,
    pub sender_name: Option<String>,
    pub description: String,
    pub transaction_date: String,
    pub created_at: String,
    pub balance_after: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiPaymentLink {
    pub slug: String,
    pub order_code: String,
    pub title: String,
    pub customer_name: Option<String>,
    pub expected_amount: i64,
    pub paid_amount: i64,
    pub remaining_amount: i64,
    pub discount: i64,
    pub status: PaymentLinkStatus,
    pub bank_code: String,
    pub bank_bin: String,
    pub bank_name: String,
    pub account_number: String,
    pub account_holder: String,
    pub checkout_url: String,
    pub qr_image_url: String,
    pub vietqr_payload: String,
    pub matched_tx_id: Option<i64>,
    pub expires_at: Option<String>,
    pub paid_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiPaymentLinkSnapshot {
    pub slug: String,
    pub order_code: String,
    pub status: PaymentLinkStatus,
    pub expected_amount: i64,
    pub paid_amount: i64,
    pub remaining_amount: i64,
    pub bank_code: String,
    pub paid_at: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenApiBankAccount {
    pub id: i64,
    pub bank_code: String,
    pub bank_bin: String,
    pub bank_name: String,
    pub account_number: String,
    pub account_holder: String,
    pub default_prefix: String,
    pub is_default: bool,
    pub qr_image_url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OpenApiEventEnvelope {
    pub event_id: i64,
    #[serde(rename = "type")]
    pub event_type: String,
    pub test: bool,
    pub timestamp: String,
    pub data: serde_json::Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenEndpointAuthMethod {
    None,
    ClientSecretPost,
    ClientSecretBasic,
}

impl TokenEndpointAuthMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::ClientSecretPost => "client_secret_post",
            Self::ClientSecretBasic => "client_secret_basic",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "none" => Some(Self::None),
            "client_secret_post" => Some(Self::ClientSecretPost),
            "client_secret_basic" => Some(Self::ClientSecretBasic),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpOauthClientRecord {
    pub client_id: String,
    pub client_name: String,
    pub redirect_uris: Vec<String>,
    pub token_endpoint_auth_method: TokenEndpointAuthMethod,
    pub active_tokens: i64,
    pub last_used_at: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpOauthSessionRecord {
    pub id: i64,
    pub client_id: String,
    pub client_name: String,
    pub scope: String,
    pub created_at: String,
    pub expires_at: String,
    pub last_used_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum UniversalDirection {
    In,
    Out,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UniversalRuleMode {
    Regex,
    Template,
    Builder,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UniversalDirectionMode {
    Auto,
    In,
    Out,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UniversalFieldName {
    Amount,
    Currency,
    Direction,
    TransactionId,
    Account,
    Description,
    Balance,
    OccurredAt,
    SenderName,
    OrderId,
}

impl UniversalFieldName {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Amount => "amount",
            Self::Currency => "currency",
            Self::Direction => "direction",
            Self::TransactionId => "transactionId",
            Self::Account => "account",
            Self::Description => "description",
            Self::Balance => "balance",
            Self::OccurredAt => "occurredAt",
            Self::SenderName => "senderName",
            Self::OrderId => "orderId",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "amount" => Some(Self::Amount),
            "currency" => Some(Self::Currency),
            "direction" => Some(Self::Direction),
            "transactionId" | "transaction_id" | "reference_code" => Some(Self::TransactionId),
            "account" | "account_number" => Some(Self::Account),
            "description" => Some(Self::Description),
            "balance" | "balance_after" => Some(Self::Balance),
            "occurredAt" | "occurred_at" | "transaction_date" => Some(Self::OccurredAt),
            "senderName" | "sender_name" => Some(Self::SenderName),
            "orderId" | "order_id" => Some(Self::OrderId),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniversalParsedTransaction {
    pub amount: Option<f64>,
    pub currency: Option<String>,
    pub direction: UniversalDirection,
    pub transaction_id: Option<String>,
    pub account: Option<String>,
    pub description: Option<String>,
    pub balance: Option<f64>,
    pub occurred_at: Option<String>,
    pub source: String,
    pub raw_message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BuilderFieldExtractor {
    pub field: UniversalFieldName,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    #[serde(default = "default_extractor_kind")]
    pub kind: String,
    #[serde(default)]
    pub required: bool,
}

fn default_extractor_kind() -> String {
    "line".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UniversalParserRuleVersion {
    pub version: i64,
    pub updated_at: String,
    pub name: String,
    pub mode: UniversalRuleMode,
    #[serde(default)]
    pub regex_pattern: String,
    #[serde(default)]
    pub template_pattern: String,
    #[serde(default)]
    pub builder_fields: Vec<BuilderFieldExtractor>,
    #[serde(default)]
    pub field_mappings: BTreeMap<String, UniversalFieldName>,
    #[serde(default)]
    pub sources: Vec<String>,
    #[serde(default)]
    pub sender_filter: String,
    #[serde(default)]
    pub include_keywords: Vec<String>,
    #[serde(default)]
    pub exclude_keywords: Vec<String>,
    #[serde(default = "default_direction_mode")]
    pub direction_mode: UniversalDirectionMode,
    #[serde(default = "default_currency")]
    pub currency: String,
    #[serde(default)]
    pub bank_code: String,
    #[serde(default)]
    pub bank_name: String,
    #[serde(default)]
    pub priority: i64,
    #[serde(default = "default_true")]
    pub case_insensitive: bool,
    #[serde(default)]
    pub required_fields: Vec<UniversalFieldName>,
}

fn default_direction_mode() -> UniversalDirectionMode {
    UniversalDirectionMode::Auto
}
fn default_currency() -> String {
    "VND".to_string()
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UniversalParserRule {
    pub id: String,
    #[serde(default = "default_owner")]
    pub owner_id: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub version: i64,
    pub updated_at: String,
    pub created_at: String,
    pub name: String,
    pub mode: UniversalRuleMode,
    #[serde(default)]
    pub regex_pattern: String,
    #[serde(default)]
    pub template_pattern: String,
    #[serde(default)]
    pub builder_fields: Vec<BuilderFieldExtractor>,
    #[serde(default)]
    pub field_mappings: BTreeMap<String, UniversalFieldName>,
    #[serde(default)]
    pub sources: Vec<String>,
    #[serde(default)]
    pub sender_filter: String,
    #[serde(default)]
    pub include_keywords: Vec<String>,
    #[serde(default)]
    pub exclude_keywords: Vec<String>,
    #[serde(default = "default_direction_mode")]
    pub direction_mode: UniversalDirectionMode,
    #[serde(default = "default_currency")]
    pub currency: String,
    #[serde(default)]
    pub bank_code: String,
    #[serde(default)]
    pub bank_name: String,
    #[serde(default)]
    pub priority: i64,
    #[serde(default = "default_true")]
    pub case_insensitive: bool,
    #[serde(default)]
    pub required_fields: Vec<UniversalFieldName>,
    #[serde(default)]
    pub previous_versions: Vec<UniversalParserRuleVersion>,
}

fn default_owner() -> String {
    "default".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UniversalParserSample {
    pub id: String,
    #[serde(default = "default_owner")]
    #[serde(rename = "owner_id")]
    pub owner_id: String,
    pub name: String,
    pub source: String,
    #[serde(default)]
    pub sender: String,
    pub raw_message: String,
    pub expected_amount: Option<f64>,
    #[serde(rename = "created_at")]
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UniversalParserConfig {
    #[serde(default = "default_schema_version")]
    pub schema_version: i64,
    #[serde(default = "default_true")]
    pub builtin_fallback_enabled: bool,
    #[serde(default)]
    pub rules: Vec<UniversalParserRule>,
    #[serde(default)]
    pub saved_samples: Vec<UniversalParserSample>,
}

fn default_schema_version() -> i64 {
    1
}

impl Default for UniversalParserConfig {
    fn default() -> Self {
        Self {
            schema_version: 1,
            builtin_fallback_enabled: true,
            rules: Vec::new(),
            saved_samples: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UniversalValidationResult {
    pub valid: bool,
    pub missing_fields: Vec<String>,
    pub invalid_fields: Vec<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UniversalRuleTrace {
    pub rule_id: String,
    pub rule_name: String,
    pub priority: i64,
    pub mode: UniversalRuleMode,
    pub version: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
    pub matched: bool,
    pub valid: bool,
    pub captures: BTreeMap<String, String>,
    pub validation_errors: Vec<String>,
    pub elapsed_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MatchedRuleSummary {
    pub id: String,
    pub name: String,
    pub version: i64,
    pub priority: i64,
    pub mode: UniversalRuleMode,
    pub bank_code: String,
    pub bank_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UniversalParserEngineResult {
    pub matched: bool,
    pub used_builtin_fallback: bool,
    pub matched_rule: Option<MatchedRuleSummary>,
    pub normalized: UniversalParsedTransaction,
    pub validation: UniversalValidationResult,
    pub bank_code: String,
    pub bank_name: String,
    pub order_id: Option<String>,
    pub sender_name: Option<String>,
    pub rule_traces: Vec<UniversalRuleTrace>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiTestMode {
    Auto,
    Force,
    Off,
}

impl AiTestMode {
    pub fn from_args(ai_mode: Option<&str>, use_ai: Option<bool>) -> Self {
        if let Some(raw) = ai_mode.map(str::trim) {
            if raw.eq_ignore_ascii_case("force") {
                return Self::Force;
            }
            if raw.eq_ignore_ascii_case("off") {
                return Self::Off;
            }
            if raw.eq_ignore_ascii_case("auto") {
                return Self::Auto;
            }
        }
        match use_ai {
            Some(true) => Self::Force,
            Some(false) => Self::Off,
            None => Self::Auto,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParserAiStatus {
    pub ai_bound: bool,
    pub ai_runtime_available: bool,
    pub ai_fallback_enabled: bool,
    pub ai_provider: AiProviderMode,
    pub ai_model: String,
    pub ai_custom_text_model: String,
    pub ai_workers_fallback: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DuplicateCheckPreview {
    pub would_be_duplicate: bool,
    pub reason: Option<String>,
    pub matched_transaction_id: Option<i64>,
    pub derived_event_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PipelinePreprocessingReport {
    pub source: String,
    pub sender: String,
    pub subject: String,
    pub raw_length: usize,
    pub normalized_text: String,
    pub stripped_ios_noise: bool,
    pub batch_segments: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PipelineRegexStageReport {
    pub matched: bool,
    pub matched_rule_name: Option<String>,
    pub used_builtin_fallback: bool,
    pub rule_traces_count: usize,
    pub regex_amount: i64,
    pub regex_bank_code: String,
    pub regex_direction: TransactionDirection,
    pub regex_reference_code: Option<String>,
    pub regex_order_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PipelineAiPromptPair {
    pub system: String,
    pub user: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PipelineAiStageReport {
    pub ai_bound: bool,
    pub ai_runtime_available: bool,
    pub ai_fallback_enabled: bool,
    pub ai_mode: AiTestMode,
    pub should_invoke_fallback: bool,
    pub invoked: bool,
    pub used_ai: bool,
    pub provider: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_output: Option<String>,
    pub prompt: PipelineAiPromptPair,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PipelineValidationStageReport {
    pub valid: bool,
    pub errors: Vec<String>,
    pub duplicate_check: DuplicateCheckPreview,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationPipelineStages {
    pub preprocessing: PipelinePreprocessingReport,
    pub regex_engine: PipelineRegexStageReport,
    pub workers_ai: PipelineAiStageReport,
    pub validation_and_dedupe: PipelineValidationStageReport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiPromptsBundle {
    pub classifier_system: String,
    pub classifier_user: String,
    pub rule_generator: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiGeneratedRuleOutcome {
    pub ok: bool,
    pub rules: Vec<UniversalParserRule>,
    pub dry_run: Option<UniversalParserEngineResult>,
    #[serde(default)]
    pub saved: bool,
    pub provider_used: String,
    pub model_used: String,
    pub latency_ms: i64,
    pub prompt_used: String,
    pub raw_reply: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReportExcludeRule {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    #[serde(default)]
    pub keyword: String,
    #[serde(default)]
    pub bank_code: String,
    #[serde(default)]
    pub account_number: String,
    #[serde(default)]
    pub transaction_type: String,
}
