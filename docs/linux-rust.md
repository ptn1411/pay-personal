# Pay Personal cho máy chủ Linux

`pay-linux` là bản Rust chạy trực tiếp trên **một máy Linux**, có giao diện riêng và SQLite cục bộ. Không cần Node.js, Wrangler, tài khoản Cloudflare hay cơ sở dữ liệu D1. Không trỏ bản này vào tệp D1 hoặc thư mục dữ liệu của Worker. Máy chủ tự tạo và nâng cấp lược đồ riêng khi khởi động.

Đây **không phải bản thay thế đầy đủ cho Worker**. Bắt đầu bằng dữ liệu giả: thử đăng nhập, tạo liên kết thu tiền, nhận giao dịch có cấu trúc, kiểm tra số tiền đã khớp và webhook tới cửa hàng thử. Không mặc định các tính năng trong tài liệu Worker, như Email Routing, Workers AI, R2, Durable Objects hay toàn bộ giao diện React, sẽ hoạt động ở đây.

## Biên dịch và kiểm thử

Chạy từ thư mục gốc của nhánh Linux với Rust stable, Cargo, trình biên dịch C và linker hệ thống. SQLite được biên dịch kèm. Dùng Python 3.9+ có `sqlite3` để chạy bài thử và sao lưu. Các lệnh dưới đây dùng thư mục đích mặc định của Cargo.

```sh
cargo test -p pay-linux --locked
cargo build -p pay-linux --release --locked
python3 scripts/test-linux-server.py target/release/pay-linux
```

Bài thử chạy tiến trình riêng trên loopback và dùng dữ liệu tạm. Muốn tự xem giao diện, chạy đoạn sau trong Bash; dùng mật khẩu thử riêng, không nhập khóa thật:

```bash
(
  set -eu
  umask 077
  demo=$(mktemp -d)
  printf 'Dữ liệu thử: %s\n' "$demo"
  read -rs -p 'Mật khẩu quản trị thử (tối thiểu 12 ký tự ASCII): ' PAY_ADMIN_PASSWORD
  printf '\n'
  export PAY_ADMIN_PASSWORD
  PAY_SESSION_SECRET=$(openssl rand -hex 32)
  PAY_INGEST_SECRET=$(openssl rand -hex 32)
  export PAY_SESSION_SECRET PAY_INGEST_SECRET
  export PAY_DB="$demo/pay.sqlite3"
  export PAY_BIND=127.0.0.1:8787
  export PAY_PUBLIC_ORIGIN=http://127.0.0.1:8787
  exec target/release/pay-linux
)
```

