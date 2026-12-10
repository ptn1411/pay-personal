import type { TransactionRecord } from './types';

export type ReportChartPeriod = 'today' | '7d' | 'month';
export type ReportPieMode = 'pie_debit_tag' | 'pie_credit_tag' | 'pie_bank' | 'pie_inout';
export type ReportChartMode = ReportPieMode | 'bar';

export interface PieSlice {
  label: string;
  value: number;
  percent: number;
  count: number;
  color: string;
}

export interface PieBreakdownResult {
  mode: ReportPieMode;
  total: number;
  count: number;
  excludedCount: number;
  slices: PieSlice[];
}

export interface DailyBarBucket {
  date: string; // YYYY-MM-DD (VN time)
  label: string; // DD/MM
  credit: number;
  debit: number;
  count: number;
}

export interface DailyBarSeriesResult {
  creditTotal: number;
  debitTotal: number;
  count: number;
  excludedCount: number;
  bars: DailyBarBucket[];
}

const DEFAULT_PALETTE = [
  '#2563eb', // blue
  '#10b981', // emerald
  '#f59e0b', // amber
  '#ef4444', // red
  '#8b5cf6', // violet
  '#06b6d4', // cyan
  '#ec4899', // pink
  '#64748b', // slate (Khác / Chưa gắn thẻ)
];

export function toVnDateKey(isoOrSql: string): string {
  const raw = (isoOrSql || '').trim();
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) {
    return new Date(parsed + 7 * 3600 * 1000).toISOString().slice(0, 10);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    return raw.slice(0, 10);
  }
  return '';
}

export function buildPieBreakdown(
  transactions: TransactionRecord[],
  mode: ReportPieMode,
  maxSlices = 6,
): PieBreakdownResult {
  let excludedCount = 0;
  const buckets = new Map<string, { value: number; count: number; color?: string }>();

  for (const tx of transactions) {
    if (tx.exclude_from_report) {
      excludedCount++;
      continue;
    }

    if (mode === 'pie_debit_tag') {
      if (tx.transaction_type !== 'debit') continue;
      const primaryTag = tx.tags && tx.tags.length > 0 ? tx.tags[0] : null;
      const key = primaryTag ? primaryTag.name : 'Chưa gắn thẻ';
      const cur = buckets.get(key) || {
        value: 0,
        count: 0,
        color: primaryTag?.color || '#94a3b8',
      };
      cur.value += tx.amount;
      cur.count += 1;
      buckets.set(key, cur);
    } else if (mode === 'pie_credit_tag') {
      if (tx.transaction_type !== 'credit') continue;
      const primaryTag = tx.tags && tx.tags.length > 0 ? tx.tags[0] : null;
      const key = primaryTag ? primaryTag.name : 'Chưa gắn thẻ';
      const cur = buckets.get(key) || {
        value: 0,
        count: 0,
        color: primaryTag?.color || '#94a3b8',
      };
      cur.value += tx.amount;
      cur.count += 1;
      buckets.set(key, cur);
    } else if (mode === 'pie_bank') {
      const key = (tx.bank_name || tx.bank_code || 'Khác').trim();
      const cur = buckets.get(key) || { value: 0, count: 0 };
      cur.value += tx.amount;
      cur.count += 1;
      buckets.set(key, cur);
    } else if (mode === 'pie_inout') {
      const key = tx.transaction_type === 'debit' ? 'Tiền ra (-)' : 'Tiền vào (+)';
      const color = tx.transaction_type === 'debit' ? '#ef4444' : '#10b981';
      const cur = buckets.get(key) || { value: 0, count: 0, color };
      cur.value += tx.amount;
      cur.count += 1;
      buckets.set(key, cur);
    }
  }

  const sorted = Array.from(buckets.entries())
    .map(([label, stats]) => ({ label, ...stats }))
    .filter((item) => item.value > 0)
    .sort((a, b) => b.value - a.value);

  const total = sorted.reduce((acc, item) => acc + item.value, 0);
  const count = sorted.reduce((acc, item) => acc + item.count, 0);

  if (sorted.length === 0 || total <= 0) {
    return { mode, total: 0, count: 0, excludedCount, slices: [] };
  }

  const head = sorted.slice(0, maxSlices);
  const tail = sorted.slice(maxSlices);
  if (tail.length > 0) {
    const otherVal = tail.reduce((acc, item) => acc + item.value, 0);
    const otherCount = tail.reduce((acc, item) => acc + item.count, 0);
    head.push({
      label: 'Khác',
      value: otherVal,
      count: otherCount,
      color: '#64748b',
    });
  }

  const slices: PieSlice[] = head.map((item, idx) => ({
    label: item.label,
    value: item.value,
    count: item.count,
    percent: Math.round((item.value / total) * 1000) / 10,
    color: item.color || DEFAULT_PALETTE[idx % DEFAULT_PALETTE.length],
  }));

  return { mode, total, count, excludedCount, slices };
}

export function buildDailyBarSeries(
  transactions: TransactionRecord[],
  dateKeys: string[],
): DailyBarSeriesResult {
  const map = new Map<string, DailyBarBucket>();
  for (const key of dateKeys) {
    map.set(key, {
      date: key,
      label: `${key.slice(8, 10)}/${key.slice(5, 7)}`,
      credit: 0,
      debit: 0,
      count: 0,
    });
  }

  let creditTotal = 0;
  let debitTotal = 0;
  let count = 0;
  let excludedCount = 0;

  for (const tx of transactions) {
    if (tx.exclude_from_report) {
      excludedCount++;
      continue;
    }
    const key = toVnDateKey(tx.transaction_date);
    if (!key) continue;
    let bucket = map.get(key);
    if (!bucket && dateKeys.length === 0) {
      bucket = {
        date: key,
        label: `${key.slice(8, 10)}/${key.slice(5, 7)}`,
        credit: 0,
        debit: 0,
        count: 0,
      };
      map.set(key, bucket);
    }
    if (!bucket) continue;
    if (tx.transaction_type === 'debit') {
      bucket.debit += tx.amount;
      debitTotal += tx.amount;
    } else {
      bucket.credit += tx.amount;
      creditTotal += tx.amount;
    }
    bucket.count += 1;
    count += 1;
  }

  const bars = Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
  return { creditTotal, debitTotal, count, excludedCount, bars };
}
