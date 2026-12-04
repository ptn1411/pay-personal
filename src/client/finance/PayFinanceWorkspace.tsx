import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  BarChart3,
  Bell,
  Bot,
  CalendarClock,
  CreditCard,
  Gem,
  Landmark,
  LayoutDashboard,
  PieChart,
  Plus,
  Settings,
  Target,
  Users,
} from 'lucide-react';
import {
  FINANCE_I18N,
  type FinanceCategoryRecord,
  type FinanceDashboardSummary,
  type FinanceNotificationRecord,
  type FinancePeriod,
  type FinanceRuleRecord,
} from '../../shared/finance-types';
import { useToast } from '../components/Toast';
import { financeApi } from '../finance-api';
import { FinanceLoadingSkeleton } from './FinanceCharts';
import { FinanceAssistantSection, FinanceFamilySection, FinanceSettingsSection } from './FinanceEcosystemTabs';
import {
  FinanceAccountsSection,
  FinanceBudgetsSection,
  FinanceOverviewSection,
  FinanceReportsSection,
  FinanceTransactionsSection,
} from './FinanceOverviewTabs';
import {
  FinanceAssetsSection,
  FinanceBillsSection,
  FinanceDebtsSection,
  FinanceGoalsSection,
} from './FinancePlanningTabs';
import { QuickTransactionModal } from './QuickTransactionModal';

export type FinanceSubTab =
  | 'overview'
  | 'transactions'
  | 'accounts'
  | 'budgets'
  | 'reports'
  | 'bills'
  | 'goals'
  | 'debts'
  | 'assets'
  | 'family'
  | 'assistant'
  | 'settings';

export const VALID_FINANCE_TABS: readonly FinanceSubTab[] = [
  'overview',
  'transactions',
  'accounts',
  'budgets',
  'reports',
  'bills',
  'goals',
  'debts',
  'assets',
  'family',
  'assistant',
  'settings',
];

