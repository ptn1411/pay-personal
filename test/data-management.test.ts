import { expect, it, vi } from 'vitest';
import worker, { transactionTagFilter } from '../src/worker/index';
import { createMemoryD1 } from './helpers/d1-sqlite';
import {
  ensureSchema,
  exportTransactionsCsv,
  listStaffCreditTransactions,
  listTransactions,
} from '../src/worker/db';
import { backup, applySnapshot, snapshot, validateBackup } from '../src/worker/ledger-backup';
import { accountTotals, resetSelection } from '../src/shared/ledger-backup';
import { encryptBackupPayload, decryptBackupPayload } from '../src/shared/backup-crypto';
import { domainConfig, allowedHost } from '../src/shared/domain-lock';
import { importStatement } from '../src/worker/statement';
import { autoMap, parseStatement } from '../src/shared/statement';
import { parseCsvRows } from '../src/shared/csv';
import { manageData } from '../src/worker/data-management';
import type { Env } from '../src/worker/env';

async function ledger() {
  const db = createMemoryD1();
  await ensureSchema(db);
  await db.exec(`INSERT INTO bank_accounts (bank_code,bank_name,bank_bin,account_number,account_holder)
    VALUES ('VCB','Vietcombank','970436','00123','DEMO');`);
  return db;
}

it('supports exact and wildcard names while preserving access to the current host', async () => {
  const config = domainConfig({ enabled: true, domains: ['*.EXAMPLE.com', 'shop.test'] }, 'pay.example.com');
  expect(allowedHost('example.com', config)).toBe(false);
  expect(allowedHost('shop.test', config)).toBe(true);
  expect(() => domainConfig({ enabled: true, domains: ['shop.test'] }, 'pay.test')).toThrow();
  const db = await ledger();
  const env = { DB: db } as Env;
  await manageData(env, 'pay.example.com', 'domains', config);
  for (const path of ['/', '/api/health', '/staff/demo', '/pay/demo', '/assets/file.js', '/mcp']) {
    expect((await worker.fetch(new Request('https://other.test' + path), env)).status).toBe(403);
  }
  expect((await worker.fetch(new Request('https://pay.example.com/'), env)).status).toBe(200);
});

it('matches any or all tags identically in the list, totals and CSV', async () => {
  const db = await ledger();
  await db.exec(`INSERT INTO transactions(amount,bank_code,bank_name,transaction_date)
    VALUES (10,'VCB','VCB','2026-12-12'),(20,'VCB','VCB','2026-12-12'),(30,'VCB','VCB','2026-12-12');
    INSERT INTO transaction_tags(name) VALUES('A'),('B');
    INSERT INTO transaction_tag_links(transaction_id,tag_id) VALUES(1,1),(2,2),(3,1),(3,2);`);
  for (const [query, count] of [
    ['tag_ids=1,1,2', 3],
    ['tag_ids=1,2&tag_mode=all', 1],
    ['tag_id=2', 2],
  ] as const) {
    const filter = transactionTagFilter(new URLSearchParams(query));
    expect((await listTransactions(db, { ...filter, limit: 1 })).total).toBe(count);
    expect(parseCsvRows(await exportTransactionsCsv(db, filter))).toHaveLength(count + 1);
  }
  expect(() => transactionTagFilter(new URLSearchParams('tag_ids=1,bad'))).toThrow();
});

it('parses Vietnamese dates, amounts and Excel dates and imports history without dispatching twice', async () => {
  const db = await ledger();
  const [headers, ...rows] = parseCsvRows(
    '\uFEFFNgày;Số tiền;Nội dung;Mã tham chiếu;STK\n12/12/2026;1.250.000;"Test; ABC";A;00123\n12/12/2026;1250000;Other;B;00123\n46000;-300;Test;C;00123\n31/02/2026;12000;X;D;00123\n12/12/2026;2000;X;E;123',
  );
  const parsed = parseStatement(rows, autoMap(headers), 'VCB', '00123');
  expect(parsed.filter((r) => r.error)).toHaveLength(2);
  expect(parsed[0].row).toMatchObject({ date: '2026-12-11T17:00:00.000Z', amount: 1250000, memo: 'Test; ABC' });
  expect(parsed[2].row?.type).toBe('debit');
  const body = { accountId: 1, number: '00123', bank: 'VCB', rows: parsed.flatMap((r) => (r.row ? [r.row] : [])) };
  expect((await importStatement(db, body)).review?.[1].duplicate).toBe('possible');
  expect((await importStatement(db, { ...body, commit: true })).inserted).toBe(2);
  expect((await importStatement(db, { ...body, commit: true, approved: [3] })).inserted).toBe(1);
  expect((await importStatement(db, { ...body, commit: true, approved: [3] })).inserted).toBe(0);
  expect((await listTransactions(db, { source: 'import' })).total).toBe(3);
  expect(await listStaffCreditTransactions(db, [])).toHaveLength(0);
  expect(await db.prepare('SELECT COUNT(*) n FROM webhook_deliveries').first('n')).toBe(0);
});

