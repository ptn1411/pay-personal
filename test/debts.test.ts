import { describe, expect, it } from 'vitest';
import {
  addDebtPayment,
  createDebt,
  deleteDebt,
  deleteDebtPayment,
  exportDebtsCsv,
  listDebts,
  updateDebt,
} from '../src/worker/db';

interface MockDebtRow {
  id: number;
  direction: string;
  counterparty_name: string;
  counterparty_phone: string;
  title: string;
  principal_amount: number;
  paid_amount: number;
  interest_rate: number;
  status: string;
  started_at: string;
  due_date: string | null;
  settled_at: string | null;
  linked_transaction_id: number | null;
  note: string;
  created_at: string;
  updated_at: string;
}

interface MockPaymentRow {
  id: number;
  debt_id: number;
  amount: number;
  paid_at: string;
  note: string;
  linked_transaction_id: number | null;
  created_at: string;
}

function createMockDebtDb() {
  let debtSeq = 0;
  let paySeq = 0;
  let txSeq = 100;
  const debts: MockDebtRow[] = [];
  const payments: MockPaymentRow[] = [];
  const transactions: Array<{ id: number; amount: number; transaction_type: string; description: string }> = [];

  const db = {
    prepare(sql: string) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      let bound: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          bound = args;
          return stmt;
        },
        async run() {
          if (normalized.startsWith('CREATE ') || normalized.startsWith('INSERT OR IGNORE INTO tx_global_stats')) {
            return { success: true, meta: { changes: 0, last_row_id: 0 } };
          }
          if (normalized.startsWith('INSERT INTO transactions')) {
            txSeq += 1;
            transactions.push({
              id: txSeq,
              amount: Number(bound[1]),
              transaction_type: String(bound[3]),
              description: String(bound[5]),
            });
            return { success: true, meta: { changes: 1, last_row_id: txSeq } };
          }
          if (normalized.startsWith('INSERT INTO debts')) {
            debtSeq += 1;
            debts.push({
              id: debtSeq,
              direction: String(bound[0]),
              counterparty_name: String(bound[1]),
              counterparty_phone: String(bound[2]),
              title: String(bound[3]),
              principal_amount: Number(bound[4]),
              paid_amount: 0,
              interest_rate: Number(bound[5]),
              status: 'open',
              started_at: String(bound[6]),
              due_date: bound[7] ? String(bound[7]) : null,
              settled_at: null,
              linked_transaction_id: bound[8] != null ? Number(bound[8]) : null,
              note: String(bound[9]),
              created_at: String(bound[10]),
              updated_at: String(bound[11]),
            });
            return { success: true, meta: { changes: 1, last_row_id: debtSeq } };
          }
          if (normalized.startsWith('INSERT INTO debt_payments')) {
            paySeq += 1;
            payments.push({
              id: paySeq,
              debt_id: Number(bound[0]),
              amount: Number(bound[1]),
              paid_at: String(bound[2]),
              note: String(bound[3]),
              linked_transaction_id: bound[4] != null ? Number(bound[4]) : null,
              created_at: String(bound[5]),
            });
            return { success: true, meta: { changes: 1, last_row_id: paySeq } };
          }
          if (normalized.startsWith('UPDATE debts SET paid_amount =')) {
            const id = Number(bound[4]);
            const d = debts.find((x) => x.id === id);
            if (!d) return { success: true, meta: { changes: 0 } };
            d.paid_amount = Number(bound[0]);
            d.status = String(bound[1]);
            d.settled_at = bound[2] ? String(bound[2]) : null;
            d.updated_at = String(bound[3]);
            return { success: true, meta: { changes: 1 } };
          }
          if (normalized.startsWith('UPDATE debts SET direction =')) {
            const id = Number(bound[12]);
            const d = debts.find((x) => x.id === id);
            if (!d) return { success: true, meta: { changes: 0 } };
            d.direction = String(bound[0]);
            d.counterparty_name = String(bound[1]);
            d.counterparty_phone = String(bound[2]);
            d.title = String(bound[3]);
            d.principal_amount = Number(bound[4]);
            d.interest_rate = Number(bound[5]);
            d.status = String(bound[6]);
            d.started_at = String(bound[7]);
            d.due_date = bound[8] ? String(bound[8]) : null;
            d.settled_at = bound[9] ? String(bound[9]) : null;
            d.note = String(bound[10]);
            d.updated_at = String(bound[11]);
            return { success: true, meta: { changes: 1 } };
          }
          if (normalized.startsWith('DELETE FROM debt_payments WHERE id = ? AND debt_id = ?')) {
            const pid = Number(bound[0]);
            const did = Number(bound[1]);
            const idx = payments.findIndex((p) => p.id === pid && p.debt_id === did);
            if (idx === -1) return { success: true, meta: { changes: 0 } };
            payments.splice(idx, 1);
            return { success: true, meta: { changes: 1 } };
          }
          if (normalized.startsWith('DELETE FROM debt_payments WHERE debt_id = ?')) {
            const did = Number(bound[0]);
            for (let i = payments.length - 1; i >= 0; i -= 1) {
              if (payments[i].debt_id === did) payments.splice(i, 1);
            }
            return { success: true, meta: { changes: 1 } };
          }
          if (normalized.startsWith('DELETE FROM debts WHERE id = ?')) {
            const id = Number(bound[0]);
            const idx = debts.findIndex((d) => d.id === id);
            if (idx === -1) return { success: true, meta: { changes: 0 } };
            debts.splice(idx, 1);
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        },
        async first() {
          if (normalized.includes('PRAGMA table_info')) return { name: 'ok' };
          if (normalized.startsWith('SELECT * FROM debts WHERE id = ?')) {
            return debts.find((d) => d.id === Number(bound[0])) ?? null;
          }
          if (normalized.startsWith('SELECT COALESCE(SUM(amount), 0) AS total_paid FROM debt_payments')) {
            const did = Number(bound[0]);
            const total = payments.filter((p) => p.debt_id === did).reduce((s, p) => s + p.amount, 0);
            return { total_paid: total };
          }
          return null;
        },
        async all() {
          if (normalized.startsWith('PRAGMA table_info')) {
            return { results: [] };
          }
          if (normalized.includes("FROM settings WHERE key = 'fts_transactions_v1'")) {
            return { results: [{ value: '1' }] };
          }
          if (normalized.includes('FROM tx_global_stats WHERE id = 1')) {
            return { results: [{ id: 1 }] };
          }
          if (normalized.startsWith('SELECT d.*,')) {
            return {
              results: debts.map((d) => ({
                ...d,
                payments_count: payments.filter((p) => p.debt_id === d.id).length,
              })),
            };
          }
          if (normalized.startsWith('SELECT * FROM debt_payments WHERE debt_id = ?')) {
            const did = Number(bound[0]);
            return {
              results: payments.filter((p) => p.debt_id === did).slice().reverse(),
            };
          }
          return { results: [] };
        },
      };
      return stmt;
    },
    async batch(stmts: Array<{ all: () => Promise<{ results: unknown[] }> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.all());
      return out;
    },
  } as unknown as D1Database;

  return { db, transactions };
}

