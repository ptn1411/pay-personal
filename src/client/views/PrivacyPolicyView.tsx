import React, { useEffect, useState } from 'react';
import { ArrowLeft, ShieldCheck } from 'lucide-react';
import type { PublicLegalInfo } from '../../shared/types';
import { api } from '../api';

const FALLBACK_LEGAL: PublicLegalInfo = {
  app_title: 'Pay Personal',
  shop_name: '',
  shop_tax_id: '',
  shop_address: '',
  shop_phone: '',
  shop_email: '',
  shop_refund_policy: '',
  checkout_tax_note: '',
  policy_version: '1.0',
  features: {
    ai_enabled: false,
    ai_custom_provider: false,
    telegram_enabled: false,
    google_auth_enabled: false,
    mcp_enabled: false,
    turnstile_enabled: false,
  },
};

function fieldOrPlaceholder(val: string | undefined, label: string): string {
  const clean = (val || '').trim();
  return clean || `[Chưa điền ${label} — cập nhật trong Cài đặt cửa hàng]`;
}

export function PrivacyPolicyView() {
  const [info, setInfo] = useState<PublicLegalInfo>(FALLBACK_LEGAL);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void api
      .getPublicLegal()
      .then((res) => {
        if (!cancelled && res.data) {
          setInfo(res.data);
        }
      })
      .catch(() => {
        // Giữ dữ liệu mặc định nếu đang ngoại tuyến
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const displayName = info.shop_name.trim() || info.app_title || 'Pay Personal';

  useEffect(() => {
    document.title = `Chính sách bảo vệ dữ liệu & Giao dịch — ${displayName}`;
  }, [displayName]);

  const handleBack = () => {
    if (window.history.length > 1) {
      window.history.back();
    } else {
      window.location.href = '/';
    }
  };

  return (
    <main className="public-shell">
      <div className="public-card" style={{ maxWidth: 820 }}>
        <div className="public-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="brand-mark" aria-hidden="true">
              <ShieldCheck size={18} />
            </span>
            <div>
              <div style={{ fontWeight: 700, fontSize: '15px', color: '#ffffff' }}>
                {displayName}
              </div>
              <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                Chính sách bảo vệ dữ liệu cá nhân &amp; Thông tin giao dịch
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            style={{ background: 'rgba(255,255,255,0.12)', color: '#ffffff', borderColor: 'rgba(255,255,255,0.22)' }}
            onClick={handleBack}
          >
            <ArrowLeft size={13} aria-hidden="true" />
            <span>Quay lại</span>
          </button>
        </div>

        <div className="public-body" style={{ display: 'flex', flexDirection: 'column', gap: 18, fontSize: '13.5px', lineHeight: 1.65 }}>
          <div className="notice notice-warning" style={{ marginBottom: 0 }}>
            <div>
              <strong>Bản mẫu đi theo phần mềm tự chạy (self-hosted) Pay Personal · Phiên bản {info.policy_version}.</strong>{' '}
              Chủ sở hữu trang web cần điền đầy đủ thông tin đơn vị trong <em>Cài đặt cửa hàng</em> và tham vấn người làm luật trước khi sử dụng công khai cho mục đích thương mại.
              {!loaded ? ' (Đang tải cấu hình thực tế của máy chủ...)' : ''}
            </div>
          </div>

          <section>
            <h2 style={{ margin: '0 0 8px', fontSize: '15.5px' }}>1. Đơn vị quản lý &amp; tiếp nhận yêu cầu</h2>
            <p style={{ margin: '0 0 8px' }}>
              <strong>{displayName}</strong> là đơn vị vận hành phiên bản phần mềm tự lưu trữ này và là bên kiểm soát dữ liệu cá nhân phát sinh qua trang web / liên kết thanh toán.
            </p>
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              <li>Tên cửa hàng / Đơn vị: <strong>{fieldOrPlaceholder(info.shop_name, 'tên đơn vị')}</strong></li>
              <li>Mã số thuế / Mã số hộ kinh doanh: <strong className="mono">{fieldOrPlaceholder(info.shop_tax_id, 'mã số thuế / HKD')}</strong></li>
              <li>Địa chỉ: <strong>{fieldOrPlaceholder(info.shop_address, 'địa chỉ')}</strong></li>
              <li>Số điện thoại hỗ trợ: <strong className="mono">{fieldOrPlaceholder(info.shop_phone, 'số điện thoại')}</strong></li>
              <li>Email tiếp nhận khiếu nại &amp; yêu cầu dữ liệu: <strong className="mono">{fieldOrPlaceholder(info.shop_email, 'email liên hệ')}</strong></li>
            </ul>
          </section>

          <section>
            <h2 style={{ margin: '0 0 8px', fontSize: '15.5px' }}>2. Dữ liệu được xử lý &amp; mục đích</h2>
            <p style={{ margin: '0 0 8px' }}>
              Hệ thống không nhúng trình theo dõi quảng cáo hành vi của bên thứ ba và chỉ xử lý các nhóm dữ liệu kỹ thuật, giao dịch cần thiết sau:
            </p>
            <div style={{ overflowX: 'auto' }}>
              <table className="checkout-items-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Loại dữ liệu</th>
                    <th>Nguồn phát sinh</th>
                    <th>Mục đích sử dụng</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Tên hiển thị khách hàng (nếu chủ đơn nhập)</td>
                    <td>Quản trị viên tạo đơn / link thanh toán</td>
                    <td>Xác định đơn hàng và hiển thị trên biên lai xác nhận</td>
                  </tr>
                  <tr>
                    <td>Tên người chuyển, số tài khoản, ngân hàng, số tiền, mã tham chiếu &amp; nội dung chuyển khoản</td>
                    <td>Webhook ứng dụng ngân hàng hoặc email biến động số dư gửi về hệ thống</td>
                    <td>Đối soát thanh toán tự động, cập nhật trạng thái đơn và phát webhook nội bộ</td>
                  </tr>
                  <tr>
                    <td>Email biến động ngân hàng gốc (lưu trong hộp thư đến hệ thống)</td>
                    <td>Cloudflare Email Routing / nạp file .eml</td>
                    <td>Kiểm tra chống giả mạo SPF/DKIM/DMARC và tra cứu lại khi cần đối chiếu</td>
                  </tr>
                  <tr>
                    <td>Ảnh chụp biên lai chuyển khoản (chỉ khi thu ngân tải lên kiểm tra)</td>
                    <td>Cổng Thu Ngân / trang Quản trị</td>
                    <td>Đối chiếu đọc chỉ số tham khảo với sổ giao dịch thật (không tự động gạch nợ)</td>
                  </tr>
                  <tr>
                    <td>Phiên đăng nhập, email quản trị và địa chỉ IP đăng nhập</td>
                    <td>Màn hình đăng nhập quản trị viên / OAuth</td>
                    <td>Xác thực truy cập quản trị và chống tấn công dò mật khẩu</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <h2 style={{ margin: '0 0 8px', fontSize: '15.5px' }}>3. Dữ liệu cá nhân nhạy cảm</h2>
            <p style={{ margin: 0 }}>
              Thông tin tài khoản ngân hàng và chi tiết giao dịch chuyển khoản thuộc nhóm <strong>dữ liệu cá nhân nhạy cảm</strong> theo điểm k khoản 1 Điều 4 Nghị định 356/2025/NĐ-CP. Các dữ liệu này chỉ được dùng cho mục đích đối soát giao dịch, xác nhận thanh toán đơn hàng và bảo đảm an toàn hệ thống; trên trang thanh toán công khai <code>/pay/:slug</code>, hệ thống mặc định che bớt họ tên khách hàng trừ khi chủ shop tắt tuỳ chọn này.
            </p>
          </section>

          <section>
            <h2 style={{ margin: '0 0 8px', fontSize: '15.5px' }}>4. Bên thứ ba nhận dữ liệu (theo cấu hình thực tế của bản tự chạy)</h2>
            <div style={{ overflowX: 'auto' }}>
              <table className="checkout-items-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Dịch vụ / Bên nhận</th>
                    <th>Dữ liệu liên quan</th>
                    <th>Vai trò</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Cloudflare (Workers, D1 SQLite, Durable Objects, Email Routing)</td>
                    <td>Toàn bộ dữ liệu giao dịch, cấu hình, phiên đăng nhập và email định tuyến</td>
                    <td>Hạ tầng thực thi, cơ sở dữ liệu và đồng bộ thời gian thực do chủ trang web tự quản lý</td>
                  </tr>
                  {info.features.ai_enabled && (
                    <tr>
                      <td>
                        {info.features.ai_custom_provider
                          ? 'Cloudflare Workers AI / API AI tương thích OpenAI do chủ trang web cấu hình'
                          : 'Cloudflare Workers AI'}
                      </td>
                      <td>Tin nhắn biến động khó nhận diện hoặc ảnh biên lai khi thu ngân bấm đối chiếu</td>
                      <td>Phân loại văn bản giao dịch và trích xuất thông tin biên lai tham khảo</td>
                    </tr>
                  )}
                  {info.features.telegram_enabled && (
                    <tr>
                      <td>Telegram Bot API</td>
                      <td>Thông báo biến động số dư (số tiền, ngân hàng, mã đơn, nội dung chuyển khoản)</td>
                      <td>Gửi thông báo tức thì tới kênh Telegram riêng của chủ trang web</td>
                    </tr>
                  )}
                  {info.features.google_auth_enabled && (
                    <tr>
                      <td>Google (Đăng nhập quản trị / Google Cloud TTS nếu bật)</td>
                      <td>Thông tin xác thực tài khoản quản trị hoặc câu đọc số tiền tại quầy nội bộ</td>
                      <td>Xác thực quản trị viên và hỗ trợ loa đọc tiền về</td>
                    </tr>
                  )}
                  {info.features.turnstile_enabled && (
                    <tr>
                      <td>Cloudflare Turnstile</td>
                      <td>Mã token xác minh tương tác tại màn hình đăng nhập quản trị</td>
                      <td>Chống đăng nhập tự động (bot)</td>
                    </tr>
                  )}
                  {info.features.mcp_enabled && (
                    <tr>
                      <td>Ứng dụng / Trợ lý AI kết nối qua MCP OAuth</td>
                      <td>Dữ liệu sổ thu chi hoặc mã QR theo phạm vi quyền (scope) quản trị viên đã cấp</td>
                      <td>Hỗ trợ tra cứu và vận hành qua giao thức MCP khi được uỷ quyền</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <p style={{ margin: '8px 0 0', color: 'var(--ink-secondary)' }}>
              Đơn vị vận hành không mua bán dữ liệu cá nhân dưới mọi hình thức (Điều 7 khoản 6 Luật 91/2025/QH15).
            </p>
          </section>

          <section>
            <h2 style={{ margin: '0 0 8px', fontSize: '15.5px' }}>5. Lưu trữ &amp; chuyển dữ liệu xuyên biên giới</h2>
            <p style={{ margin: 0 }}>
              Dữ liệu của phiên bản tự chạy này được lưu trên hạ tầng <strong>Cloudflare</strong> (và các dịch vụ bên thứ ba được bật ở Mục 4) đặt tại nước ngoài; đây là hoạt động <strong>chuyển dữ liệu cá nhân xuyên biên giới</strong> theo Điều 20 Luật Bảo vệ dữ liệu cá nhân 91/2025/QH15. Dữ liệu giao dịch được lưu giữ cho tới khi hoàn thành mục đích đối soát, có yêu cầu xoá hợp lệ hoặc hết thời hạn lưu trữ bắt buộc theo quy định kế toán, thuế (nếu áp dụng).
            </p>
          </section>

          <section>
            <h2 style={{ margin: '0 0 8px', fontSize: '15.5px' }}>6. Cookie &amp; bộ nhớ trình duyệt</h2>
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              <li><strong>Cookie thiết yếu:</strong> Chỉ sử dụng cookie <code>pp_session</code> (<code>HttpOnly</code>, <code>SameSite=Lax</code>, <code>Secure</code> khi chạy HTTPS) để duy trì phiên đăng nhập của quản trị viên. Khách hàng mở link thanh toán <code>/pay/:slug</code> không bị gắn cookie quảng cáo hay phân tích hành vi.</li>
              <li><strong>Bộ nhớ trình duyệt (localStorage):</strong> Lưu tuỳ chọn giao diện (<code>pp_theme</code>), app ngân hàng khách vừa chọn (<code>pp_last_bank_app</code>) hoặc cấu hình loa nội bộ để thuận tiện khi dùng lại.</li>
            </ul>
          </section>

          <section>
            <h2 style={{ margin: '0 0 8px', fontSize: '15.5px' }}>7. Quyền của chủ thể dữ liệu &amp; thời hạn xử lý</h2>
            <p style={{ margin: '0 0 8px' }}>
              Theo Điều 4 khoản 1 và Điều 10 Luật 91/2025/QH15, bạn có quyền được biết, đồng ý hoặc không đồng ý, rút lại sự đồng ý, xem, chỉnh sửa, yêu cầu cung cấp, xoá, hạn chế xử lý, phản đối việc xử lý và khiếu nại theo quy định pháp luật. Khi nhận được yêu cầu qua kênh liên hệ ở Mục 1, đơn vị quản lý áp dụng thời hạn xử lý theo Điều 5 Nghị định 356/2025/NĐ-CP:
            </p>
            <ul style={{ margin: 0, paddingLeft: 20 }}>
              <li>Phản hồi đã tiếp nhận và hướng dẫn thủ tục: <strong>02 ngày làm việc</strong>.</li>
              <li>Xem, chỉnh sửa hoặc cung cấp dữ liệu: <strong>10 ngày</strong> (15 ngày nếu cần bên xử lý hoặc bên thứ ba cùng thực hiện).</li>
              <li>Xử lý rút lại đồng ý, hạn chế hoặc phản đối xử lý: <strong>15 ngày</strong> (20 ngày nếu cần bên thứ ba ngừng xử lý).</li>
              <li>Xoá dữ liệu: <strong>20 ngày</strong> (30 ngày nếu cần bên thứ ba cùng xoá).</li>
              <li>Trường hợp phức tạp có thể gia hạn tối đa 01 lần (không quá 10/15/20 ngày tương ứng) và phải thông báo lý do cho người yêu cầu.</li>
            </ul>
          </section>

          <section>
            <h2 style={{ margin: '0 0 8px', fontSize: '15.5px' }}>8. Chính sách đổi trả, hoàn tiền &amp; giải quyết khiếu nại</h2>
            <p style={{ margin: '0 0 8px' }}>
              {info.shop_refund_policy.trim()
                ? info.shop_refund_policy.trim()
                : '[Chưa điền chính sách đổi trả / hoàn tiền & xử lý chuyển dư — chủ cửa hàng cập nhật trong Cài đặt cửa hàng]'}
            </p>
            <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>
              Mọi phản ánh, khiếu nại về đơn hàng hoặc giao dịch chuyển khoản được tiếp nhận qua thông tin liên hệ ở Mục 1 và thông báo đã tiếp nhận trong vòng <strong>03 ngày làm việc</strong> (Điều 31 khoản 2 Luật Bảo vệ quyền lợi người tiêu dùng 19/2023/QH15; Điều 11 và Điều 16 Luật Thương mại điện tử 122/2025/QH15; Điều 14 Nghị định 248/2026/NĐ-CP). Ảnh biên lai do hệ thống xuất chỉ là phiếu xác nhận thanh toán nội bộ, <strong>không thay thế hoá đơn điện tử</strong> theo quy định thuế.
            </p>
          </section>

          <section>
            <h2 style={{ margin: '0 0 8px', fontSize: '15.5px' }}>9. Sự cố dữ liệu &amp; Tuyên bố mã nguồn độc lập</h2>
            <p style={{ margin: '0 0 8px' }}>
              Khi phát hiện sự cố vi phạm hoặc lộ, mất dữ liệu cá nhân, đơn vị vận hành thực hiện thông báo tới cơ quan chuyên trách bảo vệ dữ liệu cá nhân chậm nhất trong <strong>72 giờ</strong> theo khoản 1 Điều 23 Luật 91/2025/QH15.
            </p>
            <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>
              <strong>Tuyên bố độc lập:</strong> Hệ thống này vận hành trên mã nguồn mở <em>Pay Personal</em> tự lưu trữ trên tài khoản Cloudflare riêng của chủ cửa hàng, là dự án độc lập, không phải dịch vụ trung gian thanh toán bên thứ ba và không liên kết hay đại diện cho thương hiệu SePay (các tuỳ chọn định dạng webhook chỉ phục vụ khả năng tương thích kỹ thuật).
            </p>
          </section>
        </div>
      </div>
    </main>
  );
}
