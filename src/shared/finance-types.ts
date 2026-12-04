export type FinancePlanTier = 'free' | 'plus' | 'pro' | 'family';
export type FinanceLocale = 'vi' | 'en';
export type FinancePeriod = 'day' | 'week' | 'month' | 'quarter' | 'year';

export type FinanceAccountType = 'bank' | 'cash' | 'ewallet' | 'savings' | 'investment' | 'custom';
export type FinanceTxType = 'income' | 'expense' | 'transfer';
export type FinanceTxSource = 'manual' | 'email' | 'webhook' | 'csv' | 'android' | 'ios' | 'recurring' | 'legacy_sync';
export type FinanceVerificationStatus = 'verified' | 'pending' | 'flagged';
export type FinanceCategoryKind = 'income' | 'expense';
export type FinanceRecurringFrequency = 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly';
export type FinanceBillStatus = 'pending' | 'paid' | 'overdue';
export type FinanceDebtKind = 'bank_loan' | 'credit_card' | 'installment' | 'personal_loan' | 'lent_out' | 'receivable';
export type FinanceDebtDirection = 'payable' | 'receivable';
export type FinanceAssetKind = 'cash' | 'bank_deposit' | 'savings' | 'real_estate' | 'vehicle' | 'gold' | 'investment' | 'other';
export type FinanceGoalKind = 'phone' | 'vehicle' | 'travel' | 'house' | 'emergency' | 'custom';
export type FinanceBillKind = 'electricity' | 'water' | 'internet' | 'rent' | 'tuition' | 'installment' | 'credit_card' | 'subscription' | 'personal' | 'other';

export interface FinancePlanCapability {
  tier: FinancePlanTier;
  name: string;
  priceVnd: number;
  maxAccounts: number; // -1 = unlimited
  csvImport: boolean;
  csvExport: boolean;
  autoSync: boolean;
  budgetsRollover: boolean;
  bills: boolean;
  goals: boolean;
  debtsAssets: boolean;
  aiAssistant: boolean;
  familyGroups: boolean;
}

export const FINANCE_PLAN_LIMITS: Record<FinancePlanTier, FinancePlanCapability> = {
  free: {
    tier: 'free',
    name: 'Free',
    priceVnd: 0,
    maxAccounts: 2,
    csvImport: false,
    csvExport: false,
    autoSync: false,
    budgetsRollover: false,
    bills: false,
    goals: false,
    debtsAssets: false,
    aiAssistant: false,
    familyGroups: false,
  },
  plus: {
    tier: 'plus',
    name: 'Plus',
    priceVnd: 29_000,
    maxAccounts: -1,
    csvImport: true,
    csvExport: false,
    autoSync: false,
    budgetsRollover: true,
    bills: true,
    goals: true,
    debtsAssets: false,
    aiAssistant: false,
    familyGroups: false,
  },
  pro: {
    tier: 'pro',
    name: 'Pro',
    priceVnd: 59_000,
    maxAccounts: -1,
    csvImport: true,
    csvExport: true,
    autoSync: true,
    budgetsRollover: true,
    bills: true,
    goals: true,
    debtsAssets: true,
    aiAssistant: true,
    familyGroups: false,
  },
  family: {
    tier: 'family',
    name: 'Family',
    priceVnd: 99_000,
    maxAccounts: -1,
    csvImport: true,
    csvExport: true,
    autoSync: true,
    budgetsRollover: true,
    bills: true,
    goals: true,
    debtsAssets: true,
    aiAssistant: true,
    familyGroups: true,
  },
};

export type FinanceFeatureKey = Exclude<
  keyof FinancePlanCapability,
  'tier' | 'name' | 'priceVnd' | 'maxAccounts'
>;

export interface NotificationPrefs {
  new_transaction: boolean;
  new_income: boolean;
  budget_exceeded: boolean;
  bill_due: boolean;
  debt_due: boolean;
  goal_milestone: boolean;
  sync_error: boolean;
  channels: {
    in_app: boolean;
    telegram: boolean;
    email: boolean;
    web_push: boolean;
  };
}