export function PayFinanceWorkspace({
  subTab,
  refreshTrigger = 0,
  onSelectSubTab,
}: {
  subTab: FinanceSubTab;
  refreshTrigger?: number;
  onSelectSubTab: (tab: FinanceSubTab) => void;
}) {
  const { notify } = useToast();
  const [period, setPeriod] = useState<FinancePeriod>('month');
  const [dashboard, setDashboard] = useState<FinanceDashboardSummary | null>(null);
  const [categories, setCategories] = useState<FinanceCategoryRecord[]>([]);
  const [rules, setRules] = useState<FinanceRuleRecord[]>([]);
  const [notifications, setNotifications] = useState<FinanceNotificationRecord[]>([]);
  const [showNotifs, setShowNotifs] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [dashRes, catRes, ruleRes, ntfRes] = await Promise.all([
        financeApi.getDashboard(period),
        financeApi.listCategories(),
        financeApi.listRules(),
        financeApi.listNotifications(),
      ]);
      setDashboard(dashRes.data);
      setCategories(catRes.data);
      setRules(ruleRes.data);
      setNotifications(ntfRes.data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Không tải được dữ liệu Pay Finance';
      setLoadError(msg);
      notify(msg, 'error');
    } finally {
      setLoading(false);
    }
  }, [period, notify]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshTrigger]);

  const locale = dashboard?.profile.locale || 'vi';
  const dict = FINANCE_I18N[locale];

  const tabMeta: Array<{ key: FinanceSubTab; label: string; icon: React.ReactNode }> = [
    { key: 'overview', label: dict.nav.overview, icon: <LayoutDashboard size={14} aria-hidden="true" /> },
    { key: 'transactions', label: dict.nav.transactions, icon: <ArrowLeftRight size={14} aria-hidden="true" /> },
    { key: 'budgets', label: dict.nav.budgets, icon: <PieChart size={14} aria-hidden="true" /> },
    { key: 'reports', label: dict.nav.reports, icon: <BarChart3 size={14} aria-hidden="true" /> },
    { key: 'accounts', label: dict.nav.accounts, icon: <Landmark size={14} aria-hidden="true" /> },
    { key: 'bills', label: dict.nav.bills, icon: <CalendarClock size={14} aria-hidden="true" /> },
    { key: 'goals', label: dict.nav.goals, icon: <Target size={14} aria-hidden="true" /> },
    { key: 'debts', label: dict.nav.debts, icon: <CreditCard size={14} aria-hidden="true" /> },
    { key: 'assets', label: dict.nav.assets, icon: <Gem size={14} aria-hidden="true" /> },
    { key: 'family', label: dict.nav.family, icon: <Users size={14} aria-hidden="true" /> },
    { key: 'assistant', label: dict.nav.assistant, icon: <Bot size={14} aria-hidden="true" /> },
    { key: 'settings', label: dict.nav.settings, icon: <Settings size={14} aria-hidden="true" /> },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <header className="page-header">
        <div>
          <h1>{dict.appTitle} — {dict.nav[subTab]}</h1>
          <p>{dict.privacyBanner}</p>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setShowNotifs((v) => !v)}
            aria-label="Thông báo tài chính"
          >
            <Bell size={14} aria-hidden="true" />
            <span>Thông báo ({dashboard?.unread_notifications_count || 0})</span>
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => setQuickOpen(true)}>
            <Plus size={14} aria-hidden="true" />
            <span>{dict.quickAdd}</span>
          </button>
        </div>
      </header>

      {/* 12-module horizontal navigation bar */}
      <nav className="pf-subnav" aria-label="Phân hệ Pay Finance">
        {tabMeta.map((item) => (
          <button
            key={item.key}
            type="button"
            className={`filter-chip${subTab === item.key ? ' is-active' : ''}`}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}
            onClick={() => onSelectSubTab(item.key)}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </nav>

      {/* Notification Center Popover */}
      {showNotifs && (
        <section className="panel">
          <div className="panel-header">
            <h2>Thông báo &amp; Cảnh báo tài chính</h2>
            <button
              type="button"
              className="link-btn"
              onClick={() => void financeApi.markNotificationRead('all').then(() => void loadAll())}
            >
              Đánh dấu đã đọc tất cả
            </button>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {notifications.length === 0 ? (
              <div style={{ color: 'var(--ink-muted)', fontSize: '13px' }}>Chưa có thông báo mới.</div>
            ) : (
              notifications.slice(0, 8).map((n) => (
                <div
                  key={n.id}
                  className="flat-well"
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}
                >
                  <div>
                    <strong style={{ fontSize: '13.5px' }}>{n.title}</strong>
                    <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>{n.body}</div>
                  </div>
                  {!n.is_read && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void financeApi.markNotificationRead(n.id).then(() => void loadAll())}
                    >
                      Đã đọc
                    </button>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      )}

      {loadError ? (
        <section className="panel">
          <div className="panel-body" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <div style={{ color: 'var(--danger)' }}>{loadError}</div>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => void loadAll()}>
              Thử lại
            </button>
          </div>
        </section>
      ) : loading && !dashboard ? (
        <FinanceLoadingSkeleton />
      ) : dashboard ? (
        <>
          {subTab === 'overview' && (
            <FinanceOverviewSection
              dashboard={dashboard}
              locale={locale}
              period={period}
              onChangePeriod={setPeriod}
              onNavigateTab={(t) => onSelectSubTab((VALID_FINANCE_TABS.includes(t as FinanceSubTab) ? t : 'overview') as FinanceSubTab)}
              onOpenQuickTx={() => setQuickOpen(true)}
            />
          )}
          {subTab === 'transactions' && (
            <FinanceTransactionsSection
              accounts={dashboard.accounts}
              categories={categories}
              currency={dashboard.profile.currency}
              locale={locale}
              onMutated={() => void loadAll()}
              onOpenQuickTx={() => setQuickOpen(true)}
            />
          )}
          {subTab === 'accounts' && (
            <FinanceAccountsSection
              accounts={dashboard.accounts}
              currency={dashboard.profile.currency}
              locale={locale}
              onMutated={() => void loadAll()}
            />
          )}
          {subTab === 'budgets' && (
            <FinanceBudgetsSection
              budgets={dashboard.budgets}
              categories={categories}
              currency={dashboard.profile.currency}
              locale={locale}
              onMutated={() => void loadAll()}
            />
          )}
          {subTab === 'reports' && (
            <FinanceReportsSection
              accounts={dashboard.accounts}
              currency={dashboard.profile.currency}
              locale={locale}
            />
          )}
          {subTab === 'bills' && (
            <FinanceBillsSection
              accounts={dashboard.accounts}
              categories={categories}
              currency={dashboard.profile.currency}
              locale={locale}
              onMutated={() => void loadAll()}
            />
          )}
          {subTab === 'goals' && (
            <FinanceGoalsSection
              goals={dashboard.goals}
              accounts={dashboard.accounts}
              currency={dashboard.profile.currency}
              locale={locale}
              onMutated={() => void loadAll()}
            />
          )}
          {subTab === 'debts' && (
            <FinanceDebtsSection
              accounts={dashboard.accounts}
              currency={dashboard.profile.currency}
              locale={locale}
              onMutated={() => void loadAll()}
            />
          )}
          {subTab === 'assets' && (
            <FinanceAssetsSection
              currency={dashboard.profile.currency}
              locale={locale}
              onMutated={() => void loadAll()}
            />
          )}
          {subTab === 'family' && (
            <FinanceFamilySection
              accounts={dashboard.accounts}
              currency={dashboard.profile.currency}
              locale={locale}
              onMutated={() => void loadAll()}
            />
          )}
          {subTab === 'assistant' && <FinanceAssistantSection />}
          {subTab === 'settings' && (
            <FinanceSettingsSection
              profile={dashboard.profile}
              categories={categories}
              rules={rules}
              onMutated={() => void loadAll()}
            />
          )}

          <QuickTransactionModal
            open={quickOpen}
            accounts={dashboard.accounts}
            categories={categories}
            onClose={() => setQuickOpen(false)}
            onSaved={() => void loadAll()}
          />

          {!quickOpen && (
            <button
              type="button"
              className="btn btn-primary pf-quick-fab no-print"
              onClick={() => setQuickOpen(true)}
              aria-label={dict.quickAdd}
            >
              <Plus size={16} aria-hidden="true" />
              <span>{dict.quickAdd}</span>
            </button>
          )}
        </>
      ) : null}
    </div>
  );
}
