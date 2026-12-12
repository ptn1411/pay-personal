import type { StatementRow, Review } from '../shared/statement';
import { invalidateDashboardCache } from './db';

function day(date: string) {
  return new Date(Date.parse(date) + 7 * 3600000).toISOString().slice(0, 10);
}

export async function importStatement(db: D1Database, body: Record<string, unknown>) {
  const rows = body.rows as StatementRow[];
  if (
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > 5000 ||
    new Set(rows.map((r) => r?.line)).size !== rows.length ||
    rows.some(
      (r) =>
        !Number.isSafeInteger(r?.line) ||
        !Number.isSafeInteger(r.amount) ||
        r.amount <= 0 ||
        !['credit', 'debit'].includes(r.type) ||
        typeof r.hidden !== 'boolean' ||
        typeof r.memo !== 'string' ||
        r.memo.length > 1000 ||
        typeof r.ref !== 'string' ||
        r.ref.length > 128 ||
        !Number.isFinite(Date.parse(r.date)) ||
        new Date(r.date).toISOString() !== r.date,
    )
  ) {
    throw Error('Dòng sao kê không hợp lệ.');
  }
  const account = await db
    .prepare('SELECT bank_code,bank_name,account_number FROM bank_accounts WHERE id=?')
    .bind(Number(body.accountId))
    .first<{ bank_code: string; bank_name: string; account_number: string }>();
  if (!account || body.number !== account.account_number || body.bank !== account.bank_code)
    throw Error('Chọn lại tài khoản nhập.');
  const { bank_code: bank, bank_name: name, account_number: number } = account;
  const existing = await db
    .prepare(
      `SELECT reference_code ref, transaction_date date, amount, transaction_type type,
    description memo FROM transactions WHERE bank_code=? AND account_number=?
    AND (reference_code IN (SELECT value FROM json_each(?)) OR
      transaction_date BETWEEN ? AND ?)`,
    )
    .bind(
      bank,
      number,
      JSON.stringify(rows.map((r) => r.ref).filter(Boolean)),
      new Date(Math.min(...rows.map((r) => Date.parse(r.date))) - 86400000).toISOString(),
      new Date(Math.max(...rows.map((r) => Date.parse(r.date))) + 86400000).toISOString(),
    )
    .all<StatementRow>();
  const references = new Set<string>(),
    exact = new Set<string>(),
    similar = new Set<string>();
  function mark(r: StatementRow): Review['duplicate'] {
    const key = JSON.stringify([r.date, r.amount, r.type, r.memo || '']);
    const fuzzy = day(r.date) + ':' + r.amount + ':' + r.type;
    const certain = r.ref ? references.has(r.ref) : exact.has(key);
    const possible = similar.has(fuzzy);
    if (r.ref) references.add(r.ref);
    exact.add(key);
    similar.add(fuzzy);
    return certain ? 'certain' : possible ? 'possible' : undefined;
  }
  for (const r of existing.results) if (Number.isFinite(Date.parse(r.date))) mark(r);
  const review = rows.map((r) => ({ line: r.line, duplicate: mark(r) }));
  if (body.commit !== true) return { review };

  const approved = new Set(Array.isArray(body.approved) ? body.approved : []);
  const selected = rows.filter(
    (r, i) => review[i].duplicate !== 'certain' && (!review[i].duplicate || approved.has(r.line)),
  );
  const batchId = crypto.randomUUID();
  // Keep imports out of the live ingest/dispatch and payment matching pipeline.
  // Recheck duplicates in the insert statement, including after a client retry.
  const insert = db
    .prepare(
      `INSERT INTO transactions
    (bank_code,bank_name,account_number,transaction_date,amount,transaction_type,description,
     reference_code,source,webhook_status,exclude_from_report,raw_data,created_at)
    SELECT ?,?,?,r.value->>'date',r.value->>'amount',r.value->>'type',r.value->>'memo',
           NULLIF(r.value->>'ref',''),'import','no_endpoint',r.value->>'hidden',?,?
    FROM json_each(?) r
    WHERE EXISTS (SELECT 1 FROM bank_accounts WHERE id=? AND bank_code=? AND account_number=?)
    AND NOT EXISTS (SELECT 1 FROM transactions t WHERE bank_code=? AND account_number=?
      AND (CASE WHEN r.value->>'ref' != '' THEN t.reference_code = r.value->>'ref'
        ELSE t.transaction_date = r.value->>'date' AND t.amount = r.value->>'amount'
          AND t.transaction_type = r.value->>'type' AND coalesce(t.description,'') = r.value->>'memo' END))`,
    )
    .bind(
      bank,
      name,
      number,
      JSON.stringify({ import_batch: batchId }),
      new Date().toISOString(),
      JSON.stringify(selected),
      Number(body.accountId),
      bank,
      number,
      bank,
      number,
    );
  // D1 meta.changes includes writes made by the FTS and statistics triggers.
  const [, result] = await db.batch<{ n: number }>([insert, db.prepare('SELECT changes() AS n')]);
  const inserted = result.results[0].n;
  invalidateDashboardCache(db);
  return { batchId, inserted, skipped: rows.length - inserted };
}
