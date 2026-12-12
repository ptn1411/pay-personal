import { findBank } from '../shared/banks';
import { computeCreditCardSummary, isCreditCardRepaymentText } from '../shared/credit-cards';
import { parseCsvNumber, parseCsvTable } from '../shared/csv';
import type { BankAccountRecord, CreditCardInstallmentRecord, DebtDirection } from '../shared/types';
import { matchSavedBankAccount, normalizeAccountNumber } from '../shared/vietqr';
import {
  ensureSchema,
  invalidateBankAccountsCache,
  invalidateTransactionCaches,
  listBankAccounts,
  mapBankAccountRow,
  mapTransactionRow,
  TX_SUMMARY_COLUMNS,
} from './db';
import { addDebtPayment, createDebt } from './debts';
import { manualLedgerRequest } from './manual-ledger';

export async function deleteBankAccountWithOptions(
  db: D1Database,
  id: number,
  options?: { deleteTransactions?: boolean },
): Promise<{ ok: boolean; deleted_transactions: number }> {
  await ensureSchema(db);
  const accounts = await listBankAccounts(db);
  const target = accounts.find((a) => a.id === id);
  let deletedTransactions = 0;

  if (target && options?.deleteTransactions) {
    const allTx = await db
      .prepare('SELECT id, bank_code, account_number FROM transactions')
      .all<{ id: number; bank_code: string; account_number: string | null }>();
    const matchingIds = (allTx.results || [])
      .filter((tx) => Boolean(matchSavedBankAccount(tx.bank_code, tx.account_number, [target])))
      .map((tx) => tx.id);

    for (let i = 0; i < matchingIds.length; i += 100) {
      const chunk = matchingIds.slice(i, i + 100);
      const placeholders = chunk.map(() => '?').join(', ');
      await db.prepare(`DELETE FROM transactions WHERE id IN (${placeholders})`).bind(...chunk).run();
      deletedTransactions += chunk.length;
    }
  }

  await db.batch([
    db.prepare('DELETE FROM credit_card_installments WHERE card_id = ?').bind(id),
    db.prepare('DELETE FROM bank_accounts WHERE id = ?').bind(id),
  ]);
  invalidateBankAccountsCache(db);
  if (deletedTransactions > 0) {
    invalidateTransactionCaches(db);
  }
  return { ok: true, deleted_transactions: deletedTransactions };
}

