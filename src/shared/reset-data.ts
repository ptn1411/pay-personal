export type ResetScopeId =
  | 'transactions'
  | 'inbound_events'
  | 'webhook_deliveries'
  | 'debts'
  | 'debt_payments'
  | 'credit_card_installments'
  | 'payment_links'
  | 'precious_holdings'
  | 'transaction_tags'
  | 'precious_quotes'
  | 'bank_accounts';

export interface ResetScopeDefinition {
  id: ResetScopeId;
  group: 'required' | 'optional';
  defaultChecked: boolean;
  label: string;
  description: string;
  requires: readonly ResetScopeId[];
  autoSequenceTables: readonly string[];
}

export const RESET_SCOPE_DEFINITIONS: readonly ResetScopeDefinition[] = [
  {
    id: 'transactions',
    group: 'required',
    defaultChecked: true,
    label: 'Giao dịch thu/chi chính',
    description: 'Xoá toàn bộ sổ giao dịch, liên kết nhãn và đặt lại bộ đếm thống kê về 0.',
    requires: ['webhook_deliveries', 'inbound_events'],
    autoSequenceTables: ['transactions'],
  },
  {
    id: 'inbound_events',
    group: 'required',
    defaultChecked: true,
    label: 'Nhật ký tin nhắn / Webhook thô nhận vào',
    description: 'Xoá log SMS/Email/Webhook cũ để hệ thống nhận lại giao dịch từ đầu không bị dính lịch sử.',
    requires: [],
    autoSequenceTables: ['inbound_events'],
  },
  {
    id: 'webhook_deliveries',
    group: 'required',
    defaultChecked: true,
    label: 'Lịch sử bắn Webhook ra ngoài',
    description: 'Xoá log giao hàng webhook gắn với các giao dịch cũ (liên kết khoá ngoại với Giao dịch).',
    requires: [],
    autoSequenceTables: ['webhook_deliveries'],
  },
  {
    id: 'debts',
    group: 'optional',
    defaultChecked: false,
    label: 'Sổ Cho vay / Đi vay',
    description: 'Xoá toàn bộ các khoản cho vay và đi vay (tự động chọn kèm Lịch sử trả/thu nợ).',
    requires: ['debt_payments'],
    autoSequenceTables: ['debts'],
  },
  {
    id: 'debt_payments',
    group: 'optional',
    defaultChecked: false,
    label: 'Lịch sử trả / thu nợ',
    description: 'Xoá lịch sử các đợt thanh toán nợ.',
    requires: [],
    autoSequenceTables: ['debt_payments'],
  },
  {
    id: 'credit_card_installments',
    group: 'optional',
    defaultChecked: false,
    label: 'Kế hoạch trả góp thẻ tín dụng',
    description: 'Xoá toàn bộ các khoản trả góp đang theo dõi theo kỳ.',
    requires: [],
    autoSequenceTables: ['credit_card_installments'],
  },
  {
    id: 'payment_links',
    group: 'optional',
    defaultChecked: false,
    label: 'Link thanh toán / Hoá đơn QR',
    description: 'Xoá các link thanh toán và trạng thái đơn đã tạo.',
    requires: [],
    autoSequenceTables: ['payment_links'],
  },
  {
    id: 'precious_holdings',
    group: 'optional',
    defaultChecked: false,
    label: 'Sổ mua/bán Vàng, Bạc & Ngoại tệ',
    description: 'Xoá toàn bộ lịch sử tích luỹ vàng, bạc, ngoại tệ đã ghi.',
    requires: [],
    autoSequenceTables: ['precious_holdings'],
  },
  {
    id: 'transaction_tags',
    group: 'optional',
    defaultChecked: false,
    label: 'Danh sách Nhãn / Thẻ phân loại',
    description: 'Xoá toàn bộ các nhãn tự tạo (nếu giữ lại có thể gắn tiếp cho giao dịch mới).',
    requires: [],
    autoSequenceTables: ['transaction_tags'],
  },
  {
    id: 'precious_quotes',
    group: 'optional',
    defaultChecked: false,
    label: 'Bảng giá Vàng, Bạc thị trường',
    description: 'Xoá cache bảng giá hiện tại (sau đó bấm Cập nhật giá ngay để tải lại).',
    requires: [],
    autoSequenceTables: [],
  },
  {
    id: 'bank_accounts',
    group: 'optional',
    defaultChecked: false,
    label: 'Tài khoản ngân hàng & Thẻ tín dụng',
    description: 'Xoá danh sách tài khoản/thẻ đã khai báo (tự động chọn kèm Kế hoạch trả góp thẻ).',
    requires: ['credit_card_installments'],
    autoSequenceTables: ['bank_accounts'],
  },
];

const SCOPE_MAP = new Map<ResetScopeId, ResetScopeDefinition>(
  RESET_SCOPE_DEFINITIONS.map((d) => [d.id, d]),
);

export function getDefaultResetScopes(): ResetScopeId[] {
  return RESET_SCOPE_DEFINITIONS.filter((d) => d.defaultChecked).map((d) => d.id);
}

function isValidResetScopeId(id: string): id is ResetScopeId {
  return SCOPE_MAP.has(id as ResetScopeId);
}

/** Expands a list of selected scopes to include all required linked scopes. */
export function resolveResetScopesWithDependencies(scopes: readonly string[]): ResetScopeId[] {
  const result = new Set<ResetScopeId>();
  const queue: ResetScopeId[] = [];
  for (const s of scopes) {
    if (isValidResetScopeId(s) && !result.has(s)) {
      result.add(s);
      queue.push(s);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const def = SCOPE_MAP.get(cur);
    if (!def) continue;
    for (const dep of def.requires) {
      if (!result.has(dep)) {
        result.add(dep);
        queue.push(dep);
      }
    }
  }
  return RESET_SCOPE_DEFINITIONS.filter((d) => result.has(d.id)).map((d) => d.id);
}

/**
 * Toggles a single scope in UI:
 * - Checking a scope automatically checks all its linked dependencies (`requires`).
 * - Unchecking a scope automatically unchecks any selected parent that requires it.
 */
export function toggleResetScope(
  current: readonly ResetScopeId[],
  targetId: ResetScopeId,
  checked: boolean,
): ResetScopeId[] {
  if (checked) {
    return resolveResetScopesWithDependencies([...current, targetId]);
  }
  const next = new Set<ResetScopeId>(current);
  next.delete(targetId);
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of Array.from(next)) {
      const def = SCOPE_MAP.get(id);
      if (!def) continue;
      if (def.requires.some((dep) => !next.has(dep))) {
        next.delete(id);
        changed = true;
      }
    }
  }
  return RESET_SCOPE_DEFINITIONS.filter((d) => next.has(d.id)).map((d) => d.id);
}
