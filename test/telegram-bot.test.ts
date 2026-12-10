import { describe, expect, it } from 'vitest';
import {
  buildTransactionInlineKeyboard,
  parseTelegramChatIds,
  resolveTelegramTargetChatIds,
  retryTransactionDeliveries,
  sendTelegramTransactionAlert,
} from '../src/worker/dispatcher';
import {
  extractNaturalVnDateTime,
  parseQuickNaturalExpense,
  buildTxQuickSelectRows,
  QUICK_REPLY_KEYBOARD,
  buildExportCsvMenu,
  buildReportMessage,
  TELEGRAM_BOT_COMMANDS,
} from '../src/worker/telegram-bot';
import { buildDailyBarSeries, buildPieBreakdown } from '../src/shared/report-charts';
import { shouldAutoExcludeFromReport } from '../src/shared/report-exclude';
import { renderBarChartPng, renderPieChartPng } from '../src/worker/chart-png';
import { getSettings, updateSettings } from '../src/worker/db';

describe('Telegram multi-recipient & bot commands', () => {
  it('parses multiple personal and group chat IDs separated by commas, spaces or newlines', () => {
    expect(parseTelegramChatIds('123456789, -1001234567890\n987654321; 123456789 invalid')).toEqual([
      '123456789',
      '-1001234567890',
      '987654321',
    ]);
    expect(parseTelegramChatIds('')).toEqual([]);
  });

  it('defines slash commands and quick reply keyboard', () => {
    const cmds = TELEGRAM_BOT_COMMANDS.map((c) => c.command);
    expect(cmds).toContain('menu');
    expect(cmds).toContain('homnay');
    expect(cmds).toContain('thang');
    expect(cmds).toContain('ganday');
    expect(cmds).toContain('tim');
    expect(cmds).toContain('the');
    expect(QUICK_REPLY_KEYBOARD.keyboard.length).toBe(4);
  });

  it('parses natural Vietnamese time expressions like "185k ăn tối lúc 8h tối" accurately', () => {
    const now1 = Date.parse('2026-12-09T01:24:00+07:00');
    const parsed = parseQuickNaturalExpense('185k ăn tối lúc 8h tối', now1);
    expect(parsed).not.toBeNull();
    expect(parsed?.amount).toBe(185_000);
    expect(parsed?.transaction_type).toBe('debit');
    expect(parsed?.transaction_date).toBe('2026-12-08T20:00:00+07:00');

    const now2 = Date.parse('2026-12-09T10:00:00+07:00');
    expect(extractNaturalVnDateTime('50k cà phê 7h30 sáng', now2)).toBe('2026-12-09T07:30:00+07:00');
    expect(extractNaturalVnDateTime('200k hôm qua 19h15', now2)).toBe('2026-12-08T19:15:00+07:00');
    expect(extractNaturalVnDateTime('300k ngày 05/12 lúc 14h', now2)).toBe('2026-12-05T14:00:00+07:00');
  });
});

import { webcrypto } from 'node:crypto';
import { vi } from 'vitest';
if (!globalThis.crypto) {
  (globalThis as unknown as { crypto: Crypto }).crypto = webcrypto as unknown as Crypto;
}
import {
  expireDueTelegramQrSessions,
  handlePaidTelegramQrSessions,
  handleTelegramWebhookUpdate,
} from '../src/worker/telegram-bot';
import type { Env } from '../src/worker/env';

