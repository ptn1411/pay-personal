import type {
  AssetRecord,
  BillRecord,
  BudgetRecord,
  CashFlowAnalyticsReport,
  DebtPaymentRecord,
  DebtPayoffPlan,
  DebtRecord,
  FamilyGroupRecord,
  FinanceAccountType,
  FinanceAssistantReply,
  FinanceBillKind,
  FinanceCategoryKind,
  FinanceCategoryRecord,
  FinanceDashboardSummary,
  FinanceDebtDirection,
  FinanceDebtKind,
  FinanceGoalKind,
  FinanceLocale,
  FinanceNotificationRecord,
  FinancePeriod,
  FinancePlanCapability,
  FinancePlanTier,
  FinanceRecurringFrequency,
  FinanceRuleRecord,
  FinanceTransactionRecord,
  FinanceTxType,
  FinanceUserProfile,
  FinancialAccountRecord,
  NotificationPrefs,
  RecurringTransactionRecord,
  SavingsGoalRecord,
} from '../shared/finance-types';
import { UnauthorizedError } from './api';

let financeToken: string | null = null;
try {
  if (typeof window !== 'undefined') {
    window.localStorage.removeItem('pf_token');
  }
} catch {
  // ignore storage errors
}

export function setFinanceAuthToken(token: string | null) {
  financeToken = token;
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem('pf_token');
    }
  } catch {
    // ignore storage errors
  }
}

export function getFinanceAuthToken(): string | null {
  return financeToken;
}

async function pfRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string>) || {}),
  };
  if (financeToken) {
    headers.Authorization = `Bearer ${financeToken}`;
  }
  const res = await fetch(path, {
    credentials: 'include',
    ...init,
    headers,
  });
  if (res.status === 401) {
    setFinanceAuthToken(null);
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new UnauthorizedError(errBody.error || 'Vui lòng đăng nhập Pay Finance');
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(text || `HTTP ${res.status}`);
  }
  if (!res.ok) {
    const msg =
      parsed && typeof parsed === 'object' && 'error' in parsed
        ? String((parsed as { error: unknown }).error)
        : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return parsed as T;
}

