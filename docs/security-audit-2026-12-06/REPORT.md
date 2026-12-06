# Security Assessment Report — `pay-personal` (Rust + TypeScript)

## 1. Executive Summary
Thực hiện kiểm toán bảo mật chuyên sâu (chỉ đọc -> xác nhận ranh giới tin cậy -> vá lỗi phòng thủ gốc + kiểm thử hồi quy allow/deny) trên cả hai mã nguồn **Rust** (`crates/pay-core`, `crates/pay-worker`) và **TypeScript** (`src/shared`, `src/worker`, `src/client`, `scripts/`).

- **Trạng thái:** Đã phát hiện **5 lỗ hổng xác nhận (`1 High`, `3 Medium`, `1 Low`)**, loại trừ **3 giả thuyết âm tính giả (`SQLi`, `SSRF`, `DOM XSS`)**, đồng thời **vá hoàn chỉnh toàn bộ 5/5 điểm xác nhận trên cả Rust lẫn TypeScript** kèm bộ test phòng thủ allow/deny.
- **Tất cả bí mật/token** (`.dev.vars` không theo dõi Git) được băm SHA-256 rút gọn (`redacted-secrets-inventory.json`), tuyệt đối không ghi giá trị thô vào báo cáo.

## 2. Authorization Scope Note & Artifact Identifiers
- **Target Scope:** Repository `c:\Users\NAM\Code\pay\pay-personal` (nhánh `feat/rust-worker`), gồm Rust crates, TypeScript Workers/shared logic, React client views, và script build CI. Không chạm hạ tầng bên ngoài.
- **Authorization Grantor:** Chủ sở hữu repository (`/authorized-artifact-auditor` trong phiên làm việc được uỷ quyền).
- **Pre-fix Commit SHA:** `dbec38cff3afaa1051a5aa05978bd6a39ededd10`
- **Post-fix Commit SHA:** `6f9b4dbc213f7fe9805a288a1387557fd7ea5f6b` (đã đồng bộ 2 chiều lên GitHub `origin` & Forgejo `forgejo`)
- **Pre-fix WASM SHA-256:** `248d3f694a4a0b28489e187563c065f613bbebfec0ecece0428f1d1c66ab9410`
- **Post-fix WASM SHA-256 (`crates/pay-worker/build/index_bg.wasm`):** `998f8ca22a3e208039989d319e7667d2c7c89a50214c73b7eda93e4e9be31a94` (`1.190 MiB` gzip / dưới ngưỡng `3.000 MiB`)
- **Allowed / Forbidden Methods:** Đọc tĩnh mã nguồn, lập chỉ mục đồ thị `codebase-memory` (Auditor Tier 3 + `check_index_coverage`), rà soát sink/SSRF/auth/ReDoS, thêm unit/integration regression tests; không tạo payload khai thác phá hoại hay hạ cấp kiểm soát an toàn.

## 3. Verification & Coverage Summary
- **TypeScript (`pnpm test`):** `31/31` file test, `191/191` test case PASS (`vitest run`).
- **Rust (`pnpm run test:rust`):** `61/61` workspace tests PASS (`cargo test --workspace`, gồm `crates/pay-core/tests/audit_rust_2026_12_06.rs`).
- **Rust Lint (`pnpm run lint:rust`):** PASS với `0` warning (`--all-targets` và `wasm32-unknown-unknown`).
- **Production Build (`pnpm run build`):** `tsc` + `vite build` + `worker-build --release` + `check-wasm-size` PASS (`1.190 MiB` gzip).
- **Schema Validation (`validate_findings.py`):** `VALID` (`0` lỗi trên `findings.json`).
- **Coverage Limitation:** `crates/pay-worker/build` (thư mục artifact sinh ra) không đưa vào chỉ mục `codebase-memory`; `crates/pay-core/src/widgets/qr-checkout.html` có `parse_partial` ở dòng 6 và đã được đọc trực tiếp toàn bộ tệp (lines 1–991).

## 4. Findings Matrix

| ID | Verdict | Severity | Boundary / Surface | Remediation Status |
|---|---|---|---|---|
| `F-001` | `confirmed` | `High` | Universal Parser `validateSafeRegex` / `validate_safe_regex` (ReDoS `?`, `(a\|aa)+`, Rust UTF-8 `\`) | Đã vá + Test TS & Rust PASS |
| `F-002` | `confirmed` | `Medium` | Outbound Webhook URL origin change credential carryover & TS admin masking | Đã vá + Test TS & Rust PASS |
| `F-003` | `confirmed` | `Medium` | Universal Parser multi-owner `builtin_fallback_enabled`, rule ID scoping & Rust `%40` decoding | Đã vá + Test TS PASS |
| `F-004` | `confirmed` | `Low` | `GET /api/parser/logs` excessive `payload_json` exposure | Đã vá + Test TS PASS |
| `F-005` | `confirmed` | `Medium` | CI supply chain unpinned `main` branch `curl \| bash` in `scripts/build-rust.mjs` | Đã vá + Build verified |
| `F-006` | `rejected` | — | Parameterized SQL / D1 / FTS5 queries | Verified safe |
| `F-007` | `rejected` | — | SSRF guards across Webhooks, OpenAI-compatible AI, Apps Script redirects | Verified safe |
| `F-008` | `rejected` | — | Client React views & MCP `qr-checkout.html` DOM sinks | Verified safe |

## 5. Deliverables
- [REPORT.md](./REPORT.md)
- [ARCHITECTURE.md](./ARCHITECTURE.md)
- [FINDINGS.md](./FINDINGS.md)
- [REMEDIATION.md](./REMEDIATION.md)
- [findings.json](./findings.json)
- [redacted-secrets-inventory.json](./redacted-secrets-inventory.json)

---
Nếu dự án giúp ích cho công việc nghiên cứu hoặc phòng thủ của bạn, bạn có thể ủng hộ để duy trì tài liệu, test và các workflow mới. Mọi khoản đóng góp đều hoàn toàn tự nguyện.

- Ngân hàng: **TPBank**
- Chủ tài khoản: **PHAM THANH NAM**
- Số tài khoản: **69238686888**

<p align="center">
  <img src="https://raw.githubusercontent.com/ptn1411/skill/main/qr-sepay.png" alt="QR SePay TPBank" width="300">
</p>