function createMockDb() {
  const settings = new Map<string, string>([
    ['telegram_bot_token', '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11'],
    ['telegram_chat_id', '-100100200300'],
    ['telegram_allowed_users', JSON.stringify(['100001001'])],
    ['telegram_enabled', 'true'],
  ]);
  const txs = new Map<number, Record<string, unknown>>([
    [
      1,
      {
        id: 1,
        order_id: null,
        reference_code: null,
        amount: 185000,
        bank_code: 'CAKE',
        bank_name: 'CAKE',
        account_number: '123456789',
        sender_name: null,
        transaction_type: 'debit',
        transaction_date: '2026-12-08T13:09:18.000Z',
        description: 'chuyen tien',
        balance_after: 811216,
        source: 'webhook',
        webhook_status: 'no_endpoint',
        raw_data: null,
        exclude_from_report: 0,
        created_at: '2026-12-08T18:46:18.000Z',
      },
    ],
  ]);
  const tags = new Map<number, { id: number; name: string; color: string; created_at: string }>();
  const tagLinks: Array<{ transaction_id: number; tag_id: number }> = [];
  let nextTagId = 1;
  const qrSessions: Array<{
    id: number;
    chat_id: string;
    message_id: number;
    payment_link_id: number | null;
    order_code: string;
    expected_amount: number;
    ttl_minutes: number;
    expires_at: string;
    status: string;
    created_at: string;
  }> = [];
  const paymentLinks = new Map<number, { id: number; order_code: string; status: string }>();

  const makeStmt = (sql: string, args: unknown[] = []) => ({
    bind: (...bArgs: unknown[]) => makeStmt(sql, bArgs),
    async first<T>() {
      if (sql.includes('SELECT value FROM settings WHERE key = ?')) {
        const v = settings.get(String(args[0]));
        return (v !== undefined ? { value: v } : null) as T;
      }
      if (sql.includes('SELECT * FROM payment_links WHERE id = ?')) {
        return {
          id: 21,
          order_code: 'PAY7788',
          title: 'VietQR',
          expected_amount: 500000,
          bank_code: 'VCB',
          account_number: '1012345678',
          account_holder: 'NGUYEN VAN A',
          status: 'pending',
          expires_at: '2099-01-01T00:00:00.000Z',
          created_at: '2026-12-08T00:00:00.000Z',
        } as T;
      }
      if (sql.includes('SELECT * FROM transactions WHERE id = ?')) {
        return (txs.get(Number(args[0])) || null) as T;
      }
      if (sql.includes('SELECT id, name, color, created_at FROM transaction_tags WHERE name = ?')) {
        const found = Array.from(tags.values()).find((t) => t.name.toLowerCase() === String(args[0]).toLowerCase());
        return (found || null) as T;
      }
      if (sql.includes('SELECT total_count AS cnt FROM tx_global_stats')) {
        return { cnt: txs.size } as T;
      }
      if (sql.includes('SELECT COUNT(*) AS cnt FROM transactions')) {
        return { cnt: txs.size } as T;
      }
      return null as T;
    },
    async all<T>() {
      if (sql.includes('SELECT key, value FROM settings')) {
        return {
          results: Array.from(settings.entries()).map(([key, value]) => ({ key, value })) as T[],
        };
      }
      if (sql.includes('FROM transaction_tags tg')) {
        return {
          results: Array.from(tags.values()).map((t) => ({
            ...t,
            tx_count: tagLinks.filter((l) => l.tag_id === t.id).length,
          })) as T[],
        };
      }
      if (sql.includes('FROM transaction_tag_links tl')) {
        const txId = Number(args[0]);
        const res = tagLinks
          .filter((l) => l.transaction_id === txId)
          .map((l) => {
            const tg = tags.get(l.tag_id)!;
            return { transaction_id: txId, ...tg };
          });
        return { results: res as T[] };
      }
      if (sql.includes("FROM telegram_qr_sessions WHERE status = 'pending' AND expires_at <=")) {
        const nowIso = String(args[0]);
        return {
          results: qrSessions.filter((s) => s.status === 'pending' && s.expires_at <= nowIso) as T[],
        };
      }
      if (sql.includes("FROM telegram_qr_sessions WHERE status = 'pending'")) {
        return {
          results: [...qrSessions].filter((s) => s.status === 'pending').reverse() as T[],
        };
      }
      if (sql.includes('SELECT * FROM transactions WHERE id = ?')) {
        const row = txs.get(Number(args[0]));
        return { results: (row ? [row] : []) as T[] };
      }
      if (sql.includes('FROM bank_accounts')) {
        return {
          results: [
            {
              id: 1,
              bank_code: 'VCB',
              bank_bin: '970436',
              bank_name: 'Vietcombank',
              account_number: '1012345678',
              account_holder: 'NGUYEN VAN A',
              default_prefix: 'DH',
              is_default: 1,
            },
          ] as T[],
        };
      }
      if (sql.includes('FROM transactions')) {
        return { results: Array.from(txs.values()) as T[] };
      }
      return { results: [] as T[] };
    },
    async run() {
      if (sql.includes('INSERT INTO settings')) {
        settings.set(String(args[0]), String(args[1]));
        return { meta: { changes: 1, last_row_id: 1 } };
      }
      if (sql.includes('DELETE FROM settings WHERE key = ?')) {
        settings.delete(String(args[0]));
        return { meta: { changes: 1 } };
      }
      if (sql.includes('UPDATE transactions') && sql.includes('description = ?')) {
        const txId = Number(args[args.length - 1]);
        const tx = txs.get(txId);
        if (tx) {
          // description is at index 8 in updateTransaction
          if (args.length >= 12) tx.description = args[8];
          if (args.length >= 13) tx.exclude_from_report = args[11];
        }
        return { meta: { changes: tx ? 1 : 0 } };
      }
      if (sql.includes('INSERT INTO transaction_tags')) {
        const id = nextTagId++;
        tags.set(id, { id, name: String(args[0]), color: String(args[1]), created_at: String(args[2]) });
        return { meta: { changes: 1, last_row_id: id } };
      }
      if (sql.includes('DELETE FROM transaction_tag_links WHERE transaction_id = ?')) {
        const txId = Number(args[0]);
        for (let i = tagLinks.length - 1; i >= 0; i--) {
          if (tagLinks[i].transaction_id === txId) tagLinks.splice(i, 1);
        }
        return { meta: { changes: 1 } };
      }
      if (sql.includes('INSERT OR IGNORE INTO transaction_tag_links')) {
        tagLinks.push({ transaction_id: Number(args[0]), tag_id: Number(args[1]) });
        return { meta: { changes: 1 } };
      }
      if (sql.includes("UPDATE telegram_qr_sessions SET status = 'paid' WHERE id = ? AND status = 'pending'")) {
        const id = Number(args[0]);
        const s = qrSessions.find((x) => x.id === id && x.status === 'pending');
        if (s) {
          s.status = 'paid';
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      }
      if (sql.includes("UPDATE telegram_qr_sessions SET status = 'expired' WHERE id = ? AND status = 'pending'")) {
        const id = Number(args[0]);
        const s = qrSessions.find((x) => x.id === id && x.status === 'pending');
        if (s) {
          s.status = 'expired';
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      }
      if (sql.includes('INSERT INTO payment_links')) {
        return { meta: { changes: 1, last_row_id: 21 } };
      }
      if (sql.includes('INSERT INTO telegram_qr_sessions')) {
        return { meta: { changes: 1, last_row_id: 10 } };
      }
      if (sql.includes("UPDATE payment_links SET status = 'expired' WHERE id = ? AND status = 'pending'")) {
        const id = Number(args[0]);
        const pl = paymentLinks.get(id);
        if (pl && pl.status === 'pending') {
          pl.status = 'expired';
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      }
      return { meta: { changes: 0 } };
    },
  });

  const db = {
    prepare: (sql: string) => makeStmt(sql),
    async batch(stmts: Array<ReturnType<typeof makeStmt> & { _sql?: string }>) {
      const out = [];
      for (const st of stmts) {
        if (st && typeof st.all === 'function') {
          const a = await st.all();
          const r = await st.run();
          out.push({ results: a.results || [], ...r });
        }
      }
      return out;
    },
  } as unknown as D1Database;

  return { db, settings, txs, tags, tagLinks, qrSessions, paymentLinks };
}

describe('Telegram Bot interactive pending flows, /cancel, /empty & menu replacement', () => {
  it('supports editing without reply, /empty, /cancel cleanup, adding tag without reply, and replacing duplicate menus', async () => {
    const { db, txs, tags, tagLinks, settings } = createMockDb();
    const env = { DB: db } as Env;
    let nextMsgId = 100;
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = url.split('/').pop() || '';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ method, body });
      if (method === 'sendMessage') {
        return new Response(JSON.stringify({ ok: true, result: { message_id: nextMsgId++ } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    });

    try {
      // 1. Click "Sửa nội dung" -> sends prompt with /empty & /cancel -> user sends plain "Ăn" without replying
      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb1',
          from: { id: 100001001 },
          message: { chat: { id: -100100200300 }, message_id: 50 },
          data: 'tx:editprompt:1',
        },
      });
      const promptCall = calls.find((c) => c.method === 'sendMessage' && String(c.body.text).includes('/empty'));
      expect(promptCall).toBeDefined();
      expect(String(promptCall?.body.text)).toContain('/cancel');

      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 201,
          from: { id: 100001001 },
          chat: { id: -100100200300, type: 'group' },
          text: 'Ăn',
        },
      });
      expect(txs.get(1)?.description).toBe('Ăn');
      expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 100)).toBe(true);

      // 2. Click "Thêm thẻ" -> user sends plain "Y tế" without replying -> creates & attaches tag
      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb2',
          from: { id: 100001001 },
          message: { chat: { id: -100100200300 }, message_id: 50 },
          data: 'tx:addtagprompt:1',
        },
      });
      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 202,
          from: { id: 100001001 },
          chat: { id: -100100200300, type: 'group' },
          text: 'Y tế',
        },
      });
      expect(Array.from(tags.values()).some((t) => t.name === 'Y tế')).toBe(true);
      expect(tagLinks.some((l) => l.transaction_id === 1)).toBe(true);

      // 3. Click "Sửa nội dung" then type /empty -> clears description
      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb3',
          from: { id: 100001001 },
          message: { chat: { id: -100100200300 }, message_id: 50 },
          data: 'tx:editprompt:1',
        },
      });
      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 203,
          from: { id: 100001001 },
          chat: { id: -100100200300, type: 'group' },
          text: '/empty',
        },
      });
      expect(txs.get(1)?.description).toBeNull();

      // 4. Click "Sửa nội dung" then type /cancel -> deletes prompt & /cancel message, clears pending
      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb4',
          from: { id: 100001001 },
          message: { chat: { id: -100100200300 }, message_id: 50 },
          data: 'tx:editprompt:1',
        },
      });
      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 204,
          from: { id: 100001001 },
          chat: { id: -100100200300, type: 'group' },
          text: '/cancel',
        },
      });
      expect(settings.has('tg_pending:-100100200300:100001001')).toBe(false);
      expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 204)).toBe(true);

      // 5. Open same menu category twice -> deletes previous report menu message
      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 205,
          from: { id: 100001001 },
          chat: { id: -100100200300, type: 'group' },
          text: '📊 Báo cáo hôm nay',
        },
      });
      const firstMenuId = Number(settings.get('tg_menu:-100100200300:report'));
      expect(firstMenuId).toBeGreaterThan(0);

      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 206,
          from: { id: 100001001 },
          chat: { id: -100100200300, type: 'group' },
          text: '📊 Báo cáo hôm nay',
        },
      });
      expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === firstMenuId)).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('Telegram auto-deleting QR sessions & timeout', () => {
  it('deletes QR photo and sends success message when matching credit transaction arrives', async () => {
    const { db, qrSessions } = createMockDb();
    const env = { DB: db } as Env;
    qrSessions.push({
      id: 1,
      chat_id: '-1001234567890',
      message_id: 777,
      payment_link_id: 12,
      order_code: 'PAY9988',
      expected_amount: 150000,
      ttl_minutes: 10,
      expires_at: '2099-01-01T00:00:00.000Z',
      status: 'pending',
      created_at: '2026-12-08T10:00:00.000Z',
    });

    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const method = String(input).split('/').pop() || '';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 901 } }), { status: 200 });
    });

    try {
      const handled = await handlePaidTelegramQrSessions(
        db,
        env,
        {
          id: 42,
          order_id: null,
          reference_code: null,
          amount: 150000,
          bank_code: 'CAKE',
          bank_name: 'CAKE',
          account_number: '88889999',
          sender_name: null,
          transaction_type: 'credit',
          transaction_date: '2026-12-08T10:02:00.000Z',
          description: 'Chuyen khoan PAY9988',
          balance_after: 1500000,
          source: 'webhook',
          webhook_status: 'no_endpoint',
          raw_data: null,
          created_at: '2026-12-08T10:02:00.000Z',
        },
        null,
      );

      expect(handled).toBe(1);
      expect(qrSessions[0].status).toBe('paid');
      expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 777)).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.method === 'sendMessage' &&
            String(c.body.text).includes('THANH TOÁN VIETQR THÀNH CÔNG') &&
            String(c.body.text).includes('PAY9988'),
        ),
      ).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('deletes expired QR photo, expires linked payment_link, and notifies timeout', async () => {
    const { db, qrSessions, paymentLinks } = createMockDb();
    const env = { DB: db } as Env;
    paymentLinks.set(15, { id: 15, order_code: 'EXP123', status: 'pending' });
    qrSessions.push({
      id: 2,
      chat_id: '-1001234567890',
      message_id: 888,
      payment_link_id: 15,
      order_code: 'EXP123',
      expected_amount: 200000,
      ttl_minutes: 10,
      expires_at: '2020-01-01T00:00:00.000Z',
      status: 'pending',
      created_at: '2020-01-01T00:00:00.000Z',
    });

    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const method = String(input).split('/').pop() || '';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 902 } }), { status: 200 });
    });

    try {
      const expired = await expireDueTelegramQrSessions(db, env);
      expect(expired).toBe(1);
      expect(qrSessions[0].status).toBe('expired');
      expect(paymentLinks.get(15)?.status).toBe('expired');
      expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 888)).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.method === 'sendMessage' &&
            String(c.body.text).includes('EXP123') &&
            String(c.body.text).includes('10 phút'),
        ),
      ).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('Telegram quickmenu interactive input prompts', () => {
  it('prompts for input on "📱 Tạo VietQR" with /empty & /cancel and generates QR from plain follow-up text', async () => {
    const { db, settings } = createMockDb();
    const env = { DB: db } as Env;
    let nextMsgId = 500;
    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const method = String(input).split('/').pop() || '';
      const isForm = typeof FormData !== 'undefined' && init?.body instanceof FormData;
      const body =
        !isForm && init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : isForm
            ? { caption: String((init.body as FormData).get('caption') || '') }
            : {};
      calls.push({ method, body });
      if (method === 'sendMessage' || method === 'sendPhoto') {
        return new Response(JSON.stringify({ ok: true, result: { message_id: nextMsgId++ } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    });

    try {
      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 301,
          from: { id: 100001001 },
          chat: { id: -100100200300, type: 'group' },
          text: '📱 Tạo VietQR',
        },
      });
      const promptCall = calls.find((c) => c.method === 'sendMessage' && String(c.body.text).includes('/empty'));
      expect(promptCall).toBeDefined();
      expect(String(promptCall?.body.text)).toContain('/cancel');
      expect(promptCall?.body.reply_markup).toEqual(QUICK_REPLY_KEYBOARD);
      expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 301)).toBe(true);
      expect(settings.get('tg_pending:-100100200300:100001001')).toContain('create_qr');

      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 302,
          from: { id: 100001001 },
          chat: { id: -100100200300, type: 'group' },
          text: '500k Cafe',
        },
      });
      expect(settings.has('tg_pending:-100100200300:100001001')).toBe(false);
      expect(calls.some((c) => c.method === 'deleteMessage' && c.body.message_id === 500)).toBe(true);
      expect(calls.some((c) => c.method === 'sendPhoto' && String(c.body.caption).includes('500.000'))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('paginates transaction inline tag buttons when more than 6 tags exist', () => {
    const fakeTx = {
      id: 14,
      bank_code: 'VPB',
      bank_name: 'VPBank',
      account_number: '11****92',
      amount: 200165,
      transaction_type: 'credit' as const,
      description: 'Chuyen khoan tu Cake',
      order_id: null,
      reference_code: null,
      transaction_date: '2026-12-09 13:01:19',
      balance_after: null,
      source: 'webhook',
      webhook_status: 'no_endpoint',
      raw_data: null,
      created_at: '2026-12-09T06:01:19.000Z',
      tags: [{ id: 8, name: 'Ăn uống', color: '#10b981', created_at: '' }],
    };
    const allTags = Array.from({ length: 8 }, (_, idx) => ({
      id: idx + 1,
      name: `Thẻ ${idx + 1}`,
      color: '#6366f1',
      created_at: '',
    }));

    const page1 = buildTransactionInlineKeyboard(fakeTx, allTags, 1);
    const flat1 = page1.inline_keyboard.flat();
    expect(flat1.some((b) => b.callback_data === 'tx:tag:14:1:1')).toBe(true);
    expect(flat1.some((b) => b.callback_data === 'tx:tag:14:7:1')).toBe(false);
    expect(flat1.some((b) => b.callback_data === 'tx:tagpage:14:2' && b.text.includes('Thẻ sau'))).toBe(true);
    expect(flat1.some((b) => b.callback_data === 'ui:noop' && b.text === '📑 Thẻ 1/2')).toBe(true);

    const page2 = buildTransactionInlineKeyboard(fakeTx, allTags, 2);
    const flat2 = page2.inline_keyboard.flat();
    expect(flat2.some((b) => b.callback_data === 'tx:tag:14:7:2')).toBe(true);
    expect(flat2.some((b) => b.callback_data === 'tx:tag:14:8:2' && b.text.startsWith('✅ '))).toBe(true);
    expect(flat2.some((b) => b.callback_data === 'tx:tagpage:14:1' && b.text.includes('Thẻ trước'))).toBe(true);
    expect(flat2.some((b) => b.callback_data === 'ui:noop' && b.text === '📑 Thẻ 2/2')).toBe(true);
  });

  it('renders 1 summary inline button per transaction in list views', () => {
    const rows = buildTxQuickSelectRows([
      {
        id: 14,
        bank_code: 'VPB',
        bank_name: 'VPBank',
        account_number: '11****92',
        amount: 200165,
        transaction_type: 'credit',
        description: 'Chuyen khoan tu Cake',
        order_id: null,
        reference_code: null,
        transaction_date: '2026-12-09 13:01:19',
        balance_after: null,
        source: 'webhook',
        webhook_status: 'no_endpoint',
        raw_data: null,
        created_at: '2026-12-09T06:01:19.000Z',
      },
      {
        id: 13,
        bank_code: 'VIB',
        bank_name: 'MyVIB',
        account_number: '2192',
        amount: 205000,
        transaction_type: 'debit',
        description: 'Rut tien',
        order_id: null,
        reference_code: null,
        transaction_date: '2026-12-09 13:00:00',
        balance_after: null,
        source: 'webhook',
        webhook_status: 'no_endpoint',
        raw_data: null,
        created_at: '2026-12-09T06:00:15.000Z',
      },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveLength(1);
    expect(rows[0][0].callback_data).toBe('tx:view:14|txs:all:1');
    expect(rows[0][0].text).toContain('+200.165');
    expect(rows[0][0].text).toContain('VPBank');
    expect(rows[0][0].text).toContain('(#14)');
    expect(rows[1][0].callback_data).toBe('tx:view:13|txs:all:1');
    expect(rows[1][0].text).toContain('-205.000');
    expect(rows[1][0].text).toContain('MyVIB');
    expect(rows[1][0].text).toContain('(#13)');
  });

  it('supports /members in group and /user lookup with quick permission grant', async () => {
    const { db, settings } = createMockDb();
    const env = { DB: db } as Env;
    settings.set('tg_members:-100100200300', JSON.stringify([
      { id: '99887766', username: 'member_a', name: 'Member A', is_bot: false, last_seen_at: '2026-12-09T06:00:00.000Z' },
    ]));

    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let nextMsgId = 700;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = url.split('/').pop() || '';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ method, body });
      if (method === 'getChatMemberCount') {
        return new Response(JSON.stringify({ ok: true, result: 5 }), { status: 200 });
      }
      if (method === 'getChatAdministrators') {
        return new Response(
          JSON.stringify({
            ok: true,
            result: [
              { status: 'creator', user: { id: 100001001, first_name: 'Tester', username: 'hieunguyen', is_bot: false } },
              { status: 'administrator', can_delete_messages: false, user: { id: 12345, first_name: 'PayBot', username: 'pay_bot', is_bot: true } },
            ],
          }),
          { status: 200 },
        );
      }
      if (method === 'getChatMember') {
        return new Response(
          JSON.stringify({
            ok: true,
            result: {
              status: 'member',
              user: { id: 99887766, first_name: 'Member', last_name: 'A', username: 'member_a', is_bot: false },
            },
          }),
          { status: 200 },
        );
      }
      if (method === 'sendMessage') {
        return new Response(JSON.stringify({ ok: true, result: { message_id: nextMsgId++ } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    });

    try {
      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 401,
          from: { id: 100001001, first_name: 'Tester', username: 'hieunguyen' },
          chat: { id: -100100200300, type: 'group' },
          text: '/members',
        },
      });
      const membersMsg = calls.find((c) => c.method === 'sendMessage' && String(c.body.text).includes('THÀNH VIÊN NHÓM'));
      expect(membersMsg).toBeDefined();
      expect(String(membersMsg?.body.text)).toContain('Tổng TV: <b>5</b>');
      expect(String(membersMsg?.body.text)).toContain('Chưa bật quyền xóa tin');
      expect(String(membersMsg?.body.text)).toContain('99887766');

      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 402,
          from: { id: 100001001, first_name: 'Tester' },
          chat: { id: -100100200300, type: 'group' },
          text: '/user 99887766',
        },
      });
      const lookupMsg = calls.find((c) => c.method === 'sendMessage' && String(c.body.text).includes('THÔNG TIN THÀNH VIÊN'));
      expect(lookupMsg).toBeDefined();
      expect(String(lookupMsg?.body.text)).toContain('@member_a');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('retryTransactionDeliveries vẫn gửi lại Telegram ngay cả khi có webhook delivery thất bại và hỗ trợ fallback bỏ reply_markup', async () => {
    const db = createMockDb();
    const env = { DB: db as unknown as D1Database } as Env;
    const settings = {
      telegram_enabled: true,
      telegram_bot_token: '123456:ABCdefGHIjklMNOpqrSTUvwxYZ123456',
      telegram_chat_id: '-1001234567890, @test_channel',
    } as AppSettings;

    expect(parseTelegramChatIds(settings.telegram_chat_id)).toEqual(['-1001234567890', '@test_channel']);

    const sentPayloads: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.telegram.org')) {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        sentPayloads.push(body);
        if (body.reply_markup) {
          return new Response(JSON.stringify({ ok: false, description: 'Bad Request: inline keyboard invalid' }), {
            status: 400,
          });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 999 } }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    });

    try {
      const tx = {
        id: 55,
        order_id: 'DH55',
        reference_code: 'FT55',
        amount: 250000,
        bank_code: 'VPB',
        bank_name: 'VPBank',
        account_number: '11223344',
        sender_name: 'NGUYEN TEST',
        transaction_type: 'credit' as const,
        transaction_date: '2026-12-09T06:00:00.000Z',
        description: 'DH55 test retry',
        balance_after: 1000000,
        source: 'email',
        webhook_status: 'failed' as const,
        raw_data: null,
        created_at: '2026-12-09T06:00:00.000Z',
        deliveries: [
          {
            id: 10,
            transaction_id: 55,
            webhook_id: 1,
            webhook_name: 'Hook 1',
            url: 'https://example.com/hook',
            payload_json: '{}',
            status: 'pending' as const,
            response_code: 500,
            response_body: 'err',
            response_time_ms: 10,
            error_code: 'HTTP_500',
            error_message: 'err',
            request_headers_json: '{}',
            attempt_number: 0,
            last_attempt_at: '2026-12-09T06:00:00.000Z',
            next_attempt_at: '2099-12-09T06:00:00.000Z',
            created_at: '2026-12-09T06:00:00.000Z',
          },
        ],
      };

      const retryRes = await retryTransactionDeliveries(env.DB, tx, settings, false);
      expect(retryRes.telegram.ok).toBe(true);
      expect(sentPayloads.some((p) => p.chat_id === '-1001234567890' && !p.reply_markup)).toBe(true);
      expect(sentPayloads.some((p) => p.chat_id === '@test_channel' && !p.reply_markup)).toBe(true);

      const directAlert = await sendTelegramTransactionAlert(settings, tx, []);
      expect(directAlert.ok).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('tự động lưu thêm ID nhóm khi bot được thêm làm admin bởi user hợp lệ và cập nhật khi nâng cấp supergroup', async () => {
    const { db, settings } = createMockDb();
    settings.set('telegram_chat_id', '100001001');
    settings.set('telegram_allowed_users', JSON.stringify(['100001001']));
    const env = { DB: db } as Env;

    const sent: Array<{ chat_id: string; text: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { chat_id?: string; text?: string };
      if (body.chat_id && body.text) {
        sent.push({ chat_id: String(body.chat_id), text: body.text });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 700 } }), { status: 200 });
    });

    try {
      // 1. Non-admin status -> ignored
      await handleTelegramWebhookUpdate(env, {
        my_chat_member: {
          chat: { id: -100100200300, type: 'group', title: 'Nhóm test' },
          from: { id: 100001001, first_name: 'Tester' },
          new_chat_member: { status: 'member' },
        },
      });
      expect(settings.get('telegram_chat_id')).toBe('100001001');

      // 2. Unauthorized actor promoting bot -> ignored
      await handleTelegramWebhookUpdate(env, {
        my_chat_member: {
          chat: { id: -9999999999, type: 'group', title: 'Nhóm lạ' },
          from: { id: 111222333, first_name: 'Stranger' },
          new_chat_member: { status: 'administrator' },
        },
      });
      expect(settings.get('telegram_chat_id')).toBe('100001001');

      // 3. Authorized user promotes bot to admin -> auto-appended
      await handleTelegramWebhookUpdate(env, {
        my_chat_member: {
          chat: { id: -100100200300, type: 'group', title: 'Nhóm thu chi' },
          from: { id: 100001001, first_name: 'Tester' },
          new_chat_member: { status: 'administrator' },
        },
      });
      expect(settings.get('telegram_chat_id')).toBe('100001001, -100100200300');
      expect(sent.some((m) => m.chat_id === '-100100200300' && m.text.includes('Đã tự động lưu ID nhóm'))).toBe(true);

      // 4. Group upgrades to supergroup -> replaces old ID with -100...
      await handleTelegramWebhookUpdate(env, {
        message: {
          message_id: 501,
          chat: { id: -100100200300, type: 'group' },
          migrate_to_chat_id: -1001234567890,
        },
      });
      expect(settings.get('telegram_chat_id')).toBe('100001001, -1001234567890');
      expect(sent.some((m) => m.chat_id === '-1001234567890' && m.text.includes('Supergroup'))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('hỗ trợ quy tắc tự động ẩn khỏi báo cáo, nút tx:togglereport trên Telegram và bỏ qua giao dịch ẩn khi tổng hợp báo cáo', async () => {
    // 1. Auto-exclude rule matching (diacritic-insensitive + multi-keyword OR + multi-field AND)
    const rules = [
      {
        id: 'r1',
        name: 'Quỹ chung Alpha',
        enabled: true,
        keyword: 'quy chung, dong quy',
        bank_code: 'CAKE',
        transaction_type: 'credit' as const,
      },
      {
        id: 'r2',
        name: 'Disabled rule',
        enabled: false,
        keyword: 'an uong',
      },
    ];
    expect(
      shouldAutoExcludeFromReport(
        {
          bank_code: 'CAKE',
          bank_name: 'CAKE',
          account_number: 'Quỹ chung Alpha',
          description: 'dong quy nhom tu thang 10 den thang 12',
          transaction_type: 'credit',
        },
        rules,
      ),
    ).toBe(true);
    expect(
      shouldAutoExcludeFromReport(
        {
          bank_code: 'VCB',
          bank_name: 'Vietcombank',
          description: 'dong quy nhom',
          transaction_type: 'credit',
        },
        rules,
      ),
    ).toBe(false);
    expect(
      shouldAutoExcludeFromReport(
        {
          bank_code: 'CAKE',
          description: 'an uong',
          transaction_type: 'debit',
        },
        rules,
      ),
    ).toBe(false);

    // 2. Telegram callback tx:togglereport:1 toggles exclude_from_report
    const { db, txs } = createMockDb();
    const env = { DB: db } as Env;
    const edited: Array<{ text: string; keyboard: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/editMessageText')) {
        edited.push({
          text: String(body.text || ''),
          keyboard: JSON.stringify(body.reply_markup || {}),
        });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    });

    try {
      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb-toggle-1',
          from: { id: 100001001, first_name: 'Tester' },
          data: 'tx:togglereport:1',
          message: { message_id: 901, chat: { id: -100100200300, type: 'group' } },
        },
      });
      expect(txs.get(1)?.exclude_from_report).toBe(1);
      expect(edited[0]?.text).toContain('Đã ẩn khỏi báo cáo thu chi');
      expect(edited[0]?.keyboard).toContain('Hiện trong BC');

      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb-toggle-2',
          from: { id: 100001001, first_name: 'Tester' },
          data: 'tx:togglereport:1',
          message: { message_id: 901, chat: { id: -100100200300, type: 'group' } },
        },
      });
      expect(txs.get(1)?.exclude_from_report).toBe(0);
      expect(edited[1]?.keyboard).toContain('Ẩn khỏi BC');
    } finally {
      fetchSpy.mockRestore();
    }

    // 3. buildReportMessage omits excluded transactions from totals & shows excluded count
    txs.set(10, {
      id: 10,
      order_id: null,
      reference_code: null,
      amount: 300000,
      bank_code: 'CAKE',
      bank_name: 'CAKE',
      account_number: 'Quỹ chung Alpha',
      sender_name: null,
      transaction_type: 'credit',
      transaction_date: new Date().toISOString(),
      description: 'dong quy chung',
      balance_after: null,
      source: 'webhook',
      webhook_status: 'no_endpoint',
      raw_data: null,
      exclude_from_report: 1,
      created_at: new Date().toISOString(),
    });
    const report = await buildReportMessage(db, 'month');
    expect(report.text).toContain('Giao dịch tính báo cáo: <b>1</b>');
    expect(report.text).toContain('Tổng thu (0 GD)');
    expect(report.text).toContain('Tổng chi (1 GD)');
    expect(report.text.replace(/\u00a0/g, ' ')).toContain('+0 ₫');
    expect(report.text.replace(/\u00a0/g, ' ')).toContain('-185.000 ₫');
    expect(report.text).toContain('Đã ẩn khỏi báo cáo: <b>1</b> GD');
  });

  it('tạo biểu đồ tròn/cột PNG nội bộ và gửi qua Telegram khi bấm rptchart', async () => {
    const sampleTxs = [
      {
        id: 1,
        order_id: null,
        reference_code: null,
        amount: 120000,
        bank_code: 'CAKE',
        bank_name: 'CAKE',
        account_number: '111',
        sender_name: null,
        transaction_type: 'debit' as const,
        transaction_date: new Date().toISOString(),
        description: 'cafe',
        balance_after: null,
        source: 'webhook',
        webhook_status: 'no_endpoint' as const,
        raw_data: null,
        exclude_from_report: false,
        tags: [{ id: 1, name: 'Cafe', color: '#f59e0b', created_at: '2026-12-09T00:00:00Z' }],
        created_at: new Date().toISOString(),
      },
      {
        id: 2,
        order_id: null,
        reference_code: null,
        amount: 300000,
        bank_code: 'CAKE',
        bank_name: 'CAKE',
        account_number: 'Quỹ Alpha',
        sender_name: null,
        transaction_type: 'debit' as const,
        transaction_date: new Date().toISOString(),
        description: 'hidden',
        balance_after: null,
        source: 'webhook',
        webhook_status: 'no_endpoint' as const,
        raw_data: null,
        exclude_from_report: true,
        created_at: new Date().toISOString(),
      },
    ];

    const pie = buildPieBreakdown(sampleTxs, 'pie_debit_tag');
    expect(pie.total).toBe(120000);
    expect(pie.excludedCount).toBe(1);
    expect(pie.slices[0]?.label).toBe('Cafe');
    expect(pie.slices[0]?.percent).toBe(100);

    const piePng = renderPieChartPng({
      title: 'CHI THEO THE',
      subtitle: '1 giao dich',
      totalLabel: '120k',
      slices: pie.slices,
    });
    expect(piePng.slice(0, 8)).toEqual(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));

    const series = buildDailyBarSeries(sampleTxs, [new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10)]);
    const barPng = renderBarChartPng({
      title: 'THU CHI',
      subtitle: '1 giao dich',
      creditTotal: series.creditTotal,
      debitTotal: series.debitTotal,
      bars: series.bars,
    });
    expect(barPng.slice(0, 8)).toEqual(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));

    // Trigger rptchart callback on Telegram Bot
    const { db } = createMockDb();
    const env = { DB: db } as Env;
    const sentMethods: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      sentMethods.push(url.split('/').pop() || '');
      return new Response(JSON.stringify({ ok: true, result: { message_id: 950 } }), { status: 200 });
    });

    try {
      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb-chart-1',
          from: { id: 100001001, first_name: 'Tester' },
          data: 'rptchart:month:pie_debit_tag',
          message: { message_id: 910, chat: { id: -100100200300, type: 'group' } },
        },
      });
      expect(sentMethods).toContain('sendPhoto');
    } finally {
      fetchSpy.mockRestore();
    }

    // Round-trip report_exclude_rules through updateSettings + getSettings
    const updatedSettings = await updateSettings(db, {
      report_exclude_rules: [
        {
          id: 'rule_alpha',
          name: 'Quỹ chung Alpha',
          enabled: true,
          keyword: 'Quỹ chung Alpha, Quy chung Alpha',
          bank_code: 'CAKE',
          transaction_type: 'all',
        },
      ],
    }, env);
    expect(updatedSettings.report_exclude_rules?.length).toBe(1);
    expect(updatedSettings.report_exclude_rules?.[0]?.name).toBe('Quỹ chung Alpha');
    const reloaded = await getSettings(db, env);
    expect(reloaded.report_exclude_rules?.length).toBe(1);
    expect(reloaded.report_exclude_rules?.[0]?.bank_code).toBe('CAKE');
  });

  it('hiển thị nút Xuất CSV với tùy chọn Thu/Chi/Tất cả và bật/tắt giao dịch ẩn báo cáo', async () => {
    const flatQuickButtons = QUICK_REPLY_KEYBOARD.keyboard.flat().map((b) => b.text);
    expect(flatQuickButtons).toContain('📤 Xuất CSV');
    expect(flatQuickButtons).not.toContain('📤 Xuất Excel');

    const menuOff = buildExportCsvMenu('month', '0');
    expect(menuOff.text).toContain('Không bao gồm');
    const menuHiddenOnly = buildExportCsvMenu('month', '2');
    expect(menuHiddenOnly.text).toContain('Chỉ xuất giao dịch đang ẩn báo cáo');
    expect(JSON.stringify(menuHiddenOnly.reply_markup)).toContain('exp:month:all:2');
    const kbOff = JSON.stringify(menuOff.reply_markup);
    expect(kbOff).toContain('exp:month:credit:0');
    expect(kbOff).toContain('exp:month:debit:0');
    expect(kbOff).toContain('exp:month:all:0');

    const { db } = createMockDb();
    const env = { DB: db } as Env;
    const calls: Array<{ method: string; body: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = url.split('/').pop() || '';
      calls.push({ method, body: typeof init?.body === 'string' ? init.body : '' });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 960 } }), { status: 200 });
    });

    try {
      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb-expmenu-1',
          from: { id: 100001001, first_name: 'Tester' },
          data: 'expmenu:month:1',
          message: { message_id: 920, chat: { id: -100100200300, type: 'group' } },
        },
      });
      const editCall = calls.find((c) => c.method === 'editMessageText');
      expect(editCall?.body).toContain('Có bao gồm');
      expect(editCall?.body).toContain('exp:month:debit:1');

      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb-exp-1',
          from: { id: 100001001, first_name: 'Tester' },
          data: 'exp:month:debit:0',
          message: { message_id: 920, chat: { id: -100100200300, type: 'group' } },
        },
      });
      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb-expmenu-2',
          from: { id: 100001001, first_name: 'Tester' },
          data: 'expmenu:month:2',
          message: { message_id: 920, chat: { id: -100100200300, type: 'group' } },
        },
      });
      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb-exp-2',
          from: { id: 100001001, first_name: 'Tester' },
          data: 'exp:month:all:2',
          message: { message_id: 920, chat: { id: -100100200300, type: 'group' } },
        },
      });
      expect(calls.filter((c) => c.method === 'sendDocument').length).toBe(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('định tuyến giao dịch ẩn báo cáo sang kênh/cá nhân khác (song song hoặc chỉ gửi bên này) và đồng bộ /caidat', async () => {
    const baseSettings = {
      telegram_enabled: true,
      telegram_bot_token: '123456:ABCdefGHIjklMNOpqrSTUvwxYZ123456',
      telegram_chat_id: '-100111, 100001001',
      telegram_hidden_chat_id: '@kenh_an_bc, 100001001',
      telegram_hidden_mode: 'same' as const,
    };

    const normalTx = { exclude_from_report: false };
    const hiddenTx = { exclude_from_report: true };

    expect(resolveTelegramTargetChatIds(baseSettings, hiddenTx)).toEqual(['-100111', '100001001']);
    expect(
      resolveTelegramTargetChatIds({ ...baseSettings, telegram_hidden_mode: 'parallel' }, hiddenTx),
    ).toEqual(['-100111', '100001001', '@kenh_an_bc']);
    expect(
      resolveTelegramTargetChatIds({ ...baseSettings, telegram_hidden_mode: 'only_hidden' }, hiddenTx),
    ).toEqual(['@kenh_an_bc', '100001001']);
    expect(
      resolveTelegramTargetChatIds({ ...baseSettings, telegram_hidden_mode: 'only_hidden' }, normalTx),
    ).toEqual(['-100111', '100001001']);

    // Test /caidat cfg:hiddenmode:only_hidden callback
    const { db, settings } = createMockDb();
    const env = { DB: db } as Env;
    const edited: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/editMessageText') && typeof init?.body === 'string') {
        edited.push(init.body);
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    });

    try {
      await handleTelegramWebhookUpdate(env, {
        callback_query: {
          id: 'cb-hiddenmode-1',
          from: { id: 100001001, first_name: 'Tester' },
          data: 'cfg:hiddenmode:only_hidden',
          message: { message_id: 930, chat: { id: -100100200300, type: 'group' } },
        },
      });
      expect(settings.get('telegram_hidden_mode')).toBe('only_hidden');
      expect(edited[0]).toContain('Chỉ gửi kênh ẩn giao dịch');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('detects bank and saved account hints in Telegram quick natural expense', () => {
    const saved = [
      { bank_code: 'VCB', bank_name: 'Vietcombank', account_number: '0011009998888', is_default: true },
      { bank_code: 'ACB', bank_name: 'ACB', account_number: '1012345678', is_default: false },
    ];

    const vcb = parseQuickNaturalExpense('ăn trưa 35k vcb', Date.now(), saved);
    expect(vcb?.bank_code).toBe('VCB');
    expect(vcb?.account_number).toBe('0011009998888');
    expect(vcb?.amount).toBe(35000);

    const byStk = parseQuickNaturalExpense('chi 500k stk 5678', Date.now(), saved);
    expect(byStk?.bank_code).toBe('ACB');
    expect(byStk?.account_number).toBe('1012345678');

    const cash = parseQuickNaturalExpense('cafe 45k', Date.now(), saved);
    expect(cash?.bank_code).toBe('CASH');
    expect(cash?.account_number).toBeNull();

    const knownNicknames = [
      { bank_code: 'CAKE', bank_name: 'CAKE', account_number: 'ViCaNhan', is_saved: false },
      { bank_code: 'CAKE', bank_name: 'CAKE', account_number: 'QuỹNhómAlpha', is_saved: false },
      { bank_code: 'CAKE', bank_name: 'CAKE', account_number: 'ViTietKiem', is_saved: false },
      { bank_code: 'VIB', bank_name: 'VIB', account_number: '123456789', is_saved: false },
    ];
    const personal = parseQuickNaturalExpense('55k cafe 12h30 trưa từ tk Vi Ca Nhan', Date.now(), knownNicknames);
    expect(personal?.bank_code).toBe('CAKE');
    expect(personal?.account_number).toBe('ViCaNhan');
    expect(personal?.amount).toBe(55000);

    const groupFund = parseQuickNaturalExpense('200k ăn liên hoan quy nhom alpha', Date.now(), knownNicknames);
    expect(groupFund?.bank_code).toBe('CAKE');
    expect(groupFund?.account_number).toBe('QuỹNhómAlpha');

    const savings = parseQuickNaturalExpense('35k tra sua vi tiet kiem', Date.now(), knownNicknames);
    expect(savings?.bank_code).toBe('CAKE');
    expect(savings?.account_number).toBe('ViTietKiem');
  });
});

describe('parseQuickNaturalExpense with account aliases', () => {
  it('matches configured account aliases in natural Vietnamese messages', () => {
    const accounts = [
      {
        bank_code: 'CAKE',
        bank_name: 'Cake by VPBank',
        account_number: '123456789',
        aliases: ['ViChinh', 'Quy chung'],
        is_saved: true,
        is_default: false,
      },
    ];
    const parsed = parseQuickNaturalExpense('55k an trua tu tk quy chung', Date.now(), accounts);
    expect(parsed?.is_transaction).toBe(true);
    expect(parsed?.bank_code).toBe('CAKE');
    expect(parsed?.account_number).toBe('123456789');
  });
});