export const financeApi = {
  authMe: () =>
    pfRequest<{
      data: { user: FinanceUserProfile; auth_source: string; plan_limits: Record<FinancePlanTier, FinancePlanCapability> };
    }>('/api/v1/finance/auth/me'),

  register: async (payload: { email: string; password: string; display_name?: string; plan_tier?: FinancePlanTier }) => {
    const res = await pfRequest<{ data: { user: FinanceUserProfile; token: string } }>('/api/v1/finance/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    setFinanceAuthToken(res.data.token);
    return res;
  },

  login: async (payload: { email: string; password: string }) => {
    const res = await pfRequest<{ data: { user: FinanceUserProfile; token: string } }>('/api/v1/finance/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    setFinanceAuthToken(res.data.token);
    return res;
  },

  logout: async () => {
    setFinanceAuthToken(null);
    return pfRequest<{ ok: boolean }>('/api/v1/finance/auth/logout', { method: 'POST' });
  },

  updateProfile: (patch: {
    display_name?: string;
    locale?: FinanceLocale;
    currency?: string;
    plan_tier?: FinancePlanTier;
    notification_prefs?: Partial<NotificationPrefs>;
  }) =>
    pfRequest<{ data: { user: FinanceUserProfile; plan_limits: Record<FinancePlanTier, FinancePlanCapability> } }>(
      '/api/v1/finance/profile',
      { method: 'PATCH', body: JSON.stringify(patch) },
    ),

  getDashboard: (period: FinancePeriod = 'month') =>
    pfRequest<{ data: FinanceDashboardSummary }>(`/api/v1/finance/dashboard?period=${encodeURIComponent(period)}`),

  listAccounts: () => pfRequest<{ data: FinancialAccountRecord[] }>('/api/v1/finance/accounts'),

  createAccount: (payload: {
    name: string;
    provider_name: string;
    provider_code?: string;
    account_type: FinanceAccountType;
    currency?: string;
    initial_balance?: number;
    account_number?: string;
    connection_source?: string;
  }) => pfRequest<{ data: FinancialAccountRecord }>('/api/v1/finance/accounts', { method: 'POST', body: JSON.stringify(payload) }),

  updateAccount: (id: string, patch: { name?: string; provider_name?: string; is_archived?: boolean; family_group_id?: string | null }) =>
    pfRequest<{ data: FinancialAccountRecord }>(`/api/v1/finance/accounts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  adjustBalance: (id: string, balance: number, note?: string) =>
    pfRequest<{ data: FinancialAccountRecord }>(`/api/v1/finance/accounts/${encodeURIComponent(id)}/adjust-balance`, {
      method: 'POST',
      body: JSON.stringify({ balance, note }),
    }),

  deleteAccount: (id: string) =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listCategories: () => pfRequest<{ data: FinanceCategoryRecord[] }>('/api/v1/finance/categories'),

  createCategory: (payload: {
    name: string;
    name_en?: string;
    kind: FinanceCategoryKind;
    parent_id?: string | null;
    color?: string;
  }) => pfRequest<{ data: FinanceCategoryRecord }>('/api/v1/finance/categories', { method: 'POST', body: JSON.stringify(payload) }),

  deleteCategory: (id: string) =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/categories/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listRules: () => pfRequest<{ data: FinanceRuleRecord[] }>('/api/v1/finance/rules'),

  createRule: (payload: {
    name: string;
    pattern: string;
    category_id: string;
    match_field?: 'description' | 'counterparty' | 'any';
    tx_type?: FinanceTxType | null;
    priority?: number;
  }) => pfRequest<{ data: FinanceRuleRecord }>('/api/v1/finance/rules', { method: 'POST', body: JSON.stringify(payload) }),

  deleteRule: (id: string) =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listTransactions: (params: {
    search?: string;
    account_id?: string;
    tx_type?: string;
    category_id?: string;
    date_from?: string;
    date_to?: string;
    limit?: number;
  } = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    }
    return pfRequest<{ data: FinanceTransactionRecord[]; total: number }>(`/api/v1/finance/transactions?${qs.toString()}`);
  },

  createTransaction: (payload: {
    account_id: string;
    to_account_id?: string | null;
    amount: number;
    tx_type: FinanceTxType;
    category_id?: string | null;
    description?: string;
    counterparty?: string | null;
    transacted_at?: string;
    notes?: string | null;
    attachment?: { file_name: string; mime_type: string; data_url: string } | null;
  }) =>
    pfRequest<{ data: { transaction: FinanceTransactionRecord; duplicate: boolean } }>('/api/v1/finance/transactions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateTransaction: (
    id: string,
    patch: { amount?: number; category_id?: string | null; description?: string; counterparty?: string | null; notes?: string | null },
  ) =>
    pfRequest<{ data: FinanceTransactionRecord }>(`/api/v1/finance/transactions/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  deleteTransaction: (id: string) =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/transactions/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  importCsv: (payload: { account_id: string; csv_text: string; file_name?: string }) =>
    pfRequest<{
      data: {
        job_id: string;
        total_rows: number;
        imported_count: number;
        duplicate_count: number;
        error_count: number;
        errors: Array<{ rowNumber: number; message: string }>;
      };
    }>('/api/v1/finance/transactions/import-csv', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listRecurring: () => pfRequest<{ data: RecurringTransactionRecord[] }>('/api/v1/finance/recurring'),

  createRecurring: (payload: {
    title: string;
    account_id: string;
    category_id?: string | null;
    amount: number;
    tx_type: FinanceTxType;
    frequency: FinanceRecurringFrequency;
    next_run_date: string;
  }) => pfRequest<{ data: RecurringTransactionRecord }>('/api/v1/finance/recurring', { method: 'POST', body: JSON.stringify(payload) }),

  deleteRecurring: (id: string) =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/recurring/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listBudgets: (month?: string) =>
    pfRequest<{ data: BudgetRecord[] }>(`/api/v1/finance/budgets${month ? `?month=${encodeURIComponent(month)}` : ''}`),

  upsertBudget: (payload: {
    month: string;
    name: string;
    total_limit?: number;
    rollover_enabled?: boolean;
    categories: Array<{ category_id: string; limit_amount: number }>;
  }) => pfRequest<{ data: BudgetRecord }>('/api/v1/finance/budgets', { method: 'POST', body: JSON.stringify(payload) }),

  deleteBudget: (id: string) =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/budgets/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getCashFlowReport: (period: FinancePeriod = 'month', accountId?: string) =>
    pfRequest<{ data: CashFlowAnalyticsReport }>(
      `/api/v1/finance/reports/cashflow?period=${encodeURIComponent(period)}${accountId ? `&account_id=${encodeURIComponent(accountId)}` : ''}`,
    ),

  listBills: () => pfRequest<{ data: BillRecord[] }>('/api/v1/finance/bills'),

  createBill: (payload: {
    name: string;
    bill_kind: FinanceBillKind;
    expected_amount: number;
    due_date: string;
    billing_cycle: BillRecord['billing_cycle'];
    account_id?: string | null;
    category_id?: string | null;
    notes?: string | null;
  }) => pfRequest<{ data: BillRecord }>('/api/v1/finance/bills', { method: 'POST', body: JSON.stringify(payload) }),

  payBill: (id: string, payload?: { account_id?: string | null; paid_amount?: number }) =>
    pfRequest<{ data: BillRecord }>(`/api/v1/finance/bills/${encodeURIComponent(id)}/pay`, {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),

  deleteBill: (id: string) =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/bills/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listGoals: () => pfRequest<{ data: SavingsGoalRecord[] }>('/api/v1/finance/goals'),

  createGoal: (payload: {
    name: string;
    goal_kind: FinanceGoalKind;
    target_amount: number;
    current_amount?: number;
    target_date: string;
    linked_account_id?: string | null;
    notes?: string | null;
  }) => pfRequest<{ data: SavingsGoalRecord }>('/api/v1/finance/goals', { method: 'POST', body: JSON.stringify(payload) }),

  contributeGoal: (id: string, payload: { amount: number; account_id?: string | null; note?: string }) =>
    pfRequest<{ data: SavingsGoalRecord }>(`/api/v1/finance/goals/${encodeURIComponent(id)}/contribute`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteGoal: (id: string) =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/goals/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listDebts: (extraMonthly = 0) =>
    pfRequest<{ data: { debts: DebtRecord[]; payoff: { avalanche: DebtPayoffPlan; snowball: DebtPayoffPlan } } }>(
      `/api/v1/finance/debts?extra_monthly=${Math.max(0, Math.round(extraMonthly))}`,
    ),

  createDebt: (payload: {
    name: string;
    debt_kind: FinanceDebtKind;
    direction: FinanceDebtDirection;
    principal_amount: number;
    current_balance?: number;
    interest_rate_pct?: number;
    minimum_monthly_payment?: number;
    due_date?: string | null;
    counterparty?: string | null;
  }) => pfRequest<{ data: DebtRecord }>('/api/v1/finance/debts', { method: 'POST', body: JSON.stringify(payload) }),

  payDebt: (id: string, payload: { total_amount: number; account_id?: string | null; note?: string }) =>
    pfRequest<{ data: { debt: DebtRecord; payment: DebtPaymentRecord } }>(
      `/api/v1/finance/debts/${encodeURIComponent(id)}/pay`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  deleteDebt: (id: string) =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/debts/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listAssets: () => pfRequest<{ data: AssetRecord[] }>('/api/v1/finance/assets'),

  createAsset: (payload: {
    name: string;
    asset_kind: AssetRecord['asset_kind'];
    current_value: number;
    purchase_value?: number;
    notes?: string | null;
  }) => pfRequest<{ data: AssetRecord }>('/api/v1/finance/assets', { method: 'POST', body: JSON.stringify(payload) }),

  updateAsset: (id: string, current_value: number, note?: string) =>
    pfRequest<{ data: AssetRecord }>(`/api/v1/finance/assets/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ current_value, note }),
    }),

  deleteAsset: (id: string) =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/assets/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  getFamily: () =>
    pfRequest<{
      data: {
        groups: FamilyGroupRecord[];
        shared_accounts: FinancialAccountRecord[];
        shared_bills: BillRecord[];
        shared_goals: SavingsGoalRecord[];
        shared_transactions: FinanceTransactionRecord[];
      };
    }>('/api/v1/finance/family'),

  createFamilyGroup: (payload: { name: string; shared_fund_balance?: number }) =>
    pfRequest<{ data: FamilyGroupRecord }>('/api/v1/finance/family/groups', { method: 'POST', body: JSON.stringify(payload) }),

  joinOrInviteFamily: (payload: { invite_code?: string; family_group_id?: string; invite_email?: string; role?: 'admin' | 'member' | 'viewer' }) =>
    pfRequest<{ data: FamilyGroupRecord }>('/api/v1/finance/family/join', { method: 'POST', body: JSON.stringify(payload) }),

  listNotifications: () => pfRequest<{ data: FinanceNotificationRecord[] }>('/api/v1/finance/notifications'),

  markNotificationRead: (id: string | 'all') =>
    pfRequest<{ ok: boolean }>(`/api/v1/finance/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' }),

  askAssistant: (question: string) =>
    pfRequest<{ data: FinanceAssistantReply }>('/api/v1/finance/ai/ask', {
      method: 'POST',
      body: JSON.stringify({ question }),
    }),

  exportBackup: () => pfRequest<{ data: Record<string, unknown> }>('/api/v1/finance/privacy/export'),

  restoreBackup: (backup: Record<string, unknown>) =>
    pfRequest<{
      data: { restored_accounts: number; restored_transactions: number; restored_goals: number; restored_bills: number };
    }>('/api/v1/finance/privacy/restore', {
      method: 'POST',
      body: JSON.stringify(backup),
    }),

  deletePrivacyAccount: async () => {
    const res = await pfRequest<{ ok: boolean }>('/api/v1/finance/privacy/delete-account', { method: 'DELETE' });
    setFinanceAuthToken(null);
    return res;
  },
};
