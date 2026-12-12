import { describe, expect, it } from 'vitest';
import {
  computeCreditCardSummary,
  doesTransactionMatchCard,
  formatCreditCardReminderMessage,
  isCreditCardRepaymentText,
  isWithinReminderWindow,
  resolveStatementCycleDates,
  selectDueReminderCards,
} from '../src/shared/credit-cards';
import type { BankAccountRecord, CreditCardInstallmentRecord, TransactionRecord } from '../src/shared/types';

function makeTx(
  partial: Partial<TransactionRecord> & {
    id: number;
    amount: number;
    transaction_type: 'credit' | 'debit';
    transaction_date: string;
  },
): TransactionRecord {
  return {
    order_id: null,
    reference_code: null,
    bank_code: 'HSBC',
    bank_name: 'HSBC',
    account_number: 'X9999',
    sender_name: null,
    description: 'Chi tieu the',
    balance_after: null,
    source: 'email',
    webhook_status: 'sent',
    exclude_from_report: false,
    created_at: partial.transaction_date,
    ...partial,
  };
}

describe('Credit card billing cycle, installments & cashback', () => {
  const sampleCard: BankAccountRecord = {
    id: 1,
    bank_code: 'HSBC',
    bank_bin: '458761',
    bank_name: 'HSBC',
    account_number: 'X9999',
    account_holder: 'NGUYEN VAN A',
    default_prefix: 'DH',
    aliases: ['visa chinh'],
    account_type: 'credit_card',
    credit_limit: 50_000_000,
    statement_day: 25,
    payment_due_day: 10,
    cashback_rate_pct: 2,
    cashback_cap_monthly: 200_000,
    is_default: false,
    created_at: '2026-01-01T00:00:00.000Z',
  };

  it('computes statement cycle dates and due date across month rollover', () => {
    const now = new Date('2026-12-05T03:00:00.000Z');
    const win = resolveStatementCycleDates(25, 10, now);
    expect(win.cycleKey).toBe('2026-11');
    expect(win.daysUntilDue).toBe(5);
    expect(win.lastStatementDate.toISOString().slice(0, 10)).toBe('2026-11-25');
    expect(win.nextDueDate.toISOString().slice(0, 10)).toBe('2026-12-10');
  });

  it('separates billed debt, unbilled spend, deducts repayments, and computes capped cashback & installments', () => {
    const now = new Date('2026-12-05T03:00:00.000Z');
    const txs: TransactionRecord[] = [
      makeTx({ id: 1, amount: 2_000_000, transaction_type: 'debit', transaction_date: '2026-11-10T05:00:00.000Z' }),
      makeTx({ id: 2, amount: 1_000_000, transaction_type: 'debit', transaction_date: '2026-11-20T05:00:00.000Z', account_number: 'visa chinh' }),
      makeTx({
        id: 3,
        amount: 1_200_000,
        transaction_type: 'credit',
        transaction_date: '2026-12-01T05:00:00.000Z',
        exclude_from_report: true,
      }),
      makeTx({ id: 4, amount: 15_000_000, transaction_type: 'debit', transaction_date: '2026-12-03T05:00:00.000Z' }),
    ];

    const installments: CreditCardInstallmentRecord[] = [
      {
        id: 10,
        card_id: 1,
        title: 'Mua thiet bi',
        total_amount: 12_000_000,
        total_months: 6,
        monthly_amount: 2_000_000,
        paid_months: 2,
        start_date: '2026-10-01',
        note: '',
        status: 'active',
        created_at: '2026-10-01T00:00:00.000Z',
      },
    ];

    const summary = computeCreditCardSummary(sampleCard, txs, now, installments);
    expect(summary.billed_amount).toBe(1_800_000);
    expect(summary.unbilled_amount).toBe(15_000_000);
    expect(summary.total_debt).toBe(16_800_000);
    expect(summary.available_credit).toBe(33_200_000);
    expect(summary.utilization_pct).toBe(33.6);
    // 2% of 15,000,000 = 300,000, capped at 200,000
    expect(summary.estimated_cashback).toBe(200_000);
    expect(summary.installment_monthly_due).toBe(2_000_000);
    expect(summary.installment_remaining_total).toBe(8_000_000);
  });
});

describe('Credit card repayment auto-detection', () => {
  it('detects repayment phrases and incoming credit payments on credit cards', () => {
    expect(isCreditCardRepaymentText('Thanh toán dư nợ thẻ tín dụng HSBC')).toBe(true);
    expect(isCreditCardRepaymentText('Tra no the visa 2tr')).toBe(true);
    expect(isCreditCardRepaymentText('Payment received', { account_type: 'credit_card' }, 'credit')).toBe(true);
    expect(isCreditCardRepaymentText('Mua cafe tai Highlands')).toBe(false);
  });
});

