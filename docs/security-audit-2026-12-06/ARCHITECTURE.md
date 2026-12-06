# Architecture & Trust Boundaries — `pay-personal` (Rust + TypeScript)

## 1. Dual-Runtime Architecture Overview
`pay-personal` triển khai kiến trúc song song (parity-maintained) giữa **Rust (`crates/pay-core` + `crates/pay-worker` -> WASM Worker)** và **TypeScript (`src/shared` + `src/worker`)** chạy trên Cloudflare Workers Free tier cùng **Cloudflare D1**, **Durable Objects (`RealtimeHub`)**, và **React/Vite SPA** (`src/client/`).

```mermaid
flowchart LR
  subgraph Client["Client & External Channels"]
    UI["React Admin/Staff/Public UI"]
    Hook["Webhook / iPhone / Android / Telegram / SMS"]
    Mail["Cloudflare Email Routing MIME"]
    MCP["AI Clients (MCP OAuth 2.1 / API Key)"]
    OAPI["External Apps (/api/v1 Open API ppk_)"]
  end

  subgraph Edge["Cloudflare Worker (Rust WASM crates/pay-worker | TS src/worker)"]
    Auth["Middleware Auth & CSRF Gate (Session HMAC, PBKDF2, CF Access, Google JWT, OAuth, ppk_)"]
    Ingest["Input Normalizer -> Universal Parser Engine -> Builtin Bank Parsers"]
    Pipe["Validator -> Deduplication (idempotency + 10m window) -> D1 Ledger"]
    Dispatch["Outbound Dispatcher (SSRF Guard + Origin-Bound Secrets + HMAC)"]
    DO["RealtimeHub Durable Object (WS Hibernation + Alarms + Ring Buffer)"]
  end

  subgraph Data["Cloudflare Storage"]
    D1[("Cloudflare D1 SQLite")]
  end

  UI --> Auth
  Hook --> Auth
  Mail --> Ingest
  MCP --> Auth
  OAPI --> Auth
  Auth --> Ingest
  Auth --> Pipe
  Auth --> Dispatch
  Ingest --> Pipe
  Pipe --> D1
  Pipe --> Dispatch
  Pipe --> DO
  DO --> UI
  DO --> OAPI
```

## 2. Entry Points & Core Modules

| Surface | Rust Implementation | TypeScript Implementation | Primary Auth / Boundary |
|---|---|---|---|
| HTTP Router & Middleware | `crates/pay-worker/src/router.rs`, `middleware.rs`, `security.rs` | `src/worker/index.ts`, `security.ts` | Admin Session HMAC (`pp_admin`), CSRF `Origin`/`Sec-Fetch-Site`, CF Access JWT, Google ID Token |
| Bank / Universal Parser | `crates/pay-core/src/parser.rs`, `universal_parser.rs` | `src/worker/parser.ts`, `src/shared/universal-parser.ts` | Untrusted notification/MIME text -> Regex safety validator + PikeVM / bounded RegExp |
| Ingestion Pipeline | `crates/pay-core/src/pipeline.rs`, `mime.rs`, `routes/ingest.rs` | `src/worker/pipeline.ts`, `index.ts` | `X-Api-Key` / HMAC (`X-SePay-Signature`, `X-Signature`), Email SPF/DKIM/DMARC alignment |
| Outbound Dispatch & SSRF | `crates/pay-core/src/dispatcher.rs`, `ssrf.rs`, `openai_compat.rs` | `src/worker/dispatcher.ts`, `openai-compat.ts` | HTTPS + private IP/DNS-literal block + single-hop Apps Script redirect check |
| MCP Server & OAuth 2.1 | `crates/pay-core/src/mcp.rs`, `oauth.rs`, `routes/{mcp,oauth}.rs` | `src/worker/mcp.ts`, `oauth.ts` | Bearer `mcp_live_` / `mcp_oa_`, PKCE S256, `mcp_allow_write` & `mcp:write` scope |
| Scoped Open API v1 | `crates/pay-core/src/open_api.rs`, `routes/open_api.rs` | `src/worker/open-api.ts` | Bearer / Header `ppk_` hashed keys + CORS origin + bank/prefix/scope filters |
| Frontend & Widgets | `crates/pay-core/src/widgets/qr-checkout.html` | `src/client/views/*.tsx` | Strict DOM creation (`textContent`), CSP/frame-ancestors, same-origin proxy (`vite.config.ts`) |
| Build & Toolchain | `Cargo.toml`, `crates/pay-worker/Cargo.toml` | `package.json`, `scripts/build-rust.mjs` | `cargo install --locked` + `wasm-opt -Oz` + < 3 MiB gzip gate |
