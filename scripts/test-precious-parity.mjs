// Uses only disposable Miniflare/D1 instances from test-ledger-parity.mjs.
// The module is opt-in and its private settings key must not enter ledger backups.
import assert from 'node:assert/strict';

export async function checkPrecious({ mf, origin, cookie, api, apply, db }) {
  const storage = 'manual_precious_holdings';
  const readRaw = () => db.prepare("SELECT value FROM settings WHERE key=?").bind(storage).first('value');
  const call = async (body, status = 200, headers = {}) => {
    const res = await mf.dispatchFetch(origin + '/api/precious', {
      method: body === undefined ? 'GET' : 'PUT',
      headers: { cookie, origin, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const data = await res.text();
    assert.ok([status].flat().includes(res.status), `/api/precious expected ${status}, received ${res.status}`);
    if (res.status === 200) assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    return { status: res.status, data: data ? JSON.parse(data) : null };
  };
  const read = async () => (await call()).data;
  const toggle = async (active) => {
    const prefs = await api('preferences');
    const ids = prefs.enabled_modules.filter((name) => name !== 'precious');
    if (active) ids.push('precious');
    return api('preferences', { ...prefs, enabled_modules: ids });
  };
  // Keep this isolated from older pinned TS comparison fixtures.
  const empty = { revision: '', holdings: [] };
  const first = { ...empty, holdings: [
    { asset_type: 'gold', unit: 'chỉ', quantity: '1,005', unit_price: '100' },
    { asset_type: 'silver', unit: 'kg', quantity: '2', unit_price: '100000' },
    { asset_type: 'fx', unit: 'USD', quantity: '100', unit_price: '24987' },
  ] };
  await call(undefined, 401, { cookie: '' });
  await call(undefined, 403);
  await call(first, 403);
  // Explicitly save the disabled state; a legacy backup without preferences retains the current ones.
  await toggle(false);
  const before = await api('data/export', {});
  assert.equal(await readRaw(), null);
  await toggle(true);
  assert.deepEqual(await read(), empty);
  await call(first, [401, 403], { origin: 'https://cross-origin.test' });
  await call(first, 401, { cookie: '' });
  await call({ ...first, extra: 'x'.repeat(8193) }, 413);
  await call({ ...first, holdings: Array(41).fill(first.holdings[0]) }, 400);
  await call({ ...first, holdings: [{ ...first.holdings[0], unit: 'USD' }] }, 400);
  assert.equal(await readRaw(), null);
  const writes = await Promise.all([call(first, [200, 409]), call(first, [200, 409])]);
  assert.deepEqual(writes.map((w) => w.status).sort(), [200, 409]);
  const saved = await read();
  assert.deepEqual(saved, writes.find((w) => w.status === 200).data);
  assert.match(saved.revision, /^[0-9a-f-]{36}$/);
  assert.deepEqual(saved.holdings, first.holdings.map((h) => ({ ...h, quantity: h.quantity.replace(',', '.') })));
  const changed = (await call({ ...saved, holdings: [first.holdings[2]] })).data;
  assert.notEqual(changed.revision, saved.revision);
  await call({ ...saved, holdings: [] }, 409);
  await toggle(false);
  await call(undefined, 403);
  await call({ ...changed, holdings: [] }, 403);
  await toggle(true);
  assert.deepEqual(await read(), changed);
  const after = await api('data/export', {});
  for (const [table, records] of Object.entries(before.tables)) {
    if (table !== 'settings') assert.deepEqual(after.tables[table], records, table);
  }
  assert.ok(!after.tables.settings.some((row) => row.key === storage));
  for (const view of [after, await api('auth/me'), await api('settings')]) {
    const raw = JSON.stringify(view);
    assert.ok(!raw.includes(storage) && !raw.includes(changed.revision), 'Private holdings leaked');
  }
  // A restore may replace UI preferences but must leave private holdings intact.
  await apply({ operation: 'restore', file: before });
  assert.deepEqual(JSON.parse(await readRaw()), changed);
  await call(undefined, 403);
  await toggle(true);
  assert.deepEqual(await read(), changed);
  const deleted = (await call({ ...changed, holdings: [] })).data;
  await call({ ...changed, holdings: [] }, 409);
  assert.deepEqual(await read(), deleted);
  assert.deepEqual(deleted.holdings, []);
  await toggle(false);
  console.log('Assets: auth/origin, size/validation, CAS, opt-in, edit/delete, ledger isolation and restore passed.');
}
