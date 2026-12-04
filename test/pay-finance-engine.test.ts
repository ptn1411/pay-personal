import { describe, expect, it } from 'vitest';
import {
  assertNoForbiddenBankSecrets,
  calculateRolloverAmount,
  categorizeTransaction,
  computeBudgetProgress,
  computeCashFlowAnalytics,
  computeFinanceDedupeHash,
  computeGoalProgress,
  maskAccountIdentifier,
  parseFinanceStatementCsv,
  simulateDebtPayoffStrategy,
} from '../src/shared/finance-engine';
import {
  DEFAULT_FINANCE_CATEGORIES,
  type AssetRecord,
  type DebtRecord,
  type FinanceCategoryRecord,
  type FinanceRuleRecord,
  type FinanceTransactionRecord,
  type FinancialAccountRecord,
} from '../src/shared/finance-types';

const TEST_CATEGORIES: FinanceCategoryRecord[] = DEFAULT_FINANCE_CATEGORIES.map((c, idx) => ({
  id: `cat_${c.slug}`,
  user_id: 'u1',
  parent_id: null,
  name: c.name,
  name_en: c.name_en,
  kind: c.kind,
  icon: c.icon,
  color: c.color,
  is_system: true,
  sort_order: idx + 1,
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
}));

describe('Pay Finance Core Financial Engine', () => {
  it('masks account numbers and blocks any Internet Banking password or OTP payloads', () => {
    expect(maskAccountIdentifier('69238686888')).toBe('*******6888');
    expect(() => assertNoForbiddenBankSecrets({ name: 'TPBank', internet_banking_password: '123' })).toThrow();
    expect(() => assertNoForbiddenBankSecrets({ otp: '456789' })).toThrow();
    expect(() => assertNoForbiddenBankSecrets({ name: 'TPBank', account_number: '6888' })).not.toThrow();
  });

  it('categorizes Vietnamese transactions via priority rules, counterparty memory, and merchant keywords', () => {
    const customRules: FinanceRuleRecord[] = [
      {
        id: 'r1',
        user_id: 'u1',
        category_id: 'cat_gia-dinh',
        name: 'Gửi bố mẹ',
        match_field: 'description',
        pattern: 'biếu bố mẹ',
        tx_type: 'expense',
        priority: 1,
        is_active: true,
        hit_count: 0,
        created_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
      },
    ];

    const r1 = categorizeTransaction(
      { description: 'Chuyển tiền biếu bố mẹ ở quê', tx_type: 'expense' },
      TEST_CATEGORIES,
      customRules,
    );
    expect(r1.category_id).toBe('cat_gia-dinh');
    expect(r1.matched_by).toBe('rule');

    const r2 = categorizeTransaction(
      { description: 'HIGHLANDS COFFEE NGUYEN HUE', tx_type: 'expense' },
      TEST_CATEGORIES,
      customRules,
    );
    expect(r2.category_id).toBe('cat_an-uong');
    expect(r2.matched_by).toBe('keyword');

    const r3 = categorizeTransaction(
      { description: 'THANH TOAN TIEN DIEN EVN SPC', tx_type: 'expense' },
      TEST_CATEGORIES,
      customRules,
    );
    expect(r3.category_id).toBe('cat_dien-nuoc');

    const r4 = categorizeTransaction(
      { description: 'Chuyển lương tháng 12', tx_type: 'income' },
      TEST_CATEGORIES,
      customRules,
    );
    expect(r4.category_id).toBe('cat_luong');

    const rTransfer = categorizeTransaction(
      { description: 'Chuyển nội bộ sang sổ tiết kiệm', tx_type: 'transfer' },
      TEST_CATEGORIES,
      customRules,
    );
    expect(rTransfer.category_id).toBeNull();
  });

  it('parses dual-column and signed bank CSV statements accurately and detects duplicate hashes', () => {
    const csv = [
      '\uFEFFNgày giao dịch,Nội dung,Ghi nợ,Ghi có,Mã tham chiếu',
      '04/12/2026,"Cà phê sữa đá, quận 1",45.000 đ,0,FT1001',
      '04/12/2026,Nhận lương công ty,0,28.500.000,FT1002',
      'invalid-date,Lỗi ngày,50000,0,FT999',
      '05/12/2026,Số tiền bằng 0,0,0,FT1003',
    ].join('\n');

    const parsed = parseFinanceStatementCsv(csv);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.errors).toHaveLength(2);
    expect(parsed.rows[0]).toMatchObject({ tx_type: 'expense', amount: 45_000, bank_ref_id: 'FT1001' });
    expect(parsed.rows[1]).toMatchObject({ tx_type: 'income', amount: 28_500_000, bank_ref_id: 'FT1002' });

    const h1 = computeFinanceDedupeHash({
      account_id: 'acc1',
      tx_type: 'expense',
      amount: 45_000,
      transacted_at: parsed.rows[0].transacted_at,
      bank_ref_id: 'FT1001',
    });
    const h2 = computeFinanceDedupeHash({
      account_id: 'acc1',
      tx_type: 'expense',
      amount: 45_000,
      transacted_at: parsed.rows[0].transacted_at,
      bank_ref_id: 'FT1001',
    });
    expect(h1).toBe(h2);
  });

  it('excludes internal transfers from income/expense/budget totals and computes net worth & EOM forecast', () => {
    const now = new Date('2026-12-15T05:00:00.000Z');
    const accounts: FinancialAccountRecord[] = [
      {
        id: 'acc_vcb',
        user_id: 'u1',
        family_group_id: null,
        name: 'VCB',
        provider_name: 'Vietcombank',
        provider_code: 'VCB',
        account_type: 'bank',
        currency: 'VND',
        balance: 20_000_000,
        initial_balance: 0,
        masked_number: '****1111',
        connection_status: 'manual',
        last_synced_at: null,
        legacy_bank_account_id: null,
        is_archived: false,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      {
        id: 'acc_cash',
        user_id: 'u1',
        family_group_id: null,
        name: 'Ví tiền mặt',
        provider_name: 'Tiền mặt',
        provider_code: null,
        account_type: 'cash',
        currency: 'VND',
        balance: 5_000_000,
        initial_balance: 0,
        masked_number: null,
        connection_status: 'manual',
        last_synced_at: null,
        legacy_bank_account_id: null,
        is_archived: false,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    ];

    const txs: FinanceTransactionRecord[] = [
      {
        id: 't1',
        user_id: 'u1',
        account_id: 'acc_vcb',
        transfer_to_account_id: null,
        transfer_peer_tx_id: null,
        legacy_tx_id: null,
        amount: 30_000_000,
        currency: 'VND',
        tx_type: 'income',
        transfer_direction: null,
        category_id: 'cat_luong',
        description: 'Lương tháng 12',
        counterparty: 'Công ty',
        transacted_at: '2026-12-05T03:00:00.000Z',
        source: 'manual',
        bank_ref_id: null,
        dedupe_hash: 'h1',
        verification_status: 'verified',
        notes: null,
        recurring_id: null,
        family_group_id: null,
        edit_history: [],
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      {
        id: 't2',
        user_id: 'u1',
        account_id: 'acc_vcb',
        transfer_to_account_id: null,
        transfer_peer_tx_id: null,
        legacy_tx_id: null,
        amount: 3_000_000,
        currency: 'VND',
        tx_type: 'expense',
        transfer_direction: null,
        category_id: 'cat_an-uong',
        description: 'Ăn uống tháng 12',
        counterparty: null,
        transacted_at: '2026-12-10T03:00:00.000Z',
        source: 'manual',
        bank_ref_id: null,
        dedupe_hash: 'h2',
        verification_status: 'verified',
        notes: null,
        recurring_id: null,
        family_group_id: null,
        edit_history: [],
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      // Internal transfer between VCB -> Cash: 10,000,000 must NOT inflate income or expense!
      {
        id: 't3_out',
        user_id: 'u1',
        account_id: 'acc_vcb',
        transfer_to_account_id: 'acc_cash',
        transfer_peer_tx_id: 't3_in',
        legacy_tx_id: null,
        amount: 10_000_000,
        currency: 'VND',
        tx_type: 'transfer',
        transfer_direction: 'out',
        category_id: null,
        description: 'Rút tiền mặt về ví',
        counterparty: 'Ví tiền mặt',
        transacted_at: '2026-12-11T03:00:00.000Z',
        source: 'manual',
        bank_ref_id: null,
        dedupe_hash: 'h3o',
        verification_status: 'verified',
        notes: null,
        recurring_id: null,
        family_group_id: null,
        edit_history: [],
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      {
        id: 't3_in',
        user_id: 'u1',
        account_id: 'acc_cash',
        transfer_to_account_id: 'acc_vcb',
        transfer_peer_tx_id: 't3_out',
        legacy_tx_id: null,
        amount: 10_000_000,
        currency: 'VND',
        tx_type: 'transfer',
        transfer_direction: 'in',
        category_id: null,
        description: 'Nhận nội bộ từ VCB',
        counterparty: 'VCB',
        transacted_at: '2026-12-11T03:00:00.000Z',
        source: 'manual',
        bank_ref_id: null,
        dedupe_hash: 'h3i',
        verification_status: 'verified',
        notes: null,
        recurring_id: null,
        family_group_id: null,
        edit_history: [],
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    ];

    const assets: AssetRecord[] = [
      {
        id: 'a1',
        user_id: 'u1',
        linked_account_id: null,
        name: 'Vàng SJC',
        asset_kind: 'gold',
        current_value: 80_000_000,
        purchase_value: 75_000_000,
        currency: 'VND',
        acquired_at: '2026-01-01',
        valuation_history: [],
        notes: null,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    ];

    const debts: DebtRecord[] = [
      {
        id: 'd1',
        user_id: 'u1',
        name: 'Vay mua xe',
        debt_kind: 'bank_loan',
        direction: 'payable',
        principal_amount: 50_000_000,
        current_balance: 15_000_000,
        interest_bps: 1000,
        minimum_monthly_payment: 2_000_000,
        currency: 'VND',
        start_date: '2026-01-01',
        due_date: null,
        counterparty: 'TPBank',
        status: 'active',
        notes: null,
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
    ];

    const report = computeCashFlowAnalytics({
      transactions: txs,
      accounts,
      categories: TEST_CATEGORIES,
      assets,
      debts,
      bills: [],
      recurring: [],
      period: 'month',
      now,
    });

    expect(report.total_income).toBe(30_000_000);
    expect(report.total_expense).toBe(3_000_000);
    expect(report.net_cashflow).toBe(27_000_000);
    expect(report.savings_rate_pct).toBe(90);
    expect(report.category_breakdown).toHaveLength(1);
    expect(report.current_total_balance).toBe(25_000_000);
    expect(report.net_worth_trend[0].net_worth).toBe(25_000_000 + 80_000_000 - 15_000_000);
    expect(report.projected_eom_balance).toBeLessThan(25_000_000);

    // Budget progress & Rollover check
    expect(calculateRolloverAmount(5_000_000, 0, 3_200_000)).toBe(1_800_000);
    const budget = computeBudgetProgress(
      {
        id: 'b1',
        user_id: 'u1',
        family_group_id: null,
        month: '2026-12',
        name: 'T12',
        total_limit: 0,
        rollover_enabled: true,
        rollover_amount: 0,
        currency: 'VND',
        alert_thresholds: [50, 80, 100],
        created_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      [{ id: 'bc1', category_id: 'cat_an-uong', limit_amount: 3_000_000, rollover_amount: 500_000 }],
      txs,
      TEST_CATEGORIES,
    );
    expect(budget.categories[0].effective_limit).toBe(3_500_000);
    expect(budget.categories[0].spent_amount).toBe(3_000_000);
    expect(budget.categories[0].utilization_pct).toBe(86);
    expect(budget.categories[0].alert_level).toBe(80);
  });

  it('computes savings goal monthly target and compares Debt Avalanche vs Snowball payoff plans', () => {
    const goal = computeGoalProgress(
      {
        id: 'g1',
        user_id: 'u1',
        family_group_id: null,
        linked_account_id: null,
        name: 'Quỹ dự phòng',
        goal_kind: 'emergency',
        target_amount: 60_000_000,
        current_amount: 12_000_000,
        currency: 'VND',
        start_date: '2026-12-01',
        target_date: '2027-06-01',
        status: 'active',
        notes: null,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
      new Date('2026-12-01T00:00:00Z'),
    );
    expect(goal.progress_pct).toBe(20);
    expect(goal.remaining_amount).toBe(48_000_000);
    expect(goal.months_remaining).toBe(6);
    expect(goal.required_monthly_saving).toBe(8_000_000);

    const debts: DebtRecord[] = [
      {
        id: 'd_small_low',
        user_id: 'u1',
        name: 'Trả góp ĐT 0%',
        debt_kind: 'installment',
        direction: 'payable',
        principal_amount: 9_000_000,
        current_balance: 9_000_000,
        interest_bps: 0,
        minimum_monthly_payment: 500_000,
        currency: 'VND',
        start_date: '2026-01-01',
        due_date: null,
        counterparty: null,
        status: 'active',
        notes: null,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
      {
        id: 'd_big_high',
        user_id: 'u1',
        name: 'Thẻ tín dụng 28%',
        debt_kind: 'credit_card',
        direction: 'payable',
        principal_amount: 12_000_000,
        current_balance: 12_000_000,
        interest_bps: 2800,
        minimum_monthly_payment: 500_000,
        currency: 'VND',
        start_date: '2026-01-01',
        due_date: null,
        counterparty: null,
        status: 'active',
        notes: null,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
    ];

    const sim = simulateDebtPayoffStrategy(debts, 3_000_000);
    // Avalanche pays high APR card first and pays less total interest than Snowball
    expect(sim.avalanche.payoff_order[0].debt_id).toBe('d_big_high');
    expect(sim.snowball.payoff_order[0].debt_id).toBe('d_small_low');
    expect(sim.avalanche.total_interest_paid).toBeLessThan(sim.snowball.total_interest_paid);
    expect(sim.avalanche.interest_saved_vs_min).toBeGreaterThan(0);
  });
});
