# Kế hoạch viết lại Backend `pay-personal` sang Rust (`workers-rs`)

> Nhánh triển khai: `feat/rust-worker` (tách từ `main`)  
> Mục tiêu: Đạt **100% parity** với toàn bộ 21 module backend TypeScript (`src/worker/*`) bằng Rust (`workers-rs` + `axum`), giữ nguyên giao diện React 18 (`src/client/` -> `dist/client` qua Cloudflare Static Assets) và toàn bộ schema D1 SQLite (`migrations/0001..0009`).

---

## 1. Các quyết định kiến trúc đã chốt

1. **Phạm vi chuyển đổi**: Viết lại toàn bộ backend Worker sang Rust (`workers-rs` 0.9 + `axum` 0.8), giữ nguyên React UI (`dist/client` qua `ASSETS`) và D1 migrations `0001..0009`. Chia làm **5 milestone (M1 → M5)**; giữ tạm `src/worker/` và `test/` để đối chiếu parity rồi dọn sạch ở M5.
2. **Ngân sách Cloudflare Workers Free Tier**:
   - Kích thước WASM nén gzip **<= 3 MiB** (cổng kiểm tra tự động qua `scripts/check-wasm-size.mjs`; ngưỡng cảnh báo sớm ở M1 <= 1.8 MiB).
   - CPU mỗi request **<= 10 ms**.
   - Chọn crate gọn nhẹ: `axum` (`default-features = false`, chỉ bật `json`, `query`, `matched-path`), `regex-lite`, `miniz_oxide`, `qrcode` (`default-features = false`), không kéo `image` crate hay pure-Rust TLS/X.509 nặng.
   - Các tác vụ bất đối xứng / mã hoá nặng ở các milestone sau (JWKS RS256/ES256, VAPID P-256, RFC 8291 Web Push encryption) dùng trực tiếp Web Crypto (`SubtleCrypto` qua `web-sys`) có sẵn trong V8 isolate.
   - Profile release: `opt-level = "z"`, `lto = true`, `codegen-units = 1`, `panic = "abort"`, `strip = true`, kèm `wasm-opt -Oz` thông qua `worker-build --release`.
3. **Cấu trúc Cargo Workspace & Wrangler**:
   - `crates/pay-core`: Thư viện Rust thuần (không phụ thuộc `worker`, `wasm-bindgen`, `web-sys`), chứa toàn bộ logic domain, parser, VietQR/PNG, crypto đối xứng, và lớp truy vấn SQL trừu tượng qua trait `DbExecutor`.
   - `crates/pay-worker`: Binary WASM (`cdylib`) tích hợp `workers-rs` 0.9, `axum` 0.8, `D1Executor`, `RealtimeHub` Durable Object, `#[event(fetch)]`, `#[event(email)]`, `#[event(scheduled)]`, và `ASSETS` fallback.
   - `wrangler.jsonc`: Giữ cấu hình drop-in (`name: "pay-personal"`, D1 `pay-personal-db`, DO `RealtimeHub`, `AI`, `ASSETS`, cron `*/2 * * * *`) và bổ sung `env.staging` (`pay-personal-rust-staging`) để test tách biệt khi cần.
4. **Chiến lược kiểm thử 2 tầng**:
   - **Tầng 1 (Native)**: `cargo test --workspace` trong `pay-core` dùng `rusqlite` SQLite in-memory chạy toàn bộ `migrations/0001..0009` + test vector port từ `test/*.test.ts`.
   - **Tầng 2 (Runtime Edge local + Gate)**: Smoke/integration test HTTP/WS/Email/Cron trực tiếp trên `wrangler dev --local` + cổng kiểm tra dung lượng WASM gzip <= 3 MiB.

---

## 2. Cấu trúc thư mục mục tiêu

```text
pay-personal/
├── Cargo.toml                  # Workspace root + release profile tối ưu size
├── crates/
│   ├── pay-core/               # Domain thuần Rust + DbExecutor trait + native tests
│   │   ├── Cargo.toml
│   │   ├── src/
│   │   │   ├── lib.rs
│   │   │   ├── banks.rs
│   │   │   ├── vietqr.rs
│   │   │   ├── halftone.rs
│   │   │   ├── qr_png.rs
│   │   │   ├── crypto.rs
│   │   │   ├── parser/
│   │   │   └── db/
│   │   └── tests/              # migrations, vietqr, crypto, parser, qr_png, auth_db
│   └── pay-worker/             # Cloudflare Worker WASM entrypoint + Axum + DO
│       ├── Cargo.toml
│       └── src/
│           ├── lib.rs
│           ├── d1.rs
│           ├── routes.rs
│           └── realtime.rs
├── docs/
│   └── rust-migration-plan.md
├── migrations/                 # Giữ nguyên 0001..0009
├── scripts/
│   └── check-wasm-size.mjs     # WASM gzip <= 3 MiB gate
├── src/client/                 # Giữ nguyên React 18 + Vite SPA
└── wrangler.jsonc              # Build & chạy worker-build Rust
```

---

## 3. Ma trận chuyển đổi 21 module (`src/worker/*.ts` → Rust)

