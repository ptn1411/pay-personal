import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Download,
  RefreshCw,
  RotateCw,
  Trash2,
  X,
  ChevronLeft,
  ChevronRight,
  Search,
  ListFilter,
  SlidersHorizontal,
  Tag,
  Plus,
} from 'lucide-react';
import type { KnownAccountOption, TransactionRecord, TransactionTagRecord } from '../../shared/types';
import { VIETQR_BANKS } from '../../shared/banks';
import { formatVND } from '../../shared/vietqr';
import { api } from '../api';
import { CopyChip, useToast } from '../components/Toast';
import { BankBadge, formatShortDateTime, StatusBadge } from './DashboardView';

interface TransactionsViewProps {
  onInspectTransaction: (id: number) => void;
  refreshTrigger: number;
}

type QuickPeriod = 'all' | 'today' | '7d' | '30d' | 'custom';

function isoDateOffset(daysOffset: number): string {
  const d = new Date(Date.now() + daysOffset * 86400 * 1000 + 7 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

export function TransactionsView({ onInspectTransaction, refreshTrigger }: TransactionsViewProps) {
  const [items, setItems] = useState<TransactionRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);

  const [period, setPeriod] = useState<QuickPeriod>('all');
  const [search, setSearch] = useState('');
  const [bankCode, setBankCode] = useState('');
  const [txType, setTxType] = useState('');
  const [source, setSource] = useState('');
  const [whStatus, setWhStatus] = useState('');
  const [reportVisibility, setReportVisibility] = useState<'' | 'visible' | 'hidden'>('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [tags, setTags] = useState<TransactionTagRecord[]>([]);
  const [selectedTagId, setSelectedTagId] = useState<number | null>(null);
  const [showCreateTag, setShowCreateTag] = useState(false);
  const [newTagName, setNewTagName] = useState('');
  const [newTagColor, setNewTagColor] = useState('#2563eb');
  const [manageTags, setManageTags] = useState(false);
  const [bulkTagId, setBulkTagId] = useState<string>('');

  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [savedAccounts, setSavedAccounts] = useState<KnownAccountOption[]>([]);
  const [showManualModal, setShowManualModal] = useState(false);
  const [manualSaving, setManualSaving] = useState(false);
  const [manualType, setManualType] = useState<'debit' | 'credit'>('debit');
  const [manualAmount, setManualAmount] = useState('');
  const [manualAccountKey, setManualAccountKey] = useState('CASH');
  const [manualCustomBank, setManualCustomBank] = useState('CASH');
  const [manualCustomAcc, setManualCustomAcc] = useState('');
  const [manualDesc, setManualDesc] = useState('');
  const [manualDate, setManualDate] = useState('');
  const [manualExclude, setManualExclude] = useState(false);
  const { notify } = useToast();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listTransactions({
        page,
        limit: 30,
        search: search || undefined,
        bank_code: bankCode || undefined,
        type: txType || undefined,
        source: source || undefined,
        webhook_status: whStatus || undefined,
        date_from: dateFrom || undefined,
        date_to: dateTo || undefined,
        tag_id: selectedTagId || undefined,
        report_visibility: reportVisibility || undefined,
      });
      setItems(res.data);
      setTotal(res.total);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi tải danh sách giao dịch', 'error');
    } finally {
      setLoading(false);
    }
  }, [page, search, bankCode, txType, source, whStatus, dateFrom, dateTo, selectedTagId, reportVisibility, notify]);

  const loadTags = useCallback(async () => {
    try {
      const res = await api.listTransactionTags();
      setTags(res.data);
    } catch {
      // non-fatal
    }
  }, []);

  useEffect(() => {
    void load();
    void loadTags();
    void api
      .listKnownAccounts()
      .then((res) => setSavedAccounts(res.data))
      .catch(() => {});
  }, [load, loadTags, refreshTrigger]);

  const openManualModal = () => {
    const nowVn = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 16);
    const defAcc = savedAccounts.find((a) => a.is_default) || savedAccounts[0];
    setManualType('debit');
    setManualAmount('');
    setManualAccountKey(defAcc ? defAcc.id : 'CASH');
    setManualCustomBank('VCB');
    setManualCustomAcc('');
    setManualDesc('');
    setManualDate(nowVn);
    setManualExclude(false);
    setShowManualModal(true);
  };

  const handleSaveManual = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanAmt = Number(manualAmount.replace(/[^0-9]/g, ''));
    if (!Number.isFinite(cleanAmt) || cleanAmt <= 0) {
      notify('Vui lòng nhập số tiền hợp lệ lớn hơn 0', 'error');
      return;
    }
    let bankCode = 'CASH';
    let bankName: string | undefined = 'Tiền mặt / Ghi tay';
    let accountNumber: string | null = null;
    if (manualAccountKey !== 'CASH' && manualAccountKey !== 'CUSTOM') {
      const acc = savedAccounts.find((a) => a.id === manualAccountKey);
      if (acc) {
        bankCode = acc.bank_code;
        bankName = acc.bank_name;
        accountNumber = acc.account_number;
      }
    } else if (manualAccountKey === 'CUSTOM') {
      bankCode = manualCustomBank.trim().toUpperCase() || 'CASH';
      bankName = undefined;
      accountNumber = manualCustomAcc.trim() || null;
    }
    const txDateIso = manualDate ? `${manualDate}:00+07:00` : undefined;
    setManualSaving(true);
    try {
      await api.createTransaction({
        transaction_type: manualType,
        amount: cleanAmt,
        bank_code: bankCode,
        bank_name: bankName,
        account_number: accountNumber,
        description: manualDesc.trim() || undefined,
        transaction_date: txDateIso,
        exclude_from_report: manualExclude,
      });
      setShowManualModal(false);
      notify('Đã ghi nhận giao dịch thủ công');
      void load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể lưu giao dịch', 'error');
    } finally {
      setManualSaving(false);
    }
  };

  const handleCreateTag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTagName.trim()) return;
    try {
      const res = await api.createTransactionTag({ name: newTagName.trim(), color: newTagColor });
      setNewTagName('');
      setShowCreateTag(false);
      await loadTags();
      notify(`Đã tạo thẻ "${res.data.name}"`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tạo được thẻ', 'error');
    }
  };

  const handleDeleteTag = async (tagId: number, name: string) => {
    if (!window.confirm(`Xóa thẻ "${name}"? (Các giao dịch vẫn giữ nguyên, chỉ gỡ thẻ này)`)) return;
    try {
      await api.deleteTransactionTag(tagId);
      if (selectedTagId === tagId) {
        setSelectedTagId(null);
        setPage(1);
      }
      await Promise.all([loadTags(), load()]);
      notify(`Đã xóa thẻ "${name}"`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xóa thẻ thất bại', 'error');
    }
  };

  const handleBulkAttachTag = async () => {
    const tagId = Number(bulkTagId);
    if (!tagId || selectedIds.length === 0) return;
    setBulkBusy(true);
    try {
      await api.bulkTagTransactions(selectedIds, tagId, 'add');
      setBulkTagId('');
      await Promise.all([loadTags(), load()]);
      notify(`Đã gắn thẻ cho ${selectedIds.length} giao dịch`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Gắn thẻ hàng loạt thất bại', 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const applyPeriod = (next: Exclude<QuickPeriod, 'custom'>) => {
    setPeriod(next);
    setPage(1);
    if (next === 'all') {
      setDateFrom('');
      setDateTo('');
    } else if (next === 'today') {
      const t = isoDateOffset(0);
      setDateFrom(t);
      setDateTo(t);
    } else if (next === '7d') {
      setDateFrom(isoDateOffset(-6));
      setDateTo(isoDateOffset(0));
    } else if (next === '30d') {
      setDateFrom(isoDateOffset(-29));
      setDateTo(isoDateOffset(0));
    }
  };

  const resetFilters = () => {
    setSearch('');
    setBankCode('');
    setTxType('');
    setSource('');
    setWhStatus('');
    setDateFrom('');
    setDateTo('');
    setSelectedTagId(null);
    setReportVisibility('');
    setPeriod('all');
    setPage(1);
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      await api.exportTransactionsCsv({
        search: search || undefined,
        bank_code: bankCode || undefined,
        type: txType || undefined,
        source: source || undefined,
        webhook_status: whStatus || undefined,
        date_from: dateFrom || undefined,
        date_to: dateTo || undefined,
        tag_id: selectedTagId ? String(selectedTagId) : undefined,
        report_visibility: reportVisibility || undefined,
      });
      notify('Đã tải xuống file CSV');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được bảng kê, vui lòng thử lại', 'error');
    } finally {
      setExporting(false);
    }
  };

  const handleBulkRetry = async () => {
    if (!selectedIds.length) return;
    setBulkBusy(true);
    try {
      const results = await Promise.allSettled(selectedIds.map((id) => api.retryTransactionWebhook(id)));
      const teleErr = results
        .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof api.retryTransactionWebhook>>> => r.status === 'fulfilled')
        .map((r) => r.value.telegram)
        .find((t) => t && !t.ok && !t.skipped);
      if (teleErr) {
        notify(`Đã gửi lại webhook, nhưng Telegram lỗi: ${teleErr.description || 'Lỗi không xác định'}`, 'error');
      } else {
        notify(`Đã gửi báo đơn lại cho ${selectedIds.length} giao dịch`);
      }
      setSelectedIds([]);
      setConfirmBulkDelete(false);
      void load();
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkDelete = async () => {
    if (!selectedIds.length) return;
    setBulkBusy(true);
    try {
      await api.bulkDeleteTransactions(selectedIds);
      notify(`Đã xoá ${selectedIds.length} giao dịch`);
      setSelectedIds([]);
      setConfirmBulkDelete(false);
      void load();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xoá giao dịch thất bại', 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const pageSubtotals = useMemo(() => {
    let credit = 0;
    let debit = 0;
    for (const t of items) {
      if (t.transaction_type === 'debit') debit += t.amount;
      else credit += t.amount;
    }
    return { credit, debit };
  }, [items]);

  const advancedFilterCount = [bankCode, source, whStatus, period === 'custom' ? dateFrom || dateTo : ''].filter(
    Boolean,
  ).length;
  const hasFilters = Boolean(search || bankCode || txType || source || whStatus || dateFrom || dateTo);
  const totalPages = Math.max(1, Math.ceil(total / 30));
  const allChecked = items.length > 0 && items.every((t) => selectedIds.includes(t.id));

  const periodChips: Array<{ key: Exclude<QuickPeriod, 'custom'>; label: string }> = [
    { key: 'all', label: 'Mọi lúc' },
    { key: 'today', label: 'Hôm nay' },
    { key: '7d', label: '7 ngày' },
    { key: '30d', label: '30 ngày' },
  ];

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Lịch sử giao dịch</h1>
          <p>
            Tìm kiếm nhanh theo mã đơn, nội dung chuyển khoản hoặc ngân hàng và xuất file CSV chi tiết.
          </p>
        </div>
        <div className="header-actions" style={{ flexWrap: 'wrap' }}>
          <select
            className="select"
            aria-label="Lọc trạng thái ẩn báo cáo khi xem & xuất CSV"
            value={reportVisibility}
            onChange={(e) => {
              setReportVisibility(e.target.value as '' | 'visible' | 'hidden');
              setPage(1);
            }}
            style={{ width: 'auto', minWidth: 165 }}
          >
            <option value="">Tất cả GD (gồm ẩn BC)</option>
            <option value="visible">Chỉ GD tính báo cáo</option>
            <option value="hidden">Chỉ GD đang ẩn BC</option>
          </select>
          <button type="button" className="btn btn-primary" onClick={openManualModal}>
            <Plus size={15} aria-hidden="true" />
            <span>Ghi tay</span>
          </button>
          <button type="button" className="btn" onClick={() => void handleExport()} disabled={exporting}>
            <Download size={15} aria-hidden="true" />
            <span>{exporting ? 'Đang xuất...' : 'Xuất CSV'}</span>
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} className={loading ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Làm mới</span>
          </button>
        </div>
      </header>

      <section className="panel">
        {/* Primary Search & Quick Chips — 1 compact line on desktop, wraps cleanly on mobile */}
        <div className="panel-header">
          <div className="tx-filter-toolbar">
            <div className="input-with-action tx-filter-search">
              <Search size={14} className="input-leading-icon" aria-hidden="true" />
              <input
                type="search"
                className="input"
                style={{ paddingLeft: 32 }}
                aria-label="Tìm mã đơn, nội dung hoặc số tài khoản"
                placeholder="Tìm mã đơn, nội dung, số tài khoản..."
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
              />
            </div>

            <div className="segmented" role="group" aria-label="Lọc chiều tiền">
              <button
                type="button"
                aria-pressed={txType === ''}
                className={txType === '' ? 'is-active' : ''}
                onClick={() => {
                  setTxType('');
                  setPage(1);
                }}
              >
                Tất cả
              </button>
              <button
                type="button"
                aria-pressed={txType === 'credit'}
                className={txType === 'credit' ? 'is-active' : ''}
                onClick={() => {
                  setTxType('credit');
                  setPage(1);
                }}
              >
                Tiền vào (+)
              </button>
              <button
                type="button"
                aria-pressed={txType === 'debit'}
                className={txType === 'debit' ? 'is-active' : ''}
                onClick={() => {
                  setTxType('debit');
                  setPage(1);
                }}
              >
                Tiền ra (-)
              </button>
            </div>

            <div className="chip-group" role="group" aria-label="Chọn nhanh thời gian">
              {periodChips.map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  className={`filter-chip${period === chip.key ? ' is-active' : ''}`}
                  aria-pressed={period === chip.key}
                  onClick={() => applyPeriod(chip.key)}
                >
                  {chip.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              className={`btn btn-sm${showAdvancedFilters || advancedFilterCount > 0 ? ' is-copied-btn' : ''}`}
              aria-expanded={showAdvancedFilters}
              onClick={() => setShowAdvancedFilters((v) => !v)}
            >
              <SlidersHorizontal size={13} aria-hidden="true" />
              <span>
                Lọc thêm{advancedFilterCount > 0 ? ` (${advancedFilterCount})` : ''}
              </span>
            </button>

            {hasFilters && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={resetFilters}>
                <X size={13} aria-hidden="true" />
                <span>Xoá bộ lọc</span>
              </button>
            )}
          </div>
        </div>

        {/* Collapsible Advanced Filters */}
        {showAdvancedFilters && (
          <div className="filter-bar">
            <label className="filter-item">
              <span>Ngân hàng</span>
              <select
                className="select"
                value={bankCode}
                onChange={(e) => {
                  setBankCode(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">Tất cả ngân hàng</option>
                {VIETQR_BANKS.slice(0, 24).map((b) => (
                  <option key={b.code} value={b.code}>
                    {b.shortName} ({b.code})
                  </option>
                ))}
              </select>
            </label>

            <label className="filter-item" style={{ minWidth: 136 }}>
              <span>Nguồn nhận</span>
              <select
                className="select"
                value={source}
                onChange={(e) => {
                  setSource(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">Mọi nguồn</option>
                <option value="webhook">Điện thoại</option>
                <option value="email">Email ngân hàng</option>
              </select>
            </label>

            <label className="filter-item" style={{ minWidth: 146 }}>
              <span>Trạng thái báo đơn</span>
              <select
                className="select"
                value={whStatus}
                onChange={(e) => {
                  setWhStatus(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">Mọi trạng thái</option>
                <option value="success">Đã báo đơn</option>
                <option value="pending">Đang chờ báo đơn</option>
                <option value="failed">Gửi lỗi</option>
                <option value="no_endpoint">Đã lưu sổ (chưa nối web)</option>
              </select>
            </label>

            <label className="filter-item" style={{ minWidth: 142 }}>
              <span>Từ ngày</span>
              <input
                type="date"
                className="input mono"
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setPeriod('custom');
                  setPage(1);
                }}
              />
            </label>

            <label className="filter-item" style={{ minWidth: 142 }}>
              <span>Đến ngày</span>
              <input
                type="date"
                className="input mono"
                value={dateTo}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setPeriod('custom');
                  setPage(1);
                }}
              />
            </label>
          </div>
        )}

        {/* Subtotals Summary Strip */}
        {items.length > 0 && (
          <div
            style={{
              padding: '9px 18px',
              background: 'var(--bg-subtle)',
              borderBottom: '1px solid var(--border-subtle)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              fontSize: '12.5px',
              color: 'var(--ink-secondary)',
            }}
          >
            <span>
              Tìm thấy <strong className="mono">{total.toLocaleString('vi-VN')}</strong> giao dịch
            </span>
            <span>
              Tổng trang hiện tại:{' '}
              <strong className="amount-credit">+{formatVND(pageSubtotals.credit)}</strong>
              {pageSubtotals.debit > 0 && (
                <>
                  {' · '}
                  <strong className="amount-debit">-{formatVND(pageSubtotals.debit)}</strong>
                </>
              )}
            </span>
          </div>
        )}

        {/* Tag Filter & Quick Tag Manager */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            padding: '10px 16px',
            borderBottom: '1px solid var(--border-subtle)',
            background: 'var(--bg-subtle)',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: '12.5px', color: 'var(--ink-secondary)', fontWeight: 600 }}>
            <Tag size={13} aria-hidden="true" />
            <span>Thẻ:</span>
          </span>
          <button
            type="button"
            onClick={() => {
              setSelectedTagId(null);
              setPage(1);
            }}
            style={{
              padding: '4px 10px',
              borderRadius: 999,
              fontSize: '12px',
              cursor: 'pointer',
              border: selectedTagId === null ? '1.5px solid var(--brand, #2563eb)' : '1px solid var(--border-subtle)',
              background: selectedTagId === null ? 'var(--brand-soft, rgba(37,99,235,0.1))' : 'var(--bg-surface, #fff)',
              color: selectedTagId === null ? 'var(--brand, #2563eb)' : 'var(--ink-secondary)',
              fontWeight: selectedTagId === null ? 600 : 500,
            }}
          >
            Tất cả
          </button>
          {tags.map((tg) => {
            const active = selectedTagId === tg.id;
            return (
              <span key={tg.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedTagId(active ? null : tg.id);
                    setPage(1);
                  }}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '4px 10px',
                    borderRadius: 999,
                    fontSize: '12px',
                    cursor: 'pointer',
                    border: active ? `1.5px solid ${tg.color}` : '1px solid var(--border-subtle)',
                    background: active ? `${tg.color}18` : 'var(--bg-surface, #fff)',
                    color: active ? tg.color : 'var(--ink-secondary)',
                    fontWeight: active ? 600 : 500,
                  }}
                >
                  <span style={{ width: 7, height: 7, borderRadius: '50%', background: tg.color }} />
                  <span>{tg.name}</span>
                  {typeof tg.count === 'number' ? (
                    <span className="mono" style={{ opacity: 0.72, fontSize: '11px' }}>({tg.count})</span>
                  ) : null}
                </button>
                {manageTags ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-label={`Xóa thẻ ${tg.name}`}
                    onClick={() => void handleDeleteTag(tg.id, tg.name)}
                    style={{ padding: '2px 5px', height: 24, color: 'var(--danger, #dc2626)' }}
                  >
                    <X size={12} />
                  </button>
                ) : null}
              </span>
            );
          })}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setShowCreateTag((v) => !v)}
            style={{ height: 28, padding: '2px 10px' }}
          >
            <Plus size={12} aria-hidden="true" />
            <span>Tạo thẻ</span>
          </button>
          {tags.length > 0 ? (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setManageTags((v) => !v)}
              style={{ height: 28, padding: '2px 8px', fontSize: '12px' }}
            >
              {manageTags ? 'Xong' : 'Xóa thẻ'}
            </button>
          ) : null}
        </div>

        {showCreateTag ? (
          <form
            onSubmit={(e) => void handleCreateTag(e)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              padding: '10px 16px',
              borderBottom: '1px solid var(--border-subtle)',
              background: 'var(--bg-surface, #fff)',
            }}
          >
            <input
              type="text"
              className="input"
              value={newTagName}
              onChange={(e) => setNewTagName(e.target.value)}
              placeholder="Tên thẻ (VD: Ăn uống, Hóa đơn, Hoàn tiền)..."
              maxLength={40}
              style={{ height: 32, fontSize: '13px', maxWidth: 260 }}
              autoFocus
            />
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              {['#2563eb', '#059669', '#d97706', '#dc2626', '#7c3aed', '#db2777', '#0891b2', '#475569'].map((col) => (
                <button
                  key={col}
                  type="button"
                  aria-label={`Chọn màu ${col}`}
                  onClick={() => setNewTagColor(col)}
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: '50%',
                    background: col,
                    border: newTagColor === col ? '2.5px solid #0f172a' : '2px solid transparent',
                    cursor: 'pointer',
                  }}
                />
              ))}
            </div>
            <button type="submit" className="btn btn-sm btn-primary" disabled={!newTagName.trim()}>
              Lưu thẻ
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setShowCreateTag(false)}>
              Hủy
            </button>
          </form>
        ) : null}

        {/* Bulk Action Strip */}
        {selectedIds.length > 0 && (
          <div
            style={{
              padding: '10px 18px',
              background: 'var(--brand-soft)',
              borderBottom: '1px solid var(--brand-border)',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            <strong style={{ fontSize: '13px', color: 'var(--brand-ink)' }}>
              Đã chọn <span className="mono">{selectedIds.length}</span> giao dịch
            </strong>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {tags.length > 0 ? (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <select
                    className="select"
                    aria-label="Chọn thẻ để gắn hàng loạt"
                    value={bulkTagId}
                    onChange={(e) => setBulkTagId(e.target.value)}
                    style={{ height: 30, fontSize: '12px', padding: '2px 8px', width: 135 }}
                  >
                    <option value="">Chọn thẻ...</option>
                    {tags.map((tg) => (
                      <option key={tg.id} value={String(tg.id)}>
                        {tg.name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={bulkBusy || !bulkTagId}
                    onClick={() => void handleBulkAttachTag()}
                  >
                    <Tag size={13} aria-hidden="true" />
                    <span>Gắn thẻ</span>
                  </button>
                </div>
              ) : null}

              <button
                type="button"
                className="btn btn-sm"
                disabled={bulkBusy}
                onClick={() => void handleBulkRetry()}
              >
                <RotateCw size={13} aria-hidden="true" />
                <span>Gửi báo đơn lại</span>
              </button>

              {!confirmBulkDelete ? (
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={bulkBusy}
                  onClick={() => setConfirmBulkDelete(true)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                  <span>Xoá mục chọn</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={bulkBusy}
                    onClick={() => void handleBulkDelete()}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    <span>Chắc chắn xoá {selectedIds.length} GD?</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={bulkBusy}
                    onClick={() => setConfirmBulkDelete(false)}
                  >
                    Huỷ
                  </button>
                </>
              )}

              {!allChecked && items.length > 0 ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setConfirmBulkDelete(false);
                    setSelectedIds(items.map((t) => t.id));
                  }}
                >
                  Chọn tất cả ({items.length})
                </button>
              ) : null}

              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  setSelectedIds([]);
                  setConfirmBulkDelete(false);
                }}
              >
                Bỏ chọn
              </button>
            </div>
          </div>
        )}

        {loading && !items.length ? (
          <div style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="skeleton" style={{ height: 40 }} />
            <div className="skeleton" style={{ height: 40 }} />
            <div className="skeleton" style={{ height: 40 }} />
            <div className="skeleton" style={{ height: 40 }} />
          </div>
        ) : !items.length ? (
          <div className="empty-state">
            <div className="empty-state-icon" aria-hidden="true">
              <ListFilter size={20} />
            </div>
            <h3>{hasFilters ? 'Không có giao dịch nào khớp bộ lọc' : 'Chưa có giao dịch nào trong sổ'}</h3>
            <p>
              {hasFilters
                ? 'Hãy thử xoá từ khoá tìm kiếm hoặc chọn khoảng thời gian rộng hơn.'
                : 'Các giao dịch nhận từ điện thoại và Email ngân hàng sẽ tự động xuất hiện ở đây.'}
            </p>
            {hasFilters && (
              <button type="button" className="btn" onClick={resetFilters}>
                <X size={14} aria-hidden="true" />
                <span>Xem lại toàn bộ giao dịch</span>
              </button>
            )}
          </div>
        ) : (
          <>
            {/* Mobile Activity Rows */}
            <div className="mobile-tx-list">
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '10px 14px',
                  borderBottom: '1px solid var(--border-subtle)',
                  background: 'var(--bg-subtle, #f8fafc)',
                  fontSize: '13px',
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                  <input
                    type="checkbox"
                    aria-label="Chọn tất cả giao dịch trong trang"
                    checked={allChecked}
                    onChange={(e) => {
                      setConfirmBulkDelete(false);
                      if (e.target.checked) {
                        setSelectedIds(items.map((t) => t.id));
                      } else {
                        setSelectedIds([]);
                      }
                    }}
                  />
                  <span>Chọn tất cả trang này ({items.length})</span>
                </span>
                {selectedIds.length > 0 ? (
                  <span className="mono" style={{ fontSize: '12px', color: 'var(--brand-ink)' }}>
                    Đã chọn {selectedIds.length}/{items.length}
                  </span>
                ) : null}
              </label>
              {items.map((tx) => {
                const dt = formatShortDateTime(tx.transaction_date);
                const checked = selectedIds.includes(tx.id);
                return (
                  <div
                    key={tx.id}
                    role="button"
                    tabIndex={0}
                    className={`mobile-tx-item${checked ? ' is-selected' : ''}`}
                    onClick={() => onInspectTransaction(tx.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onInspectTransaction(tx.id);
                      }
                    }}
                  >
                    <div
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                      style={{ paddingTop: 2 }}
                    >
                      <input
                        type="checkbox"
                        aria-label={`Chọn giao dịch #${tx.id}`}
                        checked={checked}
                        onChange={(e) => {
                          setConfirmBulkDelete(false);
                          if (e.target.checked) setSelectedIds((prev) => [...prev, tx.id]);
                          else setSelectedIds((prev) => prev.filter((id) => id !== tx.id));
                        }}
                      />
                    </div>

                    <div className="mobile-tx-left">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <BankBadge code={tx.bank_code} name={tx.bank_name} />
                        {tx.order_id && <CopyChip value={tx.order_id} label="mã đơn" stopPropagation />}
                        {tx.exclude_from_report && (
                          <span className="badge badge-warning" style={{ fontSize: '10.5px', padding: '1px 6px' }}>
                            Ẩn BC
                          </span>
                        )}
                      </div>
                      <div className="mobile-tx-desc">{tx.description || 'Không có nội dung'}</div>
                      {tx.tags && tx.tags.length > 0 ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                          {tx.tags.map((tg) => (
                            <span
                              key={tg.id}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                padding: '1px 7px',
                                borderRadius: 999,
                                fontSize: '11px',
                                fontWeight: 600,
                                background: `${tg.color}18`,
                                color: tg.color,
                                border: `1px solid ${tg.color}40`,
                              }}
                            >
                              {tg.name}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      <div className="mobile-tx-meta mono">
                        <span>{dt.time.slice(0, 5)} · {dt.date}</span>
                        {tx.account_number && <span>· {tx.account_number}</span>}
                      </div>
                    </div>

                    <div className="mobile-tx-right">
                      <span
                        className={tx.transaction_type === 'debit' ? 'amount-debit' : 'amount-credit'}
                        style={{ fontSize: '15px' }}
                      >
                        {tx.transaction_type === 'debit' ? '-' : '+'}
                        {formatVND(tx.amount)}
                      </span>
                      <StatusBadge status={tx.webhook_status} />
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop Ledger Table */}
            <div className="table-wrap desktop-table-only">
              <table className="data-table">
                <thead>
                  <tr>
                    <th style={{ width: 38 }}>
                      <input
                        type="checkbox"
                        aria-label="Chọn tất cả giao dịch trong trang"
                        checked={allChecked}
                        onChange={(e) => {
                          setConfirmBulkDelete(false);
                          if (e.target.checked) {
                            setSelectedIds(items.map((t) => t.id));
                          } else {
                            setSelectedIds([]);
                          }
                        }}
                      />
                    </th>
                    <th>Thời gian</th>
                    <th>Ngân hàng</th>
                    <th>Số tài khoản</th>
                    <th>Mã đơn &amp; Nội dung chuyển khoản</th>
                    <th className="align-right">Số tiền</th>
                    <th>Nguồn</th>
                    <th>Trạng thái</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((tx) => {
                    const dt = formatShortDateTime(tx.transaction_date);
                    const checked = selectedIds.includes(tx.id);
                    return (
                      <tr
                        key={tx.id}
                        className={`clickable${checked ? ' is-selected' : ''}`}
                        tabIndex={0}
                        aria-label={`Giao dịch #${tx.id} ${tx.bank_name} ${formatVND(tx.amount)}`}
                        onClick={() => onInspectTransaction(tx.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onInspectTransaction(tx.id);
                          }
                        }}
                      >
                        <td
                          onClick={(e) => e.stopPropagation()}
                          onKeyDown={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            aria-label={`Chọn giao dịch #${tx.id}`}
                            checked={checked}
                            onChange={(e) => {
                              setConfirmBulkDelete(false);
                              if (e.target.checked) setSelectedIds((prev) => [...prev, tx.id]);
                              else setSelectedIds((prev) => prev.filter((id) => id !== tx.id));
                            }}
                          />
                        </td>
                        <td className="mono" style={{ fontSize: '12.5px' }}>
                          <div>{dt.date}</div>
                          <div style={{ color: 'var(--ink-muted)' }}>{dt.time}</div>
                        </td>
                        <td>
                          <BankBadge code={tx.bank_code} name={tx.bank_name} />
                        </td>
                        <td>
                          {tx.account_number ? (
                            <CopyChip
                              value={tx.account_number}
                              label="số tài khoản"
                              className="code-chip-neutral"
                              stopPropagation
                            />
                          ) : (
                            <span className="mono">—</span>
                          )}
                        </td>
                        <td style={{ maxWidth: 360 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            {tx.order_id && <CopyChip value={tx.order_id} label="mã đơn" stopPropagation />}
                            {tx.exclude_from_report && (
                              <span
                                className="badge badge-warning"
                                style={{ fontSize: '10.5px', padding: '1px 6px' }}
                                title="Đã ẩn khỏi báo cáo thu chi"
                              >
                                Ẩn BC
                              </span>
                            )}
                            <span
                              style={{
                                color: 'var(--ink-secondary)',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                maxWidth: 250,
                              }}
                            >
                              {tx.description || '—'}
                            </span>
                          </div>
                          {tx.tags && tx.tags.length > 0 ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
                          {tx.tags.map((tg) => (
                            <span
                              key={tg.id}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                padding: '1px 7px',
                                borderRadius: 999,
                                fontSize: '11px',
                                fontWeight: 600,
                                background: `${tg.color}18`,
                                color: tg.color,
                                border: `1px solid ${tg.color}40`,
                              }}
                            >
                              {tg.name}
                            </span>
                          ))}
                        </div>
                      ) : null}
                        </td>
                        <td className="align-right">
                          <span className={tx.transaction_type === 'debit' ? 'amount-debit' : 'amount-credit'}>
                            {tx.transaction_type === 'debit' ? '-' : '+'}
                            {formatVND(tx.amount)}
                          </span>
                        </td>
                        <td>
                          <span className="badge badge-neutral">
                            {tx.source === 'email' ? 'Email' : 'Điện thoại'}
                          </span>
                        </td>
                        <td>
                          <StatusBadge status={tx.webhook_status} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}

        {/* Pagination */}
        {totalPages > 1 && (
          <div
            style={{
              padding: '12px 18px',
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              background: 'var(--bg-subtle)',
            }}
          >
            <span style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }} className="tabular">
              Trang <strong className="mono">{page}</strong> / <span className="mono">{totalPages}</span>
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft size={14} aria-hidden="true" />
                <span>Trước</span>
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                <span>Sau</span>
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </section>

      {showManualModal && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="manual-tx-title"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.5)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
            zIndex: 60,
          }}
          onClick={() => !manualSaving && setShowManualModal(false)}
        >
          <form
            className="panel"
            style={{ width: '100%', maxWidth: 460, margin: 0 }}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSaveManual}
          >
            <div className="panel-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h2 id="manual-tx-title" style={{ margin: 0, fontSize: '16px' }}>Ghi giao dịch thủ công</h2>
              <button
                type="button"
                className="btn btn-sm"
                aria-label="Đóng"
                onClick={() => !manualSaving && setShowManualModal(false)}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="segmented" role="group" aria-label="Loại giao dịch">
                <button
                  type="button"
                  className={manualType === 'debit' ? 'is-active' : ''}
                  onClick={() => setManualType('debit')}
                >
                  Chi tiền (-)
                </button>
                <button
                  type="button"
                  className={manualType === 'credit' ? 'is-active' : ''}
                  onClick={() => setManualType('credit')}
                >
                  Thu tiền (+)
                </button>
              </div>

              <label className="field">
                <span className="field-label">Số tiền (VNĐ)</span>
                <input
                  type="number"
                  min={1}
                  required
                  className="input mono"
                  placeholder="VD: 150000"
                  value={manualAmount}
                  onChange={(e) => setManualAmount(e.target.value)}
                />
              </label>

              <label className="field">
                <span className="field-label">Tài khoản {manualType === 'debit' ? 'chi' : 'nhận'}</span>
                <select
                  className="select"
                  value={manualAccountKey}
                  onChange={(e) => setManualAccountKey(e.target.value)}
                >
                  {savedAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.bank_name} • {acc.account_number}
                      {acc.aliases && acc.aliases.length > 0 ? ` [${acc.aliases.slice(0, 2).join(', ')}]` : ''}
                      {acc.account_holder ? ` (${acc.account_holder})` : acc.is_saved ? '' : ' · Đã có GD'}
                    </option>
                  ))}
                  <option value="CASH">Tiền mặt / Ghi tay (CASH)</option>
                  <option value="CUSTOM">Ngân hàng / STK khác...</option>
                </select>
              </label>

              {manualAccountKey === 'CUSTOM' && (
                <div className="form-grid">
                  <label className="field">
                    <span className="field-label">Ngân hàng</span>
                    <select
                      className="select"
                      value={manualCustomBank}
                      onChange={(e) => setManualCustomBank(e.target.value)}
                    >
                      {VIETQR_BANKS.map((b) => (
                        <option key={b.code} value={b.code}>
                          {b.shortName} ({b.code})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span className="field-label">Số tài khoản (tuỳ chọn)</span>
                    <input
                      className="input mono"
                      placeholder="VD: 0123456789"
                      value={manualCustomAcc}
                      onChange={(e) => setManualCustomAcc(e.target.value)}
                    />
                  </label>
                </div>
              )}

              <label className="field">
                <span className="field-label">Nội dung / Ghi chú</span>
                <input
                  className="input"
                  placeholder="VD: Ăn trưa, thanh toán tiền điện..."
                  value={manualDesc}
                  onChange={(e) => setManualDesc(e.target.value)}
                />
              </label>

              <label className="field">
                <span className="field-label">Thời gian giao dịch</span>
                <input
                  type="datetime-local"
                  className="input mono"
                  value={manualDate}
                  onChange={(e) => setManualDate(e.target.value)}
                />
              </label>

              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: '13px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={manualExclude}
                  onChange={(e) => setManualExclude(e.target.checked)}
                />
                <span>Ẩn giao dịch này khỏi báo cáo thu chi</span>
              </label>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  className="btn"
                  disabled={manualSaving}
                  onClick={() => setShowManualModal(false)}
                >
                  Huỷ
                </button>
                <button type="submit" className="btn btn-primary" disabled={manualSaving}>
                  {manualSaving ? 'Đang lưu...' : 'Lưu giao dịch'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
