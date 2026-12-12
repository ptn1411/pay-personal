import type {
  CreateDebtInput, CreateDebtPaymentInput, UpdateDebtInput, DebtDirection,
  DebtPaymentRecord, DebtRecord, DebtStatus, DebtSummary, TransactionRecord,
} from '../shared/types';
import { storedRules } from './transaction-tags';
import { shouldAutoExcludeFromReport } from '../shared/report-exclude';
import { invalidateDashboardCache } from './db';
import { ensureDebtSchema } from './debt-schema';

// ── Quản lý Vay / Nợ (Debts & Loans) ─────────────────────────────────────────

function todayVnIsoDate(): string {
  const now = new Date(Date.now() + 7 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function mapDebtPaymentRow(row: Record<string, unknown>): DebtPaymentRecord {
  return {
    id: Number(row.id),
    debt_id: Number(row.debt_id),
    amount: Number(row.amount || 0),
    paid_at: String(row.paid_at || ''),
    note: String(row.note || ''),
    linked_transaction_id: row.linked_transaction_id != null ? Number(row.linked_transaction_id) : null,
    created_at: String(row.created_at || ''),
  };
}

function mapDebtRow(row: Record<string, unknown>, todayIso = todayVnIsoDate()): DebtRecord {
  const principal = Math.max(0, Number(row.principal_amount || 0));
  const paid = Math.max(0, Number(row.paid_amount || 0));
  const remaining = Math.max(0, principal - paid);
  const status = (String(row.status || 'open') as DebtStatus);
  const dueDate = row.due_date ? String(row.due_date) : null;
  const active = status === 'open' || status === 'partial';
  const soonLimit = addDaysIso(todayIso, 7);
  const isOverdue = Boolean(active && dueDate && dueDate < todayIso);
  const isDueSoon = Boolean(active && dueDate && dueDate >= todayIso && dueDate <= soonLimit);

  return {
    id: Number(row.id),
    direction: (row.direction === 'borrow' ? 'borrow' : 'lend') as DebtDirection,
    counterparty_name: String(row.counterparty_name || ''),
    counterparty_phone: String(row.counterparty_phone || ''),
    title: String(row.title || ''),
    principal_amount: principal,
    paid_amount: paid,
    remaining_amount: remaining,
    interest_rate: Math.max(0, Number(row.interest_rate || 0)),
    status,
    started_at: String(row.started_at || todayIso),
    due_date: dueDate,
    settled_at: row.settled_at ? String(row.settled_at) : null,
    linked_transaction_id: row.linked_transaction_id != null ? Number(row.linked_transaction_id) : null,
    note: String(row.note || ''),
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || ''),
    is_overdue: isOverdue,
    is_due_soon: isDueSoon,
    payments_count: row.payments_count != null ? Number(row.payments_count) : undefined,
  };
}

export async function listDebts(
  db: D1Database,
  filters?: {
    direction?: string;
    status?: string;
    q?: string;
  },
): Promise<{ items: DebtRecord[]; summary: DebtSummary }> {
  await ensureDebtSchema(db);
  const todayIso = todayVnIsoDate();
  const rowsRes = await db
    .prepare(
      `SELECT d.*,
        (SELECT COUNT(*) FROM debt_payments p WHERE p.debt_id = d.id) AS payments_count
       FROM debts d
       ORDER BY
         CASE WHEN d.status IN ('open', 'partial') THEN 0 ELSE 1 END ASC,
         CASE WHEN d.due_date IS NOT NULL AND d.due_date < ? AND d.status IN ('open', 'partial') THEN 0 ELSE 1 END ASC,
         COALESCE(d.due_date, '9999-12-31') ASC,
         d.id DESC`,
    )
    .bind(todayIso)
    .all();

  const allItems = (rowsRes.results || []).map((r) => mapDebtRow(r as Record<string, unknown>, todayIso));

  const summary: DebtSummary = {
    total_lend_principal: 0,
    total_lend_remaining: 0,
    total_borrow_principal: 0,
    total_borrow_remaining: 0,
    net_balance: 0,
    open_lend_count: 0,
    open_borrow_count: 0,
    overdue_count: 0,
    due_soon_count: 0,
    settled_count: 0,
  };

  for (const item of allItems) {
    if (item.status === 'settled') summary.settled_count += 1;
    if (item.status === 'cancelled') continue;
    if (item.direction === 'lend') {
      summary.total_lend_principal += item.principal_amount;
      summary.total_lend_remaining += item.remaining_amount;
      if (item.status === 'open' || item.status === 'partial') summary.open_lend_count += 1;
    } else {
      summary.total_borrow_principal += item.principal_amount;
      summary.total_borrow_remaining += item.remaining_amount;
      if (item.status === 'open' || item.status === 'partial') summary.open_borrow_count += 1;
    }
    if (item.is_overdue) summary.overdue_count += 1;
    if (item.is_due_soon) summary.due_soon_count += 1;
  }
  summary.net_balance = summary.total_lend_remaining - summary.total_borrow_remaining;

  const dir = filters?.direction?.trim();
  const st = filters?.status?.trim();
  const q = filters?.q?.trim().toLowerCase();

  const filtered = allItems.filter((item) => {
    if (dir === 'lend' || dir === 'borrow') {
      if (item.direction !== dir) return false;
    }
    if (st === 'active') {
      if (item.status !== 'open' && item.status !== 'partial') return false;
    } else if (st === 'overdue') {
      if (!item.is_overdue) return false;
    } else if (st === 'due_soon') {
      if (!item.is_due_soon) return false;
    } else if (st === 'open' || st === 'partial' || st === 'settled' || st === 'cancelled') {
      if (item.status !== st) return false;
    }
    if (q) {
      const hay = `${item.counterparty_name} ${item.counterparty_phone} ${item.title} ${item.note}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return { items: filtered, summary };
}

export async function getDebtById(db: D1Database, id: number): Promise<DebtRecord | null> {
  await ensureDebtSchema(db);
  const [header, paymentsRes] = await db.batch([
    db.prepare('SELECT * FROM debts WHERE id = ?').bind(id),
    db.prepare('SELECT * FROM debt_payments WHERE debt_id = ? ORDER BY paid_at DESC, id DESC').bind(id),
  ]);
  const row = header.results[0];
  if (!row) return null;
  const debt = mapDebtRow(row as Record<string, unknown>);
  debt.payments = (paymentsRes.results || []).map((r) => mapDebtPaymentRow(r as Record<string, unknown>));
  debt.payments_count = debt.payments.length;
  return debt;
}

export async function linkedDebt(db: D1Database, txId: number): Promise<TransactionRecord['linked_debt']> {
  await ensureDebtSchema(db);
  return db.prepare(`SELECT id, direction, counterparty_name, title, status,
      principal_amount - paid_amount AS remaining_amount, 'origin' AS link_role
    FROM debts WHERE linked_transaction_id = ?
    UNION ALL SELECT d.id, d.direction, d.counterparty_name, d.title, d.status,
      d.principal_amount - d.paid_amount, 'payment'
    FROM debt_payments p JOIN debts d ON d.id = p.debt_id WHERE p.linked_transaction_id = ? LIMIT 1`)
    .bind(txId, txId).first<NonNullable<TransactionRecord['linked_debt']>>();
}

export class DebtError extends Error {}

function text(raw: unknown, max: number, required = false) {
  if (raw === undefined && !required) return '';
  if (typeof raw !== 'string' || raw.trim().length > max || (required && !raw.trim())) {
    throw new DebtError(`Nội dung không hợp lệ hoặc dài hơn ${max} ký tự`);
  }
  return raw.trim();
}

function money(n: number) {
  if (!Number.isSafeInteger(n) || n <= 0 || n > 1e12) throw new DebtError('Số tiền phải là số nguyên dương, tối đa 1.000 tỷ đồng');
  return n;
}

function day(value: string = todayVnIsoDate()) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value) throw new DebtError('Ngày không hợp lệ');
  return value;
}

function debtFields(input: CreateDebtInput) {
  if (!['lend', 'borrow'].includes(input.direction)) throw new DebtError('Chọn cho vay hoặc đi vay');
  const interest = input.interest_rate === undefined ? 0 : input.interest_rate;
  if (!Number.isFinite(interest) || interest < 0 || interest > 10000) throw new DebtError('Lãi suất không hợp lệ');
  const start = day(input.started_at);
  const due = input.due_date == null ? null : day(input.due_date);
  if (due && due < start) throw new DebtError('Hạn trả không thể trước ngày bắt đầu');
  return {
    direction: input.direction, name: text(input.counterparty_name, 150, true),
    phone: text(input.counterparty_phone, 80), title: text(input.title, 300, true),
    principal: money(input.principal_amount), interest, start, due, note: text(input.note, 2000),
  };
}

function transactionLink(input: CreateDebtInput | CreateDebtPaymentInput) {
  const id = input.linked_transaction_id ?? null;
  if (id !== null && (!Number.isSafeInteger(id) || id < 1 || input.create_transaction)) {
    throw new DebtError('Chỉ chọn một cách gắn giao dịch');
  }
  if (input.create_transaction !== undefined && typeof input.create_transaction !== 'boolean') {
    throw new DebtError('Cờ tạo giao dịch không hợp lệ');
  }
  const key = input.request_id;
  if (key !== undefined && (typeof key !== 'string' || !/^[\w:-]{1,100}$/.test(key))) {
    throw new DebtError('Mã yêu cầu không hợp lệ');
  }
  return [id, input.create_transaction ? 1 : 0, key ?? null];
}

// Match the cash entries produced by the debt triggers. Apply the flag in the
// same batch as the ledger write, without modifying existing linked transfers.
async function cashExclusion(db: D1Database, input: CreateDebtInput | CreateDebtPaymentInput,
  fields: ReturnType<typeof debtFields> | number) {
  if (!input.create_transaction) return;
  const rules = (await storedRules(db)).filter(r => r.enabled && (!r.bank_code || r.bank_code === 'CASH'));
  if (!rules.length) return;
  const payment = typeof fields === 'number';
  const debt = payment ? await db.prepare('SELECT direction,counterparty_name AS name,title FROM debts WHERE id=?')
    .bind(fields).first<{ direction: string; name: string; title: string }>() : fields;
  if (!debt) return;
  const lend = debt.direction === 'lend';
  const label = payment ? (lend ? 'Thu nợ' : 'Trả nợ') : (lend ? 'Cho vay' : 'Đi vay');
  if (!shouldAutoExcludeFromReport({
    bank_code: 'CASH', sender_name: debt.name, transaction_type: lend === payment ? 'credit' : 'debit',
    description: `[${label}] ${debt.name} - ${debt.title}`,
  }, rules)) return;
  const key = input.request_id ?? crypto.randomUUID();
  const table = payment ? 'debt_payments' : 'debts';
  return { key, statement: db.prepare(`UPDATE transactions SET exclude_from_report=1 WHERE source='debt'
    AND id=(SELECT linked_transaction_id FROM ${table} WHERE request_id=? AND auto_transaction=1)`).bind(key) };
}

async function write(db: D1Database, statement: D1PreparedStatement, exclusion?: D1PreparedStatement) {
  try {
    const result = exclusion ? (await db.batch([statement, exclusion]))[0] : await statement.run();
    invalidateDashboardCache(db);
    return result.meta;
  } catch (error) {
    const message = String(error);
    if (/debt_link_invalid|UNIQUE constraint failed: \w+\.linked_transaction_id/i.test(message)) {
      throw new DebtError('Giao dịch đã được gắn hoặc không khớp chiều thu chi và số tiền');
    }
    if (message.includes('debt_payment_invalid')) throw new DebtError('Khoản đã đóng, ngày trả không hợp lệ hoặc số tiền vượt dư nợ');
    if (message.includes('request_id')) throw new DebtError('Yêu cầu đã được ghi nhận. Hãy tải lại sổ vay nợ.');
    throw error;
  }
}

export async function createDebt(db: D1Database, input: CreateDebtInput): Promise<DebtRecord> {
  await ensureDebtSchema(db);
  const d = debtFields(input);
  const now = new Date().toISOString();
  const hidden = await cashExclusion(db, input, d);
  const meta = await write(db, db.prepare(`INSERT INTO debts (
    direction, counterparty_name, counterparty_phone, title, principal_amount,
    interest_rate, started_at, due_date, note, created_at, updated_at, linked_transaction_id, auto_transaction, request_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(d.direction, d.name, d.phone, d.title, d.principal, d.interest, d.start, d.due, d.note, now, now, ...transactionLink(hidden ? { ...input, request_id: hidden.key } : input)), hidden?.statement);
  const created = await getDebtById(db, meta.last_row_id);
  if (!created) throw new DebtError('Không thể đọc khoản vay vừa tạo');
  return created;
}

export async function updateDebt(db: D1Database, id: number, patch: UpdateDebtInput) {
  const existing = await getDebtById(db, id);
  if (!existing) return null;
  const d = debtFields({ ...existing, ...patch });
  if (existing.linked_transaction_id && (d.direction !== existing.direction || d.principal !== existing.principal_amount ||
      d.start !== existing.started_at)) throw new DebtError('Không thể thay đổi tiền gốc, ngày hoặc loại khoản đã gắn giao dịch');
  if (existing.paid_amount && d.direction !== existing.direction) throw new DebtError('Không thể đổi chiều khoản đã thanh toán');
  if (d.principal < existing.paid_amount) throw new DebtError('Tiền gốc không được thấp hơn số tiền đã trả');
  if (existing.payments?.some(p => p.paid_at < d.start)) throw new DebtError('Ngày bắt đầu sau ngày thanh toán');
  const status: DebtStatus = d.principal === existing.paid_amount ? 'settled' : existing.paid_amount ? 'partial' : 'open';
  const cancelled = patch.status === 'cancelled' || (patch.status === undefined && existing.status === 'cancelled');
  if (patch.status !== undefined && !['open', 'cancelled', status].includes(patch.status)) {
    throw new DebtError('Hãy ghi nhận đủ số tiền để tất toán');
  }
  // The guard rejects a stale edit if a concurrent payment or status change won.
  const result = await write(db, db.prepare(`UPDATE debts SET direction=?, counterparty_name=?, counterparty_phone=?,
    title=?, principal_amount=?, interest_rate=?, started_at=?, due_date=?, note=?, status=?, settled_at=?, updated_at=?
    WHERE id=? AND paid_amount=? AND status=? AND updated_at=?`)
    .bind(d.direction, d.name, d.phone, d.title, d.principal, d.interest, d.start, d.due, d.note,
      cancelled ? 'cancelled' : status, !cancelled && status === 'settled' ? existing.payments?.[0]?.paid_at || todayVnIsoDate() : null,
      new Date().toISOString(), id, existing.paid_amount, existing.status, existing.updated_at));
  if (!result.changes) throw new DebtError('Khoản vay vừa thay đổi, hãy tải lại');
  return getDebtById(db, id);
}

export async function deleteDebt(db: D1Database, id: number) {
  await ensureDebtSchema(db);
  return (await write(db, db.prepare('DELETE FROM debts WHERE id=?').bind(id))).changes > 0;
}

export async function addDebtPayment(db: D1Database, id: number, input: CreateDebtPaymentInput) {
  await ensureDebtSchema(db);
  const hidden = await cashExclusion(db, input, id);
  const result = await write(db, db.prepare(`INSERT INTO debt_payments
    (debt_id,amount,paid_at,note,created_at,linked_transaction_id,auto_transaction,request_id)
    SELECT id,?,?,?,?,?,?,? FROM debts WHERE id=?`)
    .bind(money(input.amount), day(input.paid_at), text(input.note, 2000), new Date().toISOString(), ...transactionLink(hidden ? { ...input, request_id: hidden.key } : input), id), hidden?.statement);
  return result.changes ? getDebtById(db, id) : null;
}

export async function deleteDebtPayment(db: D1Database, id: number, payment: number) {
  await ensureDebtSchema(db);
  const result = await write(db, db.prepare('DELETE FROM debt_payments WHERE id=? AND debt_id=?').bind(payment, id));
  return result.changes ? getDebtById(db, id) : null;
}

export async function exportDebtsCsv(
  db: D1Database,
  filters?: { direction?: string; status?: string; q?: string },
): Promise<string> {
  const { items } = await listDebts(db, filters);
  const esc = (v: unknown): string => {
    let s = String(v ?? '').replace(/[\r\n]/g, ' ');
    if (/^\s*[=+@-]|^[\t]/.test(s)) s = "'" + s;
    return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const statusLabel: Record<DebtStatus, string> = {
    open: 'Chưa trả',
    partial: 'Trả một phần',
    settled: 'Đã tất toán',
    cancelled: 'Đã huỷ',
  };
  const header = [
    'ID',
    'Loại',
    'Đối tác',
    'SĐT / Liên hệ',
    'Khoản vay',
    'Tiền gốc',
    'Đã trả/thu',
    'Còn lại',
    'Lãi suất (%/năm)',
    'Trạng thái',
    'Ngày bắt đầu',
    'Hạn trả',
    'Ngày tất toán',
    'Ghi chú',
  ].join(',');
  const lines = items.map((d) =>
    [
      d.id,
      d.direction === 'lend' ? 'Cho vay (Phải thu)' : 'Đi vay (Phải trả)',
      esc(d.counterparty_name),
      esc(d.counterparty_phone),
      esc(d.title),
      d.principal_amount,
      d.paid_amount,
      d.remaining_amount,
      d.interest_rate,
      esc(d.is_overdue ? `${statusLabel[d.status]} (Quá hạn)` : statusLabel[d.status]),
      d.started_at,
      d.due_date || '',
      d.settled_at || '',
      esc(d.note),
    ].join(','),
  );
  return `\uFEFF${[header, ...lines].join('\n')}`;
}

interface DebtRequest {
  method: string;
  path: string;
  query: string;
  body: Record<string, unknown>;
}

export async function debtRequest(db: D1Database, { method, path, query, body }: DebtRequest): Promise<[number, unknown]> {
  const params = new URLSearchParams(query);
  const filters = {
    direction: params.get('direction') || undefined,
    status: params.get('status') || undefined,
    q: params.get('q') || undefined,
  };
  const missing: [number, unknown] = [404, { error: 'Không tìm thấy khoản vay hoặc đợt thanh toán' }];
  try {
    if (path === '/api/debts') {
      if (method === 'GET') return [200, await listDebts(db, filters)];
      if (method === 'POST') return [201, await createDebt(db, body as unknown as CreateDebtInput)];
    }
    if (path === '/api/debts/export.csv' && method === 'GET') return [200, await exportDebtsCsv(db, filters)];
    const match = path.match(/^\/api\/debts\/([1-9]\d*)(\/payments(?:\/([1-9]\d*))?)?$/);
    if (!match) return missing;
    const id = Number(match[1]);
    let result: DebtRecord | null = null;
    if (match[2]) {
      if (method === 'POST' && !match[3]) result = await addDebtPayment(db, id, body as unknown as CreateDebtPaymentInput);
      if (method === 'DELETE' && match[3]) result = await deleteDebtPayment(db, id, Number(match[3]));
    } else if (method === 'GET') result = await getDebtById(db, id);
    else if (method === 'PATCH' || method === 'PUT') result = await updateDebt(db, id, body);
    else if (method === 'DELETE' && await deleteDebt(db, id)) return [200, { ok: true, id }];
    return result ? [200, result] : missing;
  } catch (error) {
    if (error instanceof DebtError) return [400, { error: error.message }];
    return [500, { error: 'Không thể xử lý sổ vay nợ' }];
  }
}
