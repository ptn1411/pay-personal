import { describe, expect, it } from 'vitest';
import {
  clampPreciousCronMinutes,
  computePreciousSummary,
  extractJsonByPath,
  shouldRunPreciousCron,
  isVnHourInWindow,
  shouldSendPreciousTelegramAlert,
  resolveTelegramQuoteCodes,
  reorderArray,
  normalizeViSearchText,
  splitTelegramHtmlMessage,
} from '../src/shared/precious-assets';
import { parseHtmlTableRows, parseVndCellPrice, parseSjcXmlRows } from '../src/worker/precious';
import type { PreciousHoldingRecord, PreciousQuoteRecord } from '../src/shared/types';

describe('precious assets helpers', () => {
  it('computes P&L and net quantity across buys and sells', () => {
    const quotes: PreciousQuoteRecord[] = [
      {
        code: 'GOLD:SJ9999',
        asset_type: 'gold',
        name: 'Vàng nhẫn SJC 9999',
        unit: 'chỉ',
        buy_price: 13_110_000,
        sell_price: 13_510_000,
        change_buy: 0,
        change_sell: 0,
        source_name: 'Vang.today',
        is_manual: false,
        updated_at: '2026-12-11T13:00:00.000Z',
      },
    ];

    const holdings: PreciousHoldingRecord[] = [
      {
        id: 1,
        asset_type: 'gold',
        action: 'buy',
        quote_code: 'GOLD:SJ9999',
        brand_name: 'Vàng nhẫn SJC 9999',
        quantity: 2,
        unit: 'chỉ',
        unit_price: 12_000_000,
        total_amount: 24_000_000,
        trade_date: '2026-11-01',
        note: null,
        created_at: '2026-11-01T00:00:00Z',
        updated_at: '2026-11-01T00:00:00Z',
      },
      {
        id: 2,
        asset_type: 'gold',
        action: 'buy',
        quote_code: 'GOLD:SJ9999',
        brand_name: 'Vàng nhẫn SJC 9999',
        quantity: 2,
        unit: 'chỉ',
        unit_price: 13_000_000,
        total_amount: 26_000_000,
        trade_date: '2026-11-15',
        note: null,
        created_at: '2026-11-15T00:00:00Z',
        updated_at: '2026-11-15T00:00:00Z',
      },
      {
        id: 3,
        asset_type: 'gold',
        action: 'sell',
        quote_code: 'GOLD:SJ9999',
        brand_name: 'Vàng nhẫn SJC 9999',
        quantity: 1,
        unit: 'chỉ',
        unit_price: 13_200_000,
        total_amount: 13_200_000,
        trade_date: '2026-12-01',
        note: null,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
    ];

    const summary = computePreciousSummary('gold', holdings, quotes);
    expect(summary.total_quantity).toBe(3);
    expect(summary.buy_count).toBe(2);
    expect(summary.sell_count).toBe(1);
    // Remaining cost = 50,000,000 * (3/4) = 37,500,000
    expect(summary.total_cost).toBe(37_500_000);
    // Current value = 3 * 13,110,000 = 39,330,000
    expect(summary.current_value).toBe(39_330_000);
    expect(summary.pnl_amount).toBe(1_830_000);
    expect(summary.pnl_pct).toBe(4.88);
  });

  it('evaluates cron schedule intervals properly', () => {
    expect(clampPreciousCronMinutes(undefined)).toBe(30);
    expect(clampPreciousCronMinutes(5000)).toBe(1440);
    expect(shouldRunPreciousCron(0, null, 1_700_000_000_000)).toBe(false);
    expect(shouldRunPreciousCron(15, '', 1_700_000_000_000)).toBe(true);

    const now = Date.parse('2026-12-11T12:30:00.000Z');
    expect(shouldRunPreciousCron(30, '2026-12-11T12:15:00.000Z', now)).toBe(false);
    expect(shouldRunPreciousCron(30, '2026-12-11T12:00:00.000Z', now)).toBe(true);
  });

  it('extracts nested JSON values by dot path', () => {
    const sample = { prices: { SJC: { buy: 131300000 } }, list: [{ val: 42 }] };
    expect(extractJsonByPath(sample, 'prices.SJC.buy')).toBe(131300000);
    expect(extractJsonByPath(sample, 'list.0.val')).toBe(42);
    expect(extractJsonByPath(sample, 'missing.path')).toBeUndefined();
  });

  it('checks VN time window and interval for Telegram price alerts', () => {
    expect(isVnHourInWindow(9, 8, 21)).toBe(true);
    expect(isVnHourInWindow(22, 8, 21)).toBe(false);
    expect(isVnHourInWindow(23, 22, 6)).toBe(true);
    expect(isVnHourInWindow(5, 22, 6)).toBe(true);
    expect(isVnHourInWindow(12, 22, 6)).toBe(false);

    // 2026-12-11T03:00:00Z == 10:00:00 VN (UTC+7)
    const vn10am = Date.parse('2026-12-11T03:00:00.000Z');
    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        startHour: 8,
        endHour: 21,
        intervalMinutes: 60,
        lastSentAtIso: '',
        nowMs: vn10am,
      }),
    ).toBe(true);

    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        startHour: 8,
        endHour: 21,
        intervalMinutes: 60,
        lastSentAtIso: '2026-12-11T02:30:00.000Z',
        nowMs: vn10am,
      }),
    ).toBe(false);

    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        startHour: 12,
        endHour: 21,
        intervalMinutes: 60,
        lastSentAtIso: '',
        nowMs: vn10am,
      }),
    ).toBe(false);
  });

  it('supports hourly, daily, weekly, and monthly Telegram alert schedules', () => {
    // 2026-12-11 is Friday (day 5 in VN). 2026-12-11T01:15:00Z == 08:15:00 VN
    const vnFri0815 = Date.parse('2026-12-11T01:15:00.000Z');

    // Hourly at :10 inside 8h-21h
    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        scheduleMode: 'hourly',
        startHour: 8,
        endHour: 21,
        minute: 15,
        lastSentAtIso: '',
        nowMs: vnFri0815,
      }),
    ).toBe(true);

    // Already sent in the same VN hour (08:11 VN)
    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        scheduleMode: 'hourly',
        startHour: 8,
        endHour: 21,
        minute: 15,
        lastSentAtIso: '2026-12-11T01:11:00.000Z',
        nowMs: vnFri0815,
      }),
    ).toBe(false);

    // Daily at 08:00
    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        scheduleMode: 'daily',
        hour: 8,
        minute: 15,
        lastSentAtIso: '2026-12-10T01:05:00.000Z',
        nowMs: vnFri0815,
      }),
    ).toBe(true);

    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        scheduleMode: 'daily',
        hour: 8,
        minute: 15,
        lastSentAtIso: '2026-12-11T01:05:00.000Z',
        nowMs: vnFri0815,
      }),
    ).toBe(false);

    // Weekly on Friday (5) at 08:00
    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        scheduleMode: 'weekly',
        weekday: 5,
        hour: 8,
        minute: 15,
        lastSentAtIso: '',
        nowMs: vnFri0815,
      }),
    ).toBe(true);

    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        scheduleMode: 'weekly',
        weekday: 1,
        hour: 8,
        minute: 15,
        lastSentAtIso: '',
        nowMs: vnFri0815,
      }),
    ).toBe(false);

    // Monthly on day 11 at 08:00
    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        scheduleMode: 'monthly',
        monthday: 11,
        hour: 8,
        minute: 15,
        lastSentAtIso: '',
        nowMs: vnFri0815,
      }),
    ).toBe(true);

    expect(
      shouldSendPreciousTelegramAlert({
        enabled: true,
        scheduleMode: 'monthly',
        monthday: 15,
        hour: 8,
        minute: 15,
        lastSentAtIso: '',
        nowMs: vnFri0815,
      }),
    ).toBe(false);
  });

  it('excludes hidden holdings from portfolio summary calculations', () => {
    const quotes: PreciousQuoteRecord[] = [
      {
        code: 'GOLD:SJ9999',
        asset_type: 'gold',
        name: 'Vàng nhẫn SJC 9999',
        unit: 'chỉ',
        buy_price: 13_000_000,
        sell_price: 13_500_000,
        change_buy: 0,
        change_sell: 0,
        source_name: 'Vang.today',
        is_manual: false,
        updated_at: '2026-12-11T13:00:00.000Z',
      },
    ];
    const holdings: PreciousHoldingRecord[] = [
      {
        id: 1,
        asset_type: 'gold',
        action: 'buy',
        quote_code: 'GOLD:SJ9999',
        brand_name: 'Vàng nhẫn SJC 9999',
        quantity: 2,
        unit: 'chỉ',
        unit_price: 12_000_000,
        total_amount: 24_000_000,
        trade_date: '2026-11-01',
        note: null,
        is_hidden: false,
        created_at: '2026-11-01T00:00:00Z',
        updated_at: '2026-11-01T00:00:00Z',
      },
      {
        id: 2,
        asset_type: 'gold',
        action: 'buy',
        quote_code: 'GOLD:SJ9999',
        brand_name: 'Vàng nhẫn SJC 9999',
        quantity: 5,
        unit: 'chỉ',
        unit_price: 12_000_000,
        total_amount: 60_000_000,
        trade_date: '2026-11-02',
        note: null,
        is_hidden: true,
        created_at: '2026-11-02T00:00:00Z',
        updated_at: '2026-11-02T00:00:00Z',
      },
    ];
    const summary = computePreciousSummary('gold', holdings, quotes);
    expect(summary.total_quantity).toBe(2);
    expect(summary.total_cost).toBe(24_000_000);
    expect(summary.current_value).toBe(26_000_000);
  });

  it('parses HTML gold price tables and VND cell strings cleanly', () => {
    const html = `
      <table>
        <tr><th>Loại vàng</th><th>Mua vào</th><th>Bán ra</th></tr>
        <tr><td>Nhẫn tròn Phú Quý 999.9</td><td>13,130,000</td><td>13,480,000</td></tr>
        <tr><td>Vàng Huy Thanh 24k</td><td>13.100.000 VNĐ</td><td>13.500.000 VNĐ</td></tr>
      </table>
    `;
    const rows = parseHtmlTableRows(html);
    expect(rows).toHaveLength(3);
    expect(rows[1][0]).toBe('Nhẫn tròn Phú Quý 999.9');
    expect(parseVndCellPrice(rows[1][1])).toBe(13_130_000);
    expect(parseVndCellPrice(rows[2][2])).toBe(13_500_000);
    expect(parseVndCellPrice('-')).toBe(0);
  });

  it('resolves custom Telegram quote codes preserving order and falling back when empty', () => {
    const available = new Set([
      'GOLD:SJL1L10',
      'GOLD:SJ9999',
      'GOLD:BT9999NTT',
      'SILVER:PQ_LUONG',
      'FX:USD',
      'WORLD:XAUUSD',
    ]);
    const holdings = ['SILVER:PQ_LUONG'];

    // Custom list preserves exact order, deduplicates, and filters unavailable codes
    expect(
      resolveTelegramQuoteCodes(
        ['FX:USD', 'SILVER:PQ_LUONG', 'MISSING:CODE', 'FX:USD', 'GOLD:SJ9999'],
        holdings,
        available,
      ),
    ).toEqual(['FX:USD', 'SILVER:PQ_LUONG', 'GOLD:SJ9999']);

    // Empty custom list falls back to holdings + priority codes
    const fallback = resolveTelegramQuoteCodes([], holdings, available);
    expect(fallback[0]).toBe('SILVER:PQ_LUONG');
    expect(fallback).toContain('GOLD:SJL1L10');
    expect(fallback).toContain('FX:USD');
  });

  it('reorders items cleanly for drag-and-drop and button moves', () => {
    expect(reorderArray(['a', 'b', 'c', 'd'], 3, 1)).toEqual(['a', 'd', 'b', 'c']);
    expect(reorderArray(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(reorderArray(['a', 'b'], -1, 1)).toEqual(['a', 'b']);
  });

  it('parses SJC XML tygiavang rows and converts to VND/chi', () => {
    const xml = `
      <root><ratelist>
        <city name="Hồ Chí Minh">
          <item buy="131.300" sell="134.320" type="Vàng SJC 5 chỉ"/>
          <item buy="130.800" sell="133.900" type="Nữ trang 99,99%"/>
        </city>
      </ratelist></root>
    `;
    const rows = parseSjcXmlRows(xml, '2026-12-11T10:00:00.000Z');
    expect(rows).toHaveLength(2);
    expect(rows[0].code).toBe('GOLD:SJC_5C');
    expect(rows[0].buy_price).toBe(13_130_000);
    expect(rows[0].sell_price).toBe(13_432_000);
    expect(rows[1].code).toBe('GOLD:SJC_NT9999');
  });

  it('normalizes Vietnamese search text and splits oversized Telegram messages', () => {
    expect(normalizeViSearchText('Vàng Nhẫn Đẹp 9999')).toBe('vang nhan dep 9999');
    const lines = Array.from({ length: 10 }, (_, i) => `Line ${i}: ${'x'.repeat(20)}`);
    const chunks = splitTelegramHtmlMessage(lines, 90);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((c) => c.length <= 90)).toBe(true);
  });
});
