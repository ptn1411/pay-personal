# Pay Personal · Kế hoạch triển khai phân quyền nhân viên

**Mục tiêu** — Mỗi nhân viên đăng nhập ở `/staff`, chỉ thấy tiền ngân hàng đã ghi có trên những tài khoản được giao và chỉ dùng các chức năng được cấp. Admin quản lý quyền, xem trước kết quả và thu hồi quyền trên mọi thiết bị.

Tài liệu triển khai để xét duyệt ngày 12/12/2026. Phạm vi dự kiến gồm [main · bccd738](https://github.com/ptn1411/pay-personal/tree/bccd7389c5966ae845dff1fb6c2732089b7a63dd) và [feat/rust-worker · 6d95574](https://github.com/ptn1411/pay-personal/tree/6d955742d0168be3c702cecefa6b19a20a565794).

## Cách đọc và thứ tự làm

Các quy tắc nghiệp vụ dưới đây ghi lại lựa chọn đã thống nhất. Tên bảng, API, cách thực hiện, giới hạn kỹ thuật và quy trình phát hành là đề xuất. Mỗi giai đoạn có điều kiện nghiệm thu trên cả hai nhánh.

| Giai đoạn | Cần có trước | Kết quả kiểm chứng được |
| --- | --- | --- |
| 1. Dữ liệu và nhận diện giao dịch | Bộ dữ liệu mẫu | Xác định đúng tài khoản hoặc đưa vào hàng chờ |
| 2. Tài khoản và phiên đăng nhập | 1 | Nhân viên có phiên riêng, Admin thu hồi được |
| 3. Phân quyền và đối soát | 1, 2 | Một quy tắc thống nhất cho mọi đường truy cập |
| 4. Giao diện Admin | 2, 3 | Tạo người dùng, áp mẫu, xem trước và đối soát |
| 5. Giao diện nhân viên | 2, 3 | Mười chức năng hiển thị theo quyền |
| 6. Kiểm thử và chuyển đổi | 1–5 | Hai nhánh cho cùng kết quả, mã chung ngừng hoạt động |

Có thể làm giai đoạn 4 và 5 song song khi đã thống nhất dữ liệu trả về từ giai đoạn 3. Trước khi mở rộng giao diện, kiểm tra một luồng hoàn chỉnh với hai nhân viên được giao hai tài khoản khác nhau của cùng ngân hàng.

## 1. Dữ liệu và nhận diện giao dịch

**Kết quả cần đạt** — Một khoản tiền đến chỉ có một bản ghi gốc. Nhân viên không thấy khoản chưa xác định được tài khoản nhận.

Hiện [cổng TypeScript](https://github.com/ptn1411/pay-personal/blob/bccd7389c5966ae845dff1fb6c2732089b7a63dd/src/worker/index.ts#L1628-L1648) và [cổng Rust](https://github.com/ptn1411/pay-personal/blob/6d955742d0168be3c702cecefa6b19a20a565794/crates/pay-worker/src/routes/staff.rs#L123-L151) lọc theo ngân hàng. Cả hai nhánh đã có migration `0014_admin_passkeys.sql`. Dự kiến bắt đầu từ 0015 nếu số này vẫn trống khi triển khai. Dùng cùng lược đồ D1 và cập nhật cả cơ chế tự khởi tạo của hai nhánh.

### Dữ liệu đề xuất

| Nhóm bảng hoặc thay đổi | Mục đích và ràng buộc |
| --- | --- |
| `staff_users`, `staff_sessions` | Tên đăng nhập duy nhất, mật khẩu đã băm, trạng thái, hạn dùng, giới hạn thiết bị, trang mặc định và các phiên có thể thu hồi |
| `staff_account_grants` | Một bản ghi cấp quyền hiện hành cho mỗi cặp nhân viên và ID tài khoản ngân hàng. Lưu thời điểm cấp và chính sách lịch sử riêng nếu có |
| `staff_permissions`, `staff_account_overrides` | Quyền chung theo người. Mỗi ngoại lệ gắn với một tài khoản đã giao. Không có ngoại lệ nghĩa là kế thừa |
| `staff_templates`, `staff_template_versions` | Lưu phiên bản mẫu, lần áp dụng và dấu hiệu quyền đã sửa riêng để cập nhật có chọn lọc |
| `transaction_account_matches` | Mỗi giao dịch có tối đa một kết quả đối chiếu hiện hành. Lưu ID tài khoản, cách khớp, trạng thái chờ hoặc đã xác nhận, người xử lý và thời gian |
| `payment_links` | Bổ sung ID tài khoản nhận và người tạo. Phân biệt link của Admin, nhân viên và link cũ chưa có chủ sở hữu |
| `push_subscriptions`, `staff_audit_events` | Gắn thông báo với phiên nhân viên. Ghi người thực hiện, hành động, đối tượng, kết quả và thời gian. Không lưu mật khẩu hay mã phiên trong nhật ký |
| Sự kiện đối soát | Mã sự kiện duy nhất theo giao dịch và lần xác nhận. Việc thử lại không tạo thêm khoản thu hoặc yêu cầu phát loa |

**Nhận diện nguồn và tài khoản**

1. Chọn khoản ghi có dương từ luồng ngân hàng được hệ thống chấp nhận, đã lưu và loại trùng. Loại tiền ra, nhập tay và bút toán công nợ nội bộ. Trạng thái gửi webhook và trạng thái trả đủ đơn hàng không quyết định tiền đã vào. Trường hợp thiếu bằng chứng về nguồn, chỉ Admin kiểm tra.
2. Chuẩn hoá ngân hàng và số tài khoản, giữ số 0 đầu. Đối chiếu số đầy đủ, bí danh đã lưu hoặc phần số còn nhìn thấy theo [quy tắc nhận diện hiện có](https://github.com/ptn1411/pay-personal/blob/bccd7389c5966ae845dff1fb6c2732089b7a63dd/src/shared/vietqr.ts#L83-L113). Xét toàn bộ danh sách tài khoản trước khi xét quyền của người xem.
3. Chỉ nhận diện tự động khi có đúng một kết quả đáng tin cậy. Nếu nhiều tài khoản cùng khớp, chỉ Admin thấy ở **Chờ đối soát**. Đề xuất xử lý tương tự khi không có kết quả. Không tự chọn tài khoản mặc định.
4. Chạy đối chiếu lịch sử theo lô có mốc tiếp tục. Không ghi đè kết quả Admin đã xác nhận. Không phát thông báo hay loa cho dữ liệu cũ trong lúc chuyển đổi. Khi số tài khoản thay đổi, giữ liên kết lịch sử với danh tính tài khoản cũ.
5. Tạo chỉ mục cho quyền theo người, phiên đang hoạt động, hàng chờ và truy vấn giao dịch theo tài khoản, thời gian, ID. Kiểm tra hiệu năng trên dữ liệu nhiều tài khoản.

**Nghiệm thu** — Chạy thử trên D1 trống và bản sao dữ liệu cũ. Nâng cấp lại không làm thay đổi số giao dịch, tổng tiền hay passkey Admin. Hai số VCB cùng đuôi 6789 vẫn vào hàng chờ dù nhân viên chỉ được giao một số. Khoản khớp duy nhất hiện đúng một lần.

## 2. Tài khoản cá nhân và phiên đăng nhập

**Kết quả cần đạt** — Nhân viên chỉ dùng tên đăng nhập và mật khẩu. Mật khẩu, Google và passkey của Admin giữ nguyên. Màn hình nhân viên dùng phiên nhân viên kể cả khi cùng trình duyệt đang mở trang quản trị.

### Luồng đề xuất

1. Admin tạo tên đăng nhập và mật khẩu ban đầu, chọn hạn dùng và giới hạn số thiết bị nếu cần. Lần đầu đăng nhập chỉ cho đổi mật khẩu và đăng xuất. Sau khi đổi thành công mới mở dữ liệu được cấp.
2. Nhân viên tự đổi mật khẩu. Khi quên, Admin đặt lại, thu hồi mọi phiên cũ và yêu cầu đổi mật khẩu tạm. Tận dụng cơ chế băm mật khẩu, giới hạn lần thử và kiểm tra cùng nguồn đang có.
3. Tách phiên nhân viên và Admin bằng cookie riêng. Máy chủ xác minh phiên, trạng thái tài khoản, thời hạn và quyền hiện hành khi phục vụ yêu cầu. Không dùng mã chung trong URL để cấp phiên. Không lưu mật khẩu hay mã phiên trong bộ nhớ trình duyệt do ứng dụng quản lý.
4. Đề xuất tính một thiết bị bằng một phiên trình duyệt đang hoạt động. Nếu đủ hạn mức, báo để Admin thu hồi một phiên cụ thể trước khi đăng nhập máy khác. Nhiều tab cùng phiên chỉ tính một lần.
5. Khi khoá, hết hạn, xoá hoặc thu hồi phiên, vô hiệu hoá quyền truy cập tương ứng, đóng kết nối trực tiếp, dừng thông báo mới, huỷ âm thanh đang chờ và xoá dữ liệu phiên khỏi giao diện. Thiết bị ngoại tuyến phải xác thực lại trước khi tải dữ liệu. Mở khoá không hồi sinh phiên đã thu hồi.

| API đề xuất | Vai trò |
| --- | --- |
| `POST /api/staff/auth/login`, `GET /api/staff/auth/me` | Tạo phiên, lấy danh tính, trạng thái đổi mật khẩu và quyền có hiệu lực |
| `POST /api/staff/auth/password`, `POST /api/staff/auth/logout` | Đổi mật khẩu, kết thúc phiên hiện tại |
| `/api/admin/staff/users/{id}/sessions` | Admin xem và thu hồi một hoặc tất cả phiên của nhân viên |
| `POST /api/admin/staff/users/{id}/reset-password` | Admin cấp lại mật khẩu tạm |

**Nghiệm thu** — Thử đổi mật khẩu lần đầu, đặt lại, hết hạn, vượt giới hạn thiết bị và thu hồi một máy trong hai máy. Trang nhân viên không thể sử dụng quyền Admin đang mở. Thử lại đăng nhập Admin bằng các phương thức hiện có.

## 3. Quyền trên máy chủ, đối soát và thông báo

**Kết quả cần đạt** — Cùng nhân viên và cùng giao dịch luôn có cùng kết quả khi xem, tìm kiếm, lọc, kiểm tra biên lai, nhận thông báo, xem báo cáo hoặc xuất tệp. Mỗi hành động vẫn cần quyền riêng.

### Thứ tự xét quyền

1. Kiểm tra phiên và tài khoản nhân viên. Lấy danh sách ID tài khoản được giao. Danh sách trống nghĩa là không có dữ liệu.
2. Xác định tài khoản nhận đã đối chiếu và kiểm tra có trong danh sách được giao hay không. Một ngoại lệ cho phép không thể tự cấp thêm tài khoản.
3. Áp dụng quyền riêng **Cho phép / Từ chối** nếu có, còn **Kế thừa** dùng quyền chung. Không có quyền tương ứng thì từ chối. Các API kiểm tra trên máy chủ trước khi đọc, ghi hoặc trả dữ liệu.
4. Tính giới hạn lịch sử cho từng tài khoản. Mặc định từ lúc cấp quyền. Hỗ trợ hôm nay, 7 ngày, 30 ngày, số ngày tuỳ chọn, từ ngày cụ thể hoặc toàn bộ. Đề xuất tính theo ngày lịch Việt Nam, bao gồm hôm nay. Ví dụ, chọn 7 ngày gần nhất vào ngày 12/12 sẽ gồm 06/12 đến hết 12/12. Cấp lại sau khi thu hồi dùng mốc cấp mới nếu chọn “từ lúc cấp quyền”.
5. Ưu tiên giờ giao dịch ngân hàng. Nếu thiếu, dùng thời điểm hệ thống nhận tin lần đầu. Lọc trước khi phân trang, tính tổng, tìm kiếm hoặc xuất. Chỉ trả các trường nhân viên được phép xem. Không gửi số dư, thông báo ngân hàng gốc hay cột quản trị. Nếu nội dung chứa số dư, che phần đó hoặc ẩn nội dung khi không tách được an toàn.
6. Khi quyền thay đổi, đối chiếu lại các phiên đang mở, cập nhật giao diện, loại dữ liệu cũ và ngừng gửi sự kiện ngoài phạm vi. Không dùng chung kết quả báo cáo giữa người có phạm vi khác nhau.

### Tình huống đối soát

Lan được giao VCB A từ 14:00. Minh được giao VCB B. Cả hai tài khoản có đuôi 6789. Một giao dịch 150.000 ₫ đến lúc 14:05 chỉ có đuôi số này. Admin xác nhận lúc 16:00 rằng khoản tiền thuộc VCB A.

| Thời điểm | Lan | Minh | Admin |
| --- | --- | --- | --- |
| Trước khi xác nhận | Không thấy, không nghe loa | Không thấy, không nghe loa | Thấy một mục chờ |
| Sau khi xác nhận | Lịch sử ghi 14:05 và nhãn Đã đối soát. Có thông báo riêng nếu được cấp, không phát loa | Không thấy, kể cả trong báo cáo | Xem được ai xác nhận và lúc nào |
| Xác nhận lặp cùng kết quả | Không thêm dòng hay thông báo | Không thay đổi | Giữ kết quả đã lưu |

Nếu ngân hàng ghi 13:58 và hệ thống nhận tin lúc 14:05, Lan không thấy khoản đó theo mốc 14:00. Nếu thiếu giờ ngân hàng, dùng 14:05. Việc đối soát không thay đổi giờ gốc. Khi hai Admin chọn khác nhau cùng lúc, đề xuất chỉ lưu lần xác nhận đầu, yêu cầu người còn lại tải lại kết quả.

### Hợp đồng dữ liệu đề xuất

| Đường dẫn | Yêu cầu |
| --- | --- |
| `GET /api/staff/feed` | Dùng phiên cá nhân, lọc theo tài khoản, ngày, từ khoá và con trỏ phân trang. Không nhận mã chung để cấp quyền |
| `/api/staff/realtime/ws`, `/api/staff/push/*` | Ràng buộc đúng phiên và quyền từng kênh. Phân biệt sự kiện tiền mới và sự kiện đã đối soát |
| `POST /api/staff/verify-receipt` | Đối chiếu trong tập giao dịch được xem. Không tiết lộ có giao dịch thuộc tài khoản khác |
| `/api/staff/qr`, `/api/staff/payment-links` | Chỉ tạo trên tài khoản được cấp. Kiểm tra quyền theo người tạo khi xem hoặc huỷ |
| `GET /api/staff/reports`, `GET /api/staff/export` | Lọc từng tài khoản trước khi tổng hợp hoặc xuất. Xét hai quyền độc lập |
| `GET /api/admin/staff/reconciliation`, `POST /api/admin/staff/reconciliation/{id}/resolve` | Chỉ Admin thấy giao dịch chờ và xác nhận tài khoản, kèm nhật ký |

**Nghiệm thu** — Cùng bộ dữ liệu mẫu cho hai nhánh. Gọi trực tiếp API cũng tuân thủ các giới hạn trên. Thu hồi quyền khi nhân viên đang mở hai tab và điện thoại phải dừng cập nhật tương ứng. Khoản đã đối soát không được phát lại như khoản tiền mới khi tải lại hoặc kết nối lại.

## 4. Giao diện Admin và quản lý quyền

**Kết quả cần đạt** — Admin tạo một người dùng, chọn mẫu, giao tài khoản, xem trước đúng những gì người dùng sẽ thấy và lưu thay đổi. Có thể kiểm tra lại các lần cấp và thu hồi quyền.

### Mười hai chức năng quản lý

| STT | Chức năng | Kết quả cần thấy |
| --- | --- | --- |
| 1 | Tạo tài khoản | Admin đặt tên đăng nhập và mật khẩu ban đầu |
| 2 | Đổi mật khẩu lần đầu | Nhân viên phải đổi trước khi truy cập dữ liệu |
| 3 | Tự đổi mật khẩu | Nhân viên thay đổi mật khẩu của chính mình trong mục Cá nhân |
| 4 | Quên mật khẩu | Admin đặt lại và nhân viên đổi mật khẩu tạm |
| 5 | Khoá, mở khoá | Khoá có hiệu lực ngay trên mọi thiết bị |
| 6 | Giới hạn thiết bị | Đặt giới hạn riêng cho từng nhân viên |
| 7 | Đăng xuất từ xa | Chọn một thiết bị hoặc tất cả |
| 8 | Ngày hết hạn | Tuỳ chọn cho từng tài khoản, hiển thị thời điểm hết hạn |
| 9 | Nhật ký đăng nhập | Thời gian, kết quả, IP và thiết bị |
| 10 | Nhật ký hoạt động | Tạo QR, tạo hoặc huỷ link, xuất Excel, thay đổi quyền và đối soát |
| 11 | Xem trước giao diện | Hiển thị đúng trang mở đầu, menu và dữ liệu được phép. Đề xuất chỉ đọc, vô hiệu hoá thao tác tạo, gửi hoặc huỷ thật |
| 12 | Xoá tài khoản | Dừng truy cập và giữ nguyên giao dịch, lịch sử đối soát cùng nhật ký. Đề xuất lưu trạng thái đã xoá để bảo toàn liên kết |

### Quy trình cấu hình

1. **Nhân viên** — Tìm theo tên, xem trạng thái, số tài khoản ngân hàng được giao, hạn dùng và lần đăng nhập gần nhất. Mở hồ sơ để sửa thông tin, quản lý thiết bị và xem nhật ký.
2. **Quyền chung** — Chọn mẫu hoặc sao chép quyền, sau đó chỉnh từng tính năng. Tách quyền xem người gửi, nội dung, mã giao dịch và mã đơn. Mặc định hiển thị đầy đủ thông tin giao dịch trừ số dư.
3. **Tài khoản ngân hàng** — Chọn từng tài khoản cụ thể. Mỗi tài khoản có thể kế thừa hoặc thay đổi từng quyền và khoảng lịch sử. Hiển thị kết quả có hiệu lực sau khi tính ngoại lệ.
4. **Giao diện** — Admin chọn Tiền vào, Tạo QR, Link thanh toán hoặc Báo cáo nếu nhân viên có quyền tương ứng. Xem trước theo từng tài khoản. Nếu chưa giao tài khoản, màn hình cho biết chưa được cấp dữ liệu.
5. **Chờ đối soát** — Xem số bị che, tài khoản có thể khớp và thông tin gốc dành cho Admin. Chọn đúng tài khoản, xác nhận, lưu người thực hiện và thời gian. Không thay đổi số tiền gốc.

### Mẫu, sao chép và cập nhật hàng loạt

| Mẫu có sẵn | Quyền được bật ban đầu |
| --- | --- |
| Theo dõi | Tiền vào trực tiếp, tìm kiếm, lọc |
| Thu ngân · mặc định | Như Theo dõi, thêm loa, thông báo điện thoại, VietQR và kiểm tra biên lai |
| Trưởng ca | Như Thu ngân, thêm tạo, xem, huỷ link của mình, xem link đồng nghiệp và xem báo cáo |

Cả ba mẫu đều tắt quyền huỷ link của đồng nghiệp và xuất Excel. Admin có thể chỉnh riêng, tạo, đặt tên và lưu mẫu tuỳ chỉnh.

| Nhóm sao chép giữa hai nhân viên | Chọn sẵn |
| --- | --- |
| Chức năng | Có |
| Chi tiết giao dịch | Có |
| Quyền link thanh toán | Có |
| Danh sách tài khoản được giao | Không |
| Ngoại lệ từng tài khoản | Không |
| Giới hạn lịch sử | Không |

Không sao chép mật khẩu, thông tin cá nhân hay phiên thiết bị. Nếu chỉ sao chép ngoại lệ, đề xuất chỉ áp dụng cho tài khoản đích đã được giao. Khi chép quy tắc “từ lúc cấp quyền”, lấy mốc cấp của người nhận.

**Cập nhật mẫu có lựa chọn** — Lưu phiên bản mới, hiển thị danh sách người đang dùng, cho Admin chọn từng người và xem quyền thêm, thu hồi hoặc được giữ do đã chỉnh riêng. Chỉ ghi thay đổi sau khi xác nhận. Không tự cập nhật nhân viên ngoài danh sách. Nếu có chỉnh sửa trong lúc xem trước, đề xuất yêu cầu xem lại phần thay đổi mới.

**API đề xuất** — Nhóm `/api/admin/staff/users` quản lý hồ sơ, quyền, tài khoản và xem trước. Nhóm `/api/admin/staff/templates` lưu phiên bản, xem trước và áp dụng. `/api/admin/staff/audit` phục vụ tra cứu nhật ký. Admin xem trước bằng quyền mô phỏng, không cần biết mật khẩu nhân viên.

**Nghiệm thu** — Sửa mẫu cho 3 trong 10 nhân viên. Bảy người khác giữ nguyên, ngoại lệ riêng của ba người được chọn không mất. Sao chép từ quầy VCB sang quầy MB với lựa chọn mặc định không cấp VCB. Xem trước trùng với giao diện đăng nhập thật. Khoá hoặc xoá một người không ảnh hưởng đồng nghiệp.

## 5. Giao diện nhân viên và mười chức năng

**Kết quả cần đạt** — Đường dẫn `/staff` mở màn hình đăng nhập riêng. Sau lần đổi mật khẩu đầu tiên, nhân viên vào đúng trang Admin chọn. Chỉ hiện chức năng được cấp. Không hiện số dư hay giao dịch tiền ra.

![Hai ví dụ giao diện nhân viên với dữ liệu minh hoạ](assets/staff-permissions/staff-plan-options.png)

[Bản phác thảo HTML có thể chỉnh sửa](assets/staff-permissions/staff-plan-options.html)

Hình minh hoạ hai trong bốn màn hình mở đầu. Đề xuất thanh điều hướng dưới trên điện thoại, menu bên trái trên máy tính. Khi đổi tài khoản đang xem, cập nhật chức năng và phạm vi lịch sử theo tài khoản đó. Nếu mất quyền vào trang mặc định, ưu tiên Tiền vào khi được phép, tiếp theo là chức năng còn quyền, cuối cùng là màn hình chưa được cấp quyền.

| Chức năng | Hành vi và tiêu chí nghiệm thu |
| --- | --- |
| 1. Tiền vào trực tiếp | Hiển thị ngân hàng, tài khoản nhận, số tiền, giờ, nội dung, người gửi, mã giao dịch và mã đơn khi có. Hai lần nhận 100.000 ₫ và 50.000 ₫ cho đơn 150.000 ₫ tạo hai dòng riêng. Không chờ đơn trả đủ |
| 2. Tìm kiếm | Tìm theo dữ liệu được phép xem. Từ khoá chỉ có ở tài khoản khác hoặc trường bị ẩn không làm lộ kết quả |
| 3. Lọc ngày và tài khoản | Cho chọn tài khoản đã giao, áp giới hạn riêng từng tài khoản. Khi gộp nhiều tài khoản, không dùng khoảng rộng nhất cho tất cả |
| 4. Loa báo tiền | Chỉ đọc giao dịch mới hợp lệ của tài khoản được bật loa. Không đọc lại lịch sử hay sự kiện đối soát. Tránh đọc hai lần khi mở nhiều tab trên cùng thiết bị |
| 5. Thông báo điện thoại | Người có quyền có thể bật trên thiết bị của mình. Có thông báo riêng khi Admin đối soát. Dừng thông báo mới sau khi thu hồi phiên hoặc quyền |
| 6. Tạo VietQR | Chọn đúng tài khoản được giao, số tiền và nội dung. Khi xác nhận thanh toán, đối chiếu tài khoản nhận, mã đơn và số tiền. Không báo đã trả đủ chỉ vì trùng số tiền |
| 7. Kiểm tra biên lai | Đối chiếu với giao dịch được phép xem. Khi không đủ thông tin, báo chưa xác định. Ảnh biên lai không tự tạo khoản thu |
| 8. Link thanh toán | Áp dụng năm quyền độc lập bên dưới. Ghi nhận người tạo, tài khoản nhận và lịch sử thao tác |
| 9. Báo cáo doanh thu | Đề xuất tổng số tiền vào và số lượt theo ngày và từng tài khoản. Áp dụng quy tắc loại khỏi báo cáo của cửa hàng. Không dùng số tổng toàn hệ thống hoặc cộng trùng khoản đã đối soát |
| 10. Xuất Excel | Chỉ xuất các dòng và cột được phép, đúng bộ lọc. Đề xuất tệp .xlsx, giữ số 0 đầu tài khoản và mã tham chiếu, số tiền là số. Giữ ngưỡng 5.000 dòng mỗi lần, báo thu hẹp khoảng ngày nếu vượt, không âm thầm cắt bớt |

**Quyền link thanh toán** — Admin cấp riêng quyền tạo, xem link của mình, xem link đồng nghiệp, huỷ link của mình và huỷ link đồng nghiệp. Khi chỉ được cấp quản lý link cá nhân, nhân viên không quản lý link của người khác. Mọi quyền vẫn giới hạn theo tài khoản và lịch sử. Đề xuất dành thao tác xoá vĩnh viễn và quản lý link cũ chưa rõ chủ sở hữu cho Admin.

**Bàn giao ca** — A và B đều được giao VCB A. B có quyền xem link của A để kiểm tra trạng thái, nhưng không có quyền huỷ. Màn hình chỉ hiển thị thao tác hợp lệ và máy chủ kiểm tra lại trước khi xử lý. Cùng một thao tác với link thuộc VCB B chưa được giao phải bị từ chối.

**Nghiệm thu** — Dùng bốn tài khoản thử nghiệm có bốn màn hình mặc định khác nhau. Kiểm tra cả điện thoại và máy tính, trạng thái trống, mất mạng, kết nối lại, đổi quyền lúc đang mở và đăng xuất. So sánh danh sách, tổng báo cáo, Excel và các kênh thông báo trên cùng dữ liệu.

## 6. Kiểm thử, chuyển đổi quầy và phát hành

**Kết quả cần đạt** — Hai nhánh cùng đáp ứng quy tắc nghiệp vụ. Quầy có thể tiếp tục dùng đường dẫn đã lưu để đăng nhập. Mã truy cập chung hết hiệu lực từ thời điểm chuyển đổi.

### Phân công theo mã nguồn

| Phạm vi | main | feat/rust-worker |
| --- | --- | --- |
| API và xác thực | `src/worker/index.ts`, `crypto.ts`, `db.ts` | `crates/pay-worker/src/router.rs`, `middleware.rs`, `routes/staff.rs` và `pay-core` |
| Tiền vào và đối soát | `src/worker/pipeline.ts`, `db.ts`, `vision.ts` | `crates/pay-core/src/pipeline.rs`, `db/transactions.rs`, `db/links_accounts.rs`, `pay-worker/src/vision.rs` |
| Trực tiếp và thông báo | `src/worker/realtime.ts`, `web-push.ts` | `crates/pay-worker/src/realtime.rs`, `web_push.rs`, `routes/realtime_security_push.rs` |
| Dùng chung cho hai nhánh | Giao diện React, kiểu dữ liệu, migration D1, dữ liệu mẫu và kết quả kỳ vọng | Cùng hợp đồng API, chạy kiểm thử qua Worker Rust thực tế |

### Bộ tình huống bắt buộc

| Trường hợp | Kết quả cần đạt |
| --- | --- |
| Chưa giao tài khoản, hai tài khoản cùng ngân hàng, nhiều tài khoản khác thời hạn | Danh sách trống hoặc chỉ có đúng phần được giao trên mọi kênh |
| Cùng số tiền, trùng đuôi tài khoản, bí danh, thiếu giờ, tin đến trễ | Khớp duy nhất hoặc chờ Admin. Giữ giờ gốc khi xác nhận |
| Giao dịch ghi tay, công nợ, tiền ra, tiền vào chia nhiều đợt | Chỉ ghi nhận tiền ngân hàng thực nhận. Tổng không cộng trùng |
| Hai máy, hai tab, cùng trình duyệt mở trang Admin và nhân viên | Đúng danh tính, đúng phiên. Thu hồi một máy không ảnh hưởng máy khác |
| Nhân viên mất quyền trong lúc xem, nhận thông báo hoặc chuẩn bị xuất | Kiểm tra lại trước khi cấp dữ liệu mới, dừng kênh không còn quyền, không dùng dữ liệu lưu tạm của người trước |
| Sao chép cấu hình, cập nhật mẫu chọn lọc, huỷ link đồng nghiệp | Không phát sinh quyền ngoài lựa chọn. Nhật ký khớp hành động |
| Nâng cấp và chạy lại trên dữ liệu cũ | Không mất giao dịch, link, tài khoản hoặc passkey quản trị. Không gửi hàng loạt thông báo cũ |
| Mã thu ngân và đăng ký thông báo cũ | Không mở dữ liệu qua trang, API, kết nối trực tiếp, kiểm tra biên lai hay thông báo cũ |

### Trình tự phát hành đề xuất

1. **Kiểm tra cục bộ.** Dùng D1 tách riêng và dữ liệu mẫu. Trên cả hai nhánh chạy `pnpm run typecheck`, `pnpm test`, `pnpm run build`. Nhánh Rust chạy thêm `cargo test --workspace` và kiểm tra WASM. Dùng Wrangler chạy thử từng Worker và so sánh cùng bộ tình huống. Kiểm thử giao diện, loa, thông báo trên thiết bị có hỗ trợ và tệp Excel thực tế.
2. **Chuẩn bị dữ liệu.** Kiểm tra khả năng phục hồi D1, áp dụng migration bổ sung trên môi trường thử, đối chiếu số lượng và tổng giao dịch. Nếu hai nhánh dùng chung D1, một migration dùng cùng số và nội dung, mỗi cơ sở dữ liệu áp dụng một lần.
3. **Chuẩn bị quầy.** Cho Admin tạo nhân viên, chọn mẫu, phân tài khoản, kiểm tra màn hình mặc định và bàn giao mật khẩu ban đầu trước lúc chuyển đổi. Thử một quầy mẫu với tài khoản thử trên môi trường tách biệt.
4. **Chuyển đổi.** Đưa đường dẫn cũ `/staff/<mã>` về `/staff`, bỏ mã khỏi địa chỉ, yêu cầu đăng nhập. Vô hiệu hoá mã chung ở máy chủ, đóng kết nối cũ, huỷ đăng ký thông báo chung và làm mới bộ nhớ đệm giao diện. Không duy trì chế độ dùng chung song song sau chuyển đổi.
5. **Xác minh sau chuyển đổi.** Đối chiếu khoản tiền thử, truy vấn lịch sử, tải tệp, kiểm tra biên lai, tạo và bàn giao link. Theo dõi lỗi đăng nhập, giao dịch chờ, chênh lệch báo cáo và thông báo trùng.
6. **Nếu có lỗi.** Khi phát hiện hiển thị sai tài khoản hoặc sai quyền, tạm dừng cổng nhân viên và thông báo liên quan, giữ luồng ghi nhận ngân hàng và Admin. Dùng bản tương thích với lược đồ mới, không tự bật lại mã chung. Chỉ mở lại khi kiểm tra phân quyền đạt.

### Các lựa chọn kỹ thuật đề xuất để xét duyệt

- Tính ngày theo giờ Việt Nam. Khi thiếu giờ ngân hàng, hiển thị rõ thời điểm hệ thống nhận tin.
- Chỉ Admin xử lý giao dịch chưa có kết quả khớp và link cũ không xác định được người tạo. Không phát loa cho thao tác đối soát.
- Dùng phiên trình duyệt để tính hạn mức thiết bị. Chế độ xem trước của Admin chỉ đọc. Tệp đã tải về và thông báo đã đến thiết bị không thể thu hồi bằng thao tác khoá tài khoản.
- Tạo tệp .xlsx từ dữ liệu máy chủ đã lọc. Đánh giá giới hạn 5.000 dòng trên điện thoại trước khi phát hành.

**Hoàn thành khi** cả hai nhánh vượt bộ kiểm thử, không có dữ liệu ngoài phạm vi hoặc khoản thu bị tính trùng trong các tình huống trên, Admin xác nhận màn hình xem trước trùng với tài khoản thử, và quầy đăng nhập được sau khi bỏ mã chung. Việc triển khai lên hệ thống thật là bước riêng sau khi duyệt.