export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  new_transaction: true,
  new_income: true,
  budget_exceeded: true,
  bill_due: true,
  debt_due: true,
  goal_milestone: true,
  sync_error: true,
  channels: {
    in_app: true,
    telegram: true,
    email: false,
    web_push: false,
  },
};

export interface FinanceUserProfile {
  id: string;
  email: string;
  display_name: string;
  plan_tier: FinancePlanTier;
  locale: FinanceLocale;
  currency: string;
  notification_prefs: NotificationPrefs;
  created_at: string;
  updated_at: string;
}

export interface FinancialAccountRecord {
  id: string;
  user_id: string;
  family_group_id: string | null;
  name: string;
  provider_name: string;
  provider_code: string | null;
  account_type: FinanceAccountType;
  currency: string;
  balance: number;
  initial_balance: number;
  masked_number: string | null;
  connection_status: 'connected' | 'manual' | 'error';
  last_synced_at: string | null;
  legacy_bank_account_id: number | null;
  is_archived: boolean;
  total_inflow?: number;
  total_outflow?: number;
  created_at: string;
  updated_at: string;
}

export interface FinanceCategoryRecord {
  id: string;
  user_id: string;
  parent_id: string | null;
  name: string;
  name_en: string | null;
  kind: FinanceCategoryKind;
  icon: string;
  color: string;
  is_system: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface FinanceRuleRecord {
  id: string;
  user_id: string;
  category_id: string;
  name: string;
  match_field: 'description' | 'counterparty' | 'any';
  pattern: string;
  tx_type: FinanceTxType | null;
  priority: number;
  is_active: boolean;
  hit_count: number;
  created_at: string;
  updated_at: string;
}

export interface TxEditHistoryEntry {
  edited_at: string;
  changed_fields: string[];
  prev_amount?: number;
  prev_category_id?: string | null;
  prev_description?: string;
}

export interface TransactionAttachmentRecord {
  id: string;
  user_id: string;
  transaction_id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  data_url: string;
  created_at: string;
}

export interface FinanceTransactionRecord {
  id: string;
  user_id: string;
  account_id: string;
  transfer_to_account_id: string | null;
  transfer_peer_tx_id: string | null;
  legacy_tx_id: number | null;
  amount: number;
  currency: string;
  tx_type: FinanceTxType;
  transfer_direction: 'out' | 'in' | null;
  category_id: string | null;
  description: string;
  counterparty: string | null;
  transacted_at: string;
  source: FinanceTxSource;
  bank_ref_id: string | null;
  dedupe_hash: string;
  verification_status: FinanceVerificationStatus;
  notes: string | null;
  recurring_id: string | null;
  family_group_id: string | null;
  edit_history: TxEditHistoryEntry[];
  attachments?: TransactionAttachmentRecord[];
  created_at: string;
  updated_at: string;
}

export interface RecurringTransactionRecord {
  id: string;
  user_id: string;
  account_id: string;
  to_account_id: string | null;
  category_id: string | null;
  title: string;
  amount: number;
  currency: string;
  tx_type: FinanceTxType;
  frequency: FinanceRecurringFrequency;
  next_run_date: string;
  last_run_at: string | null;
  is_active: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface BudgetCategoryAllocation {
  id: string;
  budget_id: string;
  category_id: string;
  category_name?: string;
  category_color?: string;
  limit_amount: number;
  rollover_amount: number;
  effective_limit: number;
  spent_amount: number;
  remaining_amount: number;
  utilization_pct: number;
  alert_level: 0 | 50 | 80 | 100;
}

export interface BudgetRecord {
  id: string;
  user_id: string;
  family_group_id: string | null;
  month: string;
  name: string;
  total_limit: number;
  rollover_enabled: boolean;
  rollover_amount: number;
  currency: string;
  alert_thresholds: number[];
  categories: BudgetCategoryAllocation[];
  total_spent: number;
  total_remaining: number;
  utilization_pct: number;
  created_at: string;
  updated_at: string;
}

export interface BillRecord {
  id: string;
  user_id: string;
  family_group_id: string | null;
  account_id: string | null;
  category_id: string | null;
  name: string;
  bill_kind: FinanceBillKind;
  expected_amount: number;
  currency: string;
  due_date: string;
  billing_cycle: FinanceRecurringFrequency | 'once';
  remind_days_before: number;
  status: FinanceBillStatus;
  last_paid_at: string | null;
  notes: string | null;
  days_until_due?: number;
  created_at: string;
  updated_at: string;
}

export interface SavingsGoalRecord {
  id: string;
  user_id: string;
  family_group_id: string | null;
  linked_account_id: string | null;
  name: string;
  goal_kind: FinanceGoalKind;
  target_amount: number;
  current_amount: number;
  currency: string;
  start_date: string;
  target_date: string;
  status: 'active' | 'completed' | 'paused';
  notes: string | null;
  progress_pct: number;
  remaining_amount: number;
  months_remaining: number;
  required_monthly_saving: number;
  created_at: string;
  updated_at: string;
}

export interface DebtRecord {
  id: string;
  user_id: string;
  name: string;
  debt_kind: FinanceDebtKind;
  direction: FinanceDebtDirection;
  principal_amount: number;
  current_balance: number;
  interest_bps: number;
  minimum_monthly_payment: number;
  currency: string;
  start_date: string;
  due_date: string | null;
  counterparty: string | null;
  status: 'active' | 'paid_off';
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface DebtPaymentRecord {
  id: string;
  debt_id: string;
  user_id: string;
  account_id: string | null;
  transaction_id: string | null;
  total_amount: number;
  principal_amount: number;
  interest_amount: number;
  balance_after: number;
  paid_at: string;
  note: string | null;
  created_at: string;
}

export interface DebtPayoffPlan {
  strategy: 'avalanche' | 'snowball';
  months_to_payoff: number;
  total_interest_paid: number;
  interest_saved_vs_min: number;
  payoff_order: Array<{
    debt_id: string;
    name: string;
    interest_bps: number;
    starting_balance: number;
    payoff_month: number;
    total_interest: number;
  }>;
}

export interface AssetValuationPoint {
  date: string;
  value: number;
  note?: string;
}

export interface AssetRecord {
  id: string;
  user_id: string;
  linked_account_id: string | null;
  name: string;
  asset_kind: FinanceAssetKind;
  current_value: number;
  purchase_value: number;
  currency: string;
  acquired_at: string | null;
  valuation_history: AssetValuationPoint[];
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface FamilyMemberRecord {
  id: string;
  family_group_id: string;
  user_id: string | null;
  invited_email: string;
  display_name: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  status: 'active' | 'invited';
  joined_at: string | null;
  created_at: string;
}

export interface FamilyGroupRecord {
  id: string;
  owner_user_id: string;
  name: string;
  invite_code: string;
  shared_fund_balance: number;
  currency: string;
  privacy_mode: 'strict' | 'shared_totals';
  members: FamilyMemberRecord[];
  created_at: string;
}

export interface FinanceNotificationRecord {
  id: string;
  user_id: string;
  kind: string;
  severity: 'info' | 'warning' | 'critical' | 'success';
  title: string;
  body: string;
  related_entity_type: string | null;
  related_entity_id: string | null;
  is_read: boolean;
  channels_sent: string[];
  created_at: string;
}

export interface FinanceAlertItem {
  id: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  target_tab: string;
}

export interface CashFlowCategorySlice {
  category_id: string | null;
  category_name: string;
  color: string;
  amount: number;
  percentage: number;
}

export interface CashFlowSeriesPoint {
  bucket: string;
  label: string;
  income: number;
  expense: number;
  net: number;
}

export interface CashFlowAnalyticsReport {
  period: FinancePeriod;
  date_from: string;
  date_to: string;
  total_income: number;
  total_expense: number;
  net_cashflow: number;
  savings_rate_pct: number;
  avg_daily_expense: number;
  projected_eom_balance: number;
  current_total_balance: number;
  previous_period: {
    income: number;
    expense: number;
    net: number;
    income_change_pct: number;
    expense_change_pct: number;
  };
  year_over_year: {
    prev_year_income: number;
    prev_year_expense: number;
    income_change_pct: number;
    expense_change_pct: number;
  };
  series: CashFlowSeriesPoint[];
  category_breakdown: CashFlowCategorySlice[];
  net_worth_trend: Array<{ date: string; net_worth: number; total_assets: number; total_debts: number }>;
}

export interface FinanceDashboardSummary {
  profile: FinanceUserProfile;
  period: FinancePeriod;
  total_account_balance: number;
  total_assets: number;
  total_receivables: number;
  total_debts: number;
  net_worth: number;
  period_income: number;
  period_expense: number;
  net_cashflow: number;
  savings_rate_pct: number;
  projected_eom_balance: number;
  cashflow: CashFlowAnalyticsReport;
  accounts: FinancialAccountRecord[];
  recent_transactions: FinanceTransactionRecord[];
  upcoming_bills: BillRecord[];
  budgets: BudgetRecord[];
  goals: SavingsGoalRecord[];
  alerts: FinanceAlertItem[];
  unread_notifications_count: number;
}

export interface FinanceAssistantReply {
  answer: string;
  used_ai: boolean;
  tools_invoked: string[];
  highlights: Array<{ label: string; value: string }>;
}

export interface DefaultCategorySeed {
  slug: string;
  name: string;
  name_en: string;
  kind: FinanceCategoryKind;
  icon: string;
  color: string;
}

export const DEFAULT_FINANCE_CATEGORIES: readonly DefaultCategorySeed[] = [
  // 14 Expense Categories
  { slug: 'an-uong', name: 'Ăn uống', name_en: 'Food & Dining', kind: 'expense', icon: 'utensils', color: '#ea580c' },
  { slug: 'mua-sam', name: 'Mua sắm', name_en: 'Shopping', kind: 'expense', icon: 'shopping-bag', color: '#db2777' },
  { slug: 'di-lai', name: 'Đi lại', name_en: 'Transport', kind: 'expense', icon: 'car', color: '#2563eb' },
  { slug: 'nha-o', name: 'Nhà ở', name_en: 'Housing', kind: 'expense', icon: 'home', color: '#7c3aed' },
  { slug: 'dien-nuoc', name: 'Điện nước', name_en: 'Utilities', kind: 'expense', icon: 'zap', color: '#d97706' },
  { slug: 'internet', name: 'Internet', name_en: 'Internet & Telecom', kind: 'expense', icon: 'wifi', color: '#0284c7' },
  { slug: 'suc-khoe', name: 'Sức khỏe', name_en: 'Healthcare', kind: 'expense', icon: 'heart-pulse', color: '#dc2626' },
  { slug: 'giao-duc', name: 'Giáo dục', name_en: 'Education', kind: 'expense', icon: 'graduation-cap', color: '#4f46e5' },
  { slug: 'giai-tri', name: 'Giải trí', name_en: 'Entertainment', kind: 'expense', icon: 'gamepad-2', color: '#9333ea' },
  { slug: 'du-lich', name: 'Du lịch', name_en: 'Travel', kind: 'expense', icon: 'plane', color: '#0891b2' },
  { slug: 'gia-dinh', name: 'Gia đình', name_en: 'Family', kind: 'expense', icon: 'users', color: '#be185d' },
  { slug: 'tra-no', name: 'Trả nợ', name_en: 'Debt Repayment', kind: 'expense', icon: 'credit-card', color: '#b91c1c' },
  { slug: 'phi-ngan-hang', name: 'Phí ngân hàng', name_en: 'Bank Fees', kind: 'expense', icon: 'landmark', color: '#64748b' },
  { slug: 'chi-khac', name: 'Khác', name_en: 'Other Expense', kind: 'expense', icon: 'circle-ellipsis', color: '#475569' },
  // 6 Income Categories
  { slug: 'luong', name: 'Lương', name_en: 'Salary', kind: 'income', icon: 'briefcase', color: '#0d7a4e' },
  { slug: 'thuong', name: 'Thưởng', name_en: 'Bonus', kind: 'income', icon: 'gift', color: '#059669' },
  { slug: 'kinh-doanh', name: 'Kinh doanh', name_en: 'Business', kind: 'income', icon: 'store', color: '#047857' },
  { slug: 'dau-tu', name: 'Đầu tư', name_en: 'Investment', kind: 'income', icon: 'trending-up', color: '#0f766e' },
  { slug: 'tien-duoc-chuyen', name: 'Tiền được chuyển', name_en: 'Received Transfers', kind: 'income', icon: 'arrow-down-left', color: '#15803d' },
  { slug: 'thu-khac', name: 'Thu nhập khác', name_en: 'Other Income', kind: 'income', icon: 'plus-circle', color: '#16a34a' },
] as const;

export const FINANCE_I18N: Record<
  FinanceLocale,
  {
    appTitle: string;
    subtitle: string;
    quickAdd: string;
    nav: Record<string, string>;
    periods: Record<FinancePeriod, string>;
    kpi: {
      netWorth: string;
      totalAssets: string;
      totalBalance: string;
      income: string;
      expense: string;
      netCashflow: string;
      totalDebt: string;
      savingsRate: string;
    };
    privacyBanner: string;
    noPasswordPromise: string;
  }
> = {
  vi: {
    appTitle: 'Pay Finance',
    subtitle: 'Quản lý tài chính cá nhân & gia đình',
    quickAdd: 'Ghi thu chi nhanh',
    nav: {
      overview: 'Tổng quan',
      transactions: 'Giao dịch',
      accounts: 'Tài khoản',
      budgets: 'Ngân sách',
      reports: 'Báo cáo',
      bills: 'Hóa đơn',
      goals: 'Mục tiêu',
      debts: 'Nợ & Vay',
      assets: 'Tài sản',
      family: 'Gia đình',
      assistant: 'Trợ lý AI',
      settings: 'Cài đặt',
    },
    periods: {
      day: 'Hôm nay',
      week: 'Tuần này',
      month: 'Tháng này',
      quarter: 'Quý này',
      year: 'Năm nay',
    },
    kpi: {
      netWorth: 'Tài sản ròng (Net Worth)',
      totalAssets: 'Tổng tài sản',
      totalBalance: 'Tổng số dư tài khoản',
      income: 'Thu nhập',
      expense: 'Chi tiêu',
      netCashflow: 'Dòng tiền ròng',
      totalDebt: 'Tổng dư nợ',
      savingsRate: 'Tỷ lệ tiết kiệm',
    },
    privacyBanner: 'Nền tảng theo dõi & phân tích tài chính — không giữ tiền, không yêu cầu mật khẩu Internet Banking hay OTP.',
    noPasswordPromise: 'Không bao giờ lưu mật khẩu ngân hàng hay OTP.',
  },
  en: {
    appTitle: 'Pay Finance',
    subtitle: 'Personal & Family Finance Workspace',
    quickAdd: 'Add Transaction',
    nav: {
      overview: 'Overview',
      transactions: 'Transactions',
      accounts: 'Accounts',
      budgets: 'Budgets',
      reports: 'Reports',
      bills: 'Bills',
      goals: 'Goals',
      debts: 'Debts',
      assets: 'Assets',
      family: 'Family',
      assistant: 'AI Assistant',
      settings: 'Settings',
    },
    periods: {
      day: 'Today',
      week: 'This Week',
      month: 'This Month',
      quarter: 'This Quarter',
      year: 'This Year',
    },
    kpi: {
      netWorth: 'Net Worth',
      totalAssets: 'Total Assets',
      totalBalance: 'Total Account Balance',
      income: 'Income',
      expense: 'Expenses',
      netCashflow: 'Net Cash Flow',
      totalDebt: 'Total Debt',
      savingsRate: 'Savings Rate',
    },
    privacyBanner: 'Personal finance tracking & analytics only — never holds funds or asks for banking passwords or OTPs.',
    noPasswordPromise: 'Never collects bank passwords or OTP codes.',
  },
};

export function formatCurrencyAmount(amount: number, currency = 'VND', locale: FinanceLocale = 'vi'): string {
  const safe = Number.isFinite(amount) ? Math.round(amount) : 0;
  const code = (currency || 'VND').toUpperCase();
  if (code === 'VND') {
    return `${new Intl.NumberFormat('vi-VN').format(safe)} đ`;
  }
  return new Intl.NumberFormat(locale === 'en' ? 'en-US' : 'vi-VN', {
    style: 'currency',
    currency: code,
    maximumFractionDigits: 2,
  }).format(safe / 100);
}
