import type { TransactionRecord } from './types';

export type ReportChartPeriod = 'today' | '7d' | 'month' | 'year';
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


export interface ReportRow {
  day: string;
  bank_code: string;
  transaction_type: 'credit' | 'debit';
  amount: number;
  count: number;
  tag_name?: string | null;
  tag_color?: string | null;
}

export function reportRange(period: ReportChartPeriod, now = new Date()): { start: string; end: string; dateKeys: string[] } {
  const vn = new Date(now.getTime() + 7 * 3600 * 1000);
  const y = vn.getUTCFullYear();
  const m = vn.getUTCMonth();
  const d = vn.getUTCDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  const fmt = (yy: number, mm: number, dd: number) => `${yy}-${pad(mm + 1)}-${pad(dd)}`;
  let startDate: Date;
  if (period === 'today') {
    startDate = new Date(Date.UTC(y, m, d));
  } else if (period === '7d') {
    startDate = new Date(Date.UTC(y, m, d - 6));
  } else if (period === 'year') {
    startDate = new Date(Date.UTC(y, 0, 1));
  } else {
    startDate = new Date(Date.UTC(y, m, 1));
  }
  const endDate = new Date(Date.UTC(y, m, d + 1));
  const dateKeys: string[] = [];
  for (let cur = new Date(startDate); cur < endDate; cur.setUTCDate(cur.getUTCDate() + 1)) {
    dateKeys.push(fmt(cur.getUTCFullYear(), cur.getUTCMonth(), cur.getUTCDate()));
  }
  const toIso = (dt: Date) => new Date(dt.getTime() - 7 * 3600 * 1000).toISOString();
  return { start: toIso(startDate), end: toIso(endDate), dateKeys };
}

