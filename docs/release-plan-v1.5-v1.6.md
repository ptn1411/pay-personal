# Pay Personal · Kế hoạch v1.5.0 và v1.6.0

**Bản đề xuất ngày 12/12/2026** · [PR #5](https://github.com/ptn1411/pay-personal/pull/5) là nguồn tham khảo. Tách từng thay đổi để kiểm thử và phát hành độc lập. Giữ giao diện, tính năng và dữ liệu sẵn có của người dùng khi nâng cấp.

**Thứ tự đã chốt** — Hoàn thành v1.5.0 rồi v1.6.0 bằng TypeScript trên `main`. Chỉ bắt đầu chuyển sang `feat/rust-worker` khi cả hai phiên bản trên `main` đã ổn định theo các tiêu chí cuối tài liệu. Mọi sửa lỗi trong giai đoạn này thực hiện và kiểm thử trên `main` trước.

| Phiên bản | Người dùng làm được gì sau khi nâng cấp? | Điều kiện phát hành quan trọng nhất |
| --- | --- | --- |
| **v1.5.0** | Sao lưu và khôi phục từ máy hoặc S3/R2, nhập sao kê CSV/XLSX, lọc nhiều thẻ giao dịch, giới hạn tên miền, đặt lại từng nhóm dữ liệu | Thử khôi phục thành công trên dữ liệu thật đã ẩn danh hoặc bộ mẫu tương đương. Khi thao tác thất bại, dữ liệu cũ còn nguyên |
| **v1.6.0** | Chọn khối trên Tổng quan, sửa thanh điều hướng điện thoại và bật/tắt từng module | Menu, đường dẫn trực tiếp, API và tác vụ nền cùng tuân theo trạng thái module. Admin luôn vào được Cài đặt |

Tên API, cách lưu cấu hình và các giá trị mặc định dưới đây là đề xuất triển khai. Chưa đưa thẻ tín dụng, trả góp, vàng bạc, ngoại tệ hay đồng bộ giá vào hai phiên bản này. “Nhiều thẻ” ở v1.5.0 là nhãn gắn với giao dịch.

## Bản TypeScript đang thử trên main

Đã triển khai bản thử TypeScript trên Cloudflare staging riêng để nghiệm thu sao lưu R2. Chưa gắn phiên bản phát hành, triển khai lên production hoặc thay đổi nhánh Rust. Không cần thêm migration cho các tùy chọn mới. Worker lưu chúng vào bảng `settings` hiện có. Các ô bên dưới là tiêu chí nghiệm thu phát hành.

| Vào đâu | Cách kiểm tra |
| --- | --- |
| Lịch sử giao dịch → Nhập CSV / Excel | Dùng [tệp Excel mẫu](../test/fixtures/sao-ke-mau.xlsx), trang **Thu & Chi**, với tài khoản mẫu VCB `0000123401` chưa có mã DEMO03 và DEMO04. Dự kiến thu 300.000 ₫, chi 40.000 ₫ và bỏ qua một dòng trùng. Thử nhập lại để kiểm tra trùng. |
| Lịch sử giao dịch → Bộ lọc thẻ | Chọn hai thẻ, thử khớp một thẻ và khớp đủ hai thẻ. Đối chiếu số dòng với tệp xuất CSV. |
| Cài đặt → Dữ liệu | Tải bản sao, thử đặt lại nhóm thẻ, mở bản sao, kiểm tra số dòng và thu chi từng tài khoản trước khi khôi phục. Mỗi lần ghi cần tải bản hiện tại, nhập mật khẩu quản trị và từ xác nhận tương ứng. Đảm bảo tệp đã lưu thành công trước khi tiếp tục. |
| Cài đặt → Bảo mật | Kiểm tra tên miền hiện tại, tên miền nhận webhook và đường dẫn công khai trước khi bật giới hạn. Khi cần đổi tên miền, thêm tên mới trước khi bỏ tên cũ. Chủ sở hữu D1 có thể tắt khóa bằng cách cập nhật riêng cột `value` thành `{"enabled":false,"domains":[]}` trong bảng `settings` với `key='domain_lock'`. |
| Tổng quan → Tùy chỉnh | Kéo hoặc dùng mũi tên để đổi thứ tự, ẩn một khối và thử tải lại. |
| Menu → Chỉnh lối tắt | Đổi nhãn, thứ tự và xem trước ở độ rộng 320, 375, 430 px. |
| Cài đặt → Giao diện & tính năng | Thử tắt và bật lại Sổ vay nợ, Loa đọc, In hóa đơn và QR tại quầy. Tùy chọn áp dụng cho giao diện quản trị. Thu ngân có cài đặt riêng. |

### Giới hạn của bản thử

- Sổ JSON tối đa 1,5 MB. Bản sao gồm chín nhóm trong [danh sách trường cho phép](../src/shared/ledger-backup.ts). Bản sao không mang theo mật khẩu, phiên đăng nhập, khóa kết nối, dữ liệu thô, danh sách tên miền và lịch sử nhận tin hoặc gửi webhook. Chỉ đặt lại được giao dịch, thẻ, vay nợ và link thu tiền khi các ràng buộc dữ liệu cho phép.
- Sao kê tối đa 5 MB, 5.000 dòng và 1,5 MB dữ liệu mỗi yêu cầu nhập. Mỗi lô được ghi trong một lần. Nếu mất kết nối, mở lại tệp và xem trước để đối chiếu các dòng đã ghi. Chưa có chức năng tự tiếp tục nhiều lô.
- Với Cloudflare R2, tạo bucket riêng cho môi trường và thêm liên kết `BACKUP_R2` trong `r2_buckets` của Worker. Liên kết này được ưu tiên nếu có. Không cần tạo khóa S3. Với S3, đặt `BACKUP_S3_ENDPOINT` (HTTPS, không gồm tên bucket), `BACKUP_S3_BUCKET` và `BACKUP_S3_REGION`. Lưu `BACKUP_S3_ACCESS_KEY_ID` và `BACKUP_S3_SECRET_ACCESS_KEY` dưới dạng secret. Cả hai cách dùng `BACKUP_S3_PREFIX` (mặc định `pay-personal`). Giữ mật khẩu giải mã riêng.
- Chạy `pnpm run build`, `pnpm test` và `pnpm audit --prod`. Kiểm thử liên quan nằm trong [quản lý dữ liệu](../test/data-management.test.ts), [nhập Excel](../test/statement-xlsx.test.ts), [cấu hình](../test/preferences.test.ts) và các bài thử khôi phục ở phần 5.1.

## Thứ tự triển khai

Mỗi dòng là một phần có thể tạo PR và nghiệm thu riêng. Bắt đầu bằng **5.1** để kiểm chứng khả năng khôi phục trước khi xây giao diện quản lý dữ liệu.

| Mã | Phần việc | Cần có trước | Kết quả để duyệt |
| --- | --- | --- | --- |
| 5.1 | Phạm vi dữ liệu và thử khôi phục | — | Bộ dữ liệu chuẩn, báo cáo đối chiếu, thử ngắt giữa chừng |
| 5.2 | Backup và restore JSON cục bộ | 5.1 | Tải tệp, xem trước, khôi phục và kiểm tra kết quả |
| 5.3 | S3/R2 có mã hóa | 5.2 | Lưu, liệt kê, tải và khôi phục từ kho thử nghiệm |
| 5.4 | Lọc nhiều thẻ | — | Danh sách, bộ đếm và CSV xuất ra khớp nhau |
| 5.5 | Nhập CSV/XLSX | 5.1, 5.4 | Xem trước sao kê, nhập theo lô, lọc lại giao dịch đã nhập |
| 5.6 | Allowed Domains | — | Thử cấu hình trước khi bật, kiểm tra toàn bộ đường dẫn |
| 5.7 | Reset chọn lọc | 5.2 | Xem số dòng bị ảnh hưởng, tạo bản sao trước khi xóa, khôi phục lại được |
| 5.8 | Nghiệm thu v1.5.0 | 5.1–5.7 | Diễn tập nâng cấp, lỗi giữa chừng và quay lui |
| 6.1 | Danh mục và trạng thái module | 5.8 | Nguồn cấu hình chung, quy tắc phụ thuộc và tương thích dữ liệu cũ |
| 6.2 | Quản lý module | 6.1 | Tắt và bật lại một module xuyên suốt từ UI đến Worker |
| 6.3 | Dashboard tùy chỉnh | 6.1 | Ẩn, hiện, sắp xếp, lưu, hủy, khôi phục mặc định |
| 6.4 | Menu điện thoại | 6.1 | Chọn lối tắt, sửa nhãn, xem trước trên màn hình hẹp |
| 6.5 | Nghiệm thu v1.6.0 | 6.2–6.4 | Kiểm tra kết hợp hai phiên bản và các trạng thái đăng nhập |

**Các phần độc lập trên main** — 5.1, 5.4 và 5.6 có thể triển khai riêng. Sau 5.2, phần lưu từ xa và reset dùng chung quy trình khôi phục. Sau 6.1, các màn hình v1.6.0 dùng cùng dữ liệu mẫu để tránh mỗi nơi tự xác định module đang bật.

## v1.5.0 · Quản lý dữ liệu và tên miền

### 5.1 · Chốt dữ liệu sẽ sao lưu và chạy thử khôi phục

**Đã kiểm thử cục bộ trên main** — Các bài thử [SQLite](../test/ledger-restore.test.ts) và [D1 qua Miniflare](../test/ledger-d1.test.ts) gọi cùng mã với Worker. Đã thử chuyển 1.205 giao dịch giữa hai D1 riêng, khôi phục lại, làm trống sổ và cố tình gây lỗi ghi để kiểm tra hoàn tác. [Kiểm thử quản lý dữ liệu](../test/data-management.test.ts) kiểm tra thay đổi sau xem trước và xác nhận riêng khi khôi phục sổ trống. Worker kiểm tra lại dữ liệu trong cùng lô ghi.

**Cần thử tiếp trên staging** — Đo thời gian, dung lượng, tải đồng thời của email, cron và webhook với D1 triển khai thực tế. [Trigger nhận tin](../migrations/0013_inbound_links.sql) có thể gỡ liên kết và [lịch sử webhook](../migrations/0001_init.sql) có thể bị xóa theo giao dịch. Bản hiện tại chặn thay đổi giao dịch có các liên kết này cả lúc xem trước và khi ghi. Nếu cần thay thế toàn bộ, hãy thử khôi phục vào D1 trống riêng.

Tạo một danh sách dùng chung cho sao lưu, kiểm tra tệp, khôi phục và reset. Mỗi nhóm khai báo bảng, trường cho phép, quan hệ, thứ tự ghi, cách kiểm tra và cách xử lý khi thiếu dữ liệu.

| Nhóm | Phạm vi dự kiến |
| --- | --- |
| Dữ liệu nghiệp vụ | Tài khoản và bí danh, giao dịch, thẻ và liên kết thẻ, khoản vay/nợ và các lần thanh toán, link thu tiền và dữ liệu đơn hàng liên quan |
| Cấu hình có thể chuyển | Các trường hiển thị cửa hàng, mẫu in và tùy chọn báo cáo đã được liệt kê rõ. V1.6 bổ sung bố cục, menu và cấu hình module tương thích |
| Giữ tại môi trường đích | Tài khoản quản trị, passkey, phiên, quyền nhân viên, khóa và thông tin xác thực tích hợp, cấu hình S3/R2, tên miền được phép và trạng thái khóa |
| Dữ liệu vận hành | Tách lịch sử nhận tin và lịch sử gửi webhook khỏi dữ liệu nghiệp vụ. Hiển thị rõ phạm vi được sao lưu. Không tự phát lại hàng đợi khi khôi phục |
| Dữ liệu tính lại được | Dựng lại chỉ mục tìm kiếm, thống kê, bộ nhớ đệm. Với sổ trống, các bộ đếm đều bằng 0 |

- [ ] Định dạng tệp có phiên bản, thời gian xuất, nhóm dữ liệu, số dòng, tổng thu/chi theo tài khoản và thông tin kiểm tra tính toàn vẹn. Phân biệt **thiếu nhóm**, **nhóm rỗng** và **nhóm không được chọn**.
- [ ] Dùng bộ mẫu gồm hai tài khoản cùng ngân hàng, bí danh có số 0 đầu, giao dịch nhiều thẻ, nợ trả một phần, nợ đã tất toán, bút toán tự sinh, link đã thanh toán và sổ trống. Thêm bộ lớn hơn một trang và một lô xử lý.
- [ ] Thử khôi phục trên D1 riêng. [Trigger vay nợ](../migrations/0011_debts.sql) có thể tự ghi giao dịch và cộng số đã trả. Kiểm tra từng liên kết, số lần thanh toán và tổng dư nợ sau khi khôi phục, kể cả khi chạy lại.
- [ ] Thiết kế điểm chuyển dữ liệu an toàn. Kiểm tra toàn bộ ở vùng tạm, sau đó áp dụng trong một thao tác nguyên tử đã kiểm chứng trên D1. Nếu dữ liệu vượt khả năng xử lý an toàn, từ chối **trước khi ghi** và báo giới hạn. Không xóa bảng thật rồi chèn lại qua nhiều lần ghi độc lập.
- [ ] Kiểm tra dữ liệu có thay đổi từ lúc xem trước đến khi xác nhận. Nếu có giao dịch mới, dừng và tính lại. Thử đồng thời với nhận tiền, email, cron và webhook để phát hiện mất hoặc trùng giao dịch.

**Điều kiện qua 5.1** — Cùng dữ liệu đầu vào phải tạo ra cùng số dư, tổng thu chi, số giao dịch, liên kết và kết quả tìm kiếm. Cố tình làm lỗi ở bước cuối phải giữ nguyên dữ liệu đích. Chưa đạt thì chưa mở chức năng ghi đè hoặc reset.

### 5.2 · Sao lưu và khôi phục trên máy

**Cài đặt → Dữ liệu → Sao lưu và khôi phục**. Hiển thị những nhóm được lưu và những cấu hình cần thiết lập lại khi chuyển máy.

1. Admin tạo tệp JSON, có thể chọn mã hóa bằng mật khẩu. Bản mã hóa dùng cùng định dạng với S3/R2.
2. Khi chọn tệp, kiểm tra định dạng, phiên bản, mật khẩu nếu có, tính toàn vẹn, quan hệ và số liệu. Tệp thiếu dữ liệu bắt buộc hoặc sai phiên bản phải báo rõ lý do.
3. Hiển thị bảng **Hiện tại / Trong tệp / Sau khôi phục**. V1.5 đề xuất thay thế trọn bộ dữ liệu nghiệp vụ đã khai báo. Nếu tệp hợp lệ nhưng trống, yêu cầu xác nhận riêng vì kết quả sẽ là sổ trống.
4. Xác thực lại Admin, tạo bản sao trước thay đổi, xác nhận rồi áp dụng theo 5.1. Hiển thị kết quả đối chiếu và cho tải báo cáo. Giữ nguyên quyền truy cập và cấu hình tên miền tại đích.

**Nghiệm thu** — Thử xuất và nhập lại trên cùng môi trường, chuyển sang môi trường khác, tệp bị cắt, mật khẩu sai, tệp trống hợp lệ, thiếu bảng và mất kết nối khi xác nhận. Gửi lại cùng yêu cầu không áp dụng lần hai.

### 5.3 · S3 và Cloudflare R2

**Đã thử R2 ngày 12/12/2026** — Dùng Edge trên staging, đăng nhập, sao lưu mã hóa qua giao diện, tải lại từ R2, đặt lại bốn nhóm và xác nhận D1 về 0 giao dịch. Mở phiên mới, xem trước bản R2, khôi phục và đối chiếu lại sau đăng nhập. Cả chín nhóm trùng khớp với bản trước thay đổi. Không có lỗi khóa ngoại, không phát sinh webhook. Đây là kết quả của liên kết R2 trực tiếp. AWS S3, tải đồng thời và tình huống mất kết nối vẫn cần nghiệm thu.

- [ ] Cho cấu hình kho, vùng, endpoint và thư mục. Có thao tác kiểm tra kết nối, sao lưu ngay, danh sách bản sao, thời gian, kích thước và trạng thái.
- [ ] Đề xuất bắt buộc mã hóa AES-256-GCM trước khi tải lên. Ghi phiên bản định dạng và tham số giải mã trong tệp. Không đưa mật khẩu vào tệp, lịch sử thao tác hay cấu hình giao diện. Nêu rõ người dùng phải giữ mật khẩu để khôi phục.
- [ ] Dùng chung luồng xem trước và khôi phục của 5.2. Chỉ đánh dấu bản sao hoàn thành sau khi xác minh được bản đã lưu. Lỗi upload không làm mất bản trước.
- [ ] Nghiệm thu với cả S3 và R2 thử nghiệm. Kiểm tra sai cấu hình, gián đoạn khi tải, tệp hỏng, hai tệp cùng thời điểm và khôi phục sang D1 trống.

**Giới hạn đề xuất** — V1.5 chỉ sao lưu khi Admin yêu cầu. Tự động theo lịch và tự xóa bản cũ cần thiết kế riêng về quản lý khóa và thời gian lưu.

### 5.4 · Lọc nhiều thẻ giao dịch

Trong **Lịch sử giao dịch**, chọn nhiều thẻ, bỏ từng thẻ hoặc xóa toàn bộ. Đổi bộ lọc sẽ quay về trang đầu và bỏ chọn các dòng cũ.

| Tình huống với ba giao dịch gắn A, B và A+B | Kết quả |
| --- | --- |
| Chọn A hoặc B, mặc định | 3 giao dịch, mỗi giao dịch chỉ một lần |
| Chọn đủ A và B | 1 giao dịch có cả hai thẻ |
| Bỏ chọn thẻ | Vẫn giữ ngân hàng, ngày, loại giao dịch và các bộ lọc khác |

Đề xuất dùng `tag_ids=1,2&tag_mode=any` hoặc `all` cho cả danh sách và xuất CSV. Giữ tương thích `tag_id` khi thiếu `tag_ids`. Chuẩn hóa ID trùng và báo lỗi cho tham số không hợp lệ. Kiểm tra bộ đếm, phân trang và xuất toàn bộ kết quả khi có nhiều thẻ trên cùng một dòng.

### 5.5 · Nhập sao kê CSV và Excel

**Lịch sử giao dịch → Nhập CSV / Excel**. Tải mẫu, chọn tệp và trang tính, ghép cột, chọn tài khoản, xem trước, xác nhận nhập, tải danh sách lỗi.

- [ ] Hỗ trợ `.csv` và `.xlsx`. Nhận diện dấu phẩy hoặc chấm phẩy, UTF-8 BOM, ngày Excel, ngày Việt Nam và hai dạng số tiền gồm một cột có dấu hoặc hai cột thu/chi. Giữ số 0 đầu tài khoản khi dữ liệu nguồn còn đủ. Hỏi lại nếu ngày, số tiền hoặc tài khoản mơ hồ.
- [ ] Tách dòng hợp lệ, trùng chắc chắn, nghi trùng và lỗi. Đối chiếu mã tham chiếu theo ngân hàng và tài khoản. Hai khoản bằng tiền cùng ngày chưa đủ để kết luận trùng. Hiển thị số dòng và tổng thu/chi dự kiến trước khi ghi.
- [ ] Ghi nguồn nhập và mã lô. Worker kiểm tra lại từng dòng. Cho tiếp tục lô bị ngắt, chỉ nhập các dòng đã xác nhận và công bố số thành công, bị bỏ qua, thất bại cùng lý do.
- [ ] Dữ liệu lịch sử không tự kích hoạt loa, thông báo, webhook, xác nhận đơn hoặc tính là khoản thu mới của nhân viên. Giữ nguyên trạng thái ẩn khỏi báo cáo nếu mẫu hỗ trợ trường này.

**Nghiệm thu** — Cùng sao kê ở CSV và XLSX cho cùng kết quả. Nhập lại tệp hoặc tiếp tục lô không nhân đôi. Thử tệp vượt giới hạn, dòng lỗi giữa tệp, hai tài khoản cùng đuôi, hai khoản thu thực có cùng số tiền và giao dịch đã nhận qua email.

### 5.6 · Allowed Domains

**Cài đặt → Bảo mật → Tên miền được phép**. Mặc định tắt khi nâng cấp. Gợi ý tên miền đang mở, chỉ lưu khi Admin xác nhận.

- [ ] Hỗ trợ tên miền chính xác và wildcard. Ví dụ `*.example.com` cho phép `pay.example.com`. Muốn dùng cả `example.com` thì thêm riêng. Hiển thị ví dụ được phép và bị chặn trước khi lưu.
- [ ] Từ chối bật nếu cấu hình loại tên miền quản trị đang dùng. Khi đổi tên miền, thêm tên mới, kiểm tra truy cập rồi mới bỏ tên cũ. Ghi hướng dẫn phục hồi cho chủ hệ thống.
- [ ] Xác định phạm vi cả trang quản trị, HTML và tài nguyên tĩnh, checkout, trang nhân viên, API, realtime, MCP, OAuth, webhook đến và QR. Rà soát `run_worker_first` trong [wrangler.jsonc](../wrangler.jsonc) và cấu hình môi trường thử nghiệm. Kiểm tra từng đường dẫn thực tế sau khi triển khai thử.
- [ ] Nghiệm thu tên miền hợp lệ, tên miền ngoài danh sách trả 403, khóa đang tắt, đổi tên miền và restore từ môi trường khác. Cron và xử lý email vẫn hoạt động độc lập với tên miền HTTP.

### 5.7 · Reset theo nhóm

**Cài đặt → Dữ liệu → Đặt lại dữ liệu**. Mặc định không chọn nhóm nào. Chỉ Admin thực hiện. Dùng xác thực lại, giới hạn lần thử và xác nhận riêng cho thao tác xóa.

| Nhóm được chọn | Tác động phải chỉ rõ trước khi xác nhận |
| --- | --- |
| Giao dịch | Liên kết thẻ, lịch sử gửi liên quan, thống kê, tìm kiếm và các khoản nợ hoặc đơn đang tham chiếu |
| Thẻ giao dịch | Xóa thẻ và liên kết tương ứng, giữ số tiền và giao dịch |
| Vay nợ | Các lần thanh toán và bút toán tự sinh có thể bị xóa theo trigger. Giữ giao dịch ngân hàng độc lập |
| Link thu tiền | Chỉ rõ link sẽ ngừng hoạt động và quan hệ với giao dịch đã thanh toán |
| Lịch sử nhận tin hoặc gửi webhook | Tách từng nhóm. Không xóa cấu hình kết nối hoặc tự gửi lại sự kiện |

Nếu có dữ liệu phụ thuộc ngoài phạm vi đã xác nhận, chặn thao tác và hiển thị lựa chọn bổ sung. Không âm thầm mở rộng phạm vi. Phải tạo được bản sao có thể khôi phục cho **đúng các nhóm sắp xóa**, kể cả lịch sử vận hành, trước khi cho tiếp tục. Nếu nhóm chưa hỗ trợ khôi phục thì chưa cho reset nhóm đó. Giữ nguyên tài khoản quản trị, passkey, tên miền, cấu hình tích hợp và cài đặt giao diện.

**Nghiệm thu** — Thử từng nhóm, nhiều nhóm có liên kết, hủy ở màn xác nhận, xác thực sai, gửi hai lần, lỗi giữa chừng và khôi phục lại. So sánh dữ liệu ngoài phạm vi trước và sau.

## v1.6.0 · Cá nhân hóa giao diện và quản lý module

### 6.1 · Một nguồn cấu hình chung

Đề xuất lưu `enabled_modules`, `dashboard_layout`, `mobile_quick_nav` trong cài đặt cửa hàng, có phiên bản và cơ chế phát hiện hai thiết bị cùng sửa. Áp dụng cho giao diện quản trị. Giữ độc lập với [phân quyền nhân viên](staff-permissions-plan.md).

- [ ] Khai báo mỗi module bằng ID ổn định, tên, các trang, khối Dashboard, lối tắt, API, tác vụ nền và phụ thuộc. Dùng cùng bộ mẫu để kiểm tra cách diễn giải cấu hình ở React và Worker.
- [ ] Khi chưa có cấu hình, giữ tính năng, bố cục và menu của v1.5. Nếu cấu hình hiển thị lỗi, dùng mặc định cho phần lỗi. Bỏ qua ID lạ, loại ID trùng, không tự bật lại module đã tắt.
- [ ] **Ẩn** một khối hoặc lối tắt chỉ đổi cách hiển thị. **Tắt** một module dừng chức năng liên quan, giữ dữ liệu và lựa chọn giao diện để phục hồi khi bật lại. Quyền hiện có vẫn được kiểm tra riêng.
- [ ] Đọc cấu hình sau khi đăng nhập. Giữ thứ tự React hook cố định qua các lần render. Kiểm tra đăng nhập mới, tải lại khi đã có phiên và đăng xuất để tránh lặp lỗi trang trắng của PR #5.

### 6.2 · Quản lý module

**Cài đặt → Giao diện & tính năng → Quản lý tính năng**. Mỗi dòng có trạng thái, phần phụ thuộc và tác động khi tắt. Trước khi lưu, liệt kê các trang, lối tắt và tác vụ sẽ dừng.

| Nhóm đề xuất | Cách xử lý |
| --- | --- |
| Luôn có | Đăng nhập, Tổng quan, sổ giao dịch, tài khoản nhận tiền, Cài đặt, quản lý module và khôi phục dữ liệu |
| Đợt đầu | Sổ vay nợ, in hóa đơn, loa thông báo và QR tại quầy. Làm trọn luồng Sổ vay nợ trước |
| Có kết nối bên ngoài | Giữ nguyên nhận tiền, link đang hoạt động, webhook, Telegram, API công khai và MCP. Chỉ mở công tắc riêng sau khi xác định tác động với từng kết nối |

Khi tắt, ẩn mục điều hướng, loại khối và lối tắt liên quan khỏi giao diện đang hiển thị. Đường dẫn cũ đưa về Tổng quan có thông báo. Worker từ chối thao tác thuộc module đã tắt trên mọi kênh có hỗ trợ thao tác đó, kể cả tác vụ nền. Khi bật lại, dữ liệu cũ hiện đúng và không phát lại thông báo. Không dừng luồng nhận tiền chỉ vì tắt loa hoặc QR tại quầy.

**Nghiệm thu** — Mở hai thiết bị, một thiết bị đang ở Sổ vay nợ. Tắt module trên thiết bị còn lại. Kiểm tra thao tác trực tiếp bị từ chối, dữ liệu sổ giao dịch vẫn còn, menu cập nhật khi đồng bộ và khoản nợ cũ xuất hiện đúng một lần khi bật lại.

### 6.3 · Tùy chỉnh Dashboard

**Tổng quan → Tùy chỉnh**. Bắt đầu với các khối hiện có gồm hướng dẫn nhanh, thu chi hôm nay, số dư theo tài khoản, biểu đồ 7 ngày và giao dịch gần đây.

- [ ] Hiện hoặc ẩn từng khối. Hỗ trợ kéo thả và nút lên/xuống cho điện thoại, bàn phím. Có xem trước, lưu, hủy và khôi phục mặc định.
- [ ] Nếu ẩn hết, vẫn hiện nút tùy chỉnh và khôi phục. Không gọi API riêng cho khối bị ẩn. Các khối dùng chung dữ liệu chỉ tải một lần mỗi đợt cập nhật.
- [ ] Giữ lựa chọn sau khi tải lại và đổi thiết bị. Khi lưu thất bại, giữ bản đang chỉnh để thử lại. Thay đổi bố cục không làm thay đổi số liệu, cách tính báo cáo hoặc trạng thái giao dịch.

### 6.4 · Menu nhanh trên điện thoại

**Menu → Chỉnh lối tắt**. Đề xuất tối đa bốn lối tắt và nút **Menu** cố định. Mặc định giữ **Tổng quan · Sổ GD · QR Quầy · Hoá đơn · Menu**.

- [ ] Chọn từ trang đang khả dụng, đổi nhãn ngắn và thứ tự, không cho trùng đích. Luôn giữ đường vào Cài đặt qua Menu.
- [ ] Cho xem trước ở chiều rộng 320, 375 và 430 px. Kiểm tra nhãn dài, chữ có dấu, vùng chạm, vùng an toàn dưới màn hình và trạng thái tab đang mở.
- [ ] Khi tắt module, tạm ẩn lối tắt tương ứng. Nếu không còn lối tắt hợp lệ, hiển thị Tổng quan và Menu. Chỉ khôi phục thứ tự cũ khi người dùng chưa thay thế lựa chọn đó.

**Nghiệm thu chung 6.3–6.4** — Dùng bàn phím và cảm ứng để sắp xếp. Thử lưu, hủy, đặt lại, mất mạng, hai thiết bị cùng chỉnh, cấu hình từ bản cũ và module bị tắt. Không tràn ngang hoặc che nút thao tác khi cuộn.

## Vị trí triển khai TypeScript trên main

Mốc ban đầu là [main · 188ba9d](https://github.com/ptn1411/pay-personal/tree/188ba9dd031f73271ddd88fe39de85cfa138e3ca), phiên bản 1.4.0. [Cấu hình triển khai](../wrangler.jsonc) trỏ đến [Worker TypeScript](../src/worker/index.ts). Cùng lưu kiểu dữ liệu, ví dụ đầu vào, kết quả mong đợi và tệp backup mẫu trong kho mã để dùng lại khi chuyển sang Rust.

| Phần việc | Điểm bắt đầu |
| --- | --- |
| Lược đồ, backup, restore, reset | [Migrations](../migrations/), [ensureSchema](../src/worker/db.ts), [trigger vay nợ](../src/worker/debt-schema.ts), [bộ thử SQLite](../test/helpers/d1-sqlite.ts). Chọn số tiếp theo còn trống sau `0014_admin_passkeys.sql`, phối hợp với kế hoạch nhân viên |
| API, tên miền, tác vụ nền | [fetch và scheduled](../src/worker/index.ts), [retryDueDeliveries](../src/worker/dispatcher.ts). Tách nghiệp vụ ra từng tệp trong `src/worker/`, dùng [kiểu dữ liệu chung](../src/shared/types.ts) cho client và Worker |
| Sao kê và lọc thẻ | [TransactionsView](../src/client/views/TransactionsView.tsx), [API client](../src/client/api.ts), [xử lý thẻ](../src/worker/transaction-tags.ts), [truy vấn danh sách và xuất CSV](../src/worker/db.ts) |
| Cấu hình và điều hướng | [SettingsView](../src/client/views/SettingsView.tsx), [App](../src/client/App.tsx), [DashboardView](../src/client/views/DashboardView.tsx). Tách các bảng điều khiển mới thành component riêng |

## 5.8 và 6.5 · Kiểm thử, phát hành và quay lui

1. **Trước mỗi bản trên main** — Chạy [CI TypeScript](../.github/workflows/ci.yml) gồm `pnpm run typecheck`, `pnpm test`, `pnpm run build` và `pnpm audit --prod`. Giữ test Telegram nhận thời gian dạng mili giây. Chuẩn bị Worker và D1 thử nghiệm riêng trước khi chạy các tình huống ghi, khôi phục và xóa.
2. **V1.5.0 trên staging** — Thử D1 trống, nâng cấp từ v1.4.0, cron chạy trước request đầu tiên và chạy lại migration. Diễn tập nhập sao kê → lọc thẻ → sao lưu → reset → khôi phục → đối chiếu. Kiểm tra tên miền và đăng nhập Admin sau từng bước. Ghi rõ dung lượng và số dòng tối đa đã thử cho từng thao tác.
3. **V1.6.0 trên staging** — Nâng cấp cửa hàng v1.5.0 chưa có cấu hình. Chỉnh bố cục và lối tắt, tắt/bật module, sao lưu và chuyển sang môi trường khác. Khôi phục bản v1.5.0 vào v1.6.0 không xóa cấu hình giao diện đang có. Kiểm tra trình duyệt desktop, điện thoại và PWA đã cài.
4. **Triển khai từng đợt** — Bắt đầu trên môi trường thử nghiệm tách biệt, sau đó một cửa hàng thử nghiệm đã đồng ý. Theo dõi lỗi đăng nhập, chênh lệch số liệu, giao dịch trùng, lỗi thao tác và tác vụ nền. Chỉ mở rộng khi đã đối chiếu xong.
5. **Quay lui** — Khi phát hiện lệch số dư, mất dữ liệu, trang trắng hoặc mất quyền truy cập, dừng phát hành và khóa phần thao tác lỗi. Giữ lược đồ tương thích bản trước. V1.5 giữ bản sao trước thao tác và đối chiếu mọi giao dịch phát sinh sau mốc đó trước khi phục hồi. V1.6 có thể trả bố cục về mặc định độc lập với dữ liệu và trạng thái module. Diễn tập quay lui trên staging trước khi phát hành.

## Sau khi TypeScript ổn định · Chuyển sang feat/rust-worker

Đánh dấu từng mục bằng kết quả kiểm thử của đúng commit định chuyển. Nếu có sửa lỗi sau nghiệm thu, chạy lại các tình huống bị ảnh hưởng.

- [ ] 5.8 và 6.5 đều đạt trên `main`. CI xanh, đã kiểm tra nâng cấp v1.4.0 → v1.5.0 → v1.6.0 và diễn tập quay lui.
- [ ] Đã đối chiếu dữ liệu sau nhập, xuất, reset và restore. Thử lỗi giữa chừng giữ được dữ liệu cũ. Không còn lỗi chặn đăng nhập, nhận tiền, truy cập tên miền hoặc đối soát.
- [ ] Đã kiểm tra Dashboard, menu và module trên desktop, mobile và PWA. Đợt dùng thử không còn lỗi nghiêm trọng chưa xử lý.
- [ ] Ghi lại commit ổn định, danh sách migration, mẫu API, bộ dữ liệu và kết quả chuẩn của từng phiên bản.

**Trình tự chuyển** — Dùng lại giao diện React, hợp đồng API và migration đã nghiệm thu. Chuyển nghiệp vụ v1.5.0 trước, sau đó v1.6.0. Chạy từng kịch bản trên hai D1 độc lập từ cùng bộ dữ liệu, so sánh mã phản hồi, số tiền, bản ghi và tác vụ phát sinh. Kiểm tra tệp backup tạo trên TypeScript có thể khôi phục trên Rust và ngược lại. Chỉ ở bước này mới chạy thêm lint, test Rust và kiểm tra dung lượng WASM theo CI của nhánh Rust.
