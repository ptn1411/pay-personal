import { readFileSync } from 'node:fs';
import { describe, expect, it, beforeEach } from 'vitest';
import { createMemoryD1 } from './helpers/d1-sqlite';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { STAFF_SCHEMA } from '../src/worker/staff-schema';
import type { StaffAdminUser, StaffHistory } from '../src/shared/staff';

const A = '0001236789', B = '0004566789';
const temp = 'test-only-temporary-1234';
const password = 'synthetic-final-12345';
const users = '/api/admin/staff/users', auth = '/api/staff/auth/', history = '/api/staff/history';
const base = 'https://shop.example';
let env: Env;
let admin: string;
function call(path: string, cookie = '', body?: object, headers: Record<string, string> = {}) {
  return worker.fetch(new Request(base + path, {
    method: body ? 'POST' : 'GET',
    headers: { cookie, origin: base, 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
}
function extract(res: Response) { return res.headers.get('set-cookie')!.split(';')[0]; }
async function list() { return ((await (await call(users, admin)).json()) as { users: StaffAdminUser[] }).users; }
async function create(username: string, account_ids: number[]) {
  expect((await call(users, admin, { username, password: temp, account_ids })).status).toBe(201);
}
async function login(username: string, pwd = password) {
  const res = await call(auth + 'login', '', { username, password: pwd });
  expect(res.status).toBe(200);
  expect(res.headers.get('set-cookie')).toMatch(/^pp_staff_sid=[0-9a-f]{64}; Path=\/api\/staff; HttpOnly; SameSite=Strict; .*Secure/);
  expect(await res.json()).toEqual({ username, must_change: pwd === temp });
  return extract(res);
}
async function provision(username: string, account_ids: number[]) {
  await create(username, account_ids);
  const first = await login(username, temp);
  expect((await call(history, first)).status).toBe(403);
  expect((await call(auth + 'password', first, { current_password: temp, password })).status).toBe(200);
  expect((await call(history, first)).status).toBe(401);
  return login(username);
}
async function feed(cookie: string, query = '') {
  const res = await call(history + query, cookie);
  expect(res.status).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return await res.json() as StaffHistory;
}
async function ingest(id: number, accountNumber: string, amount: number, extra = {}) {
  const res = await call('/api/ingest/webhook', '', {
    id, gateway: 'Vietcombank', accountNumber, referenceCode: 'TESTREF' + id,
    transferType: 'in', transferAmount: amount, content: 'PRIVATE balance 345000', accumulated: 345000,
    ...extra,
  }, { 'X-Api-Key': env.INGEST_SECRET! });
  expect(res.status).toBe(200);
  return (await res.json() as { status: string }).status;
}

beforeEach(async () => {
  env = {
    DB: createMemoryD1(), STAFF_ACCOUNTS_ENABLED: 'true', ADMIN_PASSWORD: 'synthetic-admin-password',
    SESSION_SECRET: 'synthetic-secret-signing-key', INGEST_SECRET: 'fake-ingest-source',
  };
  const res = await call('/api/auth/login', '', { password: env.ADMIN_PASSWORD });
  expect(res.status).toBe(200);
  admin = extract(res);
  for (const number of [A, B]) {
    await env.DB.prepare(`INSERT INTO bank_accounts (bank_code,bank_bin,bank_name,account_number,account_holder)
      VALUES ('VCB','970436','Vietcombank',?,'TEST')`).bind(number).run();
  }
});

describe('Opt-in named staff accounts', () => {
  it('keeps bootstrap aligned and migrations safe to reapply; without opt-in no new route or proofs', async () => {
    const sql = readFileSync(new URL('../migrations/0017_staff_accounts.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    expect(sql.replace(/^--.*$/gm, '').split(';').map(s => s.trim()).filter(Boolean)).toEqual(STAFF_SCHEMA);
    await env.DB.exec(sql);
    delete env.STAFF_ACCOUNTS_ENABLED;
    expect((await call(users, admin)).status).toBe(404);
    expect((await call(auth + 'me', admin)).status).toBe(404);
    await ingest(1, A, 1234);
    expect(await env.DB.prepare('SELECT COUNT(*) FROM staff_credit_proofs').first('COUNT(*)')).toBe(0);
  });

  it('isolates same-bank, same-tail accounts; excludes historic, late, masked, duplicate, debit, simulated and unproven rows', async () => {
    expect(await ingest(1, A, 900)).toBe('processed');
    const lan = await provision('lan', [1]), minh = await provision('minh', [2]);
    expect(await ingest(2, A, 100000)).toBe('processed');
    expect(await ingest(3, A, 50000)).toBe('processed');
    expect(await ingest(3, A, 50000)).toBe('duplicate');
    expect(await ingest(4, B, 90000)).toBe('processed');
    await ingest(5, A, 70000, { transactionDate: '2020-01-01 10:00:00' });
    await ingest(6, '******6789', 80000);
    await ingest(7, A, 12000, { transferType: 'out' });
    const sim = await call('/api/sandbox/simulate', admin, {
      mode: 'webhook', commit: true, staffIngress: true,
      webhook_payload: { gateway: 'VCB', accountNumber: A, transferAmount: 87654, id: 9001, staffIngress: true },
    });
    expect(sim.status).toBe(200);
    for (const source of ['manual','debt','webhook','email']) {
      await env.DB.prepare(`INSERT INTO transactions (bank_code,bank_name,account_number,source,amount,transaction_date)
        VALUES ('VCB','Vietcombank',?,?,2222,?)`).bind(A, source, new Date().toISOString()).run();
    }
    const data = await feed(admin + '; ' + lan, '?account_id=2');
    expect(data.rows.map(t => t.amount)).toEqual([50000, 100000]);
    expect(Object.keys(data.rows[0]).sort()).toEqual(['account_id','amount','bank_code','booked_at','last_four']);
    expect(data.rows.every(t => t.account_id === 1 && t.last_four === '6789')).toBe(true);
    expect((await feed(minh)).rows.map(t => t.amount)).toEqual([90000]);
    await env.DB.prepare('UPDATE bank_accounts SET account_number=? WHERE id=1').bind('0008765432').run();
    expect((await feed(lan)).rows).toHaveLength(0);
  });

});
