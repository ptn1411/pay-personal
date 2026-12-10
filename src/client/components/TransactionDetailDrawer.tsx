import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X, RotateCw, Trash2, Clock, FileCode2, Send, ArrowRight, Printer, Volume2, Pencil, Check, Tag, Plus, Bug, Eye, EyeOff, HandCoins } from 'lucide-react';
import { VIETQR_BANKS } from '../../shared/banks';
import type { KnownAccountOption, DebtDirection, DebtRecord, TransactionDirection, TransactionRecord, TransactionTagRecord } from '../../shared/types';
import { formatVND } from '../../shared/vietqr';
import { buildTransactionTtsPrompt } from '../../shared/vn-speech';
import { api } from '../api';
import { speakVietnamese, unlockAudioEngine } from '../audio';
import { openBugReport } from '../error-tracker';
import { loadVoicePrefs } from '../realtime';
import { CopyButton, CopyChip, useToast } from './Toast';
import { BankBadge, formatShortDateTime, StatusBadge } from '../views/DashboardView';

interface TransactionDetailDrawerProps {
  transactionId: number | null;
  refreshTrigger?: number;
  onClose: () => void;
  onChanged: () => void;
  onNavigate?: (tab: string) => void;
  onPrintTransaction?: (tx: TransactionRecord) => void;
}

interface TransactionEditDraft {
  amount: string;
  transaction_type: TransactionDirection;
  bank_code: string;
  transaction_date: string;
  order_id: string;
  reference_code: string;
  account_number: string;
  balance_after: string;
  sender_name: string;
  description: string;
}

function isoToVnDatetimeLocal(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms + 7 * 3600 * 1000).toISOString().slice(0, 19);
}

