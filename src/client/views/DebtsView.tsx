import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  BarChart3,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  Edit3,
  HandCoins,
  Plus,
  QrCode,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { BankAccountRecord, DebtDirection, DebtRecord, DebtSummary } from '../../shared/types';
import { buildVietQRImageUrl, formatVND } from '../../shared/vietqr';
import { api } from '../api';
import { useToast } from '../components/Toast';

interface DebtsViewProps {
  refreshTrigger: number;
  onTransactionCreated?: () => void;
  onOpenSettings?: (section?: 'accounts') => void;
}

function todayLocalIso(): string {
  const now = new Date(Date.now() + 7 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

function addDaysIso(baseIso: string, days: number): string {
  const d = new Date(`${baseIso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return baseIso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function formatViDate(iso?: string | null): string {
  if (!iso) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-');
  if (!y || !m || !d) return iso;
  return `${d}/${m}/${y}`;
}

function estimateSimpleInterest(debt: DebtRecord): number {
  if (!debt.interest_rate || debt.interest_rate <= 0 || debt.remaining_amount <= 0) return 0;
  const start = new Date(`${debt.started_at.slice(0, 10)}T00:00:00Z`);
  const end = new Date(`${todayLocalIso()}T00:00:00Z`);
  const days = Math.max(0, Math.floor((end.getTime() - start.getTime()) / 86400000));
  if (days <= 0) return 0;
  return Math.round((debt.remaining_amount * (debt.interest_rate / 100) * days) / 365);
}

const EMPTY_SUMMARY: DebtSummary = {
  total_lend_principal: 0,
  total_lend_remaining: 0,
  total_borrow_principal: 0,
  total_borrow_remaining: 0,
  net_balance: 0,
  open_lend_count: 0,
  open_borrow_count: 0,
  overdue_count: 0,
  due_soon_count: 0,
  settled_count: 0,
};

export default function DebtsView({ refreshTrigger, onTransactionCreated, onOpenSettings }: DebtsViewProps) {
  const { notify } = useToast();

  const [items, setItems] = useState<DebtRecord[]>([]);
  const [summary, setSummary] = useState<DebtSummary>(EMPTY_SUMMARY);
  const [loading, setLoading] = useState(true);
  const [bankAccounts, setBankAccounts] = useState<BankAccountRecord[]>([]);

  // Filters
  const [viewMode, setViewMode] = useState<'list' | 'people' | 'report'>('list');
  const [directionFilter, setDirectionFilter] = useState<'all' | 'lend' | 'borrow'>('all');
  const [statusFilter, setStatusFilter] = useState<'active' | 'overdue' | 'due_soon' | 'settled' | 'cancelled' | 'all'>('active');
  const [searchQuery, setSearchQuery] = useState('');

  // Create / Edit Modal
  const formDialogRef = useRef<HTMLDialogElement>(null);
  const [editingDebt, setEditingDebt] = useState<DebtRecord | null>(null);
  const [formDirection, setFormDirection] = useState<DebtDirection>('lend');
  const [formCounterparty, setFormCounterparty] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formTitle, setFormTitle] = useState('');
  const [formPrincipal, setFormPrincipal] = useState('');
  const [formInterestRate, setFormInterestRate] = useState('0');
  const [formStartedAt, setFormStartedAt] = useState(() => todayLocalIso());
  const [formDueDate, setFormDueDate] = useState('');
  const [formNote, setFormNote] = useState('');
  const [formCreateTx, setFormCreateTx] = useState(false);
  const [savingForm, setSavingForm] = useState(false);

  // Payment Modal
  const payDialogRef = useRef<HTMLDialogElement>(null);
  const [payingDebt, setPayingDebt] = useState<DebtRecord | null>(null);
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate] = useState(() => todayLocalIso());
  const [payNote, setPayNote] = useState('');
  const [payCreateTx, setPayCreateTx] = useState(true);
  const [savingPay, setSavingPay] = useState(false);

  // Detail Modal
  const detailDialogRef = useRef<HTMLDialogElement>(null);
  const [detailDebt, setDetailDebt] = useState<DebtRecord | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // QR Modal
  const qrDialogRef = useRef<HTMLDialogElement>(null);
  const [qrDebt, setQrDebt] = useState<DebtRecord | null>(null);

  const loadDebts = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listDebts({
        direction: directionFilter === 'all' ? undefined : directionFilter,
        status: statusFilter === 'all' ? undefined : statusFilter,
        q: searchQuery.trim() || undefined,
      });
      setItems(res.items || []);
      setSummary(res.summary || EMPTY_SUMMARY);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể tải danh sách vay/nợ', 'error');
    } finally {
      setLoading(false);
    }
  }, [directionFilter, statusFilter, searchQuery, notify]);

  useEffect(() => {
    void loadDebts();
  }, [loadDebts, refreshTrigger]);

  useEffect(() => {
    void api
      .listBankAccounts()
      .then((res: { data: BankAccountRecord[] }) => setBankAccounts(res.data || []))
      .catch(() => {});
  }, [refreshTrigger]);

  const defaultBank = useMemo(
    () => bankAccounts.find((b) => b.is_default) || bankAccounts[0] || null,
    [bankAccounts],
  );

  const groupedByPerson = useMemo(() => {
    const map = new Map<
      string,
      {
        name: string;
        phone: string;
        lendRemaining: number;
        borrowRemaining: number;
        activeCount: number;
        settledCount: number;
        debts: DebtRecord[];
      }
    >();
    for (const d of items) {
      const key = d.counterparty_name.trim().toLowerCase();
      const existing = map.get(key) || {
        name: d.counterparty_name,
        phone: d.counterparty_phone,
        lendRemaining: 0,
        borrowRemaining: 0,
        activeCount: 0,
        settledCount: 0,
        debts: [],
      };
      if (!existing.phone && d.counterparty_phone) existing.phone = d.counterparty_phone;
      if (d.status === 'open' || d.status === 'partial') {
        existing.activeCount += 1;
        if (d.direction === 'lend') existing.lendRemaining += d.remaining_amount;
        else existing.borrowRemaining += d.remaining_amount;
      } else if (d.status === 'settled') {
        existing.settledCount += 1;
      }
      existing.debts.push(d);
      map.set(key, existing);
    }
    return Array.from(map.values()).sort(
      (a, b) => b.lendRemaining + b.borrowRemaining - (a.lendRemaining + a.borrowRemaining),
    );
  }, [items]);

  const openCreateModal = (presetDirection: DebtDirection = 'lend') => {
    setEditingDebt(null);
    setFormDirection(presetDirection);
    setFormCounterparty('');
    setFormPhone('');
    setFormTitle('');
    setFormPrincipal('');
    setFormInterestRate('0');
    setFormStartedAt(todayLocalIso());
    setFormDueDate('');
    setFormNote('');
    setFormCreateTx(false);
    formDialogRef.current?.showModal();
  };

  const openEditModal = (debt: DebtRecord) => {
    setEditingDebt(debt);
    setFormDirection(debt.direction);
    setFormCounterparty(debt.counterparty_name);
    setFormPhone(debt.counterparty_phone || '');
    setFormTitle(debt.title);
    setFormPrincipal(String(debt.principal_amount));
    setFormInterestRate(String(debt.interest_rate || 0));
    setFormStartedAt(debt.started_at.slice(0, 10));
    setFormDueDate(debt.due_date ? debt.due_date.slice(0, 10) : '');
    setFormNote(debt.note || '');
    setFormCreateTx(false);
    formDialogRef.current?.showModal();
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const principal = Math.round(Number(formPrincipal.replace(/[^\d.-]/g, '')));
    if (!formCounterparty.trim() || !formTitle.trim() || !Number.isFinite(principal) || principal <= 0) {
      notify('Vui lòng nhập đầy đủ tên đối tác, tiêu đề và số tiền lớn hơn 0', 'error');
      return;
    }
    setSavingForm(true);
    try {
      if (editingDebt) {
        const updated = await api.updateDebt(editingDebt.id, {
          direction: formDirection,
          counterparty_name: formCounterparty.trim(),
          counterparty_phone: formPhone.trim(),
          title: formTitle.trim(),
          principal_amount: principal,
          interest_rate: Math.max(0, Number(formInterestRate) || 0),
          started_at: formStartedAt,
          due_date: formDueDate ? formDueDate : null,
          note: formNote.trim(),
        });
        if (detailDebt?.id === editingDebt.id) setDetailDebt(updated);
        notify('Đã cập nhật khoản vay/nợ!');
      } else {
        await api.createDebt({
          direction: formDirection,
          counterparty_name: formCounterparty.trim(),
          counterparty_phone: formPhone.trim(),
          title: formTitle.trim(),
          principal_amount: principal,
          interest_rate: Math.max(0, Number(formInterestRate) || 0),
          started_at: formStartedAt,
          due_date: formDueDate ? formDueDate : null,
          note: formNote.trim(),
          create_transaction: formCreateTx,
        });
        notify(formCreateTx ? 'Đã tạo khoản vay/nợ và ghi vào Sổ giao dịch!' : 'Đã tạo khoản vay/nợ mới!');
        if (formCreateTx) onTransactionCreated?.();
      }
      formDialogRef.current?.close();
      await loadDebts();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lưu khoản vay/nợ thất bại', 'error');
    } finally {
      setSavingForm(false);
    }
  };

  const openPayModal = (debt: DebtRecord) => {
    setPayingDebt(debt);
    setPayAmount(String(Math.max(0, Math.round(debt.remaining_amount))));
    setPayDate(todayLocalIso());
    setPayNote('');
    setPayCreateTx(true);
    payDialogRef.current?.showModal();
  };

  const handleConfirmPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payingDebt) return;
    const amount = Math.round(Number(payAmount.replace(/[^\d.-]/g, '')));
    if (!Number.isFinite(amount) || amount <= 0) {
      notify('Số tiền trả/thu phải lớn hơn 0', 'error');
      return;
    }
    setSavingPay(true);
    try {
      const updated = await api.addDebtPayment(payingDebt.id, {
        amount,
        paid_at: payDate,
        note: payNote.trim(),
        create_transaction: payCreateTx,
      });
      if (detailDebt?.id === payingDebt.id) setDetailDebt(updated);
      payDialogRef.current?.close();
      notify(
        updated.status === 'settled'
          ? 'Đã tất toán khoản vay/nợ!'
          : payingDebt.direction === 'lend'
            ? 'Đã ghi nhận thu nợ!'
            : 'Đã ghi nhận trả nợ!',
      );
      if (payCreateTx) onTransactionCreated?.();
      await loadDebts();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể ghi nhận thanh toán', 'error');
    } finally {
      setSavingPay(false);
    }
  };

  const openDetailModal = async (debt: DebtRecord) => {
    setDetailDebt(debt);
    setLoadingDetail(true);
    detailDialogRef.current?.showModal();
    try {
      const full = await api.getDebt(debt.id);
      setDetailDebt(full);
    } catch {
      // keep summary item
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleDeletePayment = async (debtId: number, paymentId: number) => {
    try {
      const updated = await api.deleteDebtPayment(debtId, paymentId);
      setDetailDebt(updated);
      notify('Đã xoá đợt thanh toán và cập nhật lại số dư.');
      await loadDebts();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể xoá đợt thanh toán', 'error');
    }
  };

  const handleToggleCancel = async (debt: DebtRecord) => {
    const nextStatus = debt.status === 'cancelled' ? 'open' : 'cancelled';
    try {
      const updated = await api.updateDebt(debt.id, { status: nextStatus });
      if (detailDebt?.id === debt.id) setDetailDebt(updated);
      notify(nextStatus === 'cancelled' ? 'Đã huỷ theo dõi khoản này.' : 'Đã mở lại theo dõi khoản này.');
      await loadDebts();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật trạng thái thất bại', 'error');
    }
  };

  const handleDeleteDebt = async (debt: DebtRecord) => {
    try {
      await api.deleteDebt(debt.id);
      if (detailDebt?.id === debt.id) detailDialogRef.current?.close();
      notify('Đã xoá khoản vay/nợ.');
      await loadDebts();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xoá khoản vay/nợ thất bại', 'error');
    }
  };

  const openQrModal = (debt: DebtRecord) => {
    setQrDebt(debt);
    qrDialogRef.current?.showModal();
  };

  const qrContent = qrDebt ? `Thu no ${qrDebt.counterparty_name} ${qrDebt.title}`.slice(0, 50) : '';
  const qrImageUrl =
    qrDebt && defaultBank
      ? buildVietQRImageUrl({
          bankCode: defaultBank.bank_code,
          accountNumber: defaultBank.account_number,
          accountHolder: defaultBank.account_holder,
          amount: Math.max(0, Math.round(qrDebt.remaining_amount)),
          addInfo: qrContent,
        })
      : '';

  const csvUrl = api.exportDebtsCsvUrl({
    direction: directionFilter === 'all' ? undefined : directionFilter,
    status: statusFilter === 'all' ? undefined : statusFilter,
    q: searchQuery.trim() || undefined,
  });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* KPI Overview (native metric-strip) */}
      <div className="metric-strip">
        <div className="metric-cell">
          <div className="metric-label">
            <span>Đang cho vay (Phải thu)</span>
            <ArrowUpRight size={15} style={{ color: 'var(--success)' }} aria-hidden="true" />
          </div>
          <div className="metric-value" style={{ color: 'var(--success)' }}>
            {formatVND(summary.total_lend_remaining)}
          </div>
          <div className="metric-foot">{summary.open_lend_count} khoản đang chờ thu</div>
        </div>

        <div className="metric-cell">
          <div className="metric-label">
            <span>Đang đi vay (Phải trả)</span>
            <ArrowDownLeft size={15} style={{ color: 'var(--danger)' }} aria-hidden="true" />
          </div>
          <div className="metric-value" style={{ color: 'var(--danger)' }}>
            {formatVND(summary.total_borrow_remaining)}
          </div>
          <div className="metric-foot">{summary.open_borrow_count} khoản đang cần trả</div>
        </div>

        <div className="metric-cell">
          <div className="metric-label">
            <span>Cân đối công nợ ròng</span>
            <HandCoins size={15} style={{ color: 'var(--brand)' }} aria-hidden="true" />
          </div>
          <div
            className="metric-value"
            style={{ color: summary.net_balance >= 0 ? 'var(--success)' : 'var(--danger)' }}
          >
            {summary.net_balance >= 0 ? '+' : ''}
            {formatVND(summary.net_balance)}
          </div>
          <div className="metric-foot">
            {summary.net_balance >= 0 ? 'Phải thu lớn hơn phải trả' : 'Phải trả lớn hơn phải thu'}
          </div>
        </div>

        <div className="metric-cell">
          <div className="metric-label">
            <span>Theo dõi hạn trả</span>
            <Clock size={15} style={{ color: summary.overdue_count > 0 ? 'var(--danger)' : 'var(--warning)' }} aria-hidden="true" />
          </div>
          <div className="metric-value">
            {summary.overdue_count > 0 ? (
              <span style={{ color: 'var(--danger)' }}>{summary.overdue_count} quá hạn</span>
            ) : (
              <span>{summary.due_soon_count} sắp hạn</span>
            )}
          </div>
          <div className="metric-foot">
            {summary.due_soon_count} sắp hạn (7 ngày) · {summary.settled_count} tất toán
          </div>
        </div>
      </div>

      {/* Filter & Action Toolbar */}
      <section className="panel">
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <div className="segmented" role="group" aria-label="Chế độ xem" style={{ flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={viewMode === 'list' ? 'is-active' : ''}
                  onClick={() => setViewMode('list')}
                >
                  Danh sách khoản
                </button>
                <button
                  type="button"
                  className={viewMode === 'people' ? 'is-active' : ''}
                  onClick={() => setViewMode('people')}
                >
                  <Users size={14} aria-hidden="true" />
                  <span>Theo người ({groupedByPerson.length})</span>
                </button>
                <button
                  type="button"
                  className={viewMode === 'report' ? 'is-active' : ''}
                  onClick={() => setViewMode('report')}
                >
                  <BarChart3 size={14} aria-hidden="true" />
                  <span>Biểu đồ</span>
                </button>
              </div>

              <div className="segmented" role="group" aria-label="Phân loại vay nợ">
                <button
                  type="button"
                  className={directionFilter === 'all' ? 'is-active' : ''}
                  onClick={() => setDirectionFilter('all')}
                >
                  Tất cả
                </button>
                <button
                  type="button"
                  className={directionFilter === 'lend' ? 'is-active' : ''}
                  onClick={() => setDirectionFilter('lend')}
                >
                  Cho vay
                </button>
                <button
                  type="button"
                  className={directionFilter === 'borrow' ? 'is-active' : ''}
                  onClick={() => setDirectionFilter('borrow')}
                >
                  Đi vay
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <a href={csvUrl} className="btn btn-secondary btn-sm" download>
                <Download size={14} aria-hidden="true" />
                <span>Xuất CSV</span>
              </a>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => openCreateModal('lend')}>
                <Plus size={14} aria-hidden="true" />
                <span>Thêm khoản vay / nợ</span>
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
            <div style={{ position: 'relative', flex: '1 1 240px', minWidth: 200 }}>
              <Search
                size={15}
                aria-hidden="true"
                style={{ position: 'absolute', left: 11, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-muted)' }}
              />
              <input
                type="text"
                className="input"
                style={{ paddingLeft: 34 }}
                placeholder="Tìm tên người, SĐT, nội dung khoản vay..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <select
              className="input"
              style={{ width: 'auto', minWidth: 185 }}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
              aria-label="Lọc trạng thái khoản vay"
            >
              <option value="active">Đang theo dõi (Chưa xong)</option>
              <option value="overdue">Quá hạn trả</option>
              <option value="due_soon">Sắp đến hạn (7 ngày)</option>
              <option value="settled">Đã tất toán</option>
              <option value="cancelled">Đã huỷ</option>
              <option value="all">Tất cả trạng thái</option>
            </select>
          </div>
        </div>
      </section>

      {/* Main Content */}
      {loading ? (
        <div className="panel">
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="skeleton" style={{ width: '40%', height: 20 }} />
            <div className="skeleton" style={{ width: '100%', height: 74 }} />
            <div className="skeleton" style={{ width: '100%', height: 74 }} />
          </div>
        </div>
      ) : items.length === 0 ? (
        <section className="panel">
          <div className="panel-body empty-state">
            <HandCoins size={34} style={{ color: 'var(--ink-muted)' }} aria-hidden="true" />
            <div style={{ fontWeight: 600 }}>Chưa có khoản vay / nợ nào khớp bộ lọc</div>
            <div style={{ fontSize: '13px', color: 'var(--ink-secondary)', maxWidth: 420 }}>
              Theo dõi các khoản cho vay (phải thu), đi vay (phải trả), trả góp nhiều đợt và tự động đồng bộ vào sổ thu chi.
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => openCreateModal('lend')}>
                <Plus size={14} aria-hidden="true" />
                <span>Ghi khoản cho vay</span>
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => openCreateModal('borrow')}>
                <Plus size={14} aria-hidden="true" />
                <span>Ghi khoản đi vay</span>
              </button>
            </div>
          </div>
        </section>
      ) : viewMode === 'report' ? (
        (() => {
          const lendPaid = Math.max(0, summary.total_lend_principal - summary.total_lend_remaining);
          const borrowPaid = Math.max(0, summary.total_borrow_principal - summary.total_borrow_remaining);
          const lendPct = summary.total_lend_principal > 0 ? Math.round((lendPaid / summary.total_lend_principal) * 100) : 0;
          const borrowPct = summary.total_borrow_principal > 0 ? Math.round((borrowPaid / summary.total_borrow_principal) * 100) : 0;
          const topPeople = groupedByPerson.slice(0, 6);
          const maxPersonAmt = Math.max(
            1,
            ...topPeople.map((x) => Math.max(x.lendRemaining, x.borrowRemaining)),
          );
          const statusCounts = {
            open: items.filter((d) => d.status === 'open' && !d.is_overdue).length,
            partial: items.filter((d) => d.status === 'partial' && !d.is_overdue).length,
            overdue: items.filter((d) => d.is_overdue).length,
            settled: items.filter((d) => d.status === 'settled').length,
            cancelled: items.filter((d) => d.status === 'cancelled').length,
          };
          const renderDonut = (pct: number, color: string, label: string, paid: number, remaining: number) => {
            const r = 44;
            const c = 2 * Math.PI * r;
            const dash = (Math.min(100, Math.max(0, pct)) / 100) * c;
            return (
              <div className="flat-well" style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
                <svg width="112" height="112" viewBox="0 0 112 112" aria-label={label}>
                  <circle cx="56" cy="56" r={r} fill="none" stroke="var(--border-subtle)" strokeWidth="12" />
                  <circle
                    cx="56"
                    cy="56"
                    r={r}
                    fill="none"
                    stroke={color}
                    strokeWidth="12"
                    strokeDasharray={`${dash} ${c}`}
                    strokeLinecap="round"
                    transform="rotate(-90 56 56)"
                  />
                  <text x="56" y="53" textAnchor="middle" fontSize="16" fontWeight="800" fill="var(--ink-primary)">
                    {pct}%
                  </text>
                  <text x="56" y="70" textAnchor="middle" fontSize="10.5" fill="var(--ink-secondary)">
                    đã xong
                  </text>
                </svg>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minWidth: 160 }}>
                  <div style={{ fontWeight: 700, fontSize: '14px' }}>{label}</div>
                  <div style={{ fontSize: '12.5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: 'var(--ink-secondary)' }}>Đã thu / trả:</span>
                    <strong className="mono" style={{ color }}>{formatVND(paid)}</strong>
                  </div>
                  <div style={{ fontSize: '12.5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span style={{ color: 'var(--ink-secondary)' }}>Còn lại:</span>
                    <strong className="mono">{formatVND(remaining)}</strong>
                  </div>
                </div>
              </div>
            );
          };

          return (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14 }}>
              <section className="panel">
                <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <h3 style={{ margin: 0, fontSize: '15px' }}>Tiến độ thu hồi &amp; trả nợ</h3>
                  {renderDonut(lendPct, 'var(--success)', 'Cho vay (Phải thu)', lendPaid, summary.total_lend_remaining)}
                  {renderDonut(borrowPct, 'var(--danger)', 'Đi vay (Phải trả)', borrowPaid, summary.total_borrow_remaining)}
                  <div className="flat-well" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: '12px' }}>
                    <span className="badge badge-neutral">Chưa trả: {statusCounts.open}</span>
                    <span className="badge badge-brand">Trả 1 phần: {statusCounts.partial}</span>
                    <span className="badge badge-danger">Quá hạn: {statusCounts.overdue}</span>
                    <span className="badge badge-success">Tất toán: {statusCounts.settled}</span>
                    {statusCounts.cancelled > 0 && <span className="badge badge-neutral">Huỷ: {statusCounts.cancelled}</span>}
                  </div>
                </div>
              </section>

              <section className="panel">
                <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <h3 style={{ margin: 0, fontSize: '15px' }}>Top đối tác theo dư nợ hiện tại</h3>
                  {topPeople.length === 0 ? (
                    <div style={{ fontSize: '13px', color: 'var(--ink-muted)' }}>Chưa có dữ liệu đối tác.</div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {topPeople.map((person) => (
                        <div key={person.name} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', gap: 8 }}>
                            <strong>{person.name}</strong>
                            <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                              {person.lendRemaining > 0 ? `+${formatVND(person.lendRemaining)}` : ''}
                              {person.lendRemaining > 0 && person.borrowRemaining > 0 ? ' · ' : ''}
                              {person.borrowRemaining > 0 ? `-${formatVND(person.borrowRemaining)}` : ''}
                            </span>
                          </div>
                          {person.lendRemaining > 0 && (
                            <div style={{ height: 7, borderRadius: 999, background: 'var(--border-subtle)', overflow: 'hidden' }}>
                              <div
                                style={{
                                  width: `${Math.max(4, Math.round((person.lendRemaining / maxPersonAmt) * 100))}%`,
                                  height: '100%',
                                  background: 'var(--success)',
                                }}
                              />
                            </div>
                          )}
                          {person.borrowRemaining > 0 && (
                            <div style={{ height: 7, borderRadius: 999, background: 'var(--border-subtle)', overflow: 'hidden' }}>
                              <div
                                style={{
                                  width: `${Math.max(4, Math.round((person.borrowRemaining / maxPersonAmt) * 100))}%`,
                                  height: '100%',
                                  background: 'var(--danger)',
                                }}
                              />
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            </div>
          );
        })()
      ) : viewMode === 'people' ? (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(310px, 1fr))', gap: 14 }}>
          {groupedByPerson.map((person) => {
            const net = person.lendRemaining - person.borrowRemaining;
            return (
              <section key={person.name} className="panel">
                <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: '15px' }}>{person.name}</div>
                      {person.phone && (
                        <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                          {person.phone}
                        </div>
                      )}
                    </div>
                    <span className={`badge ${net >= 0 ? 'badge-success' : 'badge-danger'}`}>
                      {net >= 0 ? 'Phải thu ròng' : 'Phải trả ròng'}: {formatVND(Math.abs(net))}
                    </span>
                  </div>

                  <div className="flat-well" style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12.5px', gap: 10 }}>
                    <div>
                      <div style={{ color: 'var(--ink-secondary)' }}>Họ nợ mình</div>
                      <div className="mono" style={{ fontWeight: 700, color: 'var(--success)' }}>
                        {formatVND(person.lendRemaining)}
                      </div>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <div style={{ color: 'var(--ink-secondary)' }}>Mình nợ họ</div>
                      <div className="mono" style={{ fontWeight: 700, color: 'var(--danger)' }}>
                        {formatVND(person.borrowRemaining)}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {person.debts.map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ justifyContent: 'space-between', width: '100%', padding: '6px 8px' }}
                        onClick={() => void openDetailModal(d)}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {d.direction === 'lend' ? '↗' : '↙'} {d.title}
                        </span>
                        <span className="mono" style={{ fontWeight: 600 }}>
                          {d.status === 'settled' ? 'Đã xong' : formatVND(d.remaining_amount)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {items.map((debt) => {
            const pct = debt.principal_amount > 0 ? Math.min(100, Math.round((debt.paid_amount / debt.principal_amount) * 100)) : 0;
            const estInterest = estimateSimpleInterest(debt);
            const isActive = debt.status === 'open' || debt.status === 'partial';
            return (
              <section key={debt.id} className="panel">
                <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                        <span className={`badge ${debt.direction === 'lend' ? 'badge-success' : 'badge-warning'}`}>
                          {debt.direction === 'lend' ? 'Cho vay (Phải thu)' : 'Đi vay (Phải trả)'}
                        </span>
                        {debt.is_overdue && <span className="badge badge-danger">Quá hạn</span>}
                        {!debt.is_overdue && debt.is_due_soon && <span className="badge badge-warning">Sắp đến hạn</span>}
                        {debt.status === 'partial' && <span className="badge badge-brand">Trả 1 phần ({pct}%)</span>}
                        {debt.status === 'settled' && <span className="badge badge-success">Đã tất toán</span>}
                        {debt.status === 'cancelled' && <span className="badge badge-neutral">Đã huỷ</span>}
                        {debt.interest_rate > 0 && (
                          <span className="badge badge-neutral">Lãi {debt.interest_rate}%/năm</span>
                        )}
                      </div>
                      <div style={{ fontSize: '15.5px', fontWeight: 700 }}>
                        {debt.counterparty_name}
                        {debt.counterparty_phone ? (
                          <span className="mono" style={{ fontSize: '12.5px', fontWeight: 400, color: 'var(--ink-secondary)', marginLeft: 8 }}>
                            ({debt.counterparty_phone})
                          </span>
                        ) : null}
                      </div>
                      <div style={{ fontSize: '13.5px', color: 'var(--ink-secondary)' }}>{debt.title}</div>
                    </div>

                    <div style={{ textAlign: 'right' }}>
                      <div style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                        {debt.status === 'settled' ? 'Tổng gốc đã xong' : 'Còn lại'}
                      </div>
                      <div
                        className="mono"
                        style={{
                          fontSize: '18px',
                          fontWeight: 800,
                          color:
                            debt.status === 'settled'
                              ? 'var(--success)'
                              : debt.direction === 'lend'
                                ? 'var(--brand)'
                                : 'var(--danger)',
                        }}
                      >
                        {formatVND(debt.status === 'settled' ? debt.principal_amount : debt.remaining_amount)}
                      </div>
                      <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                        Đã {debt.direction === 'lend' ? 'thu' : 'trả'}: {formatVND(debt.paid_amount)} / {formatVND(debt.principal_amount)}
                      </div>
                    </div>
                  </div>

                  {/* Progress bar */}
                  <div
                    style={{
                      width: '100%',
                      height: 7,
                      borderRadius: 999,
                      background: 'var(--border-subtle)',
                      overflow: 'hidden',
                    }}
                    aria-label={`Tiến độ ${pct}%`}
                  >
                    <div
                      style={{
                        width: `${pct}%`,
                        height: '100%',
                        background: debt.status === 'settled' ? 'var(--success)' : 'var(--brand)',
                        transition: 'width 0.25s ease',
                      }}
                    />
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <Calendar size={13} aria-hidden="true" />
                        Ngày lập: <strong className="mono">{formatViDate(debt.started_at)}</strong>
                      </span>
                      {debt.due_date && (
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                            color: debt.is_overdue ? 'var(--danger)' : debt.is_due_soon ? 'var(--warning)' : 'inherit',
                          }}
                        >
                          <Clock size={13} aria-hidden="true" />
                          Hạn trả: <strong className="mono">{formatViDate(debt.due_date)}</strong>
                        </span>
                      )}
                      {estInterest > 0 && (
                        <span>
                          Lãi tạm tính: <strong className="mono">{formatVND(estInterest)}</strong>
                        </span>
                      )}
                    </div>

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      {isActive && (
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => openPayModal(debt)}>
                          <CheckCircle2 size={14} aria-hidden="true" />
                          <span>{debt.direction === 'lend' ? 'Thu nợ' : 'Trả nợ'}</span>
                        </button>
                      )}
                      {isActive && debt.direction === 'lend' && (
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => openQrModal(debt)}>
                          <QrCode size={14} aria-hidden="true" />
                          <span>QR thu nợ</span>
                        </button>
                      )}
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openDetailModal(debt)}>
                        <span>Chi tiết ({debt.payments_count || 0})</span>
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      )}

      {/* Modal: Tạo / Sửa khoản vay */}
      <dialog ref={formDialogRef} className="modal-dialog" aria-labelledby="debt-form-title">
        <form onSubmit={(e) => void handleSaveForm(e)} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 id="debt-form-title" style={{ margin: 0 }}>
              {editingDebt ? 'Sửa khoản vay / nợ' : 'Thêm khoản vay / nợ mới'}
            </h3>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => formDialogRef.current?.close()} aria-label="Đóng">
              <X size={16} />
            </button>
          </div>

          <div className="field">
            <span className="field-label">Loại giao dịch vay / nợ</span>
            <div className="segmented" role="group">
              <button
                type="button"
                className={formDirection === 'lend' ? 'is-active' : ''}
                onClick={() => setFormDirection('lend')}
              >
                Cho vay (Phải thu)
              </button>
              <button
                type="button"
                className={formDirection === 'borrow' ? 'is-active' : ''}
                onClick={() => setFormDirection('borrow')}
              >
                Đi vay (Phải trả)
              </button>
            </div>
          </div>

          <div className="form-grid">
            <div className="field">
              <label htmlFor="debt-counterparty" className="field-label">
                {formDirection === 'lend' ? 'Người vay *' : 'Người / Đơn vị cho vay *'}
              </label>
              <input
                id="debt-counterparty"
                className="input"
                required
                placeholder="VD: Anh Minh, Chị Lan..."
                value={formCounterparty}
                onChange={(e) => setFormCounterparty(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="debt-phone" className="field-label">
                Số điện thoại / Liên hệ
              </label>
              <input
                id="debt-phone"
                className="input mono"
                placeholder="VD: 0909 123 456"
                value={formPhone}
                onChange={(e) => setFormPhone(e.target.value)}
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="debt-title" className="field-label">
              Nội dung / Mục đích khoản vay *
            </label>
            <input
              id="debt-title"
              className="input"
              required
              placeholder="VD: Vay tiền nhập hàng, Ứng tiền mặt..."
              value={formTitle}
              onChange={(e) => setFormTitle(e.target.value)}
            />
          </div>

          <div className="form-grid">
            <div className="field">
              <label htmlFor="debt-principal" className="field-label">
                Số tiền gốc (VND) *
              </label>
              <input
                id="debt-principal"
                type="number"
                min={1000}
                step={1000}
                required
                className="input mono"
                placeholder="1000000"
                value={formPrincipal}
                onChange={(e) => setFormPrincipal(e.target.value)}
              />
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                {[500000, 1000000, 2000000, 5000000, 10000000].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '2px 8px', fontSize: '11.5px' }}
                    onClick={() => setFormPrincipal(String(amt))}
                  >
                    {amt >= 1000000 ? `${amt / 1000000}tr` : `${amt / 1000}k`}
                  </button>
                ))}
              </div>
            </div>
            <div className="field">
              <label htmlFor="debt-interest" className="field-label">
                Lãi suất (%/năm, tuỳ chọn)
              </label>
              <input
                id="debt-interest"
                type="number"
                min={0}
                step={0.1}
                className="input mono"
                value={formInterestRate}
                onChange={(e) => setFormInterestRate(e.target.value)}
              />
            </div>
          </div>

          <div className="form-grid">
            <div className="field">
              <label htmlFor="debt-start" className="field-label">
                Ngày bắt đầu
              </label>
              <input
                id="debt-start"
                type="date"
                className="input mono"
                value={formStartedAt}
                onChange={(e) => setFormStartedAt(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="debt-due" className="field-label">
                Hạn trả (tuỳ chọn)
              </label>
              <input
                id="debt-due"
                type="date"
                className="input mono"
                value={formDueDate}
                onChange={(e) => setFormDueDate(e.target.value)}
              />
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                {[
                  { label: '+7 ngày', days: 7 },
                  { label: '+1 tháng', days: 30 },
                  { label: '+3 tháng', days: 90 },
                ].map((opt) => (
                  <button
                    key={opt.days}
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '2px 8px', fontSize: '11.5px' }}
                    onClick={() => setFormDueDate(addDaysIso(formStartedAt || todayLocalIso(), opt.days))}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="field">
            <label htmlFor="debt-note" className="field-label">
              Ghi chú
            </label>
            <textarea
              id="debt-note"
              rows={2}
              className="input"
              placeholder="Thông tin thoả thuận, hình thức trả..."
              value={formNote}
              onChange={(e) => setFormNote(e.target.value)}
            />
          </div>

          {!editingDebt && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '13px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={formCreateTx}
                onChange={(e) => setFormCreateTx(e.target.checked)}
              />
              <span>
                Đồng bộ ngay vào <strong>Sổ giao dịch</strong> (
                {formDirection === 'lend' ? 'ghi Tiền ra' : 'ghi Tiền vào'})
              </span>
            </label>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
            <button type="button" className="btn btn-secondary" onClick={() => formDialogRef.current?.close()}>
              Huỷ
            </button>
            <button type="submit" className="btn btn-primary" disabled={savingForm}>
              {savingForm ? 'Đang lưu...' : editingDebt ? 'Lưu thay đổi' : 'Tạo khoản vay / nợ'}
            </button>
          </div>
        </form>
      </dialog>

      {/* Modal: Ghi nhận Trả nợ / Thu nợ */}
      <dialog ref={payDialogRef} className="modal-dialog" aria-labelledby="debt-pay-title">
        {payingDebt && (
          <form onSubmit={(e) => void handleConfirmPayment(e)} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 id="debt-pay-title" style={{ margin: 0 }}>
                {payingDebt.direction === 'lend' ? 'Ghi nhận thu nợ' : 'Ghi nhận trả nợ'}
              </h3>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => payDialogRef.current?.close()} aria-label="Đóng">
                <X size={16} />
              </button>
            </div>

            <div className="flat-well" style={{ fontSize: '13px' }}>
              <div>
                <strong>{payingDebt.counterparty_name}</strong> — {payingDebt.title}
              </div>
              <div style={{ color: 'var(--ink-secondary)', marginTop: 4 }}>
                Còn lại: <strong className="mono">{formatVND(payingDebt.remaining_amount)}</strong>
              </div>
            </div>

            <div className="form-grid">
              <div className="field">
                <label htmlFor="pay-amount" className="field-label">
                  Số tiền đợt này (VND) *
                </label>
                <input
                  id="pay-amount"
                  type="number"
                  min={1000}
                  step={1000}
                  required
                  className="input mono"
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '2px 8px', fontSize: '11.5px' }}
                    onClick={() => setPayAmount(String(Math.round(payingDebt.remaining_amount / 2)))}
                  >
                    50%
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '2px 8px', fontSize: '11.5px' }}
                    onClick={() => setPayAmount(String(Math.round(payingDebt.remaining_amount)))}
                  >
                    Tất toán 100%
                  </button>
                </div>
              </div>
              <div className="field">
                <label htmlFor="pay-date" className="field-label">
                  Ngày thanh toán
                </label>
                <input
                  id="pay-date"
                  type="date"
                  className="input mono"
                  value={payDate}
                  onChange={(e) => setPayDate(e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label htmlFor="pay-note" className="field-label">
                Ghi chú đợt trả
              </label>
              <input
                id="pay-note"
                className="input"
                placeholder="VD: Chuyển khoản VCB, trả tiền mặt..."
                value={payNote}
                onChange={(e) => setPayNote(e.target.value)}
              />
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '13px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={payCreateTx}
                onChange={(e) => setPayCreateTx(e.target.checked)}
              />
              <span>
                Tự động ghi vào <strong>Sổ giao dịch</strong> (
                {payingDebt.direction === 'lend' ? 'Tiền vào +' : 'Tiền ra -'})
              </span>
            </label>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn btn-secondary" onClick={() => payDialogRef.current?.close()}>
                Huỷ
              </button>
              <button type="submit" className="btn btn-primary" disabled={savingPay}>
                {savingPay ? 'Đang lưu...' : 'Xác nhận'}
              </button>
            </div>
          </form>
        )}
      </dialog>

      {/* Modal: Chi tiết & Lịch sử trả nợ */}
      <dialog ref={detailDialogRef} className="modal-dialog" aria-labelledby="debt-detail-title">
        {detailDebt && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
              <div>
                <h3 id="debt-detail-title" style={{ margin: 0 }}>
                  {detailDebt.counterparty_name}
                </h3>
                <div style={{ fontSize: '13px', color: 'var(--ink-secondary)', marginTop: 2 }}>{detailDebt.title}</div>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => detailDialogRef.current?.close()} aria-label="Đóng">
                <X size={16} />
              </button>
            </div>

            <div className="flat-well" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, fontSize: '12.5px' }}>
              <div>
                <div style={{ color: 'var(--ink-secondary)' }}>Tiền gốc</div>
                <div className="mono" style={{ fontWeight: 700 }}>{formatVND(detailDebt.principal_amount)}</div>
              </div>
              <div>
                <div style={{ color: 'var(--ink-secondary)' }}>Đã {detailDebt.direction === 'lend' ? 'thu' : 'trả'}</div>
                <div className="mono" style={{ fontWeight: 700, color: 'var(--success)' }}>{formatVND(detailDebt.paid_amount)}</div>
              </div>
              <div>
                <div style={{ color: 'var(--ink-secondary)' }}>Còn lại</div>
                <div className="mono" style={{ fontWeight: 700, color: 'var(--brand)' }}>{formatVND(detailDebt.remaining_amount)}</div>
              </div>
            </div>

            {detailDebt.note && (
              <div style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
                <strong>Ghi chú:</strong> {detailDebt.note}
              </div>
            )}

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {(detailDebt.status === 'open' || detailDebt.status === 'partial') && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    detailDialogRef.current?.close();
                    openPayModal(detailDebt);
                  }}
                >
                  <CheckCircle2 size={14} aria-hidden="true" />
                  <span>{detailDebt.direction === 'lend' ? 'Thu nợ' : 'Trả nợ'}</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  detailDialogRef.current?.close();
                  openEditModal(detailDebt);
                }}
              >
                <Edit3 size={14} aria-hidden="true" />
                <span>Sửa thông tin</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void handleToggleCancel(detailDebt)}
              >
                <span>{detailDebt.status === 'cancelled' ? 'Mở lại theo dõi' : 'Huỷ khoản này'}</span>
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => void handleDeleteDebt(detailDebt)}
              >
                <Trash2 size={14} aria-hidden="true" />
                <span>Xoá</span>
              </button>
            </div>

            <div>
              <strong style={{ fontSize: '13.5px' }}>Lịch sử trả / thu nợ</strong>
              {loadingDetail ? (
                <div style={{ fontSize: '12.5px', color: 'var(--ink-muted)', marginTop: 6 }}>Đang tải lịch sử...</div>
              ) : !detailDebt.payments || detailDebt.payments.length === 0 ? (
                <div style={{ fontSize: '12.5px', color: 'var(--ink-muted)', marginTop: 6 }}>
                  Chưa có đợt thanh toán nào được ghi nhận.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                  {detailDebt.payments.map((pm) => (
                    <div
                      key={pm.id}
                      className="flat-well"
                      style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '8px 10px' }}
                    >
                      <div>
                        <div className="mono" style={{ fontWeight: 700, fontSize: '13.5px' }}>
                          {formatVND(pm.amount)}
                        </div>
                        <div style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                          {formatViDate(pm.paid_at)}
                          {pm.note ? ` · ${pm.note}` : ''}
                          {pm.linked_transaction_id ? ` · Đã đồng bộ Sổ GD (#${pm.linked_transaction_id})` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ color: 'var(--danger)' }}
                        onClick={() => void handleDeletePayment(detailDebt.id, pm.id)}
                        title="Xoá đợt thanh toán này"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </dialog>

      {/* Modal: VietQR Thu Nợ */}
      <dialog ref={qrDialogRef} className="modal-dialog" aria-labelledby="debt-qr-title">
        {qrDebt && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14, alignItems: 'center', textAlign: 'center' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
              <h3 id="debt-qr-title" style={{ margin: 0 }}>
                Mã VietQR thu nợ
              </h3>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => qrDialogRef.current?.close()} aria-label="Đóng">
                <X size={16} />
              </button>
            </div>
            {!defaultBank ? (
              <div className="flat-well" style={{ width: '100%' }}>
                <div style={{ fontSize: '13px', color: 'var(--ink-secondary)' }}>
                  Bạn chưa cấu hình tài khoản ngân hàng nhận tiền mặc định.
                </div>
                {onOpenSettings && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    style={{ marginTop: 10 }}
                    onClick={() => {
                      qrDialogRef.current?.close();
                      onOpenSettings('accounts');
                    }}
                  >
                    Cài đặt tài khoản ngân hàng
                  </button>
                )}
              </div>
            ) : (
              <>
                <img
                  src={qrImageUrl}
                  alt={`Mã QR thu nợ ${qrDebt.counterparty_name}`}
                  style={{ width: 250, maxWidth: '100%', borderRadius: 12, border: '1px solid var(--border-subtle)' }}
                />
                <div style={{ fontSize: '13px' }}>
                  <div>
                    <strong>{defaultBank.bank_name}</strong> — <span className="mono">{defaultBank.account_number}</span>
                  </div>
                  <div className="mono" style={{ fontSize: '16px', fontWeight: 700, color: 'var(--brand)', marginTop: 4 }}>
                    {formatVND(qrDebt.remaining_amount)}
                  </div>
                  <div style={{ color: 'var(--ink-secondary)', marginTop: 2 }}>Nội dung: {qrContent}</div>
                </div>
              </>
            )}
          </div>
        )}
      </dialog>
    </div>
  );
}
