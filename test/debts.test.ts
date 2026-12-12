import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createMemoryD1 } from './helpers/d1-sqlite';
import { debtSchema } from '../src/worker/debt-schema';
import {
  addDebtPayment, createDebt, deleteDebt, deleteDebtPayment, exportDebtsCsv,
  getDebtById, linkedDebt, listDebts, updateDebt,
} from '../src/worker/debts';

const loan = {
  direction: 'lend' as const, counterparty_name: 'An', title: 'Tiền nhà',
  principal_amount: 1500000, started_at: '2024-01-15',
};

describe('Sổ vay nợ', () => {
  it('bootstraps the same D1 schema as the migration', async () => {
    const migration = readFileSync('migrations/0011_debts.sql', 'utf8');
    const normalize = (s: string) => s.replace(/^--.*$/gm, '').replace(/\s+/g, ' ').trim();
    expect(normalize(debtSchema.join('\n'))).toEqual(normalize(migration));
    const db = createMemoryD1();
    await db.prepare('DROP TABLE debt_payments').run();
    await db.prepare('DROP TABLE debts').run();
    expect((await createDebt(db, loan)).remaining_amount).toBe(1500000);
  });

  it('tracks both directions, overdue loans and net outstanding principal', async () => {
    const db = createMemoryD1();
    const lend = await createDebt(db, { ...loan, due_date: '2024-02-29', create_transaction: true });
    const borrow = await createDebt(db, { ...loan, direction: 'borrow', principal_amount: 500000, create_transaction: true });
    const { items, summary } = await listDebts(db, { status: 'overdue' });
    expect(items.map(d => d.id)).toEqual([lend.id]);
    expect(summary).toMatchObject({ net_balance: 1000000, overdue_count: 1 });
    await addDebtPayment(db, borrow.id, { amount: 200000, create_transaction: true });
    expect((await listDebts(db)).summary.net_balance).toBe(1200000);
    expect((await db.prepare('SELECT transaction_type FROM transactions ORDER BY id').all()).results
      .map(t => t.transaction_type)).toEqual(['debit', 'credit', 'debit']);
    await updateDebt(db, borrow.id, { status: 'cancelled' });
    expect((await listDebts(db)).summary.net_balance).toBe(1500000);
    expect((await updateDebt(db, borrow.id, { status: 'open' }))?.status).toBe('partial');
  });

  it('settles, undoes, and removes only the cash entries it generated', async () => {
    const db = createMemoryD1();
    const { id } = await createDebt(db, { ...loan, create_transaction: true });
    await addDebtPayment(db, id, { amount: 500000, paid_at: '2024-02-02', create_transaction: true });
    const paid = await addDebtPayment(db, id, { amount: 1000000, paid_at: '2024-02-03', create_transaction: true });
    expect(paid).toMatchObject({ settled_at: '2024-02-03', status: 'settled', remaining_amount: 0, payments_count: 2 });
    const last = paid!.payments![0];
    expect(await linkedDebt(db, last.linked_transaction_id!)).toMatchObject({ link_role: 'payment', id });
    expect(await deleteDebtPayment(db, id, last.id)).toMatchObject({ status: 'partial', remaining_amount: 1000000, settled_at: null });
    expect(await db.prepare('SELECT count(*) FROM transactions').first('count(*)')).toBe(2);
    await deleteDebt(db, id);
    expect(await db.prepare('SELECT count(*) FROM transactions').first('count(*)')).toBe(0);
    expect(await db.prepare('SELECT count(*) FROM debt_payments').first('count(*)')).toBe(0);
  });

  it('rejects invalid dates, amounts, inconsistent edits, duplicate requests and simultaneous overpayment', async () => {
    const db = createMemoryD1();
    await expect(createDebt(db, { ...loan, due_date: '2024-02-31' })).rejects.toThrow();
    await expect(createDebt(db, { ...loan, principal_amount: 10.5 })).rejects.toThrow();
    const { id } = await createDebt(db, loan);
    const pay = { amount: 200000, request_id: 'same', create_transaction: true };
    await addDebtPayment(db, id, pay);
    await expect(addDebtPayment(db, id, pay)).rejects.toThrow();
    await expect(updateDebt(db, id, { principal_amount: 1000 })).rejects.toThrow();
    await expect(updateDebt(db, id, { status: 'settled' })).rejects.toThrow();
    const attempts = await Promise.allSettled([1, 2].map(() =>
      addDebtPayment(db, id, { amount: 1000000, create_transaction: true })));
    expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
    expect((await getDebtById(db, id))?.remaining_amount).toBe(300000);
    expect(await db.prepare('SELECT count(*) AS n FROM transactions').first('n')).toBe(2);
  });

  it('protects existing bank transactions from duplicate or reversed links and preserves them on deletion', async () => {
    const db = createMemoryD1();
    await db.prepare(`INSERT INTO transactions (amount,bank_code,bank_name,transaction_type,transaction_date)
      VALUES (1500000,'VCB','VCB','debit','2024-01-15T03:00:00Z')`).run();
    await expect(createDebt(db, { ...loan, direction: 'borrow', linked_transaction_id: 1 })).rejects.toThrow();
    const debt = await createDebt(db, { ...loan, linked_transaction_id: 1 });
    const borrow = await createDebt(db, { ...loan, direction: 'borrow' });
    await expect(addDebtPayment(db, borrow.id, { amount: 1500000, linked_transaction_id: 1 })).rejects.toThrow();
    await deleteDebt(db, debt.id);
    await addDebtPayment(db, borrow.id, { amount: 1500000, linked_transaction_id: 1 });
    await deleteDebt(db, borrow.id);
    expect(await db.prepare('SELECT amount FROM transactions WHERE id=1').first('amount')).toBe(1500000);
  });

  it('exports UTF-8 CSV with filters, quotes and spreadsheet-safe values', async () => {
    const db = createMemoryD1();
    await createDebt(db, { ...loan, title: '=1+2', note: 'An, "Mai"' });
    const csv = await exportDebtsCsv(db, { direction: 'lend' });
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain("'=1+2");
    expect(csv).toContain('"An, ""Mai"""');
    expect((await exportDebtsCsv(db, { direction: 'borrow' })).split('\n')).toHaveLength(1);
  });
});
