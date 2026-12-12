import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MOBILE_QUICK_NAV,
  MAX_MOBILE_QUICK_NAV_ITEMS,
  moveMobileQuickNavItem,
  normalizeMobileQuickNav,
  resolveMobileQuickNavLabel,
} from '../src/shared/mobile-quick-nav';

describe('mobile-quick-nav', () => {
  it('falls back to default items when input is invalid or empty', () => {
    expect(normalizeMobileQuickNav(null)).toEqual(DEFAULT_MOBILE_QUICK_NAV);
    expect(normalizeMobileQuickNav([])).toEqual(DEFAULT_MOBILE_QUICK_NAV);
  });

  it('deduplicates, strips invalid ids, caps at max items, and trims aliases', () => {
    const res = normalizeMobileQuickNav([
      { id: 'precious', alias: '  Vàng  ' },
      { id: 'finance', alias: 'Tài khoản rất dài vượt 14 ký tự' },
      { id: 'precious', alias: 'Trùng' },
      { id: 'nonexistent' },
      { id: 'dashboard' },
      { id: 'transactions' },
      { id: 'settings' },
      { id: 'mailbox' },
    ]);
    expect(res.length).toBe(MAX_MOBILE_QUICK_NAV_ITEMS);
    expect(res[0]).toEqual({ id: 'precious', alias: 'Vàng' });
    expect(res[1].alias?.length).toBeLessThanOrEqual(14);
    expect(resolveMobileQuickNavLabel(res[0])).toBe('Vàng');
    expect(resolveMobileQuickNavLabel({ id: 'transactions' })).toBe('Sổ GD');
  });

  it('moves items cleanly without mutating original array', () => {
    const moved = moveMobileQuickNavItem(DEFAULT_MOBILE_QUICK_NAV, 3, 0);
    expect(moved[0].id).toBe('billing');
    expect(moved[1].id).toBe('dashboard');
  });
});
