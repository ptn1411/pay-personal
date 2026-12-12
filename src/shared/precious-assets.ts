import type {
  PreciousAssetSummary,
  PreciousHoldingRecord,
  PreciousQuoteRecord,
} from './types';

const DEFAULT_PRECIOUS_CRON_MINUTES = 30;

export function clampPreciousCronMinutes(val: unknown): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_PRECIOUS_CRON_MINUTES;
  return Math.min(1440, Math.max(0, Math.round(n)));
}

export function shouldRunPreciousCron(
  cronMinutes: number | undefined | null,
  lastSyncAtIso: string | undefined | null,
  nowMs: number = Date.now(),
): boolean {
  const mins = clampPreciousCronMinutes(cronMinutes);
  if (mins <= 0) return false;
  if (!lastSyncAtIso || !lastSyncAtIso.trim()) return true;
  const lastMs = Date.parse(lastSyncAtIso);
  if (!Number.isFinite(lastMs)) return true;
  return nowMs - lastMs >= mins * 60_000;
}

export function extractJsonByPath(input: unknown, path: string | undefined): unknown {
  if (!path || !path.trim()) return input;
  const parts = path.trim().split('.').filter(Boolean);
  let cur: unknown = input;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      cur = (cur as Record<string, unknown>)[part];
    }
  }
  return cur;
}

export function computePreciousSummary(
  assetType: 'gold' | 'silver' | 'fx',
  holdings: PreciousHoldingRecord[],
  quotes: PreciousQuoteRecord[],
): PreciousAssetSummary {
  const filtered = holdings
    .filter((h) => h.asset_type === assetType && !h.is_hidden)
    .slice()
    .sort((a, b) => {
      const cmp = a.trade_date.localeCompare(b.trade_date);
      return cmp !== 0 ? cmp : a.id - b.id;
    });

  const quoteMap = new Map<string, PreciousQuoteRecord>();
  for (const q of quotes) {
    quoteMap.set(q.code, q);
  }

  // Track net quantity & average cost per quote_code
  const buckets = new Map<string, { qty: number; cost: number }>();
  let buyCount = 0;
  let sellCount = 0;

  for (const h of filtered) {
    const qty = Math.max(0, Number(h.quantity) || 0);
    const total = Math.max(0, Number(h.total_amount) || qty * (Number(h.unit_price) || 0));
    if (qty <= 0) continue;

    const bucket = buckets.get(h.quote_code) || { qty: 0, cost: 0 };
    if (h.action === 'sell') {
      sellCount += 1;
      if (bucket.qty > 0) {
        const sellRatio = Math.min(1, qty / bucket.qty);
        bucket.cost = Math.max(0, bucket.cost * (1 - sellRatio));
        bucket.qty = Math.max(0, bucket.qty - qty);
      }
    } else {
      buyCount += 1;
      bucket.qty += qty;
      bucket.cost += total;
    }
    buckets.set(h.quote_code, bucket);
  }

  let totalQty = 0;
  let totalCost = 0;
  let currentValue = 0;

  for (const [code, bucket] of buckets.entries()) {
    if (bucket.qty <= 0.000001) continue;
    totalQty += bucket.qty;
    totalCost += bucket.cost;

    const quote = quoteMap.get(code);
    // Valuation uses buy_price (giá đơn vị mua lại của khách) or falls back to avg cost
    const marketUnitPrice =
      quote && quote.buy_price > 0
        ? quote.buy_price
        : quote && quote.sell_price > 0
          ? quote.sell_price
          : bucket.cost / bucket.qty;
    currentValue += bucket.qty * marketUnitPrice;
  }

  const roundedCost = Math.round(totalCost);
  const roundedVal = Math.round(currentValue);
  const pnlAmount = roundedVal - roundedCost;
  const pnlPct = roundedCost > 0 ? Math.round((pnlAmount / roundedCost) * 10000) / 100 : 0;
  const avgCostPrice = totalQty > 0 ? Math.round(totalCost / totalQty) : 0;
  const avgMarketPrice = totalQty > 0 ? Math.round(currentValue / totalQty) : 0;

  return {
    asset_type: assetType,
    total_cost: roundedCost,
    current_value: roundedVal,
    total_quantity: Math.round(totalQty * 10000) / 10000,
    buy_count: buyCount,
    sell_count: sellCount,
    avg_cost_price: avgCostPrice,
    avg_market_price: avgMarketPrice,
    pnl_amount: pnlAmount,
    pnl_pct: pnlPct,
  };
}


export function isVnHourInWindow(vnHour: number, startHour: number, endHour: number): boolean {
  const s = Math.min(23, Math.max(0, Math.trunc(startHour)));
  const e = Math.min(23, Math.max(0, Math.trunc(endHour)));
  if (s <= e) return vnHour >= s && vnHour <= e;
  // Overnight wrap-around (e.g., 22 -> 06)
  return vnHour >= s || vnHour <= e;
}

export type PreciousTelegramScheduleMode = 'interval' | 'hourly' | 'daily' | 'weekly' | 'monthly';

function toVnParts(ms: number) {
  const d = new Date(ms + 7 * 3600 * 1000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    weekday: d.getUTCDay(), // 0 = Sun, 1 = Mon ... 6 = Sat
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    dateKey: d.toISOString().slice(0, 10),
    hourKey: d.toISOString().slice(0, 13),
  };
}