function vnDatetimeLocalToIso(val: string): string {
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed}:00+07:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed.replace(' ', 'T')}+07:00`;
  }
  return trimmed;
}

function parseVndDigitsInput(raw: string): number | null {
  const cleaned = raw.replace(/[.,\s]/g, '').trim();
  if (!cleaned) return null;
  if (!/^\d+$/.test(cleaned)) return Number.NaN;
  const num = Number.parseInt(cleaned, 10);
  return Number.isSafeInteger(num) ? num : Number.NaN;
}

function formatPrettyPayload(raw: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function TransactionDetailDrawer({
  transactionId,
  refreshTrigger = 0,
  onClose,
  onChanged,
  onNavigate,
  onPrintTransaction,
}: TransactionDetailDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const prevTxIdRef = useRef<number | null>(null);
  const [tx, setTx] = useState<TransactionRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resendWebhooks, setResendWebhooks] = useState(false);
  const [draft, setDraft] = useState<TransactionEditDraft | null>(null);
  const [allTags, setAllTags] = useState<TransactionTagRecord[]>([]);
  const [savedAccounts, setSavedAccounts] = useState<KnownAccountOption[]>([]);
  const [newTagName, setNewTagName] = useState('');
  const [debtPanelOpen, setDebtPanelOpen] = useState(false);
  const [debtMode, setDebtMode] = useState<'new' | 'attach'>('new');
  const [debtDirection, setDebtDirection] = useState<DebtDirection>('lend');
  const [debtCounterparty, setDebtCounterparty] = useState('');
  const [debtTitle, setDebtTitle] = useState('');
  const [activeDebts, setActiveDebts] = useState<DebtRecord[]>([]);
  const [selectedDebtId, setSelectedDebtId] = useState<string>('');
  const [debtBusy, setDebtBusy] = useState(false);

  useEffect(() => {
    setDebtPanelOpen(false);
  }, [transactionId]);
  const [tagBusy, setTagBusy] = useState(false);
  const [togglingReport, setTogglingReport] = useState(false);
  const { notify } = useToast();

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (transactionId !== null) {
      if (!dlg.open) dlg.showModal();
      const isNewTx = prevTxIdRef.current !== transactionId;
      prevTxIdRef.current = transactionId;
      if (isNewTx) {
        setLoading(true);
        setConfirmDelete(false);
        setIsEditing(false);
        setResendWebhooks(false);
        setDraft(null);
      }
      let cancelled = false;
      void api
        .getTransaction(transactionId)
        .then((res) => {
          if (!cancelled) setTx(res.data);
        })
        .catch((err) => {
          if (!cancelled && isNewTx) {
            notify(err instanceof Error ? err.message : 'Lỗi tải chi tiết giao dịch', 'error');
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    } else {
      prevTxIdRef.current = null;
      if (dlg.open) dlg.close();
      setTx(null);
      setLoading(false);
      setConfirmDelete(false);
      setIsEditing(false);
      setResendWebhooks(false);
      setDraft(null);
    }
  }, [transactionId, refreshTrigger, notify]);

  useEffect(() => {
    if (transactionId === null) return;
    let cancelled = false;
    void api
      .listTransactionTags()
      .then((res) => {
        if (!cancelled) setAllTags(res.data);
      })
      .catch(() => {});
    void api
      .listKnownAccounts()
      .then((res) => {
        if (!cancelled) setSavedAccounts(res.data || []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [transactionId, refreshTrigger]);

  const handleToggleReportExclude = async () => {
    if (!tx || togglingReport) return;
    const nextVal = !tx.exclude_from_report;
    setTogglingReport(true);
    try {
      const res = await api.updateTransaction(tx.id, { exclude_from_report: nextVal });
      setTx(res.data);
      notify(
        nextVal
          ? `Đã ẩn giao dịch #${tx.id} khỏi báo cáo thu chi`
          : `Đã hiện lại giao dịch #${tx.id} trong báo cáo thu chi`,
      );
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật trạng thái báo cáo thất bại', 'error');
    } finally {
      setTogglingReport(false);
    }
  };

  const openDebtPanel = async (mode: 'new' | 'attach') => {
    if (!tx) return;
    setDebtMode(mode);
    setDebtDirection(tx.transaction_type === 'debit' ? 'lend' : 'borrow');
    setDebtCounterparty(tx.sender_name || '');
    setDebtTitle(tx.description || `Giao dịch #${tx.id}`);
    setDebtPanelOpen(true);
    try {
      const res = await api.listDebts({ status: 'active' });
      setActiveDebts(res.items || []);
      if (res.items && res.items.length > 0 && !selectedDebtId) {
        setSelectedDebtId(String(res.items[0].id));
      }
    } catch {
      // ignore
    }
  };

  const handleConvertTxToDebt = async () => {
    if (!tx) return;
    const counterparty = debtCounterparty.trim() || tx.sender_name || 'Đối tác';
    const title = debtTitle.trim() || tx.description || `Giao dịch #${tx.id}`;
    setDebtBusy(true);
    try {
      await api.createDebt({
        direction: debtDirection,
        counterparty_name: counterparty,
        title,
        principal_amount: tx.amount,
        started_at: (tx.transaction_date || tx.created_at).slice(0, 10),
        note: `Tạo từ giao dịch #${tx.id}`,
        linked_transaction_id: tx.id,
        create_transaction: false,
      });
      notify(debtDirection === 'lend' ? 'Đã tạo khoản Cho vay từ giao dịch!' : 'Đã tạo khoản Đi vay từ giao dịch!');
      setDebtPanelOpen(false);
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể tạo khoản vay/nợ', 'error');
    } finally {
      setDebtBusy(false);
    }
  };

  const handleAttachTxToDebt = async () => {
    if (!tx || !selectedDebtId) return;
    setDebtBusy(true);
    try {
      const updated = await api.addDebtPayment(Number(selectedDebtId), {
        amount: tx.amount,
        paid_at: (tx.transaction_date || tx.created_at).slice(0, 10),
        note: tx.description || `Thanh toán từ GD #${tx.id}`,
        linked_transaction_id: tx.id,
        create_transaction: false,
      });
      notify(updated.status === 'settled' ? 'Đã gắn giao dịch & tất toán khoản vay!' : 'Đã gắn giao dịch vào đợt trả/thu nợ!');
      setDebtPanelOpen(false);
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể gắn vào khoản vay/nợ', 'error');
    } finally {
      setDebtBusy(false);
    }
  };

  const handleToggleTag = async (tagId: number) => {
    if (!tx || tagBusy) return;
    const currentIds = (tx.tags || []).map((t) => t.id);
    const nextIds = currentIds.includes(tagId)
      ? currentIds.filter((id) => id !== tagId)
      : [...currentIds, tagId];
    setTagBusy(true);
    try {
      const res = await api.setTransactionTags(tx.id, nextIds);
      setTx({ ...tx, tags: res.data });
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật thẻ thất bại', 'error');
    } finally {
      setTagBusy(false);
    }
  };

  const handleCreateAndAttachTag = async () => {
    if (!tx || !newTagName.trim() || tagBusy) return;
    setTagBusy(true);
    try {
      const created = await api.createTransactionTag({ name: newTagName.trim() });
      const currentIds = (tx.tags || []).map((t) => t.id);
      const nextIds = Array.from(new Set([...currentIds, created.data.id]));
      const res = await api.setTransactionTags(tx.id, nextIds);
      setTx({ ...tx, tags: res.data });
      setAllTags((prev) =>
        prev.some((t) => t.id === created.data.id) ? prev : [...prev, created.data],
      );
      setNewTagName('');
      onChanged();
      notify(`Đã gắn thẻ "${created.data.name}"`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tạo được thẻ', 'error');
    } finally {
      setTagBusy(false);
    }
  };

  const beginEdit = (record: TransactionRecord) => {
    setConfirmDelete(false);
    setResendWebhooks(false);
    setDraft({
      amount: String(record.amount),
      transaction_type: record.transaction_type,
      bank_code: record.bank_code,
      transaction_date: isoToVnDatetimeLocal(record.transaction_date),
      order_id: record.order_id || '',
      reference_code: record.reference_code || '',
      account_number: record.account_number || '',
      balance_after:
        record.balance_after !== null && record.balance_after !== undefined
          ? String(record.balance_after)
          : '',
      sender_name: record.sender_name || '',
      description: record.description || '',
    });
    setIsEditing(true);
  };

  const handleSaveEdit = async () => {
    if (!tx || !draft) return;
    const parsedAmount = parseVndDigitsInput(draft.amount);
    if (parsedAmount === null || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      notify('Số tiền giao dịch phải là số nguyên lớn hơn 0', 'error');
      return;
    }
    const parsedBalance = parseVndDigitsInput(draft.balance_after);
    if (parsedBalance !== null && (!Number.isFinite(parsedBalance) || parsedBalance < 0)) {
      notify('Số dư sau giao dịch không hợp lệ', 'error');
      return;
    }
    const nextDateIso = vnDatetimeLocalToIso(draft.transaction_date);
    if (!nextDateIso || !Number.isFinite(Date.parse(nextDateIso))) {
      notify('Thời gian giao dịch không hợp lệ', 'error');
      return;
    }
    const bankCode = draft.bank_code.trim().toUpperCase();
    if (!bankCode) {
      notify('Vui lòng chọn hoặc nhập mã ngân hàng', 'error');
      return;
    }
    const matchedBank = VIETQR_BANKS.find((b) => b.code.toUpperCase() === bankCode);
    const savedAcc = savedAccounts.find(
      (a) => a.bank_code.toUpperCase() === bankCode && a.account_number === draft.account_number.trim(),
    );
    const bankName =
      bankCode === 'CASH'
        ? 'Tiền mặt / Ghi tay'
        : savedAcc?.bank_name || matchedBank?.shortName || (bankCode === tx.bank_code ? tx.bank_name : bankCode);

    setSaving(true);
    try {
      const res = await api.updateTransaction(tx.id, {
        amount: parsedAmount,
        transaction_type: draft.transaction_type,
        bank_code: bankCode,
        bank_name: bankName,
        transaction_date: nextDateIso,
        order_id: draft.order_id.trim() || null,
        reference_code: draft.reference_code.trim() || null,
        account_number: draft.account_number.trim() || null,
        balance_after: parsedBalance,
        sender_name: draft.sender_name.trim() || null,
        description: draft.description.trim() || null,
        resend_webhooks: resendWebhooks,
      });
      setTx(res.data);
      setIsEditing(false);
      setDraft(null);
      notify(
        resendWebhooks
          ? `Đã cập nhật giao dịch #${tx.id} và gửi báo đơn lại`
          : `Đã cập nhật giao dịch #${tx.id}`,
      );
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật giao dịch thất bại', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleRetry = async () => {
    if (!tx) return;
    setRetrying(true);
    try {
      const res = await api.retryTransactionWebhook(tx.id);
      setTx(res.data);
      if (res.telegram && !res.telegram.ok && !res.telegram.skipped) {
        notify(`Gửi Telegram thất bại: ${res.telegram.description || 'Lỗi không xác định'}`, 'error');
      } else {
        notify('Đã gửi báo đơn lại cho giao dịch này');
      }
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Gửi lại thất bại', 'error');
    } finally {
      setRetrying(false);
    }
  };

  const handleDelete = async () => {
    if (!tx) return;
    setDeleting(true);
    try {
      await api.deleteTransaction(tx.id);
      notify(`Đã xoá giao dịch #${tx.id}`);
      onChanged();
      onClose();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xoá thất bại', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const dt = tx ? formatShortDateTime(tx.transaction_date) : null;
  const createdDt = tx ? formatShortDateTime(tx.created_at) : null;
  const prettyRaw = useMemo(() => formatPrettyPayload(tx?.raw_data || null), [tx?.raw_data]);
  const hasInFlightDelivery = Boolean(
    tx?.deliveries?.some(
      (d) => d.status === 'pending' && d.attempt_number === 0 && Date.now() - Date.parse(d.created_at) < 30_000,
    ),
  );
  const previewAmount = useMemo(() => {
    if (!draft) return null;
    const parsed = parseVndDigitsInput(draft.amount);
    return parsed !== null && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }, [draft]);

  return (
    <dialog
      ref={dialogRef}
      className="drawer"
      aria-label={tx ? `Chi tiết giao dịch #${tx.id}` : 'Chi tiết giao dịch'}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h3>Chi tiết giao dịch {tx ? `#${tx.id}` : ''}</h3>
            {tx && (
              <span className={tx.transaction_type === 'debit' ? 'badge badge-danger' : 'badge badge-success'}>
                {tx.transaction_type === 'debit' ? 'Tiền ra (-)' : 'Tiền vào (+)'}
              </span>
            )}
            {tx?.exclude_from_report && (
              <span className="badge badge-warning" title="Giao dịch vẫn lưu nhưng không cộng vào báo cáo thu chi">
                Ẩn khỏi báo cáo
              </span>
            )}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Đóng chi tiết">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="dialog-body">
          {loading || !tx ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="skeleton" style={{ height: 104 }} />
              <div className="skeleton" style={{ height: 168 }} />
              <div className="skeleton" style={{ height: 96 }} />
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
              {/* Receipt Summary Header */}
              <div className="receipt-banner">
                <div className="receipt-banner-top">
                  <div>
                    <div style={{ fontSize: '12px', color: 'var(--ink-muted)', fontWeight: 600 }}>
                      Số tiền giao dịch
                    </div>
                    <div
                      className={`receipt-amount ${tx.transaction_type === 'debit' ? 'amount-debit' : 'amount-credit'}`}
                    >
                      {tx.transaction_type === 'debit' ? '-' : '+'}
                      {formatVND(tx.amount)}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
                    <BankBadge code={tx.bank_code} name={tx.bank_name} />
                    <StatusBadge status={tx.webhook_status} />
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    paddingTop: 8,
                    borderTop: '1px dashed var(--border-strong)',
                    fontSize: '12.5px',
                    color: 'var(--ink-secondary)',
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }} className="mono">
                    <Clock size={13} aria-hidden="true" />
                    {dt?.date} · {dt?.time}
                  </span>
                  <span>
                    Nhận từ: <strong>{tx.source === 'email' ? 'Email ngân hàng' : 'Thông báo điện thoại'}</strong>
                  </span>
                </div>
              </div>

              {/* Full Parsed Ledger Fields */}
              <div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    marginBottom: 7,
                    flexWrap: 'wrap',
                  }}
                >
                  <div className="field-label">
                    {isEditing
                      ? 'Chỉnh sửa thông tin giao dịch'
                      : 'Thông tin trích xuất tự động (bấm vào từng ô để sao chép)'}
                  </div>
                  {!isEditing ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={tx.exclude_from_report ? 'btn btn-sm' : 'btn btn-ghost btn-sm'}
                        disabled={togglingReport}
                        onClick={() => void handleToggleReportExclude()}
                        title={
                          tx.exclude_from_report
                            ? 'Bấm để tính lại giao dịch này vào báo cáo thu chi'
                            : 'Bấm để giữ giao dịch nhưng không tính vào báo cáo thu chi'
                        }
                      >
                        {tx.exclude_from_report ? (
                          <Eye size={13} aria-hidden="true" />
                        ) : (
                          <EyeOff size={13} aria-hidden="true" />
                        )}
                        <span>
                          {togglingReport
                            ? 'Đang lưu...'
                            : tx.exclude_from_report
                              ? 'Hiện trong báo cáo'
                              : 'Ẩn khỏi báo cáo'}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => beginEdit(tx)}
                      >
                        <Pencil size={13} aria-hidden="true" />
                        <span>Sửa thông tin</span>
                      </button>
                    </div>
                  ) : (
                    <span className="badge badge-warning">Đang chỉnh sửa</span>
                  )}
                </div>

                {isEditing && draft ? (
                  <div className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    <div className="form-grid">
                      <div>
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 6,
                            marginBottom: 5,
                          }}
                        >
                          <label className="field-label" htmlFor="edit-tx-amount">
                            Số tiền giao dịch (VND)
                          </label>
                          {previewAmount !== null && (
                            <span
                              className={
                                draft.transaction_type === 'debit' ? 'amount-debit' : 'amount-credit'
                              }
                              style={{ fontSize: '12px' }}
                            >
                              {draft.transaction_type === 'debit' ? '-' : '+'}
                              {formatVND(previewAmount)}
                            </span>
                          )}
                        </div>
                        <input
                          id="edit-tx-amount"
                          type="text"
                          inputMode="numeric"
                          className="input mono"
                          value={draft.amount}
                          onChange={(e) => setDraft({ ...draft, amount: e.target.value })}
                          placeholder="VD: 360000"
                        />
                      </div>

                      <div>
                        <div className="field-label" style={{ marginBottom: 5 }}>
                          Loại giao dịch
                        </div>
                        <div className="segmented" role="group" aria-label="Loại giao dịch">
                          <button
                            type="button"
                            aria-pressed={draft.transaction_type === 'credit'}
                            className={draft.transaction_type === 'credit' ? 'is-active' : ''}
                            onClick={() => setDraft({ ...draft, transaction_type: 'credit' })}
                          >
                            Tiền vào (+)
                          </button>
                          <button
                            type="button"
                            aria-pressed={draft.transaction_type === 'debit'}
                            className={draft.transaction_type === 'debit' ? 'is-active' : ''}
                            onClick={() => setDraft({ ...draft, transaction_type: 'debit' })}
                          >
                            Tiền ra (-)
                          </button>
                        </div>
                      </div>

                      <div style={{ gridColumn: '1 / -1' }}>
                        <label className="field-label" htmlFor="edit-tx-saved-acc" style={{ display: 'block', marginBottom: 5 }}>
                          Chọn nhanh tài khoản đã lưu
                        </label>
                        <select
                          id="edit-tx-saved-acc"
                          className="input"
                          value={(() => {
                            if (draft.bank_code.toUpperCase() === 'CASH') return 'CASH';
                            const hit = savedAccounts.find(
                              (a) =>
                                a.bank_code.toUpperCase() === draft.bank_code.toUpperCase() &&
                                a.account_number === draft.account_number.trim(),
                            );
                            return hit ? hit.id : '';
                          })()}
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val === 'CASH') {
                              setDraft({ ...draft, bank_code: 'CASH', account_number: '' });
                            } else if (val) {
                              const acc = savedAccounts.find((a) => a.id === val);
                              if (acc) {
                                setDraft({
                                  ...draft,
                                  bank_code: acc.bank_code,
                                  account_number: acc.account_number,
                                });
                              }
                            }
                          }}
                        >
                          <option value="">-- Giữ nguyên / tự chỉnh bên dưới --</option>
                          {savedAccounts.map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {acc.bank_name} • {acc.account_number}
                              {acc.aliases && acc.aliases.length > 0 ? ` [${acc.aliases.slice(0, 2).join(', ')}]` : ''}
                              {acc.account_holder ? ` (${acc.account_holder})` : acc.is_saved ? '' : ' · Đã có GD'}
                            </option>
                          ))}
                          <option value="CASH">Tiền mặt / Ghi tay (CASH)</option>
                        </select>
                      </div>

                      <div>
                        <label className="field-label" htmlFor="edit-tx-bank" style={{ display: 'block', marginBottom: 5 }}>
                          Ngân hàng
                        </label>
                        <select
                          id="edit-tx-bank"
                          className="input"
                          value={draft.bank_code}
                          onChange={(e) => setDraft({ ...draft, bank_code: e.target.value })}
                        >
                          {draft.bank_code.toUpperCase() !== 'CASH' &&
                            !VIETQR_BANKS.some((b) => b.code.toUpperCase() === draft.bank_code.toUpperCase()) && (
                              <option value={draft.bank_code}>
                                {tx.bank_name} ({draft.bank_code})
                              </option>
                            )}
                          <option value="CASH">Tiền mặt / Ghi tay (CASH)</option>
                          {VIETQR_BANKS.map((b) => (
                            <option key={b.code} value={b.code}>
                              {b.shortName} ({b.code})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="field-label" htmlFor="edit-tx-date" style={{ display: 'block', marginBottom: 5 }}>
                          Thời gian giao dịch (Giờ VN)
                        </label>
                        <input
                          id="edit-tx-date"
                          type="datetime-local"
                          step="1"
                          className="input mono"
                          value={draft.transaction_date}
                          onChange={(e) => setDraft({ ...draft, transaction_date: e.target.value })}
                        />
                      </div>

                      <div>
                        <label className="field-label" htmlFor="edit-tx-order" style={{ display: 'block', marginBottom: 5 }}>
                          Mã đơn hàng
                        </label>
                        <input
                          id="edit-tx-order"
                          type="text"
                          className="input mono"
                          value={draft.order_id}
                          onChange={(e) => setDraft({ ...draft, order_id: e.target.value })}
                          placeholder="VD: DH1024, AUTO8B3A8C4886"
                        />
                      </div>

                      <div>
                        <label className="field-label" htmlFor="edit-tx-ref" style={{ display: 'block', marginBottom: 5 }}>
                          Mã giao dịch ngân hàng
                        </label>
                        <input
                          id="edit-tx-ref"
                          type="text"
                          className="input mono"
                          value={draft.reference_code}
                          onChange={(e) => setDraft({ ...draft, reference_code: e.target.value })}
                          placeholder="VD: 6342BIDVELQ4BYZI"
                        />
                      </div>

                      <div>
                        <label className="field-label" htmlFor="edit-tx-account" style={{ display: 'block', marginBottom: 5 }}>
                          Số tài khoản
                        </label>
                        <input
                          id="edit-tx-account"
                          type="text"
                          className="input mono"
                          value={draft.account_number}
                          onChange={(e) => setDraft({ ...draft, account_number: e.target.value })}
                          placeholder="Số tài khoản nhận/chi"
                        />
                      </div>

                      <div>
                        <label className="field-label" htmlFor="edit-tx-balance" style={{ display: 'block', marginBottom: 5 }}>
                          Số dư sau giao dịch (VND)
                        </label>
                        <input
                          id="edit-tx-balance"
                          type="text"
                          inputMode="numeric"
                          className="input mono"
                          value={draft.balance_after}
                          onChange={(e) => setDraft({ ...draft, balance_after: e.target.value })}
                          placeholder="Để trống nếu không rõ"
                        />
                      </div>

                      <div style={{ gridColumn: '1 / -1' }}>
                        <label className="field-label" htmlFor="edit-tx-sender" style={{ display: 'block', marginBottom: 5 }}>
                          Người chuyển / Đối ứng
                        </label>
                        <input
                          id="edit-tx-sender"
                          type="text"
                          className="input"
                          value={draft.sender_name}
                          onChange={(e) => setDraft({ ...draft, sender_name: e.target.value })}
                          placeholder="Để trống nếu không có"
                        />
                      </div>

                      <div style={{ gridColumn: '1 / -1' }}>
                        <label className="field-label" htmlFor="edit-tx-desc" style={{ display: 'block', marginBottom: 5 }}>
                          Nội dung chuyển khoản
                        </label>
                        <textarea
                          id="edit-tx-desc"
                          className="input mono"
                          rows={2}
                          value={draft.description}
                          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                        />
                      </div>
                    </div>

                    <label
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: '13px',
                        cursor: 'pointer',
                        color: 'var(--ink-primary)',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={resendWebhooks}
                        onChange={(e) => setResendWebhooks(e.target.checked)}
                      />
                      <span>Gửi báo đơn lại sang Web / Telegram với thông tin mới sau khi lưu</span>
                    </label>
                  </div>
                ) : (
                  <div className="ledger-table">
                    <div className="ledger-cell">
                      <span className="ledger-label">Mã đơn hàng</span>
                      <div className="ledger-val">
                        {tx.order_id ? (
                          <CopyChip value={tx.order_id} label="mã đơn hàng" />
                        ) : (
                          <span style={{ color: 'var(--ink-muted)', fontSize: '13px' }}>Không có mã đơn</span>
                        )}
                      </div>
                    </div>

                    <div className="ledger-cell">
                      <span className="ledger-label">Mã giao dịch ngân hàng</span>
                      <div className="ledger-val">
                        {tx.reference_code ? (
                          <CopyChip
                            value={tx.reference_code}
                            label="mã giao dịch"
                            className="code-chip-neutral"
                          />
                        ) : (
                          <span className="mono">—</span>
                        )}
                      </div>
                    </div>

                    <div className="ledger-cell">
                      <span className="ledger-label">Số tài khoản</span>
                      <div className="ledger-val">
                        {tx.account_number ? (
                          <CopyChip
                            value={tx.account_number}
                            label="số tài khoản"
                            className="code-chip-neutral"
                          />
                        ) : (
                          <span className="mono">—</span>
                        )}
                      </div>
                    </div>

                    <div className="ledger-cell">
                      <span className="ledger-label">Số dư sau giao dịch</span>
                      <div className="ledger-val mono">
                        {tx.balance_after !== null && tx.balance_after !== undefined
                          ? formatVND(tx.balance_after)
                          : '—'}
                      </div>
                    </div>

                    <div className="ledger-cell">
                      <span className="ledger-label">Người chuyển / Đối ứng</span>
                      <div className="ledger-val">{tx.sender_name || '—'}</div>
                    </div>

                    <div className="ledger-cell">
                      <span className="ledger-label">Thời gian giao dịch</span>
                      <div className="ledger-val mono" style={{ fontSize: '12.5px' }}>
                        {dt ? `${dt.date} ${dt.time}` : '—'}
                      </div>
                    </div>

                    <div className="ledger-cell">
                      <span className="ledger-label">Lúc lưu vào sổ</span>
                      <div className="ledger-val mono" style={{ fontSize: '12.5px' }}>
                        {createdDt ? `${createdDt.date} ${createdDt.time}` : '—'}
                      </div>
                    </div>

                    <div className="ledger-cell span-2">
                      <span className="ledger-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Tag size={12} aria-hidden="true" />
                        <span>Thẻ phân loại (bấm để gắn/bỏ)</span>
                      </span>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                        {allTags.map((tg) => {
                          const active = Boolean(tx.tags?.some((x) => x.id === tg.id));
                          return (
                            <button
                              key={tg.id}
                              type="button"
                              disabled={tagBusy}
                              onClick={() => void handleToggleTag(tg.id)}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 5,
                                padding: '4px 10px',
                                borderRadius: 999,
                                fontSize: '12px',
                                fontWeight: active ? 600 : 500,
                                cursor: 'pointer',
                                border: active ? `1.5px solid ${tg.color}` : '1px solid var(--border-subtle)',
                                background: active ? `${tg.color}18` : 'var(--bg-subtle)',
                                color: active ? tg.color : 'var(--ink-secondary)',
                              }}
                            >
                              <span
                                style={{
                                  width: 7,
                                  height: 7,
                                  borderRadius: '50%',
                                  background: tg.color,
                                }}
                              />
                              <span>{tg.name}</span>
                            </button>
                          );
                        })}
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <input
                            type="text"
                            className="input"
                            value={newTagName}
                            onChange={(e) => setNewTagName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleCreateAndAttachTag();
                              }
                            }}
                            placeholder="Thêm thẻ mới..."
                            style={{ height: 28, fontSize: '12px', padding: '2px 8px', width: 124 }}
                          />
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={tagBusy || !newTagName.trim()}
                            onClick={() => void handleCreateAndAttachTag()}
                            style={{ height: 28, padding: '0 8px' }}
                          >
                            <Plus size={12} aria-hidden="true" />
                            <span>Gắn</span>
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="ledger-cell span-2">
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span className="ledger-label">Nội dung chuyển khoản</span>
                        {tx.description && (
                          <CopyButton
                            value={tx.description}
                            label="nội dung chuyển khoản"
                            text="Chép"
                            size="sm"
                            variant="ghost"
                          />
                        )}
                      </div>
                      <div className="ledger-val mono" style={{ fontSize: '13px', marginTop: 2 }}>
                        {tx.description || '—'}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Chuyển đổi / Liên kết Vay & Nợ */}
              <div className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {tx.linked_debt ? (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <span className="badge badge-success" style={{ alignSelf: 'flex-start' }}>
                        {tx.linked_debt.link_role === 'origin'
                          ? `Đã chuyển thành ${tx.linked_debt.direction === 'lend' ? 'Cho vay' : 'Đi vay'}`
                          : `Đã gắn ${tx.linked_debt.direction === 'lend' ? 'Thu nợ' : 'Trả nợ'}`}
                      </span>
                      <span style={{ fontSize: '13px', fontWeight: 600 }}>
                        #{tx.linked_debt.id} · {tx.linked_debt.counterparty_name} — {tx.linked_debt.title}
                      </span>
                      <span style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                        {tx.linked_debt.status === 'settled'
                          ? 'Đã tất toán xong'
                          : `Còn lại: ${formatVND(tx.linked_debt.remaining_amount)}`}
                      </span>
                    </div>
                    {onNavigate && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => {
                          onClose();
                          onNavigate('debts');
                        }}
                      >
                        <span>Mở Sổ Vay / Nợ</span>
                        <ArrowRight size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                ) : (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <span className="field-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <HandCoins size={14} aria-hidden="true" />
                      <span>Chuyển thành Vay / Nợ hoặc Trả nợ</span>
                    </span>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void openDebtPanel('new')}
                      >
                        Tạo khoản {tx.transaction_type === 'debit' ? 'Cho vay' : 'Đi vay'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void openDebtPanel('attach')}
                      >
                        Gắn trả / thu nợ
                      </button>
                    </div>
                  </div>
                )}

                {debtPanelOpen && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 6, borderTop: '1px solid var(--border-subtle)' }}>
                    <div className="segmented" role="group">
                      <button
                        type="button"
                        className={debtMode === 'new' ? 'is-active' : ''}
                        onClick={() => setDebtMode('new')}
                      >
                        Tạo khoản mới
                      </button>
                      <button
                        type="button"
                        className={debtMode === 'attach' ? 'is-active' : ''}
                        onClick={() => setDebtMode('attach')}
                      >
                        Gắn vào khoản đang mở
                      </button>
                    </div>

                    {debtMode === 'new' ? (
                      <>
                        <div className="segmented" role="group">
                          <button
                            type="button"
                            className={debtDirection === 'lend' ? 'is-active' : ''}
                            onClick={() => setDebtDirection('lend')}
                          >
                            Cho vay (Phải thu)
                          </button>
                          <button
                            type="button"
                            className={debtDirection === 'borrow' ? 'is-active' : ''}
                            onClick={() => setDebtDirection('borrow')}
                          >
                            Đi vay (Phải trả)
                          </button>
                        </div>
                        <input
                          type="text"
                          className="input"
                          placeholder="Tên đối tác (VD: Anh Minh)"
                          value={debtCounterparty}
                          onChange={(e) => setDebtCounterparty(e.target.value)}
                        />
                        <input
                          type="text"
                          className="input"
                          placeholder="Nội dung khoản vay"
                          value={debtTitle}
                          onChange={(e) => setDebtTitle(e.target.value)}
                        />
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDebtPanelOpen(false)}>
                            Đóng
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={debtBusy}
                            onClick={() => void handleConvertTxToDebt()}
                          >
                            {debtBusy ? 'Đang lưu...' : `Lưu khoản (${formatVND(tx.amount)})`}
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        {activeDebts.length === 0 ? (
                          <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
                            Chưa có khoản vay/nợ nào đang mở để gắn.
                          </div>
                        ) : (
                          <>
                            <select
                              className="input"
                              value={selectedDebtId}
                              onChange={(e) => setSelectedDebtId(e.target.value)}
                            >
                              {activeDebts.map((d) => (
                                <option key={d.id} value={d.id}>
                                  [{d.direction === 'lend' ? 'Cho vay' : 'Đi vay'}] {d.counterparty_name} — {d.title} (Còn {formatVND(d.remaining_amount)})
                                </option>
                              ))}
                            </select>
                            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDebtPanelOpen(false)}>
                                Đóng
                              </button>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={debtBusy || !selectedDebtId}
                                onClick={() => void handleAttachTxToDebt()}
                              >
                                {debtBusy ? 'Đang gắn...' : `Gắn trả/thu (${formatVND(tx.amount)})`}
                              </button>
                            </div>
                          </>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* Outbound Webhook Delivery Timeline */}
              <div>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: 8,
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <span className="field-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Send size={13} aria-hidden="true" />
                    <span>Lịch sử báo đơn sang Web / Nhóm chat ({tx.deliveries?.length || 0})</span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleRetry()}
                    disabled={retrying || hasInFlightDelivery}
                    title={hasInFlightDelivery ? 'Hệ thống đang gửi báo đơn lần đầu...' : undefined}
                  >
                    <RotateCw size={13} className={retrying ? 'spin-icon' : ''} aria-hidden="true" />
                    <span>{retrying ? 'Đang gửi lại...' : 'Gửi báo đơn lại'}</span>
                  </button>
                </div>

                {!tx.deliveries?.length ? (
                  <div className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <span style={{ color: 'var(--ink-secondary)', fontSize: '13px' }}>
                      Giao dịch này đã lưu an toàn vào sổ, nhưng bạn chưa gắn địa chỉ Web bán hàng / Bot nào để bắn tiếp.
                    </span>
                    {onNavigate && (
                      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => {
                            onClose();
                            onNavigate('webhooks');
                          }}
                        >
                          <span>Gắn Web bán hàng / Bot</span>
                          <ArrowRight size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => {
                            onClose();
                            onNavigate('settings');
                          }}
                        >
                          <span>Bật báo tin qua Telegram</span>
                          <ArrowRight size={13} aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="delivery-timeline">
                    {tx.deliveries.map((d) => {
                      const is2xx = d.response_code !== null && d.response_code >= 200 && d.response_code < 300;
                      const isErr = d.status === 'failed' || d.status === 'dead' || (d.response_code !== null && d.response_code >= 400);
                      const isPendingInit =
                        d.response_code === null &&
                        !d.error_code &&
                        !d.error_message &&
                        d.status === 'pending' &&
                        d.attempt_number === 0;
                      const attemptDt = formatShortDateTime(d.last_attempt_at || d.created_at);

                      return (
                        <div key={d.id} className="timeline-item">
                          <div className="timeline-head">
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <StatusBadge status={d.status} attemptNumber={d.attempt_number} />
                              <strong style={{ fontSize: '13.5px' }}>{d.webhook_name}</strong>
                            </div>

                            <div className="timeline-metrics">
                              <span className={`http-pill${is2xx ? ' is-2xx' : isErr ? ' is-err' : ''}`}>
                                {d.response_code !== null
                                  ? is2xx
                                    ? `Thành công (${d.response_code})`
                                    : `Mã lỗi ${d.response_code}`
                                  : isPendingInit
                                    ? 'Đang gửi...'
                                    : 'Lỗi mạng'}
                              </span>
                              <span className="http-pill">{d.response_time_ms ?? 0} ms</span>
                              <span className="http-pill">Lần #{d.attempt_number}</span>
                            </div>
                          </div>

                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              marginTop: 6,
                              flexWrap: 'wrap',
                            }}
                          >
                            <span
                              className="mono"
                              style={{
                                fontSize: '12px',
                                color: 'var(--ink-secondary)',
                                wordBreak: 'break-all',
                              }}
                            >
                              {d.url}
                            </span>
                            <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                              {attemptDt.date} {attemptDt.time}
                            </span>
                          </div>

                          {(d.error_message || d.response_body) && (
                            <pre
                              className="code-block"
                              style={{ marginTop: 8, padding: '8px 10px', fontSize: '12px', maxHeight: 150 }}
                            >
                              {d.error_message ? `[${d.error_code || 'LỖI'}] ${d.error_message}\n` : ''}
                              {d.response_body || ''}
                            </pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Collapsible Raw Payload Viewer */}
              {tx.raw_data && (
                <details className="raw-details">
                  <summary>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <FileCode2 size={14} aria-hidden="true" />
                      <span>Xem nội dung tin nhắn gốc</span>
                    </span>
                    <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                      {tx.raw_data.length.toLocaleString('vi-VN')} ký tự
                    </span>
                  </summary>
                  <div className="raw-details-body">
                    <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
                      <CopyButton
                        value={tx.raw_data}
                        label="tin nhắn gốc"
                        text="Sao chép"
                        size="sm"
                      />
                    </div>
                    <pre className="code-block" style={{ maxHeight: 240 }}>
                      {prettyRaw}
                    </pre>
                  </div>
                </details>
              )}
            </div>
          )}
        </div>

        <div className="dialog-foot">
          {tx && isEditing ? (
            <>
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => {
                  setIsEditing(false);
                  setDraft(null);
                  setResendWebhooks(false);
                }}
              >
                Huỷ
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving}
                onClick={() => void handleSaveEdit()}
              >
                <Check size={15} aria-hidden="true" />
                <span>
                  {saving ? 'Đang lưu...' : resendWebhooks ? 'Lưu & Báo đơn lại' : 'Lưu thay đổi'}
                </span>
              </button>
            </>
          ) : (
            <>
              {tx && (
                <div style={{ marginRight: 'auto', display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  {!confirmDelete && (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => beginEdit(tx)}
                      >
                        <Pencil size={14} aria-hidden="true" />
                        <span>Sửa giao dịch</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          openBugReport({
                            category: 'parser_mismatch',
                            title: `Giao dịch ${tx.bank_code} tách sai thông tin`,
                            sourceChannel: tx.source,
                            sender: tx.bank_name,
                            sampleText: tx.raw_data || tx.description || '',
                            parsedSummary: JSON.stringify(
                              {
                                bank_code: tx.bank_code,
                                transaction_type: tx.transaction_type,
                                amount: tx.amount,
                                order_id: tx.order_id,
                                reference_code: tx.reference_code,
                                account_number: tx.account_number,
                              },
                              null,
                              2,
                            ),
                          })
                        }
                      >
                        <Bug size={14} aria-hidden="true" />
                        <span>Báo tách sai</span>
                      </button>
                    </>
                  )}
                  {!confirmDelete ? (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => setConfirmDelete(true)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      <span>Xoá giao dịch</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={deleting}
                        onClick={() => void handleDelete()}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        <span>{deleting ? 'Đang xoá...' : 'Chắc chắn xoá?'}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={deleting}
                        onClick={() => setConfirmDelete(false)}
                      >
                        Huỷ
                      </button>
                    </>
                  )}
                </div>
              )}
              {tx && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void unlockAudioEngine();
                      const prefs = loadVoicePrefs();
                      speakVietnamese(
                        buildTransactionTtsPrompt(tx, {
                          includeBank: prefs.includeBank,
                          includeOrder: prefs.includeOrder,
                        }),
                        {
                          rate: prefs.rate,
                          volume: prefs.volume,
                          voicePreset: prefs.voicePreset,
                          playChimeFirst: prefs.chimeEnabled,
                          interruptCurrent: true,
                        },
                      );
                    }}
                  >
                    <Volume2 size={14} aria-hidden="true" />
                    <span>Đọc số tiền</span>
                  </button>
                  {onPrintTransaction && (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => {
                        onClose();
                        onPrintTransaction(tx);
                      }}
                    >
                      <Printer size={14} aria-hidden="true" />
                      <span>In Bill</span>
                    </button>
                  )}
                </div>
              )}
              <button type="button" className="btn" onClick={onClose}>
                Đóng
              </button>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}
