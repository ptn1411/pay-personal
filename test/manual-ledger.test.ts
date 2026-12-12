import { beforeEach, expect, it } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { createMemoryD1 } from './helpers/d1-sqlite';

let env: Env;
let cookie: string;
async function call(path: string, method = 'GET', data?: unknown, expected = 200) {
  const res = await worker.fetch(new Request('https://ledger.test/api/' + path, {
    method, headers: { cookie, origin: 'https://ledger.test', 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }), env);
  const body = await res.text();
  expect(res.status, body).toBe(expected);
  return JSON.parse(body);
}

beforeEach(async () => {
  env = { DB: createMemoryD1(), ADMIN_PASSWORD: 'fixture-admin', SESSION_SECRET: 'fixture-session' } as Env;
  const login = await worker.fetch(new Request('https://ledger.test/api/auth/login', {
    method: 'POST', body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    headers: { 'Content-Type': 'application/json' },
  }), env);
  cookie = login.headers.get('set-cookie')!.split(';')[0];
});
const credit = { transaction_type: 'credit', amount: 150000 };
const add = async (data: object) => (await call('transactions', 'POST', data, 201)).data;
const accounts = async () => (await call('known-accounts')).data;

it('records cash and bank entries in VN time without creating orders or sending webhooks', async () => {
  expect((await call('dashboard')).data.today_debit).toBe(0);
  const tx = await add({ transaction_type: 'debit', amount: 58000 });
  expect(tx).toMatchObject({
    amount: 58000, bank_code: 'CASH', account_number: null, description: 'Chi tiền thủ công',
    order_id: null, source: 'manual', webhook_status: 'no_endpoint', deliveries: [],
  });
  await add({ transaction_type: 'debit', amount: 12000, exclude_from_report: true });
  expect((await call('dashboard')).data.today_debit).toBe(58000);
  const bank = await add({ ...credit, bank_code: 'acb', transaction_date: '2026-10-01T01:15', sender_name: '  An ' });
  expect(bank).toMatchObject({ bank_code: 'ACB', transaction_date: '2026-09-30T18:15:00.000Z', sender_name: 'An' });
  expect((await call('transactions?source=manual')).total).toBe(3);
  expect(await accounts()).toEqual([]);
});

it('keeps aliases scoped to a bank and never promotes history to receiving accounts', async () => {
  await call('bank-accounts', 'POST', {
    bank_code: 'VCB', account_number: '00123456789', account_holder: 'TEST', aliases: ['Quỹ nhà'], is_default: true,
  }, 201);
  await call('settings', 'PUT', { report_exclude_rules: [{ bank_code: 'VCB', account_number: '00123456789' }] });
  const saved = await add({ ...credit, bank_code: 'Vietcombank', account_number: 'quy nha' });
  expect(saved).toMatchObject({ bank_code: 'VCB', account_number: '00123456789', exclude_from_report: true });
  const other = await add({ ...credit, bank_code: 'ACB', account_number: 'quy nha' });
  expect(other).toMatchObject({ bank_code: 'ACB', account_number: 'quynha', exclude_from_report: false });
  const a = await add({ ...credit, bank_code: 'ACB', account_number: '001.234-56789' });
  const b = await add({ ...credit, bank_code: 'ACB', account_number: '00123456789' });
  expect(await accounts()).toMatchObject([
    { bank_code: 'VCB', account_number: '00123456789', aliases: ['Quỹ nhà'], is_saved: true, is_default: true },
    { bank_code: 'ACB', account_number: '00123456789', is_saved: false },
    { bank_code: 'ACB', account_number: 'quynha', is_saved: false },
  ]);
  expect((await call('bank-accounts')).data).toHaveLength(1);
  await call('transactions/' + a.id, 'DELETE');
  expect(await accounts()).toHaveLength(3);
  await call('transactions/' + b.id, 'DELETE');
  expect(await accounts()).toHaveLength(2);
});

it('rejects invalid manual entries without silently changing their amount, type or date', async () => {
  for (const patch of [
    { amount: 0 }, { amount: -15 }, { amount: 1.5 }, { amount: '500k' }, { amount: 1e13 },
    { transaction_type: 'other' }, { transaction_type: undefined }, { transaction_date: 'invalid' },
    { exclude_from_report: 'false' }, { account_number: '123456789' }, { bank_code: 4 },
  ]) {
    await call('transactions', 'POST', { ...credit, ...patch }, 400);
  }
  expect((await call('transactions')).total).toBe(0);
  cookie = '';
  await call('transactions', 'POST', credit, 401);
  await call('known-accounts', 'GET', undefined, 401);
});