function matchesFiveMinSlot(currentMin: number, targetMin: number): boolean {
  const normalizedTarget = Math.min(55, Math.max(0, Math.floor(targetMin / 5) * 5));
  const currentBucket = Math.floor(currentMin / 5) * 5;
  return currentBucket === normalizedTarget;
}

export function shouldSendPreciousTelegramAlert(params: {
  enabled?: boolean;
  scheduleMode?: PreciousTelegramScheduleMode;
  startHour?: number;
  endHour?: number;
  intervalMinutes?: number;
  minute?: number;
  hour?: number;
  weekday?: number;
  monthday?: number;
  lastSentAtIso?: string | null;
  nowMs?: number;
}): boolean {
  if (!params.enabled) return false;
  const nowMs = params.nowMs ?? Date.now();
  const vnNow = toVnParts(nowMs);
  const mode: PreciousTelegramScheduleMode = params.scheduleMode || 'interval';
  const lastMs = params.lastSentAtIso && params.lastSentAtIso.trim() ? Date.parse(params.lastSentAtIso) : Number.NaN;
  const vnLast = Number.isFinite(lastMs) ? toVnParts(lastMs) : null;

  if (mode === 'interval') {
    const startH = typeof params.startHour === 'number' && Number.isFinite(params.startHour) ? params.startHour : 8;
    const endH = typeof params.endHour === 'number' && Number.isFinite(params.endHour) ? params.endHour : 21;
    if (!isVnHourInWindow(vnNow.hour, startH, endH)) return false;
    const intervalMins = Math.min(1440, Math.max(5, Math.round(Number(params.intervalMinutes ?? 60) || 60)));
    if (!Number.isFinite(lastMs)) return true;
    return nowMs - lastMs >= intervalMins * 60_000;
  }

  const targetMinute = typeof params.minute === 'number' && Number.isFinite(params.minute) ? params.minute : 0;

  if (mode === 'hourly') {
    const startH = typeof params.startHour === 'number' && Number.isFinite(params.startHour) ? params.startHour : 8;
    const endH = typeof params.endHour === 'number' && Number.isFinite(params.endHour) ? params.endHour : 21;
    if (!isVnHourInWindow(vnNow.hour, startH, endH)) return false;
    if (!matchesFiveMinSlot(vnNow.minute, targetMinute)) return false;
    if (vnLast && vnLast.hourKey === vnNow.hourKey) return false;
    return true;
  }

  const targetHour = Math.min(23, Math.max(0, Math.trunc(typeof params.hour === 'number' && Number.isFinite(params.hour) ? params.hour : 8)));
  if (vnNow.hour !== targetHour || !matchesFiveMinSlot(vnNow.minute, targetMinute)) return false;
  if (vnLast && vnLast.dateKey === vnNow.dateKey) return false;

  if (mode === 'daily') return true;

  if (mode === 'weekly') {
    const targetWeekday = Math.min(6, Math.max(0, Math.trunc(typeof params.weekday === 'number' && Number.isFinite(params.weekday) ? params.weekday : 1)));
    return vnNow.weekday === targetWeekday;
  }

  if (mode === 'monthly') {
    const daysInMonth = new Date(Date.UTC(vnNow.year, vnNow.month + 1, 0)).getUTCDate();
    const rawDay = Math.min(31, Math.max(1, Math.trunc(typeof params.monthday === 'number' && Number.isFinite(params.monthday) ? params.monthday : 1)));
    const targetDay = Math.min(rawDay, daysInMonth);
    return vnNow.day === targetDay;
  }

  return false;
}

const DEFAULT_PRECIOUS_TELEGRAM_PRIORITY_CODES = [
  'GOLD:SJL1L10',
  'GOLD:SJ9999',
  'GOLD:BT9999NTT',
  'GOLD:DOHCML',
  'SILVER:WORLD_LUONG',
  'WORLD:XAUUSD',
  'WORLD:XAGUSD',
  'WORLD:DXY',
  'FX:USD',
] as const;

export function resolveTelegramQuoteCodes(
  customCodes: string[] | undefined | null,
  holdingCodes: Iterable<string>,
  availableCodes: Set<string>,
  maxDefault: number = 12,
  maxCustom: number = 40,
): string[] {
  const custom = Array.isArray(customCodes)
    ? Array.from(new Set(customCodes.map((c) => String(c || '').trim()).filter((c) => c && availableCodes.has(c))))
    : [];
  if (custom.length > 0) {
    return custom.slice(0, maxCustom);
  }
  return Array.from(new Set([...holdingCodes, ...DEFAULT_PRECIOUS_TELEGRAM_PRIORITY_CODES]))
    .filter((c) => availableCodes.has(c))
    .slice(0, maxDefault);
}

export function reorderArray<T>(list: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= list.length ||
    toIndex >= list.length
  ) {
    return list.slice();
  }
  const next = list.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function normalizeViSearchText(input: string): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .trim();
}

export function splitTelegramHtmlMessage(lines: readonly string[], maxLen: number = 3800): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const line of lines) {
    const piece = line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
    if (!current) {
      current = piece;
    } else if (current.length + 1 + piece.length <= maxLen) {
      current = `${current}\n${piece}`;
    } else {
      chunks.push(current);
      current = piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
