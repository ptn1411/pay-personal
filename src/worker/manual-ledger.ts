import { findBank } from '../shared/banks';
import { shouldAutoExcludeFromReport } from '../shared/report-exclude';
import type { KnownAccountOption } from '../shared/types';
import { matchSavedBankAccount, normalizeAccountNumber } from '../shared/vietqr';
import {
  invalidateDashboardCache, mapTransactionRow, normalizeTransactionDatePatch,
  readBankAccounts, TransactionValidationError,
} from './db';
import { storedRules } from './transaction-tags';

function canonicalCode(raw: string) {
  return findBank(raw)?.code || raw.trim().toUpperCase();
}

// Suggestions only. Historical accounts never become payment destinations.
async function listKnownAccounts(db: D1Database): Promise<KnownAccountOption[]> {
  const saved = await readBankAccounts(db);
  const seen = new Set<string>();
  const out: KnownAccountOption[] = [];

  for (const acc of saved) {
    const code = canonicalCode(acc.bank_code);
    const num = normalizeAccountNumber(acc.account_number);
    if (!code || !num) continue;
    const key = `${code}::${num.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: `saved:${acc.id}`,
      bank_code: code,
      bank_name: acc.bank_name,
      account_number: num,
      account_holder: acc.account_holder || null,
      aliases: acc.aliases || [],
      is_saved: true,
      is_default: acc.is_default,
    });
  }

  // Group on the account index and read the name only for one row per pair.
  const { results } = await db.prepare(`
    SELECT bank_code, bank_name, account_number FROM transactions
    WHERE id IN (
      SELECT MAX(id) FROM transactions
      WHERE account_number IS NOT NULL AND account_number != ''
      GROUP BY bank_code, account_number
    ) ORDER BY bank_code, account_number
  `).all<{ bank_code: string; bank_name: string; account_number: string }>();

  for (const row of results) {
    const code = canonicalCode(row.bank_code);
    const num = normalizeAccountNumber(row.account_number);
    if (!code || code === 'CASH' || code === 'OTHER' || !num) continue;
    if (matchSavedBankAccount(code, num, saved)) continue;
    const key = `${code}::${num.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const bankName = String(row.bank_name || '').trim() || findBank(code)?.shortName || code;
    out.push({
      id: `tx:${code}:${num}`,
      bank_code: code,
      bank_name: bankName,
      account_number: num,
      account_holder: null,
      is_saved: false,
      is_default: false,
    });
  }

  return out;
}

interface RequestData {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

export async function manualLedgerRequest(db: D1Database, { method, path, body }: RequestData): Promise<[number, object]> {
  if (method === 'GET' && path === '/api/known-accounts') {
    return [200, { data: await listKnownAccounts(db) }];
  }
  if (method !== 'POST' || path !== '/api/transactions') return [404, { error: 'Không tìm thấy' }];
  const invalid = (error: string): [number, object] => [400, { ok: false, error }];
  const { amount, transaction_type: direction } = body ?? {};
  if (direction !== 'credit' && direction !== 'debit') return invalid('Loại giao dịch không hợp lệ');
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0 || amount > 1_000_000_000_000) {
    return invalid('Số tiền phải là số nguyên từ 1 đến 1.000.000.000.000 đồng');
  }
  if (body.exclude_from_report !== undefined && typeof body.exclude_from_report !== 'boolean') {
    return invalid('Cờ ẩn không hợp lệ');
  }
  for (const key of ['bank_code', 'bank_name', 'account_number', 'sender_name', 'description', 'transaction_date']) {
    if (body[key] != null && typeof body[key] !== 'string') return invalid('Thông tin giao dịch không hợp lệ');
  }
  const nowIso = new Date().toISOString();
  let txDateIso: string;
  try {
    txDateIso = new Date(normalizeTransactionDatePatch(body.transaction_date, nowIso)).toISOString();
  } catch (error) {
    if (error instanceof TransactionValidationError) return invalid(error.message);
    throw error;
  }

  const bankCode = canonicalCode(String(body.bank_code || '')) || 'CASH';
  let accountNumber = normalizeAccountNumber(String(body.account_number ?? '')) || null;
  if (bankCode.length > 24 || bankCode === 'OTHER' || (accountNumber && (bankCode === 'CASH' || accountNumber.length > 60))) {
    return invalid('Ngân hàng hoặc số tài khoản không hợp lệ');
  }
  const matched = accountNumber ? matchSavedBankAccount(bankCode, accountNumber, await readBankAccounts(db)) : null;
  if (matched) accountNumber = normalizeAccountNumber(matched.account_number);
  const bankName = bankCode === 'CASH' ? 'Tiền mặt / Ghi tay' :
    matched?.bank_name || findBank(bankCode)?.shortName || String(body.bank_name || '').trim().slice(0, 80) || bankCode;
  const description = String(body.description || '').trim().slice(0, 300) ||
    (direction === 'credit' ? 'Thu tiền thủ công' : 'Chi tiền thủ công');
  const senderName = String(body.sender_name || '').trim().slice(0, 120) || null;
  const excludeFlag = body.exclude_from_report || shouldAutoExcludeFromReport({
    bank_code: bankCode, bank_name: bankName, account_number: accountNumber,
    description, sender_name: senderName, transaction_type: direction,
  }, await storedRules(db));

  const ins = await db
    .prepare(
      `INSERT INTO transactions (
        order_id, reference_code, amount, bank_code, bank_name, account_number,
        sender_name, transaction_type, transaction_date, description, balance_after,
        source, webhook_status, exclude_from_report, raw_data, created_at
      ) VALUES (NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'manual', 'no_endpoint', ?, ?, ?) RETURNING *`,
    )
    .bind(
      amount,
      bankCode,
      bankName,
      accountNumber,
      senderName,
      direction,
      txDateIso,
      description,
      excludeFlag ? 1 : 0,
      JSON.stringify({ source: 'manual', bank_code: bankCode, account_number: accountNumber }),
      nowIso,
    )
    .first<Record<string, unknown>>();
  if (!ins) throw new Error('Không thể ghi giao dịch');
  invalidateDashboardCache(db);
  return [201, { ok: true, data: { ...mapTransactionRow(ins), tags: [], deliveries: [] } }];
}