export function buildPieBreakdown(
  transactions: Array<TransactionRecord | ReportRow>,
  mode: ReportPieMode,
  maxSlices = 6,
): PieBreakdownResult {
  let excludedCount = 0;
  const buckets = new Map<string, { value: number; count: number; color?: string }>();

  for (const tx of transactions) {
    if ('exclude_from_report' in tx && tx.exclude_from_report) {
      excludedCount++;
      continue;
    }

    if (mode === 'pie_debit_tag') {
      if (tx.transaction_type !== 'debit') continue;
      const primaryTag = 'tags' in tx && tx.tags && tx.tags.length > 0 ? tx.tags[0] : ('tag_name' in tx && tx.tag_name ? { name: tx.tag_name, color: tx.tag_color || '#94a3b8' } : null);
      const key = primaryTag ? primaryTag.name : 'Chưa gắn thẻ';
      const cur = buckets.get(key) || {
        value: 0,
        count: 0,
        color: primaryTag?.color || '#94a3b8',
      };
      cur.value += tx.amount;
      cur.count += 'count' in tx && typeof tx.count === 'number' ? tx.count : 1;
      buckets.set(key, cur);
    } else if (mode === 'pie_credit_tag') {
      if (tx.transaction_type !== 'credit') continue;
      const primaryTag = 'tags' in tx && tx.tags && tx.tags.length > 0 ? tx.tags[0] : ('tag_name' in tx && tx.tag_name ? { name: tx.tag_name, color: tx.tag_color || '#94a3b8' } : null);
      const key = primaryTag ? primaryTag.name : 'Chưa gắn thẻ';
      const cur = buckets.get(key) || {
        value: 0,
        count: 0,
        color: primaryTag?.color || '#94a3b8',
      };
      cur.value += tx.amount;
      cur.count += 'count' in tx && typeof tx.count === 'number' ? tx.count : 1;
      buckets.set(key, cur);
    } else if (mode === 'pie_bank') {
      const key = (('bank_name' in tx ? tx.bank_name : '') || tx.bank_code || 'Khác').trim();
      const cur = buckets.get(key) || { value: 0, count: 0 };
      cur.value += tx.amount;
      cur.count += 'count' in tx && typeof tx.count === 'number' ? tx.count : 1;
      buckets.set(key, cur);
    } else if (mode === 'pie_inout') {
      const key = tx.transaction_type === 'debit' ? 'Tiền ra (-)' : 'Tiền vào (+)';
      const color = tx.transaction_type === 'debit' ? '#ef4444' : '#10b981';
      const cur = buckets.get(key) || { value: 0, count: 0, color };
      cur.value += tx.amount;
      cur.count += 'count' in tx && typeof tx.count === 'number' ? tx.count : 1;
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
  transactions: Array<TransactionRecord | ReportRow>,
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
    if ('exclude_from_report' in tx && tx.exclude_from_report) {
      excludedCount++;
      continue;
    }
    const key = 'day' in tx ? tx.day : toVnDateKey(tx.transaction_date);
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
    bucket.count += 'count' in tx && typeof tx.count === 'number' ? tx.count : 1;
    count += 'count' in tx && typeof tx.count === 'number' ? tx.count : 1;
  }

  const bars = Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
  return { creditTotal, debitTotal, count, excludedCount, bars };
}

export function buildMonthlyBarSeries(
  transactions: TransactionRecord[],
  year: string,
): DailyBarSeriesResult {
  const map = new Map<string, DailyBarBucket>();
  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, '0');
    const key = `${year}-${mm}`;
    map.set(key, {
      date: key,
      label: `T${m}`,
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
    if ('exclude_from_report' in tx && tx.exclude_from_report) {
      excludedCount++;
      continue;
    }
    const dayKey = toVnDateKey(tx.transaction_date);
    if (!dayKey || !dayKey.startsWith(`${year}-`)) continue;
    const monthKey = dayKey.slice(0, 7);
    const bucket = map.get(monthKey);
    if (!bucket) continue;
    if (tx.transaction_type === 'debit') {
      bucket.debit += tx.amount;
      debitTotal += tx.amount;
    } else {
      bucket.credit += tx.amount;
      creditTotal += tx.amount;
    }
    bucket.count += 'count' in tx && typeof tx.count === 'number' ? tx.count : 1;
    count += 'count' in tx && typeof tx.count === 'number' ? tx.count : 1;
  }

  const bars = Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
  return { creditTotal, debitTotal, count, excludedCount, bars };
}
export const CHART_BASE_WIDTH = 640;
export const CHART_BASE_HEIGHT = 360;
export const DEFAULT_CHART_IMAGE_SCALE = 2;

export const CHART_IMAGE_PRESETS = [
  { scale: 1, label: '1× Tiêu chuẩn', shortLabel: '1× (640p)' },
  { scale: 1.5, label: '1.5× Rõ nét', shortLabel: '1.5× (960p)' },
  { scale: 2, label: '2× HD (Khuyên dùng)', shortLabel: '2× HD' },
  { scale: 3, label: '3× Full HD', shortLabel: '3× FHD' },
  { scale: 4, label: '4× Siêu nét', shortLabel: '4× 2K' },
] as const;

export function normalizeChartImageScale(raw: unknown, fallback = DEFAULT_CHART_IMAGE_SCALE): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  const clamped = Math.min(4, Math.max(1, num));
  return Math.round(clamped * 100) / 100;
}

export function getChartImageDimensions(scale: unknown): { scale: number; width: number; height: number } {
  const s = normalizeChartImageScale(scale);
  return {
    scale: s,
    width: Math.round(CHART_BASE_WIDTH * s),
    height: Math.round(CHART_BASE_HEIGHT * s),
  };
}

export function parseChartImageQualityInput(raw: string): number | null {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/,/g, '.')
    .replace(/(?:px|x|×)$/i, '')
    .trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0) return null;
  // Values >= 320 are treated as pixel width (e.g., 1280 -> 2x, 1920 -> 3x)
  const scale = num >= 320 ? num / CHART_BASE_WIDTH : num;
  if (scale < 1 || scale > 4) return null;
  return Math.round(scale * 100) / 100;
}
