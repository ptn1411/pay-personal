import { describe, expect, it } from 'vitest';
import {
  getDefaultResetScopes,
  resolveResetScopesWithDependencies,
  toggleResetScope,
} from '../src/shared/reset-data';

describe('reset-data dependency rules', () => {
  it('returns only required scopes as default checked', () => {
    expect(getDefaultResetScopes()).toEqual([
      'transactions',
      'inbound_events',
      'webhook_deliveries',
    ]);
  });

  it('automatically includes linked dependencies when selecting a parent table', () => {
    expect(resolveResetScopesWithDependencies(['transactions'])).toEqual([
      'transactions',
      'inbound_events',
      'webhook_deliveries',
    ]);
    expect(resolveResetScopesWithDependencies(['debts'])).toEqual([
      'debts',
      'debt_payments',
    ]);
    expect(resolveResetScopesWithDependencies(['bank_accounts'])).toEqual([
      'credit_card_installments',
      'bank_accounts',
    ]);
  });

  it('auto-checks dependencies on check and unchecks dependent parents on uncheck', () => {
    const withDebts = toggleResetScope([], 'debts', true);
    expect(withDebts).toEqual(['debts', 'debt_payments']);

    // Unchecking debt_payments must also uncheck debts to avoid FK violation
    const afterUncheckChild = toggleResetScope(withDebts, 'debt_payments', false);
    expect(afterUncheckChild).toEqual([]);

    // Unchecking webhook_deliveries while transactions is selected unchecks transactions too
    const defaults = getDefaultResetScopes();
    const afterUncheckWebhook = toggleResetScope(defaults, 'webhook_deliveries', false);
    expect(afterUncheckWebhook).toEqual(['inbound_events']);
  });
});