export async function listCreditCardSummaries(db: D1Database, now: Date = new Date()) {
  await ensureSchema(db);
  const accounts = await listBankAccounts(db);
  const cards = accounts.filter((a) => a.account_type === 'credit_card');
  if (cards.length === 0) {
    return { cards: [], payment_accounts: accounts.filter((a) => a.account_type !== 'credit_card') };
  }
  const sinceIso = new Date(now.getTime() - 95 * 86_400_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT ${TX_SUMMARY_COLUMNS} FROM transactions WHERE COALESCE(transaction_date, created_at) >= ? ORDER BY COALESCE(transaction_date, created_at) DESC, id DESC LIMIT 1000`,
    )
    .bind(sinceIso)
    .all<Record<string, unknown>>();
  const txs = results.map(mapTransactionRow);
  const { results: instRows } = await db
    .prepare('SELECT * FROM credit_card_installments ORDER BY status ASC, id DESC LIMIT 200')
    .all<Record<string, unknown>>();
  const instByCard = new Map<number, CreditCardInstallmentRecord[]>();
  for (const r of instRows) {
    const item: CreditCardInstallmentRecord = {
      id: Number(r.id),
      card_id: Number(r.card_id),
      title: String(r.title || ''),
      total_amount: Math.max(0, Number(r.total_amount || 0)),
      total_months: Math.max(1, Number(r.total_months || 1)),
      monthly_amount: Math.max(0, Number(r.monthly_amount || 0)),
      paid_months: Math.max(0, Number(r.paid_months || 0)),
      start_date: String(r.start_date || ''),
      note: String(r.note || ''),
      status: r.status === 'completed' ? 'completed' : 'active',
      created_at: String(r.created_at || ''),
    };
    const arr = instByCard.get(item.card_id) || [];
    arr.push(item);
    instByCard.set(item.card_id, arr);
  }
  return {
    cards: cards.map((card) => computeCreditCardSummary(card, txs, now, instByCard.get(card.id) || [])),
    payment_accounts: accounts.filter((a) => a.account_type !== 'credit_card'),
  };
}

export async function repayCreditCard(
  db: D1Database,
  params: {
    cardId: number;
    amount: number;
    fromAccountId?: number | null;
    note?: string;
    paidAt?: string;
  },
): Promise<{ ok: boolean; card_id: number; amount: number }> {
  await ensureSchema(db);
  const amount = Math.round(Number(params.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Số tiền thanh toán thẻ phải lớn hơn 0');
  }
  const accounts = await listBankAccounts(db);
  const card = accounts.find((a) => a.id === params.cardId && a.account_type === 'credit_card');
  if (!card) {
    throw new Error('Không tìm thấy thẻ tín dụng');
  }
  const paidIso = (() => {
    if (params.paidAt) {
      const d = new Date(params.paidAt);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return new Date().toISOString();
  })();
  const nowIso = new Date().toISOString();
  const noteSuffix = params.note?.trim() ? ` - ${params.note.trim()}` : '';
  const tail = card.account_number.slice(-4);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `INSERT INTO transactions (
          order_id, reference_code, amount, bank_code, bank_name, account_number,
          sender_name, transaction_type, transaction_date, description, balance_after,
          source, webhook_status, exclude_from_report, raw_data, created_at
        ) VALUES (NULL, NULL, ?, ?, ?, ?, NULL, 'credit', ?, ?, NULL, 'manual', 'sent', 1, '', ?)`,
      )
      .bind(
        amount,
        card.bank_code,
        card.bank_name,
        card.account_number,
        paidIso,
        `Thanh toán dư nợ thẻ ${card.bank_name} (${tail})${noteSuffix}`,
        nowIso,
      ),
  ];

  if (params.fromAccountId) {
    const srcAcc = accounts.find((a) => a.id === params.fromAccountId && a.account_type !== 'credit_card');
    if (srcAcc) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO transactions (
              order_id, reference_code, amount, bank_code, bank_name, account_number,
              sender_name, transaction_type, transaction_date, description, balance_after,
              source, webhook_status, exclude_from_report, raw_data, created_at
            ) VALUES (NULL, NULL, ?, ?, ?, ?, NULL, 'debit', ?, ?, NULL, 'manual', 'sent', 1, '', ?)`,
          )
          .bind(
            amount,
            srcAcc.bank_code,
            srcAcc.bank_name,
            srcAcc.account_number,
            paidIso,
            `Trả nợ thẻ tín dụng ${card.bank_name} (${tail})${noteSuffix}`,
            nowIso,
          ),
      );
    }
  }

  await db.batch(stmts);
  invalidateTransactionCaches(db);
  return { ok: true, card_id: card.id, amount };
}

