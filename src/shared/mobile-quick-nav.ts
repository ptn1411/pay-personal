export type MobileQuickNavTabId =
  | 'dashboard'
  | 'transactions'
  | 'finance'
  | 'precious'
  | 'orders'
  | 'vietqr'
  | 'qrdisplay'
  | 'billing'
  | 'voice'
  | 'inbound'
  | 'parser'
  | 'mailbox'
  | 'webhooks'
  | 'mcp'
  | 'settings';

export interface MobileQuickNavItem {
  id: MobileQuickNavTabId;
  alias?: string;
}

export interface MobileQuickNavOption {
  id: MobileQuickNavTabId;
  fullLabel: string;
  defaultAlias: string;
}

export const MAX_MOBILE_QUICK_NAV_ITEMS = 5;
export const MAX_MOBILE_QUICK_NAV_ALIAS_LEN = 14;

export const MOBILE_QUICK_NAV_OPTIONS: readonly MobileQuickNavOption[] = [
  { id: 'dashboard', fullLabel: 'Tổng quan', defaultAlias: 'Tổng quan' },
  { id: 'transactions', fullLabel: 'Lịch sử giao dịch', defaultAlias: 'Sổ GD' },
  { id: 'finance', fullLabel: 'Tài khoản, Thẻ & Vay nợ', defaultAlias: 'Tài chính' },
  { id: 'precious', fullLabel: 'Sổ Vàng & Bạc', defaultAlias: 'Vàng Bạc' },
  { id: 'orders', fullLabel: 'Link thu tiền', defaultAlias: 'Link thu' },
  { id: 'vietqr', fullLabel: 'Tạo mã QR', defaultAlias: 'VietQR' },
  { id: 'qrdisplay', fullLabel: 'QR tại quầy', defaultAlias: 'QR Quầy' },
  { id: 'billing', fullLabel: 'In hoá đơn', defaultAlias: 'Hoá đơn' },
  { id: 'voice', fullLabel: 'Loa đọc tiền về', defaultAlias: 'Loa đọc' },
  { id: 'inbound', fullLabel: 'Kết nối nhận tin', defaultAlias: 'Nhận tin' },
  { id: 'parser', fullLabel: 'Universal Parser', defaultAlias: 'Parser' },
  { id: 'mailbox', fullLabel: 'Hộp thư đến', defaultAlias: 'Hộp thư' },
  { id: 'webhooks', fullLabel: 'Webhook & API Mở', defaultAlias: 'Webhook' },
  { id: 'mcp', fullLabel: 'Trợ lý AI (MCP)', defaultAlias: 'Trợ lý AI' },
  { id: 'settings', fullLabel: 'Cài đặt cửa hàng', defaultAlias: 'Cài đặt' },
] as const;

const OPTION_MAP = new Map<MobileQuickNavTabId, MobileQuickNavOption>(
  MOBILE_QUICK_NAV_OPTIONS.map((o) => [o.id, o]),
);

export const DEFAULT_MOBILE_QUICK_NAV: MobileQuickNavItem[] = [
  { id: 'dashboard' },
  { id: 'transactions' },
  { id: 'qrdisplay' },
  { id: 'billing' },
];

export function sanitizeMobileQuickNavAlias(raw?: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_MOBILE_QUICK_NAV_ALIAS_LEN);
  return clean || undefined;
}

export function normalizeMobileQuickNav(raw?: unknown): MobileQuickNavItem[] {
  if (!Array.isArray(raw)) {
    return DEFAULT_MOBILE_QUICK_NAV.map((item) => ({ ...item }));
  }
  const seen = new Set<MobileQuickNavTabId>();
  const result: MobileQuickNavItem[] = [];
  for (const entry of raw) {
    if (result.length >= MAX_MOBILE_QUICK_NAV_ITEMS) break;
    const id = (
      typeof entry === 'string'
        ? entry.trim()
        : entry && typeof entry === 'object'
          ? String((entry as { id?: unknown }).id || '').trim()
          : ''
    ) as MobileQuickNavTabId;
    if (!OPTION_MAP.has(id) || seen.has(id)) continue;
    seen.add(id);
    const alias =
      entry && typeof entry === 'object'
        ? sanitizeMobileQuickNavAlias((entry as { alias?: unknown }).alias)
        : undefined;
    result.push(alias ? { id, alias } : { id });
  }
  return result.length > 0 ? result : DEFAULT_MOBILE_QUICK_NAV.map((item) => ({ ...item }));
}

export function resolveMobileQuickNavLabel(item: MobileQuickNavItem): string {
  const alias = sanitizeMobileQuickNavAlias(item.alias);
  if (alias) return alias;
  return OPTION_MAP.get(item.id)?.defaultAlias || item.id;
}

export function moveMobileQuickNavItem(
  items: readonly MobileQuickNavItem[],
  fromIndex: number,
  toIndex: number,
): MobileQuickNavItem[] {
  const next = [...items];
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
