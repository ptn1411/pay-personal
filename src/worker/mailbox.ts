import { parseStoredMail } from '../shared/mail';
import { ensureSchema, getInboundEvent, inboundWhere, invalidateDashboardCache, listInboundEvents } from './db';
import type { Env } from './env';
import { reparseInboundEventWithAi } from './pipeline';

type RequestData = { path: string; method: string; query: string; body: Record<string, unknown> };
type Result = [number, object];
const missing: Result = [404, { error: 'Không tìm thấy tin đến' }];

function validIds(ids: unknown, max: number): number[] | null {
  if (!Array.isArray(ids) || !ids.length || ids.length > max ||
      !ids.every(id => Number.isSafeInteger(id) && id > 0)) return null;
  return [...new Set<number>(ids)];
}

async function removeEvents(db: D1Database, body: RequestData['body'], single: boolean): Promise<Result> {
  const { box, channel, status, q, delete_transaction: withTx } = body;
  const ids = validIds(body.ids, 200);
  // Never interpret an empty selection or an invalid filter as "delete everything".
  if (!ids && (body.ids !== undefined || body.all !== true || (box !== 'inbox' && box !== 'spam') ||
      [channel, status, q].some(value => value !== undefined && typeof value !== 'string'))) {
    return [400, { error: 'Chọn từ 1 đến 200 tin hoặc xác nhận phạm vi hộp thư cần xóa' }];
  }
  const { where, params } = ids
    ? { where: 'e.id IN (SELECT value FROM json_each(?))', params: [JSON.stringify(ids)] }
    : inboundWhere({
        box: box === 'spam' ? 'spam' : 'inbox',
        channel: typeof channel === 'string' ? channel : undefined,
        status: typeof status === 'string' ? status : undefined,
        q: typeof q === 'string' ? q : undefined,
      });
  const scope = `e.status <> 'pending' AND ${where}`;
  let deleted = 0;
  let deletedTransactions = 0;
  if (withTx === true) {
    // Pin the selection before the unlink trigger changes status and box. Recheck
    // both IDs inside the batch so a concurrent reparse cannot lose its new link.
    const { results } = await db.prepare(`SELECT e.id, e.transaction_id FROM inbound_events e WHERE ${scope}`)
      .bind(...params).all<{ id: number; transaction_id: number | null }>();
    const selection = JSON.stringify(results.map(e => [e.id, e.transaction_id]));
    const txs = `SELECT e.transaction_id FROM inbound_events e JOIN json_each(?) j
      ON e.id = json_extract(j.value, '$[0]') AND e.transaction_id = json_extract(j.value, '$[1]')
      WHERE e.status <> 'pending'`;
    // D1 meta.changes includes trigger and index maintenance writes.
    const [count, , , events] = await db.batch<{ n: number }>([
      db.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE id IN (${txs})`).bind(selection),
      db.prepare(`DELETE FROM webhook_deliveries WHERE transaction_id IN (${txs})`).bind(selection),
      db.prepare(`DELETE FROM transactions WHERE id IN (${txs})`).bind(selection),
      db.prepare(`DELETE FROM inbound_events WHERE status <> 'pending' AND transaction_id IS NULL
        AND id IN (SELECT json_extract(value, '$[0]') FROM json_each(?))`).bind(selection),
    ]);
    deletedTransactions = Number(count.results[0].n);
    deleted = events.meta.changes;
  } else {
    const res = await db.prepare(`DELETE FROM inbound_events AS e WHERE ${scope}`).bind(...params).run();
    deleted = res.meta.changes;
  }
  if (single && !deleted) {
    if (await getInboundEvent(db, ids![0])) return [409, { error: 'Tin đang được xử lý' }];
    return missing;
  }
  invalidateDashboardCache(db);
  return [200, { ok: true, deleted, deleted_transactions: deletedTransactions }];
}

// Both entrypoints authenticate the administrator before calling this handler.
export async function mailboxRequest(
  env: Env, req: RequestData, waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Result> {
  const { path, method, body } = req;
  const db = env.DB;
  const query = new URLSearchParams(req.query);
  await ensureSchema(db);
  if (path === '/api/inbound-events' && method === 'GET') {
    const box = query.get('box');
    const data = await listInboundEvents(db, {
      box: box === 'spam' || box === 'inbox' ? box : undefined,
      channel: query.get('channel') || undefined, status: query.get('status') || undefined,
      q: query.get('q') || undefined, limit: Number(query.get('limit') || 60), offset: Number(query.get('offset')),
      includePayload: query.get('view') !== 'summary' && (query.get('view') === 'full' ||
        ['1', 'true', 'yes'].includes(query.get('include_payload') || '') || (!box && !query.has('view'))),
    });
    return [200, { data }];
  }
  if (method === 'POST' && path === '/api/inbound-events/bulk-delete') return removeEvents(db, body, false);
  const reparse = (eventId: number) => reparseInboundEventWithAi({ db, env, eventId, waitUntil });
  if (method === 'POST' && path === '/api/inbound-events/bulk-reparse') {
    const ids = validIds(body.ids, 30);
    if (!ids) return [400, { error: 'Chọn từ 1 đến 30 tin để phân tích' }];
    const counts = { processed: 0, duplicate: 0, already_linked: 0, skipped: 0, failed: 0 };
    for (const id of ids) {
      try {
        counts[(await reparse(id)).status]++;
      } catch {
        counts.failed++;
      }
    }
    return [200, { ok: true, total: ids.length, ...counts }];
  }
  const match = path.match(/^\/api\/inbound-events\/(\d+)(?:\/(mark-spam|reparse))?$/);
  if (!match) return missing;
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id) || id < 1) return [400, { error: 'ID tin không hợp lệ' }];
  if (method === 'GET' && !match[2]) {
    const data = await getInboundEvent(db, id);
    if (!data) return missing;
    const mail = data.channel === 'email' ? parseStoredMail(data.payload_json) : null;
    let payload = data.channel === 'email' ? null : data.payload_json;
    if (payload) {
      try { payload = JSON.stringify(JSON.parse(payload), null, 2); } catch { /* plain text webhook */ }
    }
    return [200, { data, mail, webhook_payload: payload }];
  }
  if (method === 'DELETE' && !match[2]) {
    return removeEvents(db, { ids: [id], delete_transaction: ['1', 'true'].includes(query.get('delete_transaction') || '') }, true);
  }
  if (method === 'POST' && match[2] === 'mark-spam') {
    const changed = await db.prepare(`UPDATE inbound_events SET status = 'skipped', error_message = 'Đã chuyển vào Spam'
      WHERE id = ? AND transaction_id IS NULL AND status NOT IN ('pending', 'rejected_spoof')`).bind(id).run();
    if (!changed.meta.changes) {
      if (!await getInboundEvent(db, id)) return missing;
      return [409, { error: 'Không thể chuyển tin đã liên kết, đang xử lý hoặc bị từ chối sang Spam' }];
    }
    invalidateDashboardCache(db);
    return [200, { ok: true }];
  }
  if (method === 'POST' && match[2] === 'reparse') {
    try { return [200, await reparse(id)]; }
    catch (err) {
      if (err instanceof Error && err.message === 'Không tìm thấy tin đến') return missing;
      return [409, { error: 'Không phân tích lại được tin này. Chỉ chọn tin đã bỏ qua và chưa liên kết.' }];
    }
  }
  return [405, { error: 'Phương thức không hỗ trợ' }];
}