export async function convertTransactionToCreditCardRepayment(
  db: D1Database,
  params: {
    transactionId: number;
    cardId: number;
    note?: string;
  },
): Promise<{ ok: boolean; card_id: number; source_transaction_id: number; amount: number }> {
  await ensureSchema(db);
  const tx = await db
    .prepare(
      `SELECT id, amount, bank_code, bank_name, account_number, reference_code,
              transaction_type, transaction_date, description, created_at
       FROM transactions WHERE id = ? LIMIT 1`,
    )
    .bind(params.transactionId)
    .first<{
      id: number;
      amount: number;
      bank_code: string;
      bank_name: string;
      account_number: string | null;
      reference_code: string | null;
      transaction_type: 'credit' | 'debit';
      transaction_date: string;
      description: string | null;
      created_at: string;
    }>();

  if (!tx) {
    throw new Error('Không tìm thấy giao dịch nguồn');
  }
  const amount = Math.round(Number(tx.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Số tiền giao dịch không hợp lệ');
  }

  const accounts = await listBankAccounts(db);
  const card = accounts.find((a) => a.id === params.cardId && a.account_type === 'credit_card');
  if (!card) {
    throw new Error('Không tìm thấy thẻ tín dụng');
  }

  const existing = await db
    .prepare(`SELECT id FROM transactions WHERE description LIKE ? LIMIT 1`)
    .bind(`%(từ GD #${tx.id})%`)
    .first<{ id: number }>();
  if (existing) {
    throw new Error(`Giao dịch #${tx.id} đã được chuyển thành thanh toán thẻ trước đó`);
  }

  const nowIso = new Date().toISOString();
  const paidIso = tx.transaction_date || tx.created_at || nowIso;
  const tail = card.account_number.slice(-4);
  const noteSuffix = params.note?.trim() ? ` - ${params.note.trim()}` : '';

  await db.batch([
    db.prepare(`UPDATE transactions SET exclude_from_report = 1 WHERE id = ?`).bind(tx.id),
    db
      .prepare(
        `INSERT INTO transactions (
          order_id, reference_code, amount, bank_code, bank_name, account_number,
          sender_name, transaction_type, transaction_date, description, balance_after,
          source, webhook_status, exclude_from_report, raw_data, created_at
        ) VALUES (NULL, ?, ?, ?, ?, ?, NULL, 'credit', ?, ?, NULL, 'manual', 'sent', 1, '', ?)`,
      )
      .bind(
        tx.reference_code,
        amount,
        card.bank_code,
        card.bank_name,
        card.account_number,
        paidIso,
        `Thanh toán dư nợ thẻ ${card.bank_name} (${tail}) (từ GD #${tx.id})${noteSuffix}`,
        nowIso,
      ),
  ]);
  invalidateTransactionCaches(db);
  return { ok: true, card_id: card.id, source_transaction_id: tx.id, amount };
}

export async function createCreditCardInstallment(
  db: D1Database,
  params: {
    cardId: number;
    title: string;
    totalAmount: number;
    totalMonths: number;
    paidMonths?: number;
    startDate?: string;
    note?: string;
  },
): Promise<CreditCardInstallmentRecord> {
  await ensureSchema(db);
  const title = (params.title || '').trim();
  const totalAmount = Math.round(Number(params.totalAmount || 0));
  const totalMonths = Math.max(1, Math.min(60, Math.trunc(Number(params.totalMonths || 0))));
  const paidMonths = Math.max(0, Math.min(totalMonths, Math.trunc(Number(params.paidMonths || 0))));
  if (!title || totalAmount <= 0) {
    throw new Error('Vui lòng nhập tên khoản trả góp và tổng số tiền hợp lệ');
  }
  const accounts = await listBankAccounts(db);
  const card = accounts.find((a) => a.id === params.cardId && a.account_type === 'credit_card');
  if (!card) {
    throw new Error('Không tìm thấy thẻ tín dụng');
  }
  const monthlyAmount = Math.round(totalAmount / totalMonths);
  const startDate = (params.startDate || '').trim() || new Date().toISOString().slice(0, 10);
  const status: 'active' | 'completed' = paidMonths >= totalMonths ? 'completed' : 'active';
  const nowIso = new Date().toISOString();
  const res = await db
    .prepare(
      `INSERT INTO credit_card_installments (
        card_id, title, total_amount, total_months, monthly_amount, paid_months, start_date, note, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(card.id, title, totalAmount, totalMonths, monthlyAmount, paidMonths, startDate, (params.note || '').trim(), status, nowIso)
    .run();
  return {
    id: Number(res.meta.last_row_id),
    card_id: card.id,
    title,
    total_amount: totalAmount,
    total_months: totalMonths,
    monthly_amount: monthlyAmount,
    paid_months: paidMonths,
    start_date: startDate,
    note: (params.note || '').trim(),
    status,
    created_at: nowIso,
  };
}

export async function advanceCreditCardInstallment(
  db: D1Database,
  planId: number,
  recordTransaction: boolean = false,
): Promise<{ ok: boolean; paid_months: number; status: 'active' | 'completed' }> {
  await ensureSchema(db);
  const row = await db
    .prepare('SELECT * FROM credit_card_installments WHERE id = ?')
    .bind(planId)
    .first<Record<string, unknown>>();
  if (!row) {
    throw new Error('Không tìm thấy kế hoạch trả góp');
  }
  const totalMonths = Math.max(1, Number(row.total_months || 1));
  const currentPaid = Math.max(0, Number(row.paid_months || 0));
  if (currentPaid >= totalMonths) {
    return { ok: true, paid_months: currentPaid, status: 'completed' };
  }
  const nextPaid = currentPaid + 1;
  const nextStatus: 'active' | 'completed' = nextPaid >= totalMonths ? 'completed' : 'active';
  const stmts: D1PreparedStatement[] = [
    db
      .prepare('UPDATE credit_card_installments SET paid_months = ?, status = ? WHERE id = ?')
      .bind(nextPaid, nextStatus, planId),
  ];

  if (recordTransaction) {
    const accounts = await listBankAccounts(db);
    const card = accounts.find((a) => a.id === Number(row.card_id));
    if (card) {
      const nowIso = new Date().toISOString();
      stmts.push(
        db
          .prepare(
            `INSERT INTO transactions (
              order_id, reference_code, amount, bank_code, bank_name, account_number,
              sender_name, transaction_type, transaction_date, description, balance_after,
              source, webhook_status, exclude_from_report, raw_data, created_at
            ) VALUES (NULL, NULL, ?, ?, ?, ?, NULL, 'debit', ?, ?, NULL, 'manual', 'sent', 0, '', ?)`,
          )
          .bind(
            Math.max(0, Number(row.monthly_amount || 0)),
            card.bank_code,
            card.bank_name,
            card.account_number,
            nowIso,
            `Trả góp kỳ ${nextPaid}/${totalMonths}: ${String(row.title || '')}`,
            nowIso,
          ),
      );
    }
  }

  await db.batch(stmts);
  if (recordTransaction) invalidateTransactionCaches(db);
  return { ok: true, paid_months: nextPaid, status: nextStatus };
}

export async function deleteCreditCardInstallment(db: D1Database, planId: number): Promise<void> {
  await ensureSchema(db);
  await db.prepare('DELETE FROM credit_card_installments WHERE id = ?').bind(planId).run();
}

export {
  BACKUP_TABLES_RESTORE_ORDER,
  exportFullBackup,
  restoreFullBackup,
  resetSelectedData,
  type ResetSelectedDataResult,
} from './db-maintenance';

const CREDIT_CARD_TX_CUE_RE =
  /(?:th[eẻ]\s*(?:t[ií]n\s+d[uụ]ng|td|qt|qu[oố]c\s+t[eế])|credit\s*card|h[aạ]n\s+m[uứ]c\s+kh[aả]\s+d[uụ]ng|d[uư]\s+n[oợ]\s+(?:hi[eệ]n\s+t[aạ]i\s+tr[eê]n\s+)?th[eẻ]|th[eẻ]\s*[:#]?\s*(?:[0-9]{4}[\s.-]*[xX*]{2,}|[xX*]{1,12}[\s.-]*[0-9]{4}|(?:\.{2,}|…|[dđ]u[oô]i|s[oố]\s+cu[oố]i)\s*[0-9]{4}))/i;

function parseVndInline(raw: string | undefined): number {
  if (!raw) return 0;
  const digits = raw.replace(/[^0-9]/g, '');
  const val = Number(digits);
  return Number.isFinite(val) && val > 0 ? Math.round(val) : 0;
}

export async function maybeAutoCreateCreditCard(
  db: D1Database,
  params: {
    bank_code: string;
    bank_name: string;
    account_number: string | null;
    subject?: string | null;
    rawData: string;
    description?: string | null;
  },
): Promise<BankAccountRecord | null> {
  const bankCode = String(params.bank_code || '').trim().toUpperCase();
  if (!bankCode || bankCode === 'OTHER' || bankCode === 'CASH') return null;

  const cleanAcc = normalizeAccountNumber(params.account_number).toUpperCase();
  if (!cleanAcc || !/\d{4}$/.test(cleanAcc)) return null;

  const combinedText = [params.subject || '', params.description || '', params.rawData || ''].join(' ');
  if (!CREDIT_CARD_TX_CUE_RE.test(combinedText)) return null;
  if (isCreditCardRepaymentText(combinedText)) return null;

  const existing = await listBankAccounts(db);
  const already = matchSavedBankAccount(bankCode, cleanAcc, existing);
  if (already) return null;

  const exactDup = existing.find(
    (a) =>
      String(a.bank_code || '').toUpperCase() === bankCode &&
      normalizeAccountNumber(a.account_number).toUpperCase() === cleanAcc,
  );
  if (exactDup) return null;

  const debtMatch = combinedText.match(/d[uư]\s+n[oợ]\s+(?:hi[eệ]n\s+t[aạ]i\s+(?:tr[eê]n\s+th[eẻ]\s+)?)?(?:l[aà]\s*)?(?:VND|vn[dđ]|đ|₫)?\s*([0-9][0-9.,]{3,})/i);
  const availMatch = combinedText.match(/h[aạ]n\s+m[uứ]c\s+kh[aả]\s+d[uụ]ng\s*(?:l[aà]\s*)?(?:VND|vn[dđ]|đ|₫)?\s*([0-9][0-9.,]{3,})/i);
  const debtAmt = parseVndInline(debtMatch?.[1]);
  const availAmt = parseVndInline(availMatch?.[1]);
  const inferredLimit = debtAmt > 0 && availAmt > 0 ? debtAmt + availAmt : 0;

  const bankMeta = findBank(bankCode);
  const nowIso = new Date().toISOString();
  const ins = await db
    .prepare(
      `INSERT INTO bank_accounts (
        bank_code, bank_bin, bank_name, account_number, account_holder, default_prefix,
        aliases_json, account_type, credit_limit, statement_day, payment_due_day,
        cashback_rate_pct, cashback_cap_monthly, due_reminder_enabled, due_reminder_days_before,
        is_default, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, '[]', 'credit_card', ?, 25, 10, 0, 0, 0, 3, 0, ?)`,
    )
    .bind(
      bankMeta?.code || bankCode,
      bankMeta?.bin || '',
      params.bank_name || bankMeta?.shortName || bankCode,
      cleanAcc,
      'CHU THE',
      'DH',
      inferredLimit,
      nowIso,
    )
    .run();
  invalidateBankAccountsCache(db);
  const row = await db
    .prepare('SELECT * FROM bank_accounts WHERE id = ? LIMIT 1')
    .bind(Number(ins.meta.last_row_id))
    .first<Record<string, unknown>>();
  return row ? mapBankAccountRow(row) : null;
}


export async function importTransactionsCsv(
  db: D1Database,
  csvText: string,
): Promise<{ imported: number; skipped: number; errors: string[] }> {
  await ensureSchema(db);
  const { normalizedHeaders, rows } = parseCsvTable(csvText);
  if (normalizedHeaders.length === 0 || rows.length === 0) {
    throw new Error('File CSV trống hoặc không có dòng dữ liệu hợp lệ');
  }

  const colIdx = (...candidates: string[]): number =>
    normalizedHeaders.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));

  const idxDate = colIdx('thoi gian', 'ngay', 'transaction date', 'date');
  const idxBank = colIdx('ngan hang', 'bank code', 'bank');
  const idxAcc = colIdx('so tai khoan', 'account number', 'tai khoan');
  const idxType = colIdx('loai', 'transaction type', 'type');
  const idxAmount = colIdx('so tien', 'amount');
  const idxOrder = colIdx('ma don', 'order id');
  const idxRef = colIdx('ma tham chieu', 'reference code');
  const idxSender = colIdx('nguoi gui', 'sender');
  const idxDesc = colIdx('noi dung', 'description', 'ghi chu');
  const idxExclude = colIdx('an bao cao', 'exclude');

  if (idxAmount < 0) {
    throw new Error('Thiếu cột Số tiền (VND) trong file CSV');
  }

  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (let i = 0; i < Math.min(rows.length, 500); i += 1) {
    const r = rows[i];
    const amt = Math.abs(parseCsvNumber(r[idxAmount]));
    if (!Number.isFinite(amt) || amt <= 0) {
      skipped += 1;
      continue;
    }

    const rawType = idxType >= 0 ? (r[idxType] || '').toLowerCase() : '';
    const txType: 'credit' | 'debit' =
      rawType.includes('chi') || rawType.includes('debit') || rawType.includes('-') ? 'debit' : 'credit';

    const rawDate = idxDate >= 0 ? (r[idxDate] || '').trim() : '';
    let txDate = new Date().toISOString();
    if (/^\d{4}-\d{2}-\d{2}/.test(rawDate)) {
      txDate = rawDate.includes('T') ? rawDate : `${rawDate.slice(0, 10)}T12:00:00+07:00`;
    } else {
      const dm = rawDate.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
      if (dm) {
        const yyyy = dm[3];
        const mm = dm[2].padStart(2, '0');
        const dd = dm[1].padStart(2, '0');
        const hh = (dm[4] || '12').padStart(2, '0');
        const mi = (dm[5] || '00').padStart(2, '0');
        const ss = (dm[6] || '00').padStart(2, '0');
        txDate = `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+07:00`;
      }
    }

    const rawExcl = idxExclude >= 0 ? (r[idxExclude] || '').trim().toLowerCase() : '';
    const excludeFromReport = rawExcl === 'có' || rawExcl === 'co' || rawExcl === '1' || rawExcl === 'true';

    try {
      const [status, resBody] = await manualLedgerRequest(db, {
        method: 'POST',
        path: '/api/transactions',
        body: {
          amount: Math.round(amt),
          transaction_type: txType,
          bank_code: (idxBank >= 0 ? r[idxBank] : '') || 'CASH',
          bank_name: (idxBank >= 0 ? r[idxBank] : '') || 'Tiền mặt / CSV',
          account_number: idxAcc >= 0 ? r[idxAcc] || undefined : undefined,
          sender_name: idxSender >= 0 ? r[idxSender] || undefined : undefined,
          description: (idxDesc >= 0 ? r[idxDesc] : '') || 'Nhập từ CSV',
          transaction_date: txDate,
          exclude_from_report: excludeFromReport,
        },
      });
      if (status >= 400) {
        throw new Error(String((resBody as { error?: string })?.error || 'Lỗi nhập dòng CSV'));
      }
      imported += 1;
    } catch (e) {
      skipped += 1;
      if (errors.length < 5) {
        errors.push(`Dòng ${i + 2}: ${e instanceof Error ? e.message : 'Lỗi không xác định'}`);
      }
    }
  }

  return { imported, skipped, errors };
}

export async function importDebtsCsv(
  db: D1Database,
  csvText: string,
): Promise<{ imported: number; skipped: number; errors: string[] }> {
  await ensureSchema(db);
  const { normalizedHeaders, rows } = parseCsvTable(csvText);
  if (normalizedHeaders.length === 0 || rows.length === 0) {
    throw new Error('File CSV trống hoặc không có dòng dữ liệu hợp lệ');
  }

  const colIdx = (...candidates: string[]): number =>
    normalizedHeaders.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));

  const idxDir = colIdx('loai', 'direction', 'type');
  const idxParty = colIdx('doi tac', 'counterparty', 'nguoi');
  const idxPhone = colIdx('sdt', 'lien he', 'phone');
  const idxTitle = colIdx('khoan vay', 'title', 'tieu de');
  const idxPrincipal = colIdx('tien goc', 'principal', 'so tien');
  const idxPaid = colIdx('da tra', 'da thu', 'paid');
  const idxRate = colIdx('lai suat', 'interest');
  const idxStart = colIdx('ngay bat dau', 'start date');
  const idxDue = colIdx('han tra', 'due date');
  const idxNote = colIdx('ghi chu', 'note');

  if (idxParty < 0 || idxPrincipal < 0) {
    throw new Error('Thiếu cột Đối tác hoặc Tiền gốc trong file CSV');
  }

  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (let i = 0; i < Math.min(rows.length, 300); i += 1) {
    const r = rows[i];
    const party = (r[idxParty] || '').trim();
    const principal = Math.abs(parseCsvNumber(r[idxPrincipal]));
    if (!party || !Number.isFinite(principal) || principal <= 0) {
      skipped += 1;
      continue;
    }

    const rawDir = idxDir >= 0 ? (r[idxDir] || '').toLowerCase() : '';
    const direction: DebtDirection = rawDir.includes('di vay') || rawDir.includes('borrow') || rawDir.includes('phai tra') ? 'borrow' : 'lend';
    const paid = idxPaid >= 0 ? Math.max(0, parseCsvNumber(r[idxPaid]) || 0) : 0;
    const rate = idxRate >= 0 ? Math.max(0, parseCsvNumber(r[idxRate]) || 0) : 0;

    try {
      const created = await createDebt(db, {
        direction,
        counterparty_name: party,
        counterparty_phone: idxPhone >= 0 ? r[idxPhone] || undefined : undefined,
        title: (idxTitle >= 0 ? r[idxTitle] : '') || `Khoản ${direction === 'lend' ? 'cho vay' : 'đi vay'} (${party})`,
        principal_amount: Math.round(principal),
        interest_rate: rate,
        started_at: idxStart >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(r[idxStart] || '') ? r[idxStart] : undefined,
        due_date: idxDue >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(r[idxDue] || '') ? r[idxDue] : undefined,
        note: idxNote >= 0 ? r[idxNote] || undefined : undefined,
      });
      if (paid > 0) {
        await addDebtPayment(db, created.id, {
          amount: Math.min(Math.round(paid), Math.round(principal)),
          note: 'Số đã trả/thu khi nhập CSV',
          create_transaction: false,
        });
      }
      imported += 1;
    } catch (e) {
      skipped += 1;
      if (errors.length < 5) {
        errors.push(`Dòng ${i + 2}: ${e instanceof Error ? e.message : 'Lỗi không xác định'}`);
      }
    }
  }

  return { imported, skipped, errors };
}
