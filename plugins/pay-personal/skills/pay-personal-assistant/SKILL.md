---
name: pay-personal-assistant
description: >-
  Manage Pay Personal revenue reconciliation, itemized VietQR payment links,
  catalog_api_url JSON mapping, and 10 receipt templates over MCP (OAuth 2.1 +
  interactive MCP Apps widgets). Use whenever the user asks to check VietQR
  transfers, create a payment link, configure a shop receipt, or sync menu items.
---

# Pay Personal Assistant (VietQR & Sổ Thu Chi)

Use this workflow when operating the `pay-personal` MCP server for Vietnamese shop owners (currency: integer **VND**, e.g. `150000` for `150.000đ`).

## Access & Guardrails

- **Check permissions first**: Call `get_shop_settings` (or inspect `can_write`). If the connection uses an OAuth `mcp:read` token or `mcp_allow_write` is `false`, do not attempt write tools; explain clearly and offer read-only reports or VietQR previews instead.
- **Shop bank allowlist**: VietQR and payment links reconcile against accounts saved in `list_bank_accounts`. Always inspect `list_bank_accounts` before calling `generate_vietqr` or `create_payment_link`, and prefer the shop's default bank account unless the user specifies another saved account.
- **No secret exposure**: Never echo or ask for raw admin passwords, Telegram bot tokens, HMAC secrets, or OAuth tokens in chat responses.

## Core Workflows

### 1. Daily Revenue & Transfer Reconciliation (Đối soát doanh thu)

1. Call `get_dashboard_summary` to retrieve today's credit/debit totals, 7-day `daily_series`, account balances, and pending confirmations (renders `ui://pay-personal/dashboard.html`).
2. Use `list_transactions` (filter by `type`, `bank_code`, `search`, `page`, `limit`) or `check_order_payment` (`order_code`) to verify a specific order transfer.
3. If an expected bank email did not become a transaction, call `list_inbound_events` (`channel: "email"`) to spot failed parses or unconfirmed Gmail forwarding notices.

### 2. Itemized VietQR & Payment Links (Tạo QR & Link thu tiền)

1. Optional menu lookup: call `get_product_catalog` to fetch item prices/SKUs so totals match the shop's menu.
2. **Quick counter QR**: Call `generate_vietqr` with `amount` (integer VND), `content` (order code e.g. `DH1024`), and `template` (`sepay` | `standee` | `compact` | `qronly` | `halftone`). Returns `qr_png_data_url` + `/img` URL + renders `ui://pay-personal/qr-checkout.html`.
3. **Tracked checkout link**: Call `create_payment_link` with `title`, `items` (`[{ name, qty, price }]`), optional `discount`, `customer_name`, and `expires_in_minutes`. Returns `checkout_url`, `order_code`, and live VietQR PNG.
4. Use `cancel_payment_link` or `delete_payment_link` (by `id` or `order_code`) to clean up cancelled or test links.

### 3. Inspect & Map `catalog_api_url` JSON (Chuẩn hoá bảng giá)

1. Inspect current catalog setup via `get_shop_settings` and `get_product_catalog`.
2. **Always dry-run first**: Call `configure_catalog_api` with `save: false` (supplying `url` or `sample_json` and optional `mapping` preset `auto | woocommerce | shopify | airtable | sheets | custom`).
3. Review `detected_array_paths`, `sample_keys`, and normalized preview items. Adjust `items_path`, `name_path`, `price_path`, `sku_path`, `category_path`, `unit_path`, and `price_multiplier` (e.g. `1000` if upstream prices are in thousands) until item prices are accurate integer VND.
4. Persist only after verification by calling `configure_catalog_api` with `save: true`. For quick manual menus, use `manage_product_catalog` (`action: "import_lines"`).

### 4. Customize the 10 Receipt Templates (Tuỳ biến mẫu hoá đơn)

1. Read `pay://receipt/templates` (or `get_shop_settings`, which opens `ui://pay-personal/shop-studio.html`) to review the 10 templates:
   - `classic_thermal`, `modern_card`, `ticket_stub`, `vintage_stamp`, `luxury_frame`, `minimal_nordic`, `bold_street`, `corporate_invoice`, `pastel_ribbon`, `dark_vip`.
2. Update branding via `configure_receipt_style` (`template`, `accent_color`, `font_style`, `header_align`, `divider_style`, `show_logo`, `logo_shape`, `logo_size`, `custom_tagline`, `stamp_label`, `receipt_footer`, `bill_prefix`, `bill_seq_mode`).
3. Update shop identity (`shop_name`, `shop_phone`, `shop_address`, `qr_subtitle`) via `update_shop_settings`, or create procedural QR art styles with `manage_halftone_presets`.

### 5. iPhone Notification Pipeline (Regex Engine + Cloudflare Workers AI)

1. Read `pay://parser/rules` or call `get_regex_and_ai_config` (optionally passing `validate_pattern` or `sample_text`) to inspect active Universal Parser rules, ReDoS safety, and Workers AI status.
2. Dry-run any iPhone / SMS / Push / Email notification via `parse_bank_message` (`source: "ios_shortcut"`, `ai_mode: "auto" | "force" | "off"`). Inspect the 5-stage trace (`stages.preprocessing`, `stages.regex_engine`, `stages.workers_ai`, `stages.validation_and_dedupe`) and ready-to-use `ai_prompts`.
3. Use `manage_workers_ai` (`list_models`, `configure`, `test_classify`, `generate_regex_rule`) to test or synthesize ReDoS-safe linear Regex rules directly from sample iPhone notifications, and `manage_regex_rules` (`create`, `update`, `toggle`, `restore_version`, `save_sample`, `import_ai_payload`) to persist and version rules.
4. Commit real notifications through the full 5-stage pipeline (including `reference_code` cross-channel deduplication) via `ingest_notification`.
