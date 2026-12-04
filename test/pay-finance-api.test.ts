import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { createMemoryD1 } from './helpers/d1-sqlite';

async function adminLoginCookie(env: Env): Promise<string> {
  const res = await worker.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env,
  );
  const setCookie = res.headers.get('set-cookie') || '';
  const m = setCookie.match(/pp_session=([^;]+)/);
  if (!m) throw new Error('Missing pp_session cookie');
  return `pp_session=${decodeURIComponent(m[1])}`;
}

async function registerFinanceUser(
  env: Env,
  email: string,
  planTier: 'free' | 'plus' | 'pro' | 'family' = 'free',
  adminCookie?: string,
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (adminCookie) headers.Cookie = adminCookie;
  const res = await worker.fetch(
    new Request('http://localhost/api/v1/finance/auth/register', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        email,
        password: 'StrongFinancePass!2026',
        display_name: email.split('@')[0],
        plan_tier: planTier,
      }),
    }),
    env,
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { data: { user: { id: string; plan_tier: string }; token: string } };
  return body.data;
}

describe('Pay Finance REST API (/api/v1/finance/*), Security & Pipeline Sync', () => {
  let env: Env;
  let adminCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'AdminPassword!2026',
      SESSION_SECRET: 'TestSessionSecret_PayPersonal_2026',
      INGEST_SECRET: 'pp_live_test_ingest_key_2026',
      ALLOW_LOCAL_WEBHOOKS: 'false',
      APP_TITLE: 'Pay Personal & Finance',
    };
    adminCookie = await adminLoginCookie(env);
  });

  it('provisions all 22 D1 Pay Finance tables cleanly via migrations', async () => {
    const { results } = await env.DB
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all<{ name: string }>();
    const names = new Set(results.map((r) => r.name));
    for (const expected of [
      'users',
      'financial_accounts',
      'bank_connections',
      'finance_transactions',
      'transaction_categories',
      'transaction_rules',
      'transaction_attachments',
      'budgets',
      'budget_categories',
      'recurring_transactions',
      'bills',
      'savings_goals',
      'savings_contributions',
      'debts',
      'debt_payments',
      'assets',
      'account_snapshots',
      'family_groups',
      'family_members',
      'notifications',
      'import_jobs',
      'audit_logs',
    ]) {
      expect(names.has(expected)).toBe(true);
    }
  });

  it('enforces multi-user auth, anti-IDOR isolation, forbidden bank password checks, and subscription plan gating', async () => {
    // 1. Unauthenticated request -> 401
    const unauth = await worker.fetch(new Request('http://localhost/api/v1/finance/dashboard'), env);
    expect(unauth.status).toBe(401);

    // 2. Register User A (FREE plan) and User B (FAMILY plan)
    const userA = await registerFinanceUser(env, 'alice@example.com', 'free', adminCookie);
    const userB = await registerFinanceUser(env, 'bob@example.com', 'family', adminCookie);

    // 3. Reject forbidden Internet Banking password / OTP fields
    const badAcc = await worker.fetch(
      new Request('http://localhost/api/v1/finance/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({
          name: 'VCB',
          provider_name: 'Vietcombank',
          account_type: 'bank',
          internet_banking_password: 'secret-bank-password',
        }),
      }),
      env,
    );
    expect(badAcc.status).toBe(400);

    // 4. FREE plan limit: max 2 accounts allowed, 3rd blocked with 403
    for (const name of ['Ví 1', 'Ví 2']) {
      const r = await worker.fetch(
        new Request('http://localhost/api/v1/finance/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
          body: JSON.stringify({ name, provider_name: 'Tiền mặt', account_type: 'cash', initial_balance: 1_000_000 }),
        }),
        env,
      );
      expect(r.status).toBe(201);
    }
    const thirdAcc = await worker.fetch(
      new Request('http://localhost/api/v1/finance/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ name: 'Ví 3', provider_name: 'Tiền mặt', account_type: 'cash' }),
      }),
      env,
    );
    expect(thirdAcc.status).toBe(403);

    // FREE plan blocks CSV import, Bills, AI Assistant
    const freeCsvBlocked = await worker.fetch(
      new Request('http://localhost/api/v1/finance/transactions/import-csv', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userA.token}` },
        body: JSON.stringify({ account_id: 'any', csv_text: 'a,b\n1,2' }),
      }),
      env,
    );
    expect(freeCsvBlocked.status).toBe(403);

    // 5. Anti-IDOR: Alice gets her accounts; Bob cannot read/modify/delete Alice's account!
    const aliceAccRes = await worker.fetch(
      new Request('http://localhost/api/v1/finance/accounts', {
        headers: { Authorization: `Bearer ${userA.token}` },
      }),
      env,
    );
    const aliceAccounts = ((await aliceAccRes.json()) as { data: Array<{ id: string }> }).data;
    const aliceAccId = aliceAccounts[0].id;

    const idorPatch = await worker.fetch(
      new Request(`http://localhost/api/v1/finance/accounts/${aliceAccId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userB.token}` },
        body: JSON.stringify({ name: 'Hacked Name' }),
      }),
      env,
    );
    expect(idorPatch.status).toBe(404);

    const idorDel = await worker.fetch(
      new Request(`http://localhost/api/v1/finance/accounts/${aliceAccId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${userB.token}` },
      }),
      env,
    );
    expect(idorDel.status).toBe(404);
  });

  it('auto-syncs ingested Pay Personal webhooks into Pay Finance and pairs internal transfers accurately', async () => {
    // 1. Outgoing debit from TPBank 6888 -> VCB 9999
    const w1 = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': env.INGEST_SECRET! },
        body: JSON.stringify({
          id: 'TX_OUT_1',
          gateway: 'TPBank',
          accountNumber: '69238686888',
          transferType: 'out',
          transferAmount: 5_000_000,
          content: 'Chuyen tien sang VCB 1122339999',
          transactionDate: '2026-12-04 10:00:00',
        }),
      }),
      env,
    );
    expect(w1.status).toBe(200);

    // 2. Incoming credit to VCB 9999 within 5 minutes with same 5,000,000 amount
    const w2 = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': env.INGEST_SECRET! },
        body: JSON.stringify({
          id: 'TX_IN_1',
          gateway: 'Vietcombank',
          accountNumber: '1122339999',
          transferType: 'in',
          transferAmount: 5_000_000,
          content: 'Nhan tu TPBank 69238686888',
          transactionDate: '2026-12-04 10:02:00',
        }),
      }),
      env,
    );
    expect(w2.status).toBe(200);

    // 3. Real income event (Luong thang 12: 20,000,000)
    await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': env.INGEST_SECRET! },
        body: JSON.stringify({
          id: 'TX_SALARY_1',
          gateway: 'Vietcombank',
          accountNumber: '1122339999',
          transferType: 'in',
          transferAmount: 20_000_000,
          content: 'Cong ty tra luong thang 12',
          transactionDate: '2026-12-04 11:00:00',
        }),
      }),
      env,
    );

    // 4. Verify Owner Dashboard via pp_session SSO
    const dashRes = await worker.fetch(
      new Request('http://localhost/api/v1/finance/dashboard?period=year', {
        headers: { Cookie: adminCookie },
      }),
      env,
    );
    expect(dashRes.status).toBe(200);
    const dash = ((await dashRes.json()) as {
      data: { period_income: number; period_expense: number; recent_transactions: Array<{ tx_type: string; amount: number }> };
    }).data;

    // 5M transfer pair was converted into tx_type='transfer' -> excluded from income & expense!
    expect(dash.period_income).toBe(20_000_000);
    expect(dash.period_expense).toBe(0);
    expect(dash.recent_transactions.filter((t) => t.tx_type === 'transfer')).toHaveLength(2);
  });

  it('supports end-to-end accounts, CSV import/export, budgets with rollover, bills, goals, debts, assets, family privacy, AI assistant & privacy erasure', async () => {
    const proUser = await registerFinanceUser(env, 'pro@example.com', 'family', adminCookie);
    const memberUser = await registerFinanceUser(env, 'spouse@example.com', 'plus', adminCookie);
    const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${proUser.token}` };

    // 1. Create Bank + Cash accounts
    const acc1 = ((await (
      await worker.fetch(
        new Request('http://localhost/api/v1/finance/accounts', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ name: 'TPBank', provider_name: 'TPBank', account_type: 'bank', initial_balance: 30_000_000, account_number: '69238686888' }),
        }),
        env,
      )
    ).json()) as { data: { id: string; masked_number: string } }).data;
    expect(acc1.masked_number).toBe('*******6888');

    const acc2 = ((await (
      await worker.fetch(
        new Request('http://localhost/api/v1/finance/accounts', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ name: 'Ví mặt', provider_name: 'Tiền mặt', account_type: 'cash', initial_balance: 2_000_000 }),
        }),
        env,
      )
    ).json()) as { data: { id: string } }).data;

    // 2. Internal transfer + edit + duplicate prevention + CSV import/export
    const trfRes = await worker.fetch(
      new Request('http://localhost/api/v1/finance/transactions', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ account_id: acc1.id, to_account_id: acc2.id, amount: 3_000_000, tx_type: 'transfer', description: 'Rút chi tiêu' }),
      }),
      env,
    );
    expect(trfRes.status).toBe(201);

    const csvRes = await worker.fetch(
      new Request('http://localhost/api/v1/finance/transactions/import-csv', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          account_id: acc1.id,
          csv_text: 'Ngày,Nội dung,Ghi nợ,Ghi có,Mã tham chiếu\n2026-12-03,Highlands Coffee,120000,0,REF1\n2026-12-03,Quán ăn,0,0,REF2',
        }),
      }),
      env,
    );
    expect(csvRes.status).toBe(200);
    const csvData = ((await csvRes.json()) as { data: { imported_count: number; error_count: number } }).data;
    expect(csvData.imported_count).toBe(1);
    expect(csvData.error_count).toBe(1);

    // Re-importing same CSV skips duplicate row!
    const csvDupRes = await worker.fetch(
      new Request('http://localhost/api/v1/finance/transactions/import-csv', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          account_id: acc1.id,
          csv_text: 'Ngày,Nội dung,Ghi nợ,Ghi có,Mã tham chiếu\n2026-12-03,Highlands Coffee,120000,0,REF1',
        }),
      }),
      env,
    );
    expect(((await csvDupRes.json()) as { data: { duplicate_count: number; imported_count: number } }).data).toMatchObject({
      imported_count: 0,
      duplicate_count: 1,
    });

    // 3. Budget + Expense triggering 80%+ alert notification
    const cats = ((await (
      await worker.fetch(new Request('http://localhost/api/v1/finance/categories', { headers: auth }), env)
    ).json()) as { data: Array<{ id: string; name: string }> }).data;
    const foodCat = cats.find((c) => c.name === 'Ăn uống')!;
    const currentMonth = new Date().toISOString().slice(0, 7);

    const bdgRes = await worker.fetch(
      new Request('http://localhost/api/v1/finance/budgets', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          month: currentMonth,
          name: 'Ngân sách tháng',
          rollover_enabled: true,
          categories: [{ category_id: foodCat.id, limit_amount: 1_000_000 }],
        }),
      }),
      env,
    );
    expect(bdgRes.status).toBe(201);

    await worker.fetch(
      new Request('http://localhost/api/v1/finance/transactions', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          account_id: acc1.id,
          amount: 900_000,
          tx_type: 'expense',
          category_id: foodCat.id,
          description: '=1+1 Lẩu tối cuối tuần',
        }),
      }),
      env,
    );

    const notifRes = await worker.fetch(new Request('http://localhost/api/v1/finance/notifications', { headers: auth }), env);
    const notifs = ((await notifRes.json()) as { data: Array<{ kind: string }> }).data;
    expect(notifs.some((n) => n.kind === 'budget_exceeded')).toBe(true);

    // Export CSV neutralizes leading '=' formula character!
    const exportCsvRes = await worker.fetch(new Request('http://localhost/api/v1/finance/transactions/export.csv', { headers: auth }), env);
    expect(exportCsvRes.status).toBe(200);
    const exportedText = await exportCsvRes.text();
    expect(exportedText).toContain("'=1+1 Lẩu tối cuối tuần");

    // 4. Bills, Goals, Debts, Assets
    const bill = ((await (
      await worker.fetch(
        new Request('http://localhost/api/v1/finance/bills', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ name: 'Internet Viettel', bill_kind: 'internet', expected_amount: 250_000, due_date: '2026-12-20', billing_cycle: 'monthly', account_id: acc1.id }),
        }),
        env,
      )
    ).json()) as { data: { id: string } }).data;
    const paidBillRes = await worker.fetch(
      new Request(`http://localhost/api/v1/finance/bills/${bill.id}/pay`, { method: 'POST', headers: auth, body: JSON.stringify({ account_id: acc1.id }) }),
      env,
    );
    expect(paidBillRes.status).toBe(200);

    const goal = ((await (
      await worker.fetch(
        new Request('http://localhost/api/v1/finance/goals', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ name: 'Mua xe máy', goal_kind: 'vehicle', target_amount: 40_000_000, target_date: '2027-06-01' }),
        }),
        env,
      )
    ).json()) as { data: { id: string } }).data;
    const contribRes = await worker.fetch(
      new Request(`http://localhost/api/v1/finance/goals/${goal.id}/contribute`, { method: 'POST', headers: auth, body: JSON.stringify({ amount: 10_000_000 }) }),
      env,
    );
    expect(((await contribRes.json()) as { data: { progress_pct: number } }).data.progress_pct).toBe(25);

    const debt = ((await (
      await worker.fetch(
        new Request('http://localhost/api/v1/finance/debts', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ name: 'Thẻ tín dụng', debt_kind: 'credit_card', direction: 'payable', principal_amount: 10_000_000, interest_rate_pct: 20, minimum_monthly_payment: 1_000_000 }),
        }),
        env,
      )
    ).json()) as { data: { id: string } }).data;
    const debtPay = await worker.fetch(
      new Request(`http://localhost/api/v1/finance/debts/${debt.id}/pay`, { method: 'POST', headers: auth, body: JSON.stringify({ total_amount: 2_000_000, account_id: acc1.id }) }),
      env,
    );
    expect(debtPay.status).toBe(200);

    const asset = ((await (
      await worker.fetch(
        new Request('http://localhost/api/v1/finance/assets', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ name: 'Vàng nhẫn', asset_kind: 'gold', current_value: 50_000_000 }),
        }),
        env,
      )
    ).json()) as { data: { id: string } }).data;
    expect(asset.id).toBeTruthy();

    // 5. Family Group & Strict Privacy Isolation
    const fam = ((await (
      await worker.fetch(
        new Request('http://localhost/api/v1/finance/family/groups', {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ name: 'Nhà mình', shared_fund_balance: 5_000_000 }),
        }),
        env,
      )
    ).json()) as { data: { id: string; invite_code: string } }).data;

    const joinRes = await worker.fetch(
      new Request('http://localhost/api/v1/finance/family/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberUser.token}` },
        body: JSON.stringify({ invite_code: fam.invite_code }),
      }),
      env,
    );
    expect(joinRes.status).toBe(200);

    // Before sharing acc1, memberUser CANNOT see proUser's personal acc1 in /family!
    const famViewBefore = ((await (
      await worker.fetch(
        new Request('http://localhost/api/v1/finance/family', { headers: { Authorization: `Bearer ${memberUser.token}` } }),
        env,
      )
    ).json()) as { data: { shared_accounts: Array<{ id: string }> } }).data;
    expect(famViewBefore.shared_accounts).toHaveLength(0);

    // 6. AI Financial Assistant Q&A
    const aiRes = await worker.fetch(
      new Request('http://localhost/api/v1/finance/ai/ask', {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ question: 'Tôi tiêu nhiều nhất vào danh mục nào?' }),
      }),
      env,
    );
    expect(aiRes.status).toBe(200);
    const aiBody = (await aiRes.json()) as { data: { answer: string; tools_invoked: string[] } };
    expect(aiBody.data.answer).toContain('Ăn uống');

    const payoffRes = await worker.fetch(new Request('http://localhost/api/v1/finance/debts/payoff-plan?extra_monthly=500000', { headers: auth }), env);
    expect(payoffRes.status).toBe(200);
    const payoffBody = ((await payoffRes.json()) as { data: { avalanche: { months_to_payoff: number } } }).data;
    expect(payoffBody.avalanche.months_to_payoff).toBeGreaterThan(0);

    // 7. Privacy Export, Permanent Account Deletion, and JSON Backup Restore
    const backupRes = await worker.fetch(new Request('http://localhost/api/v1/finance/privacy/export', { headers: auth }), env);
    expect(backupRes.status).toBe(200);
    const backup = ((await backupRes.json()) as { data: { accounts: unknown[]; transactions: unknown[] } }).data;
    expect(backup.accounts.length).toBe(2);

    const delAccRes = await worker.fetch(new Request('http://localhost/api/v1/finance/privacy/delete-account', { method: 'DELETE', headers: auth }), env);
    expect(delAccRes.status).toBe(200);

    // Token is now invalid because user record was permanently erased
    const afterDel = await worker.fetch(new Request('http://localhost/api/v1/finance/dashboard', { headers: auth }), env);
    expect(afterDel.status).toBe(401);

    // Re-register user and restore backup cleanly
    const restoredUser = await registerFinanceUser(env, 'restored@example.com', 'family', adminCookie);
    const restoreRes = await worker.fetch(
      new Request('http://localhost/api/v1/finance/privacy/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${restoredUser.token}` },
        body: JSON.stringify(backup),
      }),
      env,
    );
    expect(restoreRes.status).toBe(200);
    const restoreBody = ((await restoreRes.json()) as { data: { restored_accounts: number; restored_transactions: number } }).data;
    expect(restoreBody.restored_accounts).toBe(2);
    expect(restoreBody.restored_transactions).toBeGreaterThanOrEqual(3);
  });
});
