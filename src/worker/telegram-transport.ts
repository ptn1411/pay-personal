import { sha256Hex } from './crypto';

export interface BotConfig {
  secret: string;
  fingerprint: string;
  users: string[];
  origin: string;
  username: string;
}

export function parseTelegramChatIds(raw: string) {
  return [...new Set(raw.split(/[,;\s]+/).filter(Boolean))];
}

export async function telegramCall(token: string, method: string, data: Record<string, unknown> | FormData) {
  const multipart = data instanceof FormData;
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(12000),
    headers: multipart ? {} : { 'Content-Type': 'application/json' },
    body: multipart ? data : JSON.stringify(data),
  });
  if (!response.ok) throw new Error('Telegram API unavailable');
  const reply = await response.json<{ ok: boolean; result: Record<string, unknown> }>();
  if (!reply.ok) throw new Error('Telegram API rejected request');
  return reply.result;
}

// Read credentials afresh on each update. Changing the token or destination revokes
// command access until an administrator registers the new pair.
export async function credentials(db: D1Database) {
  const { results } = await db.prepare(
    "SELECT key, value FROM settings WHERE key IN ('telegram_enabled','telegram_bot_token','telegram_chat_id','telegram_bot_config')",
  ).all<{ key: string; value: string }>();
  const values = new Map(results.map(r => [r.key, r.value]));
  const token = values.get('telegram_bot_token') || '';
  const chat = values.get('telegram_chat_id') || '';
  const enabled = values.get('telegram_enabled') === 'true';
  const fingerprint = await sha256Hex(token + '/' + chat);
  const stored: BotConfig | null = JSON.parse(values.get('telegram_bot_config') || 'null');
  const config = stored?.fingerprint === fingerprint ? stored : null;
  return { token, chat, enabled, fingerprint, config };
}

// Only confirmed payment-link state can close a QR as paid. Claim the row once
// even when the payment event and the scheduled sweep overlap.
export async function finishTelegramQrSessions(db: D1Database) {
  const { token, chat, enabled, config } = await credentials(db);
  if (!enabled || !config) return;
  const { results } = await db.prepare(`SELECT s.link_id, s.chat_id, s.message_id, l.order_code, l.status
    FROM telegram_qr_sessions s LEFT JOIN payment_links l ON l.id=s.link_id
    WHERE s.bot_id=? AND s.chat_id IN (SELECT value FROM json_each(?)) AND (s.expires_at <= ? OR l.id IS NULL OR
      l.status IN ('paid','overpaid','expired','cancelled')) LIMIT 8`)
    .bind(token.split(':')[0], JSON.stringify(parseTelegramChatIds(chat)), new Date().toISOString())
    .all<{ link_id: number; chat_id: string; message_id: number; order_code: string; status: string }>();
  for (const row of results) {
    const claim = await db.prepare('DELETE FROM telegram_qr_sessions WHERE link_id=? AND message_id=?')
      .bind(row.link_id, row.message_id).run();
    if (!claim.meta.changes) continue;
    const status = ['paid', 'overpaid'].includes(row.status) ? 'Đã nhận thanh toán'
      : !row.status || row.status === 'cancelled' ? 'Đã hủy' : 'Hết thời gian chờ';
    const text = `VietQR ${row.order_code || ''} · ${status}`;
    const target = { chat_id: row.chat_id, message_id: row.message_id };
    await telegramCall(token, 'deleteMessage', target)
      .catch(() => telegramCall(token, 'editMessageCaption', { ...target, caption: text }).catch(() => {}));
    await telegramCall(token, 'sendMessage', { chat_id: row.chat_id, text }).catch(() => {});
  }
}
