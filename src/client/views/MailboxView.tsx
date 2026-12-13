import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { DEFAULT_AUTHORIZED_EMAIL_SENDERS } from '../../shared/banks';
import { mailPreview, type StoredMail } from '../../shared/mail';
import type { InboundEventRecord } from '../../shared/types';
import { api } from '../api';
import { CopyButton, CopyChip, useToast } from '../components/Toast';
import { openBugReport } from '../error-tracker';
import { formatShortDateTime, isTrustedGoogleConfirmUrl, StatusBadge } from './DashboardView';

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
  const [category, setCategory] = useState('all');
  const [page, setPage] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const [detailVersion, setDetailVersion] = useState(0);
  const sequence = useRef(0);
  const pageSize = 50;
  const [status, setStatus] = useState('');
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [deleting, setDeleting] = useState(false);
  const [reparsing, setReparsing] = useState(false);
  const [bulkReparsing, setBulkReparsing] = useState(false);
  const [progress, setProgress] = useState(0);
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
    const seq = ++sequence.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.listInboundEvents({
        box,
        channel: channelFilter || undefined,
        status: status || undefined,
        view: 'summary',
        q: query.trim() || undefined,
        limit: pageSize + 1,
        offset: pageSize * page,
      });
      if (seq !== sequence.current) return;
      if (page && !res.data.length) {
        setPage(p => Math.max(0, p - 1));
        return;
      }
      setHasNext(res.data.length > pageSize);
      setEvents(res.data.slice(0, pageSize));
      setSelectedIds(prev => prev.filter(id => res.data.slice(0, pageSize).some(ev => ev.id === id && ev.status !== 'pending')));
    } catch (err) {
      if (seq !== sequence.current) return;
      setError(err instanceof Error ? err.message : 'Không tải được hộp thư đến');
    } finally {
      if (seq === sequence.current) setLoading(false);
    }
  }, [box, channelFilter, status, page, query]);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadMailbox(), query ? 250 : 0);
    return () => {
      window.clearTimeout(timer);
      sequence.current++;
    };
  }, [loadMailbox, refreshTrigger, query, detailVersion]);

  const resetList = () => {
    setPage(0);
    setSelectedIds([]);
    setEvents([]);
    setLoading(true);
    if (selectedId !== null) onSelectMail(null);
  };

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
        const nextBox = ['skipped', 'rejected_spoof'].includes(res.data.status) ? 'spam' : 'inbox';
        if (nextBox !== box) {
          setStatus('');
          setPage(0);
          setSelectedIds([]);
          setBox(nextBox);
        }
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
  }, [selectedId, detailVersion, refreshTrigger]);

  const switchBox = (nextBox: 'inbox' | 'spam') => {
    if (nextBox === box) return;
    setBox(nextBox);
    setStatus('');
    setCategory('all');
    resetList();
  };

  const visible = useMemo(() => events.filter(ev => {
    const sender = (ev.sender?.match(/<([^>]+)>/)?.[1] || ev.sender || '').trim().toLowerCase();
    const bankMail = !!ev.transaction_id || ev.status === 'processed' || ev.status === 'duplicate'
      || DEFAULT_AUTHORIZED_EMAIL_SENDERS.includes(sender);
    return category === 'all' || (category === 'bank') === bankMail;
  }), [events, category]);
  const selectable = visible.filter(ev => ev.status !== 'pending');
  const reparseIds = visible.filter(ev => selectedIds.includes(ev.id) &&
    ev.status === 'skipped' && !ev.transaction_id).map(ev => ev.id);
  const filtered = !!(channelFilter || status || query.trim());

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const allVisibleSelected = selectable.length > 0 && selectable.every((ev) => selectedIds.includes(ev.id));

  const toggleSelectAllVisible = () => {
    if (allVisibleSelected) {
      const visibleSet = new Set(visible.map((ev) => ev.id));
      setSelectedIds((prev) => prev.filter((id) => !visibleSet.has(id)));
    } else {
      const next = new Set(selectedIds);
      selectable.forEach((ev) => next.add(ev.id));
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

  const openDeleteFilterDialog = () => {
    setAlsoDeleteTx(false);
    const name = box === 'spam' ? 'Spam' : 'hộp thư chính';
    setDeleteDialog({
      mode: box === 'spam' ? 'spam' : 'filtered',
      title: filtered ? `Xóa mọi tin khớp bộ lọc trong ${name} trên tất cả các trang?` : `Xóa mọi tin trong ${name}?`,
      hasLinkedTx: box === 'inbox' && events.some(ev => Boolean(ev.transaction_id)),
    });
  };

  const confirmDelete = async () => {
    if (!deleteDialog) return;
    setDeleting(true);
    try {
      const result = deleteDialog.mode === 'one' && deleteDialog.id
        ? await api.deleteInboundEvent(deleteDialog.id, alsoDeleteTx).then(r => ({ ...r, deleted: 1 }))
        : await api.bulkDeleteInboundEvents({
            ...(deleteDialog.mode === 'selected' ? { ids: selectedIds } : {
              all: true, box, channel: channelFilter || undefined, status: status || undefined, q: query.trim() || undefined,
            }),
            delete_transaction: alsoDeleteTx,
          });
      notify(`Đã xóa ${result.deleted} tin${result.deleted_transactions ? ` và ${result.deleted_transactions} giao dịch` : ''}.`);
      setDeleteDialog(null);
      setSelectedIds([]);
      onSelectMail(null);
      await loadMailbox();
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
      setDetailVersion(n => n + 1);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không phân tích lại được tin này', 'error');
    } finally {
      setReparsing(false);
    }
  };

  const handleBulkReparseAi = async () => {
    if (!reparseIds.length) return;
    if (reparseIds.length > 30) {
      notify('Mỗi lần chỉ phân tích hàng loạt tối đa 30 tin để tránh quá tải.', 'info');
      return;
    }
    setBulkReparsing(true);
    setProgress(0);
    try {
      // Each successful reparse can trigger D1, notifications and webhooks.
      // Give each one its own Worker request budget.
      const res = { total: 0, processed: 0, duplicate: 0, skipped: 0, failed: 0, already_linked: 0 };
      for (const id of reparseIds) {
        const next = await api.bulkReparseInboundEvents([id]);
        for (const key of Object.keys(res) as (keyof typeof res)[]) res[key] += next[key];
        setProgress(res.total);
      }
      notify(
        `Đã phân tích ${res.total} tin: ${res.processed} ghi sổ, ${res.duplicate} trùng lặp, ${res.skipped} bỏ qua, ${res.already_linked} đã liên kết${res.failed ? `, ${res.failed} lỗi` : ''}`,
        res.processed > 0 ? 'ok' : 'info',
      );
      setSelectedIds([]);
      onSelectMail(null);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Phân tích hàng loạt thất bại', 'error');
    } finally {
      setBulkReparsing(false);
      setDetailVersion(n => n + 1);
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
          <h1>Hộp thư đến</h1>
          <p>Xem email và webhook. Kiểm tra các tin chưa ghi sổ trong mục Spam / Bỏ qua.</p>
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
          aria-pressed={box === 'inbox'}
          onClick={() => switchBox('inbox')}
        >
          <Inbox size={15} aria-hidden="true" />
          <span>Hộp thư chính</span>
        </button>
        <button
          type="button"
          className={`btn ${box === 'spam' ? 'btn-primary' : ''}`}
          aria-pressed={box === 'spam'}
          onClick={() => switchBox('spam')}
        >
          <ShieldAlert size={15} aria-hidden="true" />
          <span>Hộp thư Spam / Bỏ qua</span>
        </button>
        {box === 'spam' && (
          <p className="mail-note" style={{ flexBasis: '100%', margin: 0 }}>
            Phân tích lại sẽ ghi sổ giao dịch hợp lệ và gửi thông báo theo cấu hình. AI chỉ được dùng khi cần và đã bật.
          </p>
        )}
      </div>

      <section className="panel mail-panel" aria-label="Hộp thư và thông báo gửi vào">
        <div className="mail-toolbar">
          <label className="mail-search">
            <Search size={15} aria-hidden="true" />
            <input
              className="input"
              value={query}
              onChange={(e) => { setQuery(e.target.value); resetList(); }}
              placeholder="Tìm người gửi, tiêu đề, nội dung..."
              aria-label="Tìm trong hộp thư"
            />
          </label>
          <select
            className="select"
            aria-label="Lọc nguồn nhận"
            value={channelFilter}
            onChange={(e) => { setChannelFilter(e.target.value); resetList(); }}
          >
            <option value="">Mọi nguồn (Email + Webhook)</option>
            <option value="email">Email</option>
            <option value="webhook">Webhook / Điện thoại</option>
          </select>
          <select
            className="select"
            aria-label="Lọc loại thư đến"
            value={status}
            onChange={(e) => { setStatus(e.target.value); resetList(); }}
          >
            {box === 'inbox' ? (
              <>
                <option value="">Mọi loại trong Hộp thư chính</option>
                <option value="confirmed">Đã xác nhận</option>
                <option value="pending">Đang xử lý</option>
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
          <select className="select" aria-label="Loại thư trên trang" value={category}
            onChange={e => { setCategory(e.target.value); setSelectedIds([]); }}>
            <option value="all">Tất cả thư</option>
            <option value="bank">Thư ngân hàng</option>
            <option value="other">Thư khác</option>
          </select>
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
              disabled={selectable.length === 0}
            >
              {allVisibleSelected ? <CheckSquare size={14} aria-hidden="true" /> : <Square size={14} aria-hidden="true" />}
              <span>{allVisibleSelected ? 'Bỏ chọn' : 'Chọn tất cả'}</span>
            </button>
            {selectedIds.length > 0 ? (
              <>
                {reparseIds.length > 0 && <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void handleBulkReparseAi()}
                  disabled={bulkReparsing || deleting || reparsing}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>
                    {bulkReparsing ? `Đã phân tích ${progress} tin` : `Phân tích lại (${reparseIds.length})`}
                  </span>
                </button>}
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
            {category === 'all' && (
              <button type="button" className="btn btn-sm btn-danger" onClick={openDeleteFilterDialog}
                disabled={loading || deleting || bulkReparsing || !events.length}>
                <Trash2 size={13} aria-hidden="true" />
                <span>{filtered ? 'Xóa theo bộ lọc' : box === 'spam' ? 'Dọn sạch Spam' : 'Xóa hộp thư chính'}</span>
              </button>
            )}
          </div>
        </div>

        {loading && !events.length && selectedId === null ? (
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
        ) : !events.length && selectedId === null ? (
          <div className="empty-state">
            <div className="empty-state-icon" aria-hidden="true">
              {box === 'spam' ? <ShieldAlert size={20} /> : <Mail size={20} />}
            </div>
            <h3>{filtered ? 'Không có tin khớp bộ lọc' : box === 'spam' ? 'Hộp thư Spam đang trống' : 'Chưa có email hoặc thông báo nào'}</h3>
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
              {page > 0 || hasNext ? (
                <nav className="mail-toolbar" aria-label="Trang hộp thư">
                  <button type="button" className="btn btn-sm" disabled={!page || loading}
                    onClick={() => { resetList(); setPage(page - 1); }}>Trước</button>
                  <span>Trang {page + 1}</span>
                  <button type="button" className="btn btn-sm" disabled={!hasNext || loading}
                    onClick={() => { resetList(); setPage(page + 1); }}>Sau</button>
                </nav>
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
                      style={{ display: 'flex', flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={ev.status === 'pending'}
                        aria-label={`Chọn tin #${ev.id}`}
                        onChange={() => toggleSelect(ev.id)}
                        style={{ marginTop: 4, cursor: 'pointer', flexShrink: 0 }}
                      />
                      <button
                        type="button"
                        onClick={() => onSelectMail(ev.id)}
                        style={{
                          background: 'transparent', border: 0, padding: 0, color: 'inherit', font: 'inherit', textAlign: 'left',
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
                        <div className="mail-item-subject">{ev.subject || mailPreview(ev)}</div>
                        <div className="mail-item-snippet">{mailPreview(ev)}</div>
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
                      ) : detail.status === 'skipped' ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={() => void handleReparseAi(detail.id)}
                            disabled={reparsing || bulkReparsing || deleting}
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
                                    source: isEmail ? 'email' : 'webhook',
                                  }),
                                );
                              } catch {
                                notify('Trình duyệt không cho chuyển nội dung tin.', 'error');
                                return;
                              }
                              onNavigate('parser');
                            }}
                          >
                            <FlaskConical size={13} aria-hidden="true" />
                            <span>Thử quy tắc tách tin</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              openBugReport({
                                category: 'parser_mismatch',
                                title: `Không tách được tin từ ${from}`,
                                sourceChannel: isEmail ? 'email' : 'webhook',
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
                      {box === 'inbox' && !detail.transaction_id && !['pending', 'skipped', 'rejected_spoof'].includes(detail.status) ? (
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
                        disabled={deleting || reparsing || bulkReparsing || detail.status === 'pending'}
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
          onKeyDown={e => { if (e.key === 'Escape' && !deleting) setDeleteDialog(null); }}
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
              Tin sẽ bị xóa vĩnh viễn. Tin đang xử lý được giữ lại.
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
                    Các tin khác cùng liên kết sẽ chuyển sang mục Spam / Bỏ qua. Bỏ chọn để giữ giao dịch.
                  </span>
                </span>
              </label>
            ) : null}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
              <button
                type="button"
                className="btn"
                autoFocus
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
