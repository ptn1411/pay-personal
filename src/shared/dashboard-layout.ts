export type DashboardWidgetId =
  | 'metrics'
  | 'accounts'
  | 'cashflow_7d'
  | 'pie_breakdown'
  | 'precious'
  | 'recent_tx';

export interface DashboardWidgetDefinition {
  id: DashboardWidgetId;
  label: string;
  description: string;
}

export interface DashboardLayoutConfig {
  order: DashboardWidgetId[];
  hidden: DashboardWidgetId[];
}

export const DASHBOARD_WIDGET_DEFINITIONS: readonly DashboardWidgetDefinition[] = [
  {
    id: 'metrics',
    label: 'Tổng hợp thu chi hôm nay',
    description: 'Các thẻ chỉ số tiền vào, tiền ra, dòng tiền ròng và số giao dịch trong ngày.',
  },
  {
    id: 'accounts',
    label: 'Số dư theo tài khoản ngân hàng',
    description: 'Thẻ tóm tắt số dư và biến động từng tài khoản ngân hàng đang theo dõi.',
  },
  {
    id: 'cashflow_7d',
    label: 'Biểu đồ thu chi 7 ngày qua',
    description: 'Biểu đồ cột so sánh thu – chi từng ngày trong tuần gần nhất.',
  },
  {
    id: 'pie_breakdown',
    label: 'Biểu đồ cơ cấu thu chi (Pie / Donut)',
    description: 'Phân bổ thu/chi theo thẻ phân loại, ngân hàng hoặc tỉ lệ thu vs chi.',
  },
  {
    id: 'precious',
    label: 'Sổ Vàng, Bạc & Ngoại tệ',
    description: 'Tóm tắt tài sản tích luỹ, lời/lỗ và các mã giá đã ghim theo dõi nhanh.',
  },
  {
    id: 'recent_tx',
    label: 'Giao dịch gần đây',
    description: 'Danh sách các giao dịch tiền vào / tiền ra mới nhất trong sổ.',
  },
] as const;

const VALID_WIDGET_IDS = new Set<DashboardWidgetId>(DASHBOARD_WIDGET_DEFINITIONS.map((d) => d.id));

export const DEFAULT_DASHBOARD_LAYOUT: DashboardLayoutConfig = {
  order: DASHBOARD_WIDGET_DEFINITIONS.map((d) => d.id),
  hidden: [],
};

export function normalizeDashboardLayout(raw?: unknown): DashboardLayoutConfig {
  const defaultOrder = DASHBOARD_WIDGET_DEFINITIONS.map((d) => d.id);
  if (!raw || typeof raw !== 'object') {
    return { order: [...defaultOrder], hidden: [] };
  }
  const obj = raw as { order?: unknown; hidden?: unknown };
  const rawOrder = Array.isArray(obj.order) ? obj.order : [];
  const rawHidden = Array.isArray(obj.hidden) ? obj.hidden : [];

  const seenOrder = new Set<DashboardWidgetId>();
  const order: DashboardWidgetId[] = [];
  for (const item of rawOrder) {
    const id = String(item || '').trim() as DashboardWidgetId;
    if (VALID_WIDGET_IDS.has(id) && !seenOrder.has(id)) {
      seenOrder.add(id);
      order.push(id);
    }
  }
  for (const id of defaultOrder) {
    if (!seenOrder.has(id)) {
      order.push(id);
    }
  }

  const seenHidden = new Set<DashboardWidgetId>();
  const hidden: DashboardWidgetId[] = [];
  for (const item of rawHidden) {
    const id = String(item || '').trim() as DashboardWidgetId;
    if (VALID_WIDGET_IDS.has(id) && !seenHidden.has(id)) {
      seenHidden.add(id);
      hidden.push(id);
    }
  }

  return { order, hidden };
}

export function moveDashboardWidget(
  order: readonly DashboardWidgetId[],
  fromIndex: number,
  toIndex: number,
): DashboardWidgetId[] {
  const next = [...order];
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= next.length ||
    toIndex >= next.length ||
    fromIndex === toIndex
  ) {
    return next;
  }
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export function toggleDashboardWidgetHidden(
  hidden: readonly DashboardWidgetId[],
  id: DashboardWidgetId,
): DashboardWidgetId[] {
  const set = new Set<DashboardWidgetId>(hidden);
  if (set.has(id)) set.delete(id);
  else set.add(id);
  return Array.from(set);
}
