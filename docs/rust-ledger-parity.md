# Sổ giao dịch trên nhánh Rust

## Kiểm tra tại máy

Chạy các lệnh sau ở thư mục gốc sau khi cài các công cụ build của nhánh Rust.

```sh
pnpm run build
pnpm test
pnpm run test:rust
pnpm run lint:rust
pnpm run test:ledger --embedded
```

Lệnh cuối chạy các Worker trên Miniflare với D1 riêng, dữ liệu giả và kết nối ra ngoài bị chặn. `--embedded` dùng mã TS trong nhánh Rust, **không** chứng minh hai nhánh độc lập tương đương. Build lại WASM sau khi sửa Rust. Bộ kiểm tra dùng đúng `crates/pay-worker/build/index_bg.wasm` và `src/worker/rust-entry.js`.

### Đối chiếu với TypeScript độc lập

Trên push và PR vào `main` hoặc `feat/rust-worker`, CI chạy cả kiểm thử Rust native (gồm cài mới, nâng từ 0009 và khởi động lại) lẫn hai lượt Miniflare. Lượt độc lập mặc định dùng commit TS `93a81ec8019d87e0df61fa9867e48666caac1fba`. Chuẩn bị một checkout TS sạch, cài phụ thuộc theo lockfile ở đó, rồi từ nhánh Rust chạy:

```sh
node scripts/test-ledger-parity.mjs ../typescript
# Với một cặp bản phát hành mới đã chọn, truyền đủ SHA đã duyệt:
TS_PARITY_SHA="$SHA_TS_DA_DUYET" node scripts/test-ledger-parity.mjs ../typescript
```

Có thể truyền cùng SHA vào `ts_sha` khi chạy CI thủ công. Thiếu checkout, sai commit, cây làm việc bẩn, khác phiên bản ứng dụng hoặc SQL không tương thích đều dừng kiểm thử. Không tự lấy HEAD của `main`.

- Với TS mốc 0014 và Rust 0015, chỉ kiểm tra nhập bản sao cũ vào Rust, giữ nguyên bảng cũ và không tự suy diễn phân bổ. Không hạ cấp bản sao mới hay xác nhận tính năng mới bằng bản TS cũ.
- Khi hai bên có cùng migration sổ giao dịch, kiểm tra khôi phục hai chiều; từ 0015 bao gồm hai khoản thu 100.000 và 50.000 đồng cho một đơn. Trước khi so sánh sổ, kiểm tra SHA-256 cho bảng iPhone (0016 Rust, 0017 TS) và thu ngân (0017 Rust, 0016 TS). Kiểm thử riêng trên Rust WASM xác nhận phân quyền, đổi mật khẩu, thu hồi phiên và lọc lịch sử theo tài khoản đã giao.

Trong bài thử hai chiều, hệ thống chuyển bản sao từ TypeScript sang Rust, đối chiếu các bảng và SHA-256, thử lọc thẻ, xuất CSV, nhập sao kê, đổi tùy chỉnh và đặt lại riêng nhóm thẻ. Sau đó bản sao Rust được khôi phục sang TypeScript. Danh sách tên miền vẫn thuộc từng môi trường.

## Phân chia xử lý

- Rust/Axum xử lý định tuyến, quyền quản trị, xác nhận lại mật khẩu, truy vấn giao dịch và xuất CSV theo từng trang. Bộ lọc `tag_ids=1,2` nhận `tag_mode=any` hoặc `tag_mode=all`. Tham số cũ `tag_id` vẫn dùng được.
- `src/worker/rust-entry.js` kiểm tra tên miền trước khi phục vụ trang và API. Các hàm TypeScript dùng chung xử lý ảnh chụp D1, kho S3/R2, sao kê và tùy chỉnh. Thứ tự trường JSON phải được giữ nguyên khi truyền qua WASM vì có tham gia tính mã kiểm tra.
- Trình duyệt đọc CSV/XLSX, mã hóa và giải mã tệp sao lưu. Mỗi lô nhập tối đa 5.000 dòng, tệp đầu vào tối đa 5 MB. Giới hạn dữ liệu của một bản sao là 1.500.000 byte. Cần giữ mật khẩu mã hóa riêng để khôi phục.

## Thử trên giao diện

Dùng Worker thử nghiệm với D1 và R2 riêng. Trong `wrangler.jsonc`, `env.staging` dùng tên D1 `pay-personal-rust-staging-db` và binding `BACKUP_R2` cho bucket `pay-personal-rust-staging-backups`. Đây là tên cấu hình trong mã nguồn. Khi dùng Cloudflare thực tế, đối chiếu tài nguyên, ID D1, migration và biến riêng của staging trước khi chạy.

1. Vào **Cài đặt cửa hàng → Dữ liệu**, nhập mật khẩu mã hóa và sao lưu lên kho. Liệt kê, tải về và xem trước bản sao vừa tạo.
2. Chọn nhóm cần đặt lại, đối chiếu dữ liệu, tải bản sao hiện tại, nhập `RESET` và xác nhận bằng mật khẩu quản trị.
3. Mở bản sao trên kho và xem trước. Đối chiếu thu chi theo tài khoản, tải bản sao hiện tại rồi xác nhận `RESTORE`. Đăng nhập lại và kiểm tra số dòng, các liên kết và tổng thu chi.
4. Trong **Giao diện & tính năng**, đổi thứ tự hoặc ẩn khối, đổi tên lối tắt và tắt thử một module. Tải lại trên màn hình điện thoại để kiểm tra.
