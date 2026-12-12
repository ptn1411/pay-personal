# Sổ giao dịch trên nhánh Rust

## Kiểm tra tại máy

Chạy các lệnh sau ở thư mục gốc sau khi cài các công cụ build của nhánh Rust.

```sh
pnpm run build
pnpm test
pnpm run test:rust
pnpm run lint:rust
pnpm run test:ledger
```

Lệnh cuối chạy hai Worker trên Miniflare với hai D1 riêng, dữ liệu giả và kết nối ra ngoài bị chặn. Mặc định Worker TypeScript lấy từ cùng thư mục. Để đối chiếu với bản TypeScript ở một checkout khác đã cài các gói phụ thuộc, chạy `node scripts/test-ledger-parity.mjs <đường-dẫn-checkout>`. Build lại WASM sau khi sửa Rust.

Bài thử chuyển bản sao từ TypeScript sang Rust, đối chiếu các bảng và SHA-256, thử lọc thẻ, xuất CSV, nhập sao kê, đổi tùy chỉnh và đặt lại riêng nhóm thẻ. Sau đó bản sao Rust được khôi phục sang TypeScript. Danh sách tên miền vẫn thuộc từng môi trường.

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