describe('Credit card due reminder scheduling & grouping', () => {
  const baseCard: BankAccountRecord = {
    id: 1,
    bank_code: 'HSBC',
    bank_bin: '458761',
    bank_name: 'HSBC',
    account_number: 'X9999',
    account_holder: 'NGUYEN VAN A',
    default_prefix: 'DH',
    aliases: [],
    account_type: 'credit_card',
    credit_limit: 50_000_000,
    statement_day: 25,
    payment_due_day: 10,
    cashback_rate_pct: 0,
    cashback_cap_monthly: 0,
    is_default: false,
    created_at: '2026-01-01T00:00:00.000Z',
  };

  it('defaults due_reminder_enabled to false and only triggers enabled cards on their configured lead day', () => {
    const now = new Date('2026-12-07T02:00:00.000Z'); // 09:00 VN, 3 days before Dec 10
    const billedTx = makeTx({ id: 1, amount: 2_000_000, transaction_type: 'debit', transaction_date: '2026-11-15T05:00:00.000Z' });

    const disabledCard = computeCreditCardSummary(baseCard, [billedTx], now);
    expect(disabledCard.due_reminder_enabled).toBe(false);

    const enabledCard3d = computeCreditCardSummary(
      { ...baseCard, id: 2, due_reminder_enabled: true, due_reminder_days_before: 3 },
      [billedTx],
      now,
    );
    const enabledCard1d = computeCreditCardSummary(
      { ...baseCard, id: 3, bank_code: 'VPB', bank_name: 'VPBank', account_number: 'X1111', due_reminder_enabled: true, due_reminder_days_before: 1 },
      [makeTx({ id: 2, bank_code: 'VPB', bank_name: 'VPBank', account_number: 'X1111', amount: 1_000_000, transaction_type: 'debit', transaction_date: '2026-11-15T05:00:00.000Z' })],
      now,
    );

    const selected = selectDueReminderCards([disabledCard, enabledCard3d, enabledCard1d]);
    expect(selected.map((c) => c.card.id)).toEqual([2]);
  });

  it('formats single-card message vs combined summary message when multiple cards share the same reminder day', () => {
    const now = new Date('2026-12-07T02:00:00.000Z');
    const c1 = computeCreditCardSummary(
      { ...baseCard, id: 1, due_reminder_enabled: true, due_reminder_days_before: 3 },
      [makeTx({ id: 1, amount: 2_000_000, transaction_type: 'debit', transaction_date: '2026-11-15T05:00:00.000Z' })],
      now,
    );
    const c2 = computeCreditCardSummary(
      { ...baseCard, id: 2, bank_code: 'TCB', bank_name: 'Techcombank', account_number: 'X8888', due_reminder_enabled: true, due_reminder_days_before: 3 },
      [makeTx({ id: 2, bank_code: 'TCB', bank_name: 'Techcombank', account_number: 'X8888', amount: 3_000_000, transaction_type: 'debit', transaction_date: '2026-11-15T05:00:00.000Z' })],
      now,
    );

    const singleMsg = formatCreditCardReminderMessage([c1]);
    expect(singleMsg).toContain('Nhắc thanh toán thẻ tín dụng');
    expect(singleMsg).toContain('*9999');

    const combinedMsg = formatCreditCardReminderMessage([c1, c2]);
    expect(combinedMsg).toContain('Tổng hợp nhắc thanh toán 2 thẻ tín dụng');
    expect(combinedMsg).toContain('5.000.000');
    expect(combinedMsg).toContain('*9999');
    expect(combinedMsg).toContain('*8888');
  });

  it('checks custom reminder time in VN timezone within 5-minute cron window', () => {
    // 02:32 UTC = 09:32 VN
    const now = new Date('2026-12-07T02:32:00.000Z');
    expect(isWithinReminderWindow(now, '09:30', 5)).toBe(true);
    expect(isWithinReminderWindow(now, '08:00', 5)).toBe(false);
    expect(isWithinReminderWindow(now, '09:35', 5)).toBe(false);
  });
});
describe('Credit card transaction matching', () => {
  const vpbCard = {
    id: 1,
    bank_code: 'VPB',
    bank_bin: '970432',
    bank_name: 'VPBank',
    account_number: '4786********3324',
    account_holder: 'NGUYEN VAN A',
    default_prefix: 'DH',
    account_type: 'credit_card' as const,
    credit_limit: 50_000_000,
    statement_day: 25,
    payment_due_day: 10,
    cashback_rate: 0,
    cashback_cap_monthly: 0,
    due_reminder_enabled: false,
    due_reminder_days_before: 3,
    is_default: false,
    created_at: '2026-12-01T00:00:00Z',
  };

  it('does NOT match transactions with missing account_number', () => {
    expect(doesTransactionMatchCard({ bank_code: 'VPB', account_number: null }, vpbCard)).toBe(false);
    expect(doesTransactionMatchCard({ bank_code: 'VPB', account_number: '' }, vpbCard)).toBe(false);
    expect(
      doesTransactionMatchCard({ bank_code: 'VPB', account_number: null, description: 'Chuyen tien an trua' }, vpbCard),
    ).toBe(false);
  });

  it('matches legacy transactions with empty account_number when description contains the card tail', () => {
    expect(
      doesTransactionMatchCard(
        { bank_code: 'VPB', account_number: null, description: 'Thẻ: 4786 **** **** 3324 chi tieu Shopee' },
        vpbCard,
      ),
    ).toBe(true);
    expect(
      doesTransactionMatchCard(
        { bank_code: 'VPB', account_number: null, description: 'Thẻ đuôi 3324 thanh toan' },
        vpbCard,
      ),
    ).toBe(true);
  });

  it('matches full masked, short X1459, and last-4 formats bidirectionally', () => {
    expect(doesTransactionMatchCard({ bank_code: 'VPB', account_number: '4786********3324' }, vpbCard)).toBe(true);
    expect(doesTransactionMatchCard({ bank_code: 'VPB', account_number: 'X3324' }, vpbCard)).toBe(true);
    expect(doesTransactionMatchCard({ bank_code: 'VPB', account_number: '****3324' }, vpbCard)).toBe(true);

    const shortSavedCard = { ...vpbCard, bank_code: 'HSBC', account_number: 'X1459' };
    expect(doesTransactionMatchCard({ bank_code: 'HSBC', account_number: '4567********1459' }, shortSavedCard)).toBe(true);
    expect(doesTransactionMatchCard({ bank_code: 'HSBC', account_number: 'X1459' }, shortSavedCard)).toBe(true);
  });
});
