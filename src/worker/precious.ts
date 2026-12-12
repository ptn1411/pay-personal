import { parseCsvNumber, parseCsvTable } from '../shared/csv';
import type { Env } from './env';
import {
  clampPreciousCronMinutes,
  computePreciousSummary,
  extractJsonByPath,
  shouldSendPreciousTelegramAlert,
  resolveTelegramQuoteCodes,
  normalizeViSearchText,
  splitTelegramHtmlMessage,
} from '../shared/precious-assets';
import { escapeHtml, parseTelegramChatIds, sendTelegramMessage } from './dispatcher';
import type {
  PreciousAssetType,
  PreciousHoldingRecord,
  PreciousOverviewResponse,
  PreciousPriceSourceConfig,
  PreciousPriceSourceRecord,
  PreciousQuoteRecord,
  PreciousTradeAction,
} from '../shared/types';
import { ensureSchema, getSettings, updateSettings } from './db';

const FETCH_UA = 'Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DEFAULT_SOURCES: Array<{
  code: string;
  name: string;
  asset_type: PreciousAssetType;
  url: string;
}> = [
  {
    code: 'builtin:vang_today',
    name: 'Vang.today (SJC, DOJI, PNJ, Bảo Tín, Phú Quý & XAU)',
    asset_type: 'gold',
    url: 'https://www.vang.today/api/prices',
  },
  {
    code: 'builtin:sjc_gold',
    name: 'SJC Chính thức (Miếng lẻ, Nhẫn & Nữ trang)',
    asset_type: 'gold',
    url: 'https://sjc.com.vn/GoldPrice/Services/PriceService.ashx',
  },
  {
    code: 'builtin:pnj_gold',
    name: 'PNJ Chính thức (Nhẫn trơn, Kim Bảo, Phúc Lộc Tài & Nữ trang)',
    asset_type: 'gold',
    url: 'https://edge-api.pnj.io/ecom-frontend/v1/get-gold-price?zone=11',
  },
  {
    code: 'builtin:mihong_gold',
    name: 'Mi Hồng Chính thức (SJC, 999, 985, 980, 750)',
    asset_type: 'gold',
    url: 'https://api.mihong.vn/v1/gold-prices?market=domestic',
  },
  {
    code: 'builtin:phuquy_gold',
    name: 'Phú Quý Group (Nhẫn tròn 999.9, 1 Lượng, Trang sức)',
    asset_type: 'gold',
    url: 'https://phuquygroup.vn/giavang',
  },
  {
    code: 'builtin:huythanh_gold',
    name: 'Huy Thanh Jewelry (Vàng 24K, 22K, 18K, 14K, 10K)',
    asset_type: 'gold',
    url: 'https://huythanhjewelry.vn/gia-vang-hom-nay',
  },
  {
    code: 'builtin:gold_api_xau',
    name: 'Gold-API (Vàng thế giới XAU/USD)',
    asset_type: 'world',
    url: 'https://api.gold-api.com/price/XAU',
  },
  {
    code: 'builtin:gold_api_xag',
    name: 'Gold-API (Bạc thế giới XAG/USD & quy đổi VNĐ)',
    asset_type: 'silver',
    url: 'https://api.gold-api.com/price/XAG',
  },
  {
    code: 'builtin:vcb_xml',
    name: 'Vietcombank XML (Tỷ giá ngoại tệ chính thức)',
    asset_type: 'fx',
    url: 'https://portal.vietcombank.com.vn/Usercontrols/TVPortal.TyGia/pXML.aspx',
  },
  {
    code: 'builtin:yahoo_dxy',
    name: 'Yahoo Finance (Chỉ số Đô la Mỹ DXY)',
    asset_type: 'world',
    url: 'https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=1d&range=1d',
  },
];

const GOLD_NAME_VI: Record<string, string> = {
  SJL1L10: 'Vàng miếng SJC 1L-10L',
  SJ9999: 'Vàng nhẫn SJC 9999',
  VNGSJC: 'Vàng SJC (VN)',
  DOJINHTV: 'Vàng nhẫn DOJI Hưng Thịnh Vượng',
  DOHNL: 'Vàng SJC DOJI Hà Nội',
  DOHCML: 'Vàng SJC DOJI TP.HCM',
  BT9999NTT: 'Vàng nhẫn Bảo Tín Minh Châu 9999',
  BTSJC: 'Vàng SJC Bảo Tín Minh Châu',
  PQHNVM: 'Vàng miếng Phú Quý',
  PQHN24NTT: 'Vàng nhẫn Phú Quý 24K',
  VIETTINMSJC: 'Vàng SJC VietinBank',
};

const TRACKED_FX_CODES = new Set(['USD', 'EUR', 'JPY', 'GBP', 'AUD', 'SGD', 'CAD', 'CHF', 'THB', 'KRW', 'CNY', 'HKD']);

export function parseVndCellPrice(raw: string): number {
  const cleaned = String(raw || '').replace(/[^0-9]/g, '');
  if (!cleaned) return 0;
  const val = Number(cleaned);
  return Number.isFinite(val) && val > 0 ? val : 0;
}

export function parseHtmlTableRows(html: string): string[][] {
  const rows: string[][] = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  for (const m of html.matchAll(trRe)) {
    const cells: string[] = [];
    const tdRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    for (const cm of m[1].matchAll(tdRe)) {
      const text = cm[1]
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/\s+/g, ' ')
        .trim();
      cells.push(text);
    }
    if (cells.length >= 2) rows.push(cells);
  }
  return rows;
}

function assertSafeSourceUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '').trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL nguồn giá không hợp lệ');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('URL nguồn giá phải sử dụng HTTPS');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '127.0.0.1' ||
    host === '::' ||
    host === '::1' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:') ||
    host.startsWith('::ffff:') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    /^169\.254\./.test(host)
  ) {
    throw new Error('Không cho phép URL nội bộ hoặc IP riêng');
  }
  return parsed.toString();
}

function mapSourceRow(row: Record<string, unknown>): PreciousPriceSourceRecord {
  let config: PreciousPriceSourceConfig = {};
  try {
    const raw = row.config_json ? JSON.parse(String(row.config_json)) : {};
    if (raw && typeof raw === 'object') config = raw as PreciousPriceSourceConfig;
  } catch {
    config = {};
  }
  return {
    id: Number(row.id),
    code: String(row.code),
    name: String(row.name),
    asset_type: (String(row.asset_type || 'gold') as PreciousAssetType),
    source_kind: String(row.source_kind) === 'custom_json' ? 'custom_json' : 'builtin',
    url: String(row.url),
    enabled: Boolean(Number(row.enabled ?? 1)),
    config,
    last_status: row.last_status ? String(row.last_status) : null,
    last_error: row.last_error ? String(row.last_error) : null,
    last_fetched_at: row.last_fetched_at ? String(row.last_fetched_at) : null,
    created_at: String(row.created_at),
  };
}

function mapQuoteRow(row: Record<string, unknown>): PreciousQuoteRecord {
  return {
    code: String(row.code),
    asset_type: String(row.asset_type) as PreciousAssetType,
    name: String(row.name),
    unit: String(row.unit),
    buy_price: Number(row.buy_price || 0),
    sell_price: Number(row.sell_price || 0),
    change_buy: Number(row.change_buy || 0),
    change_sell: Number(row.change_sell || 0),
    source_name: String(row.source_name || ''),
    source_code: row.source_code ? String(row.source_code) : null,
    sync_status: String(row.sync_status || 'ok') === 'error' ? 'error' : 'ok',
    sync_error: row.sync_error ? String(row.sync_error) : null,
    is_manual: Boolean(Number(row.is_manual || 0)),
    updated_at: String(row.updated_at || ''),
  };
}

