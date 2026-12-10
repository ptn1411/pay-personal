import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Bug,
  CheckSquare,
  Inbox,
  Mail,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  FlaskConical,
  Trash2,
  Webhook,
} from 'lucide-react';
import type { StoredMail } from '../../shared/mail';
import type { InboundEventRecord } from '../../shared/types';
import { api } from '../api';
import { CopyButton, CopyChip, useToast } from '../components/Toast';
import { openBugReport } from '../error-tracker';
import { formatShortDateTime, isTrustedGoogleConfirmUrl, StatusBadge } from './DashboardView';

function snippet(ev: InboundEventRecord): string {
  let raw = (ev.preview || '').trim();
  const subject = (ev.subject || '').trim();
  if (subject && raw.startsWith(`[${subject}]`)) {
    raw = raw.slice(subject.length + 2).trim();
  }
  raw = raw.replace(/^\[[^\]]{0,180}\]\s*/, '').trim();
  return raw || subject || 'Không có đoạn xem trước';
}

function matchesQuery(ev: InboundEventRecord, query: string): boolean {
  if (!query) return true;
  const haystack = [ev.sender, ev.recipient, ev.subject, ev.preview, ev.error_message, ev.channel]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(query);
}

function channelLabel(channel: string): string {
  return channel === 'email' ? 'Email' : 'Webhook';
}

