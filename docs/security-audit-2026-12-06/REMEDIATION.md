# Remediation Log — `pay-personal` Rust + TypeScript (`2026-12-06`)

## 1. Fixes Applied

| ID | File(s) Modified | Change Summary |
|---|---|---|
| `F-001` | `src/shared/universal-parser.ts` (`validateSafeRegex`), `crates/pay-core/src/universal_parser.rs` (`validate_safe_regex`) | Upgraded nested-quantifier stack to track per-frame `(hasQuant, hasAlt)`; distinguished group headers `(?...)` from `?` quantifiers; rejected quantified groups with inner `?` or alternation `|` such as `(a?)+$` and `(a|aa)+$`; capped `{m,n}` repetitions `<= 512`; rejected trailing unescaped `\`; fixed Rust escape index advancement to step by `char::len_utf8`. |
| `F-002` | `crates/pay-core/src/db/webhooks.rs` (`update_webhook`), `crates/pay-worker/src/routes/ledger_admin.rs`, `crates/pay-core/src/mcp.rs`, `src/worker/db.ts` (`updateWebhook`), `src/worker/index.ts`, `src/worker/mcp.ts` | Enforced canonical origin-binding check in `update_webhook` (Rust) and `updateWebhook` (TS): changing a webhook URL to a different origin fails unless stored `api_key` / `secret_key` / `extra_headers` are re-entered/cleared (or `auth_type` is changed away from those credentials); masked placeholder inputs (`••••`) are normalized rather than bypassing origin checks; added `maskSecretPreview` redaction on TS `GET /api/webhooks`, `POST /api/webhooks`, and `PUT /api/webhooks/:id`. |
| `F-003` | `crates/pay-worker/src/routes/universal_parser.rs` (`query_param`, `resolve_parser_owner`, `put_parser_config`, `post_parser_rule`), `src/worker/index.ts` (`PUT /api/parser/config`, `POST /api/parser/rules`) | Restricted `builtin_fallback_enabled` mutation to `owner_id == "default"`; deduplicated/regenerated rule & sample IDs whenever an ID collides with another owner's rules/samples; checked `409` conflict in `POST /api/parser/rules` only within the caller's `owner_id`; switched Rust `query_param` / `resolve_parser_owner` to `url::form_urlencoded::parse` so `%40` decodes identically to TS `URLSearchParams`. |
| `F-004` | `crates/pay-worker/src/routes/universal_parser.rs` (`get_parser_logs`), `src/worker/index.ts` (`GET /api/parser/logs`) | Changed `include_payload` / `includePayload` default from `true` to `false`, requiring explicit `?include_payload=1` or `?include_payload=true` when raw payload blobs are needed. |
| `F-005` | `scripts/build-rust.mjs` | Removed unpinned `curl .../cargo-bins/cargo-binstall/main/install-from-binstall-release.sh \| bash`; uses preinstalled `cargo-binstall` only if already present on the CI runner, otherwise executes verified `cargo install --locked worker-build --version 0.9.0`. |

## 2. Regression Tests Added (Allow + Deny)
- **TypeScript (`test/universal-parser.test.ts`):**
  - Denies ReDoS payloads (`^(?<amount>(a?)+)$`, `^(?<description>([a-z0-9]?)*)$`, `^(?<description>(a|aa)+)$`, `[0-9]{1,2000}`, trailing `\`); allows presets and ACB template.
  - Verifies non-default owner `?owner=bob%40shop.vn` cannot flip `default` owner's `builtin_fallback_enabled` or hijack `upr_shared_probe`.
  - Verifies `GET /api/parser/logs` returns `payload_json: null` by default and includes `payload_json` when `?include_payload=1`.
  - Verifies `/api/webhooks` masks `api_key`, `PUT /api/webhooks/:id` rejects cross-origin URL change without fresh credentials (400), and same-origin URL change succeeds (200).
- **Rust (`crates/pay-core/tests/audit_rust_2026_12_06.rs`):**
  - Mirrors `F-001` allow/deny checks including multi-byte UTF-8 escaped `\Đ`.
  - Verifies MCP `manage_webhook` cross-origin `url` update returns `isError: true` and preserves stored URL, while `update_webhook` same-origin update succeeds and retains `api_key`.
