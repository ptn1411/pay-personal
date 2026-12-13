import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Run against the built Rust Worker, with isolated D1 and no external services.
export async function checkNamedStaff({ mf, origin, db, cookie: admin, ingest }) {
  const users = 'admin/staff/users', auth = 'staff/auth/', history = 'staff/history';
  const temp = randomUUID(), password = randomUUID();
  const a = '0001236789', b = '0004566789';
  async function call(path, cookie = '', body, expected = 200, headers = {}) {
    const res = await mf.dispatchFetch(origin + '/api/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin, cookie, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, expected, path + ' returned ' + res.status);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return { data: await res.json(), setCookie: res.headers.get('set-cookie') };
  }
  async function login(username, pwd = password) {
    const { data, setCookie } = await call(auth + 'login', '', { username, password: pwd });
    assert.deepEqual(data, { username, must_change: pwd === temp });
    assert.match(setCookie, /^pp_staff_sid=[0-9a-f]{64}; Path=\/api\/staff; HttpOnly; SameSite=Strict; .*Secure/);
    return setCookie.split(';')[0];
  }
  async function provision(username, account_ids) {
    await call(users, admin, { username, account_ids, password: temp }, 201);
    const first = await login(username, temp);
    await call(history, first, undefined, 403);
    await call(auth + 'password', first, { current_password: temp, password });
    await call(history, first, undefined, 401);
    return login(username);
  }
  async function deposit(id, accountNumber, transferAmount, extra = {}) {
    const { data } = await call('ingest/webhook', '', {
      id, accountNumber, transferAmount, gateway: 'Vietcombank', referenceCode: 'TESTREF' + id,
      transferType: 'in', content: 'PRIVATE memo', accumulated: 9000000, ...extra,
    }, 200, { 'X-Api-Key': ingest });
    return data.status;
  }
  for (const number of [a, b]) {
    await db.prepare(`INSERT INTO bank_accounts(bank_code,bank_name,bank_bin,account_number,account_holder,created_at)
      VALUES('VCB','Vietcombank','970436',?,'TEST','2026-01-01T00:00:00.000Z')`).bind(number).run();
  }
  await call(users, '', undefined, 401);
  await call(users, admin, {}, 403, { origin: 'https://other.test' });
  await call(auth + 'login', '', {}, 403, { origin: 'https://other.test' });
  await call(auth + 'login', '', {}, 415, { 'content-type': 'text/plain' });
  await call(auth + 'login', '', { username: 'a'.repeat(8192) }, 413);
  await call(history, admin, undefined, 401, { 'X-Staff-Token': 'not-a-session' });
  await call(users, admin, { username: 'lan', password: temp, account_ids: [999] }, 400);
  assert.equal(await deposit(1, a, 5000), 'processed');
  const lan = await provision('lan', [1]), minh = await provision('minh', [2]);
  await call(users, admin, { username: 'LAN', password: temp, account_ids: [] }, 409);
  await call(users, lan, undefined, 401);
  await call('staff/feed', lan, undefined, 401);
  await call('dashboard', lan, undefined, 401);
  await call('system/diagnostics', lan, undefined, 401);
  const diagnostics = (await call('system/diagnostics', admin)).data.data;
  assert.equal(diagnostics.bank_accounts_count, 2);
  assert.equal(diagnostics.active_webhooks_count, 0);
  assert.equal(typeof diagnostics.fts5_active, 'boolean');
  assert.equal(typeof diagnostics.universal_active_rules_count, 'number');
  assert.ok(!JSON.stringify(diagnostics).includes(a));
  assert.ok(!JSON.stringify(diagnostics).includes(b));
  assert.equal(await deposit(2, a, 51000), 'processed');
  assert.equal(await deposit(2, a, 51000), 'duplicate');
  await deposit(3, b, 62000);
  await deposit(4, a, 8000, { transferType: 'out' });
  await deposit(5, a, 9000, { transactionDate: '2020-01-01 10:00:00' });
  await deposit(6, '******6789', 12000);
  await call('sandbox/simulate', admin, { mode: 'webhook', commit: true, staffIngress: true,
    webhook_payload: { gateway: 'VCB', accountNumber: a, transferAmount: 87654, id: 9001, staffIngress: true } });
  const feed = async (sid) => (await call(history + '?account_id=2', sid)).data.rows;
  const rows = await feed(admin + '; ' + lan);
  assert.deepEqual(rows.map(row => row.amount), [51000]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['account_id', 'amount', 'bank_code', 'booked_at', 'last_four']);
  assert.equal(rows[0].last_four, '6789');
  assert.deepEqual((await feed(minh)).map(row => row.amount), [62000]);
  const list = async () => (await call(users, admin)).data.users;
  const other = await login('lan');
  const [user] = await list();
  assert.equal(user.sessions.length, 2);
  assert.doesNotMatch(JSON.stringify(user), /hash|password|token/);
  const update = (action, body = {}) => call(users + '/' + user.id + '/' + action, admin, body);
  await update('revoke', { session_id: user.sessions[0].id });
  await call(history, lan, undefined, 401);
  assert.equal((await feed(other)).length, 1);
  await update('grants', { account_ids: [] });
  await call(history, other, undefined, 401);
  await update('grants', { account_ids: [1] });
  const again = await login('lan');
  assert.deepEqual(await feed(again), []);
  await update('reset-password', { password: temp });
  await call(history, again, undefined, 401);
  const reset = await login('lan', temp);
  await call(history, reset, undefined, 403);
  await update('disable');
  await call(auth + 'me', reset, undefined, 401);
  await call(auth + 'login', '', { username: 'lan', password: temp }, 401);
  await db.prepare("UPDATE bank_accounts SET account_number='0008765432' WHERE id=2").run();
  assert.deepEqual(await feed(minh), []);
  assert.match((await call(auth + 'logout', minh, {})).setCookie, /Max-Age=0/);
  await call(history, minh, undefined, 401);
  const renewed = await login('minh');
  await db.prepare("UPDATE staff_sessions SET expires_at='2000-01-01T00:00:00.000Z'").run();
  await call(history, renewed, undefined, 401);
  console.log('Named staff WASM: access, scoped receipts, redaction and revocation passed.');
}