export function MailboxView({
  refreshTrigger = 0,
  selectedId,
  onSelectMail,
  onInspectTransaction,
  onNavigate,
}: {
  refreshTrigger?: number;
  selectedId: number | null;
  onSelectMail: (id: number | null) => void;
  onInspectTransaction: (id: number) => void;
  onNavigate: (tab: string) => void;
}) {
  const { notify } = useToast();
  const [box, setBox] = useState<'inbox' | 'spam'>('inbox');
  const [events, setEvents] = useState<InboundEventRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [channelFilter, setChannelFilter] = useState('');
  const [status, setStatus] = useState('');
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [deleting, setDeleting] = useState(false);
  const [reparsing, setReparsing] = useState(false);
  const [bulkReparsing, setBulkReparsing] = useState(false);
  const [deleteDialog, setDeleteDialog] = useState<{
    mode: 'one' | 'selected' | 'spam' | 'filtered';
    id?: number;
    title: string;
    hasLinkedTx: boolean;
  } | null>(null);
  const [alsoDeleteTx, setAlsoDeleteTx] = useState(false);

  const [detail, setDetail] = useState<InboundEventRecord | null>(null);
  const [mail, setMail] = useState<StoredMail | null>(null);
  const [webhookPayload, setWebhookPayload] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const loadMailbox = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listInboundEvents({
        box,
        channel: channelFilter || undefined,
        status: status || undefined,
        view: 'summary',
        limit: 150,
      });
      setEvents(res.data);
      setSelectedIds((prev) => prev.filter((id) => res.data.some((ev) => ev.id === id)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không tải được hộp thư đến');
    } finally {
      setLoading(false);
    }
  }, [box, channelFilter, status]);

  useEffect(() => {
    void loadMailbox();
  }, [loadMailbox, refreshTrigger]);

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null);
      setMail(null);
      setWebhookPayload(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    void api
      .getInboundEvent(selectedId)
      .then((res) => {
        if (cancelled) return;
        setDetail(res.data);
        setMail(res.mail);
        setWebhookPayload(res.webhook_payload ?? null);
      })
      .catch((err) => {
        if (cancelled) return;
        setDetail(null);
        setMail(null);
        setWebhookPayload(null);
        setDetailError(err instanceof Error ? err.message : 'Không đọc được nội dung tin này');
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const switchBox = (nextBox: 'inbox' | 'spam') => {
    if (nextBox === box) return;
    setBox(nextBox);
    setStatus('');
    setSelectedIds([]);
    onSelectMail(null);
  };

  const normalizedQuery = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      events.filter(
        (ev) =>
          (!channelFilter || ev.channel === channelFilter) &&
          (!status || ev.status === status) &&
          matchesQuery(ev, normalizedQuery),
      ),
    [events, channelFilter, status, normalizedQuery],
  );

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const allVisibleSelected = visible.length > 0 && visible.every((ev) => selectedIds.includes(ev.id));

  const toggleSelectAllVisible = () => {
    if (allVisibleSelected) {
      const visibleSet = new Set(visible.map((ev) => ev.id));
      setSelectedIds((prev) => prev.filter((id) => !visibleSet.has(id)));
    } else {
      const next = new Set(selectedIds);
      visible.forEach((ev) => next.add(ev.id));
      setSelectedIds(Array.from(next));
    }
  };

  const openDeleteOneDialog = (ev: InboundEventRecord) => {
    setAlsoDeleteTx(false);
    setDeleteDialog({
      mode: 'one',
      id: ev.id,
      title: `Xóa tin #${ev.id} khỏi ${box === 'spam' ? 'hộp thư Spam' : 'hộp thư đến'}?`,
      hasLinkedTx: Boolean(ev.transaction_id),
    });
  };

  const openDeleteSelectedDialog = () => {
    if (selectedIds.length === 0) return;
    const hasLinkedTx = events.some((ev) => selectedIds.includes(ev.id) && Boolean(ev.transaction_id));
    setAlsoDeleteTx(false);
    setDeleteDialog({
      mode: 'selected',
      title: `Xóa ${selectedIds.length} tin đã chọn khỏi ${box === 'spam' ? 'hộp thư Spam' : 'hộp thư đến'}?`,
      hasLinkedTx,
    });
  };

  const openDeleteFilterDialog = (mode: 'spam' | 'filtered') => {
    const hasLinkedTx =
      mode !== 'spam' && events.some((ev) => Boolean(ev.transaction_id));
    setAlsoDeleteTx(false);
    setDeleteDialog({
      mode,
      title:
        mode === 'spam'
          ? 'Dọn sạch toàn bộ tin trong hộp thư Spam / Bỏ qua?'
          : channelFilter || status
            ? 'Xóa toàn bộ tin đang khớp bộ lọc hiện tại?'
            : 'Xóa toàn bộ tin trong hộp thư chính?',
      hasLinkedTx,
    });
  };

  const confirmDelete = async () => {
    if (!deleteDialog) return;
    setDeleting(true);
    try {
      if (deleteDialog.mode === 'one' && deleteDialog.id) {
        const res = await api.deleteInboundEvent(deleteDialog.id, alsoDeleteTx);
        setEvents((prev) => prev.filter((ev) => ev.id !== deleteDialog.id));
        setSelectedIds((prev) => prev.filter((x) => x !== deleteDialog.id));
        if (selectedId === deleteDialog.id) onSelectMail(null);
        notify(
          res.deleted_transactions
            ? `Đã xóa tin và ${res.deleted_transactions} giao dịch liên kết`
            : 'Đã xóa tin khỏi hộp thư',
        );
      } else if (deleteDialog.mode === 'selected') {
        const res = await api.bulkDeleteInboundEvents({
          ids: selectedIds,
          delete_transaction: alsoDeleteTx,
        });
        const deletedSet = new Set(selectedIds);
        setEvents((prev) => prev.filter((ev) => !deletedSet.has(ev.id)));
        if (selectedId !== null && deletedSet.has(selectedId)) onSelectMail(null);
        setSelectedIds([]);
        notify(
          res.deleted_transactions
            ? `Đã xóa ${res.deleted} tin và ${res.deleted_transactions} giao dịch liên kết`
            : `Đã xóa ${res.deleted} tin khỏi hộp thư`,
        );
      } else {
        const payload =
          deleteDialog.mode === 'spam'
            ? { channel: channelFilter || undefined, status: 'skipped', delete_transaction: false }
            : channelFilter || status
              ? { channel: channelFilter || undefined, status: status || undefined, delete_transaction: alsoDeleteTx }
              : { all: true, delete_transaction: alsoDeleteTx };
        const res = await api.bulkDeleteInboundEvents(payload);
        onSelectMail(null);
        setSelectedIds([]);
        await loadMailbox();
        notify(
          res.deleted_transactions
            ? `Đã xóa ${res.deleted} tin và ${res.deleted_transactions} giao dịch liên kết`
            : `Đã xóa ${res.deleted} tin khỏi hộp thư`,
        );
      }
      setDeleteDialog(null);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xóa hộp tin đến thất bại', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const handleReparseAi = async (id: number) => {
    setReparsing(true);
    try {
      const res = await api.reparseInboundEvent(id);
      notify(res.message, res.ok ? 'ok' : 'info');
      await loadMailbox();
      const refreshed = await api.getInboundEvent(id);
      setDetail(refreshed.data);
      setMail(refreshed.mail);
      setWebhookPayload(refreshed.webhook_payload ?? null);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không phân tích lại được tin này', 'error');
    } finally {
      setReparsing(false);
    }
  };

  const handleBulkReparseAi = async () => {
    if (selectedIds.length === 0) return;
    if (selectedIds.length > 30) {
      notify('Mỗi lần chỉ phân tích hàng loạt tối đa 30 tin để tránh quá tải.', 'info');
    }
    setBulkReparsing(true);
    try {
      const res = await api.bulkReparseInboundEvents(selectedIds.slice(0, 30));
      notify(
        `Đã phân tích ${res.total} tin: ${res.processed} ghi sổ, ${res.duplicate} trùng lặp, ${res.skipped} bỏ qua/spam${res.failed ? `, ${res.failed} lỗi` : ''}`,
        res.processed > 0 ? 'ok' : 'info',
      );
      setSelectedIds([]);
      await loadMailbox();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Phân tích hàng loạt thất bại', 'error');
    } finally {
      setBulkReparsing(false);
    }
  };

  const handleMarkSpam = async (id: number) => {
    try {
      await api.markInboundEventSpam(id);
      notify('Đã chuyển tin sang hộp thư Spam');
      onSelectMail(null);
      await loadMailbox();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không chuyển được sang Spam', 'error');
    }
  };

  const isEmail = detail?.channel === 'email';
  const bodyText = isEmail
    ? mail?.text?.trim() || detail?.preview?.trim() || ''
    : webhookPayload?.trim() || detail?.payload_json?.trim() || detail?.preview?.trim() || '';
  const subject = mail?.subject || detail?.subject || (isEmail ? '(Không có tiêu đề)' : 'Thông báo từ Webhook');
  const from = mail?.from || detail?.sender || '—';
  const to = mail?.to || detail?.recipient || '—';
  const received = detail ? formatShortDateTime(detail.received_at) : null;
  const legacyPreviewOnly = Boolean(detail && isEmail && !mail && !detail.has_body);

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Hộp thư & Thông báo đến</h1>
          <p>Quản lý tập trung Email và thông báo Webhook, tách riêng hộp thư Spam để tránh nhầm lẫn với giao dịch thật.</p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" onClick={() => onNavigate('inbound')}>
            <Mail size={15} aria-hidden="true" />
            <span>Cấu hình nguồn nhận</span>
          </button>
        </div>
      </header>

      <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
        <button
          type="button"
          className={`btn ${box === 'inbox' ? 'btn-primary' : ''}`}
          onClick={() => switchBox('inbox')}
        >
          <Inbox size={15} aria-hidden="true" />
          <span>Hộp thư chính</span>
        </button>
        <button
          type="button"
          className={`btn ${box === 'spam' ? 'btn-primary' : ''}`}
          onClick={() => switchBox('spam')}
        >
          <ShieldAlert size={15} aria-hidden="true" />
          <span>Hộp thư Spam / Bỏ qua</span>
        </button>
      </div>

      <section className="panel mail-panel" aria-label="Hộp thư và thông báo gửi vào">
        <div className="mail-toolbar">
          <label className="mail-search">
            <Search size={15} aria-hidden="true" />
            <input
              className="input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Tìm người gửi, tiêu đề, nội dung..."
              aria-label="Tìm trong hộp thư"
            />
          </label>
          <select
            className="select"
            aria-label="Lọc nguồn nhận"
            value={channelFilter}
            onChange={(e) => setChannelFilter(e.target.value)}
          >
            <option value="">Mọi nguồn (Email + Webhook)</option>
            <option value="email">Email ngân hàng</option>
            <option value="webhook">Webhook / Điện thoại</option>
          </select>
          <select
            className="select"
            aria-label="Lọc loại thư đến"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            {box === 'inbox' ? (
              <>
                <option value="">Mọi loại trong Hộp thư chính</option>
                <option value="processed">Giao dịch đã ghi sổ</option>
                <option value="duplicate">Tin trùng lặp</option>
                <option value="forward_confirmation">Thư xác nhận Gmail</option>
              </>
            ) : (
              <>
                <option value="">Mọi loại trong Spam / Bỏ qua</option>
                <option value="skipped">Tin rác / Chưa ghi sổ</option>
                <option value="rejected_spoof">Thư giả mạo bị chặn</option>
              </>
            )}
          </select>
          <button type="button" className="btn btn-sm" onClick={() => void loadMailbox()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Làm mới</span>
          </button>
          <span className="mail-count">{loading ? 'Đang tải' : `${visible.length} tin`}</span>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
            padding: '8px 16px',
            borderBottom: '1px solid var(--border-subtle)',
            background: 'var(--bg-subtle)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={toggleSelectAllVisible}
              disabled={visible.length === 0}
            >
              {allVisibleSelected ? <CheckSquare size={14} aria-hidden="true" /> : <Square size={14} aria-hidden="true" />}
              <span>{allVisibleSelected ? 'Bỏ chọn' : 'Chọn tất cả'}</span>
            </button>
            {selectedIds.length > 0 ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void handleBulkReparseAi()}
                  disabled={bulkReparsing || deleting}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>
                    {bulkReparsing ? 'Đang phân tích AI...' : `Phân tích AI đã chọn (${selectedIds.length})`}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={openDeleteSelectedDialog}
                  disabled={deleting || bulkReparsing}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  <span>Xóa đã chọn ({selectedIds.length})</span>
                </button>
              </>
            ) : null}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {box === 'spam' ? (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => openDeleteFilterDialog('spam')}
                disabled={deleting || !events.length}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>Dọn sạch Spam</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => openDeleteFilterDialog('filtered')}
                disabled={deleting || !events.length}
              >
                <Trash2 size={13} aria-hidden="true" />
                <span>{channelFilter || status ? 'Xóa theo bộ lọc' : 'Xóa hộp thư chính'}</span>
              </button>
            )}
          </div>
        </div>

        {loading && !events.length ? (
          <div className="mail-loading" aria-busy="true" aria-live="polite">
            <div className="skeleton" style={{ height: 64 }} />
            <div className="skeleton" style={{ height: 64 }} />
            <div className="skeleton" style={{ height: 64 }} />
            <div className="skeleton" style={{ height: 64 }} />
          </div>
        ) : error ? (
          <div className="empty-state">
            <div className="empty-state-icon" aria-hidden="true">
              <Mail size={20} />
            </div>
            <h3>Không tải được hộp thư đến</h3>
            <p>{error}</p>
            <button type="button" className="btn" onClick={() => void loadMailbox()}>
              Thử lại
            </button>
          </div>
        ) : !events.length ? (
          <div className="empty-state">
            <div className="empty-state-icon" aria-hidden="true">
              {box === 'spam' ? <ShieldAlert size={20} /> : <Mail size={20} />}
            </div>
            <h3>{box === 'spam' ? 'Hộp thư Spam đang trống' : 'Chưa có email hoặc thông báo nào'}</h3>
            <p>
              {box === 'spam'
                ? 'Các tin quảng cáo, OTP, thông báo không phải giao dịch hoặc giao dịch đã xóa sẽ nằm riêng ở đây.'
                : 'Khi ngân hàng gửi Email hoặc điện thoại đẩy Webhook vào hệ thống, giao dịch hợp lệ sẽ xuất hiện tại đây.'}
            </p>
            {box === 'inbox' ? (
              <button type="button" className="btn btn-primary" onClick={() => onNavigate('inbound')}>
                Mở cấu hình nhận tin
              </button>
            ) : null}
          </div>
        ) : (
          <div className={`mail-shell${selectedId !== null ? ' is-reading' : ''}`}>
            <div className="mail-list" role="list" aria-label="Danh sách tin đến">
              {visible.length > 0 ? (
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '9px 14px',
                    borderBottom: '1px solid var(--border-subtle)',
                    background: 'var(--bg-subtle, #f8fafc)',
                    fontSize: '12.5px',
                    fontWeight: 500,
                    cursor: 'pointer',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      aria-label="Chọn tất cả tin hiển thị"
                      onChange={toggleSelectAllVisible}
                    />
                    <span>Chọn tất cả ({visible.length})</span>
                  </span>
                  {selectedIds.length > 0 ? (
                    <span className="mono" style={{ fontSize: '12px', color: 'var(--brand-ink)' }}>
                      Đã chọn {selectedIds.length}/{visible.length}
                    </span>
                  ) : null}
                </label>
              ) : null}
              {visible.length === 0 ? (
                <div className="empty-state" style={{ padding: '28px 16px' }}>
                  <h3>Không có tin nào khớp bộ lọc</h3>
                  <p>Thử từ khóa khác hoặc chọn lại nguồn / loại thư.</p>
                </div>
              ) : (
                visible.map((ev) => {
                  const dt = formatShortDateTime(ev.received_at);
                  const active = ev.id === selectedId;
                  const checked = selectedIds.includes(ev.id);
                  return (
                    <div
                      key={ev.id}
                      className={`mail-item${active ? ' is-active' : ''}`}
                      style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={`Chọn tin #${ev.id}`}
                        onChange={() => toggleSelect(ev.id)}
                        style={{ marginTop: 4, cursor: 'pointer', flexShrink: 0 }}
                      />
                      <button
                        type="button"
                        onClick={() => onSelectMail(ev.id)}
                        style={{
                          all: 'unset',
                          cursor: 'pointer',
                          flex: 1,
                          minWidth: 0,
                          display: 'block',
                        }}
                        aria-current={active ? 'true' : undefined}
                      >
                        <div className="mail-item-top">
                          <strong>{ev.sender || 'Nguồn không rõ'}</strong>
                          <time dateTime={ev.received_at}>
                            {dt.date} {dt.time}
                          </time>
                        </div>
                        <div className="mail-item-subject">{ev.subject || snippet(ev)}</div>
                        <div className="mail-item-snippet">{snippet(ev)}</div>
                        <div className="mail-item-meta">
                          <span className={ev.channel === 'email' ? 'badge badge-brand' : 'badge badge-neutral'}>
                            {channelLabel(ev.channel)}
                          </span>
                          <StatusBadge status={ev.status} pendingLabel="Đang xử lý" />
                          {ev.transaction_id ? (
                            <span className="badge badge-success mono">GD #{ev.transaction_id}</span>
                          ) : null}
                        </div>
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <article className="mail-reader" aria-live="polite">
              {selectedId === null ? (
                <div className="empty-state">
                  <div className="empty-state-icon" aria-hidden="true">
                    {box === 'spam' ? <ShieldAlert size={20} /> : <Mail size={20} />}
                  </div>
                  <h3>Chọn một tin để xem chi tiết</h3>
                  <p>Nội dung gốc của Email hoặc payload Webhook sẽ hiển thị tại đây.</p>
                </div>
              ) : detailLoading && !detail ? (
                <div className="mail-loading" aria-busy="true">
                  <div className="skeleton" style={{ height: 28, width: '70%' }} />
                  <div className="skeleton" style={{ height: 16, width: '46%' }} />
                  <div className="skeleton" style={{ height: 180 }} />
                </div>
              ) : detailError ? (
                <div className="empty-state">
                  <h3>Không đọc được tin</h3>
                  <p>{detailError}</p>
                  <button type="button" className="btn" onClick={() => onSelectMail(null)}>
                    Quay lại danh sách
                  </button>
                </div>
              ) : detail ? (
                <>
                  <div className="mail-reader-head">
                    <button type="button" className="btn btn-sm mail-back" onClick={() => onSelectMail(null)}>
                      <ArrowLeft size={14} aria-hidden="true" />
                      <span>Danh sách tin</span>
                    </button>
                    <h2>{subject}</h2>
                    <div className="mail-reader-people">
                      <div>
                        <span>Nguồn</span>
                        <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          {isEmail ? <Mail size={13} /> : <Webhook size={13} />}
                          {channelLabel(detail.channel)}
                        </strong>
                      </div>
                      <div>
                        <span>Từ</span>
                        <strong>{from}</strong>
                      </div>
                      <div>
                        <span>Đến</span>
                        <strong>{to}</strong>
                      </div>
                      <div>
                        <span>Nhận lúc</span>
                        <strong>{received ? `${received.date} ${received.time}` : '—'}</strong>
                      </div>
                    </div>
                    <div className="mail-item-meta">
                      <StatusBadge status={detail.status} pendingLabel="Đang xử lý" />
                      {detail.transaction_id ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onInspectTransaction(detail.transaction_id as number)}
                        >
                          Xem giao dịch #{detail.transaction_id}
                        </button>
                      ) : detail.status === 'skipped' || detail.status === 'pending' ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={() => void handleReparseAi(detail.id)}
                            disabled={reparsing}
                          >
                            <Sparkles size={13} aria-hidden="true" />
                            <span>{reparsing ? 'Đang phân tích AI...' : 'Phân tích lại bằng AI'}</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              try {
                                sessionStorage.setItem(
                                  'pay_parser_handoff',
                                  JSON.stringify({
                                    text: bodyText || detail.preview || '',
                                    sender: from && from !== '—' ? from : detail.sender || '',
                                    source: isEmail ? 'email' : 'android_notification',
                                  }),
                                );
                              } catch {
                                // ignore storage errors
                              }
                              onNavigate('parser');
                            }}
                          >
                            <FlaskConical size={13} aria-hidden="true" />
                            <span>Thử / Tạo luật Parser</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              openBugReport({
                                category: 'parser_mismatch',
                                title: `Không tách được email ngân hàng từ ${from}`,
                                sourceChannel: 'email',
                                sender: from,
                                sampleText: `Subject: ${subject}\n\n${bodyText}`,
                                parsedSummary: detail.error_message || `status=${detail.status}`,
                              })
                            }
                          >
                            <Bug size={13} aria-hidden="true" />
                            <span>Báo mẫu tin lỗi</span>
                          </button>
                        </>
                      ) : null}
                      {box === 'inbox' && !detail.transaction_id && detail.status !== 'skipped' ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => void handleMarkSpam(detail.id)}
                        >
                          <ShieldAlert size={13} aria-hidden="true" />
                          <span>Chuyển sang Spam</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => openDeleteOneDialog(detail)}
                        disabled={deleting}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                        <span>Xóa tin này</span>
                      </button>
                    </div>
                    {detail.error_message ? <p className="mail-error">{detail.error_message}</p> : null}
                    {mail?.confirmation_code || mail?.requested_by ? (
                      <div className="notice notice-warning mail-confirm">
                        <div>
                          Cần xác nhận chuyển tiếp Gmail
                          {mail.requested_by ? ` từ ${mail.requested_by}` : ''}.
                        </div>
                        {mail.confirmation_code ? (
                          <div className="mail-confirm-row">
                            <span>Mã xác nhận</span>
                            <CopyChip value={mail.confirmation_code} label="mã xác nhận Gmail" />
                          </div>
                        ) : null}
                        {isTrustedGoogleConfirmUrl(mail.confirmation_link || undefined) ? (
                          <a href={mail.confirmation_link || undefined} target="_blank" rel="noopener noreferrer">
                            Mở liên kết xác nhận Google
                          </a>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="mail-reader-body">
                    {legacyPreviewOnly ? (
                      <p className="mail-note">Thư này được lưu trước khi có hộp thư, chỉ còn đoạn xem trước.</p>
                    ) : null}
                    {bodyText ? (
                      <pre className="mail-body">{bodyText}</pre>
                    ) : (
                      <p className="mail-note">Tin này không có nội dung văn bản.</p>
                    )}
                    {mail?.text_truncated ? (
                      <p className="mail-note">Nội dung dài đã được cắt bớt khi lưu để vừa cơ sở dữ liệu.</p>
                    ) : null}
                  </div>
                  {bodyText ? (
                    <div className="mail-reader-foot">
                      <CopyButton value={bodyText} label="nội dung" text="Chép nội dung" size="sm" />
                    </div>
                  ) : null}
                </>
              ) : null}
            </article>
          </div>
        )}
      </section>

      {deleteDialog ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="mailbox-delete-title"
          onClick={() => !deleting && setDeleteDialog(null)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1200,
            background: 'rgba(15, 23, 42, 0.55)',
            backdropFilter: 'blur(3px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: 440,
              background: 'var(--bg-surface, #ffffff)',
              color: 'var(--ink-primary, #0f172a)',
              borderRadius: 14,
              border: '1px solid var(--border-subtle, #e2e8f0)',
              boxShadow: '0 20px 50px rgba(15, 23, 42, 0.28)',
              padding: 20,
            }}
          >
            <h3 id="mailbox-delete-title" style={{ marginTop: 0 }}>{deleteDialog.title}</h3>
            <p style={{ color: 'var(--ink-secondary)', fontSize: '13.5px', lineHeight: 1.5 }}>
              Thao tác này sẽ xóa vĩnh viễn các bản ghi đã chọn khỏi hộp thư.
            </p>
            {deleteDialog.hasLinkedTx ? (
              <label
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border-subtle)',
                  background: 'var(--bg-subtle)',
                  cursor: 'pointer',
                  fontSize: '13.5px',
                  marginBottom: 14,
                }}
              >
                <input
                  type="checkbox"
                  checked={alsoDeleteTx}
                  onChange={(e) => setAlsoDeleteTx(e.target.checked)}
                  style={{ marginTop: 2 }}
                />
                <span>
                  <strong>Xóa luôn giao dịch đã ghi sổ liên kết</strong>
                  <br />
                  <span style={{ color: 'var(--ink-muted)', fontSize: '12px' }}>
                    Nếu bỏ chọn, các giao dịch trong Sổ GD vẫn được giữ nguyên.
                  </span>
                </span>
              </label>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
              <button
                type="button"
                className="btn"
                onClick={() => setDeleteDialog(null)}
                disabled={deleting}
              >
                Hủy
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void confirmDelete()}
                disabled={deleting}
              >
                <Trash2 size={14} aria-hidden="true" />
                <span>{deleting ? 'Đang xóa...' : 'Xác nhận xóa'}</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