it('rejects stale previews inside the atomic write and preserves live changes', async () => {
  const db = await ledger();
  const before = await snapshot(db);
  await db.exec("INSERT INTO transaction_tags(name) VALUES('New');");
  await expect(applySnapshot(db, before, resetSelection(before, ['tags']))).rejects.toThrow();
  expect((await snapshot(db)).transaction_tags).toHaveLength(1);
});

it('keeps secrets out of backups, rejects corrupted files and verifies encrypted S3 uploads', async () => {
  const db = await ledger();
  await db.exec("INSERT INTO settings(key,value) VALUES('internal_session_secret','private setting');");
  const file = await backup(db);
  expect(JSON.stringify(file)).not.toContain('private setting');
  const encrypted = await encryptBackupPayload(file, 'test-only');
  expect(await decryptBackupPayload(encrypted, 'test-only')).toEqual(file);
  await expect(decryptBackupPayload(encrypted, 'wrong')).rejects.toThrow();
  await expect(validateBackup({ ...file, checksum: 'bad' })).rejects.toThrow();
  let stored = '';
  const env = {
    DB: db,
    BACKUP_S3_ENDPOINT: 'https://storage.example.test',
    BACKUP_S3_BUCKET: 'demo',
    BACKUP_S3_ACCESS_KEY_ID: 'test',
    BACKUP_S3_SECRET_ACCESS_KEY: 'test',
  } as Env;
  const mock = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'PUT') stored = String(init.body);
    return new Response(stored);
  });
  vi.stubGlobal('fetch', mock);
  try {
    await manageData(env, 'demo.test', 's3-put', { file: encrypted });
    expect(mock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(stored)).toEqual(encrypted);
    await expect(manageData(env, 'demo.test', 's3-put', { file })).rejects.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('reports amounts separately for accounts and requires explicit consent to restore an empty ledger', async () => {
  const db = await ledger();
  const file = await backup(db);
  await db.exec(`INSERT INTO transactions(amount,bank_code,bank_name,account_number,transaction_type,transaction_date)
    VALUES (10,'VCB','VCB','00123','credit','2026-12-12'),
           (20,'VCB','VCB','00123','debit','2026-12-12'),
           (30,'TCB','TCB','00123','credit','2026-12-12');`);
  expect(accountTotals((await snapshot(db)).transactions)).toEqual([
    { bank: 'VCB', account: '00123', count: 2, credit: 10, debit: 20 },
    { bank: 'TCB', account: '00123', count: 1, credit: 30, debit: 0 },
  ]);
  const env = { DB: db } as Env;
  const op = { operation: 'restore', file };
  const preview = (await manageData(env, 'demo.test', 'preview', op)) as { digest: string };
  const body = { ...op, digest: preview.digest, confirm: 'RESTORE' };
  await expect(manageData(env, 'demo.test', 'apply', body)).rejects.toThrow('xác nhận riêng');
  expect((await snapshot(db)).transactions).toHaveLength(3);
  await manageData(env, 'demo.test', 'apply', { ...body, allowEmpty: true });
  expect((await snapshot(db)).transactions).toHaveLength(0);
});

it('pages through the backup folder and excludes unrelated objects', async () => {
  const env = {
    DB: await ledger(),
    BACKUP_S3_ENDPOINT: 'https://storage.example.test',
    BACKUP_S3_BUCKET: 'demo',
    BACKUP_S3_ACCESS_KEY_ID: 'test',
    BACKUP_S3_SECRET_ACCESS_KEY: 'test',
  } as Env;
  const file = 'pay-personal/pay-2026-12-12T00-00-00.000Z-abcd.enc.json';
  const mock = vi.fn(
    async (url: string) =>
      new Response(
        new URL(url).searchParams.get('continuation-token') === 'page+/2='
          ? `<ListBucketResult><Contents><Key>${file}</Key><Size>123</Size></Contents></ListBucketResult>`
          : '<ListBucketResult><Contents><Key>other.json</Key></Contents><NextContinuationToken>page+/2=</NextContinuationToken></ListBucketResult>',
      ),
  );
  vi.stubGlobal('fetch', mock);
  try {
    const first = await manageData(env, 'demo.test', 's3-list', {});
    expect(first).toEqual({ items: [], cursor: 'page+/2=' });
    const second = await manageData(env, 'demo.test', 's3-list', { cursor: 'page+/2=' });
    expect(second).toMatchObject({ items: [{ key: file, size: 123 }], cursor: '' });
  } finally {
    vi.unstubAllGlobals();
  }
});
