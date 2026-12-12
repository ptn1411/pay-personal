import { describe, expect, it } from 'vitest';
import { buildDailyBarSeries, buildPieBreakdown, reportRange, type ReportRow } from '../src/shared/report-charts';
import { parseQuickNaturalExpense, parseMoney } from '../src/worker/telegram-input';
import { parseTelegramChatIds } from '../src/worker/telegram-transport';
import { renderBarChartPng, renderPieChartPng } from '../src/worker/chart-png';

const now = Date.parse('2026-12-12T05:00:00Z');
const accounts = [
  { bank_code: 'VCB', account_number: '11116789', aliases: ['Quỹ chung'] },
  { bank_code: 'ACB', account_number: '22226789', aliases: ['quy-chung'] },
];

describe('Telegram quick entries', () => {
  it('deduplicates chat IDs without dropping group signs', () => {
    expect(parseTelegramChatIds('123, -456; 789\n123')).toEqual(['123', '-456', '789']);
  });

  it('recognizes Vietnamese amounts without confusing account numbers and VND', () => {
    expect(parseQuickNaturalExpense('50k hay 70k', now)).toBeNull();
    expect(parseQuickNaturalExpense('50k ngày 31/02/2026', now)).toBeNull();
    expect(parseQuickNaturalExpense('11116789 500k', now, accounts)?.amount).toBe(500000);
    expect(parseMoney('500k')).toBe(500000);
    expect(parseMoney('1,5tr')).toBe(1500000);
    expect(parseMoney('120.000đ')).toBe(120000);
    expect(parseMoney('50,00')).toBe(0);
    expect(parseMoney('999999999tr')).toBe(0);
    expect(parseQuickNaturalExpense('VCB stk 11116789 +1,5tr lương', now, accounts)).toMatchObject({
      bank_code: 'VCB', account_number: '11116789', amount: 1500000, transaction_type: 'credit',
    });
  });

  it('keeps a cash expense with friends as a debit and normalizes Vietnam time', () => {
    expect(parseQuickNaturalExpense('185k ăn cùng bạn hôm qua lúc 8h tối', now)).toMatchObject({
      transaction_type: 'debit', amount: 185000, bank_code: 'CASH', transaction_date: '2026-12-11T13:00:00.000Z',
    });
  });

  it('requires a unique account even for a matching alias and refuses conflicting bank hints', () => {
    expect(parseQuickNaturalExpense('50k Quỹ chung', now, accounts)).toBeNull();
    expect(parseQuickNaturalExpense('50k *6789', now, accounts)).toBeNull();
    expect(parseQuickNaturalExpense('50k VCB ACB', now, accounts)).toBeNull();
    expect(parseQuickNaturalExpense('50k ACB Quỹ chung', now, accounts.slice(0, 1))).toBeNull();
    expect(parseQuickNaturalExpense('50k ACB Quỹ chung', now, accounts)?.account_number).toBe('22226789');
  });
});

describe('Telegram PNG reports', () => {
  it('uses inclusive local midnight and exclusive next midnight across a year boundary', () => {
    const midnight = Date.parse('2026-12-31T17:00:00Z');
    expect(reportRange('month', midnight)).toEqual({
      start: '2026-12-31T17:00:00.000Z', end: '2027-01-01T17:00:00.000Z', dateKeys: ['2027-01-01'],
    });
    expect(reportRange('7d', midnight).dateKeys[0]).toBe('2026-12-26');
  });

  it('preserves counts and amounts from aggregated rows, including Other and empty days', () => {
    const rows: ReportRow[] = Array.from({ length: 8 }, (_, i) => ({
      bank_code: 'B' + i, day: '2026-12-12', transaction_type: i % 2 ? 'credit' : 'debit', count: 500, amount: 1000,
    }));
    const series = buildDailyBarSeries(rows, reportRange('7d', now).dateKeys);
    expect(series).toMatchObject({ creditTotal: 4000, debitTotal: 4000, count: 4000 });
    expect(series.bars[0].count).toBe(0);
    expect(series.bars[6].count).toBe(4000);
    const pie = buildPieBreakdown(rows, 'pie_bank');
    expect(pie.total).toBe(8000);
    expect(pie.slices.at(-1)).toMatchObject({ count: 1000, label: 'Khác', value: 2000 });
    for (const image of [
      renderBarChartPng({ ...series, title: 'Tiền', subtitle: 'Tháng' }),
      renderPieChartPng({ slices: pie.slices, title: 'Cơ cấu', subtitle: 'Tháng', totalLabel: '8k' }),
    ]) {
      expect([...image.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    }
  });
});
