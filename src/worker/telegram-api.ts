import { credentials, parseTelegramChatIds, telegramCall, type BotConfig } from './telegram-transport';
import { generateRandomSecret, timingSafeEqualStr } from './crypto';
import type { Env } from './env';
import { handleTelegramWebhookUpdate, TELEGRAM_BOT_COMMANDS, type TelegramUpdate } from './telegram-bot';

interface TelegramRequest {
  path: string;
  origin: string;
  secret?: string;
  body: Record<string, unknown>;
}

export async function telegramRequest(env: Env, ctx: ExecutionContext | undefined, req: TelegramRequest): Promise<[number, object]> {
  const db = env.DB;
  const webhook = req.path === '/api/telegram/webhook';
  const forbidden: [number, object] = [403, { error: 'Webhook không hợp lệ' }];
  if (webhook && !req.secret) return forbidden;
  const { token, chat, enabled, fingerprint, config } = await credentials(db);
  const valid = /^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token);
  if (webhook) {
    if (!valid || !enabled || !config?.secret || !req.secret || !await timingSafeEqualStr(req.secret, config.secret)) {
      return forbidden;
    }
    // Finish state transitions before Telegram delivers the next update.
    await handleTelegramWebhookUpdate(env, token, chat, config, req.body as TelegramUpdate, ctx)
      .catch(() => console.error('[telegram] Không thể xử lý bản cập nhật'));
    return [200, { ok: true }];
  }

  if (!valid) return [400, { error: 'Hãy lưu Bot Token hợp lệ trước.' }];
  const url = req.origin + '/api/telegram/webhook';
  try {
    if (req.path === '/api/telegram/webhook-info') {
      const info = await telegramCall(token, 'getWebhookInfo', {});
      return [200, { data: {
        active: !!config && enabled && info.url === url && config.origin === req.origin,
        users: config?.users || [],
        pending: Number(info.pending_update_count || 0),
      } }];
    }
    if (req.path === '/api/telegram/remove-webhook') {
      await db.prepare("DELETE FROM settings WHERE key = 'telegram_bot_config'").run();
      await telegramCall(token, 'deleteWebhook', {});
      return [200, { data: { active: false } }];
    }
    if (req.path !== '/api/telegram/setup-webhook') return [404, { error: 'Không tìm thấy' }];
    const chats = parseTelegramChatIds(chat);
    if (!enabled || !chats.length || chats.length > 10 || chats.some(id => !/^-?[1-9]\d{0,15}$/.test(id)) || !req.origin.startsWith('https://')) {
      return [400, { error: 'Cần bật Telegram, lưu 1–10 Chat ID dạng số và dùng HTTPS.' }];
    }
    const users = [...new Set(String(req.body.allowed_users ?? '').split(/[,;\s]+/).filter(Boolean))];
    if (users.length > 50 || users.some(id => !/^[1-9]\d{0,15}$/.test(id)) || (chats.some(id => id.startsWith('-')) && !users.length)) {
      return [400, { error: 'Nhóm cần ít nhất một User ID. Chỉ nhập ID số dương, tối đa 50 người.' }];
    }
    const { username } = await telegramCall(token, 'getMe', {});
    if (typeof username !== 'string' || !/^\w+$/.test(username)) throw new Error('Invalid bot');
    const secret = generateRandomSecret('', 32);
    await db.prepare(`CREATE TABLE IF NOT EXISTS telegram_updates (
      bot_id TEXT NOT NULL, update_id INTEGER NOT NULL, received_at INTEGER NOT NULL,
      PRIMARY KEY (bot_id, update_id))`).run();
    await db.prepare('CREATE INDEX IF NOT EXISTS telegram_received ON telegram_updates(received_at)').run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS telegram_qr_sessions (
      link_id INTEGER PRIMARY KEY, bot_id TEXT NOT NULL, chat_id TEXT NOT NULL,
      message_id INTEGER NOT NULL, expires_at TEXT NOT NULL)`).run();
    await telegramCall(token, 'setMyCommands', { commands: TELEGRAM_BOT_COMMANDS });
    await telegramCall(token, 'setWebhook', {
      url, secret_token: secret, allowed_updates: ['message', 'callback_query'], max_connections: 1,
    });
    const value: BotConfig = { secret, fingerprint, users, origin: req.origin, username };
    await db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('telegram_bot_config',?)").bind(JSON.stringify(value)).run();
    return [200, { data: { active: true, users } }];
  } catch {
    return [502, { error: 'Không thể hoàn tất kết nối Telegram. Kiểm tra Bot Token và trạng thái webhook.' }];
  }
}
