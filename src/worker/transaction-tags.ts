import { normalizeReportExcludeRules, shouldAutoExcludeFromReport, type ReportExcludeMatchTarget } from '../shared/report-exclude';
import type { TransactionTagRecord } from '../shared/types';
import { getTransactionDetail, invalidateDashboardCache } from './db';

export async function storedRules(db: D1Database) {
  const value = await db.prepare("SELECT value FROM settings WHERE key='report_exclude_rules'").first<string>('value');
  return normalizeReportExcludeRules(value);
}

// Keyset pagination keeps each request bounded even when every transaction matches.
async function applyRules(db: D1Database, body: Record<string, unknown>) {
  const rules = body.rules === undefined ? await storedRules(db) : normalizeReportExcludeRules(body.rules);
  const before = validId(body.before) ? body.before : Number.MAX_SAFE_INTEGER;
  const { results } = await db.prepare(`SELECT id,bank_code,account_number,sender_name,order_id,description,transaction_type
    FROM transactions WHERE id < ? AND exclude_from_report = 0 ORDER BY id DESC LIMIT 201`)
    .bind(before).all<ReportExcludeMatchTarget & { id: number }>();
  const page = results.slice(0, 200);
  const ids = page.filter(tx => shouldAutoExcludeFromReport(tx, rules)).map(tx => tx.id);
  let updated = 0;
  if (ids.length) {
    const result = await db.prepare(`UPDATE transactions SET exclude_from_report=1
      WHERE exclude_from_report=0 AND id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).run();
    updated = result.meta.changes;
    invalidateDashboardCache(db);
  }
  return { matched: ids.length, updated, before: results.length > page.length ? page.at(-1)?.id : null };
}

export async function listTransactionTags(db: D1Database): Promise<TransactionTagRecord[]> {
  const { results } = await db
    .prepare(
      `SELECT tg.id, tg.name, tg.color, tg.created_at, COUNT(tl.transaction_id) AS tx_count
       FROM transaction_tags tg
       LEFT JOIN transaction_tag_links tl ON tl.tag_id = tg.id
       GROUP BY tg.id
       ORDER BY tg.name ASC`,
    )
    .all<Record<string, unknown>>();
  return results.map((r) => ({
    id: Number(r.id),
    name: String(r.name || ''),
    color: String(r.color || '#2563eb'),
    count: Number(r.tx_count || 0),
    created_at: String(r.created_at || ''),
  }));
}

export async function createTransactionTag(db: D1Database, input: Record<string, unknown>) {
  const name = typeof input.name === 'string' ? input.name.normalize('NFC').replace(/\s+/g, ' ').trim() : '';
  if (!name || name.length > 40) return null;
  const color = typeof input.color === 'string' && /^#[a-f0-9]{6}$/i.test(input.color) ? input.color : '#2563eb';
  // SQLite NOCASE folds ASCII only. Reuse Vietnamese names regardless of case.
  const existing = (await db.prepare('SELECT * FROM transaction_tags').all<TransactionTagRecord>()).results
    .find(t => t.name.toLowerCase() === name.toLowerCase());
  if (existing) return existing;
  return db.prepare(`INSERT INTO transaction_tags(name,color,created_at) VALUES(?,?,?)
    ON CONFLICT(name) DO UPDATE SET name=transaction_tags.name RETURNING *`)
    .bind(name, color, new Date().toISOString()).first<TransactionTagRecord>();
}

function validId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export async function bulkTagTransactions(db: D1Database, ids: number[], tagId: number, remove: boolean) {
  const sql = remove
    ? 'DELETE FROM transaction_tag_links WHERE tag_id=? AND transaction_id IN (SELECT value FROM json_each(?))'
    : 'INSERT OR IGNORE INTO transaction_tag_links(tag_id,created_at,transaction_id) SELECT ?,?,value FROM json_each(?)';
  const values = JSON.stringify([...new Set(ids)]);
  const statement = db.prepare(sql);
  const result = await (remove ? statement.bind(tagId, values) : statement.bind(tagId, new Date().toISOString(), values)).run();
  return result.meta.changes;
}

type RequestData = { method: string; path: string; body: Record<string, unknown> };
export async function tagRequest(db: D1Database, { method, path, body }: RequestData): Promise<[number, object]> {
  const invalid: [number, object] = [400, { error: 'Thẻ hoặc giao dịch không hợp lệ' }];
  const missing: [number, object] = [404, { error: 'Không tìm thấy thẻ hoặc giao dịch' }];
  if (!body || typeof body !== 'object') return invalid;
  if (path === '/api/settings/report-exclude-apply' && method === 'POST') {
    return [200, { ok: true, data: await applyRules(db, body) }];
  }
  if (path === '/api/transaction-tags') {
    if (method === 'GET') return [200, { data: await listTransactionTags(db) }];
    if (method === 'POST') {
      const data = await createTransactionTag(db, body);
      return data ? [201, { data }] : [400, { error: 'Tên thẻ phải có từ 1 đến 40 ký tự' }];
    }
  }
  const tag = path.match(/^\/api\/transaction-tags\/(\d+)$/);
  if (tag && method === 'DELETE') {
    const res = await db.prepare('DELETE FROM transaction_tags WHERE id=?').bind(Number(tag[1])).run();
    return res.meta.changes ? [200, { ok: true }] : missing;
  }
  try {
    if (method === 'POST' && path === '/api/transactions/bulk-tag') {
      const { ids, tag_id, action = 'add' } = body;
      if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(validId) ||
        !validId(tag_id) || (action !== 'add' && action !== 'remove')) return invalid;
      const updated = await bulkTagTransactions(db, ids, tag_id, action === 'remove');
      return [200, { ok: true, updated }];
    }
    const tx = path.match(/^\/api\/transactions\/(\d+)\/tags$/);
    if (tx && method === 'PUT') {
      const id = Number(tx[1]);
      const ids = body.tag_ids;
      if (!validId(id) || !Array.isArray(ids) || !ids.every(validId)) return invalid;
      // D1 rolls back the whole batch if a referenced tag was deleted.
      await db.batch([
        db.prepare('DELETE FROM transaction_tag_links WHERE transaction_id=?').bind(id),
        db.prepare('INSERT INTO transaction_tag_links(transaction_id,created_at,tag_id) SELECT ?,?,value FROM json_each(?)')
          .bind(id, new Date().toISOString(), JSON.stringify([...new Set(ids)])),
      ]);
      const detail = await getTransactionDetail(db, id);
      return detail ? [200, { ok: true, data: detail.tags }] : missing;
    }
  } catch (e) {
    if (String(e).includes('FOREIGN KEY')) return invalid;
    throw e;
  }
  return missing;
}
