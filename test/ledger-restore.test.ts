import { describe, expect, it } from 'vitest';
import { ensureSchema } from '../src/worker/db';
import { createMemoryD1 } from './helpers/d1-sqlite';

import { snapshot, applySnapshot, validateBackup, backup } from '../src/worker/ledger-backup';
import type { Snapshot } from '../src/shared/ledger-backup';

async function restoreFixture(db: D1Database, data: Snapshot) {
  await applySnapshot(db, await snapshot(db), data);
}

async function database() {
  const db = createMemoryD1();
  await ensureSchema(db);
  return db;
}

async function sample() {
  const db = await database();
  await db.exec(`
    INSERT INTO bank_accounts (id,bank_code,bank_bin,bank_name,account_number,account_holder) VALUES
      (1,'VCB','970436','Vietcombank','00016789','DEMO A'),
      (2,'VCB','970436','Vietcombank','00026789','DEMO B');
    INSERT INTO bank_account_aliases (account_id,position,bank_code,alias_key,alias)
      VALUES (1,0,'VCB','quychung','Quỹ chung');
    INSERT INTO transactions (id,amount,bank_code,bank_name,account_number,transaction_type,
      transaction_date,description,webhook_status,exclude_from_report,raw_data) VALUES
      (1,800000,'VCB','Vietcombank','00016789','credit','2026-12-01','Hoa don ABC','success',0,'raw event'),
      (2,300000,'VCB','Vietcombank','00026789','debit','2026-12-02','Chi phi','failed',1,NULL);
    INSERT INTO transaction_tags (id,name) VALUES (1,'Bán hàng'),(2,'Tháng 12');
    INSERT INTO transaction_tag_links (transaction_id,tag_id) VALUES (1,1),(1,2);
    INSERT INTO debts (id,direction,counterparty_name,title,principal_amount,started_at,auto_transaction)
      VALUES (1,'lend','An','Khoản A',1000000,'2026-11-01',1),(2,'borrow','Bình','Khoản B',300000,'2026-11-01',1);
    INSERT INTO debt_payments (debt_id,amount,paid_at,auto_transaction,linked_transaction_id)
      VALUES (1,250000,'2026-12-01',1,NULL),(2,300000,'2026-12-02',0,2);
    INSERT INTO payment_links (slug,order_code,title,expected_amount,paid_amount,status,bank_code,bank_bin,
      bank_name,account_number,account_holder,matched_tx_id,created_at,updated_at)
      VALUES ('demo','ABC','Mẫu',800000,800000,'paid','VCB','970436','Vietcombank','00016789','DEMO A',1,'2026-12-01','2026-12-01');
    INSERT INTO settings (key,value) VALUES ('domain_lock','Source only');
  `);
  return db;
}

describe('v1.5 · khôi phục sổ giao dịch trên SQLite', () => {
  it('keeps linked entries, balances, search and destination settings on repeated restore', async () => {
    const src = await sample();
    const dest = await database();
    await dest.prepare("INSERT INTO settings (key,value) VALUES ('domain_lock','Destination')").run();
    const data = await validateBackup(await backup(src));
    expect(JSON.stringify(data)).not.toContain('raw event');
    expect(JSON.stringify(data)).not.toContain('Source only');
    for (let attempt = 0; attempt < 2; attempt++) {
      await restoreFixture(dest, data);
      expect(await snapshot(dest)).toEqual(data);
      expect(await dest.prepare('SELECT * FROM tx_global_stats').first()).toMatchObject({
        total_count: 5,
        wh_success_count: 1,
        wh_failed_count: 1,
      });
      expect(await dest.prepare("SELECT value FROM settings WHERE key='domain_lock'").first('value')).toBe(
        'Destination',
      );
      expect(
        await dest.prepare("SELECT rowid FROM transactions_fts WHERE transactions_fts MATCH 'ABC'").first('rowid'),
      ).toBe(1);
      expect((await dest.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
    }
    // An undo must remove the generated cash entry but preserve the bank debit.
    await dest.prepare('DELETE FROM debt_payments').run();
    expect((await dest.prepare('SELECT id FROM transactions ORDER BY id').all()).results.map((r) => r.id)).toEqual(
      [1, 2, 3, 4],
    );
  });

  it('distinguishes missing data from an intentionally empty ledger', async () => {
    const dest = await sample();
    const before = await snapshot(dest);
    const empty = await snapshot(await database());
    const partial = await backup(dest);
    Reflect.deleteProperty(partial.tables, 'transactions');
    await expect(validateBackup(partial)).rejects.toThrow();
    expect(await snapshot(dest)).toEqual(before);
    await restoreFixture(dest, empty);
    expect(await snapshot(dest)).toEqual(empty);
    expect(await dest.prepare('SELECT * FROM tx_global_stats').first()).toMatchObject({
      total_count: 0,
      wh_success_count: 0,
      wh_failed_count: 0,
    });
  });

  it('compares both VCB accounts beyond the first 1,000 rows without merging matching suffixes', async () => {
    const src = await sample();
    await src.exec(`
      WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1200)
      INSERT INTO transactions (amount,bank_code,bank_name,account_number,transaction_type,transaction_date)
      SELECT 1000,'VCB','Vietcombank',
        CASE WHEN i%2=0 THEN '00016789' ELSE '00026789' END,
        CASE WHEN i%2=0 THEN 'credit' ELSE 'debit' END,'2026-12-03' FROM seq;
    `);
    const dest = await database();
    const data = await validateBackup(await backup(src));
    await restoreFixture(dest, data);
    expect((await snapshot(dest)).transactions).toEqual(data.transactions);
    const totals = await dest
      .prepare(
        `
      SELECT account_number, COUNT(*) AS entries,
        SUM(CASE WHEN transaction_type='credit' THEN amount ELSE -amount END) AS net
      FROM transactions WHERE bank_code='VCB' GROUP BY account_number ORDER BY account_number
    `,
      )
      .all();
    expect(totals.results).toEqual([
      { account_number: '00016789', entries: 601, net: 1400000 },
      { account_number: '00026789', entries: 601, net: -900000 },
    ]);
  });

  it('rolls back deletions and trigger effects if a late insert fails', async () => {
    const dest = await sample();
    await dest
      .prepare(
        "INSERT INTO inbound_events (channel,external_event_id,status,transaction_id,received_at) VALUES ('email','old','processed',1,'2026-12-01')",
      )
      .run();
    const before = await snapshot(dest);
    const stats = await dest.prepare('SELECT * FROM tx_global_stats').first();
    const broken = structuredClone(before);
    broken.transactions[1].description = 'changed';
    broken.payment_links[0].slug = null;
    await expect(restoreFixture(dest, broken)).rejects.toThrow(/NOT NULL.*payment_links.slug/i);
    expect(await snapshot(dest)).toEqual(before);
    expect(await dest.prepare('SELECT * FROM tx_global_stats').first()).toEqual(stats);
    expect(await dest.prepare('SELECT status,transaction_id FROM inbound_events').first()).toEqual({
      status: 'processed',
      transaction_id: 1,
    });
    expect(await dest.prepare('SELECT raw_data FROM transactions WHERE id=1').first('raw_data')).toBe('raw event');
  });
});
