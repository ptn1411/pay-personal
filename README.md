# Pay Personal

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ptn1411/pay-personal)
[![CI](https://github.com/ptn1411/pay-personal/actions/workflows/ci.yml/badge.svg)](https://github.com/ptn1411/pay-personal/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> Cổng đối soát biến động số dư, tạo mã **VietQR NAPAS 247**, nhận thông báo đa kênh và phát **Webhook chuẩn SePay** chạy trọn gói trên **1 Cloudflare Worker + 1 D1 SQLite + React Admin UI** — không cần VPS, PostgreSQL, Redis hay mail server riêng.

---

## Tính năng nổi bật

- **Nhận biến động qua Cloudflare Email Routing (`email()`)**
  - Giải mã MIME trực tiếp bằng `postal-mime`, kiểm tra chống giả mạo SPF/DKIM/DMARC theo header biên (`Authentication-Results`) của Cloudflare.
  - Bóc tách chuyên sâu HTML/text cho **Cake by VPBank, ACB, Timo** cùng bộ nhận diện hơn **40 ngân hàng Việt Nam** (Vietcombank, MBBank, Techcombank, BIDV, TPBank, VPBank, VietinBank, Sacombank, VIB, MSB, HDBank, Agribank...).
  - Tự động bắt thư **xác nhận chuyển tiếp Gmail** (`forwarding-noreply@google.com`) và hiển thị mã + link xác nhận chính chủ của Google ngay trên trang Tổng quan.
  - **Hộp thư đến**: đọc lại nội dung email đã gửi vào (ngân hàng, xác nhận Gmail, thư bị chặn giả mạo hoặc nằm ngoài whitelist), gồm người gửi, người nhận, tiêu đề và thân thư.
- **Nhận biến động qua HTTP Webhook (`POST /api/ingest/webhook` & `/api/ingest/email`)**
  - Xác thực bằng `X-Api-Key` (so sánh thời gian hằng) hoặc chữ ký `X-Webhook-Signature` / `X-SePay-Signature` (`HMAC-SHA256`).
  - Hỗ trợ **Phím tắt iPhone** (`Form` / `text/plain`), **Android MacroDroid** (`application/x-www-form-urlencoded`), **SePay 12 trường**, **Nested JSON** và **Custom JSON**.
  - Tự động tách chuỗi gộp nhiều thông báo ngân hàng và chống trùng khi quét lại màn hình.
- **Chống trùng 2 lớp & Tách mã đơn hàng thông minh**
  - Lớp 1: Khoá duy nhất `(channel, external_event_id)` trên bảng `inbound_events`.
  - Lớp 2: Cửa sổ chống trùng 10 phút theo `(bank_code, transaction_type, amount, order_id)`.
- **Phát Webhook đích (Outbound) & Tự động thử lại qua Cron (`scheduled()`)**
  - Tương thích **1:1 chuẩn SePay 12 trường** (kèm chữ ký `X-SePay-Signature` + `X-SePay-Timestamp`), JSON chuẩn, hoặc **Custom JSON Template** (Discord, Slack, Lark, n8n...).
  - Bộ lọc linh hoạt theo chiều tiền (`credit`/`debit`/`both`), ngân hàng, số tài khoản (hỗ trợ cả STK che dạng `xxxx4567890`), số tiền tối thiểu và tiền tố mã đơn (`DH`, `ORD`, `PAY`, `TT`...).
  - Tự động thử lại tối đa 8 lần theo dãy Fibonacci qua Cron Trigger `*/2 * * * *`.
  - Tích hợp gửi thông báo biến động tức thì qua **Telegram Bot**.
- **Nhận diện thông minh bằng Cloudflare Workers AI (Fallback)**
  - Tự động dùng model trên Cloudflare Workers AI (có bật/tắt & chọn model trong **Cài đặt**) để lọc bỏ tin nhắc hoá đơn, quảng cáo hoặc giải mã thông báo từ app mới mà bộ lọc Regex không chắc chắn.
- **Realtime WebSocket (Durable Objects) & Loa đọc tiền về**
  - Sử dụng Cloudflare **Durable Object (`RealtimeHub`)** phát sự kiện giao dịch tức thì xuống trình duyệt, kêu chuông **Ting Ting** và đọc to số tiền bằng tiếng Việt.
- **Màn hình QR Quầy & In Bill / Hoá đơn (K58/K80/A5) & Hộp thư đến**
  - Hiển thị mã VietQR cỡ lớn tuỳ chỉnh nội dung chuyển khoản cho khách quét (hỗ trợ toàn màn hình, tự báo xanh khi tiền về), in phiếu xác nhận / hoá đơn bán hàng kèm QR, **Hộp thư đến** đọc lại email gốc, Tổng quan dòng tiền & biểu đồ 7 ngày, Lịch sử giao dịch + Xuất CSV chống Formula Injection, Dán thử & nạp file `.eml` trực tiếp, Live Test Webhook, Trình tạo thẻ **VietQR EMVCo NAPAS 247** cục bộ, và trang Cài đặt bảo mật.
- **Tối ưu & Bảo vệ biên Cloudflare**
  - Bật sẵn **Smart Placement** cho Workers + D1, hỗ trợ **Cloudflare Access** (Zero Trust JWT `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD`) và **Cloudflare Turnstile** (`TURNSTILE_SITE_KEY` + `TURNSTILE_SECRET_KEY`).
- **Pay Finance – Quản lý Tài chính Cá nhân (`#finance`, `/api/v1/finance/*`)**
  - Tích hợp 12 màn hình tài chính cá nhân hoàn chỉnh trên cùng Worker + D1 (`migrations/0004_pay_finance.sql` với 22 bảng, phân quyền `user_id` đa tài khoản, hỗ trợ song ngữ Việt/Anh & PWA):
    - **Tổng quan & Báo cáo dòng tiền**: Tài sản ròng (Net Worth), tổng tài sản, dư nợ, thu/chi, tỷ lệ tiết kiệm, dự báo số dư cuối tháng, biểu đồ cột & phân bổ danh mục.
    - **Tài khoản & Sổ giao dịch**: Ngân hàng, Tiền mặt, Ví điện tử, Tiết kiệm, Đầu tư; tự động đồng bộ từ Email/Webhook/Android/iOS của Pay Personal, nhập/xuất sao kê CSV, chống trùng và tách **Chuyển khoản nội bộ** không tính vào thu/chi.
    - **Ngân sách, Hóa đơn định kỳ, Mục tiêu tiết kiệm, Nợ & Tài sản**: Cảnh báo 50%/80%/100% + Rollover, nhắc hạn hóa đơn, tính tiền tiết kiệm hàng tháng, mô phỏng trả nợ **Avalanche vs Snowball**.
    - **Gia đình, Trợ lý AI & Gói dịch vụ**: Nhóm gia đình tách quyền riêng tư, Trợ lý AI chỉ đọc số liệu tổng hợp, kiểm soát giới hạn 4 gói (`FREE`, `PLUS`, `PRO`, `FAMILY`) ở backend và xuất/xóa dữ liệu cá nhân.
  - Xem tài liệu kiến trúc chi tiết tại [docs/PAY_FINANCE_ARCHITECTURE.md](docs/PAY_FINANCE_ARCHITECTURE.md).

---

## Kiến trúc & Bảo mật

```text
[Gmail / Bank Email] ──► Cloudflare Email Routing ──►┐
                                                     ├──► Pay Personal Worker ──► Cloudflare D1 (SQLite)
[iPhone / MacroDroid / API] ──► POST /api/ingest/* ──┘          │
                                                                ├──► Outbound Webhooks (SePay / JSON / Discord)
                                                                ├──► Telegram Bot Alert
                                                                └──► React Admin UI (Workers Static Assets)
```

Các lớp bảo vệ mặc định:
- Phiên quản trị dùng **HttpOnly + SameSite=Strict + Secure** cookie ký `HMAC-SHA256`, kèm kiểm tra cùng nguồn (anti-CSRF) và giới hạn tốc độ đăng nhập chống brute-force trong D1 (`auth_rate_limits`).
- Chống giả mạo email (xác thực header `Authentication-Results` ngoài cùng từ edge MTA + whitelist người gửi ngân hàng).
- Chống SSRF cho Webhook đích (bắt buộc HTTPS ở production, chặn loopback, RFC 1918, CGNAT `100.64.0.0/10`, link-local, IPv4-mapped/compatible IPv6, NAT64 `64:ff9b::`, và chặn HTTP redirect).
- Bảo vệ header đầy đủ (`Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`) và chống CSV Formula Injection khi xuất bảng kê.

---

## Yêu cầu hệ thống

- [Node.js](https://nodejs.org/) >= 22
- [pnpm](https://pnpm.io/) >= 10
- Tài khoản [Cloudflare](https://dash.cloudflare.com/) (gói **Free** đủ để vận hành)

---

## Chạy thử trên máy cá nhân (Local Development)

```bash
# 1. Cài đặt gói phụ thuộc
pnpm install

# 2. Tạo file biến môi trường local từ file mẫu và đổi mật khẩu quản trị
cp .dev.vars.example .dev.vars

# 3. Khởi tạo cơ sở dữ liệu D1 local
pnpm run db:migrate:local

# 4. Biên dịch giao diện React Admin UI
pnpm run build

# 5. Khởi chạy Worker + D1 + Admin UI tại http://127.0.0.1:8787
pnpm run dev:worker
```

> **Lưu ý:** File `.dev.vars` đã được đưa vào `.gitignore` — tuyệt đối không commit mật khẩu hoặc khoá thật lên Git.

Chạy kiểm tra kiểu và bộ test tự động:

```bash
pnpm run typecheck
pnpm test
```

---

## Triển khai lên Cloudflare (Production — Gói Free)

### Cách 1: Triển khai 1 chạm (Khuyên dùng)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ptn1411/pay-personal)

1. Bấm nút **Deploy to Cloudflare** ở trên và đăng nhập tài khoản GitHub + Cloudflare của bạn.
2. Cloudflare sẽ tự động:
   - Clone kho mã nguồn này về GitHub cá nhân của bạn.
   - Tự khởi tạo cơ sở dữ liệu **Cloudflare D1** (`pay-personal-db`) và gắn vào binding `DB`.
   - Build giao diện React Admin UI và deploy Worker kèm Cron Trigger `*/2 * * * *`.
3. Lần mở trang đầu tiên, nếu chưa có secret **`ADMIN_PASSWORD`**, Worker tự tạo mật khẩu quản trị và khóa phiên rồi lưu vào D1. Mật khẩu hiện trên màn đăng nhập để bạn vào được ngay. Khóa nhận webhook (`ingest_api_key`) cũng được tạo trong D1 khi chưa có `INGEST_SECRET`. Khi muốn mật khẩu riêng, vào **Cloudflare Dashboard → Workers & Pages → `pay-personal` → Settings → Variables and Secrets** và thêm **`ADMIN_PASSWORD`**.

---

### Cách 2: Triển khai thủ công bằng Wrangler CLI

#### Bước 1: Tạo cơ sở dữ liệu Cloudflare D1

```bash
pnpm exec wrangler login
pnpm exec wrangler d1 create pay-personal-db
```

Ghi `database_id` vừa tạo vào mục `d1_databases` trong [wrangler.jsonc](wrangler.jsonc) (nếu muốn ghim cố định ID), sau đó áp dụng migration lên D1 remote:

```bash
pnpm run db:migrate:remote
```

#### Bước 2: Mật khẩu quản trị

Bỏ qua bước này nếu muốn Worker tự tạo mật khẩu và hiện trên màn đăng nhập. Muốn đặt mật khẩu riêng:

```bash
pnpm exec wrangler secret put ADMIN_PASSWORD
# (Tuỳ chọn) Đặt khoá ký phiên đăng nhập riêng biệt:
pnpm exec wrangler secret put SESSION_SECRET
```

#### Bước 3: Build & Deploy

```bash
pnpm run deploy
```

---

### Bước 4: Nối Cloudflare Email Routing vào Worker (tuỳ chọn)

1. Mở **Cloudflare Dashboard** → chọn tên miền của bạn → **Email** → **Email Routing**.
2. Bật Email Routing nếu chưa bật.
3. Vào **Routing Rules** → **Create address**:
   - Custom address: `pay@tenmien-cua-ban.com`
   - Action: **Send to a Worker** → chọn `pay-personal`.
4. Trong **Gmail Settings → Forwarding and POP/IMAP → Add a forwarding address**, nhập `pay@tenmien-cua-ban.com`, rồi mở trang **Tổng quan** của `pay-personal` để lấy mã/link xác nhận Google.

---

## Cấu trúc thư mục

```text
pay-personal/
├── migrations/              # D1 SQLite schema migrations
├── src/
│   ├── client/              # React 18 + Vite Admin UI & Pay Finance (#finance)
│   │   ├── components/      # Toast, CopyChip, TransactionDetailDrawer
│   │   ├── finance/         # Pay Finance 12 modules, SVG charts, Quick Transaction Modal
│   │   └── views/           # Dashboard, Transactions, VietQR, Inbound, Mailbox, Webhooks, Settings
│   ├── shared/              # Types, VietQR, Catalog Mapper, Pay Finance pure financial engine
│   └── worker/              # Cloudflare Worker API, /api/v1/finance/*, D1 repos, parser, pipeline, MCP
├── test/                    # Vitest unit & integration tests + anonymized .eml fixtures
├── wrangler.jsonc           # Cấu hình Cloudflare Worker, D1 & Cron Trigger
└── .dev.vars.example        # Mẫu biến môi trường phát triển cục bộ
```

---

## Giấy phép

Phát hành theo giấy phép [MIT](LICENSE).
