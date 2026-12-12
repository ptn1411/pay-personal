import { describe, expect, it } from 'vitest';
import {
  DASHBOARD_WIDGET_DEFINITIONS,
  DEFAULT_DASHBOARD_LAYOUT,
  moveDashboardWidget,
  normalizeDashboardLayout,
  toggleDashboardWidgetHidden,
} from '../src/shared/dashboard-layout';

describe('dashboard-layout', () => {
  it('returns default order and empty hidden when input is invalid', () => {
    expect(normalizeDashboardLayout(null)).toEqual(DEFAULT_DASHBOARD_LAYOUT);
    expect(normalizeDashboardLayout({})).toEqual(DEFAULT_DASHBOARD_LAYOUT);
  });

  it('preserves valid custom order, deduplicates, and appends missing widgets', () => {
    const normalized = normalizeDashboardLayout({
      order: ['precious', 'recent_tx', 'precious', 'unknown_widget'],
      hidden: ['cashflow_7d', 'invalid', 'cashflow_7d'],
    });
    expect(normalized.order.slice(0, 2)).toEqual(['precious', 'recent_tx']);
    expect(normalized.order.length).toBe(DASHBOARD_WIDGET_DEFINITIONS.length);
    expect(normalized.hidden).toEqual(['cashflow_7d']);
  });

  it('moves widgets cleanly and toggles hidden status', () => {
    const moved = moveDashboardWidget(DEFAULT_DASHBOARD_LAYOUT.order, 4, 0);
    expect(moved[0]).toBe('precious');
    expect(moved[1]).toBe('metrics');

    const h1 = toggleDashboardWidgetHidden([], 'pie_breakdown');
    expect(h1).toEqual(['pie_breakdown']);
    const h2 = toggleDashboardWidgetHidden(h1, 'pie_breakdown');
    expect(h2).toEqual([]);
  });
});