Mở [http://127.0.0.1:8787](http://127.0.0.1:8787) **trên chính máy đó**, không đổi thành `localhost`. Kiểm tra bằng `curl -fsS http://127.0.0.1:8787/healthz`. `Ctrl+C` dừng máy chủ; thư mục tạm không tự xóa. Nếu chạy lại đoạn lệnh, bạn sẽ có một sổ mới.

## Vận hành bằng systemd

Ví dụ cho máy Linux có systemd và reverse proxy HTTPS **trên cùng máy**. Chỉ dùng một tiến trình cho mỗi tệp SQLite, trên ổ đĩa cục bộ hỗ trợ WAL. Không dùng NFS, không chạy chung với bản thử trên cùng cổng.

1. Tạo tài khoản hệ thống riêng nếu chưa có. Kiểm tra tài khoản cùng tên trước khi dùng lại. Chép binary, [unit](../deploy/linux/pay-linux.service) và [cấu hình mẫu](../deploy/linux/pay-linux.env.example). Chỉ tạo tệp cấu hình lần đầu.

```sh
sudo useradd --system --user-group --home-dir /var/lib/pay-personal --no-create-home --shell /usr/sbin/nologin pay-personal
sudo install -o root -g root -m 0755 target/release/pay-linux /usr/local/bin/pay-linux
sudo install -o root -g root -m 0644 deploy/linux/pay-linux.service /etc/systemd/system/pay-linux.service
sudo install -d -o root -g root -m 0700 /etc/pay-personal
sudo cp -n deploy/linux/pay-linux.env.example /etc/pay-personal/pay-linux.env
sudo chown root:root /etc/pay-personal/pay-linux.env
sudo chmod 0600 /etc/pay-personal/pay-linux.env
sudoedit /etc/pay-personal/pay-linux.env
```

2. Đặt cấu hình trong tệp riêng. Không dùng `export` hay `$(...)`: systemd không thực thi lệnh trong `EnvironmentFile`. Tạo **ba giá trị khác nhau** bằng trình quản lý mật khẩu hoặc chạy `openssl rand -hex 32` riêng cho từng giá trị. Không lưu khóa vào Git, nhật ký, tham số dòng lệnh hoặc trình duyệt của khách.

| Biến | Yêu cầu |
| --- | --- |
| `PAY_BIND` | `127.0.0.1:8787`, chỉ loopback và cổng cố định. Không mở cổng này ra Internet. |
| `PAY_DB` | `/var/lib/pay-personal/pay.sqlite3`. systemd tạo thư mục `0700`; dịch vụ chạy dưới tài khoản `pay-personal`. |
| `PAY_PUBLIC_ORIGIN` | Ví dụ `https://pay.example.com`. Thay bằng tên miền thật, không có đường dẫn, dấu `/` cuối hay `:443`. Chỉ bản thử được dùng HTTP khớp chính xác với địa chỉ bind. |
| `PAY_ADMIN_PASSWORD` | Mật khẩu quản trị, ít nhất 12 byte. |
| `PAY_SESSION_SECRET` | Khóa ký phiên, ít nhất 32 byte. Đổi khóa này và khởi động lại để vô hiệu hóa các phiên cũ. |
| `PAY_INGEST_SECRET` | Khóa nguồn giao dịch, ít nhất 32 byte. Bất kỳ ai giữ khóa này đều có thể gửi giao dịch. |

3. Chuyển tiếp từ tên miền HTTPS riêng. Ví dụ thêm vào khối Nginx `server` đã có `listen 443 ssl`, `server_name` và chứng chỉ hợp lệ. Giữ nguyên `Host` lẫn `Origin`; tắt cache và không ghi khóa, cookie, nội dung giao dịch hay URL thanh toán vào log. Giới hạn quyền truy cập quản trị và nguồn gửi ở lớp proxy.

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $http_host;
    proxy_cache off;
    access_log off;
}
```

4. Kiểm tra cấu hình trước khi bật dịch vụ. Các lệnh sau chỉ dành cho máy đã được phép triển khai:

```sh
sudo nginx -t
sudo systemd-analyze verify /etc/systemd/system/pay-linux.service
sudo systemctl daemon-reload
sudo systemctl enable --now pay-linux.service
sudo systemctl status pay-linux.service --no-pager
sudo systemctl reload nginx
curl -fsS https://pay.example.com/healthz
```

Thay tên miền mẫu trước khi chạy. `/healthz` kiểm tra dịch vụ và kết nối SQLite cơ bản, **không** kiểm tra ngân hàng hay cửa hàng. Nếu gặp HTTP 421, so sánh `Host` với `PAY_PUBLIC_ORIGIN`; HTTP 403 khi đăng nhập có thể do `Origin` khác. Nếu dịch vụ không khởi động, kiểm tra `sudo journalctl -u pay-linux.service -n 50 --no-pager`, biến còn trống, quyền ghi và cổng. Sau khi sửa cấu hình, dùng `sudo systemctl restart pay-linux.service`.

## Nhận và gửi giao dịch

- Nguồn đáng tin cậy gửi `POST /api/ingest/webhook` với `Content-Type: application/json` và `X-Api-Key` bằng `PAY_INGEST_SECRET`. Không nhận văn bản thông báo thô. Ví dụ dữ liệu giả:

```json
{"bank_code":"VCB","account_number":"1234567890","amount":150000,"transaction_type":"credit","reference_code":"DEMO1234","description":"DH123","order_id":"DH123"}
```

- Để thử khớp, thay ngân hàng, tài khoản, số tiền và mã theo liên kết thu tiền còn hạn của bản thử. Khi phát lại cùng giao dịch, giữ nguyên mã tham chiếu. Kiểm tra sổ và trạng thái đơn thay vì chỉ dựa vào mã HTTP.
- **Webhook xác nhận một khoản thu, không khẳng định đơn đã đủ tiền.** Cả chuyển thiếu và chuyển dư đều có thể tạo webhook nếu khớp tài khoản, ngân hàng và đơn còn hạn. Cửa hàng phải đối chiếu tổng đã nhận trước khi giao hàng. Khoản không khớp hoặc đến trễ cần đối soát.

### Webhook đi tới cửa hàng thử

1. Dùng phiên quản trị, gửi `POST /api/admin/webhooks` với JSON gồm `name`, `url` HTTPS công khai do bạn kiểm soát, `secret_key` riêng (32–256 ký tự ASCII không khoảng trắng), `filter_banks` là mảng đúng một mã ngân hàng và `filter_account` là chuỗi số tài khoản đầy đủ. `PAY_ALLOW_LOOPBACK_WEBHOOKS=1` chỉ dành cho bài thử HTTP loopback, không dùng trên dịch vụ HTTPS.
2. Phía nhận kiểm tra thời gian `X-SePay-Timestamp` và chữ ký `X-SePay-Signature`: tiền tố `sha256=` rồi chuỗi hex HMAC-SHA256 của `timestamp`, dấu chấm và nội dung gốc của yêu cầu, không mã hóa lại JSON. Chống ghi trùng theo giao dịch khi gửi lại; `X-Delivery-Id` không đổi qua các lần thử của cùng một lượt gửi.
3. Sau khi ghi nhận an toàn, trả HTTP 200 hoặc 201 kèm `{"success":true}`. Mã 2xx đơn thuần không đủ. Xem ví dụ kiểm tra chữ ký và gửi lại trong [bài thử Linux](../scripts/test-linux-server.py).

Các thao tác dưới đây cần phiên quản trị của chính server Linux:

| Thao tác | Endpoint |
| --- | --- |
| Xem tối đa 100 cấu hình gần nhất (không trả khóa ký) | `GET /api/admin/webhooks` |
| Thêm webhook SePay có chữ ký | `POST /api/admin/webhooks`, JSON có `name`, `url`, `secret_key` (32–256 ký tự ASCII in được), `filter_banks` (một mã ngân hàng), `filter_account` (số tài khoản đầy đủ) |
| Tắt webhook, giữ lịch sử | `POST /api/admin/webhooks/{id}/disable`, JSON `{}` |

Một bản gửi đã bắt đầu có thể vẫn tới điểm nhận sau thao tác tắt. Khi sao lưu hoặc di chuyển dữ liệu, dùng điểm nhận thử riêng và không mở lưu lượng của cửa hàng thật sang một bản khôi phục chưa kiểm tra.

## Sao lưu, nâng cấp và khôi phục

Không chỉ sao chép tệp `.sqlite3` khi máy chủ đang chạy: giao dịch đã ghi có thể vẫn nằm trong WAL. [Công cụ sao lưu](../deploy/linux/backup.py) dùng SQLite Backup API, kiểm tra tính toàn vẹn trước khi xuất tệp `0600` và từ chối ghi đè.

```sh
sudo install -d -o pay-personal -g pay-personal -m 0700 /var/backups/pay-personal
sudo -u pay-personal python3 -I - /var/lib/pay-personal/pay.sqlite3 \
  "/var/backups/pay-personal/pay-$(date -u +%Y%m%dT%H%M%SZ).sqlite3" < deploy/linux/backup.py
```

- Bản sao chứa dữ liệu nhạy cảm, **chưa mã hóa**. Mã hóa và chuyển ra nơi lưu riêng, giữ khóa cấu hình trong kho bí mật tách biệt. Thử khôi phục định kỳ trên máy cô lập, chặn kết nối ra ngoài để tác vụ gửi lại không gọi cửa hàng thật.
- Trước nâng cấp: tạm ngừng nhận giao dịch, dừng dịch vụ, sao lưu, giữ binary cũ và bản cấu hình tương ứng. Cài binary mới rồi khởi động lại; không chạy bản cũ trực tiếp trên lược đồ đã nâng cấp.
- Khi khôi phục: dừng dịch vụ; giữ nguyên bộ dữ liệu hiện tại, kể cả `-wal` và `-shm`. Đặt bản sao vào **đường dẫn mới** trong thư mục trạng thái, chủ sở hữu `pay-personal:pay-personal`, quyền `0600`. Sửa `PAY_DB` tới đường dẫn mới, dùng binary tương thích. Kiểm tra số dư, mã đơn, giao dịch từ lúc chụp và hàng đợi webhook trước khi mở lại lưu lượng. Không tự động phát lại giao dịch.
