import React from 'react';
import type { CashFlowCategorySlice, CashFlowSeriesPoint } from '../../shared/finance-types';
import { formatCurrencyAmount, type FinanceLocale } from '../../shared/finance-types';

export function IncomeExpenseBarChart({
  series,
  currency = 'VND',
  locale = 'vi',
}: {
  series: CashFlowSeriesPoint[];
  currency?: string;
  locale?: FinanceLocale;
}) {
  if (series.length === 0) {
    return (
      <div className="empty-state" style={{ padding: '26px 16px' }}>
        <p style={{ margin: 0, color: 'var(--ink-muted)', fontSize: '13px' }}>
          {locale === 'en'
            ? 'No income or expense activity in this period yet.'
            : 'Chưa có dữ liệu thu hoặc chi trong khoảng thời gian này.'}
        </p>
      </div>
    );
  }

  const maxVal = Math.max(1000, ...series.flatMap((s) => [s.income, s.expense]));
  const items = series.slice(-14);
  const w = 640;
  const h = 210;
  const padL = 14;
  const padR = 14;
  const padTop = 18;
  const padBot = 30;
  const plotW = w - padL - padR;
  const plotH = h - padTop - padBot;
  const step = plotW / items.length;
  const barW = Math.max(6, Math.min(18, step * 0.34));

  return (
    <div className="pf-chart-wrap">
      <svg viewBox={`0 0 ${w} ${h}`} className="pf-svg-chart" role="img" aria-label="Biểu đồ thu nhập và chi tiêu">
        {[0.25, 0.5, 0.75, 1].map((frac) => {
          const y = padTop + plotH * (1 - frac);
          return (
            <line
              key={frac}
              x1={padL}
              y1={y}
              x2={w - padR}
              y2={y}
              stroke="var(--border-subtle)"
              strokeDasharray="3 4"
            />
          );
        })}
        {items.map((pt, idx) => {
          const cx = padL + idx * step + step / 2;
          const incH = Math.max(pt.income > 0 ? 3 : 0, (pt.income / maxVal) * plotH);
          const expH = Math.max(pt.expense > 0 ? 3 : 0, (pt.expense / maxVal) * plotH);
          return (
            <g key={pt.bucket}>
              <rect
                x={cx - barW - 1.5}
                y={padTop + plotH - incH}
                width={barW}
                height={incH}
                rx={3}
                fill="var(--emerald)"
              >
                <title>{`${pt.label} · Thu: ${formatCurrencyAmount(pt.income, currency, locale)}`}</title>
              </rect>
              <rect
                x={cx + 1.5}
                y={padTop + plotH - expH}
                width={barW}
                height={expH}
                rx={3}
                fill="#dc2626"
              >
                <title>{`${pt.label} · Chi: ${formatCurrencyAmount(pt.expense, currency, locale)}`}</title>
              </rect>
              {(items.length <= 8 || idx % 2 === 0 || idx === items.length - 1) && (
                <text
                  x={cx}
                  y={h - 10}
                  textAnchor="middle"
                  fontSize="11"
                  fill="var(--ink-muted)"
                >
                  {pt.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div className="pf-chart-legend">
        <span>
          <i style={{ background: 'var(--emerald)' }} />
          {locale === 'en' ? 'Income' : 'Thu nhập'}
        </span>
        <span>
          <i style={{ background: '#dc2626' }} />
          {locale === 'en' ? 'Expense' : 'Chi tiêu'}
        </span>
      </div>
    </div>
  );
}

export function CategoryDonutChart({
  slices,
  currency = 'VND',
  locale = 'vi',
}: {
  slices: CashFlowCategorySlice[];
  currency?: string;
  locale?: FinanceLocale;
}) {
  const total = slices.reduce((s, x) => s + x.amount, 0);
  if (slices.length === 0 || total <= 0) {
    return (
      <div className="empty-state" style={{ padding: '26px 16px' }}>
        <p style={{ margin: 0, color: 'var(--ink-muted)', fontSize: '13px' }}>
          {locale === 'en' ? 'No categorized expenses yet.' : 'Chưa có khoản chi nào để phân bổ theo danh mục.'}
        </p>
      </div>
    );
  }

  const r = 52;
  const cx = 70;
  const cy = 70;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  return (
    <div className="pf-donut-layout">
      <svg viewBox="0 0 140 140" width="140" height="140" role="img" aria-label="Phân bổ chi tiêu theo danh mục">
        <circle cx={cx} cy={cy} r={r} fill="none" stroke="var(--bg-well)" strokeWidth="20" />
        {slices.slice(0, 7).map((slice) => {
          const frac = slice.amount / total;
          const dash = Math.max(2, frac * circ);
          const el = (
            <circle
              key={slice.category_id || slice.category_name}
              cx={cx}
              cy={cy}
              r={r}
              fill="none"
              stroke={slice.color}
              strokeWidth="20"
              strokeDasharray={`${dash} ${circ}`}
              strokeDashoffset={-offset}
              transform={`rotate(-90 ${cx} ${cy})`}
            />
          );
          offset += dash;
          return el;
        })}
        <text x={cx} y={cy - 2} textAnchor="middle" fontSize="11" fill="var(--ink-muted)">
          {locale === 'en' ? 'Total' : 'Tổng chi'}
        </text>
        <text x={cx} y={cy + 14} textAnchor="middle" fontSize="12.5" fontWeight="700" fill="var(--ink-primary)">
          {new Intl.NumberFormat('vi-VN', { notation: 'compact', maximumFractionDigits: 1 }).format(total)}
        </text>
      </svg>

      <div className="pf-donut-legend">
        {slices.slice(0, 6).map((s) => (
          <div key={s.category_id || s.category_name} className="pf-donut-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <span className="pf-legend-dot" style={{ background: s.color }} />
              <span style={{ fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {s.category_name}
              </span>
            </div>
            <div className="mono" style={{ fontSize: '12.5px', fontWeight: 600, whiteSpace: 'nowrap' }}>
              {formatCurrencyAmount(s.amount, currency, locale)}{' '}
              <span style={{ color: 'var(--ink-muted)', fontWeight: 400 }}>({s.percentage}%)</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function FinanceLoadingSkeleton() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} aria-busy="true">
      <div className="pf-kpi-strip">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="flat-well">
            <div className="skeleton" style={{ width: '55%', height: 14 }} />
            <div className="skeleton" style={{ width: '80%', height: 26, marginTop: 10 }} />
          </div>
        ))}
      </div>
      <div className="panel" style={{ padding: 20 }}>
        <div className="skeleton" style={{ width: '40%', height: 18 }} />
        <div className="skeleton" style={{ width: '100%', height: 180, marginTop: 14 }} />
      </div>
    </div>
  );
}
