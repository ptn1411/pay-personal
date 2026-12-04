# Báo cáo Đánh giá Kiến trúc & Thiết kế Module Pay Finance – Quản lý Tài chính Cá nhân

> Tài liệu phân tích source code hiện tại của **Pay Personal** và thiết kế kiến trúc tích hợp module **Pay Finance** trên hạ tầng Cloudflare Workers + D1 + React + TypeScript.

---

## 1. Đánh giá Repository hiện tại (Pay Personal)

Qua rà soát toàn bộ mã nguồn dự án (`src/worker/*`, `src/shared/*`, `src/client/*`, `migrations/*`, `test/*`), kiến trúc hiện tại có cấu trúc sạch, phân tách 3 lớp rõ ràng:

| Lớp | Thành phần chính | Đánh giá tái sử dụng cho Pay Finance |
|---|---|---|
| **Runtime & Routing** | [src/worker/index.ts](file:///c:/Users/NAM/Code/pay/pay-personal/src/worker/index.ts), [wrangler.jsonc](file:///c:/Users/NAM/Code/pay/pay-personal/wrangler.jsonc) | Dùng Cloudflare Workers + D1 (`DB`) + Workers AI (`AI`) + Durable Objects (`REALTIME_HUB`) + Cron (`*/2 * * * *`) + Static Assets (`ASSETS`). Đã có sẵn CSP headers, `isSameOriginMutation`, rate limit theo IP, routing phân nhánh theo prefix (`/api/*`, `/mcp`). Rất thuận lợi để gắn router mới `/api/v1/finance/*`. |
| **Security & Crypto** | [src/worker/crypto.ts](file:///c:/Users/NAM/Code/pay/pay-personal/src/worker/crypto.ts), [src/worker/security.ts](file:///c:/Users/NAM/Code/pay/pay-personal/src/worker/security.ts) | Đã có Web Crypto HMAC-SHA256, `timingSafeEqualStr`, Cloudflare Access RS256 JWKS verification, Turnstile verification. Thiếu PBKDF2 hash mật khẩu người dùng đa user và AES-GCM field encryption — cần bổ sung trong module riêng `finance-crypto.ts`. |
| **Database Layer** | [migrations/0001_init.sql](file:///c:/Users/NAM/Code/pay/pay-personal/migrations/0001_init.sql) – [0003_sepay_features.sql](file:///c:/Users/NAM/Code/pay/pay-personal/migrations/0003_sepay_features.sql), [src/worker/db.ts](file:///c:/Users/NAM/Code/pay/pay-personal/src/worker/db.ts) | Dùng D1 SQLite với integer VND (`amount INTEGER`), `ensureSchema(db)` idempotent bằng `WeakSet`, cùng harness test `createMemoryD1()` chạy `PRAGMA foreign_keys = ON`. Bảng `transactions` hiện tại phục vụ webhook/thu hộ cửa hàng nên **giữ nguyên**, không sửa phá cấu trúc; tạo bảng `finance_transactions` và 21 bảng tài chính cá nhân mới trong `0004_pay_finance.sql`. |
| **Bank Ingest & Parser** | [src/worker/pipeline.ts](file:///c:/Users/NAM/Code/pay/pay-personal/src/worker/pipeline.ts), [src/worker/parser/index.ts](file:///c:/Users/NAM/Code/pay/pay-personal/src/worker/parser/index.ts), [src/worker/ai-classifier.ts](file:///c:/Users/NAM/Code/pay/pay-personal/src/worker/ai-classifier.ts) | Đã có hoàn chỉnh luồng nhận MIME Email (`postal-mime` + SPF/DKIM/DMARC check), Webhook/Android/iOS Shortcuts JSON, lọc batch SMS, Workers AI fallback, idempotency 2 lớp và broadcast WebSocket realtime. Chỉ cần 1 hook sau `commitParsedTransaction` để đồng bộ trực tiếp sang `finance_transactions`. |
| **Shared Domain** | [src/shared/banks.ts](file:///c:/Users/NAM/Code/pay/pay-personal/src/shared/banks.ts), [src/shared/vietqr.ts](file:///c:/Users/NAM/Code/pay/pay-personal/src/shared/vietqr.ts) | Tái sử dụng trực tiếp danh sách ngân hàng Việt Nam (`VIETQR_BANKS`), `findBank`, `formatVND`, `getSmartVndSuggestions`. |
| **Frontend UI/UX** | [src/client/App.tsx](file:///c:/Users/NAM/Code/pay/pay-personal/src/client/App.tsx), [src/client/styles.css](file:///c:/Users/NAM/Code/pay/pay-personal/src/client/styles.css) | SPA React 18 với Design System *Clearing Desk* (Navy Rail + Cool Ledger, Light/Dark mode, `Be Vietnam Pro` + `JetBrains Mono`, responsive mobile bottom nav, Toast context). Chỉ cần bổ sung Workspace Switcher (`Quầy Thu Ngân` \| `Tài Chính Cá Nhân`) ở Sidebar + hash routing `#finance/*`. |

### Khoảng trống cần xây dựng mới cho Pay Finance
1. **Multi-user Ownership & Role/Privacy Model**: Hệ thống cũ là single-tenant admin (`owner`). Pay Finance yêu cầu đa người dùng (`user_id` trên mọi bảng), nhóm gia đình (`family_groups`, `family_members`) kèm chế độ riêng tư nghiêm ngặt.
2. **Double-Entry Internal Transfers**: Chuyển tiền giữa hai tài khoản cùng người dùng phải tạo cặp giao dịch đối ứng (`transfer_direction = 'out' | 'in'`, `transfer_peer_tx_id`) và **tuyệt đối loại trừ** khỏi Thu nhập / Chi tiêu / Tỷ lệ tiết kiệm / Ngân sách.
3. **Lập kế hoạch & Phân tích tài chính**: Phân loại thông minh theo quy tắc + lịch sử, Ngân sách tháng + ngưỡng cảnh báo 50/80/100% + Rollover, Hóa đơn định kỳ, Mục tiêu tiết kiệm, Nợ (Avalanche vs Snowball), Tài sản & Net Worth, Dự báo số dư cuối tháng, và Trợ lý AI đọc sổ có giới hạn quyền.
4. **Subscription Feature Gating ở Backend**: Kiểm soát quyền tính năng theo 4 gói (`FREE`, `PLUS`, `PRO`, `FAMILY`) trực tiếp tại Worker API.

---

## 2. Kiến trúc Module Pay Finance (Độc lập & Mở rộng)

Không viết lại Pay Personal; toàn bộ code Pay Finance được tổ chức thành các module tách biệt:

- **Migration**: `migrations/0004_pay_finance.sql` (22 bảng mới, có foreign key & index).
- **Shared Core (Pure TypeScript, không phụ thuộc DOM/Worker)**:
  - `src/shared/finance-types.ts`: Interfaces, hằng số 20 danh mục mặc định (14 chi + 6 thu), ma trận gói dịch vụ (`FINANCE_PLAN_LIMITS`), từ điển song ngữ `vi`/`en` (`FINANCE_I18N`).
  - `src/shared/finance-engine.ts`: Smart categorization, CSV/Excel statement parser, dedupe hash, budget & rollover math, cash flow & net worth analytics, EOM forecast, goal projection, debt Avalanche vs Snowball simulator, kiểm tra cấm mật khẩu ngân hàng/OTP.
- **Worker Backend**:
  - `src/worker/finance-crypto.ts`: PBKDF2-SHA256 password hashing, AES-256-GCM field encryption, `pfu.` session signing/verification.
  - `src/worker/finance-db.ts`: Schema bootstrapper, owner SSO auto-provisioning & sync từ `bank_accounts`/`transactions`, CRUD với kiểm tra `WHERE ... AND user_id = ?`, auto-pair internal transfers, budget threshold alerts, CSV batch import, scheduled bills/recurring runner, backup export/restore & permanent deletion.
  - `src/worker/finance-assistant.ts`: Read-only financial query tools + Workers AI synthesis (tuyệt đối không gửi dữ liệu thô nhạy cảm khi không cần thiết, không tự sửa giao dịch).
  - `src/worker/finance-routes.ts`: Versioned REST router `/api/v1/finance/*` với CSRF check, rate limiting, subscription tier gate, validation & audit logging.
- **React Frontend + PWA**:
  - `src/client/finance-api.ts`: Typed API client.
  - `src/client/finance/FinanceCharts.tsx`: SVG charts (Thu/Chi cột đôi, Donut danh mục, Tiến độ & Net Worth trend) + Skeleton + Empty/Error states.
  - `src/client/finance/QuickTransactionModal.tsx`: Modal thêm nhanh Thu / Chi / Chuyển khoản nội bộ + đính kèm ảnh hóa đơn.
  - `src/client/finance/FinanceOverviewTabs.tsx`: Tổng quan, Giao dịch (CSV Import/Export, Lịch sử sửa), Tài khoản, Ngân sách, Báo cáo dòng tiền.
  - `src/client/finance/FinancePlanningTabs.tsx`: Hóa đơn định kỳ, Mục tiêu tiết kiệm, Nợ (Avalanche/Snowball), Tài sản & Net Worth.
  - `src/client/finance/FinanceEcosystemTabs.tsx`: Tài chính gia đình, Trợ lý AI, Cài đặt (Ngôn ngữ, Quy tắc, Thông báo, Gói dịch vụ, Bảo mật/Backup/Xoá dữ liệu).
  - `src/client/finance/PayFinanceWorkspace.tsx`: Shell 12 màn hình + nút Thêm nhanh + Bottom nav 5 tab ưu tiên trên mobile.
  - `public/manifest.webmanifest` & `public/sw.js`: Hỗ trợ PWA (chỉ cache static shell, không cache `/api/*`).

---

## 3. Thiết kế Database Schema (`migrations/0004_pay_finance.sql`)

```mermaid
erDiagram
  users ||--o{ financial_accounts : owns
  users ||--o{ finance_transactions : owns
  users ||--o{ transaction_categories : owns
  users ||--o{ transaction_rules : defines
  users ||--o{ budgets : sets
  users ||--o{ bills : tracks
  users ||--o{ savings_goals : plans
  users ||--o{ debts : manages
  users ||--o{ assets : holds
  users ||--o{ notifications : receives
  users ||--o{ audit_logs : audited_by
  family_groups ||--o{ family_members : has
  financial_accounts ||--o{ bank_connections : synced_via
  financial_accounts ||--o{ finance_transactions : records
  finance_transactions ||--o{ transaction_attachments : attaches
  budgets ||--o{ budget_categories : allocates
  savings_goals ||--o{ savings_contributions : funded_by
  debts ||--o{ debt_payments : repaid_by
```

Toàn bộ 22 bảng gồm: `users`, `family_groups`, `family_members`, `financial_accounts`, `bank_connections`, `transaction_categories`, `transaction_rules`, `recurring_transactions`, `finance_transactions`, `transaction_attachments`, `budgets`, `budget_categories`, `bills`, `savings_goals`, `savings_contributions`, `debts`, `debt_payments`, `assets`, `account_snapshots`, `notifications`, `import_jobs`, `audit_logs`.

Mọi bảng đều dùng `TEXT` UUID/prefix ID ổn định, có `user_id`, `created_at`, `updated_at`, lưu tiền dạng `INTEGER` (VND), lãi suất dạng basis points `INTEGER`, và ràng buộc chống trùng `UNIQUE(user_id, dedupe_hash)` trên `finance_transactions`.

---

## 4. API Contract (`/api/v1/finance/*`)

| Nhóm | Endpoint | Quyền & Gói |
|---|---|---|
| Auth & Profile | `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`, `GET/PATCH /profile` | Public auth (rate-limited) + Authenticated |
| Dashboard & Analytics | `GET /dashboard?period=day\|week\|month\|quarter\|year`, `GET /reports/cashflow` | Authenticated (`reports/cashflow` nâng cao check gói ở query nâng cao) |
| Accounts | `GET/POST /accounts`, `PATCH/DELETE /accounts/:id`, `POST /accounts/:id/adjust-balance` | Free tối đa 2 TK; Plus+ không giới hạn |
| Transactions | `GET/POST /transactions`, `PUT/DELETE /transactions/:id`, `POST /transactions/import-csv`, `GET /transactions/export.csv` | Manual: Free+; CSV Import: Plus+; CSV Export: Pro+ |
| Categories & Rules | `GET/POST/DELETE /categories`, `GET/POST/DELETE /rules`, `GET/POST/DELETE /recurring` | Custom rules/recurring: Plus+/Pro+ |
| Budgets & Bills | `GET/POST/DELETE /budgets`, `GET/POST/DELETE /bills`, `POST /bills/:id/pay` | Basic budget: Free+; Rollover & Bills: Plus+ |
| Goals, Debts, Assets | `GET/POST/DELETE /goals`, `POST /goals/:id/contribute`, `GET/POST/DELETE /debts`, `POST /debts/:id/pay`, `GET /debts/payoff-plan`, `GET/POST/DELETE /assets` | Goals: Plus+; Advanced Debts/Assets: Pro+ |
| Family Finance | `GET /family`, `POST /family/groups`, `POST /family/join`, `POST /family/share` | Family plan |
| Notifications & AI | `GET /notifications`, `POST /notifications/:id/read`, `POST /ai/ask` | AI Assistant: Pro+ |
| Privacy & Backup | `GET /privacy/export`, `POST /privacy/restore`, `DELETE /privacy/delete-account` | Authenticated owner only |

> **Lưu ý về luồng Owner Pay Personal:** Khi người dùng đã đăng nhập admin cookie (`pp_session`) hoặc Cloudflare Access của Pay Personal, hệ thống tự động liên kết sang profile `usr_owner` (gói `family` để sử dụng đầy đủ mọi module ngay lập tức), đồng thời hỗ trợ đăng ký/đăng nhập user độc lập (`pf_session`) để phân quyền đa tài khoản và kiểm thử tính năng gia đình/giới hạn gói.

---

## 5. Bảo mật, Mã hóa & Chính sách Dữ liệu

- **Không thu thập bí mật ngân hàng**: Tuyệt đối không có trường mật khẩu Internet Banking, mã PIN hoặc OTP trong form hay API; middleware kiểm tra key nhạy cảm sẽ từ chối HTTP 400 nếu có client gửi nhầm.
- **Mã hóa**: Định danh tài khoản nhạy cảm trong `bank_connections` được mã hóa AES-256-GCM trước khi ghi D1; mật khẩu user Pay Finance băm bằng PBKDF2-SHA256 (`100.000` vòng + salt ngẫu nhiên 16 byte).
- **Chống IDOR & CSRF**: Mọi truy vấn ghi/đọc kiểm tra `AND user_id = ?`; mọi cookie mutation kiểm tra `isSameOriginMutation`; địa chỉ IP trong `audit_logs` được băm SHA-256.
- **Lưu trữ & Xóa dữ liệu**: Hỗ trợ soft-delete (`deleted_at`) cho giao dịch/tài khoản/ngân sách, sao lưu toàn bộ JSON cá nhân, và xóa vĩnh viễn (`DELETE /api/v1/finance/privacy/delete-account`) khi người dùng yêu cầu.

---

## 6. Lộ trình Triển khai (Tích hợp từng bước vào codebase)

1. **Phase 1 (MVP):** Migration 22 bảng → Shared Engine & Categorization → Multi-user Auth + SSO Owner + Accounts + Transactions (Manual + CSV + Internal Transfer) + Dashboard + Basic Analytics + Mobile UI.
2. **Phase 2 (Automation):** Pipeline Hook tự động từ Email/Webhook/Android/iOS sang Pay Finance + Smart Rules + Budgets (50/80/100%, Rollover) + Bills + Notifications + Cron nhắc hạn.
3. **Phase 3 (Advanced Finance):** Savings Goals + Debt Manager (Avalanche & Snowball) + Assets & Net Worth + Recurring Transactions + AI Financial Assistant (read-only tools).
4. **Phase 4 (Ecosystem):** Family Finance (quỹ chung, chia sẻ có kiểm soát quyền riêng tư) + Subscription Plan Gating + PWA Manifest/SW + Privacy Backup/Export/Deletion + Bộ test Unit/API/Security toàn diện.

---
Nếu dự án giúp ích cho công việc nghiên cứu hoặc phòng thủ của bạn, bạn có thể ủng hộ để duy trì tài liệu, test và các workflow mới. Mọi khoản đóng góp đều hoàn toàn tự nguyện.

- Ngân hàng: **TPBank**
- Chủ tài khoản: **PHAM THANH NAM**
- Số tài khoản: **69238686888**

<p align="center">
  <img src="https://raw.githubusercontent.com/ptn1411/skill/main/qr-sepay.png" alt="QR SePay TPBank" width="300">
</p>
