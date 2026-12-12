import { expect, it } from 'vitest';
import { createMemoryD1 } from './helpers/d1-sqlite';
import { normalizeReportExcludeRules, shouldAutoExcludeFromReport } from '../src/shared/report-exclude';
import { buildPieBreakdown } from '../src/shared/report-charts';
import { ensureSchema, getTransactionDetail, listTransactions, updateTransaction } from '../src/worker/db';
import { createDebt, addDebtPayment } from '../src/worker/debts';
import { createTransactionTag, tagRequest } from '../src/worker/transaction-tags';

it('matches enabled rules with OR terms and exact bank, account and direction', () => {
  const rules = normalizeReportExcludeRules([
    {}, { enabled: false, keyword: 'other' },
    { keyword: 'lương;NỘI BỘ|chi phí', bank_code: 'MBBank', account_number: '012 345', transaction_type: 'debit' },
  ]);
  const tx = { bank_code: 'MB', account_number: '012345', transaction_type: 'debit', sender_name: 'chuyen noi bo' };
  expect(rules).toHaveLength(2);
  expect(shouldAutoExcludeFromReport(tx, rules)).toBe(true);
  expect(shouldAutoExcludeFromReport({ ...tx, sender_name: '', description: 'LUONG' }, rules)).toBe(true);
  for (const patch of [{ bank_code: 'MSB', bank_name: 'MBBank' }, { account_number: '9012345' },
    { transaction_type: 'credit' }, { sender_name: 'other' }]) {
    expect(shouldAutoExcludeFromReport({ ...tx, ...patch }, rules)).toBe(false);
  }
});

async function ledger() {
  const db = createMemoryD1();
  await ensureSchema(db);
  await db.prepare(`INSERT INTO transactions(amount,bank_code,bank_name,transaction_date,description)
    VALUES (500000,'VCB','Vietcombank','2026-12-12','Nội bộ')`).run();
  return db;
}

it('rolls back a failed tag replacement and cascades tag deletion without deleting the transaction', async () => {
  const db = await ledger();
  const tag = await createTransactionTag(db, { name: 'Quỹ chung' });
  const set = (tag_ids: number[]) => tagRequest(db, { path: '/api/transactions/1/tags', method: 'PUT', body: { tag_ids } });
  expect((await set([tag!.id, tag!.id]))[0]).toBe(200);
  expect((await set([998]))[0]).toBe(400);
  expect((await getTransactionDetail(db, 1))?.tags).toHaveLength(1);
  await tagRequest(db, { path: '/api/transaction-tags/' + tag!.id, method: 'DELETE', body: {} });
  expect((await getTransactionDetail(db, 1))?.tags).toEqual([]);
});

it('scans history across page boundaries and preserves manually hidden transactions', async () => {
  const db = await ledger();
  await db.prepare(`WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM series WHERE n < 410)
    INSERT INTO transactions(amount,bank_code,bank_name,transaction_date,description)
    SELECT n,'MB','MB','2026-12-12',CASE WHEN n % 2 = 0 THEN 'Nội bộ' ELSE 'Bán hàng' END FROM series`).run();
  await updateTransaction(db, 2, { exclude_from_report: true });
  const apply = async (before?: number) => {
    const [, result] = await tagRequest(db, { method: 'POST', path: '/api/settings/report-exclude-apply',
      body: { before, rules: [{ keyword: 'noi bo' }] } });
    return (result as { data: { updated: number; before?: number } }).data;
  };
  const first = await apply();
  const second = await apply(first.before);
  const last = await apply(second.before);
  expect(first.updated + second.updated + last.updated).toBe(206);
  expect(last.before).toBeNull();
  expect((await listTransactions(db, { report_visibility: 'hidden' })).total).toBe(207);
  expect((await listTransactions(db, { report_visibility: 'visible' })).total).toBe(204);
  expect((await listTransactions(db, {})).total).toBe(411);
  expect((await apply()).updated).toBe(0);
});

it('applies rules to generated debt cash transactions without changing debt balances', async () => {
  const db = await ledger();
  await db.prepare("INSERT INTO settings(key,value) VALUES ('report_exclude_rules',?)")
    .bind(JSON.stringify([{ bank_code: 'CASH', keyword: 'thu no' }])).run();
  const debt = await createDebt(db, { direction: 'lend', title: 'Tiền học', counterparty_name: 'An',
    principal_amount: 500000, create_transaction: true, started_at: '2026-01-01' });
  const paid = await addDebtPayment(db, debt.id, { amount: 150000, create_transaction: true });
  expect(paid?.paid_amount).toBe(150000);
  expect((await getTransactionDetail(db, debt.linked_transaction_id!))?.exclude_from_report).toBe(false);
  expect((await getTransactionDetail(db, paid!.payments![0].linked_transaction_id!))?.exclude_from_report).toBe(true);
});

it('separates debit and credit tag slices and keeps untagged amounts', () => {
  const base = { day: '2026-12-12', amount: 250000, count: 1, bank_code: 'MB' };
  const pie = buildPieBreakdown([
    { ...base, transaction_type: 'credit', tag_name: 'Thu' },
    { ...base, transaction_type: 'debit', tag_name: 'Ăn' },
    { ...base, transaction_type: 'debit' },
  ], 'pie_debit_tag');
  expect(pie.total).toBe(500000);
  expect(pie.slices.map(s => s.label).sort()).toEqual(['Chưa gắn thẻ', 'Ăn']);
});
