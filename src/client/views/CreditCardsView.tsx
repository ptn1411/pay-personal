import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  CreditCard,
  Layers,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  Trash2,
  Wallet,
} from 'lucide-react';
import { api } from '../api';
import type { ToastTone } from '../components/Toast';
import type { BankAccountRecord, CreditCardSummary } from '../../shared/types';
import { VIETQR_BANKS } from '../../shared/banks';
import { formatVND, normalizeAccountNumber } from '../../shared/vietqr';

interface CreditCardsViewProps {
  refreshTrigger: number;
  onTransactionCreated?: () => void;
  onInspectTransaction?: (txId: number) => void;
  onOpenAccountSettings?: () => void;
  notify: (message: string, tone?: ToastTone) => void;
}

export default function CreditCardsView({
  refreshTrigger,
  onTransactionCreated,
  onInspectTransaction,
  onOpenAccountSettings,
  notify,
}: CreditCardsViewProps) {
  const [cards, setCards] = useState<CreditCardSummary[]>([]);
  const [paymentAccounts, setPaymentAccounts] = useState<BankAccountRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const [repayingCardId, setRepayingCardId] = useState<number | null>(null);
  const [repayAmount, setRepayAmount] = useState('');
  const [repayFromId, setRepayFromId] = useState<string>('');
  const [repayNote, setRepayNote] = useState('');
  const [submittingRepay, setSubmittingRepay] = useState(false);

  const [editingCardId, setEditingCardId] = useState<number | null>(null);
  const [editLimit, setEditLimit] = useState('');
  const [editStmtDay, setEditStmtDay] = useState('25');
  const [editDueDay, setEditDueDay] = useState('10');
  const [editCashbackRate, setEditCashbackRate] = useState('0');
  const [editCashbackCap, setEditCashbackCap] = useState('0');
  const [editReminderEnabled, setEditReminderEnabled] = useState(false);
  const [editReminderDays, setEditReminderDays] = useState('3');
  const [savingCardEdit, setSavingCardEdit] = useState(false);

  const [addingInstCardId, setAddingInstCardId] = useState<number | null>(null);
  const [instTitle, setInstTitle] = useState('');
  const [instTotalAmount, setInstTotalAmount] = useState('');
  const [instMonths, setInstMonths] = useState('6');
  const [instPaidMonths, setInstPaidMonths] = useState('0');
  const [savingInst, setSavingInst] = useState(false);

  const [showAddCard, setShowAddCard] = useState(false);
  const [newCardBank, setNewCardBank] = useState('HSBC');
  const [newCardCustomBankCode, setNewCardCustomBankCode] = useState('');
  const [newCardCustomBankName, setNewCardCustomBankName] = useState('');
  const [newCardNumber, setNewCardNumber] = useState('');
  const [newCardHolder, setNewCardHolder] = useState('');
  const [newCardLimit, setNewCardLimit] = useState('');
  const [newCardStmtDay, setNewCardStmtDay] = useState('25');
  const [newCardDueDay, setNewCardDueDay] = useState('10');
  const [newCardCashbackRate, setNewCardCashbackRate] = useState('');
  const [newCardCashbackCap, setNewCardCashbackCap] = useState('');
  const [newCardAliases, setNewCardAliases] = useState('');
  const [savingNewCard, setSavingNewCard] = useState(false);
  const [newCardReminderEnabled, setNewCardReminderEnabled] = useState(false);
  const [newCardReminderDays, setNewCardReminderDays] = useState('3');
  const [reminderTime, setReminderTime] = useState('08:00');
  const [savingReminderTime, setSavingReminderTime] = useState(false);
  const [autoCreateCards, setAutoCreateCards] = useState(false);
  const [savingAutoCreate, setSavingAutoCreate] = useState(false);
  const [confirmDeleteCardId, setConfirmDeleteCardId] = useState<number | null>(null);
  const [deleteCardWithTx, setDeleteCardWithTx] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [res, settingsRes] = await Promise.all([api.listCreditCards(), api.getSettings().catch(() => null)]);
      if (settingsRes?.data?.credit_card_reminder_time) {
        setReminderTime(settingsRes.data.credit_card_reminder_time);
      }
      if (settingsRes?.data) {
        setAutoCreateCards(Boolean(settingsRes.data.auto_create_credit_cards));
      }
      setCards(res.data.cards || []);
      const payAccs = res.data.payment_accounts || [];
      setPaymentAccounts(payAccs);
      if (payAccs.length > 0 && !repayFromId) {
        const def = payAccs.find((a) => a.is_default) || payAccs[0];
        if (def) setRepayFromId(String(def.id));
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được danh sách thẻ tín dụng', 'error');
    } finally {
      setLoading(false);
    }
  }, [notify, repayFromId]);

  useEffect(() => {
    void loadData();
  }, [loadData, refreshTrigger]);

  const totals = useMemo(() => {
    let totalDebt = 0;
    let totalLimit = 0;
    let totalBilled = 0;
    let totalInstallmentMonthly = 0;
    let totalCashback = 0;
    let dueSoonCount = 0;
    for (const c of cards) {
      totalDebt += c.total_debt;
      totalLimit += c.credit_limit;
      totalBilled += c.billed_amount;
      totalInstallmentMonthly += c.installment_monthly_due;
      totalCashback += c.estimated_cashback;
      if (c.billed_amount > 0 && c.days_until_due >= 0 && c.days_until_due <= 5) {
        dueSoonCount += 1;
      }
    }
    const available = Math.max(0, totalLimit - totalDebt);
    return {
      totalDebt,
      totalLimit,
      totalBilled,
      totalInstallmentMonthly,
      totalCashback,
      available,
      dueSoonCount,
    };
  }, [cards]);

  const openRepay = (summary: CreditCardSummary) => {
    setEditingCardId(null);
    setAddingInstCardId(null);
    setRepayingCardId(summary.card.id);
    const defaultAmt = summary.billed_amount > 0 ? summary.billed_amount : summary.total_debt;
    setRepayAmount(defaultAmt > 0 ? String(defaultAmt) : '');
    setRepayNote('');
  };

  const openEditCard = (summary: CreditCardSummary) => {
    setRepayingCardId(null);
    setAddingInstCardId(null);
    setEditingCardId(summary.card.id);
    setEditLimit(String(summary.credit_limit || 0));
    setEditStmtDay(String(summary.statement_day || 25));
    setEditDueDay(String(summary.payment_due_day ?? 10));
    setEditCashbackRate(String(summary.cashback_rate_pct || 0));
    setEditCashbackCap(String(summary.cashback_cap_monthly || 0));
    setEditReminderEnabled(Boolean(summary.due_reminder_enabled));
    setEditReminderDays(String(summary.due_reminder_days_before ?? 3));
  };

  const handleAddCard = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanNum = normalizeAccountNumber(newCardNumber);
    const resolvedBankCode =
      newCardBank === '__CUSTOM__'
        ? newCardCustomBankCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '')
        : newCardBank;
    const resolvedBankName =
      newCardBank === '__CUSTOM__' ? newCardCustomBankName.trim() || resolvedBankCode : undefined;
    if (!resolvedBankCode || !cleanNum || !newCardHolder.trim()) {
      notify('Vui lòng nhập ngân hàng phát hành, số thẻ và tên chủ thẻ', 'error');
      return;
    }
    setSavingNewCard(true);
    try {
      await api.createBankAccount({
        bank_code: resolvedBankCode,
        bank_name: resolvedBankName,
        account_number: cleanNum,
        account_holder: newCardHolder.trim().toUpperCase(),
        aliases: newCardAliases,
        account_type: 'credit_card',
        credit_limit: Math.max(0, Number(newCardLimit.replace(/[^\d]/g, '') || 0)),
        statement_day: Number(newCardStmtDay || 25),
        payment_due_day: Number(newCardDueDay || 10),
        cashback_rate_pct: Math.max(0, Number(newCardCashbackRate || 0)),
        cashback_cap_monthly: Math.max(0, Number(newCardCashbackCap.replace(/[^\d]/g, '') || 0)),
        due_reminder_enabled: newCardReminderEnabled,
        due_reminder_days_before: Math.max(0, Math.min(30, Math.round(Number(newCardReminderDays || 3)))),
        is_default: false,
      });
      notify('Đã thêm thẻ tín dụng mới');
      setShowAddCard(false);
      setNewCardNumber('');
      setNewCardCustomBankCode('');
      setNewCardCustomBankName('');
      setNewCardHolder('');
      setNewCardLimit('');
      setNewCardAliases('');
      setNewCardCashbackRate('');
      setNewCardCashbackCap('');
      setNewCardReminderEnabled(false);
      setNewCardReminderDays('3');
      await loadData();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thêm được thẻ tín dụng', 'error');
    } finally {
      setSavingNewCard(false);
    }
  };

  const handleToggleAutoCreate = async (next: boolean) => {
    setSavingAutoCreate(true);
    try {
      await api.updateSettings({ auto_create_credit_cards: next });
      setAutoCreateCards(next);
      notify(
        next
          ? 'Đã bật tự động tạo thẻ tín dụng khi phát hiện giao dịch thẻ mới'
          : 'Đã tắt tự động tạo thẻ tín dụng',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không lưu được cấu hình tự tạo thẻ', 'error');
    } finally {
      setSavingAutoCreate(false);
    }
  };

  const handleSaveReminderTime = async () => {
    setSavingReminderTime(true);
    try {
      await api.updateSettings({ credit_card_reminder_time: reminderTime || '08:00' });
      notify(`Đã lưu giờ nhắc hẹn thẻ lúc ${reminderTime || '08:00'} (giờ VN)`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không lưu được giờ nhắc hẹn', 'error');
    } finally {
      setSavingReminderTime(false);
    }
  };

  const handleDeleteCard = async (cardId: number) => {
    try {
      const res = await api.deleteBankAccount(cardId, deleteCardWithTx);
      const delCount = res.data?.deleted_transactions || 0;
      notify(
        deleteCardWithTx
          ? `Đã xóa thẻ tín dụng và ${delCount} giao dịch liên quan`
          : 'Đã xóa thẻ tín dụng (giữ nguyên giao dịch)',
      );
      setConfirmDeleteCardId(null);
      setDeleteCardWithTx(false);
      await loadData();
      if (delCount > 0) onTransactionCreated?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không xóa được thẻ tín dụng', 'error');
    }
  };

  const handleSaveCardEdit = async (e: React.FormEvent, cardId: number) => {
    e.preventDefault();
    setSavingCardEdit(true);
    try {
      await api.updateBankAccount(cardId, {
        account_type: 'credit_card',
        credit_limit: Math.max(0, Number(editLimit || 0)),
        statement_day: Number(editStmtDay || 25),
        payment_due_day: Number(editDueDay || 10),
        cashback_rate_pct: Math.max(0, Number(editCashbackRate || 0)),
        cashback_cap_monthly: Math.max(0, Number(editCashbackCap || 0)),
        due_reminder_enabled: editReminderEnabled,
        due_reminder_days_before: Math.max(0, Math.min(30, Math.round(Number(editReminderDays || 3)))),
      });
      notify('Đã cập nhật thông số thẻ tín dụng');
      setEditingCardId(null);
      await loadData();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không cập nhật được thẻ', 'error');
    } finally {
      setSavingCardEdit(false);
    }
  };

  const handleSubmitRepay = async (e: React.FormEvent, cardId: number) => {
    e.preventDefault();
    const numericAmt = Math.round(Number(repayAmount.replace(/[^\d]/g, '') || 0));
    if (!Number.isFinite(numericAmt) || numericAmt <= 0) {
      notify('Vui lòng nhập số tiền thanh toán hợp lệ', 'error');
      return;
    }
    setSubmittingRepay(true);
    try {
      await api.repayCreditCard(cardId, {
        amount: numericAmt,
        from_account_id: repayFromId ? Number(repayFromId) : null,
        note: repayNote.trim() || undefined,
      });
      notify('Đã ghi nhận thanh toán dư nợ thẻ (tự động ẩn khỏi báo cáo chi tiêu để tránh trùng)');
      setRepayingCardId(null);
      setRepayAmount('');
      setRepayNote('');
      await loadData();
      onTransactionCreated?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi ghi nhận thanh toán thẻ', 'error');
    } finally {
      setSubmittingRepay(false);
    }
  };

  const handleCreateInstallment = async (e: React.FormEvent, cardId: number) => {
    e.preventDefault();
    const amt = Math.round(Number(instTotalAmount.replace(/[^\d]/g, '') || 0));
    const months = Math.trunc(Number(instMonths || 0));
    if (!instTitle.trim() || amt <= 0 || months <= 0) {
      notify('Vui lòng nhập tên khoản trả góp, tổng tiền và số kỳ hợp lệ', 'error');
      return;
    }
    setSavingInst(true);
    try {
      await api.createCreditCardInstallment(cardId, {
        title: instTitle.trim(),
        total_amount: amt,
        total_months: months,
        paid_months: Math.max(0, Math.trunc(Number(instPaidMonths || 0))),
      });
      notify('Đã thêm kế hoạch trả góp 0%');
      setAddingInstCardId(null);
      setInstTitle('');
      setInstTotalAmount('');
      setInstMonths('6');
      setInstPaidMonths('0');
      await loadData();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thêm được trả góp', 'error');
    } finally {
      setSavingInst(false);
    }
  };

  const handleAdvanceInstallment = async (planId: number, recordTx: boolean) => {
    try {
      await api.advanceCreditCardInstallment(planId, recordTx);
      notify(recordTx ? 'Đã ghi nhận 1 kỳ trả góp vào sao kê hiện tại' : 'Đã đánh dấu hoàn thành thêm 1 kỳ trả góp');
      await loadData();
      if (recordTx) onTransactionCreated?.();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi cập nhật kỳ trả góp', 'error');
    }
  };

  const handleDeleteInstallment = async (planId: number) => {
    try {
      await api.deleteCreditCardInstallment(planId);
      notify('Đã xóa kế hoạch trả góp');
      await loadData();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không xóa được kế hoạch trả góp', 'error');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <CreditCard size={18} aria-hidden="true" />
              <span>Quản lý thẻ tín dụng, Trả góp &amp; Hoàn tiền</span>
            </h2>
            <p className="panel-sub">
              Theo dõi kỳ sao kê, dư nợ đã chốt/chưa chốt, trả góp 0%, ước tính cashback và thanh toán dư nợ không tính trùng chi tiêu.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12.5,
                cursor: savingAutoCreate ? 'wait' : 'pointer',
                padding: '4px 10px',
                borderRadius: 8,
                border: '1px solid var(--border-subtle, rgba(148,163,184,0.28))',
                background: autoCreateCards ? 'rgba(16, 185, 129, 0.08)' : 'transparent',
              }}
              title="Khi bật, hệ thống tự động tạo thẻ tín dụng mới nếu nhận được giao dịch thẻ chưa có trong danh sách"
            >
              <input
                type="checkbox"
                checked={autoCreateCards}
                disabled={savingAutoCreate}
                onChange={(e) => void handleToggleAutoCreate(e.target.checked)}
              />
              <span>Tự tạo thẻ nếu phát hiện</span>
            </label>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
              <span style={{ color: 'var(--text-muted)' }}>Giờ nhắc hẹn (VN):</span>
              <input
                type="time"
                className="input mono"
                style={{ width: 'auto', padding: '4px 8px', height: 32 }}
                value={reminderTime}
                onChange={(e) => setReminderTime(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={savingReminderTime}
                onClick={() => void handleSaveReminderTime()}
              >
                {savingReminderTime ? 'Đang lưu...' : 'Lưu giờ'}
              </button>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadData()} disabled={loading}>
              <RefreshCw size={14} className={loading ? 'spin' : ''} aria-hidden="true" />
              <span>Làm mới</span>
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowAddCard((v) => !v)}>
              <Plus size={14} aria-hidden="true" />
              <span>{showAddCard ? 'Đóng form' : 'Thêm thẻ tín dụng'}</span>
            </button>
          </div>
        </div>

        <div className="panel-body">
          <div className="metric-strip">
            <div className="metric-cell">
              <div className="metric-label">
                <span>Tổng dư nợ thẻ</span>
                <CreditCard size={15} style={{ color: 'var(--danger)' }} aria-hidden="true" />
              </div>
              <div className="metric-value" style={{ color: totals.totalDebt > 0 ? 'var(--danger)' : undefined }}>
                {formatVND(totals.totalDebt)}
              </div>
              <div className="metric-foot">Tổng dư nợ hiện tại</div>
            </div>
            <div className="metric-cell">
              <div className="metric-label">
                <span>Đã chốt (Cần thanh toán)</span>
                <Wallet size={15} style={{ color: totals.totalBilled > 0 ? 'var(--warning)' : 'var(--success)' }} aria-hidden="true" />
              </div>
              <div className="metric-value" style={{ color: totals.totalBilled > 0 ? 'var(--warning)' : 'var(--success)' }}>
                {formatVND(totals.totalBilled)}
              </div>
              <div className="metric-foot">Kỳ sao kê hiện tại</div>
            </div>
            <div className="metric-cell">
              <div className="metric-label">
                <span>Trả góp hàng tháng</span>
                <Layers size={15} style={{ color: 'var(--brand)' }} aria-hidden="true" />
              </div>
              <div className="metric-value">{formatVND(totals.totalInstallmentMonthly)}</div>
              <div className="metric-foot">Định kỳ mỗi tháng</div>
            </div>
            <div className="metric-cell">
              <div className="metric-label">
                <span>Hoàn tiền &amp; Hạn thanh toán</span>
                <CalendarClock size={15} style={{ color: totals.dueSoonCount > 0 ? 'var(--danger)' : 'var(--success)' }} aria-hidden="true" />
              </div>
              <div className="metric-value" style={{ color: 'var(--success)' }}>
                +{formatVND(totals.totalCashback)}
              </div>
              <div className="metric-foot">
                {totals.dueSoonCount > 0 ? (
                  <span style={{ color: 'var(--danger)', fontWeight: 600 }}>{totals.dueSoonCount} thẻ sắp đến hạn (≤ 5 ngày)</span>
                ) : (
                  'Không có thẻ sắp đến hạn'
                )}
              </div>
            </div>
          </div>
        </div>
      </section>


      {showAddCard && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h3 style={{ margin: 0, fontSize: 15 }}>Thêm thẻ tín dụng mới</h3>
              <p className="panel-sub">Nhập 4 số cuối thẻ (VD: X9999 hoặc 4895) và alias để hệ thống tự khớp giao dịch.</p>
            </div>
          </div>
          <div className="panel-body">
            <form onSubmit={(e) => void handleAddCard(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Ngân hàng phát hành</span>
                  <select className="select" value={newCardBank} onChange={(e) => setNewCardBank(e.target.value)}>
                    {VIETQR_BANKS.map((b) => (
                      <option key={b.code} value={b.code}>
                        {b.shortName} ({b.code})
                      </option>
                    ))}
                    <option value="__CUSTOM__">+ Nhập ngân hàng / tổ chức khác...</option>
                  </select>
                </label>
                {newCardBank === '__CUSTOM__' && (
                  <>
                    <label className="field">
                      <span className="field-label">Mã ngân hàng / tổ chức</span>
                      <input
                        className="input mono"
                        placeholder="VD: FE_CREDIT, CITIBANK, UOB"
                        value={newCardCustomBankCode}
                        onChange={(e) => setNewCardCustomBankCode(e.target.value.toUpperCase())}
                        required
                      />
                    </label>
                    <label className="field">
                      <span className="field-label">Tên hiển thị</span>
                      <input
                        className="input"
                        placeholder="VD: FE Credit, Citibank"
                        value={newCardCustomBankName}
                        onChange={(e) => setNewCardCustomBankName(e.target.value)}
                      />
                    </label>
                  </>
                )}
                <label className="field">
                  <span className="field-label">Số thẻ / 4 số cuối</span>
                  <input
                    className="input mono"
                    placeholder="VD: X9999 hoặc 4895"
                    value={newCardNumber}
                    onChange={(e) => setNewCardNumber(e.target.value)}
                    required
                  />
                </label>
                <label className="field">
                  <span className="field-label">Chủ thẻ (viết hoa không dấu)</span>
                  <input
                    className="input"
                    placeholder="NGUYEN VAN A"
                    value={newCardHolder}
                    onChange={(e) => setNewCardHolder(e.target.value.toUpperCase())}
                    required
                  />
                </label>
                <label className="field">
                  <span className="field-label">Hạn mức thẻ (VNĐ)</span>
                  <input
                    className="input mono"
                    type="number"
                    min="0"
                    step="100000"
                    placeholder="VD: 50000000"
                    value={newCardLimit}
                    onChange={(e) => setNewCardLimit(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">Ngày chốt sao kê (1–31)</span>
                  <input className="input mono" type="number" min="1" max="31" value={newCardStmtDay} onChange={(e) => setNewCardStmtDay(e.target.value)} />
                </label>
                <label className="field">
                  <span className="field-label">Ngày hạn thanh toán (1–31)</span>
                  <input className="input mono" type="number" min="1" max="31" value={newCardDueDay} onChange={(e) => setNewCardDueDay(e.target.value)} />
                </label>
                <label className="field">
                  <span className="field-label">Hoàn tiền mặc định (%)</span>
                  <input className="input mono" type="number" min="0" max="100" step="0.1" placeholder="VD: 1.5" value={newCardCashbackRate} onChange={(e) => setNewCardCashbackRate(e.target.value)} />
                </label>
                <label className="field">
                  <span className="field-label">Trần hoàn tiền / kỳ (VNĐ)</span>
                  <input className="input mono" type="number" min="0" step="50000" placeholder="VD: 300000" value={newCardCashbackCap} onChange={(e) => setNewCardCashbackCap(e.target.value)} />
                </label>
              </div>
              <label className="field">
                <span className="field-label">Alias / Tên gọi tắt (cách nhau bằng dấu phẩy)</span>
                <input
                  className="input"
                  placeholder="VD: Visa chinh, The an uong"
                  value={newCardAliases}
                  onChange={(e) => setNewCardAliases(e.target.value)}
                />
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAddCard(false)}>Hủy</button>
                <button type="submit" className="btn btn-primary btn-sm" disabled={savingNewCard}>
                  <Plus size={14} aria-hidden="true" />
                  <span>{savingNewCard ? 'Đang lưu...' : 'Lưu thẻ tín dụng'}</span>
                </button>
              </div>
            </form>
          </div>
        </section>
      )}

      {!loading && cards.length === 0 ? (
        <section className="panel">
          <div className="panel-body" style={{ textAlign: 'center', padding: '36px 20px' }}>
            <CreditCard size={34} style={{ opacity: 0.45, marginBottom: 10 }} aria-hidden="true" />
            <h3 style={{ margin: '0 0 6px' }}>Chưa có thẻ tín dụng nào được cấu hình</h3>
            <p className="panel-sub" style={{ maxWidth: 520, margin: '0 auto 16px' }}>
              Vào <strong>Cài đặt → Tài khoản ngân hàng</strong>, chọn loại tài khoản là <strong>Thẻ tín dụng</strong> rồi nhập 4 số cuối thẻ, hạn mức và ngày chốt sao kê.
            </p>
            <div style={{ display: 'flex', justifyContent: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary" onClick={() => setShowAddCard(true)}>
                <Plus size={15} aria-hidden="true" />
                <span>Thêm thẻ tín dụng ngay</span>
              </button>
              {onOpenAccountSettings && (
                <button type="button" className="btn btn-secondary" onClick={onOpenAccountSettings}>
                  <span>Mở Cài đặt tài khoản</span>
                </button>
              )}
            </div>
          </div>
        </section>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))', gap: 16 }}>
          {cards.map((item) => {
            const { card } = item;
            const tail = card.account_number.slice(-4);
            const utilColor =
              item.utilization_pct >= 70
                ? 'var(--danger)'
                : item.utilization_pct >= 30
                  ? 'var(--warning)'
                  : 'var(--success)';
            const isRepaying = repayingCardId === card.id;
            const isEditing = editingCardId === card.id;
            const isAddingInst = addingInstCardId === card.id;
            const dueWarning = item.billed_amount > 0 && item.days_until_due >= 0 && item.days_until_due <= 5;

            return (
              <section key={card.id} className="panel" style={{ display: 'flex', flexDirection: 'column' }}>
                <div className="panel-header">
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: '15px' }}>{card.bank_name}</strong>
                      <span className="pill mono">*{tail}</span>
                      {dueWarning && (
                        <span className="pill" style={{ background: 'rgba(239, 68, 68, 0.14)', color: 'var(--danger)' }}>
                          <AlertTriangle size={12} aria-hidden="true" />
                          <span>{item.days_until_due === 0 ? 'Hạn hôm nay' : `Còn ${item.days_until_due} ngày`}</span>
                        </span>
                      )}
                    </div>
                    <div className="panel-sub" style={{ marginTop: 4 }}>
                      {card.account_holder}
                      {card.aliases && card.aliases.length > 0 ? ` · Alias: ${card.aliases.join(', ')}` : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      title="Chỉnh thông số thẻ"
                      onClick={() => (isEditing ? setEditingCardId(null) : openEditCard(item))}
                    >
                      <Settings2 size={13} aria-hidden="true" />
                    </button>
                    {confirmDeleteCardId === card.id ? (
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                          <input
                            type="checkbox"
                            checked={deleteCardWithTx}
                            onChange={(e) => setDeleteCardWithTx(e.target.checked)}
                          />
                          <span>Xoá cả GD liên quan</span>
                        </label>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => void handleDeleteCard(card.id)}
                        >
                          Xác nhận xoá
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => {
                            setConfirmDeleteCardId(null);
                            setDeleteCardWithTx(false);
                          }}
                        >
                          Huỷ
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        title="Xoá thẻ tín dụng"
                        onClick={() => {
                          setDeleteCardWithTx(false);
                          setConfirmDeleteCardId(card.id);
                        }}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => (isRepaying ? setRepayingCardId(null) : openRepay(item))}
                    >
                      <Wallet size={13} aria-hidden="true" />
                      <span>{isRepaying ? 'Đóng' : 'Thanh toán'}</span>
                    </button>
                  </div>
                </div>

                <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, marginBottom: 6 }}>
                      <span>
                        Dư nợ hiện tại: <strong>{formatVND(item.total_debt)}</strong>
                      </span>
                      <span className="mono">
                        {item.credit_limit > 0
                          ? `${item.utilization_pct}% / ${formatVND(item.credit_limit)}`
                          : 'Chưa đặt hạn mức'}
                      </span>
                    </div>
                    {item.credit_limit > 0 && (
                      <div
                        style={{
                          height: 8,
                          borderRadius: 999,
                          background: 'var(--border-subtle, rgba(148,163,184,0.2))',
                          overflow: 'hidden',
                        }}
                      >
                        <div
                          style={{
                            width: `${Math.min(100, item.utilization_pct)}%`,
                            height: '100%',
                            background: utilColor,
                            transition: 'width 0.25s ease',
                          }}
                        />
                      </div>
                    )}
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                      gap: 10,
                      fontSize: 13,
                    }}
                  >
                    <div className="kpi-card" style={{ padding: '10px 12px' }}>
                      <div className="kpi-label">Đã chốt (Cần trả)</div>
                      <div style={{ fontWeight: 700, fontSize: 15, color: item.billed_amount > 0 ? 'var(--warning)' : 'var(--success)' }}>
                        {formatVND(item.billed_amount)}
                      </div>
                    </div>
                    <div className="kpi-card" style={{ padding: '10px 12px' }}>
                      <div className="kpi-label">Chưa chốt (Kỳ này)</div>
                      <div style={{ fontWeight: 700, fontSize: 15 }}>{formatVND(item.unbilled_amount)}</div>
                    </div>
                  </div>

                  {(item.cashback_rate_pct > 0 || item.installment_remaining_total > 0) && (
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 12.5 }}>
                      {item.cashback_rate_pct > 0 && (
                        <span className="pill" style={{ background: 'rgba(16, 185, 129, 0.12)', color: 'var(--success)' }}>
                          <Sparkles size={12} aria-hidden="true" />
                          <span>
                            Hoàn tiền {item.cashback_rate_pct}%: +{formatVND(item.estimated_cashback)}
                          </span>
                        </span>
                      )}
                      {item.installment_remaining_total > 0 && (
                        <span className="pill">
                          <Layers size={12} aria-hidden="true" />
                          <span>
                            Trả góp còn: {formatVND(item.installment_remaining_total)} ({formatVND(item.installment_monthly_due)}/tháng)
                          </span>
                        </span>
                      )}
                    </div>
                  )}

                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, color: 'var(--text-muted)', flexWrap: 'wrap', gap: 6 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <CalendarClock size={13} aria-hidden="true" />
                      Chốt ngày {item.statement_day} ({item.statement_date})
                    </span>
                    <span>
                      Hạn trả: <strong>{item.due_date}</strong>
                      {' · '}
                      <span style={{ color: item.due_reminder_enabled ? 'var(--primary)' : 'var(--text-muted)' }}>
                        {item.due_reminder_enabled
                          ? `Nhắc trước ${item.due_reminder_days_before} ngày (${reminderTime})`
                          : 'Tắt nhắc hẹn'}
                      </span>
                    </span>
                  </div>

                  {isEditing && (
                    <form
                      onSubmit={(e) => void handleSaveCardEdit(e, card.id)}
                      style={{
                        border: '1px solid var(--border-subtle, rgba(148,163,184,0.28))',
                        borderRadius: 10,
                        padding: 12,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 10,
                      }}
                    >
                      <div style={{ fontSize: 13, fontWeight: 600 }}>Cấu hình thẻ &amp; Hoàn tiền</div>
                      <div className="form-grid">
                        <label className="field">
                          <span className="field-label">Hạn mức (VNĐ)</span>
                          <input className="input mono" type="number" min="0" step="100000" value={editLimit} onChange={(e) => setEditLimit(e.target.value)} />
                        </label>
                        <label className="field">
                          <span className="field-label">Ngày chốt sao kê</span>
                          <input className="input mono" type="number" min="1" max="31" value={editStmtDay} onChange={(e) => setEditStmtDay(e.target.value)} />
                        </label>
                        <label className="field">
                          <span className="field-label">Ngày hạn thanh toán</span>
                          <input className="input mono" type="number" min="1" max="31" value={editDueDay} onChange={(e) => setEditDueDay(e.target.value)} />
                        </label>
                        <label className="field">
                          <span className="field-label">Hoàn tiền (%)</span>
                          <input className="input mono" type="number" min="0" max="100" step="0.1" value={editCashbackRate} onChange={(e) => setEditCashbackRate(e.target.value)} />
                        </label>
                        <label className="field">
                          <span className="field-label">Trần hoàn tiền / kỳ</span>
                          <input className="input mono" type="number" min="0" step="50000" value={editCashbackCap} onChange={(e) => setEditCashbackCap(e.target.value)} />
                        </label>
                        <label className="field">
                          <span className="field-label">Nhắc hạn qua Telegram</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 38 }}>
                            <input
                              type="checkbox"
                              checked={editReminderEnabled}
                              onChange={(e) => setEditReminderEnabled(e.target.checked)}
                            />
                            <span style={{ fontSize: 13 }}>Bật nhắc hẹn cho thẻ này</span>
                          </div>
                        </label>
                        {editReminderEnabled && (
                          <label className="field">
                            <span className="field-label">Nhắc trước hạn (ngày)</span>
                            <input
                              className="input mono"
                              type="number"
                              min="0"
                              max="30"
                              value={editReminderDays}
                              onChange={(e) => setEditReminderDays(e.target.value)}
                            />
                          </label>
                        )}
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditingCardId(null)}>Hủy</button>
                        <button type="submit" className="btn btn-primary btn-sm" disabled={savingCardEdit}>
                          {savingCardEdit ? 'Đang lưu...' : 'Lưu thông số'}
                        </button>
                      </div>
                    </form>
                  )}

                  {isRepaying && (
                    <form
                      onSubmit={(e) => void handleSubmitRepay(e, card.id)}
                      style={{
                        border: '1px solid var(--border-subtle, rgba(148,163,184,0.28))',
                        borderRadius: 10,
                        padding: 12,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 10,
                        background: 'var(--surface-elevated, rgba(15,23,42,0.03))',
                      }}
                    >
                      <div style={{ fontSize: 13, fontWeight: 600 }}>Ghi nhận thanh toán dư nợ thẻ</div>
                      <div className="form-grid">
                        <label className="field">
                          <span className="field-label">Số tiền thanh toán (VNĐ)</span>
                          <input
                            className="input mono"
                            type="number"
                            min="1000"
                            step="1000"
                            value={repayAmount}
                            onChange={(e) => setRepayAmount(e.target.value)}
                            required
                          />
                        </label>
                        <label className="field">
                          <span className="field-label">Trừ từ tài khoản (tuỳ chọn)</span>
                          <select
                            className="input"
                            value={repayFromId}
                            onChange={(e) => setRepayFromId(e.target.value)}
                          >
                            <option value="">Chỉ ghi giảm nợ thẻ</option>
                            {paymentAccounts.map((acc) => (
                              <option key={acc.id} value={acc.id}>
                                {acc.bank_name} · *{acc.account_number.slice(-4)} ({acc.account_holder})
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      <label className="field">
                        <span className="field-label">Ghi chú</span>
                        <input
                          className="input"
                          placeholder="VD: Thanh toán sao kê tháng này"
                          value={repayNote}
                          onChange={(e) => setRepayNote(e.target.value)}
                        />
                      </label>
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRepayingCardId(null)}>
                          Hủy
                        </button>
                        <button type="submit" className="btn btn-primary btn-sm" disabled={submittingRepay}>
                          <CheckCircle2 size={13} aria-hidden="true" />
                          <span>{submittingRepay ? 'Đang lưu...' : 'Xác nhận thanh toán'}</span>
                        </button>
                      </div>
                    </form>
                  )}

                  {/* Trả góp 0% */}
                  <div style={{ borderTop: '1px solid var(--border-subtle, rgba(148,163,184,0.2))', paddingTop: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                      <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-muted)' }}>
                        Kế hoạch trả góp ({item.installments.filter((p) => p.status === 'active').length} đang chạy)
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setRepayingCardId(null);
                          setEditingCardId(null);
                          setAddingInstCardId(isAddingInst ? null : card.id);
                        }}
                      >
                        <Plus size={12} aria-hidden="true" />
                        <span>{isAddingInst ? 'Đóng' : 'Thêm trả góp'}</span>
                      </button>
                    </div>

                    {isAddingInst && (
                      <form
                        onSubmit={(e) => void handleCreateInstallment(e, card.id)}
                        style={{
                          border: '1px solid var(--border-subtle, rgba(148,163,184,0.28))',
                          borderRadius: 8,
                          padding: 10,
                          marginBottom: 8,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        <input
                          className="input"
                          placeholder="Tên khoản trả góp (VD: Mua Laptop)"
                          value={instTitle}
                          onChange={(e) => setInstTitle(e.target.value)}
                          required
                        />
                        <div className="form-grid">
                          <input
                            className="input mono"
                            type="number"
                            min="10000"
                            step="10000"
                            placeholder="Tổng tiền (VNĐ)"
                            value={instTotalAmount}
                            onChange={(e) => setInstTotalAmount(e.target.value)}
                            required
                          />
                          <input
                            className="input mono"
                            type="number"
                            min="2"
                            max="60"
                            placeholder="Số tháng"
                            value={instMonths}
                            onChange={(e) => setInstMonths(e.target.value)}
                            required
                          />
                          <input
                            className="input mono"
                            type="number"
                            min="0"
                            placeholder="Đã trả (kỳ)"
                            value={instPaidMonths}
                            onChange={(e) => setInstPaidMonths(e.target.value)}
                          />
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                          <button type="submit" className="btn btn-primary btn-sm" disabled={savingInst}>
                            {savingInst ? 'Đang lưu...' : 'Lưu trả góp'}
                          </button>
                        </div>
                      </form>
                    )}

                    {item.installments.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {item.installments.map((plan) => (
                          <div
                            key={plan.id}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: 8,
                              fontSize: 12.5,
                              padding: '6px 8px',
                              borderRadius: 8,
                              background: 'var(--surface-elevated, rgba(148,163,184,0.08))',
                            }}
                          >
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {plan.title}
                              </div>
                              <div style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>
                                {plan.paid_months}/{plan.total_months} kỳ · {formatVND(plan.monthly_amount)}/tháng
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexShrink: 0 }}>
                              {plan.status === 'active' && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  title="Đánh dấu xong 1 kỳ và ghi vào sao kê hiện tại"
                                  onClick={() => void handleAdvanceInstallment(plan.id, true)}
                                >
                                  +1 kỳ
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                title="Xóa kế hoạch trả góp"
                                onClick={() => void handleDeleteInstallment(plan.id)}
                              >
                                <Trash2 size={12} aria-hidden="true" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {item.recent_transactions.length > 0 && (
                    <div style={{ borderTop: '1px solid var(--border-subtle, rgba(148,163,184,0.2))', paddingTop: 10 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 6 }}>
                        Giao dịch thẻ gần đây
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {item.recent_transactions.slice(0, 5).map((tx) => (
                          <button
                            key={tx.id}
                            type="button"
                            onClick={() => onInspectTransaction?.(tx.id)}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: 8,
                              padding: '6px 8px',
                              borderRadius: 8,
                              border: 'none',
                              background: 'transparent',
                              cursor: 'pointer',
                              textAlign: 'left',
                              width: '100%',
                              color: 'inherit',
                            }}
                          >
                            <span style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {tx.description || '(Không có nội dung)'}
                            </span>
                            <span
                              className="mono"
                              style={{
                                fontSize: 12.5,
                                fontWeight: 600,
                                whiteSpace: 'nowrap',
                                color: tx.transaction_type === 'debit' ? 'var(--danger)' : 'var(--success)',
                              }}
                            >
                              {tx.transaction_type === 'debit' ? '-' : '+'}
                              {formatVND(tx.amount)}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
