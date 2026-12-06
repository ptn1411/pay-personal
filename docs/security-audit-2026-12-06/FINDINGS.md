# Findings Detail — `pay-personal` (Rust + TypeScript)

## Summary
- **Confirmed:** 5 (`1 High`, `3 Medium`, `1 Low`) — **all 5 remediated and verified in this audit.**
- **Rejected:** 3 (`SQL Injection`, `SSRF Bypass`, `DOM XSS & Widget Rendering` verified negative across both Rust and TypeScript).
- **Needs Validation:** 0.

---

## F-001 [Confirmed — High]: ReDoS Validator Bypass via `?` Quantifier & Quantified Alternation (`validateSafeRegex` / `validate_safe_regex`)
- **Trust Boundary:** Authenticated rule author / scoped owner -> Universal Parser regex validator -> JS V8 `RegExp` & Rust `regex-lite` PikeVM.
- **Locations:** `src/shared/universal-parser.ts:113-199`, `crates/pay-core/src/universal_parser.rs:148-260`, `src/shared/universal-parser.ts:729`.
- **Root Cause & Impact:** `validateSafeRegex` and `validate_safe_regex` tracked only `*`, `+`, and `{m,n}`, omitting `?` (`0..1`) quantifiers inside repeated groups (`(a?)+$`, `([a-z0-9]?)*$`) and quantified alternation (`(a|aa)+$`), allowing catastrophic backtracking in the JS `RegExp` runtime (`MAX_PARSER_WALL_MS` checks elapsed time only between rules, not inside a single `exec()`). In Rust, backslash escape scanning used `i += 2` bytes rather than full UTF-8 scalar length.
- **Remediation Applied:** Replaced boolean stack with `(hasQuant, hasAlt)` frames, distinguished group headers `(?...)` from `?` quantifiers, rejected quantified alternation/inner quantifiers, capped `{m,n}` to `512`, rejected trailing `\`, and stepped Rust escapes by `char::len_utf8`. Verified with allow/deny unit tests in TS and Rust.

## F-002 [Confirmed — Medium]: Outbound Webhook Cross-Origin Credential Retention & Unmasked TS Admin Responses
- **Trust Boundary:** Authenticated operator / MCP `mcp:write` client -> `update_webhook` / `updateWebhook` / `/api/webhooks` -> Stored outbound credentials (`api_key`, `secret_key`, `extra_headers`).
- **Locations:** `crates/pay-core/src/db/webhooks.rs:261-391`, `crates/pay-core/src/mcp.rs:1647`, `src/worker/db.ts:2086-2136`, `src/worker/index.ts:2083-2118`, `src/worker/mcp.ts:1981`.
- **Root Cause & Impact:** Changing a webhook URL's target host/origin via `manage_webhook` (`update`) or `PUT /api/webhooks/:id` silently carried over previously stored `api_key`, HMAC `secret_key`, or `extra_headers` to the new host. Additionally, TS `/api/webhooks` admin endpoints returned unmasked `secret_key` / `api_key`, diverging from Rust `redact_webhook_rule`.
- **Remediation Applied:** Enforced canonical origin comparison inside both Rust `update_webhook` and TS `updateWebhook` whenever `url` is modified, blocking cross-origin updates that would carry over stored secrets or `extra_headers` without re-entry/clearing, and masked `secret_key` / `api_key` on TS admin webhook responses.

## F-003 [Confirmed — Medium]: Universal Parser Multi-Owner Isolation Gaps & Rust Query Percent-Decoding Mismatch
- **Trust Boundary:** Non-default scoped owner (`?owner=bob%40shop.vn`) -> `PUT /api/parser/config`, `POST /api/parser/rules` -> Global `builtin_fallback_enabled` & rule ID namespace.
- **Locations:** `crates/pay-worker/src/routes/universal_parser.rs:55-75, 227-355`, `src/worker/index.ts:2882-2955`.
- **Root Cause & Impact:** Any non-default owner calling `PUT /api/parser/config` could toggle global `builtin_fallback_enabled`, rule ID uniqueness in `POST /api/parser/rules` probed IDs globally across owners, and Rust `query_param` / `resolve_parser_owner` did not percent-decode `%40`.
- **Remediation Applied:** Restricted `builtin_fallback_enabled` edits to `owner_id == "default"`, scoped duplicate-ID checks per `owner_id` (regenerating IDs on cross-owner collision), and switched Rust `query_param` to `url::form_urlencoded::parse`.

## F-004 [Confirmed — Low]: Excessive Raw Payload Exposure in `GET /api/parser/logs`
- **Trust Boundary:** Admin log endpoint -> `listInboundEvents` -> Raw `payload_json` column (full MIME messages & forwarding tokens).
- **Locations:** `crates/pay-worker/src/routes/universal_parser.rs:857`, `src/worker/index.ts:3239`.
- **Root Cause & Impact:** Hardcoding `include_payload: true` returned raw payload blobs for up to 200 events when UI logs only display summary fields.
- **Remediation Applied:** Defaulted `include_payload` / `includePayload` to `false` unless explicitly requested with `?include_payload=1`.

## F-005 [Confirmed — Medium]: Unpinned `main`-Branch Remote Script Execution (`curl | bash`) in CI Bootstrap
- **Trust Boundary:** Upstream mutable GitHub `main` branch -> `scripts/build-rust.mjs` -> Cloudflare CI build environment.
- **Locations:** `scripts/build-rust.mjs:175-185`.
- **Root Cause & Impact:** Installing `cargo-binstall` via `curl ... https://raw.githubusercontent.com/cargo-bins/cargo-binstall/main/install-from-binstall-release.sh | bash` lacked commit pinning or digest verification.
- **Remediation Applied:** Removed remote `curl | bash` installer; reuses preinstalled `cargo-binstall` only when already present, otherwise uses verified `cargo install --locked worker-build --version 0.9.0`.

## F-006..F-008 [Rejected — Verified Controls Hold]
- **F-006 (`SQL Injection`):** Rejected — all SQL queries across Rust (`pay-core/src/db/*`) and TS (`src/worker/db.ts`) bind user parameters via `?`, escape `LIKE` metacharacters (`ESCAPE '\'`), and quote FTS5 prefix tokens.
- **F-007 (`SSRF`):** Rejected — both runtimes enforce HTTPS, reject private/loopback/link-local/CGNAT/NAT64/Teredo/6to4/ULA literals and credentialed URLs, and confine redirect following strictly to single-hop `script.google.com` -> `*.googleusercontent.com` without auth headers.
- **F-008 (`DOM XSS & Widgets`):** Rejected — zero unsafe HTML/JS execution sinks across `src/` and `crates/pay-core/src/widgets/qr-checkout.html`.

---
Nếu dự án giúp ích cho công việc nghiên cứu hoặc phòng thủ của bạn, bạn có thể ủng hộ để duy trì tài liệu, test và các workflow mới. Mọi khoản đóng góp đều hoàn toàn tự nguyện.

- Ngân hàng: **TPBank**
- Chủ tài khoản: **PHAM THANH NAM**
- Số tài khoản: **69238686888**

<p align="center">
  <img src="https://raw.githubusercontent.com/ptn1411/skill/main/qr-sepay.png" alt="QR SePay TPBank" width="300">
</p>