| Module TypeScript (`src/worker/`) | Trách nhiệm chính | Crate đích | Milestone |
|---|---|---|---|
| `env.ts` | Bindings & biến môi trường Worker | `pay-worker` | M1 |
| `crypto.ts` | SHA-256, HMAC-SHA256, PBKDF2, timing-safe, session cookie | `pay-core` | M1 |
| `qr-png.ts` (+ `shared/banks.ts`, `vietqr.ts`, `halftone.ts`) | VietQR EMVCo TLV, CRC-16, PNG 24-bit + Halftone QR | `pay-core` | M1 |
| `parser/index.ts` | Phân tích thông báo & email biến động số dư ngân hàng VN | `pay-core` | M1 |
| `db.ts` (Auth/Settings/BankAccounts) | `DbExecutor`, `resolve_runtime_secrets`, `admin_sessions`, rate limit | `pay-core` + `pay-worker` | M1 |
| `index.ts` (M1 routes + Assets) | `/api/health`, `/api/auth/*`, `/api/banks`, `/qr.png`, `/img`, `ASSETS` | `pay-worker` | M1 |
| `pipeline.ts` (+ `shared/mail.ts`) | MIME email parser, ingest webhook/email/MacroDroid, dedupe, khớp đơn | `pay-core` + `pay-worker` | M2 |
| `dispatcher.ts` | Outbound SePay-compatible webhook, retry backoff, SSRF guard, Telegram | `pay-core` + `pay-worker` | M2 |
| `db.ts` (Full CRUD) | Transactions, FTS5 search, CSV export, Inbound, Webhooks, Payment Links | `pay-core` | M2 |
| `index.ts` (Core Gateway routes) | Admin CRUD, Staff portal, Public Checkout, SePay `/userapi/*`, Sandbox | `pay-worker` | M2 |
| `realtime.ts` | `RealtimeHub` SQLite DO, WebSocket Hibernation, replay buffer, `alarm()` | `pay-worker` | M3 |
| `index.ts` (`scheduled` & `email`) | Cron `*/2 * * * *` retry/expire/prune, `#[event(email)]` forward | `pay-worker` | M3 |
| `web-push.ts` | VAPID P-256 + RFC 8291 Web Push qua `SubtleCrypto` | `pay-worker` | M3 |
| `security.ts` | Turnstile, Cloudflare Access JWT, Google ID token JWKS (`SubtleCrypto`) | `pay-worker` | M3 |
| `email-routing.ts` | Cloudflare Email Routing API auto-bind | `pay-worker` | M3 |
| `ai-classifier.ts` | Workers AI + fallback phân loại giao dịch | `pay-worker` | M4 |
| `openai-compat.ts` | Client OpenAI-compatible + origin-bound secret | `pay-core` + `pay-worker` | M4 |
| `vision.ts` | Đối soát ảnh bill chuyển khoản & quét menu | `pay-worker` | M4 |
| `tts.ts` (+ `shared/vn-speech.ts`) | Đọc tiền tiếng Việt (Google TTS proxy + audio) | `pay-core` + `pay-worker` | M4 |
| `catalog-fetcher.ts` (+ `shared/catalog.ts`) | Đồng bộ & ánh xạ danh mục sản phẩm | `pay-core` + `pay-worker` | M4 |
| `updater.ts` (+ `shared/version.ts`) | Kiểm tra phiên bản GitHub upstream | `pay-worker` | M4 |
| `open-api.ts` (+ `shared/open-api.ts`) | Open API v1, API keys, scopes, ETag, `/api/v1/openapi.json`, WS stream | `pay-core` + `pay-worker` | M5 |
| `oauth.ts` | OAuth 2.1 + PKCE + Dynamic Client Registration + `/.well-known/*` | `pay-core` + `pay-worker` | M5 |
| `mcp.ts` (+ `shared/mcp-widgets.ts`) | MCP JSON-RPC Server, MCP Apps HTML Widgets, GPT Actions, `/openapi.json` | `pay-core` + `pay-worker` | M5 |

---

## 4. Chi tiết các Milestone

- **M1 (Nền tảng & Core Domain)**: Tạo workspace Cargo, `DbExecutor` + test suite SQLite in-memory cho 9 migrations, `banks`, `vietqr`, `halftone`, `qr_png`, `crypto`, `parser`, Axum router (`/api/health`, `/api/auth/me`, `/api/auth/claim-bootstrap`, `/api/auth/login`, `/api/auth/logout`, `/api/banks`, `/img`, `/qr.png`, `/api/qr.png`, `/api/qr/img`), `ASSETS` static serving + security headers, placeholder `RealtimeHub` DO / `scheduled` / `email`, và cổng kiểm tra WASM <= 3 MiB.
- **M2 (Core Payment Gateway)**: Hoàn tất luồng nhận giao dịch (`#[event(email)]` MIME + Webhook + MacroDroid), Outbound Dispatcher + Telegram + SSRF guard, toàn bộ API Admin CRUD, Staff Portal, Public Checkout, Payment Links, SePay `/userapi/*`, Sandbox.
- **M3 (Realtime, Push & Cron)**: `RealtimeHub` SQLite Durable Object đầy đủ (WebSocket Hibernation, tags/attachments, replay ring buffer, `alarm()`, internal control fetch), Cron `#[event(scheduled)]`, Web Push (`SubtleCrypto`), Email Routing auto-bind, Turnstile / CF Access / Google Sign-In.
- **M4 (AI, Vision, Voice & Tiện ích)**: Workers AI + OpenAI-compatible classifier & Vision, Google TTS, Catalog fetcher, Updater.
- **M5 (Ecosystem APIs & Hoàn tất Parity)**: Open API v1, OAuth 2.1 + PKCE + DCR, MCP Server + Widgets + GPT Actions + `/openapi.json`, kiểm chứng E2E toàn diện và gỡ bỏ `src/worker/` TypeScript cũ.
