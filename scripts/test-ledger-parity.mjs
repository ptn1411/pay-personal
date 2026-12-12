// Build WASM first. Optionally pass a separate TypeScript checkout as argv[2].
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const { unstable_splitSqlQuery: splitSql } = require('wrangler');
const tooling = createRequire(require.resolve('wrangler'));
const { Miniflare, convertV4MiniflareOptions } = tooling('miniflare');
const { build } = tooling('esbuild');
const origin = 'https://ledger.test';
const instances = [];

async function runtime(dir, rust) {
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
  const mf = new Miniflare(await convertV4MiniflareOptions({
    modules, compatibilityDate: '2026-04-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: ['DB'], r2Buckets: ['BACKUP_R2'],
    bindings: { ADMIN_PASSWORD: password, SESSION_SECRET: randomUUID(), INGEST_SECRET: randomUUID() },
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
  return { db, api, apply, password };
}

async function checkFilters({ api }) {
  assert.equal((await api('transactions?tag_ids=1,2&tag_mode=any')).total, 2);
  assert.equal((await api('transactions?tag_ids=1,2&tag_mode=all')).total, 1);
  assert.equal((await api('transactions?tag_id=2')).total, 1);
  const csv = await api('transactions/export.csv?tag_ids=1,2&tag_mode=all');
  assert.match(csv, /Fixture one/);
  assert.doesNotMatch(csv, /Fixture two/);
}

try {
  const ts = await runtime(process.argv[2] ? resolve(process.argv[2]) : root, false);
  const rust = await runtime(root, true);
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
  assert.deepEqual(restored.tables, file.tables);
  assert.equal(restored.checksum, file.checksum);
  assert.deepEqual((await rust.api('auth/me')).preferences, saved);
  await rust.api('debts', undefined, 403);
  await checkFilters(rust);
  assert.equal((await rust.api('transactions/import', statement)).skipped, 2);
  const extra = { ...statement, rows: [{ ...statement.rows[0], ref: 'three', amount: 35000 }] };
  assert.equal((await rust.api('transactions/import', extra)).inserted, 1);
  assert.equal((await rust.api('transactions')).total, 3);
  const lock = { enabled: true, domains: ['ledger.test'] };
  await rust.api('data/domains', { ...lock, password: rust.password });
  assert.deepEqual(await rust.api('data/domains'), lock);
  await rust.api('preferences', { ...saved, enabled_modules: [...saved.enabled_modules, 'debts'] });
  await rust.api('debts');
  await rust.apply({ operation: 'reset', groups: ['tags'] });
  const updated = await rust.api('data/export', {});
  assert.equal(updated.tables.transaction_tag_links.length, 0);
  assert.equal(updated.tables.transaction_tags.length, 0);
  assert.equal(updated.tables.transactions.length, 3);
  await ts.apply({ operation: 'restore', file: updated });
  assert.equal((await ts.api('data/export', {})).checksum, updated.checksum);
  assert.equal((await ts.api('data/domains')).enabled, false);
  console.log('TS -> Rust -> TS passed: snapshots, preferences, modules, import, tags, CSV, domains and reset.');
} finally {
  await Promise.all(instances.map((mf) => mf.dispose()));
}
