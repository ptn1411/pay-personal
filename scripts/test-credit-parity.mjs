// Run on a fresh, authenticated Miniflare/D1 instance from test-ledger-parity.
// All values are synthetic. Never send a real card number to the Worker.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function checkCreditCards({ mf, origin, cookie, api, db }) {
  const call = async (body, expected = 200, headers = {}) => {
    const res = await mf.dispatchFetch(origin + '/api/credit-cards', {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin, cookie, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.ok([expected].flat().includes(res.status), `/api/credit-cards expected ${expected}, got ${res.status}`);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    return { status: res.status, data: JSON.parse(text) };
  };
  const get = async () => (await call()).data.cards;
  const original = await api('preferences');
  const toggle = async (enabled) => {
    const prefs = await api('preferences');
    const ids = prefs.enabled_modules.filter((name) => name !== 'creditcards');
    if (enabled) ids.push('creditcards');
    const hidden = [...new Set([...prefs.nav_menu.hidden, 'creditcards'])];
    await api('preferences', { ...prefs, enabled_modules: ids, nav_menu: { ...prefs.nav_menu, hidden } });
  };
  const plan = { title: 'Demo', total_amount: 100001, total_months: 3, paid_months: 1, start_date: '2025-12-31' };
  const card = {
    issuer: 'Thẻ mẫu', nickname: 'Sinh hoạt', last4: '0031', credit_limit: 3000000,
    statement_day: 31, payment_due_day: 7, statement_month: '2025-12',
    billed_amount: 123001, unbilled_amount: 77, installments: [plan],
  };
  const save = { id: randomUUID(), action: 'save', revision: '', card };
  assert.ok(!original.enabled_modules.includes('creditcards'));
  await call(undefined, 401, { cookie: '' });
  await call(undefined, 403);
  await call(save, 403);
  const tables = ['bank_accounts', 'transactions', 'payment_allocations', 'inbound_events', 'webhook_deliveries'];
  const counts = () => Promise.all(tables.map((name) => db.prepare('SELECT count(*) AS n FROM ' + name).first('n')));
  const before = await counts();
  await toggle(true);
  assert.deepEqual(await get(), []);
  await call(save, [401, 403], { origin: 'https://cross-origin.test' });
  await call(save, 401, { cookie: '' });
  await call({ note: 'x'.repeat(16385) }, 413);
  await call({ ...save, extra: true }, 400);
  for (const change of [
    { cvv: 'demo' }, { last4: '12345' }, { nickname: 'Test 1234 5678' },
    { installments: [{ ...plan, start_date: '2025-02-29' }] },
    { installments: Array(17).fill(plan) }, { billed_amount: -1 },
  ]) await call({ ...save, card: { ...card, ...change } }, 400);
  assert.deepEqual(await get(), []);

  const created = (await call(save, 201)).data.card;
  assert.equal(created.id, save.id);
  assert.deepEqual(created.card, card);
  await call(save, 409);
  // A suffix must never act as a primary key. Racing edits cannot both win.
  const other = (await call({ ...save, id: randomUUID() }, 201)).data.card;
  assert.deepEqual((await get()).map((row) => row.id).sort(), [other.id, created.id].sort());
  const races = await Promise.all([123005, 134008].map((amount) =>
    call({ ...save, revision: created.revision, card: { ...card, billed_amount: amount } }, [200, 409])));
  assert.deepEqual(races.map(({ status }) => status).sort(), [200, 409]);
  const winner = races.find(({ status }) => status === 200).data.card;
  assert.notEqual(winner.revision, created.revision);
  const remove = { action: 'delete', id: save.id, revision: winner.revision };
  await call({ ...remove, revision: created.revision }, 409);
  await toggle(false);
  await call(undefined, 403);
  await call(remove, 403);
  await toggle(true);
  assert.deepEqual((await get()).find(({ id }) => id === save.id), winner);
  for (const view of [await api('data/export', {}), await api('settings'), await api('auth/me')]) {
    assert.ok(!JSON.stringify(view).includes(save.id), 'Private card exposed outside the card API');
  }
  assert.deepEqual((await call(remove)).data, { deleted: save.id });
  assert.deepEqual(await get(), [other]);
  await call({ action: 'delete', id: other.id, revision: other.revision });
  assert.deepEqual(await get(), []);
  assert.deepEqual(await counts(), before);
  await api('preferences', { ...original, revision: (await api('preferences')).revision });
  console.log('Cards: auth/origin, bounds, opt-in, same suffix, racing edits, retention and ledger isolation passed.');
}
