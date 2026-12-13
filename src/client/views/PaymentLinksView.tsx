import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus,
  Link2,
  ExternalLink,
  Trash2,
  XCircle,
  Send,
  Settings,
  Sparkles,
} from 'lucide-react';
import type { PaymentLinkRecord } from '../../shared/types';
import { formatVND, getSmartVndSuggestions } from '../../shared/vietqr';
import { amountToVietnameseWords } from '../../shared/vn-speech';
import { AccountLoadNotice, type ReceivingAccounts } from '../receiving-accounts';
import { api } from '../api';
import { CopyButton, CopyChip, useToast } from '../components/Toast';
import { BankBadge, formatShortDateTime, StatusBadge } from './DashboardView';
import type { SettingsSection } from './SettingsView';

const QUICK_ORDER_AMOUNTS: ReadonlyArray<{ label: string; value: number }> = [
  { label: '50k', value: 50_000 },
  { label: '100k', value: 100_000 },
  { label: '200k', value: 200_000 },
  { label: '500k', value: 500_000 },
  { label: '1 triệu', value: 1_000_000 },
];

function newOrderCode() {
  return `PAY${Math.floor(100000 + Math.random() * 900000)}`;
}

export function PaymentLinksView({
  receivingAccounts,
  refreshTrigger = 0,
  onOpenSettings,
}: {
  receivingAccounts: ReceivingAccounts;
  refreshTrigger?: number;
  onOpenSettings?: (section?: SettingsSection) => void;
}) {
  const [links, setLinks] = useState<PaymentLinkRecord[]>([]);
  const { accounts, error: accountError } = receivingAccounts;
  const [statusFilter, setStatusFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);

  // Form
  const [sourceLink, setSourceLink] = useState<PaymentLinkRecord | null>(null);
  const [title, setTitle] = useState('Thanh toán đơn hàng');
  const [customerName, setCustomerName] = useState('');
  const [orderCode, setOrderCode] = useState(newOrderCode);
  const [expectedAmount, setExpectedAmount] = useState(150_000);
  const [amountInput, setAmountInput] = useState('150.000');
  const [expiresMinutes, setExpiresMinutes] = useState<string>('60');
  const [accountId, setAccountId] = useState<number | null>(null);
  const selectedAccount = accounts?.find((account) => account.id === accountId)
    ?? accounts?.find((account) => account.is_default) ?? accounts?.[0];
  const titleRef = useRef<HTMLInputElement>(null);
  const [listError, setListError] = useState('');
  const requestId = useRef(0);

  const { notify } = useToast();
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const applyAmount = (val: number) => {
    const safe = Math.max(0, Math.floor(Number(val) || 0));
    setSourceLink(null);
    setExpectedAmount(safe);
    setAmountInput(safe === 0 ? '0' : safe.toLocaleString('vi-VN'));
  };

  const handleAmountInputChange = (raw: string) => {
    setSourceLink(null);
    const digits = raw.replace(/\D/g, '').slice(0, 11);
    if (!digits) {
      setAmountInput('');
      setExpectedAmount(0);
      return;
    }
    const num = Number(digits);
    setExpectedAmount(num);
    setAmountInput(num === 0 ? '0' : num.toLocaleString('vi-VN'));
  };

  const smartSuggestions = useMemo(
    () => (expectedAmount > 0 && expectedAmount < 10_000 ? getSmartVndSuggestions(expectedAmount) : []),
    [expectedAmount],
  );

  const load = useCallback(async () => {
    const current = ++requestId.current;
    setLoading(true);
    setListError('');
    try {
      const res = await api.listPaymentLinks(statusFilter || undefined);
      if (current === requestId.current) setLinks(res.data);
    } catch {
      if (current === requestId.current) setListError('Không tải được danh sách link. Hãy bấm Làm mới.');
    } finally {
      if (current === requestId.current) setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    void load();
    return () => { requestId.current++; };
  }, [load, refreshTrigger]);

  function fillDraft(link?: PaymentLinkRecord) {
    if (link) {
      const account = accounts?.find((a) => a.bank_code === link.bank_code && a.account_number === link.account_number);
      if (!account) {
        notify('Tài khoản của link cũ không còn trong Cài đặt.', 'error');
        return;
      }
      setAccountId(account.id);
    } else {
      setAccountId(null);
    }
    setOrderCode(newOrderCode());
    setTitle(link?.title ?? '');
    setCustomerName(link?.customer_name ?? '');
    applyAmount(link?.expected_amount ?? 0);
    setSourceLink(link ?? null);
    setExpiresMinutes('60');
    titleRef.current?.focus();
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAccount?.account_number || !selectedAccount.account_holder) {
      notify('Vui lòng cấu hình tài khoản ngân hàng nhận tiền trong Cài đặt trước', 'error');
      return;
    }
    setCreating(true);
    try {
      const res = await api.createPaymentLink({
        title: title.trim() || `Thanh toán ${orderCode}`,
        customer_name: customerName.trim() || undefined,
        order_code: orderCode.trim().toUpperCase(),
        expected_amount: Math.max(0, Number(expectedAmount) || 0),
        items: sourceLink?.items?.length ? sourceLink.items : undefined,
        discount: sourceLink?.discount || undefined,
        bank_code: selectedAccount.bank_code,
        account_number: selectedAccount.account_number.trim(),
        account_holder: selectedAccount.account_holder.trim().toUpperCase(),
        expires_in_minutes: expiresMinutes ? Number(expiresMinutes) : null,
      });
      notify(`Đã tạo Link thanh toán ${res.data.order_code}`);
      setOrderCode(newOrderCode());
      setCustomerName('');
      setSourceLink(null);
      void load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Tạo Link thanh toán thất bại', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleCancel = async (id: number) => {
    try {
      await api.cancelPaymentLink(id);
      notify('Đã huỷ link thanh toán');
      void load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể huỷ link', 'error');
    }
  };

  const handleDelete = async (id: number) => {
    try {
      await api.deletePaymentLink(id);
      notify('Đã xoá link thanh toán');
      void load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể xoá link', 'error');
    }
  };

  const handleShareZalo = async (lk: PaymentLinkRecord) => {
    const payUrl = `${origin}/pay/${lk.slug}`;
    const amountPart = lk.expected_amount > 0 ? ` - ${formatVND(lk.expected_amount)}` : '';
    const shareText = `Đơn ${lk.order_code}${amountPart}. Mời quý khách mở link để quét mã VietQR thanh toán:\n${payUrl}`;
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: `Thanh toán đơn ${lk.order_code}`,
          text: shareText,
          url: payUrl,
        });
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard?.writeText(shareText);
      notify('Đã chép tin nhắn kèm link — mở Zalo và dán (Ctrl+V) gửi khách');
    } catch {
      notify('Đang mở Zalo — hãy sao chép link thanh toán để gửi khách', 'info');
    }
    window.open('https://chat.zalo.me/', '_blank', 'noopener,noreferrer');
  };

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Link thu tiền &amp; Kiểm tra đơn</h1>
          <p>
            Tạo đường dẫn thanh toán gửi khách qua Zalo / Facebook. Hệ thống tự nhận biết khách đã chuyển đủ, thiếu tiền (tự tạo QR bù phần thiếu) hoặc chuyển dư.
          </p>
        </div>
      </header>

      <div className="grid-2" style={{ marginBottom: 18 }}>
        <section className="panel" style={{ gridColumn: '1 / -1' }}>
          <div className="panel-header">
            <div>
              <h2>Tạo Link thanh toán mới</h2>
              <p className="panel-sub">Khách mở link sẽ thấy trang thanh toán chuyên nghiệp có đồng hồ đếm ngược và tự báo xanh khi tiền về.</p>
            </div>
          </div>

          <form onSubmit={handleCreate} className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {!accounts ? <AccountLoadNotice error={accountError} /> : accounts.length > 0 ? (
              <div className="field">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span className="field-label">Tài khoản nhận tiền (chọn 1 chạm)</span>
                  {onOpenSettings && (
                    <button type="button" className="link-btn" onClick={() => onOpenSettings('accounts')}>
                      <Settings size={12} aria-hidden="true" />
                      <span>Quản lý tài khoản tại Cài đặt →</span>
                    </button>
                  )}
                </div>
                <div className="chip-group">
                  {accounts.map((acc) => {
                    const active = acc.id === selectedAccount?.id;
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        className={`filter-chip${active ? ' is-active' : ''}`}
                        onClick={() => setAccountId(acc.id)}
                      >
                        {acc.bank_name} · <span className="mono">{acc.account_number}</span>
                        {acc.is_default ? ' ★' : ''}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="flat-well" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <span style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
                  Chưa có tài khoản nhận cố định — cấu hình 1 lần để tự điền khi tạo link.
                </span>
                {onOpenSettings && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => onOpenSettings('accounts')}
                  >
                    <Settings size={13} aria-hidden="true" />
                    <span>Cấu hình tài khoản ngay →</span>
                  </button>
                )}
              </div>
            )}

            <div className="form-grid">
              <label className="field">
                <span className="field-label">Tên đơn / Nội dung hiển thị cho khách</span>
                <input
                  className="input"
                  ref={titleRef}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  required
                  aria-invalid={!title.trim()}
                />
                {!title.trim() && <small>Nhập tên đơn để khách nhận ra khoản thanh toán.</small>}
              </label>

              <div className="field">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <label htmlFor="order-expected-amount" className="field-label">
                    Số tiền cần thu (VND)
                  </label>
                  <strong className="amount-credit mono" style={{ fontSize: '13.5px' }}>
                    {expectedAmount > 0 ? formatVND(expectedAmount) : 'Khách tự điền'}
                  </strong>
                </div>
                <input
                  id="order-expected-amount"
                  type="text"
                  inputMode="numeric"
                  className="input mono"
                  placeholder="0 nếu khách tự điền"
                  value={amountInput}
                  onChange={(e) => handleAmountInputChange(e.target.value)}
                />
                {!!sourceLink?.items?.length && <small>Đã giữ danh sách món của đơn cũ. Đổi số tiền sẽ tạo link chỉ có tổng tiền.</small>}
                {expectedAmount >= 1_000 && (
                  <div style={{ fontSize: '12px', color: 'var(--emerald-ink)', fontWeight: 600 }}>
                    Bằng chữ: {amountToVietnameseWords(expectedAmount)}
                  </div>
                )}
              </div>
            </div>

            <div
              className="chip-group"
              role="group"
              aria-label="Chọn nhanh số tiền phổ biến"
            >
              {smartSuggestions.map((val) => (
                <button
                  key={`suggest-${val}`}
                  type="button"
                  className="filter-chip is-active"
                  onClick={() => applyAmount(val)}
                >
                  {formatVND(val)}
                </button>
              ))}
              {QUICK_ORDER_AMOUNTS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  className={`filter-chip${expectedAmount === item.value ? ' is-active' : ''}`}
                  onClick={() => applyAmount(item.value)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <details className="flat-well">
              <summary style={{ cursor: 'pointer', fontSize: '12.5px', fontWeight: 600, color: 'var(--ink-secondary)' }}>
                Tuỳ chọn thêm: Khách hàng, thời hạn ({expiresMinutes ? `${expiresMinutes} phút` : 'không giới hạn'}) &amp; mã đơn ({orderCode})
              </summary>
              <div className="form-grid-3" style={{ marginTop: 12 }}>
                <label className="field">
                  <span className="field-label">Tên khách hàng</span>
                  <input
                    className="input"
                    placeholder="VD: Anh Minh - Zalo"
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                  />
                </label>

                <label className="field">
                  <span className="field-label">Thời hạn thanh toán</span>
                  <select className="select" value={expiresMinutes} onChange={(e) => setExpiresMinutes(e.target.value)}>
                    <option value="15">15 phút</option>
                    <option value="60">1 giờ</option>
                    <option value="1440">24 giờ</option>
                    <option value="">Không giới hạn</option>
                  </select>
                </label>

                <div className="field">
                  <span className="field-label">Mã đơn đối soát</span>
                  <div className="copy-row">
                    <input
                      className="input mono"
                      value={orderCode}
                      onChange={(e) => setOrderCode(e.target.value.toUpperCase())}
                      required
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      title="Tạo mã đơn ngẫu nhiên"
                      aria-label="Tạo mã đơn ngẫu nhiên"
                      onClick={() => setOrderCode(newOrderCode())}
                    >
                      <Sparkles size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            </details>

            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={creating || accountError || !selectedAccount || !title.trim() || !orderCode.trim()}
              >
                <Plus size={15} aria-hidden="true" />
                <span>{creating ? 'Đang tạo...' : 'Tạo Link thanh toán'}</span>
              </button>
              <button type="button" className="btn" disabled={creating} onClick={() => fillDraft()}>Xoá bản nháp</button>
            </div>
          </form>
        </section>
      </div>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Danh sách Link thanh toán{!loading && !listError && ` (${links.length})`}</h2>
          </div>
          <div className="chip-group">
            {(
              [
                ['', 'Tất cả'],
                ['pending', 'Chờ thanh toán'],
                ['underpaid', 'Thiếu tiền'],
                ['paid', 'Đã đủ'],
                ['overpaid', 'Thừa tiền'],
                ['expired', 'Hết hạn'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val || 'all'}
                type="button"
                className={`filter-chip${statusFilter === val ? ' is-active' : ''}`}
                onClick={() => setStatusFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="table-wrap payment-links-list">
          {loading ? (
            <div className="skeleton load-placeholder" role="status" aria-label="Đang tải danh sách link" />
          ) : listError ? (
            <p className="panel-body" role="alert">{listError}</p>
          ) : links.length === 0 ? (
            <div className="empty-state">
              <div className="empty-state-icon" aria-hidden="true">
                <Link2 size={20} />
              </div>
              <h3>{statusFilter ? 'Không có link khớp bộ lọc' : 'Chưa có Link thanh toán nào'}</h3>
              <p>Tạo link ở biểu mẫu phía trên để gửi cho khách và theo dõi đối soát tự động.</p>
            </div>
          ) : (
            <table className="data-table payment-link-table">
              <thead>
                <tr>
                  <th>Đơn hàng</th>
                  <th>Tài khoản</th>
                  <th>Cần thu / Đã nhận</th>
                  <th>Trạng thái</th>
                  <th>Link gửi khách</th>
                  <th className="align-right">Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {links.map((lk) => {
                  const payUrl = `${origin}/pay/${lk.slug}`;
                  const dt = formatShortDateTime(lk.created_at);
                  const diff = lk.expected_amount > 0 ? lk.paid_amount - lk.expected_amount : 0;
                  return (
                    <tr key={lk.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{lk.title}</div>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, flexWrap: 'wrap' }}>
                          <CopyChip value={lk.order_code} label="mã đơn" />
                          {lk.customer_name && (
                            <span style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>{lk.customer_name}</span>
                          )}
                          <span className="mono" style={{ fontSize: '11.5px', color: 'var(--ink-muted)' }}>
                            {dt.date} {dt.time}
                          </span>
                        </div>
                      </td>
                      <td>
                        <BankBadge code={lk.bank_code} name={lk.bank_name} />
                        <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)', marginTop: 3 }}>
                          {lk.account_number}
                        </div>
                      </td>
                      <td className="mono">
                        <div>
                          Cần: <strong>{lk.expected_amount > 0 ? formatVND(lk.expected_amount) : 'Tuỳ ý'}</strong>
                        </div>
                        <div className={lk.paid_amount > 0 ? 'amount-credit' : ''} style={{ fontSize: '12.5px' }}>
                          Đã nhận: {formatVND(lk.paid_amount)}
                          {lk.status === 'underpaid' && ` (Thiếu ${formatVND(Math.abs(diff))})`}
                          {lk.status === 'overpaid' && ` (Dư ${formatVND(diff)})`}
                        </div>
                      </td>
                      <td>
                        <StatusBadge status={lk.status} pendingLabel="Chờ thanh toán" />
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          {lk.status === 'expired' || lk.status === 'cancelled' ? (
                            <button type="button" className="btn btn-sm" disabled={!accounts?.length || accountError} onClick={() => fillDraft(lk)}>
                              Tạo lại link
                            </button>
                          ) : (
                            <>
                              <CopyButton value={payUrl} label="link thanh toán" text="Chép Link" size="sm" />
                              <a
                                href={`/pay/${lk.slug}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="btn btn-sm"
                              >
                                <ExternalLink size={13} aria-hidden="true" />
                                <span>Mở</span>
                              </a>
                            </>
                          )}
                          {(lk.status === 'pending' || lk.status === 'underpaid') && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              onClick={() => void handleShareZalo(lk)}
                            >
                              <Send size={13} aria-hidden="true" />
                              <span>Gửi Zalo</span>
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="align-right">
                        <div style={{ display: 'inline-flex', gap: 6 }}>
                          {(lk.status === 'pending' || lk.status === 'underpaid') && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => void handleCancel(lk.id)}
                              title="Huỷ link"
                            >
                              <XCircle size={13} aria-hidden="true" />
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={() => void handleDelete(lk.id)}
                            title="Xoá"
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