function mapHoldingRow(row: Record<string, unknown>): PreciousHoldingRecord {
  return {
    id: Number(row.id),
    asset_type: (String(row.asset_type) as 'gold' | 'silver' | 'fx'),
    action: String(row.action) === 'sell' ? 'sell' : 'buy',
    quote_code: String(row.quote_code),
    brand_name: String(row.brand_name),
    quantity: Number(row.quantity || 0),
    unit: String(row.unit),
    unit_price: Number(row.unit_price || 0),
    total_amount: Number(row.total_amount || 0),
    trade_date: String(row.trade_date),
    note: row.note ? String(row.note) : null,
    image_data_url: row.image_data_url ? String(row.image_data_url) : null,
    is_hidden: Boolean(Number(row.is_hidden || 0)),
    linked_transaction_id: row.linked_transaction_id != null ? Number(row.linked_transaction_id) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

const initializedPreciousDbs = new WeakSet<D1Database>();

async function ensurePreciousDefaults(db: D1Database): Promise<void> {
  if (initializedPreciousDbs.has(db)) return;
  await ensureSchema(db);
  const nowIso = new Date().toISOString();
  const stmts = DEFAULT_SOURCES.map((s) =>
    db
      .prepare(
        `INSERT INTO precious_price_sources (code, name, asset_type, source_kind, url, enabled, config_json, created_at)
         VALUES (?, ?, ?, 'builtin', ?, 1, '{}', ?)
         ON CONFLICT(code) DO NOTHING`,
      )
      .bind(s.code, s.name, s.asset_type, s.url, nowIso),
  );
  await db.batch(stmts);
  initializedPreciousDbs.add(db);
}

export async function listPreciousOverview(db: D1Database, env?: Env): Promise<PreciousOverviewResponse> {
  await ensurePreciousDefaults(db);
  const [sourcesRes, quotesRes, holdingsRes, settings] = await Promise.all([
    db.prepare('SELECT * FROM precious_price_sources ORDER BY source_kind ASC, id ASC').all<Record<string, unknown>>(),
    db.prepare('SELECT * FROM precious_quotes ORDER BY asset_type ASC, is_manual ASC, sell_price DESC, name ASC').all<Record<string, unknown>>(),
    db.prepare('SELECT * FROM precious_holdings ORDER BY trade_date DESC, id DESC').all<Record<string, unknown>>(),
    getSettings(db, env ?? ({} as Env)),
  ]);

  const sources = sourcesRes.results.map(mapSourceRow);
  const quotes = quotesRes.results.map(mapQuoteRow);
  const holdings = holdingsRes.results.map(mapHoldingRow);

  return {
    quotes,
    holdings,
    sources,
    summaries: {
      gold: computePreciousSummary('gold', holdings, quotes),
      silver: computePreciousSummary('silver', holdings, quotes),
      fx: computePreciousSummary('fx', holdings, quotes),
    },
    cron_minutes: clampPreciousCronMinutes(settings.precious_cron_minutes),
    last_sync_at: settings.precious_last_sync_at || null,
  };
}

const MAX_PRECIOUS_RESPONSE_BYTES = 2 * 1024 * 1024;

async function fetchWithTimeout(
  url: string,
  timeoutMs: number = 8000,
  options?: { blockRedirects?: boolean },
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: options?.blockRedirects ? 'manual' : 'follow',
      headers: {
        'User-Agent': FETCH_UA,
        Accept: 'application/json, application/xml, text/xml, */*',
      },
    });
    if (options?.blockRedirects && res.status >= 300 && res.status < 400) {
      throw new Error('Nguồn tuỳ chỉnh không cho phép chuyển hướng (redirect)');
    }
    const contentLen = Number(res.headers.get('content-length') || 0);
    if (contentLen > MAX_PRECIOUS_RESPONSE_BYTES) {
      throw new Error('Phản hồi từ nguồn giá vượt quá giới hạn 2 MB');
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function parseVcbNumber(raw: string | undefined): number {
  if (!raw || raw === '-') return 0;
  const cleaned = raw.replace(/,/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

async function upsertSyncedQuotes(
  db: D1Database,
  sourceCode: string,
  items: PreciousQuoteRecord[],
): Promise<void> {
  const nowIso = new Date().toISOString();
  const validItems = items.filter((q) => q.buy_price > 0 || q.sell_price > 0);
  const invalidItems = items.filter((q) => q.buy_price <= 0 && q.sell_price <= 0);

  const stmts: D1PreparedStatement[] = [];
  for (const q of validItems) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO precious_quotes (
            code, asset_type, name, unit, buy_price, sell_price, change_buy, change_sell,
            source_name, source_code, sync_status, sync_error, is_manual, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', NULL, 0, ?)
          ON CONFLICT(code) DO UPDATE SET
            asset_type = excluded.asset_type,
            name = excluded.name,
            unit = excluded.unit,
            buy_price = excluded.buy_price,
            sell_price = excluded.sell_price,
            change_buy = excluded.change_buy,
            change_sell = excluded.change_sell,
            source_name = excluded.source_name,
            source_code = excluded.source_code,
            sync_status = 'ok',
            sync_error = NULL,
            updated_at = excluded.updated_at
          WHERE precious_quotes.is_manual = 0`,
        )
        .bind(
          q.code,
          q.asset_type,
          q.name,
          q.unit,
          q.buy_price,
          q.sell_price,
          q.change_buy,
          q.change_sell,
          q.source_name,
          sourceCode,
          q.updated_at || nowIso,
        ),
    );
  }

  for (const q of invalidItems) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO precious_quotes (
            code, asset_type, name, unit, buy_price, sell_price, change_buy, change_sell,
            source_name, source_code, sync_status, sync_error, is_manual, updated_at
          ) VALUES (?, ?, ?, ?, 0, 0, 0, 0, ?, ?, 'error', 'Giá trả về bằng 0 hoặc không hợp lệ', 0, ?)
          ON CONFLICT(code) DO UPDATE SET
            sync_status = 'error',
            sync_error = 'Giá trả về bằng 0 hoặc không hợp lệ',
            source_code = excluded.source_code
          WHERE precious_quotes.is_manual = 0`,
        )
        .bind(q.code, q.asset_type, q.name, q.unit, q.source_name, sourceCode, nowIso),
    );
  }

  // Flag previously synced items from this source that disappeared from the latest payload
  if (validItems.length > 0) {
    const presentCodes = validItems.map((q) => q.code);
    const placeholders = presentCodes.map(() => '?').join(', ');
    stmts.push(
      db
        .prepare(
          `UPDATE precious_quotes
           SET sync_status = 'error', sync_error = 'Không có dữ liệu mới trong phản hồi gần nhất'
           WHERE source_code = ? AND is_manual = 0 AND code NOT IN (${placeholders})`,
        )
        .bind(sourceCode, ...presentCodes),
    );
  }

  for (let i = 0; i < stmts.length; i += 40) {
    await db.batch(stmts.slice(i, i + 40));
  }
}

async function markSourceQuotesError(db: D1Database, sourceCode: string, errorMsg: string): Promise<void> {
  await db
    .prepare(
      `UPDATE precious_quotes
       SET sync_status = 'error', sync_error = ?
       WHERE source_code = ? AND is_manual = 0`,
    )
    .bind(errorMsg.slice(0, 240), sourceCode)
    .run();
}

async function fetchVcbWithFallback(sourceUrl: string, nowIso: string): Promise<PreciousQuoteRecord[]> {
  const vnToday = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const errors: string[] = [];

  // Tier 1: Official Vietcombank JSON API
  try {
    const jsonUrl = `https://www.vietcombank.com.vn/api/exchangerates?date=${vnToday}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    try {
      const r1 = await fetch(jsonUrl, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': FETCH_UA,
          Accept: 'application/json, text/plain, */*',
          Referer: 'https://www.vietcombank.com.vn/',
        },
      });
      if (r1.ok) {
        const body = (await r1.json()) as {
          Data?: Array<{
            currencyCode?: string;
            currencyName?: string;
            cash?: string | number;
            transfer?: string | number;
            sell?: string | number;
          }>;
        };
        const out: PreciousQuoteRecord[] = [];
        for (const item of body?.Data || []) {
          const code = String(item.currencyCode || '').trim().toUpperCase();
          if (!code || !TRACKED_FX_CODES.has(code)) continue;
          const cname = String(item.currencyName || code).trim();
          const buyCash = parseVcbNumber(item.cash != null ? String(item.cash) : '');
          const buyTransfer = parseVcbNumber(item.transfer != null ? String(item.transfer) : '');
          const sell = parseVcbNumber(item.sell != null ? String(item.sell) : '');
          const buy = buyTransfer > 0 ? buyTransfer : buyCash;
          if (buy <= 0 && sell <= 0) continue;
          out.push({
            code: `FX:${code}`,
            asset_type: 'fx',
            name: `${code} (${cname})`,
            unit: 'VND',
            buy_price: buy,
            sell_price: sell,
            change_buy: 0,
            change_sell: 0,
            source_name: 'Vietcombank',
            is_manual: false,
            updated_at: nowIso,
          });
        }
        if (out.length > 0) return out;
      } else {
        errors.push(`VCB JSON HTTP ${r1.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    errors.push(`VCB JSON: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Tier 2: Vietcombank XML endpoint
  try {
    const r2 = await fetchWithTimeout(sourceUrl, 7000);
    if (r2.ok) {
      const xml = await r2.text();
      const out: PreciousQuoteRecord[] = [];
      const exRe = /<Exrate\s+([^>]+?)\/>/gi;
      for (const m of xml.matchAll(exRe)) {
        const attrs = m[1];
        const codeMatch = attrs.match(/CurrencyCode="([^"]+)"/i)?.[1]?.trim().toUpperCase();
        if (!codeMatch || !TRACKED_FX_CODES.has(codeMatch)) continue;
        const cname = attrs.match(/CurrencyName="([^"]+)"/i)?.[1]?.trim() || codeMatch;
        const buyCash = parseVcbNumber(attrs.match(/Buy="([^"]+)"/i)?.[1]);
        const buyTransfer = parseVcbNumber(attrs.match(/Transfer="([^"]+)"/i)?.[1]);
        const sell = parseVcbNumber(attrs.match(/Sell="([^"]+)"/i)?.[1]);
        const buy = buyTransfer > 0 ? buyTransfer : buyCash;
        if (buy <= 0 && sell <= 0) continue;
        out.push({
          code: `FX:${codeMatch}`,
          asset_type: 'fx',
          name: `${codeMatch} (${cname})`,
          unit: 'VND',
          buy_price: buy,
          sell_price: sell,
          change_buy: 0,
          change_sell: 0,
          source_name: 'Vietcombank',
          is_manual: false,
          updated_at: nowIso,
        });
      }
      if (out.length > 0) return out;
    } else {
      errors.push(`VCB XML HTTP ${r2.status}`);
    }
  } catch (e) {
    errors.push(`VCB XML: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Tier 3: Global ExchangeRate-API fallback (when VCB blocks Cloudflare edge IP)
  try {
    const r3 = await fetchWithTimeout('https://open.er-api.com/v6/latest/USD', 7000);
    if (r3.ok) {
      const fx = (await r3.json()) as { rates?: Record<string, number> };
      const vndPerUsd = Number(fx?.rates?.VND || 0);
      if (vndPerUsd > 0) {
        const out: PreciousQuoteRecord[] = [];
        for (const code of TRACKED_FX_CODES) {
          const perUsd = code === 'USD' ? 1 : Number(fx?.rates?.[code] || 0);
          if (!Number.isFinite(perUsd) || perUsd <= 0) continue;
          const vndVal = Math.round((vndPerUsd / perUsd) * 100) / 100;
          out.push({
            code: `FX:${code}`,
            asset_type: 'fx',
            name: `${code} (Tỷ giá tham chiếu)`,
            unit: 'VND',
            buy_price: vndVal,
            sell_price: vndVal,
            change_buy: 0,
            change_sell: 0,
            source_name: 'ExchangeRate-API',
            is_manual: false,
            updated_at: nowIso,
          });
        }
        if (out.length > 0) return out;
      }
    } else {
      errors.push(`ER-API HTTP ${r3.status}`);
    }
  } catch (e) {
    errors.push(`ER-API: ${e instanceof Error ? e.message : String(e)}`);
  }

  throw new Error(errors.join(' | ') || 'Không lấy được tỷ giá ngoại tệ');
}


const SJC_ITEM_SPECS: Array<{ match: string; code: string; name: string }> = [
  { match: 'Vàng SJC 5 chỉ', code: 'GOLD:SJC_5C', name: 'Vàng miếng SJC 5 chỉ' },
  { match: 'Vàng SJC 0.5 chỉ', code: 'GOLD:SJC_05_2C', name: 'Vàng miếng SJC 0.5–2 chỉ' },
  { match: 'Vàng nhẫn SJC 99,99% 0.5 chỉ', code: 'GOLD:SJC_NHAN_05', name: 'Vàng nhẫn SJC 99,99% (0.3–0.5 chỉ)' },
  { match: 'Nữ trang 99,99%', code: 'GOLD:SJC_NT9999', name: 'Vàng nữ trang SJC 99,99%' },
  { match: 'Nữ trang 99%', code: 'GOLD:SJC_NT99', name: 'Vàng nữ trang SJC 99%' },
  { match: 'Nữ trang 75%', code: 'GOLD:SJC_NT75', name: 'Vàng nữ trang SJC 75% (18K)' },
];

function normalizeSjcXmlOrTablePriceToChi(rawVal: string | number): number {
  if (typeof rawVal === 'number') {
    if (!Number.isFinite(rawVal) || rawVal <= 0) return 0;
    return rawVal >= 50_000_000 ? Math.round(rawVal / 10) : Math.round(rawVal);
  }
  const str = String(rawVal || '').trim();
  if (!str) return 0;
  // Format like "131.300" (nghìn/lượng) -> 13,130,000 VND/chỉ
  if (/^\d{2,3}[.,]\d{3}$/.test(str)) {
    const num = Number(str.replace(',', '.'));
    if (Number.isFinite(num) && num > 0) return Math.round(num * 100_000);
  }
  const digits = parseVndCellPrice(str);
  if (digits <= 0) return 0;
  if (digits >= 50_000_000) return Math.round(digits / 10);
  if (digits >= 5_000_000) return digits;
  if (digits >= 50_000) return digits * 100;
  return digits * 1000;
}

export function parseSjcXmlRows(
  xml: string,
  nowIso: string = new Date().toISOString(),
): PreciousQuoteRecord[] {
  const out: PreciousQuoteRecord[] = [];
  const seen = new Set<string>();
  const itemRe = /<item\s+([^>]+?)\/>/gi;
  for (const m of xml.matchAll(itemRe)) {
    const attrs = m[1];
    const typeName = (attrs.match(/type="([^"]+)"/i)?.[1] || '').trim();
    const buyRaw = attrs.match(/buy="([^"]+)"/i)?.[1] || '';
    const sellRaw = attrs.match(/sell="([^"]+)"/i)?.[1] || '';
    const buyChi = normalizeSjcXmlOrTablePriceToChi(buyRaw);
    const sellChi = normalizeSjcXmlOrTablePriceToChi(sellRaw);
    if (!typeName || buyChi <= 0 || sellChi <= 0) continue;
    const spec = SJC_ITEM_SPECS.find((sp) => typeName.startsWith(sp.match));
    if (!spec || seen.has(spec.code)) continue;
    seen.add(spec.code);
    out.push({
      code: spec.code,
      asset_type: 'gold',
      name: spec.name,
      unit: 'chỉ',
      buy_price: buyChi,
      sell_price: sellChi,
      change_buy: 0,
      change_sell: 0,
      source_name: 'SJC',
      is_manual: false,
      updated_at: nowIso,
    });
  }
  return out;
}

async function fetchSjcWithFallback(
  sourceUrl: string,
  nowIso: string,
): Promise<PreciousQuoteRecord[]> {
  const errors: string[] = [];
  const sjcHeaders: Record<string, string> = {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
    Referer: 'https://sjc.com.vn/gia-vang-online',
    Origin: 'https://sjc.com.vn',
    'X-Requested-With': 'XMLHttpRequest',
  };

  // Tier 1: PriceService.ashx (try POST then GET with browser headers)
  for (const method of ['POST', 'GET'] as const) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 7000);
      try {
        const res = await fetch(sourceUrl, {
          method,
          signal: ctrl.signal,
          headers:
            method === 'POST'
              ? { ...sjcHeaders, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }
              : sjcHeaders,
          body: method === 'POST' ? 'method=GetSJCGoldPriceByDate' : undefined,
        });
        if (res.ok) {
          const json = (await res.json()) as {
            data?: Array<{
              TypeName?: string;
              BranchName?: string;
              BuyValue?: number;
              SellValue?: number;
            }>;
          };
          const rows = Array.isArray(json?.data) ? json.data : [];
          const out: PreciousQuoteRecord[] = [];
          const seen = new Set<string>();
          for (const item of rows) {
            const typeName = String(item?.TypeName || '').trim();
            const buyVal = Number(item?.BuyValue || 0);
            const sellVal = Number(item?.SellValue || 0);
            if (!typeName || buyVal <= 0 || sellVal <= 0) continue;
            const spec = SJC_ITEM_SPECS.find((sp) => typeName.startsWith(sp.match));
            if (!spec || seen.has(spec.code)) continue;
            seen.add(spec.code);
            out.push({
              code: spec.code,
              asset_type: 'gold',
              name: spec.name,
              unit: 'chỉ',
              buy_price: Math.round(buyVal / 10),
              sell_price: Math.round(sellVal / 10),
              change_buy: 0,
              change_sell: 0,
              source_name: 'SJC',
              is_manual: false,
              updated_at: nowIso,
            });
          }
          if (out.length > 0) return out;
          errors.push(`SJC JSON (${method}): Không có dòng dữ liệu`);
        } else {
          errors.push(`SJC JSON (${method}) HTTP ${res.status}`);
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      errors.push(`SJC JSON (${method}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Tier 2: Official SJC XML endpoint
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    try {
      const r2 = await fetch('https://sjc.com.vn/xml/tygiavang.xml', {
        signal: ctrl.signal,
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'application/xml, text/xml, */*',
          Referer: 'https://sjc.com.vn/',
        },
      });
      if (r2.ok) {
        const xml = await r2.text();
        const out = parseSjcXmlRows(xml, nowIso);
        if (out.length > 0) return out;
        errors.push('SJC XML: Không có dòng dữ liệu');
      } else {
        errors.push(`SJC XML HTTP ${r2.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    errors.push(`SJC XML: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Tier 3: Webgia.com SJC mirror when sjc.com.vn WAF blocks Cloudflare edge IP
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const r3 = await fetch('https://webgia.com/gia-vang/sjc/', {
        signal: ctrl.signal,
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,*/*',
        },
      });
      if (r3.ok) {
        const html = await r3.text();
        const rows = parseHtmlTableRows(html);
        const out: PreciousQuoteRecord[] = [];
        const seen = new Set<string>();
        for (const cells of rows) {
          if (cells.length < 3) continue;
          const label = cells[0].trim();
          const spec = SJC_ITEM_SPECS.find((sp) => label.toLowerCase().includes(sp.match.toLowerCase()));
          if (!spec || seen.has(spec.code)) continue;
          const buyChi = normalizeSjcXmlOrTablePriceToChi(cells[cells.length - 2]);
          const sellChi = normalizeSjcXmlOrTablePriceToChi(cells[cells.length - 1]);
          if (buyChi <= 0 || sellChi <= 0) continue;
          seen.add(spec.code);
          out.push({
            code: spec.code,
            asset_type: 'gold',
            name: spec.name,
            unit: 'chỉ',
            buy_price: buyChi,
            sell_price: sellChi,
            change_buy: 0,
            change_sell: 0,
            source_name: 'SJC (Webgia)',
            is_manual: false,
            updated_at: nowIso,
          });
        }
        if (out.length > 0) return out;
        errors.push('Webgia SJC: Không khớp dòng giá');
      } else {
        errors.push(`Webgia SJC HTTP ${r3.status}`);
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    errors.push(`Webgia SJC: ${e instanceof Error ? e.message : String(e)}`);
  }

  throw new Error(errors.join(' | ') || 'Không lấy được giá SJC');
}

async function fetchQuotesFromSource(
  source: PreciousPriceSourceRecord,
  usdVndRef: number,
): Promise<PreciousQuoteRecord[]> {
  const nowIso = new Date().toISOString();
  if (source.code === 'builtin:vcb_xml') {
    return fetchVcbWithFallback(source.url, nowIso);
  }
  if (source.code === 'builtin:sjc_gold') {
    return fetchSjcWithFallback(source.url, nowIso);
  }

  const res = await fetchWithTimeout(source.url, 8000, { blockRedirects: source.source_kind === 'custom_json' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  if (source.code === 'builtin:vang_today') {
    const json = (await res.json()) as {
      success?: boolean;
      prices?: Record<string, { name?: string; buy?: number; sell?: number; change_buy?: number; change_sell?: number }>;
    };
    const prices = json?.prices || {};
    const out: PreciousQuoteRecord[] = [];
    for (const [k, item] of Object.entries(prices)) {
      if (!item) continue;
      if (k === 'XAUUSD') {
        const buy = Number(item.buy || 0);
        const sell = Number(item.sell || buy);
        if (buy > 0 || sell > 0) {
          out.push({
            code: 'WORLD:XAUUSD',
            asset_type: 'world',
            name: 'Giá vàng thế giới (XAU/USD)',
            unit: 'USD/oz',
            buy_price: buy,
            sell_price: sell,
            change_buy: Number(item.change_buy || 0),
            change_sell: Number(item.change_sell || 0),
            source_name: 'Vang.today',
            is_manual: false,
            updated_at: nowIso,
          });
        }
        continue;
      }
      // vang.today returns VNĐ/lượng; convert to VNĐ/chỉ (divide by 10) for consistency with Sổ Vàng
      const buyChi = Math.round(Number(item.buy || 0) / 10);
      const sellChi = Math.round(Number(item.sell || 0) / 10);
      // Keep zero-price items so upsertSyncedQuotes can mark per-item sync_status='error'
      out.push({
        code: `GOLD:${k}`,
        asset_type: 'gold',
        name: GOLD_NAME_VI[k] || item.name || k,
        unit: 'chỉ',
        buy_price: buyChi,
        sell_price: sellChi,
        change_buy: Math.round(Number(item.change_buy || 0) / 10),
        change_sell: Math.round(Number(item.change_sell || 0) / 10),
        source_name: 'Vang.today',
        is_manual: false,
        updated_at: nowIso,
      });
    }
    return out;
  }

  if (source.code === 'builtin:pnj_gold') {
    const json = (await res.json()) as {
      data?: Array<{ masp?: string; tensp?: string; giamua?: number; giaban?: number }>;
    };
    const rows = Array.isArray(json?.data) ? json.data : [];
    const pnjMap: Record<string, { code: string; name: string }> = {
      N24K: { code: 'GOLD:PNJ_N24K', name: 'Nhẫn trơn PNJ 999.9' },
      KB: { code: 'GOLD:PNJ_KB', name: 'Vàng Kim Bảo PNJ 999.9' },
      TL: { code: 'GOLD:PNJ_TL', name: 'Vàng Phúc Lộc Tài PNJ 999.9' },
      PNJ: { code: 'GOLD:PNJ_PH', name: 'Vàng PNJ - Phượng Hoàng' },
      '24K': { code: 'GOLD:PNJ_24K', name: 'Vàng nữ trang PNJ 999.9' },
      '22K': { code: 'GOLD:PNJ_22K', name: 'Vàng PNJ 916 (22K)' },
      '75': { code: 'GOLD:PNJ_75', name: 'Vàng PNJ 750 (18K)' },
    };
    const out: PreciousQuoteRecord[] = [];
    for (const item of rows) {
      const masp = String(item?.masp || '').trim();
      const spec = pnjMap[masp];
      if (!spec) continue;
      const buy = Math.round(Number(item?.giamua || 0) * 1000);
      const sell = Math.round(Number(item?.giaban || 0) * 1000);
      if (buy <= 0 || sell <= 0) continue;
      out.push({
        code: spec.code,
        asset_type: 'gold',
        name: spec.name,
        unit: 'chỉ',
        buy_price: buy,
        sell_price: sell,
        change_buy: 0,
        change_sell: 0,
        source_name: 'PNJ',
        is_manual: false,
        updated_at: nowIso,
      });
    }
    return out;
  }

  if (source.code === 'builtin:mihong_gold') {
    const rows = (await res.json()) as Array<{
      code?: string;
      buyingPrice?: number;
      sellingPrice?: number;
      buyChange?: number;
      sellChange?: number;
    }>;
    const mhMap: Record<string, { code: string; name: string }> = {
      SJC: { code: 'GOLD:MIHONG_SJC', name: 'Vàng SJC Mi Hồng' },
      '999': { code: 'GOLD:MIHONG_999', name: 'Vàng 999 Mi Hồng' },
      '985': { code: 'GOLD:MIHONG_985', name: 'Vàng 985 Mi Hồng' },
      '980': { code: 'GOLD:MIHONG_980', name: 'Vàng 980 Mi Hồng' },
      '750': { code: 'GOLD:MIHONG_750', name: 'Vàng 750 (18K) Mi Hồng' },
      '680': { code: 'GOLD:MIHONG_680', name: 'Vàng 680 Mi Hồng' },
      '610': { code: 'GOLD:MIHONG_610', name: 'Vàng 610 Mi Hồng' },
    };
    const out: PreciousQuoteRecord[] = [];
    for (const item of Array.isArray(rows) ? rows : []) {
      const k = String(item?.code || '').trim();
      const spec = mhMap[k];
      if (!spec) continue;
      const buy = Math.round(Number(item?.buyingPrice || 0));
      const sell = Math.round(Number(item?.sellingPrice || 0));
      if (buy <= 0 || sell <= 0) continue;
      out.push({
        code: spec.code,
        asset_type: 'gold',
        name: spec.name,
        unit: 'chỉ',
        buy_price: buy,
        sell_price: sell,
        change_buy: Math.round(Number(item?.buyChange || 0)),
        change_sell: Math.round(Number(item?.sellChange || 0)),
        source_name: 'Mi Hồng',
        is_manual: false,
        updated_at: nowIso,
      });
    }
    return out;
  }

  if (source.code === 'builtin:phuquy_gold') {
    const html = await res.text();
    const rows = parseHtmlTableRows(html);

    const specs: Array<{ match: string; code: string; name: string; asset_type: PreciousAssetType; unit: string }> = [
      { match: 'nhan tron phu quy 999.9', code: 'GOLD:PQ_NHAN9999', name: 'Nhẫn tròn Phú Quý 999.9', asset_type: 'gold', unit: 'chỉ' },
      { match: 'phu quy 1 luong 999.9', code: 'GOLD:PQ_1L9999', name: 'Phú Quý 1 Lượng 999.9', asset_type: 'gold', unit: 'chỉ' },
      { match: 'phu quy 1 luong 99.9', code: 'GOLD:PQ_1L999', name: 'Phú Quý 1 Lượng 99.9', asset_type: 'gold', unit: 'chỉ' },
      { match: 'vang trang suc 999.9', code: 'GOLD:PQ_TS9999', name: 'Vàng trang sức Phú Quý 999.9', asset_type: 'gold', unit: 'chỉ' },
      { match: 'vang trang suc 999', code: 'GOLD:PQ_TS999', name: 'Vàng trang sức Phú Quý 999', asset_type: 'gold', unit: 'chỉ' },
      { match: 'vang trang suc 99', code: 'GOLD:PQ_TS99', name: 'Vàng trang sức Phú Quý 99', asset_type: 'gold', unit: 'chỉ' },
      { match: 'vang trang suc 98', code: 'GOLD:PQ_TS98', name: 'Vàng trang sức Phú Quý 98', asset_type: 'gold', unit: 'chỉ' },
      { match: 'bac thoi phu quy 999', code: 'SILVER:PQ_LUONG', name: 'Bạc thỏi Phú Quý 999 (1 Lượng)', asset_type: 'silver', unit: 'lượng' },
    ];
    const out: PreciousQuoteRecord[] = [];
    const seen = new Set<string>();
    for (const cells of rows) {
      if (cells.length < 3) continue;
      const norm = normalizeViSearchText(cells[0]);
      const spec = specs.find((sp) => norm === sp.match || norm.startsWith(sp.match));
      if (!spec || seen.has(spec.code)) continue;
      const buy = parseVndCellPrice(cells[1]);
      const sell = parseVndCellPrice(cells[2]);
      if (buy <= 0 || sell <= 0) continue;
      seen.add(spec.code);
      if (spec.code === 'SILVER:PQ_LUONG') {
        // Bảng Phú Quý niêm yết giá bạc theo chỉ (1 lượng = 10 chỉ, 1 kg ≈ 26.6667 lượng)
        const buyLuong = Math.round(buy * 10);
        const sellLuong = Math.round(sell * 10);
        out.push({
          code: 'SILVER:PQ_LUONG',
          asset_type: 'silver',
          name: 'Bạc thỏi Phú Quý 999 (1 Lượng)',
          unit: 'lượng',
          buy_price: buyLuong,
          sell_price: sellLuong,
          change_buy: 0,
          change_sell: 0,
          source_name: 'Phú Quý',
          is_manual: false,
          updated_at: nowIso,
        });
        out.push({
          code: 'SILVER:PQ_KG',
          asset_type: 'silver',
          name: 'Bạc thỏi Phú Quý 999 (1 Kg)',
          unit: 'kg',
          buy_price: Math.round(buyLuong * 26.6667),
          sell_price: Math.round(sellLuong * 26.6667),
          change_buy: 0,
          change_sell: 0,
          source_name: 'Phú Quý',
          is_manual: false,
          updated_at: nowIso,
        });
        continue;
      }
      out.push({
        code: spec.code,
        asset_type: spec.asset_type,
        name: spec.name,
        unit: spec.unit,
        buy_price: buy,
        sell_price: sell,
        change_buy: 0,
        change_sell: 0,
        source_name: 'Phú Quý',
        is_manual: false,
        updated_at: nowIso,
      });
    }
    return out;
  }

  if (source.code === 'builtin:huythanh_gold') {
    const html = await res.text();
    const rows = parseHtmlTableRows(html);

    const specs: Array<{ match: string; code: string; name: string }> = [
      { match: 'vang huy thanh 24k', code: 'GOLD:HT_24K', name: 'Vàng Huy Thanh 24K' },
      { match: 'gia nguyen lieu 22k', code: 'GOLD:HT_22K', name: 'Vàng nguyên liệu 22K Huy Thanh' },
      { match: 'gia nguyen lieu 18k', code: 'GOLD:HT_18K', name: 'Vàng nguyên liệu 18K Huy Thanh' },
      { match: 'gia nguyen lieu 14k', code: 'GOLD:HT_14K', name: 'Vàng nguyên liệu 14K Huy Thanh' },
      { match: 'gia nguyen lieu 10k', code: 'GOLD:HT_10K', name: 'Vàng nguyên liệu 10K Huy Thanh' },
    ];
    const out: PreciousQuoteRecord[] = [];
    const seen = new Set<string>();
    for (const cells of rows) {
      if (cells.length < 3) continue;
      const norm = normalizeViSearchText(cells[0]);
      const spec = specs.find((sp) => norm.includes(sp.match));
      if (!spec || seen.has(spec.code)) continue;
      const buy = parseVndCellPrice(cells[1]);
      const sell = parseVndCellPrice(cells[2]);
      if (buy <= 0 || sell <= 0) continue;
      seen.add(spec.code);
      out.push({
        code: spec.code,
        asset_type: 'gold',
        name: spec.name,
        unit: 'chỉ',
        buy_price: buy,
        sell_price: sell,
        change_buy: 0,
        change_sell: 0,
        source_name: 'Huy Thanh',
        is_manual: false,
        updated_at: nowIso,
      });
    }
    return out;
  }

  if (source.code === 'builtin:gold_api_xau') {
    const json = (await res.json()) as { price?: number };
    const price = Number(json?.price || 0);
    if (!Number.isFinite(price) || price <= 0) throw new Error('Không có giá XAU');
    return [
      {
        code: 'WORLD:XAUUSD',
        asset_type: 'world',
        name: 'Giá vàng thế giới (XAU/USD)',
        unit: 'USD/oz',
        buy_price: Math.round(price * 100) / 100,
        sell_price: Math.round(price * 100) / 100,
        change_buy: 0,
        change_sell: 0,
        source_name: 'Gold-API',
        is_manual: false,
        updated_at: nowIso,
      },
    ];
  }

  if (source.code === 'builtin:gold_api_xag') {
    const json = (await res.json()) as { price?: number };
    const price = Number(json?.price || 0);
    if (!Number.isFinite(price) || price <= 0) throw new Error('Không có giá XAG');
    const rounded = Math.round(price * 100) / 100;
    const fx = usdVndRef > 0 ? usdVndRef : 26000;
    const luongVnd = Math.round(price * 1.20565 * fx);
    const kgVnd = Math.round(price * 32.1507466 * fx);
    return [
      {
        code: 'WORLD:XAGUSD',
        asset_type: 'world',
        name: 'Giá bạc thế giới (XAG/USD)',
        unit: 'USD/oz',
        buy_price: rounded,
        sell_price: rounded,
        change_buy: 0,
        change_sell: 0,
        source_name: 'Gold-API',
        is_manual: false,
        updated_at: nowIso,
      },
      {
        code: 'SILVER:WORLD_LUONG',
        asset_type: 'silver',
        name: 'Bạc thế giới quy đổi (1 Lượng)',
        unit: 'lượng',
        buy_price: luongVnd,
        sell_price: luongVnd,
        change_buy: 0,
        change_sell: 0,
        source_name: 'Gold-API + VCB',
        is_manual: false,
        updated_at: nowIso,
      },
      {
        code: 'SILVER:WORLD_KG',
        asset_type: 'silver',
        name: 'Bạc thế giới quy đổi (1 Kg)',
        unit: 'kg',
        buy_price: kgVnd,
        sell_price: kgVnd,
        change_buy: 0,
        change_sell: 0,
        source_name: 'Gold-API + VCB',
        is_manual: false,
        updated_at: nowIso,
      },
    ];
  }

  if (source.code === 'builtin:yahoo_dxy') {
    const json = (await res.json()) as {
      chart?: { result?: Array<{ meta?: { regularMarketPrice?: number; chartPreviousClose?: number } }> };
    };
    const meta = json?.chart?.result?.[0]?.meta;
    const price = Number(meta?.regularMarketPrice || 0);
    if (!Number.isFinite(price) || price <= 0) throw new Error('Không có chỉ số DXY');
    const prev = Number(meta?.chartPreviousClose || price);
    const diff = Math.round((price - prev) * 100) / 100;
    return [
      {
        code: 'WORLD:DXY',
        asset_type: 'world',
        name: 'Chỉ số Đô la Mỹ (DXY)',
        unit: 'điểm',
        buy_price: Math.round(price * 100) / 100,
        sell_price: Math.round(price * 100) / 100,
        change_buy: diff,
        change_sell: diff,
        source_name: 'Yahoo Finance',
        is_manual: false,
        updated_at: nowIso,
      },
    ];
  }

  // Custom JSON source
  const json = await res.json();
  const cfg = source.config || {};
  const scale = Number(cfg.scale_multiplier || 1);
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const rawBuy = Number(extractJsonByPath(json, cfg.buy_path));
  const rawSell = cfg.sell_path ? Number(extractJsonByPath(json, cfg.sell_path)) : rawBuy;

  if (!Number.isFinite(rawBuy) && !Number.isFinite(rawSell)) {
    throw new Error('Không trích xuất được số từ JSON path đã cấu hình');
  }

  const buyVal = Number.isFinite(rawBuy) ? Math.round(rawBuy * safeScale * 100) / 100 : Math.round(rawSell * safeScale * 100) / 100;
  const sellVal = Number.isFinite(rawSell) ? Math.round(rawSell * safeScale * 100) / 100 : buyVal;
  const itemCode = (cfg.item_code || source.code).toUpperCase().replace(/[^A-Z0-9:_-]/g, '_');

  return [
    {
      code: itemCode.includes(':') ? itemCode : `CUSTOM:${itemCode}`,
      asset_type: source.asset_type,
      name: cfg.item_name?.trim() || source.name,
      unit: cfg.unit?.trim() || (source.asset_type === 'gold' ? 'chỉ' : source.asset_type === 'silver' ? 'lượng' : 'VND'),
      buy_price: buyVal,
      sell_price: sellVal,
      change_buy: 0,
      change_sell: 0,
      source_name: source.name,
      is_manual: false,
      updated_at: nowIso,
    },
  ];
}

export async function syncPreciousMarketPrices(
  db: D1Database,
  env?: Env,
): Promise<{ synced_quotes: number; errors: Array<{ source: string; error: string }> }> {
  await ensurePreciousDefaults(db);
  const { results } = await db
    .prepare('SELECT * FROM precious_price_sources WHERE enabled = 1 ORDER BY id ASC')
    .all<Record<string, unknown>>();
  const sources = results.map(mapSourceRow);

  // Sync VCB first if enabled so XAG->VND conversion uses fresh USD/VND rate
  const existingUsd = await db
    .prepare("SELECT sell_price FROM precious_quotes WHERE code = 'FX:USD' LIMIT 1")
    .first<{ sell_price: number }>();
  let usdVndRef = Number(existingUsd?.sell_price || 26000);

  const vcbSource = sources.find((s) => s.code === 'builtin:vcb_xml');
  const otherSources = sources.filter((s) => s.code !== 'builtin:vcb_xml');
  const nowIso = new Date().toISOString();
  const errors: Array<{ source: string; error: string }> = [];
  let totalQuotes = 0;

  const statusStmts: D1PreparedStatement[] = [];
  const recordSourceOk = async (src: PreciousPriceSourceRecord, quotes: PreciousQuoteRecord[]) => {
    await upsertSyncedQuotes(db, src.code, quotes);
    totalQuotes += quotes.length;
    statusStmts.push(
      db
        .prepare("UPDATE precious_price_sources SET last_status = 'ok', last_error = NULL, last_fetched_at = ? WHERE id = ?")
        .bind(nowIso, src.id),
    );
  };
  const recordSourceError = async (src: PreciousPriceSourceRecord, msg: string) => {
    errors.push({ source: src.name, error: msg });
    await markSourceQuotesError(db, src.code, msg);
    statusStmts.push(
      db
        .prepare("UPDATE precious_price_sources SET last_status = 'error', last_error = ?, last_fetched_at = ? WHERE id = ?")
        .bind(msg.slice(0, 300), nowIso, src.id),
    );
  };

  if (vcbSource) {
    try {
      const fxQuotes = await fetchQuotesFromSource(vcbSource, usdVndRef);
      const usdItem = fxQuotes.find((q) => q.code === 'FX:USD');
      if (usdItem && usdItem.sell_price > 0) usdVndRef = usdItem.sell_price;
      await recordSourceOk(vcbSource, fxQuotes);
    } catch (err) {
      await recordSourceError(vcbSource, err instanceof Error ? err.message : 'Lỗi kết nối');
    }
  }

  const settled = await Promise.allSettled(
    otherSources.map(async (src) => {
      const quotes = await fetchQuotesFromSource(src, usdVndRef);
      return { src, quotes };
    }),
  );

  await Promise.all(
    settled.map((item, i) => {
      const src = otherSources[i];
      if (item.status === 'fulfilled') {
        return recordSourceOk(src, item.value.quotes);
      }
      return recordSourceError(src, item.reason instanceof Error ? item.reason.message : 'Lỗi đồng bộ');
    }),
  );

  if (statusStmts.length > 0) {
    await db.batch(statusStmts);
  }

  await updateSettings(db, { precious_last_sync_at: nowIso }, env ?? ({} as Env));
  return { synced_quotes: totalQuotes, errors };
}

export async function upsertManualPreciousQuote(
  db: D1Database,
  input: {
    code?: string;
    asset_type: PreciousAssetType;
    name: string;
    unit: string;
    buy_price: number;
    sell_price: number;
  },
): Promise<PreciousQuoteRecord> {
  await ensurePreciousDefaults(db);
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Vui lòng nhập tên sản phẩm / tỷ giá');
  const buy = Number(input.buy_price || 0);
  const sell = Number(input.sell_price || 0);
  if ((!Number.isFinite(buy) || buy < 0) || (!Number.isFinite(sell) || sell < 0)) {
    throw new Error('Giá mua / bán không hợp lệ');
  }
  const prefix = input.asset_type.toUpperCase();
  const code =
    input.code?.trim() ||
    `${prefix}:MANUAL_${Date.now().toString(36).toUpperCase()}`;
  const nowIso = new Date().toISOString();
  const unit = String(input.unit || 'chỉ').trim() || 'chỉ';

  await db
    .prepare(
      `INSERT INTO precious_quotes (
        code, asset_type, name, unit, buy_price, sell_price, change_buy, change_sell, source_name, is_manual, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'Thủ công', 1, ?)
      ON CONFLICT(code) DO UPDATE SET
        asset_type = excluded.asset_type,
        name = excluded.name,
        unit = excluded.unit,
        buy_price = excluded.buy_price,
        sell_price = excluded.sell_price,
        source_name = 'Thủ công',
        is_manual = 1,
        updated_at = excluded.updated_at`,
    )
    .bind(code, input.asset_type, name, unit, buy, sell, nowIso)
    .run();

  const row = await db.prepare('SELECT * FROM precious_quotes WHERE code = ?').bind(code).first<Record<string, unknown>>();
  return mapQuoteRow(row!);
}

export async function deletePreciousQuote(db: D1Database, code: string): Promise<void> {
  await ensurePreciousDefaults(db);
  await db.prepare('DELETE FROM precious_quotes WHERE code = ?').bind(code).run();
}

export async function createPreciousHolding(
  db: D1Database,
  input: {
    asset_type: 'gold' | 'silver' | 'fx';
    action?: PreciousTradeAction;
    quote_code: string;
    brand_name: string;
    quantity: number;
    unit: string;
    unit_price: number;
    trade_date: string;
    note?: string | null;
    image_data_url?: string | null;
    is_hidden?: boolean;
    linked_transaction_id?: number | null;
  },
): Promise<PreciousHoldingRecord> {
  await ensurePreciousDefaults(db);
  const qty = Number(input.quantity);
  const unitPrice = Number(input.unit_price);
  if (!Number.isFinite(qty) || qty <= 0) throw new Error('Số lượng phải lớn hơn 0');
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw new Error('Đơn giá phải lớn hơn 0');
  const brand = String(input.brand_name || '').trim();
  if (!brand) throw new Error('Vui lòng chọn thương hiệu / loại tài sản');
  const action: PreciousTradeAction = input.action === 'sell' ? 'sell' : 'buy';
  const totalAmount = Math.round(qty * unitPrice);
  const nowIso = new Date().toISOString();
  const tradeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(input.trade_date || ''))
    ? String(input.trade_date)
    : nowIso.slice(0, 10);

  const res = await db
    .prepare(
      `INSERT INTO precious_holdings (
        asset_type, action, quote_code, brand_name, quantity, unit, unit_price, total_amount, trade_date, note, image_data_url, is_hidden, linked_transaction_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.asset_type,
      action,
      String(input.quote_code || '').trim(),
      brand,
      qty,
      String(input.unit || 'chỉ').trim(),
      unitPrice,
      totalAmount,
      tradeDate,
      input.note ? String(input.note).trim().slice(0, 300) : null,
      input.image_data_url ? String(input.image_data_url).slice(0, 600000) : null,
      input.is_hidden ? 1 : 0,
      input.linked_transaction_id != null && Number.isFinite(Number(input.linked_transaction_id)) ? Number(input.linked_transaction_id) : null,
      nowIso,
      nowIso,
    )
    .run();

  const row = await db
    .prepare('SELECT * FROM precious_holdings WHERE id = ?')
    .bind(Number(res.meta.last_row_id))
    .first<Record<string, unknown>>();
  return mapHoldingRow(row!);
}

export async function updatePreciousHolding(
  db: D1Database,
  id: number,
  patch: Partial<{
    action: PreciousTradeAction;
    quote_code: string;
    brand_name: string;
    quantity: number;
    unit: string;
    unit_price: number;
    trade_date: string;
    note: string | null;
    image_data_url: string | null;
    is_hidden: boolean;
  }>,
): Promise<PreciousHoldingRecord> {
  await ensurePreciousDefaults(db);
  const existingRow = await db.prepare('SELECT * FROM precious_holdings WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!existingRow) throw new Error('Không tìm thấy giao dịch tích lũy');
  const existing = mapHoldingRow(existingRow);

  const nextQty = patch.quantity !== undefined ? Number(patch.quantity) : existing.quantity;
  const nextUnitPrice = patch.unit_price !== undefined ? Number(patch.unit_price) : existing.unit_price;
  if (!Number.isFinite(nextQty) || nextQty <= 0) throw new Error('Số lượng phải lớn hơn 0');
  if (!Number.isFinite(nextUnitPrice) || nextUnitPrice <= 0) throw new Error('Đơn giá phải lớn hơn 0');

  const nextAction = patch.action === 'sell' || patch.action === 'buy' ? patch.action : existing.action;
  const nextBrand = patch.brand_name !== undefined ? String(patch.brand_name).trim() || existing.brand_name : existing.brand_name;
  const nextCode = patch.quote_code !== undefined ? String(patch.quote_code).trim() || existing.quote_code : existing.quote_code;
  const nextUnit = patch.unit !== undefined ? String(patch.unit).trim() || existing.unit : existing.unit;
  const nextDate =
    patch.trade_date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(patch.trade_date)
      ? patch.trade_date
      : existing.trade_date;
  const nextNote = patch.note !== undefined ? (patch.note ? String(patch.note).trim().slice(0, 300) : null) : existing.note;
  const nextImage =
    patch.image_data_url !== undefined
      ? patch.image_data_url
        ? String(patch.image_data_url).slice(0, 600000)
        : null
      : existing.image_data_url ?? null;
  const nextHidden = patch.is_hidden !== undefined ? (patch.is_hidden ? 1 : 0) : existing.is_hidden ? 1 : 0;
  const nextTotal = Math.round(nextQty * nextUnitPrice);
  const nowIso = new Date().toISOString();

  await db
    .prepare(
      `UPDATE precious_holdings SET
        action = ?, quote_code = ?, brand_name = ?, quantity = ?, unit = ?, unit_price = ?, total_amount = ?, trade_date = ?, note = ?, image_data_url = ?, is_hidden = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(nextAction, nextCode, nextBrand, nextQty, nextUnit, nextUnitPrice, nextTotal, nextDate, nextNote, nextImage, nextHidden, nowIso, id)
    .run();

  const updated = await db.prepare('SELECT * FROM precious_holdings WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return mapHoldingRow(updated!);
}

export async function deletePreciousHolding(db: D1Database, id: number): Promise<void> {
  await ensurePreciousDefaults(db);
  await db.prepare('DELETE FROM precious_holdings WHERE id = ?').bind(id).run();
}

export async function createCustomPreciousSource(
  db: D1Database,
  input: {
    name: string;
    asset_type: PreciousAssetType;
    url: string;
    config?: PreciousPriceSourceConfig;
  },
): Promise<PreciousPriceSourceRecord> {
  await ensurePreciousDefaults(db);
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Vui lòng nhập tên nguồn dữ liệu');
  const safeUrl = assertSafeSourceUrl(input.url);
  const nowIso = new Date().toISOString();
  const code = `custom:${Date.now().toString(36)}`;
  const configJson = JSON.stringify(input.config || {});

  const res = await db
    .prepare(
      `INSERT INTO precious_price_sources (code, name, asset_type, source_kind, url, enabled, config_json, created_at)
       VALUES (?, ?, ?, 'custom_json', ?, 1, ?, ?)`,
    )
    .bind(code, name, input.asset_type, safeUrl, configJson, nowIso)
    .run();

  const row = await db
    .prepare('SELECT * FROM precious_price_sources WHERE id = ?')
    .bind(Number(res.meta.last_row_id))
    .first<Record<string, unknown>>();
  return mapSourceRow(row!);
}

export async function updatePreciousSource(
  db: D1Database,
  id: number,
  patch: { enabled?: boolean; name?: string; url?: string; config?: PreciousPriceSourceConfig },
): Promise<PreciousPriceSourceRecord> {
  await ensurePreciousDefaults(db);
  const row = await db.prepare('SELECT * FROM precious_price_sources WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!row) throw new Error('Không tìm thấy nguồn dữ liệu');
  const existing = mapSourceRow(row);

  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0;
  const nextName = patch.name !== undefined ? String(patch.name).trim() || existing.name : existing.name;
  const nextUrl =
    patch.url !== undefined && existing.source_kind === 'custom_json'
      ? assertSafeSourceUrl(patch.url)
      : existing.url;
  const nextConfig =
    patch.config !== undefined && existing.source_kind === 'custom_json'
      ? JSON.stringify(patch.config)
      : JSON.stringify(existing.config || {});

  await db
    .prepare('UPDATE precious_price_sources SET enabled = ?, name = ?, url = ?, config_json = ? WHERE id = ?')
    .bind(nextEnabled, nextName, nextUrl, nextConfig, id)
    .run();

  const updated = await db.prepare('SELECT * FROM precious_price_sources WHERE id = ?').bind(id).first<Record<string, unknown>>();
  return mapSourceRow(updated!);
}

export async function deletePreciousSource(db: D1Database, id: number): Promise<void> {
  await ensurePreciousDefaults(db);
  const row = await db.prepare('SELECT source_kind FROM precious_price_sources WHERE id = ?').bind(id).first<{ source_kind: string }>();
  if (!row) return;
  if (row.source_kind === 'builtin') {
    throw new Error('Không thể xóa nguồn mặc định (chỉ có thể tắt)');
  }
  await db.prepare('DELETE FROM precious_price_sources WHERE id = ?').bind(id).run();
}

export async function testPreciousSource(
  db: D1Database,
  id: number,
): Promise<{ quotes: PreciousQuoteRecord[] }> {
  await ensurePreciousDefaults(db);
  const row = await db.prepare('SELECT * FROM precious_price_sources WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!row) throw new Error('Không tìm thấy nguồn dữ liệu');
  const src = mapSourceRow(row);
  const existingUsd = await db
    .prepare("SELECT sell_price FROM precious_quotes WHERE code = 'FX:USD' LIMIT 1")
    .first<{ sell_price: number }>();
  const quotes = await fetchQuotesFromSource(src, Number(existingUsd?.sell_price || 26000));
  return { quotes };
}


function formatDeltaBadge(cur: number, prev: number | undefined, unit: string): string {
  if (!prev || prev <= 0 || cur <= 0) return '';
  const diff = cur - prev;
  if (Math.abs(diff) < 0.005) return '';
  const pct = (diff / prev) * 100;
  const arrow = diff > 0 ? '🔺' : '🔻';
  const sign = diff > 0 ? '+' : '-';
  const absStr =
    unit === 'USD/oz' || unit === 'điểm'
      ? Math.abs(diff).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : `${Math.round(Math.abs(diff)).toLocaleString('vi-VN')}đ`;
  return ` ${arrow} ${sign}${absStr} (${sign}${Math.abs(pct).toFixed(2)}%)`;
}

export async function sendPreciousTelegramAlertIfDue(
  db: D1Database,
  env?: Env,
  nowMs: number = Date.now(),
  force: boolean = false,
): Promise<{ sent: boolean; reason?: string; chats?: number }> {
  await ensurePreciousDefaults(db);
  const settings = await getSettings(db, env ?? ({} as Env));
  const token = settings.telegram_bot_token.trim();
  const chatIds = parseTelegramChatIds(settings.telegram_chat_id);
  if (!token || chatIds.length === 0) {
    return { sent: false, reason: 'Chưa cấu hình Telegram Bot Token hoặc Chat ID' };
  }

  if (
    !force &&
    !shouldSendPreciousTelegramAlert({
      enabled: settings.precious_telegram_enabled,
      scheduleMode: settings.precious_telegram_schedule_mode,
      startHour: settings.precious_telegram_start_hour,
      endHour: settings.precious_telegram_end_hour,
      intervalMinutes: settings.precious_telegram_interval_minutes,
      minute: settings.precious_telegram_minute,
      hour: settings.precious_telegram_hour,
      weekday: settings.precious_telegram_weekday,
      monthday: settings.precious_telegram_monthday,
      lastSentAtIso: settings.precious_telegram_last_sent_at,
      nowMs,
    })
  ) {
    return { sent: false, reason: 'Ngoài khung giờ hoặc chưa đến chu kỳ gửi' };
  }

  const overview = await listPreciousOverview(db, env);
  const quotes = overview.quotes;
  if (quotes.length === 0) {
    return { sent: false, reason: 'Chưa có dữ liệu bảng giá' };
  }

  let prevSnap: Record<string, { buy: number; sell: number }> = {};
  try {
    if (settings.precious_telegram_last_snapshot) {
      prevSnap = JSON.parse(settings.precious_telegram_last_snapshot) as Record<string, { buy: number; sell: number }>;
    }
  } catch {
    prevSnap = {};
  }

  const quoteMap = new Map(quotes.map((q) => [q.code, q]));
  const holdingCodes = new Set(overview.holdings.map((h) => h.quote_code));
  const selectedCodes = resolveTelegramQuoteCodes(
    settings.precious_telegram_quote_codes,
    holdingCodes,
    new Set(quoteMap.keys()),
  );
  if (selectedCodes.length === 0) {
    return { sent: false, reason: 'Không có hạng mục hợp lệ để gửi' };
  }

  const minChangePct = Number(settings.precious_telegram_min_change_pct || 0);
  if (!force && minChangePct > 0 && Object.keys(prevSnap).length > 0) {
    const checkQuotes = selectedCodes.map((c) => quoteMap.get(c)!).filter(Boolean);
    const hasSignificantChange = checkQuotes.some((q) => {
      const prev = prevSnap[q.code];
      if (!prev) return false;
      const curVal = q.sell_price || q.buy_price;
      const prevVal = prev.sell || prev.buy;
      if (prevVal <= 0 || curVal <= 0) return false;
      return Math.abs(((curVal - prevVal) / prevVal) * 100) >= minChangePct;
    });
    if (!hasSignificantChange) {
      return { sent: false, reason: `Biến động chưa đạt ngưỡng ${minChangePct}%` };
    }
  }

  const vnTime = new Date(nowMs + 7 * 3600 * 1000).toISOString().slice(11, 16);
  const vnDate = new Date(nowMs + 7 * 3600 * 1000).toISOString().slice(0, 10).split('-').reverse().join('/');
  const lines: string[] = [
    `📊 <b>Biến động giá Vàng · Bạc · Ngoại tệ</b> (${vnTime} ${vnDate})`,
    '',
  ];

  for (const code of selectedCodes) {
    const q = quoteMap.get(code)!;
    const prev = prevSnap[q.code];
    const isWorld = q.unit === 'USD/oz' || q.unit === 'điểm';
    const buyStr = isWorld ? q.buy_price.toFixed(2) : `${Math.round(q.buy_price).toLocaleString('vi-VN')}đ`;
    const sellStr = isWorld ? q.sell_price.toFixed(2) : `${Math.round(q.sell_price).toLocaleString('vi-VN')}đ`;
    const delta = formatDeltaBadge(q.sell_price || q.buy_price, prev?.sell || prev?.buy, q.unit);
    const errTag = q.sync_status === 'error' ? ' ⚠️' : '';
    if (isWorld) {
      lines.push(`• <b>${escapeHtml(q.name)}</b>: <code>${sellStr}</code> ${escapeHtml(q.unit)}${delta}${errTag}`);
    } else {
      lines.push(`• <b>${escapeHtml(q.name)}</b> (/${escapeHtml(q.unit)}): Mua <code>${buyStr}</code> · Bán <code>${sellStr}</code>${delta}${errTag}`);
    }
  }

  const activeSummaries = (['gold', 'silver', 'fx'] as const)
    .map((t) => overview.summaries[t])
    .filter((s) => s.total_quantity > 0);
  if (activeSummaries.length > 0) {
    lines.push('', '💼 <b>Tạm tính Sổ tích lũy:</b>');
    for (const s of activeSummaries) {
      const label = s.asset_type === 'gold' ? 'Vàng' : s.asset_type === 'silver' ? 'Bạc' : 'Ngoại tệ';
      const sign = s.pnl_amount >= 0 ? '+' : '';
      lines.push(
        `• ${label}: Giá trị <code>${s.current_value.toLocaleString('vi-VN')}đ</code> (${sign}${s.pnl_amount.toLocaleString('vi-VN')}đ / ${sign}${s.pnl_pct}%)`,
      );
    }
  }

  const errored = quotes.filter((q) => q.sync_status === 'error');
  if (errored.length > 0) {
    lines.push('', `⚠️ Có <b>${errored.length}</b> hạng mục đang lỗi cập nhật nguồn.`);
  }

  const chunks = splitTelegramHtmlMessage(lines, 3800);
  const chatResults = await Promise.all(
    chatIds.map(async (chatId) => {
      let okAll = true;
      for (const chunk of chunks) {
        const res = await sendTelegramMessage(token, chatId, chunk);
        if (!res.ok) {
          okAll = false;
          break;
        }
      }
      return okAll;
    }),
  );
  const sentChats = chatResults.filter(Boolean).length;

  if (sentChats > 0) {
    const nextSnap: Record<string, { buy: number; sell: number }> = {};
    for (const q of quotes) {
      nextSnap[q.code] = { buy: q.buy_price, sell: q.sell_price };
    }
    await updateSettings(
      db,
      {
        precious_telegram_last_sent_at: new Date(nowMs).toISOString(),
        precious_telegram_last_snapshot: JSON.stringify(nextSnap),
      },
      env ?? ({} as Env),
    );
  }

  return { sent: sentChats > 0, chats: sentChats };
}


export async function getPreciousHoldingByTransactionId(
  db: D1Database,
  txId: number,
): Promise<PreciousHoldingRecord | null> {
  await ensurePreciousDefaults(db);
  const row = await db
    .prepare('SELECT * FROM precious_holdings WHERE linked_transaction_id = ? LIMIT 1')
    .bind(txId)
    .first<Record<string, unknown>>();
  return row ? mapHoldingRow(row) : null;
}

export async function convertTransactionToPreciousHolding(
  db: D1Database,
  input: {
    transactionId: number;
    asset_type: 'gold' | 'silver' | 'fx';
    quote_code: string;
    brand_name: string;
    unit: string;
    quantity?: number;
    unit_price?: number;
    note?: string | null;
    exclude_from_report?: boolean;
  },
): Promise<{ holding: PreciousHoldingRecord; transaction_excluded: boolean }> {
  await ensurePreciousDefaults(db);
  const tx = await db
    .prepare('SELECT id, amount, transaction_type, transaction_date, description FROM transactions WHERE id = ?')
    .bind(input.transactionId)
    .first<{ id: number; amount: number; transaction_type: string; transaction_date: string; description: string | null }>();
  if (!tx) throw new Error('Không tìm thấy giao dịch ngân hàng');

  const existing = await getPreciousHoldingByTransactionId(db, tx.id);
  if (existing) {
    throw new Error(`Giao dịch #${tx.id} đã được liên kết sang ${existing.brand_name}`);
  }

  const txAmount = Number(tx.amount || 0);
  if (txAmount <= 0) throw new Error('Số tiền giao dịch phải lớn hơn 0');

  let qty = Number(input.quantity || 0);
  let unitPrice = Number(input.unit_price || 0);

  if (qty > 0 && unitPrice <= 0) {
    unitPrice = Math.round(txAmount / qty);
  } else if (unitPrice > 0 && qty <= 0) {
    qty = Math.round((txAmount / unitPrice) * 10000) / 10000;
  }

  if (!Number.isFinite(qty) || qty <= 0) throw new Error('Vui lòng nhập số lượng hoặc đơn giá hợp lệ');
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) throw new Error('Đơn giá phải lớn hơn 0');

  const action: PreciousTradeAction = tx.transaction_type === 'credit' ? 'sell' : 'buy';
  const tradeDate = /^\d{4}-\d{2}-\d{2}/.test(String(tx.transaction_date || ''))
    ? String(tx.transaction_date).slice(0, 10)
    : new Date().toISOString().slice(0, 10);

  const noteText =
    input.note !== undefined && input.note !== null && String(input.note).trim()
      ? String(input.note).trim()
      : `Liên kết GD #${tx.id}${tx.description ? `: ${tx.description.slice(0, 140)}` : ''}`;

  const holding = await createPreciousHolding(db, {
    asset_type: input.asset_type,
    action,
    quote_code: input.quote_code,
    brand_name: input.brand_name,
    quantity: qty,
    unit: input.unit,
    unit_price: unitPrice,
    trade_date: tradeDate,
    note: noteText,
    linked_transaction_id: tx.id,
  });

  let excluded = false;
  if (input.exclude_from_report) {
    await db.prepare('UPDATE transactions SET exclude_from_report = 1 WHERE id = ?').bind(tx.id).run();
    excluded = true;
  }

  return { holding, transaction_excluded: excluded };
}


export async function importPreciousHoldingsCsv(
  db: D1Database,
  csvText: string,
): Promise<{ imported: number; skipped: number; errors: string[] }> {
  await ensurePreciousDefaults(db);
  const { normalizedHeaders, rows } = parseCsvTable(csvText);
  if (normalizedHeaders.length === 0 || rows.length === 0) {
    throw new Error('File CSV trống hoặc không có dòng dữ liệu hợp lệ');
  }

  const colIdx = (...candidates: string[]): number =>
    normalizedHeaders.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));

  const idxDate = colIdx('ngay', 'trade date', 'date');
  const idxType = colIdx('loai', 'asset type');
  const idxAction = colIdx('hanh dong', 'action');
  const idxBrand = colIdx('thuong hieu', 'san pham', 'brand');
  const idxQty = colIdx('so luong', 'quantity');
  const idxUnit = colIdx('don vi', 'unit');
  const idxPrice = colIdx('don gia', 'ty gia', 'unit price', 'price');
  const idxNote = colIdx('ghi chu', 'note');

  if (idxBrand < 0 || idxQty < 0 || idxPrice < 0) {
    throw new Error('Thiếu cột Thương hiệu, Số lượng hoặc Đơn giá trong file CSV');
  }

  const { results: quoteRows } = await db
    .prepare('SELECT code, asset_type, name, unit FROM precious_quotes')
    .all<{ code: string; asset_type: string; name: string; unit: string }>();

  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];
  const nowIso = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [];

  const normText = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  for (let i = 0; i < Math.min(rows.length, 500); i += 1) {
    const r = rows[i];
    const brand = (r[idxBrand] || '').trim();
    const qty = parseCsvNumber(r[idxQty]);
    const price = parseCsvNumber(r[idxPrice]);
    if (!brand || !Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) {
      skipped += 1;
      continue;
    }

    const rawType = idxType >= 0 ? (r[idxType] || '').toLowerCase() : '';
    const assetType: 'gold' | 'silver' | 'fx' =
      rawType.includes('bac') || rawType.includes('bạc') || rawType.includes('silver')
        ? 'silver'
        : rawType.includes('ngoai') || rawType.includes('ngoại') || rawType.includes('fx')
          ? 'fx'
          : 'gold';

    const rawAction = idxAction >= 0 ? (r[idxAction] || '').toLowerCase() : '';
    const action: PreciousTradeAction = rawAction.includes('ban') || rawAction.includes('bán') || rawAction.includes('sell') ? 'sell' : 'buy';

    const normBrand = normText(brand);
    const matchedQuote =
      quoteRows.find(
        (q) => q.name.toLowerCase() === brand.toLowerCase() || q.code.toLowerCase() === brand.toLowerCase(),
      ) ||
      quoteRows.find((q) => {
        if (q.asset_type !== assetType) return false;
        const nq = normText(q.name);
        return nq === normBrand || nq.includes(normBrand) || normBrand.includes(nq);
      });
    const quoteCode = matchedQuote?.code || `MANUAL:${assetType.toUpperCase()}`;
    const rawUnit = idxUnit >= 0 ? (r[idxUnit] || '').trim() : '';
    const normUnit = rawUnit.toLowerCase() === 'chi' || rawUnit.toLowerCase() === 'chỉ'
      ? 'chỉ'
      : rawUnit.toLowerCase() === 'luong' || rawUnit.toLowerCase() === 'lượng'
        ? 'lượng'
        : rawUnit.toLowerCase() === 'kg' || rawUnit.toLowerCase() === 'kilo'
          ? 'kg'
          : rawUnit;
    const unit = normUnit || matchedQuote?.unit || (assetType === 'silver' ? 'lượng' : assetType === 'fx' ? 'VND' : 'chỉ');
    const tradeDate = idxDate >= 0 && /^\d{4}-\d{2}-\d{2}$/.test((r[idxDate] || '').trim())
      ? (r[idxDate] || '').trim()
      : nowIso.slice(0, 10);
    const unitPrice = Math.round(price);
    const totalAmount = Math.round(qty * unitPrice);
    const noteVal = idxNote >= 0 && r[idxNote] ? String(r[idxNote]).trim().slice(0, 300) : null;

    stmts.push(
      db
        .prepare(
          `INSERT INTO precious_holdings (
            asset_type, action, quote_code, brand_name, quantity, unit, unit_price, total_amount, trade_date, note, image_data_url, is_hidden, linked_transaction_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?)`,
        )
        .bind(assetType, action, quoteCode, brand, qty, unit, unitPrice, totalAmount, tradeDate, noteVal, nowIso, nowIso),
    );
    imported += 1;
  }

  for (let i = 0; i < stmts.length; i += 50) {
    await db.batch(stmts.slice(i, i + 50));
  }

  return { imported, skipped, errors };
}
