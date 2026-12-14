// Build WASM first. Pass a pinned TypeScript checkout or explicitly select --embedded.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCommerce } from './test-commerce-parity.mjs';
import { checkNamedStaff } from './test-named-staff.mjs';
import { checkCreditCards } from './test-credit-parity.mjs';
import { checkPrecious } from './test-precious-parity.mjs';
import { ledgerReference } from './ledger-reference.mjs';

const reference = ledgerReference(process.argv[2]);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const allocations = (await readdir(join(root, 'migrations'))).includes('0015_payment_allocations.sql');
const require = createRequire(import.meta.url);
const { unstable_splitSqlQuery: splitSql } = require('wrangler');
const tooling = createRequire(require.resolve('wrangler'));
const { Miniflare, convertV4MiniflareOptions } = tooling('miniflare');
const { build } = tooling('esbuild');
const origin = 'https://ledger.test';
const instances = [];

async function runtime(dir, rust, staff = false) {
  const entry = await build({
    entryPoints: [join(dir, 'src/worker', rust ? 'rust-entry.js' : 'index.ts')],
    platform: 'browser', format: 'esm', target: 'esnext', bundle: true, write: false,
    external: ['cloudflare:*', 'node:*', '*.wasm'],
  });
  const modules = [{ type: 'ESModule', path: 'worker.js', contents: entry.outputFiles[0].text }];
  if (rust) modules.push({
    type: 'CompiledWasm', path: 'index_bg.wasm',
    contents: await readFile(join(dir, 'crates/pay-worker/build/index_bg.wasm')),
  });
  const password = randomUUID();
  const ingest = randomUUID();
  const mf = new Miniflare(await convertV4MiniflareOptions({
    modules, compatibilityDate: '2026-04-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'], r2Buckets: ['BACKUP_R2'],
    bindings: { ADMIN_PASSWORD: password, SESSION_SECRET: randomUUID(), INGEST_SECRET: ingest,
      ...(staff && { STAFF_ACCOUNTS_ENABLED: 'true' }) },
    outboundService: async () => new Response('offline', { status: 503 }),
  }));
  instances.push(mf);
  const db = await mf.getD1Database('DB');
  const migrations = join(dir, 'migrations');
  for (const file of (await readdir(migrations)).filter((n) => n.endsWith('.sql')).sort()) {
    const statements = splitSql(await readFile(join(migrations, file), 'utf8'));
    await db.batch(statements.map((sql) => db.prepare(sql)));
  }
  let cookie = '';
  async function api(path, body, status = 200) {
    const method = body === undefined ? 'GET' : path === 'preferences' ? 'PUT' : 'POST';
    const res = await mf.dispatchFetch(origin + '/api/' + path, {
      method, headers: { origin, cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, status, `${rust ? 'Rust' : 'TS'} ${method} ${path} returned ${res.status}: ${text.slice(0, 150)}`);
    if (path === 'auth/login') cookie = res.headers.get('set-cookie').split(';')[0];
    return path.includes('export.csv') ? text : JSON.parse(text);
  }
  await api('auth/login', { password });
  async function apply(change) {
    const { digest } = await api('data/preview', change);
    await api('data/apply', { ...change, digest, confirm: change.operation.toUpperCase(), password });
  }
  return { db, api, apply, password, mf, cookie, ingest, origin };
}

async function checkFilters({ api }) {
  assert.equal((await api('transactions?tag_ids=1,2&tag_mode=any')).total, 2);
  assert.equal((await api('transactions?tag_ids=1,2&tag_mode=all')).total, 1);
  assert.equal((await api('transactions?tag_id=2')).total, 1);
  const csv = await api('transactions/export.csv?tag_ids=1,2&tag_mode=all');
  assert.match(csv, /Fixture one/);
  assert.doesNotMatch(csv, /Fixture two/);
}

// Exercise the actual Axum admin boundary and the request-scoped preferences
// bridge. A menu item can be hidden without disabling its module or its API.
async function checkMenu({ mf, origin, api, cookie }, current) {
  const anon = await mf.dispatchFetch(origin + '/api/auth/me');
  assert.equal(anon.status, 200);
  assert.equal((await anon.json()).preferences, null);
  const guest = await mf.dispatchFetch(origin + '/api/preferences');
  assert.equal(guest.status, 401);
  await guest.text();
  const crossOrigin = await mf.dispatchFetch(origin + '/api/preferences', {
    method: 'PUT', headers: { cookie, origin: 'https://other.test', 'content-type': 'application/json' },
    body: JSON.stringify(current),
  });
  assert.equal(crossOrigin.status, 403);
  await crossOrigin.text();

  const updated = await api('preferences', {
    ...current,
    nav_menu: { order: ['transactions', 'dashboard'], hidden: ['debts', 'settings', 'dashboard'] },
  });
  assert.deepEqual(updated.nav_menu.order.slice(0, 2), ['transactions', 'dashboard']);
  assert.deepEqual(updated.nav_menu.hidden, ['debts']);
  assert.deepEqual(updated.enabled_modules, current.enabled_modules);
  assert.deepEqual((await api('auth/me')).preferences, updated);
  await api('preferences', current, 409);
  // Old tabs do not send nav_menu. Saving one must retain the new layout.
  const { nav_menu, ...oldTab } = updated;
  const saved = await api('preferences', oldTab);
  assert.deepEqual(saved.nav_menu, nav_menu);
  assert.deepEqual((await api('auth/me')).preferences, saved);
  await api('debts');
}

try {
  // The older reference branch has neither optional module. Run these
  // tests on the actual Rust Worker with an independent disposable ledger.
  const tools = await runtime(root, true);
  await checkCreditCards(tools); // Restores the initial preferences.
  await checkPrecious(tools);
  const off = await runtime(root, true);
  await off.api('admin/staff/users', undefined, 404);
  await off.api('staff/history', undefined, 404);
  await checkNamedStaff(await runtime(root, true, true));
  const ts = await runtime(reference.dir, false);
  const rust = off;
  const fresh = await rust.api('preferences');
  assert.deepEqual(fresh.enabled_modules, ['debts', 'voice', 'billing', 'qrdisplay']);
  assert.deepEqual(fresh.nav_menu.hidden, []);
  assert.ok(fresh.nav_menu.order.includes('settings') && fresh.nav_menu.order.includes('dashboard'));
  const prefs = await ts.api('preferences');
  prefs.dashboard_layout.hidden = ['guide'];
  prefs.mobile_quick_nav = [{ id: 'transactions', alias: 'Sổ' }];
  prefs.enabled_modules = prefs.enabled_modules.filter((id) => id !== 'debts');
  const saved = await ts.api('preferences', prefs);
  await ts.db.prepare(`INSERT INTO bank_accounts
    (id,bank_code,bank_bin,bank_name,account_number,account_holder,created_at)
    VALUES (1,'VCB','970436','VCB','001','TEST','2026-12-01')`).run();
  const statement = {
    accountId: 1, number: '001', bank: 'VCB', commit: true,
    rows: ['one', 'two'].map((ref, i) => ({
      line: i + 2, amount: 10000 + i, date: '2026-12-12T00:00:00.000Z',
      memo: 'Fixture ' + ref, type: 'credit', ref, hidden: false,
    })),
  };
  assert.equal((await ts.api('transactions/import', statement)).inserted, 2);
  await ts.db.batch([
    ts.db.prepare("INSERT INTO transaction_tags (id,name) VALUES (1,'A'),(2,'B')"),
    ts.db.prepare('INSERT INTO transaction_tag_links (transaction_id,tag_id) VALUES (1,1),(1,2),(2,1)'),
  ]);
  await checkFilters(ts);
  const file = await ts.api('data/export', {});
  await rust.apply({ operation: 'restore', file });
  const restored = await rust.api('data/export', {});
  const expected = reference.legacy ? { ...file.tables, payment_allocations: [] } : file.tables;
  assert.deepEqual(restored.tables, expected);
  for (const snapshot of [file, restored]) {
    assert.equal(snapshot.checksum, createHash('sha256').update(JSON.stringify(snapshot.tables)).digest('hex'));
  }
  if (!reference.legacy) assert.equal(restored.checksum, file.checksum);
  // Older TS backups do not store nav_menu. Only the API projection adds
  // the default; the exact stored tables and checksum are still checked above.
  const projected = Object.hasOwn(saved, 'nav_menu') ? saved : { ...saved, nav_menu: fresh.nav_menu };
  assert.deepEqual((await rust.api('auth/me')).preferences, projected);
  await rust.api('debts', undefined, 403);
  await checkFilters(rust);
  assert.equal((await rust.api('transactions/import', statement)).skipped, 2);
  const extra = { ...statement, rows: [{ ...statement.rows[0], ref: 'three', amount: 35000 }] };
  assert.equal((await rust.api('transactions/import', extra)).inserted, 1);
  assert.equal((await rust.api('transactions')).total, 3);
  const lock = { enabled: true, domains: ['ledger.test'] };
  await rust.api('data/domains', { ...lock, password: rust.password });
  assert.deepEqual(await rust.api('data/domains'), lock);
  const reenabled = await rust.api('preferences', { ...saved, enabled_modules: [...saved.enabled_modules, 'debts'] });
  await checkMenu(rust, reenabled);
  await rust.apply({ operation: 'reset', groups: ['tags'] });
  const updated = await rust.api('data/export', {});
  assert.equal(updated.tables.transaction_tag_links.length, 0);
  assert.equal(updated.tables.transaction_tags.length, 0);
  assert.equal(updated.tables.transactions.length, 3);
  if (allocations) assert.deepEqual(updated.tables.payment_allocations, []);
  if (reference.legacy) {
    console.log('Legacy TS -> Rust WASM passed: original tables preserved, no fabricated allocations.');
  } else {
    let reverse = updated;
    if (allocations) {
      // Replay a split across two synthetic bank records, not just an empty table.
      await rust.db.batch([
        rust.db.prepare(`INSERT INTO payment_links
          (id,slug,order_code,title,expected_amount,bank_code,bank_bin,bank_name,account_number,account_holder,created_at,updated_at)
          VALUES (1,'fixture','DH101','Fixture',150000,'VCB','970436','VCB','001','TEST','2026-12-01','2026-12-01')`),
        rust.db.prepare(`INSERT INTO transactions
          (id,order_id,bank_code,bank_name,account_number,transaction_date,amount,source)
          VALUES (4,'DH101','VCB','VCB','001','2026-12-01',100000,'email'),
                 (5,'DH101','VCB','VCB','001','2026-12-02',50000,'email')`),
        rust.db.prepare(`INSERT INTO payment_allocations(transaction_id,payment_link_id,amount,created_at)
          VALUES (4,1,100000,'2026-12-01'),(5,1,50000,'2026-12-02')`),
      ]);
      reverse = await rust.api('data/export', {});
      assert.equal(reverse.tables.payment_links[0].paid_amount, 150000);
      assert.equal(reverse.tables.payment_links[0].status, 'paid');
      assert.equal(reverse.tables.payment_allocations.length, 2);
    }
    await ts.apply({ operation: 'restore', file: reverse });
    const returned = await ts.api('data/export', {});
    assert.deepEqual(returned.tables, reverse.tables);
    assert.equal(returned.checksum, reverse.checksum);
    assert.equal((await ts.api('data/domains')).enabled, false);
    if (allocations) {
      assert.deepEqual(await checkCommerce(ts), await checkCommerce(rust));
      console.log('TS and Rust WASM passed: commerce CLI, payment-link API, public checkout and split credits.');
    }
    console.log('TS -> Rust WASM -> TS passed: snapshots, preferences, modules, import, tags, CSV, domains and reset.');
  }
} finally {
  await Promise.all(instances.map((mf) => mf.dispose()));
}
