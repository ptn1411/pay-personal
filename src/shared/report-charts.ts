// One row represents a D1 aggregate, never a page of the transaction list.
export interface ReportRow {
  day: string;
  bank_code: string;
  tag_name?: string;
  tag_color?: string;
  transaction_type: 'credit' | 'debit';
  amount: number;
  count: number;
}

export type ReportChartPeriod = 'today' | '7d' | 'month';
export type ReportPieMode = 'pie_bank' | 'pie_inout' | 'pie_credit_tag' | 'pie_debit_tag';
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
  transactions: ReportRow[],
  mode: ReportPieMode,
  maxSlices = 6,
): PieBreakdownResult {
  const buckets = new Map<string, { value: number; count: number; color?: string }>();

  for (const tx of transactions) {
    if (mode === 'pie_credit_tag' || mode === 'pie_debit_tag') {
      if (mode !== `pie_${tx.transaction_type}_tag`) continue;
      const key = tx.tag_name || 'Chưa gắn thẻ';
      const cur = buckets.get(key) || { value: 0, count: 0, color: tx.tag_color || '#64748b' };
      cur.value += tx.amount;
      cur.count += tx.count;
      buckets.set(key, cur);
    } else if (mode === 'pie_bank') {
      const key = (tx.bank_code || 'Khác').trim();
      const cur = buckets.get(key) || { value: 0, count: 0 };
      cur.value += tx.amount;
      cur.count += tx.count;
      buckets.set(key, cur);
    } else if (mode === 'pie_inout') {
      const key = tx.transaction_type === 'debit' ? 'Tiền ra (-)' : 'Tiền vào (+)';
      const color = tx.transaction_type === 'debit' ? '#ef4444' : '#10b981';
      const cur = buckets.get(key) || { value: 0, count: 0, color };
      cur.value += tx.amount;
      cur.count += tx.count;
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
    return { mode, total: 0, count: 0, slices: [] };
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

  return { mode, total, count, slices };
}

export function buildDailyBarSeries(
  transactions: ReportRow[],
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

  for (const tx of transactions) {
    const key = tx.day;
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
    bucket.count += tx.count;
    count += tx.count;
  }

  const bars = Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
  return { creditTotal, debitTotal, count, bars };
}

export function reportRange(period: ReportChartPeriod, now = Date.now()) {
  const today = toVnDateKey(new Date(now).toISOString());
  const midnight = Date.parse(today + 'T00:00:00+07:00');
  const days = period === 'month' ? Number(today.slice(-2)) : period === '7d' ? 7 : 1;
  const start = midnight - (days - 1) * 86400000;
  const dateKeys = Array.from({ length: days }, (_, i) => toVnDateKey(new Date(start + i * 86400000).toISOString()));
  return {
    start: new Date(start).toISOString(),
    end: new Date(midnight + 86400000).toISOString(),
    dateKeys,
  };
}
