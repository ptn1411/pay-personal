import { beforeEach, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';
import { createMemoryD1 } from './helpers/d1-sqlite';

let env: Env;
let cookie: string;
const text = 'ACB: TK(VND) 123456789 +80,000 VND. Noi dung: DH7103. Ref: FT7103';

async function call(path: string, method = 'GET', data?: unknown, expected = 200) {
  const res = await worker.fetch(new Request('https://mail.test/api/' + path, {
    method, headers: { cookie, origin: 'https://mail.test', 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  }), env);
  const body = await res.text();
  expect(res.status, body).toBe(expected);
  return JSON.parse(body);
}

async function seed(id: number, status = 'skipped', channel = 'webhook', tx: number | null = null, preview = text) {
  const payload = channel === 'email' ? { kind: 'email', text: preview, from: 'notice@acb.com.vn' } : { message: preview };
  await env.DB.prepare(`INSERT INTO inbound_events(id,channel,external_event_id,status,received_at,
    sender,preview,payload_json,transaction_id) VALUES (?,?,?,?,?,'ACB',?,?,?)`)
    .bind(id, channel, 'evt-' + id, status, '2026-12-10', preview, JSON.stringify(payload), tx).run();
}

beforeEach(async () => {
  env = { DB: createMemoryD1(), ADMIN_PASSWORD: 'fixture-admin', SESSION_SECRET: 'fixture-session' } as Env;
  const login = await worker.fetch(new Request('https://mail.test/api/auth/login', {
    method: 'POST', body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    headers: { 'Content-Type': 'application/json' },
  }), env);
  cookie = login.headers.get('set-cookie')!.split(';')[0];
});

it('separates email and webhook, searches literal wildcards and scopes deletion to one box', async () => {
  await seed(1, 'confirmed', 'email', null, 'order_1%');
  await seed(2, 'confirmed', 'email', null, 'orderA123');
  await seed(3, 'skipped', 'email', null, 'order_1%');
  await seed(4, 'rejected_spoof');
  await seed(5, 'pending');
  const rows = await call('inbound-events?view=summary&channel=email&box=inbox&q=order_1%25');
  expect(rows.data).toMatchObject([{ id: 1, payload_json: null, has_body: true }]);
  expect((await call('inbound-events/1')).mail.text).toBe('order_1%');
  expect(JSON.parse((await call('inbound-events/4')).webhook_payload).message).toBe(text);
  expect((await call('inbound-events?box=spam&limit=1&offset=1')).data[0].id).toBe(3);
  for (const body of [{}, { ids: [], all: true, box: 'spam' }, { all: true }, { ids: [1.7] }]) {
    await call('inbound-events/bulk-delete', 'POST', body, 400);
  }
  const deleted = await call('inbound-events/bulk-delete', 'POST', { all: true, box: 'inbox', q: 'order_1%' });
  expect(deleted.deleted).toBe(1);
  await call('inbound-events/1', 'GET', undefined, 404);
  await call('inbound-events/2/mark-spam', 'POST');
  expect((await call('inbound-events?box=spam')).data).toHaveLength(3);
  await call('inbound-events/4/mark-spam', 'POST', {}, 409);
  await call('inbound-events/4/reparse', 'POST', {}, 409);
  await call('inbound-events/5', 'DELETE', undefined, 409);
  expect((await call('inbound-events/bulk-delete', 'POST', { all: true, box: 'spam' })).deleted).toBe(3);
  expect((await call('inbound-events')).data).toMatchObject([{ id: 5 }]);
});

it('does not duplicate a linked transaction and detaches all related messages after either kind of delete', async () => {
  await seed(1);
  const first = await call('inbound-events/1/reparse', 'POST');
  expect(first).toMatchObject({ status: 'processed', transaction: { amount: 80000 } });
  const id = first.transaction.id;
  await seed(2, 'duplicate', 'email', id);
  await seed(3, 'duplicate', 'webhook', id);
  await call('inbound-events/1/mark-spam', 'POST', {}, 409);
  expect((await call('inbound-events/1/reparse', 'POST')).status).toBe('already_linked');
  expect((await call('inbound-events/2', 'DELETE')).deleted_transactions).toBe(0);
  expect((await call('inbound-events/1')).data.transaction_id).toBe(id);
  await call('transactions/' + id, 'DELETE');
  for (const n of [1, 3]) {
    expect((await call('inbound-events/' + n)).data).toMatchObject({ status: 'skipped', transaction_id: null, processed_at: null });
  }
  const second = await call('inbound-events/1/reparse', 'POST');
  expect(second.status).toBe('processed');
  await call('transactions/bulk-delete', 'POST', { ids: [second.transaction.id] });
  expect((await call('inbound-events/1')).data.transaction_id).toBeNull();
  const third = await call('inbound-events/1/reparse', 'POST');
  await seed(4, 'duplicate', 'email', third.transaction.id);
  expect(await call('inbound-events/bulk-delete', 'POST', { ids: [1, 1], delete_transaction: true }))
    .toMatchObject({ deleted: 1, deleted_transactions: 1 });
  expect((await call('inbound-events/4')).data).toMatchObject({ status: 'skipped', transaction_id: null });
});

it('recovers stale links and uses AI only for the selected unlinked messages', async () => {
  const run = vi.fn().mockResolvedValue({ response: JSON.stringify({
    is_transaction: true, amount: '500k', transaction_type: 'credit', bank_code: 'VCB',
  }) });
  env.AI = { run } as unknown as Ai;
  await call('settings', 'PUT', { ai_fallback_enabled: true });
  await seed(1, 'processed', 'email', 999, 'Fixture 500k');
  await seed(2, 'rejected_spoof', 'email');
  expect((await call('inbound-events?box=spam&status=skipped')).data).toMatchObject([{ id: 1, transaction_id: null }]);
  expect(await call('inbound-events/bulk-reparse', 'POST', { ids: [1, 1, 2, 999] }))
    .toMatchObject({ total: 3, processed: 1, failed: 2 });
  expect(run).toHaveBeenCalledTimes(1);
  expect(await env.DB.prepare('SELECT amount FROM transactions').first('amount')).toBe(500000);
  await call('inbound-events/bulk-reparse', 'POST', { ids: Array.from({ length: 31 }, (_, i) => i + 1) }, 400);
  expect((await call('inbound-events/1?delete_transaction=1', 'DELETE')).deleted_transactions).toBe(1);
});

it('accepts one concurrent claim per message and rejects unscoped destructive actions', async () => {
  await seed(1);
  const submit = () => worker.fetch(new Request('https://mail.test/api/inbound-events/1/reparse', {
    method: 'POST', headers: { cookie, origin: 'https://mail.test' },
  }), env);
  const responses = await Promise.all([submit(), submit()]);
  expect(responses.map(r => r.status)).toContain(200);
  expect(await env.DB.prepare('SELECT COUNT(*) FROM transactions').first('COUNT(*)')).toBe(1);
  const unauth = await worker.fetch(new Request('https://mail.test/api/inbound-events/1', { method: 'DELETE' }), env);
  expect(unauth.status).toBe(401);
  expect((await call('inbound-events/1')).data.transaction_id).toBeTruthy();
});