describe('Quản lý Vay / Nợ (Debts & Loans)', () => {
  it('tạo khoản cho vay & đi vay, đồng bộ giao dịch thu/chi và tính cân đối ròng', async () => {
    const { db, transactions } = createMockDebtDb();

    const lend = await createDebt(db, {
      direction: 'lend',
      counterparty_name: 'Anh Minh',
      counterparty_phone: '0909123456',
      title: 'Cho vay tiền nhập hàng',
      principal_amount: 5000000,
      due_date: '2020-01-01', // quá hạn
      create_transaction: true,
    });
    expect(lend.status).toBe('open');
    expect(lend.remaining_amount).toBe(5000000);
    expect(lend.is_overdue).toBe(true);
    expect(transactions[0]?.transaction_type).toBe('debit');

    const borrow = await createDebt(db, {
      direction: 'borrow',
      counterparty_name: 'Chị Lan',
      title: 'Vay vốn lưu động',
      principal_amount: 2000000,
      create_transaction: true,
    });
    expect(borrow.direction).toBe('borrow');
    expect(transactions[1]?.transaction_type).toBe('credit');

    const listed = await listDebts(db);
    expect(listed.summary.total_lend_remaining).toBe(5000000);
    expect(listed.summary.total_borrow_remaining).toBe(2000000);
    expect(listed.summary.net_balance).toBe(3000000);
    expect(listed.summary.overdue_count).toBe(1);
  });

  it('ghi nhận trả nợ nhiều đợt, tất toán và hoàn tác khi xoá đợt thanh toán', async () => {
    const { db, transactions } = createMockDebtDb();
    const debt = await createDebt(db, {
      direction: 'lend',
      counterparty_name: 'Bạn Nam',
      title: 'Ứng tiền đặt cọc',
      principal_amount: 1000000,
    });

    const partial = await addDebtPayment(db, debt.id, {
      amount: 400000,
      note: 'Trả đợt 1',
      create_transaction: true,
    });
    expect(partial?.status).toBe('partial');
    expect(partial?.paid_amount).toBe(400000);
    expect(partial?.remaining_amount).toBe(600000);
    expect(transactions[0]?.transaction_type).toBe('credit');

    const settled = await addDebtPayment(db, debt.id, {
      amount: 600000,
      note: 'Tất toán',
    });
    expect(settled?.status).toBe('settled');
    expect(settled?.remaining_amount).toBe(0);
    expect(settled?.payments?.length).toBe(2);

    const lastPayId = settled!.payments![0].id;
    const reverted = await deleteDebtPayment(db, debt.id, lastPayId);
    expect(reverted?.status).toBe('partial');
    expect(reverted?.remaining_amount).toBe(600000);

    const updated = await updateDebt(db, debt.id, { status: 'cancelled' });
    expect(updated?.status).toBe('cancelled');

    const deleted = await deleteDebt(db, debt.id);
    expect(deleted).toBe(true);
  });

  it('xuất CSV vay/nợ có UTF-8 BOM và đầy đủ cột', async () => {
    const { db } = createMockDebtDb();
    await createDebt(db, {
      direction: 'borrow',
      counterparty_name: 'Nhà cung cấp A',
      title: 'Công nợ lô hàng 01',
      principal_amount: 3500000,
    });
    const csv = await exportDebtsCsv(db);
    expect(csv.startsWith('\uFEFFID,Loại,Đối tác')).toBe(true);
    expect(csv).toContain('Nhà cung cấp A');
    expect(csv).toContain('3500000');
  });
});
