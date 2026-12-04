import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Download,
  Landmark,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  FINANCE_I18N,
  formatCurrencyAmount,
  type BudgetRecord,
  type CashFlowAnalyticsReport,
  type FinanceAccountType,
  type FinanceCategoryRecord,
  type FinanceDashboardSummary,
  type FinanceLocale,
  type FinancePeriod,
  type FinanceRecurringFrequency,
  type FinanceTransactionRecord,
  type FinanceTxType,
  type FinancialAccountRecord,
  type RecurringTransactionRecord,
} from '../../shared/finance-types';
import { useToast } from '../components/Toast';
import { financeApi } from '../finance-api';
import { CategoryDonutChart, IncomeExpenseBarChart } from './FinanceCharts';

export function FinanceOverviewSection({
  dashboard,
  locale,
  period,
  onChangePeriod,
  onNavigateTab,
  onOpenQuickTx,
}: {
  dashboard: FinanceDashboardSummary;
  locale: FinanceLocale;
  period: FinancePeriod;
  onChangePeriod: (p: FinancePeriod) => void;
  onNavigateTab: (tab: string) => void;
  onOpenQuickTx: () => void;
}) {
  const dict = FINANCE_I18N[locale];
  const fmt = (n: number) => formatCurrencyAmount(n, dashboard.profile.currency, locale);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div className="segmented" role="tablist" aria-label="Lọc theo khoảng thời gian">
          {(['day', 'week', 'month', 'quarter', 'year'] as const).map((p) => (
            <button
              key={p}
              type="button"
              role="tab"
              aria-selected={period === p}
              className={period === p ? 'is-active' : ''}
              onClick={() => onChangePeriod(p)}
            >
              {dict.periods[p]}
            </button>
          ))}
        </div>

        <button type="button" className="btn btn-primary btn-sm" onClick={onOpenQuickTx}>
          <Plus size={14} aria-hidden="true" />
          <span>{dict.quickAdd}</span>
        </button>
      </div>

      {/* Primary KPI Strip */}
      <div className="pf-kpi-strip">
        <div className="flat-well">
          <div className="pf-kpi-label">{dict.kpi.netWorth}</div>
          <div className="pf-kpi-val mono">{fmt(dashboard.net_worth)}</div>
          <div className="pf-kpi-sub">
            {dict.kpi.totalAssets}: {fmt(dashboard.total_assets)} · {dict.kpi.totalDebt}: {fmt(dashboard.total_debts)}
          </div>
        </div>
        <div className="flat-well">
          <div className="pf-kpi-label">{dict.kpi.totalBalance}</div>
          <div className="pf-kpi-val mono">{fmt(dashboard.total_account_balance)}</div>
          <div className="pf-kpi-sub">{dashboard.accounts.length} tài khoản đang hoạt động</div>
        </div>
        <div className="flat-well">
          <div className="pf-kpi-label">{dict.kpi.income} ({dict.periods[period]})</div>
          <div className="pf-kpi-val mono" style={{ color: 'var(--emerald-ink)' }}>
            +{fmt(dashboard.period_income)}
          </div>
          <div className="pf-kpi-sub">{dict.kpi.savingsRate}: {dashboard.savings_rate_pct}%</div>
        </div>
        <div className="flat-well">
          <div className="pf-kpi-label">{dict.kpi.expense} ({dict.periods[period]})</div>
          <div className="pf-kpi-val mono" style={{ color: 'var(--danger)' }}>
            -{fmt(dashboard.period_expense)}
          </div>
          <div className="pf-kpi-sub">
            {dict.kpi.netCashflow}: {dashboard.net_cashflow >= 0 ? '+' : ''}
            {fmt(dashboard.net_cashflow)}
          </div>
        </div>
      </div>

      {/* Financial Alerts */}
      {dashboard.alerts.length > 0 && (
        <section className="panel">
          <div className="panel-header">
            <h2>Cảnh báo tài chính cần chú ý</h2>
            <span className="badge badge-neutral">{dashboard.alerts.length} cảnh báo</span>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {dashboard.alerts.slice(0, 5).map((alt) => (
              <div
                key={alt.id}
                className="flat-well"
                style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <AlertTriangle
                    size={16}
                    style={{ color: alt.severity === 'critical' ? 'var(--danger)' : 'var(--warning)' }}
                    aria-hidden="true"
                  />
                  <div>
                    <strong style={{ fontSize: '13.5px' }}>{alt.title}</strong>
                    <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>{alt.message}</div>
                  </div>
                </div>
                <button type="button" className="link-btn" onClick={() => onNavigateTab(alt.target_tab)}>
                  Kiểm tra →
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Charts Grid */}
      <div className="form-grid">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Thu nhập &amp; Chi tiêu</h2>
              <p className="panel-sub">Đã loại trừ giao dịch chuyển khoản nội bộ giữa các tài khoản của bạn.</p>
            </div>
          </div>
          <div className="panel-body">
            <IncomeExpenseBarChart
              series={dashboard.cashflow.series}
              currency={dashboard.profile.currency}
              locale={locale}
            />
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Phân bổ chi tiêu theo danh mục</h2>
              <p className="panel-sub">Tỷ trọng từng nhóm chi tiêu trong kỳ đang xem.</p>
            </div>
          </div>
          <div className="panel-body">
            <CategoryDonutChart
              slices={dashboard.cashflow.category_breakdown}
              currency={dashboard.profile.currency}
              locale={locale}
            />
          </div>
        </section>
      </div>

      {/* Budgets & Upcoming Bills */}
      <div className="form-grid">
        <section className="panel">
          <div className="panel-header">
            <h2>Tiến độ ngân sách</h2>
            <button type="button" className="link-btn" onClick={() => onNavigateTab('budgets')}>
              Quản lý →
            </button>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {dashboard.budgets.length === 0 ? (
              <div className="empty-state" style={{ padding: 18 }}>
                <p style={{ margin: 0, fontSize: '13px', color: 'var(--ink-muted)' }}>
                  Chưa thiết lập ngân sách tháng. Tạo hạn mức để nhận cảnh báo khi chạm 50%, 80%, 100%.
                </p>
              </div>
            ) : (
              dashboard.budgets[0].categories.slice(0, 5).map((cat) => (
                <div key={cat.id} className="flat-well">
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', marginBottom: 6 }}>
                    <strong>{cat.category_name}</strong>
                    <span className="mono">
                      {fmt(cat.spent_amount)} / {fmt(cat.effective_limit)} ({cat.utilization_pct}%)
                    </span>
                  </div>
                  <div className="pf-progress-track">
                    <div
                      className="pf-progress-fill"
                      style={{
                        width: `${Math.min(100, cat.utilization_pct)}%`,
                        background:
                          cat.utilization_pct >= 100
                            ? 'var(--danger)'
                            : cat.utilization_pct >= 80
                              ? 'var(--warning)'
                              : 'var(--brand)',
                      }}
                    />
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <h2>Hóa đơn sắp đến hạn</h2>
            <button type="button" className="link-btn" onClick={() => onNavigateTab('bills')}>
              Xem tất cả →
            </button>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {dashboard.upcoming_bills.length === 0 ? (
              <div className="empty-state" style={{ padding: 18 }}>
                <p style={{ margin: 0, fontSize: '13px', color: 'var(--ink-muted)' }}>
                  Chưa có hóa đơn định kỳ sắp tới hạn.
                </p>
              </div>
            ) : (
              dashboard.upcoming_bills.slice(0, 5).map((b) => (
                <div
                  key={b.id}
                  className="flat-well"
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}
                >
                  <div>
                    <strong style={{ fontSize: '13.5px' }}>{b.name}</strong>
                    <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                      Hạn {b.due_date}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div className="mono" style={{ fontWeight: 700 }}>{fmt(b.expected_amount)}</div>
                    <span className={b.status === 'overdue' ? 'badge badge-danger' : 'badge badge-neutral'}>
                      {b.status === 'overdue' ? 'Quá hạn' : `Còn ${Math.max(0, b.days_until_due || 0)} ngày`}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Recent Transactions */}
      <section className="panel">
        <div className="panel-header">
          <h2>Giao dịch gần đây</h2>
          <button type="button" className="link-btn" onClick={() => onNavigateTab('transactions')}>
            Sổ giao dịch đầy đủ →
          </button>
        </div>
        <div className="panel-body">
          {dashboard.recent_transactions.length === 0 ? (
            <div className="empty-state" style={{ padding: 24 }}>
              <p style={{ margin: 0, fontSize: '13.5px', color: 'var(--ink-muted)' }}>
                Chưa có giao dịch nào. Bấm <strong>{dict.quickAdd}</strong> hoặc đồng bộ qua Email/Webhook để bắt đầu.
              </p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {dashboard.recent_transactions.slice(0, 6).map((tx) => (
                <div
                  key={tx.id}
                  className="flat-well"
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    {tx.tx_type === 'transfer' ? (
                      <ArrowLeftRight size={16} aria-hidden="true" />
                    ) : tx.tx_type === 'income' ? (
                      <ArrowDownLeft size={16} style={{ color: 'var(--emerald-ink)' }} aria-hidden="true" />
                    ) : (
                      <ArrowUpRight size={16} style={{ color: 'var(--danger)' }} aria-hidden="true" />
                    )}
                    <div>
                      <strong style={{ fontSize: '13.5px' }}>{tx.description || tx.counterparty || 'Giao dịch'}</strong>
                      <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                        {tx.transacted_at.slice(0, 16).replace('T', ' ')} · {tx.source}
                        {tx.tx_type === 'transfer' ? ' · Nội bộ (không tính thu/chi)' : ''}
                      </div>
                    </div>
                  </div>
                  <div
                    className="mono"
                    style={{
                      fontWeight: 700,
                      color:
                        tx.tx_type === 'income'
                          ? 'var(--emerald-ink)'
                          : tx.tx_type === 'expense'
                            ? 'var(--danger)'
                            : 'var(--ink-secondary)',
                    }}
                  >
                    {tx.tx_type === 'income' ? '+' : tx.tx_type === 'expense' ? '-' : ''}
                    {fmt(tx.amount)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

export function FinanceAccountsSection({
  accounts,
  currency,
  locale,
  onMutated,
}: {
  accounts: FinancialAccountRecord[];
  currency: string;
  locale: FinanceLocale;
  onMutated: () => void;
}) {
  const { notify } = useToast();
  const [name, setName] = useState('');
  const [providerName, setProviderName] = useState('');
  const [accountType, setAccountType] = useState<FinanceAccountType>('bank');
  const [initialBalance, setInitialBalance] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [connectionSource, setConnectionSource] = useState('manual');
  const [creating, setCreating] = useState(false);
  const [adjustId, setAdjustId] = useState<string | null>(null);
  const [adjustValue, setAdjustValue] = useState('');

  const fmt = (n: number) => formatCurrencyAmount(n, currency, locale);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    try {
      await financeApi.createAccount({
        name: name.trim(),
        provider_name: providerName.trim() || 'Tài khoản cá nhân',
        account_type: accountType,
        initial_balance: Number(initialBalance.replace(/\D/g, '') || 0),
        account_number: accountNumber.trim() || undefined,
        connection_source: connectionSource,
      });
      setName('');
      setProviderName('');
      setInitialBalance('');
      setAccountNumber('');
      notify('Đã thêm tài khoản tài chính mới');
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể tạo tài khoản', 'error');
    } finally {
      setCreating(false);
    }
  };

  const handleAdjust = async (id: string) => {
    try {
      await financeApi.adjustBalance(id, Number(adjustValue.replace(/\D/g, '') || 0), 'Điều chỉnh khớp số dư thực tế');
      setAdjustId(null);
      setAdjustValue('');
      notify('Đã cập nhật số dư tài khoản');
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi điều chỉnh số dư', 'error');
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await financeApi.deleteAccount(id);
      notify('Đã xóa tài khoản tài chính');
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể xóa tài khoản', 'error');
    }
  };

  const typeLabel: Record<FinanceAccountType, string> = {
    bank: 'Ngân hàng',
    cash: 'Tiền mặt',
    ewallet: 'Ví điện tử',
    savings: 'Tiết kiệm',
    investment: 'Đầu tư',
    custom: 'Tùy chỉnh',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Danh sách tài khoản của bạn</h2>
            <p className="panel-sub">
              Chỉ theo dõi biến động qua Email ngân hàng, Webhook, Android/iOS hoặc sao kê CSV — không bao giờ yêu cầu mật khẩu Internet Banking hay OTP.
            </p>
          </div>
          <span className="badge badge-success">
            <ShieldCheck size={12} aria-hidden="true" />
            <span>{accounts.length} tài khoản</span>
          </span>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {accounts.length === 0 ? (
            <div className="empty-state" style={{ padding: 24 }}>
              <p style={{ margin: 0, color: 'var(--ink-muted)' }}>Chưa có tài khoản nào. Hãy thêm tài khoản đầu tiên bên dưới.</p>
            </div>
          ) : (
            accounts.map((acc) => (
              <div key={acc.id} className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <Landmark size={18} aria-hidden="true" />
                    <div>
                      <strong style={{ fontSize: '14.5px' }}>{acc.name}</strong>
                      <div style={{ fontSize: '12.5px', color: 'var(--ink-muted)' }}>
                        {typeLabel[acc.account_type]} · {acc.provider_name}
                        {acc.masked_number ? ` · ${acc.masked_number}` : ''} ·{' '}
                        {acc.connection_status === 'connected' ? 'Tự đồng bộ' : 'Thủ công'}
                      </div>
                    </div>
                  </div>
                  <div style={{ textAlign: 'right' }}>
                    <div className="mono" style={{ fontSize: '17px', fontWeight: 700 }}>{fmt(acc.balance)}</div>
                    <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                      Vào: +{fmt(acc.total_inflow || 0)} · Ra: -{fmt(acc.total_outflow || 0)}
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
                  {adjustId === acc.id ? (
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <input
                        className="input mono"
                        style={{ width: 150 }}
                        placeholder="Số dư thực tế"
                        value={adjustValue}
                        onChange={(e) => setAdjustValue(e.target.value.replace(/\D/g, ''))}
                      />
                      <button type="button" className="btn btn-sm btn-primary" onClick={() => void handleAdjust(acc.id)}>
                        Xác nhận
                      </button>
                      <button type="button" className="btn btn-sm" onClick={() => setAdjustId(null)}>
                        Hủy
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setAdjustId(acc.id);
                          setAdjustValue(String(acc.balance));
                        }}
                      >
                        Điều chỉnh số dư
                      </button>
                      <button type="button" className="btn btn-sm" onClick={() => void handleDelete(acc.id)}>
                        <Trash2 size={13} aria-hidden="true" />
                        <span>Xóa</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-header">
          <h2>Thêm tài khoản tài chính mới</h2>
        </div>
        <div className="panel-body">
          <form onSubmit={(e) => void handleCreate(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="form-grid">
              <label className="field">
                <span className="field-label">Tên gợi nhớ</span>
                <input
                  className="input"
                  placeholder="VD: TPBank chi tiêu, Ví tiền mặt, Sổ tiết kiệm..."
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">Loại tài khoản</span>
                <select className="select" value={accountType} onChange={(e) => setAccountType(e.target.value as FinanceAccountType)}>
                  <option value="bank">Tài khoản ngân hàng</option>
                  <option value="cash">Tiền mặt</option>
                  <option value="ewallet">Ví điện tử (MoMo, ZaloPay...)</option>
                  <option value="savings">Tài khoản tiết kiệm</option>
                  <option value="investment">Tài khoản đầu tư</option>
                  <option value="custom">Tài khoản tùy chỉnh</option>
                </select>
              </label>
            </div>
            <div className="form-grid">
              <label className="field">
                <span className="field-label">Ngân hàng / Nhà cung cấp</span>
                <input
                  className="input"
                  placeholder="VD: TPBank, Vietcombank, MoMo..."
                  value={providerName}
                  onChange={(e) => setProviderName(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Số dư hiện tại (VND)</span>
                <input
                  className="input mono"
                  inputMode="numeric"
                  placeholder="0"
                  value={initialBalance}
                  onChange={(e) => setInitialBalance(e.target.value.replace(/\D/g, ''))}
                />
              </label>
            </div>
            <div className="form-grid">
              <label className="field">
                <span className="field-label">4 số cuối hoặc số tài khoản (tự động che khi hiển thị)</span>
                <input
                  className="input mono"
                  placeholder="VD: 6888"
                  value={accountNumber}
                  onChange={(e) => setAccountNumber(e.target.value)}
                />
              </label>
              <label className="field">
                <span className="field-label">Nguồn đồng bộ dữ liệu</span>
                <select className="select" value={connectionSource} onChange={(e) => setConnectionSource(e.target.value)}>
                  <option value="manual">Nhập thủ công / Sao kê CSV</option>
                  <option value="email">Tự động nhận từ Email ngân hàng</option>
                  <option value="webhook">Webhook / API</option>
                  <option value="android">Thông báo Android (SMS/App)</option>
                  <option value="ios">iOS Shortcuts</option>
                </select>
              </label>
            </div>
            <div>
              <button type="submit" className="btn btn-primary" disabled={creating}>
                <Plus size={14} aria-hidden="true" />
                <span>{creating ? 'Đang lưu...' : 'Thêm tài khoản'}</span>
              </button>
            </div>
          </form>
        </div>
      </section>
    </div>
  );
}

export function FinanceTransactionsSection({
  accounts,
  categories,
  currency,
  locale,
  onMutated,
  onOpenQuickTx,
}: {
  accounts: FinancialAccountRecord[];
  categories: FinanceCategoryRecord[];
  currency: string;
  locale: FinanceLocale;
  onMutated: () => void;
  onOpenQuickTx: () => void;
}) {
  const { notify } = useToast();
  const [txs, setTxs] = useState<FinanceTransactionRecord[]>([]);
  const [recurring, setRecurring] = useState<RecurringTransactionRecord[]>([]);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [accFilter, setAccFilter] = useState('');
  const [loading, setLoading] = useState(true);

  const [showCsvImport, setShowCsvImport] = useState(false);
  const [csvAccountId, setCsvAccountId] = useState(accounts[0]?.id || '');
  const [csvText, setCsvText] = useState('');
  const [importingCsv, setImportingCsv] = useState(false);

  const [recTitle, setRecTitle] = useState('');
  const [recAmount, setRecAmount] = useState('');
  const [recFreq, setRecFreq] = useState<FinanceRecurringFrequency>('monthly');
  const [recDate, setRecDate] = useState(() => new Date().toISOString().slice(0, 10));

  const fmt = (n: number) => formatCurrencyAmount(n, currency, locale);
  const accMap = useMemo(() => new Map(accounts.map((a) => [a.id, a.name])), [accounts]);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const [txRes, recRes] = await Promise.all([
        financeApi.listTransactions({
          search: search.trim() || undefined,
          tx_type: typeFilter || undefined,
          account_id: accFilter || undefined,
          limit: 150,
        }),
        financeApi.listRecurring(),
      ]);
      setTxs(txRes.data);
      setRecurring(recRes.data);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được giao dịch', 'error');
    } finally {
      setLoading(false);
    }
  }, [search, typeFilter, accFilter, notify]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const handleCategoryChange = async (txId: string, catId: string) => {
    try {
      await financeApi.updateTransaction(txId, { category_id: catId || null });
      notify('Đã cập nhật danh mục giao dịch');
      void loadList();
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Cập nhật danh mục thất bại', 'error');
    }
  };

  const handleDeleteTx = async (txId: string) => {
    try {
      await financeApi.deleteTransaction(txId);
      notify('Đã xóa giao dịch và hoàn lại số dư tài khoản');
      void loadList();
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể xóa giao dịch', 'error');
    }
  };

  const handleImportCsv = async (e: React.FormEvent) => {
    e.preventDefault();
    const accId = csvAccountId || accounts[0]?.id;
    if (!accId || !csvText.trim()) return;
    setImportingCsv(true);
    try {
      const res = await financeApi.importCsv({ account_id: accId, csv_text: csvText, file_name: 'sao-ke.csv' });
      notify(`Nhập CSV xong: thêm ${res.data.imported_count} dòng, bỏ qua ${res.data.duplicate_count} dòng trùng.`);
      setCsvText('');
      setShowCsvImport(false);
      void loadList();
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi nhập CSV', 'error');
    } finally {
      setImportingCsv(false);
    }
  };

  const handleCreateRecurring = async (e: React.FormEvent) => {
    e.preventDefault();
    const accId = accFilter || accounts[0]?.id;
    const amt = Number(recAmount.replace(/\D/g, ''));
    if (!accId || !recTitle.trim() || !amt) return;
    try {
      await financeApi.createRecurring({
        title: recTitle.trim(),
        account_id: accId,
        amount: amt,
        tx_type: 'expense',
        frequency: recFreq,
        next_run_date: recDate,
      });
      setRecTitle('');
      setRecAmount('');
      notify('Đã tạo giao dịch định kỳ');
      void loadList();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tạo được giao dịch định kỳ', 'error');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Sổ giao dịch tài chính cá nhân</h2>
            <p className="panel-sub">Tự động chống trùng lặp, nhận diện chuyển khoản nội bộ và lưu lịch sử chỉnh sửa.</p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-sm" onClick={() => setShowCsvImport((v) => !v)}>
              <Upload size={13} aria-hidden="true" />
              <span>Nhập sao kê CSV</span>
            </button>
            <a className="btn btn-sm" href="/api/v1/finance/transactions/export.csv" download="pay-finance-transactions.csv">
              <Download size={13} aria-hidden="true" />
              <span>Xuất CSV</span>
            </a>
            <button type="button" className="btn btn-primary btn-sm" onClick={onOpenQuickTx}>
              <Plus size={13} aria-hidden="true" />
              <span>Thêm giao dịch</span>
            </button>
          </div>
        </div>

        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {showCsvImport && (
            <form onSubmit={(e) => void handleImportCsv(e)} className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Tài khoản nhận sao kê</span>
                  <select className="select" value={csvAccountId || accounts[0]?.id || ''} onChange={(e) => setCsvAccountId(e.target.value)}>
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Hoặc chọn tệp .csv từ máy</span>
                  <input
                    type="file"
                    accept=".csv,.txt,text/csv"
                    className="input"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      void f.text().then((txt) => setCsvText(txt));
                    }}
                  />
                </label>
              </div>
              <textarea
                className="textarea mono"
                rows={4}
                placeholder={'Ngày giao dịch,Nội dung,Ghi nợ,Ghi có,Mã tham chiếu\n04/12/2026,Cà phê Highlands,55000,0,FT2601\n04/12/2026,Nhận lương tháng 12,0,25000000,FT2602'}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="submit" className="btn btn-primary btn-sm" disabled={importingCsv}>
                  {importingCsv ? 'Đang nhập...' : 'Xử lý nhập CSV'}
                </button>
                <button type="button" className="btn btn-sm" onClick={() => setShowCsvImport(false)}>
                  Đóng
                </button>
              </div>
            </form>
          )}

          <div className="form-grid">
            <div style={{ position: 'relative' }}>
              <Search size={14} style={{ position: 'absolute', left: 10, top: 12, color: 'var(--ink-muted)' }} aria-hidden="true" />
              <input
                className="input"
                style={{ paddingLeft: 32 }}
                placeholder="Tìm nội dung, đối tượng, mã tham chiếu..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <select className="select" value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
              <option value="">Tất cả loại (Thu, Chi, Nội bộ)</option>
              <option value="expense">Chỉ Chi tiêu</option>
              <option value="income">Chỉ Thu nhập</option>
              <option value="transfer">Chỉ Chuyển khoản nội bộ</option>
            </select>
            <select className="select" value={accFilter} onChange={(e) => setAccFilter(e.target.value)}>
              <option value="">Tất cả tài khoản</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>

          {loading ? (
            <div className="skeleton" style={{ height: 140 }} />
          ) : txs.length === 0 ? (
            <div className="empty-state" style={{ padding: 26 }}>
              <p style={{ margin: 0, color: 'var(--ink-muted)' }}>Không có giao dịch nào khớp bộ lọc.</p>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {txs.map((tx) => (
                <div key={tx.id} className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <div>
                      <strong style={{ fontSize: '13.5px' }}>{tx.description || 'Giao dịch'}</strong>
                      <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                        {accMap.get(tx.account_id) || tx.account_id} · {tx.transacted_at.slice(0, 16).replace('T', ' ')}
                        {tx.bank_ref_id ? ` · Ref: ${tx.bank_ref_id}` : ''}
                        {tx.edit_history.length > 0 ? ` · Đã sửa ${tx.edit_history.length} lần` : ''}
                      </div>
                    </div>
                    <div
                      className="mono"
                      style={{
                        fontWeight: 700,
                        fontSize: '15px',
                        color:
                          tx.tx_type === 'income'
                            ? 'var(--emerald-ink)'
                            : tx.tx_type === 'expense'
                              ? 'var(--danger)'
                              : 'var(--ink-secondary)',
                      }}
                    >
                      {tx.tx_type === 'income' ? '+' : tx.tx_type === 'expense' ? '-' : ''}
                      {fmt(tx.amount)}
                    </div>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      {tx.tx_type === 'transfer' ? (
                        <span className="badge badge-neutral">Chuyển khoản nội bộ ({tx.transfer_direction === 'out' ? 'Chuyển đi' : 'Nhận vào'})</span>
                      ) : (
                        <select
                          className="select"
                          style={{ width: 'auto', minHeight: 30, fontSize: '12.5px', padding: '4px 8px' }}
                          value={tx.category_id || ''}
                          onChange={(e) => void handleCategoryChange(tx.id, e.target.value)}
                          aria-label={`Đổi danh mục cho ${tx.description}`}
                        >
                          <option value="">Chưa phân loại</option>
                          {categories
                            .filter((c) => c.kind === (tx.tx_type === 'income' ? 'income' : 'expense'))
                            .map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}
                              </option>
                            ))}
                        </select>
                      )}
                      {tx.attachments && tx.attachments.length > 0 && (
                        <span className="badge badge-brand">{tx.attachments.length} ảnh hóa đơn</span>
                      )}
                    </div>
                    <button type="button" className="btn btn-sm" onClick={() => void handleDeleteTx(tx.id)}>
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Recurring Transactions */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Giao dịch định kỳ tự động</h2>
            <p className="panel-sub">Tự động hạch toán tiền lương hoặc khoản chi lặp lại theo chu kỳ đã chọn.</p>
          </div>
          <span className="badge badge-neutral">{recurring.length} lịch</span>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <form onSubmit={(e) => void handleCreateRecurring(e)} className="form-grid" style={{ alignItems: 'end' }}>
            <label className="field">
              <span className="field-label">Tên khoản định kỳ</span>
              <input className="input" placeholder="VD: Gói Gym tháng" value={recTitle} onChange={(e) => setRecTitle(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Số tiền (VND)</span>
              <input className="input mono" inputMode="numeric" placeholder="500000" value={recAmount} onChange={(e) => setRecAmount(e.target.value.replace(/\D/g, ''))} />
            </label>
            <label className="field">
              <span className="field-label">Chu kỳ</span>
              <select className="select" value={recFreq} onChange={(e) => setRecFreq(e.target.value as FinanceRecurringFrequency)}>
                <option value="daily">Hàng ngày</option>
                <option value="weekly">Hàng tuần</option>
                <option value="monthly">Hàng tháng</option>
                <option value="quarterly">Hàng quý</option>
                <option value="yearly">Hàng năm</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Ngày chạy tiếp</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <input type="date" className="input mono" value={recDate} onChange={(e) => setRecDate(e.target.value)} />
                <button type="submit" className="btn btn-primary btn-sm">
                  <Plus size={14} />
                </button>
              </div>
            </label>
          </form>

          {recurring.map((r) => (
            <div key={r.id} className="flat-well" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <strong>{r.title}</strong>
                <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                  {r.frequency} · Chạy tiếp: {r.next_run_date}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                <span className="mono" style={{ fontWeight: 700 }}>{fmt(r.amount)}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void financeApi.deleteRecurring(r.id).then(() => void loadList())}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

export function FinanceBudgetsSection({
  budgets,
  categories,
  currency,
  locale,
  onMutated,
}: {
  budgets: BudgetRecord[];
  categories: FinanceCategoryRecord[];
  currency: string;
  locale: FinanceLocale;
  onMutated: () => void;
}) {
  const { notify } = useToast();
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [name, setName] = useState('Ngân sách chi tiêu tháng');
  const [totalLimit, setTotalLimit] = useState('');
  const [rollover, setRollover] = useState(true);
  const [catId, setCatId] = useState('');
  const [catLimit, setCatLimit] = useState('');
  const [allocs, setAllocs] = useState<Array<{ category_id: string; limit_amount: number }>>([]);
  const fmt = (n: number) => formatCurrencyAmount(n, currency, locale);
  const expenseCats = useMemo(() => categories.filter((c) => c.kind === 'expense'), [categories]);

  const addAlloc = () => {
    const cid = catId || expenseCats[0]?.id;
    const lim = Number(catLimit.replace(/\D/g, ''));
    if (!cid || !lim) return;
    setAllocs((prev) => [...prev.filter((p) => p.category_id !== cid), { category_id: cid, limit_amount: lim }]);
    setCatLimit('');
  };

  const handleSaveBudget = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await financeApi.upsertBudget({
        month,
        name: name.trim() || `Ngân sách ${month}`,
        total_limit: Number(totalLimit.replace(/\D/g, '') || 0) || undefined,
        rollover_enabled: rollover,
        categories: allocs,
      });
      notify('Đã lưu ngân sách tháng');
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi lưu ngân sách', 'error');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Thiết lập ngân sách &amp; Chuyển dư kỳ (Rollover)</h2>
            <p className="panel-sub">Tự động cảnh báo khi mức chi chạm ngưỡng 50%, 80% và 100%.</p>
          </div>
        </div>
        <div className="panel-body">
          <form onSubmit={(e) => void handleSaveBudget(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div className="form-grid">
              <label className="field">
                <span className="field-label">Tháng áp dụng</span>
                <input type="month" className="input mono" value={month} onChange={(e) => setMonth(e.target.value)} />
              </label>
              <label className="field">
                <span className="field-label">Tên ngân sách</span>
                <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label className="field">
                <span className="field-label">Tổng hạn mức (bỏ trống = cộng từ danh mục)</span>
                <input
                  className="input mono"
                  inputMode="numeric"
                  placeholder="VD: 15000000"
                  value={totalLimit}
                  onChange={(e) => setTotalLimit(e.target.value.replace(/\D/g, ''))}
                />
              </label>
            </div>

            <label className="switch-row" style={{ cursor: 'pointer' }}>
              <div className="switch-copy">
                <strong>Bật Rollover (chuyển ngân sách còn dư tháng trước sang tháng này)</strong>
                <span>Khoản chưa tiêu hết của kỳ trước sẽ cộng thêm vào hạn mức hiệu lực.</span>
              </div>
              <input type="checkbox" checked={rollover} onChange={(e) => setRollover(e.target.checked)} />
            </label>

            <div className="form-grid" style={{ alignItems: 'end' }}>
              <label className="field">
                <span className="field-label">Danh mục chi tiêu</span>
                <select className="select" value={catId || expenseCats[0]?.id || ''} onChange={(e) => setCatId(e.target.value)}>
                  {expenseCats.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="field-label">Hạn mức danh mục (VND)</span>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="input mono"
                    inputMode="numeric"
                    placeholder="VD: 4000000"
                    value={catLimit}
                    onChange={(e) => setCatLimit(e.target.value.replace(/\D/g, ''))}
                  />
                  <button type="button" className="btn btn-sm" onClick={addAlloc}>
                    Thêm dòng
                  </button>
                </div>
              </label>
            </div>

            {allocs.length > 0 && (
              <div className="chip-group">
                {allocs.map((a) => {
                  const cat = expenseCats.find((c) => c.id === a.category_id);
                  return (
                    <span key={a.category_id} className="badge badge-neutral">
                      {cat?.name || a.category_id}: {fmt(a.limit_amount)}
                    </span>
                  );
                })}
              </div>
            )}

            <div>
              <button type="submit" className="btn btn-primary">
                Lưu ngân sách tháng
              </button>
            </div>
          </form>
        </div>
      </section>

      {budgets.map((b) => (
        <section key={b.id} className="panel">
          <div className="panel-header">
            <div>
              <h2>{b.name} ({b.month})</h2>
              <p className="panel-sub">
                Đã dùng {fmt(b.total_spent)} / Còn lại {fmt(b.total_remaining)} ({b.utilization_pct}%)
                {b.rollover_enabled && b.rollover_amount > 0 ? ` · Đã cộng Rollover +${fmt(b.rollover_amount)}` : ''}
              </p>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => void financeApi.deleteBudget(b.id).then(onMutated)}>
              <Trash2 size={13} />
            </button>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {b.categories.map((cat) => (
              <div key={cat.id} className="flat-well">
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13.5px', marginBottom: 6 }}>
                  <strong>{cat.category_name}</strong>
                  <span className="mono">
                    {fmt(cat.spent_amount)} / {fmt(cat.effective_limit)} ({cat.utilization_pct}%)
                  </span>
                </div>
                <div className="pf-progress-track">
                  <div
                    className="pf-progress-fill"
                    style={{
                      width: `${Math.min(100, cat.utilization_pct)}%`,
                      background: cat.alert_level >= 100 ? 'var(--danger)' : cat.alert_level >= 80 ? 'var(--warning)' : 'var(--brand)',
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

export function FinanceReportsSection({
  accounts,
  currency,
  locale,
}: {
  accounts: FinancialAccountRecord[];
  currency: string;
  locale: FinanceLocale;
}) {
  const { notify } = useToast();
  const [period, setPeriod] = useState<FinancePeriod>('month');
  const [accountId, setAccountId] = useState('');
  const [report, setReport] = useState<CashFlowAnalyticsReport | null>(null);
  const fmt = (n: number) => formatCurrencyAmount(n, currency, locale);

  const load = useCallback(async () => {
    try {
      const res = await financeApi.getCashFlowReport(period, accountId || undefined);
      setReport(res.data);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được báo cáo dòng tiền', 'error');
    }
  }, [period, accountId, notify]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!report) return <div className="skeleton" style={{ height: 240 }} />;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div className="segmented">
          {(['day', 'week', 'month', 'quarter', 'year'] as const).map((p) => (
            <button key={p} type="button" className={period === p ? 'is-active' : ''} onClick={() => setPeriod(p)}>
              {FINANCE_I18N[locale].periods[p]}
            </button>
          ))}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <select className="select" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            <option value="">Tất cả tài khoản</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <button type="button" className="btn btn-sm" onClick={() => void load()}>
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      <div className="pf-kpi-strip">
        <div className="flat-well">
          <div className="pf-kpi-label">Tỷ lệ tiết kiệm</div>
          <div className="pf-kpi-val mono">{report.savings_rate_pct}%</div>
          <div className="pf-kpi-sub">Dòng tiền ròng: {fmt(report.net_cashflow)}</div>
        </div>
        <div className="flat-well">
          <div className="pf-kpi-label">Chi tiêu TB / ngày</div>
          <div className="pf-kpi-val mono">{fmt(report.avg_daily_expense)}</div>
          <div className="pf-kpi-sub">So kỳ trước: {report.previous_period.expense_change_pct}%</div>
        </div>
        <div className="flat-well">
          <div className="pf-kpi-label">Dự báo số dư cuối tháng</div>
          <div className="pf-kpi-val mono">{fmt(report.projected_eom_balance)}</div>
          <div className="pf-kpi-sub">Tính từ tốc độ chi + hóa đơn sắp tới</div>
        </div>
        <div className="flat-well">
          <div className="pf-kpi-label">So với cùng kỳ năm ngoái</div>
          <div className="pf-kpi-val mono">{report.year_over_year.income_change_pct >= 0 ? `+${report.year_over_year.income_change_pct}%` : `${report.year_over_year.income_change_pct}%`}</div>
          <div className="pf-kpi-sub">Chi tiêu YoY: {report.year_over_year.expense_change_pct}%</div>
        </div>
      </div>

      <div className="form-grid">
        <section className="panel">
          <div className="panel-header">
            <h2>Thu nhập &amp; Chi tiêu theo thời gian</h2>
          </div>
          <div className="panel-body">
            <IncomeExpenseBarChart series={report.series} currency={currency} locale={locale} />
          </div>
        </section>
        <section className="panel">
          <div className="panel-header">
            <h2>Cơ cấu chi tiêu theo danh mục</h2>
          </div>
          <div className="panel-body">
            <CategoryDonutChart slices={report.category_breakdown} currency={currency} locale={locale} />
          </div>
        </section>
      </div>
    </div>
  );
}
