import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Plus, Trash2 } from 'lucide-react';
import {
  formatCurrencyAmount,
  type AssetRecord,
  type BillRecord,
  type DebtPayoffPlan,
  type DebtRecord,
  type FinanceBillKind,
  type FinanceCategoryRecord,
  type FinanceDebtDirection,
  type FinanceDebtKind,
  type FinanceGoalKind,
  type FinanceLocale,
  type FinancialAccountRecord,
  type SavingsGoalRecord,
} from '../../shared/finance-types';
import { useToast } from '../components/Toast';
import { financeApi } from '../finance-api';

export function FinanceBillsSection({
  accounts,
  categories,
  currency,
  locale,
  onMutated,
}: {
  accounts: FinancialAccountRecord[];
  categories: FinanceCategoryRecord[];
  currency: string;
  locale: FinanceLocale;
  onMutated: () => void;
}) {
  const { notify } = useToast();
  const [bills, setBills] = useState<BillRecord[]>([]);
  const [name, setName] = useState('');
  const [billKind, setBillKind] = useState<FinanceBillKind>('electricity');
  const [amount, setAmount] = useState('');
  const [dueDate, setDueDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [cycle, setCycle] = useState<BillRecord['billing_cycle']>('monthly');
  const [accountId, setAccountId] = useState(accounts[0]?.id || '');

  const fmt = (n: number) => formatCurrencyAmount(n, currency, locale);
  const load = useCallback(async () => {
    try {
      const res = await financeApi.listBills();
      setBills(res.data);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được danh sách hóa đơn', 'error');
    }
  }, [notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const amt = Number(amount.replace(/\D/g, ''));
    if (!name.trim() || !amt) return;
    try {
      await financeApi.createBill({
        name: name.trim(),
        bill_kind: billKind,
        expected_amount: amt,
        due_date: dueDate,
        billing_cycle: cycle,
        account_id: accountId || accounts[0]?.id || null,
        category_id: categories.find((c) => c.kind === 'expense')?.id || null,
      });
      setName('');
      setAmount('');
      notify('Đã lưu lịch hóa đơn mới');
      void load();
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tạo được hóa đơn', 'error');
    }
  };

  const handleMarkPaid = async (b: BillRecord) => {
    try {
      await financeApi.payBill(b.id, { account_id: b.account_id || accounts[0]?.id || null });
      notify(`Đã ghi nhận thanh toán "${b.name}"`);
      void load();
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không ghi nhận được thanh toán', 'error');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Hóa đơn &amp; Thanh toán định kỳ</h2>
            <p className="panel-sub">Theo dõi hạn thanh toán điện, nước, Internet, tiền nhà, thẻ tín dụng — hệ thống nhắc hạn trước chứ không tự trừ tiền hộ.</p>
          </div>
          <span className="badge badge-neutral">{bills.length} hóa đơn</span>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <form onSubmit={(e) => void handleCreate(e)} className="form-grid" style={{ alignItems: 'end' }}>
            <label className="field">
              <span className="field-label">Tên hóa đơn</span>
              <input className="input" placeholder="VD: Tiền điện EVN tháng" value={name} onChange={(e) => setName(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Nhóm hóa đơn</span>
              <select className="select" value={billKind} onChange={(e) => setBillKind(e.target.value as FinanceBillKind)}>
                <option value="electricity">Tiền điện</option>
                <option value="water">Tiền nước</option>
                <option value="internet">Internet</option>
                <option value="rent">Tiền thuê nhà</option>
                <option value="tuition">Tiền học</option>
                <option value="installment">Trả góp</option>
                <option value="credit_card">Thẻ tín dụng</option>
                <option value="subscription">Dịch vụ đăng ký</option>
                <option value="personal">Thanh toán cá nhân</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Số tiền dự kiến (VND)</span>
              <input className="input mono" inputMode="numeric" placeholder="850000" value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, ''))} required />
            </label>
            <label className="field">
              <span className="field-label">Ngày đến hạn &amp; Chu kỳ</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <input type="date" className="input mono" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
                <select className="select" value={cycle} onChange={(e) => setCycle(e.target.value as BillRecord['billing_cycle'])}>
                  <option value="monthly">Hàng tháng</option>
                  <option value="quarterly">Hàng quý</option>
                  <option value="yearly">Hàng năm</option>
                  <option value="once">1 lần</option>
                </select>
              </div>
            </label>
            <label className="field">
              <span className="field-label">Tài khoản thanh toán</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <select className="select" value={accountId || accounts[0]?.id || ''} onChange={(e) => setAccountId(e.target.value)}>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                <button type="submit" className="btn btn-primary btn-sm">
                  <Plus size={14} />
                  <span>Thêm</span>
                </button>
              </div>
            </label>
          </form>

          {bills.length === 0 ? (
            <div className="empty-state" style={{ padding: 22 }}>
              <p style={{ margin: 0, color: 'var(--ink-muted)' }}>Chưa có hóa đơn định kỳ nào.</p>
            </div>
          ) : (
            bills.map((b) => (
              <div key={b.id} className="flat-well" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <strong style={{ fontSize: '14px' }}>{b.name}</strong>
                  <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                    Hạn: {b.due_date} · Chu kỳ: {b.billing_cycle}
                    {b.last_paid_at ? ` · Trả gần nhất: ${b.last_paid_at.slice(0, 10)}` : ''}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className="mono" style={{ fontWeight: 700 }}>{fmt(b.expected_amount)}</span>
                  <span className={b.status === 'paid' ? 'badge badge-success' : b.status === 'overdue' ? 'badge badge-danger' : 'badge badge-neutral'}>
                    {b.status === 'paid' ? 'Đã thanh toán' : b.status === 'overdue' ? 'Quá hạn' : `Còn ${Math.max(0, b.days_until_due || 0)} ngày`}
                  </span>
                  {b.status !== 'paid' && (
                    <button type="button" className="btn btn-sm btn-primary" onClick={() => void handleMarkPaid(b)}>
                      <CheckCircle2 size={13} />
                      <span>Đã trả</span>
                    </button>
                  )}
                  <button type="button" className="btn btn-sm" onClick={() => void financeApi.deleteBill(b.id).then(() => { void load(); onMutated(); })}>
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

export function FinanceGoalsSection({
  goals,
  accounts,
  currency,
  locale,
  onMutated,
}: {
  goals: SavingsGoalRecord[];
  accounts: FinancialAccountRecord[];
  currency: string;
  locale: FinanceLocale;
  onMutated: () => void;
}) {
  const { notify } = useToast();
  const [name, setName] = useState('');
  const [goalKind, setGoalKind] = useState<FinanceGoalKind>('emergency');
  const [targetAmount, setTargetAmount] = useState('');
  const [targetDate, setTargetDate] = useState(() => {
    const d = new Date();
    d.setMonth(d.getMonth() + 6);
    return d.toISOString().slice(0, 10);
  });
  const [contribAmounts, setContribAmounts] = useState<Record<string, string>>({});

  const fmt = (n: number) => formatCurrencyAmount(n, currency, locale);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const tgt = Number(targetAmount.replace(/\D/g, ''));
    if (!name.trim() || !tgt) return;
    try {
      await financeApi.createGoal({
        name: name.trim(),
        goal_kind: goalKind,
        target_amount: tgt,
        target_date: targetDate,
        linked_account_id: accounts[0]?.id || null,
      });
      setName('');
      setTargetAmount('');
      notify('Đã tạo mục tiêu tiết kiệm mới');
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi tạo mục tiêu', 'error');
    }
  };

  const handleContribute = async (goalId: string) => {
    const val = Number((contribAmounts[goalId] || '').replace(/\D/g, ''));
    if (!val || val <= 0) return;
    try {
      await financeApi.contributeGoal(goalId, { amount: val, account_id: accounts[0]?.id || null });
      setContribAmounts((prev) => ({ ...prev, [goalId]: '' }));
      notify('Đã nạp thêm vào mục tiêu tiết kiệm');
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không góp được tiền vào mục tiêu', 'error');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Mục tiêu tiết kiệm</h2>
            <p className="panel-sub">Tự tính số tiền cần để dành mỗi tháng dựa trên thời hạn bạn đặt ra.</p>
          </div>
          <span className="badge badge-neutral">{goals.length} mục tiêu</span>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <form onSubmit={(e) => void handleCreate(e)} className="form-grid" style={{ alignItems: 'end' }}>
            <label className="field">
              <span className="field-label">Tên mục tiêu</span>
              <input className="input" placeholder="VD: Quỹ dự phòng 6 tháng, Mua xe..." value={name} onChange={(e) => setName(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Nhóm mục tiêu</span>
              <select className="select" value={goalKind} onChange={(e) => setGoalKind(e.target.value as FinanceGoalKind)}>
                <option value="emergency">Quỹ dự phòng</option>
                <option value="phone">Mua điện thoại</option>
                <option value="vehicle">Mua xe</option>
                <option value="travel">Du lịch</option>
                <option value="house">Mua nhà</option>
                <option value="custom">Mục tiêu tùy chỉnh</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Số tiền mục tiêu (VND)</span>
              <input className="input mono" inputMode="numeric" placeholder="50000000" value={targetAmount} onChange={(e) => setTargetAmount(e.target.value.replace(/\D/g, ''))} required />
            </label>
            <label className="field">
              <span className="field-label">Ngày hoàn thành dự kiến</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <input type="date" className="input mono" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} />
                <button type="submit" className="btn btn-primary btn-sm">
                  <Plus size={14} />
                  <span>Tạo</span>
                </button>
              </div>
            </label>
          </form>

          {goals.map((g) => (
            <div key={g.id} className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <strong style={{ fontSize: '14.5px' }}>{g.name}</strong>
                  <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                    Hạn: {g.target_date} · Còn {g.months_remaining} tháng · Cần tiết kiệm{' '}
                    <strong>{fmt(g.required_monthly_saving)}/tháng</strong>
                  </div>
                </div>
                <span className={g.status === 'completed' ? 'badge badge-success' : 'badge badge-brand'}>
                  {g.progress_pct}% ({fmt(g.current_amount)} / {fmt(g.target_amount)})
                </span>
              </div>

              <div className="pf-progress-track">
                <div className="pf-progress-fill" style={{ width: `${g.progress_pct}%`, background: 'var(--emerald)' }} />
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    className="input mono"
                    style={{ width: 150 }}
                    inputMode="numeric"
                    placeholder="Góp thêm VND"
                    value={contribAmounts[g.id] || ''}
                    onChange={(e) => setContribAmounts((p) => ({ ...p, [g.id]: e.target.value.replace(/\D/g, '') }))}
                  />
                  <button type="button" className="btn btn-sm btn-primary" onClick={() => void handleContribute(g.id)}>
                    Nạp tiết kiệm
                  </button>
                </div>
                <button type="button" className="btn btn-sm" onClick={() => void financeApi.deleteGoal(g.id).then(onMutated)}>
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

export function FinanceDebtsSection({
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
  const [debts, setDebts] = useState<DebtRecord[]>([]);
  const [payoff, setPayoff] = useState<{ avalanche: DebtPayoffPlan; snowball: DebtPayoffPlan } | null>(null);
  const [extraMonthly, setExtraMonthly] = useState('2000000');

  const [name, setName] = useState('');
  const [debtKind, setDebtKind] = useState<FinanceDebtKind>('credit_card');
  const [direction, setDirection] = useState<FinanceDebtDirection>('payable');
  const [principal, setPrincipal] = useState('');
  const [ratePct, setRatePct] = useState('18');
  const [minPay, setMinPay] = useState('1000000');
  const [payInput, setPayInput] = useState<Record<string, string>>({});

  const fmt = (n: number) => formatCurrencyAmount(n, currency, locale);
  const load = useCallback(async () => {
    try {
      const res = await financeApi.listDebts(Number(extraMonthly.replace(/\D/g, '') || 0));
      setDebts(res.data.debts);
      setPayoff(res.data.payoff);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được khoản nợ', 'error');
    }
  }, [extraMonthly, notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const p = Number(principal.replace(/\D/g, ''));
    if (!name.trim() || !p) return;
    try {
      await financeApi.createDebt({
        name: name.trim(),
        debt_kind: debtKind,
        direction,
        principal_amount: p,
        interest_rate_pct: Number(ratePct || 0),
        minimum_monthly_payment: Number(minPay.replace(/\D/g, '') || 0),
      });
      setName('');
      setPrincipal('');
      notify('Đã thêm khoản vay / nợ');
      void load();
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thêm được khoản nợ', 'error');
    }
  };

  const handlePayDebt = async (debtId: string) => {
    const val = Number((payInput[debtId] || '').replace(/\D/g, ''));
    if (!val || val <= 0) return;
    try {
      await financeApi.payDebt(debtId, { total_amount: val, account_id: accounts[0]?.id || null });
      setPayInput((p) => ({ ...p, [debtId]: '' }));
      notify('Đã ghi nhận kỳ trả nợ');
      void load();
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Lỗi thanh toán nợ', 'error');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Quản lý khoản vay, thẻ tín dụng &amp; Cho vay</h2>
            <p className="panel-sub">Tự động tách gốc / lãi và mô phỏng chiến lược trả nợ Avalanche &amp; Snowball.</p>
          </div>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <form onSubmit={(e) => void handleCreate(e)} className="form-grid" style={{ alignItems: 'end' }}>
            <label className="field">
              <span className="field-label">Tên khoản vay / nợ</span>
              <input className="input" placeholder="VD: Thẻ tín dụng VPBank, Vay mua xe" value={name} onChange={(e) => setName(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Chiều &amp; Loại</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <select className="select" value={direction} onChange={(e) => setDirection(e.target.value as FinanceDebtDirection)}>
                  <option value="payable">Mình nợ / Vay</option>
                  <option value="receivable">Cho vay / Phải thu</option>
                </select>
                <select className="select" value={debtKind} onChange={(e) => setDebtKind(e.target.value as FinanceDebtKind)}>
                  <option value="bank_loan">Vay ngân hàng</option>
                  <option value="credit_card">Thẻ tín dụng</option>
                  <option value="installment">Trả góp</option>
                  <option value="personal_loan">Vay cá nhân</option>
                  <option value="lent_out">Cho bạn bè vay</option>
                </select>
              </div>
            </label>
            <label className="field">
              <span className="field-label">Số dư nợ (VND)</span>
              <input className="input mono" inputMode="numeric" placeholder="20000000" value={principal} onChange={(e) => setPrincipal(e.target.value.replace(/\D/g, ''))} required />
            </label>
            <label className="field">
              <span className="field-label">Lãi suất (%/năm) &amp; Trả tối thiểu</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <input className="input mono" style={{ width: 80 }} value={ratePct} onChange={(e) => setRatePct(e.target.value)} />
                <input className="input mono" placeholder="Tối thiểu/tháng" value={minPay} onChange={(e) => setMinPay(e.target.value.replace(/\D/g, ''))} />
                <button type="submit" className="btn btn-primary btn-sm">
                  <Plus size={14} />
                </button>
              </div>
            </label>
          </form>

          {debts.map((d) => (
            <div key={d.id} className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <strong>{d.name}</strong>{' '}
                  <span className="badge badge-neutral">
                    {d.direction === 'receivable' ? 'Phải thu' : 'Phải trả'} · {(d.interest_bps / 100).toFixed(1)}%/năm
                  </span>
                </div>
                <div className="mono" style={{ fontWeight: 700, fontSize: '15px' }}>
                  Còn: {fmt(d.current_balance)} / {fmt(d.principal_amount)}
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="input mono"
                    style={{ width: 140 }}
                    inputMode="numeric"
                    placeholder="Số tiền trả/thu"
                    value={payInput[d.id] || ''}
                    onChange={(e) => setPayInput((p) => ({ ...p, [d.id]: e.target.value.replace(/\D/g, '') }))}
                  />
                  <button type="button" className="btn btn-sm btn-primary" onClick={() => void handlePayDebt(d.id)}>
                    Ghi nhận trả nợ
                  </button>
                </div>
                <button type="button" className="btn btn-sm" onClick={() => void financeApi.deleteDebt(d.id).then(() => { void load(); onMutated(); })}>
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {payoff && (payoff.avalanche.payoff_order.length > 0 || payoff.snowball.payoff_order.length > 0) && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>So sánh kế hoạch trả nợ: Avalanche vs Snowball</h2>
              <p className="panel-sub">Nhập số tiền trả thêm mỗi tháng để xem lợi ích tiết kiệm tiền lãi.</p>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '12.5px' }}>
              <span>Trả thêm/tháng:</span>
              <input
                className="input mono"
                style={{ width: 130 }}
                value={extraMonthly}
                onChange={(e) => setExtraMonthly(e.target.value.replace(/\D/g, ''))}
              />
            </label>
          </div>
          <div className="panel-body">
            <div className="form-grid">
              {[
                { title: 'Avalanche (Ưu tiên lãi suất cao nhất trước)', plan: payoff.avalanche },
                { title: 'Snowball (Ưu tiên món nợ nhỏ nhất trước)', plan: payoff.snowball },
              ].map(({ title, plan }) => (
                <div key={plan.strategy} className="flat-well">
                  <strong style={{ fontSize: '14px' }}>{title}</strong>
                  <div className="mono" style={{ fontSize: '13px', marginTop: 6 }}>
                    Sạch nợ sau: <strong>{plan.months_to_payoff} tháng</strong> · Tổng lãi:{' '}
                    <strong>{fmt(plan.total_interest_paid)}</strong>
                  </div>
                  <div style={{ fontSize: '12.5px', color: 'var(--emerald-ink)', marginTop: 4 }}>
                    Tiết kiệm lãi so với chỉ trả tối thiểu: {fmt(plan.interest_saved_vs_min)}
                  </div>
                  <ol style={{ margin: '8px 0 0 18px', padding: 0, fontSize: '12.5px' }}>
                    {plan.payoff_order.map((step) => (
                      <li key={step.debt_id}>
                        {step.name} — xong ở tháng thứ {step.payoff_month}
                      </li>
                    ))}
                  </ol>
                </div>
              ))}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

export function FinanceAssetsSection({
  currency,
  locale,
  onMutated,
}: {
  currency: string;
  locale: FinanceLocale;
  onMutated: () => void;
}) {
  const { notify } = useToast();
  const [assets, setAssets] = useState<AssetRecord[]>([]);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<AssetRecord['asset_kind']>('gold');
  const [value, setValue] = useState('');
  const [reval, setReval] = useState<Record<string, string>>({});

  const fmt = (n: number) => formatCurrencyAmount(n, currency, locale);
  const load = useCallback(async () => {
    try {
      const res = await financeApi.listAssets();
      setAssets(res.data);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không tải được tài sản', 'error');
    }
  }, [notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const val = Number(value.replace(/\D/g, ''));
    if (!name.trim() || !val) return;
    try {
      await financeApi.createAsset({ name: name.trim(), asset_kind: kind, current_value: val });
      setName('');
      setValue('');
      notify('Đã thêm tài sản mới');
      void load();
      onMutated();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thêm được tài sản', 'error');
    }
  };

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2>Quản lý tài sản &amp; Định giá theo thời gian</h2>
          <p className="panel-sub">Theo dõi vàng, bất động sản, xe cộ, chứng khoán/tiết kiệm ngoài tài khoản thanh toán để tính Tài sản ròng.</p>
        </div>
        <span className="badge badge-neutral">
          Tổng tài sản rời: {fmt(assets.reduce((s, a) => s + a.current_value, 0))}
        </span>
      </div>
      <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <form onSubmit={(e) => void handleCreate(e)} className="form-grid" style={{ alignItems: 'end' }}>
          <label className="field">
            <span className="field-label">Tên tài sản</span>
            <input className="input" placeholder="VD: Vàng SJC 2 lượng, Căn hộ..." value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
          <label className="field">
            <span className="field-label">Loại tài sản</span>
            <select className="select" value={kind} onChange={(e) => setKind(e.target.value as AssetRecord['asset_kind'])}>
              <option value="gold">Vàng</option>
              <option value="real_estate">Bất động sản</option>
              <option value="vehicle">Xe cộ</option>
              <option value="savings">Sổ tiết kiệm</option>
              <option value="investment">Đầu tư / Cổ phiếu</option>
              <option value="cash">Tiền mặt cất giữ</option>
              <option value="other">Tài sản khác</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">Giá trị ước tính hiện tại (VND)</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input className="input mono" inputMode="numeric" placeholder="160000000" value={value} onChange={(e) => setValue(e.target.value.replace(/\D/g, ''))} required />
              <button type="submit" className="btn btn-primary btn-sm">
                <Plus size={14} />
              </button>
            </div>
          </label>
        </form>

        {assets.map((a) => (
          <div key={a.id} className="flat-well" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div>
              <strong>{a.name}</strong>
              <div className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                Giá mua: {fmt(a.purchase_value)} · {a.valuation_history.length} mốc định giá
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span className="mono" style={{ fontWeight: 700 }}>{fmt(a.current_value)}</span>
              <input
                className="input mono"
                style={{ width: 130 }}
                inputMode="numeric"
                placeholder="Giá trị mới"
                value={reval[a.id] || ''}
                onChange={(e) => setReval((p) => ({ ...p, [a.id]: e.target.value.replace(/\D/g, '') }))}
              />
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  const nv = Number((reval[a.id] || '').replace(/\D/g, ''));
                  if (!nv) return;
                  void financeApi.updateAsset(a.id, nv).then(() => {
                    setReval((p) => ({ ...p, [a.id]: '' }));
                    notify('Đã cập nhật định giá tài sản');
                    void load();
                    onMutated();
                  });
                }}
              >
                Cập nhật giá
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void financeApi.deleteAsset(a.id).then(() => { void load(); onMutated(); })}>
                <Trash2 size={13} />
              </button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
