import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const root = dirname(dirname(here));
// The reviewed TypeScript 1.4.0 baseline. Never resolve a moving branch by default.
const baseline = '93a81ec8019d87e0df61fa9867e48666caac1fba';
const staffMigration = 'd1b64b0b0c00b260f1c0cacee1e02cac2652aa49513971194892c170d15c35a5';
const iphoneMigration = 'cc5978bba0b9bf6a53e1e18fa374fbbac35309db89aa490b39c80edc1ab56a62';
const sha = process.env.TS_PARITY_SHA ?? baseline;
assert.match(sha, /^[0-9a-f]{40}$/, 'TS_PARITY_SHA must be a full lowercase commit SHA');

if (process.argv[1] === here) console.log('sha=' + sha);

export function ledgerReference(arg) {
  if (arg === '--embedded') {
    console.log('Embedded TS vs Rust WASM smoke test only (not independent branch parity).');
    return { dir: root, legacy: false };
  }
  assert.ok(arg, 'Pass a clean independent TypeScript checkout path, or --embedded for the local smoke test.');
  const dir = realpathSync(arg);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  assert.notEqual(dir, realpathSync(root), 'Expected an independent TypeScript checkout');
  assert.equal(realpathSync(git('rev-parse', '--show-toplevel')), dir, 'Pass the checkout root');
  assert.equal(git('rev-parse', 'HEAD'), sha, 'TypeScript checkout does not match TS_PARITY_SHA');
  assert.ok(!git('status', '--porcelain'), 'TypeScript checkout must be clean');
  const read = (base, file) => readFileSync(join(base, file), 'utf8').replace(/\r\n/g, '\n');
  const pkg = (base) => JSON.parse(read(base, 'package.json'));
  assert.equal(pkg(dir).name, pkg(root).name, 'Wrong reference project');
  assert.equal(pkg(dir).version, pkg(root).version, 'Mismatched release versions');
  assert.equal(JSON.parse(read(dir, 'wrangler.jsonc')).main, 'src/worker/index.ts', 'Expected TS worker');

  const migrations = (base) => readdirSync(join(base, 'migrations')).filter((n) => n.endsWith('.sql')).sort();
  const ts = migrations(dir);
  const rust = migrations(root);
  // The same device inbox follows the TS-only cashier pilot. Verify both
  // versions before comparing the shared ledger, including on Windows.
  const checkInbox = (base, files, name) => {
    assert.equal(files.at(-1), name, 'Unexpected device migration order');
    const digest = createHash('sha256').update(read(base, join('migrations', name))).digest('hex');
    assert.equal(digest, iphoneMigration, 'Unreviewed iPhone migration');
    files.pop();
  };
  checkInbox(root, rust, '0016_iphone_devices.sql');
  if (sha !== baseline) checkInbox(dir, ts, '0017_iphone_devices.sql');
  // Only the reviewed 0014 -> 0015 transition supports one-way import.
  const allocations = rust.length === 15 && rust[14] === '0015_payment_allocations.sql';
  const legacy = sha === baseline && ts.length === 14 && allocations;
  // Paired 0015 ledgers may also have the reviewed, TS-only cashier pilot.
  // Do not accept arbitrary files with the same name, or claim cashier parity.
  if (allocations && ts.length === 16 && ts[15] === '0016_staff_accounts.sql') {
    const digest = createHash('sha256').update(read(dir, join('migrations', ts[15]))).digest('hex');
    assert.equal(digest, staffMigration, 'Unreviewed TypeScript-only staff migration');
    ts.pop();
    console.log('TS-only staff 0016 present: checking shared ledger operations only, not staff parity.');
  }
  assert.deepEqual(legacy ? rust.slice(0, 14) : rust, ts, 'Incompatible migration history');
  for (const name of ts) {
    const file = join('migrations', name);
    assert.equal(read(root, file), read(dir, file), 'Incompatible SQL: ' + name);
  }
  console.log('Reference TS ' + sha + (legacy
    ? ': 0014 -> 0015 migration compatibility only; no downgrade or new-feature parity.'
    : ': matching ledger schema; testing ledger round trip.'));
  return { dir, legacy };
}
