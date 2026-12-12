import { expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { backup, applySnapshot, validateBackup, snapshot } from '../src/worker/ledger-backup';
import { resetSelection } from '../src/shared/ledger-backup';
import { exportTransactionsCsv } from '../src/worker/db';
import { parseCsvRows } from '../src/shared/csv';
import { importStatement } from '../src/worker/statement';
import { manageData } from '../src/worker/data-management';
import { decryptBackupPayload, encryptBackupPayload, isEncryptedBackupEnvelope } from '../src/shared/backup-crypto';
const req = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(req.resolve('wrangler/package.json'))('miniflare');
// Resolve the same Miniflare version Wrangler uses for local D1.
it('imports and restores 1,205 transactions on two disposable D1 databases', async () => {
  const mf = new Miniflare(await convertV4MiniflareOptions({
    modules: true,
    script: 'export default {fetch(){return new Response("ok")}}',
    d1Databases: ['DB', 'DEST'],
    r2Buckets: ['BACKUP_R2'],
    compatibilityDate: '2026-04-01',
  }));
  try {
    const db: D1Database = await mf.getD1Database('DB');
    const dest: D1Database = await mf.getD1Database('DEST');
    await snapshot(db);
    await db
      .prepare(
        "INSERT INTO bank_accounts (id,bank_code,bank_bin,bank_name,account_number,account_holder,created_at) VALUES (1,'VCB','970436','VCB','001','TEST','2026-12-01')",
      )
      .run();
    const rows = Array.from({ length: 1205 }, (_, i) => ({
      line: i + 2,
      date: '2026-12-12T00:00:00.000Z',
      amount: 100 + i,
      type: 'credit',
      memo: 'Demo ' + i,
      ref: 'REF' + i,
      hidden: false,
    }));
    expect(
      (await importStatement(db, { rows, accountId: 1, bank: 'VCB', number: '001', commit: true })).inserted,
    ).toBe(rows.length);
    const [, ...csv] = parseCsvRows(await exportTransactionsCsv(db, { source: 'import' }));
    expect(csv).toHaveLength(rows.length);
    expect(new Set(csv.map((r) => r[0])).size).toBe(rows.length);
    const file = await backup(db);
    const bucket: R2Bucket = await mf.getR2Bucket('BACKUP_R2');
    const env = { DB: db, BACKUP_R2: bucket, BACKUP_S3_PREFIX: 'staging' };
    const password = crypto.randomUUID();
    const encrypted = await encryptBackupPayload(file, password);
    await expect(manageData(env, 'demo.test', 's3-put', { file })).rejects.toThrow();
    const saved = await manageData(env, 'demo.test', 's3-put', { file: encrypted }) as { key: string };
    await bucket.put('staging/other.json', '{}');
    await bucket.put('other/pay-2026-abcd.enc.json', '{}');
    expect(await manageData(env, 'demo.test', 's3-list', {})).toMatchObject({
      items: [{ key: saved.key }], cursor: '',
    });
    const read = await manageData(env, 'demo.test', 's3-get', { key: saved.key });
    if (!isEncryptedBackupEnvelope(read)) throw Error('Expected encrypted R2 backup');
    const downloaded = await decryptBackupPayload(read, password);
    expect(downloaded).toEqual(file);
    await applySnapshot(dest, await snapshot(dest), await validateBackup(downloaded));
    const copy = await snapshot(dest);
    expect(copy).toEqual(file.tables);
    const empty = resetSelection(copy, ['transactions']);
    await applySnapshot(dest, copy, empty);
    expect((await snapshot(dest)).transactions).toHaveLength(0);
    const bad = structuredClone(copy);
    bad.transactions[1204].bank_name = null;
    await expect(applySnapshot(dest, empty, bad)).rejects.toThrow();
    expect((await snapshot(dest)).transactions).toHaveLength(0);
    await applySnapshot(dest, empty, copy);
    expect(await snapshot(dest)).toEqual(copy);
  } finally {
    await mf.dispose();
  }
}, 60000);
