import { enabled } from '../shared/preferences';
import { readPreferences } from './preferences';
import { shouldAutoExcludeFromReport } from '../shared/report-exclude';
import { bulkTagTransactions, createTransactionTag, listTransactionTags, storedRules } from './transaction-tags';
import { handleDebtCommand } from './telegram-debts';
import { linkedDebt } from './debts';
import type { TransactionRecord } from '../shared/types';
import { generateVietQRPayload } from '../shared/vietqr';
import { buildDailyBarSeries, buildPieBreakdown, reportRange, type ReportRow, type ReportChartPeriod, type ReportChartMode } from '../shared/report-charts';
import { renderBarChartPng, renderPieChartPng, formatCompactAscii } from './chart-png';
import { cancelPaymentLink, createPaymentLink, exportTransactionsCsv, getTransactionDetail, invalidateDashboardCache, readBankAccounts,
  listInboundEvents, listPaymentLinks, listTransactions, updateTransaction } from './db';
import type { Env } from './env';
import { reparseInboundEventWithAi } from './pipeline';
import { renderVietQrPng } from './qr-png';
import { broadcastRealtimeTransactionUpdate, broadcastRealtimePaymentLink } from './realtime';
import { finishTelegramQrSessions, parseTelegramChatIds, telegramCall } from './telegram-transport';
import { generateRandomSecret } from './crypto';
import { parseMoney, parseQuickNaturalExpense } from './telegram-input';

export const TELEGRAM_BOT_COMMANDS = [
  { command: 'no', description: 'Sổ vay nợ, thanh toán và biểu đồ' },
  { command: 'menu', description: 'Mở bảng điều khiển nhanh' },
  { command: 'homnay', description: 'Báo cáo thu chi hôm nay' },
  { command: 'thang', description: 'Báo cáo thu chi tháng này' },
  { command: 'bieudo', description: 'Biểu đồ tròn & cột thu chi' },
  { command: 'ghinhanh', description: 'Ghi thu / chi chọn tài khoản' },
  { command: 'ganday', description: 'Xem các giao dịch gần nhất' },
  { command: 'gd', description: 'Xem / sửa giao dịch (/gd 12)' },
  { command: 'sua', description: 'Sửa GD (/sua 12 200k | Nội dung)' },
  { command: 'qr', description: 'Tạo ảnh VietQR (/qr 150k Don A)' },
  { command: 'link', description: 'Tạo hoặc xem link thanh toán' },
  { command: 'tim', description: 'Tìm giao dịch (/tim từ khóa)' },
  { command: 'hopthu', description: 'Xem Hộp thư đến & Spam' },
  { command: 'the', description: 'Lọc giao dịch theo thẻ' },
  { command: 'xuat', description: 'Xuất file CSV (thu/chi)' },
  { command: 'caidat', description: 'Xem AI & tài khoản nhận tiền' },
  { command: 'cancel', description: 'Hủy thao tác đang nhập' },
  { command: 'id', description: 'Xem User ID & Chat ID của bạn' },
  { command: 'help', description: 'Hướng dẫn ghi thu chi & lệnh bot' },
];

type Actor = { id: number; is_bot?: boolean };
type Message = { chat: { id: number; type: string }; from?: Actor; text?: string; sender_chat?: unknown };
export type TelegramUpdate = {
  update_id?: number;
  message?: Message;
  callback_query?: { from: Actor; message?: Message; id: string; data?: string };
};

const vnd = new Intl.NumberFormat('vi-VN');
const formatVND = (n: number) => vnd.format(n) + '₫';
const button = (text: string, callback_data: string) => ({ text, callback_data });
type Buttons = ReturnType<typeof button>[][];
const menu = [
  [button('➕ Ghi thu / chi', '/ghinhanh'), button('🧾 Gần nhất', '/ganday')],
  [button('📊 Hôm nay', '/homnay'), button('📅 Tháng này', '/thang'), button('Biểu đồ', '/bieudo')],
  [button('📒 Sổ vay nợ', '/no'), button('🏷 Thẻ', '/the')],
  [button('VietQR', '/qr'), button('Link', '/link'), button('CSV', '/xuat')],
  [button('Hộp thư', '/hopthu'), button('Tìm kiếm', '/tim'), button('Trợ giúp', '/help')],
];

function line(t: TransactionRecord) {
  return `#${t.id}  ${t.transaction_type === 'credit' ? '+' : '-'}${formatVND(t.amount)} · ${t.bank_code} · ${(t.description || '').slice(0, 100)}${t.exclude_from_report ? ' · Ẩn khỏi báo cáo' : ''}${t.tags?.length ? ' · ' + t.tags.map(tag => '#' + tag.name).join(' ') : ''}`;
}

async function report(db: D1Database, period: ReportChartPeriod, mode: ReportChartMode) {
  const { start, end, dateKeys } = reportRange(period);
  // Attribute each transaction once, using the lowest tag ID as its primary tag.
  const byTag = mode === 'pie_debit_tag' || mode === 'pie_credit_tag';
  const join = byTag ? `LEFT JOIN transaction_tags tag ON tag.id =
    (SELECT MIN(tag_id) FROM transaction_tag_links WHERE transaction_id=transactions.id)` : '';
  const { results } = await db.prepare(`SELECT date(transaction_date, '+7 hours') AS day,
    bank_code, transaction_type, SUM(amount) AS amount, COUNT(*) AS count
    ${byTag ? ', tag.name AS tag_name, tag.color AS tag_color' : ''}
    FROM transactions ${join} WHERE transaction_date >= ? AND transaction_date < ? AND exclude_from_report = 0
    GROUP BY day, bank_code, transaction_type ${byTag ? ',tag.id' : ''}
    ORDER BY day, bank_code, transaction_type ${byTag ? ',tag.id' : ''}`)
    .bind(start, end).all<ReportRow>();
  const series = buildDailyBarSeries(results, dateKeys);
  const { count, creditTotal, debitTotal } = series;
  const title = { today: 'Hôm nay', '7d': '7 ngày qua', month: 'Tháng này' }[period];
  const subtitle = `${dateKeys[0]} - ${dateKeys.at(-1)} · ${count} GD`;
  const caption = `${title} · ${count} giao dịch\nThu +${formatVND(creditTotal)}\nChi -${formatVND(debitTotal)}\nChênh lệch ${formatVND(creditTotal - debitTotal)}`;
  const rows = [
    [button('Hôm nay', `rptchart:today:${mode}`), button('7 ngày', `rptchart:7d:${mode}`), button('Tháng này', `rptchart:month:${mode}`)],
    [button('Thu / Chi', `rptchart:${period}:pie_inout`), button('Ngân hàng', `rptchart:${period}:pie_bank`), button('Cột ngày', `rptchart:${period}:bar`)],
    [button('Chi theo thẻ', `rptchart:${period}:pie_debit_tag`), button('Thu theo thẻ', `rptchart:${period}:pie_credit_tag`)],
  ];
  const pie = mode === 'bar' ? null : buildPieBreakdown(results, mode);
  const chartTitle = mode === 'pie_debit_tag' ? 'Chi theo thẻ' : mode === 'pie_credit_tag' ? 'Thu theo thẻ' :
    mode === 'pie_bank' ? 'Theo ngân hàng' : 'Thu / Chi';
  function render() {
    if (!pie) return renderBarChartPng({ title, subtitle, ...series });
    return renderPieChartPng({
      title: chartTitle, subtitle: byTag ? subtitle.replace(`${count} GD`, `${pie.count} GD`) : subtitle,
      totalLabel: formatCompactAscii(pie.total), slices: pie.slices,
    });
  }
  const detail = byTag && pie ? `\n${chartTitle} · ${formatVND(pie.total)}\n${pie.slices.map(s => `${s.label} · ${formatVND(s.value)}`).join('\n')}` : '';
  return { caption: caption + detail, render, rows, count: pie?.count ?? count };
}

export async function handleTelegramWebhookUpdate(
  env: Env, token: string, allowedChats: string, config: { users: string[]; origin: string; username: string },
  update: TelegramUpdate, ctx?: ExecutionContext,
) {
  const db = env.DB;
  const callback = update.callback_query;
  const message = callback ? callback.message : update.message;
  const actor = callback ? callback.from : message?.from;
  const text = callback ? callback.data : message?.text;
  const id = update.update_id;
  const chat = String(message?.chat?.id);
  if (!message?.chat || !parseTelegramChatIds(allowedChats).includes(chat) || !actor?.id || actor.is_bot ||
      (!callback && message.sender_chat) || typeof text !== 'string' || id == null || !Number.isSafeInteger(id) || id < 0) return;
  const user = String(actor.id);
  const group = ['group', 'supergroup'].includes(message.chat.type);
  if (group ? !config.users.includes(user) : (message.chat.type !== 'private' || user !== chat)) return;
  const addressed = text.match(/^\/\w+@(\w+)/);
  if (addressed && addressed[1].toLowerCase() !== config.username.toLowerCase()) return;
  const raw = text.trim().replace(/^(\/\w+)@\w+/, '$1');
  if (!raw) return;

  const now = Date.now();
  const bot = token.split(':')[0];
  const [claim] = await db.batch([
    db.prepare('INSERT OR IGNORE INTO telegram_updates VALUES (?, ?, ?)').bind(bot, id, now),
    db.prepare('DELETE FROM telegram_updates WHERE received_at < ?').bind(now - 48 * 3600000),
  ]);
  if (!claim.meta.changes) return;
  if (callback) await telegramCall(token, 'answerCallbackQuery', { callback_query_id: callback.id }).catch(() => {});
  const send = (text: string, rows?: Buttons) => telegramCall(token, 'sendMessage', {
    chat_id: chat, text: text.slice(0, 4000), reply_markup: rows && { inline_keyboard: rows },
    link_preview_options: { is_disabled: true },
  });
  async function upload(bytes: Uint8Array | string, filename: string, caption: string, rows?: Buttons) {
    const form = new FormData();
    form.set('chat_id', chat);
    form.set('caption', caption);
    if (rows) form.set('reply_markup', JSON.stringify({ inline_keyboard: rows }));
    const csv = typeof bytes === 'string';
    form.set(csv ? 'document' : 'photo', new Blob([csv ? bytes : bytes.slice().buffer], {
      type: csv ? 'text/csv;charset=utf-8' : 'image/png',
    }), filename);
    return telegramCall(token, csv ? 'sendDocument' : 'sendPhoto', form);
  }
  const key = `tg_pending:${bot}:${chat}:${user}`;
  async function prompt(action: string, label: string) {
    await db.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)')
      .bind(key, JSON.stringify({ action, until: now + 900000 })).run();
    return telegramCall(token, 'sendMessage', {
      chat_id: chat,
      text: label + '\nTrả lời tin này trong 15 phút hoặc dùng /cancel để hủy.',
      reply_markup: { force_reply: true },
    });
  }

  try {
    let [cmd, ...parts] = raw.split(/\s+/);
    let args = parts.join(' ');
    if (!callback && !cmd.startsWith('/')) {
      const pending = await db.prepare('DELETE FROM settings WHERE key = ? RETURNING value').bind(key).first<string>('value');
      if (pending) {
        const state = JSON.parse(pending);
        if (state.until < now) return send('Thao tác đã hết hạn. Dùng /menu để bắt đầu lại.');
        cmd = state.action;
      } else {
        if (group) return;
        cmd = '/ghinhanh';
      }
      args = raw;
    } else {
      await db.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
    }
    if (cmd === '/no' || cmd.startsWith('debt:')) {
      if (!enabled(await readPreferences(db), 'debts')) return send('Sổ vay nợ đang tắt.');
      return await handleDebtCommand(db, cmd, args, {
        send, prompt, file: upload,
        html: message => telegramCall(token, 'sendMessage', { chat_id: chat, parse_mode: 'HTML', ...message }),
      });
    }
    if (cmd === '/cancel') return send('Đã hủy thao tác.', menu);
    if (cmd === '/id') return send(`User ID ${user}\nChat ID ${chat}`);
    if (cmd === '/start' || cmd === '/menu') return send('Pay Personal · Chọn thao tác', menu);
    if (cmd === '/help') return send([
      'Ghi nhanh trong chat riêng: 185k ăn tối lúc 8h tối hoặc +1,5tr nhận lương VCB.',
      'Trong nhóm dùng /ghinhanh 185k ăn tối. Mặc định là tiền mặt.',
      ...TELEGRAM_BOT_COMMANDS.map(c => `/${c.command} — ${c.description}`),
    ].join('\n'), menu);
    const chart = cmd.match(/^rptchart:(today|month|7d):(bar|pie_bank|pie_inout|pie_credit_tag|pie_debit_tag)$/);
    if (chart || ['/homnay', '/thang', '/bieudo'].includes(cmd)) {
      const period = chart ? chart[1] as ReportChartPeriod : cmd === '/homnay' ? 'today' : args === '7d' ? '7d' : 'month';
      const mode = chart ? chart[2] as ReportChartMode : period === 'today' ? 'pie_inout' : 'bar';
      const result = await report(db, period, mode);
      if (result.count) {
        try { return await upload(result.render(), 'bao-cao.png', result.caption, result.rows); }
        catch { /* Keep exact totals usable if image delivery fails. */ }
      }
      return send(result.caption, result.rows);
    }
    const tagsMenu = cmd.match(/^tags:(\d+):(\d+)$/);
    if (cmd === '/the' || tagsMenu) {
      const id = Number(tagsMenu?.[1] || 0);
      const page = Number(tagsMenu?.[2] || 0);
      const tags = await listTransactionTags(db);
      const tx = id ? await getTransactionDetail(db, id) : null;
      if (id && !tx) return send('Không tìm thấy giao dịch.');
      const rows: Buttons = tags.slice(page * 10, page * 10 + 10).map(t => {
        const applied = tx?.tags?.some(item => item.id === t.id);
        return [button((applied ? '✓ ' : '') + t.name, id ? `tag:${id}:${t.id}:${applied ? 'remove' : 'add'}` : `filter:${t.id}`)];
      });
      if (page) rows.push([button('← Trước', `tags:${id}:${page - 1}`)]);
      if ((page + 1) * 10 < tags.length) rows.push([button('Sau →', `tags:${id}:${page + 1}`)]);
      if (tx) rows.push([button('Tạo và gắn thẻ', `newtag:${id}`), button('Quay lại', `/gd ${id}`)]);
      return send(tx ? line(tx) : tags.length ? 'Lọc theo thẻ' : 'Mở /gd để tạo và gắn thẻ.', rows);
    }
    const tagAction = cmd.match(/^tag:(\d+):(\d+):(add|remove)$/);
    const newTag = cmd.match(/^newtag:(\d+)$/);
    const show = cmd.match(/^report:(\d+):([01])$/);
    if (tagAction || newTag || show) {
      const id = Number((tagAction || newTag || show)?.[1]);
      if (newTag && !args) return prompt(cmd, 'Nhập tên thẻ mới (tối đa 40 ký tự).');
      if (show) {
        const result = await updateTransaction(db, id, { exclude_from_report: show[2] === '1' });
        if (result) await broadcastRealtimeTransactionUpdate(env, result.transaction);
      } else {
        const tagId = newTag ? (await createTransactionTag(db, { name: args }))?.id : Number(tagAction?.[2]);
        if (!tagId) return send('Tên thẻ không hợp lệ.');
        await bulkTagTransactions(db, [id], tagId, tagAction?.[3] === 'remove');
      }
      cmd = '/gd';
      args = String(id);
    }
    const filter = cmd.match(/^filter:(\d+)$/);
    if (cmd === '/ganday' || cmd === '/tim' || filter) {
      if (cmd === '/tim' && !args) return prompt('/tim', 'Nhập từ khóa tìm giao dịch.');
      const list = await listTransactions(db, { limit: 8, search: args, tag_id: Number(filter?.[1]) });
      return send(list.data.map(line).join('\n') || 'Không có giao dịch.',
        list.data.map(t => [button(`Xem #${t.id}`, `/gd ${t.id}`)]));
    }
    if (cmd === '/gd') {
      if (!args) return prompt('/gd', 'Nhập ID giao dịch.');
      const tx = await getTransactionDetail(db, Number(args) || 0);
      if (!tx) return send('Không tìm thấy giao dịch.');
      const showDebts = enabled(await readPreferences(db), 'debts');
      const debt = showDebts && await linkedDebt(db, tx.id);
      return send(`${line(tx)}\n${tx.transaction_date} · ${tx.account_number || 'Tiền mặt'}\n${tx.order_id || ''}`,
        [[button('Gắn / gỡ thẻ', `tags:${tx.id}:0`), button(tx.exclude_from_report ? 'Hiện trong báo cáo' : 'Ẩn khỏi báo cáo', `report:${tx.id}:${tx.exclude_from_report ? 0 : 1}`)],
          [...(showDebts ? [debt ? button(`Sổ nợ #${debt.id}`, `debt:view:${debt.id}`) : button('Gắn vay nợ', `debt:tx:${tx.id}`)] : []), button('Sửa', `edit:${tx.id}`), button('Gần nhất', '/ganday')]]);
    }
    if (/^edit:\d+$/.test(cmd)) {
      if (!args) return prompt(cmd, 'Nhập số tiền và mô tả, ví dụ 200k | Ăn sáng');
      args = cmd.slice(5) + ' ' + args;
      cmd = '/sua';
    }
    if (cmd === '/sua') {
      const match = args.match(/^(\d+)\s+([^|]+)(?:\|\s*(.+))?$/);
      const amount = parseMoney(match?.[2] || '');
      if (!match || !amount) return send('Cú pháp /sua 12 200k | Nội dung');
      const result = await updateTransaction(db, Number(match[1]), { amount, description: match[3] });
      if (!result) return send('Không tìm thấy giao dịch.');
      await broadcastRealtimeTransactionUpdate(env, result.transaction);
      for (const link of result.updated_payment_links) await broadcastRealtimePaymentLink(env, link);
      return send('Đã sửa ' + line(result.transaction));
    }
    if (cmd === '/hopthu') {
      const inbox = await listInboundEvents(db, { includePayload: false, limit: 6, status: args === 'spam' ? 'skipped' : undefined });
      const rows = inbox.filter(r => r.status === 'skipped' && !r.transaction_id)
        .map(r => [button(`Phân tích lại #${r.id}`, `reparse:${r.id}`)]);
      rows.push([button('Tin bị bỏ qua', '/hopthu spam'), button('Tất cả', '/hopthu')]);
      return send(inbox.map(r => `#${r.id} · ${r.status} · ${(r.preview || r.subject || '').slice(0, 120)}`).join('\n') || 'Hộp thư trống.', rows);
    }
    if (callback && /^reparse:\d+$/.test(cmd)) {
      const result = await reparseInboundEventWithAi({
        db, env, eventId: Number(cmd.slice(8)), waitUntil: ctx && (p => ctx.waitUntil(p)),
      });
      return send(result.transaction ? line(result.transaction) : 'Chưa xác định được giao dịch.');
    }
    if (cmd === '/xuat') {
      if (!args) return send('Xuất tối đa 5.000 giao dịch mới nhất', [[button('Thu', '/xuat thu'), button('Chi', '/xuat chi'), button('Tất cả', '/xuat all')], [button('Trong báo cáo', '/xuat visible'), button('Đã ẩn', '/xuat hidden')]]);
      const data = await exportTransactionsCsv(db, { report_visibility: args === 'hidden' || args === 'all' ? args : 'visible', type: args === 'thu' ? 'credit' : args === 'chi' ? 'debit' : undefined });
      return await upload(data, 'giao-dich.csv', 'Giao dịch · tối đa 5.000 dòng');
    }

    if (callback && /^qr:cancel:\d+$/.test(cmd)) {
      const linkId = Number(cmd.slice(10));
      const exists = await db.prepare('SELECT 1 FROM telegram_qr_sessions WHERE link_id=? AND chat_id=? AND bot_id=?')
        .bind(linkId, chat, bot).first();
      if (!exists) return send('Phiên QR đã kết thúc.');
      const link = await cancelPaymentLink(db, linkId);
      if (link) await broadcastRealtimePaymentLink(env, link);
      return finishTelegramQrSessions(db);
    }
    if (cmd === '/link' && !args) {
      const links = await listPaymentLinks(db, { limit: 5 });
      return send(links.map(l => `${l.title} · ${l.status}\n${config.origin}/pay/${l.slug}`).join('\n') || 'Tạo link bằng /link 250k Đơn A');
    }
    const accounts = await readBankAccounts(db);
    if (cmd === '/caidat') {
      const ai = await db.prepare("SELECT value FROM settings WHERE key='ai_fallback_enabled'").first<string>('value');
      return send([`AI dự phòng · ${ai === 'true' ? 'Bật' : 'Tắt'}`,
        ...accounts.map(a => `${a.is_default ? '★ ' : ''}${a.bank_code} · ${a.account_number} · ${a.aliases?.join(', ') || ''}`),
      ].join('\n'));
    }
    if (cmd === '/qr' || cmd === '/link') {
      const account = accounts.find(a => a.is_default) || (accounts.length === 1 ? accounts[0] : null);
      if (!account) return send('Hãy chọn tài khoản nhận tiền mặc định trên web.');
      if (!args) return prompt(cmd, 'Nhập số tiền và nội dung, ví dụ 150k Đơn A');
      const [price, ...rest] = args.split(' ');
      const amount = parseMoney(price);
      if (!amount || price.startsWith('-')) return send(`Cú pháp ${cmd} 150k Đơn A`);
      const title = rest.join(' ').slice(0, 80) || 'Thanh toán';
      const link = await createPaymentLink(db, {
        order_code: cmd === '/qr' ? generateRandomSecret('PAYTG', 5).toUpperCase() : undefined,
        title, expected_amount: amount, bank_code: account.bank_code, account_number: account.account_number,
        account_holder: account.account_holder, expires_in_minutes: cmd === '/qr' ? 10 : null,
      });
      await broadcastRealtimePaymentLink(env, link);
      const url = `${config.origin}/pay/${link.slug}`;
      if (cmd === '/link') return send(`${title} · ${formatVND(amount)}\n${url}`);
      const payload = generateVietQRPayload({ bin: account.bank_bin, accountNumber: account.account_number, amount, addInfo: link.order_code });
      const bytes = renderVietQrPng({
        payload, template: 'qronly', badge: 'none', bankCode: account.bank_code, accountNumber: account.account_number,
        accountHolder: account.account_holder, amount, addInfo: link.order_code,
      });
      const result = await upload(bytes, 'vietqr.png', `${title} · ${formatVND(amount)} · ${link.order_code}\nLink có hiệu lực 10 phút\n${url}`,
        [[button('Hủy QR', `qr:cancel:${link.id}`)]]);
      if (typeof result.message_id === 'number') {
        await db.prepare(`INSERT INTO telegram_qr_sessions(link_id, bot_id, chat_id, message_id, expires_at)
          VALUES (?,?,?,?,?)`).bind(link.id, bot, chat, result.message_id, link.expires_at).run();
      }
      return;
    }
    if (cmd === '/ghinhanh' && !args) {
      const rows = accounts.slice(0, 15).map(a => [button(`${a.bank_code} · ${a.account_number}`, `quick:${a.id}`)]);
      return send('Chọn tài khoản hoặc dùng /ghinhanh 50k ăn trưa', [[button('Tiền mặt', 'quick:0')], ...rows]);
    }
    if (cmd === '/ghinhanh' || /^quick:\d+$/.test(cmd)) {
      if (!args) return prompt(cmd, 'Nhập khoản chi 185k ăn tối hoặc khoản thu +1,5tr bán hàng.');
      const chosen = cmd.startsWith('quick:');
      const selected = chosen ? accounts.find(a => a.id === Number(cmd.slice(6))) : undefined;
      if (chosen && !selected && cmd !== 'quick:0') return send('Tài khoản đã thay đổi. Chọn lại bằng /ghinhanh.');
      const parsed = parseQuickNaturalExpense(args, now, chosen ? [] : accounts);
      if (!parsed) return send('Chưa xác định rõ số tiền hoặc tài khoản. Dùng /ghinhanh để chọn lại.');
      const bank = selected || accounts.find(a => a.bank_code === parsed.bank_code && a.account_number === parsed.account_number);
      const hidden = shouldAutoExcludeFromReport({
        ...parsed, bank_code: bank?.bank_code || 'CASH', account_number: bank?.account_number || null,
      }, await storedRules(db));
      const inserted = await db.prepare(`INSERT INTO transactions
        (amount, bank_code, bank_name, account_number, transaction_type, transaction_date, description, source, webhook_status, exclude_from_report)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', 'no_endpoint', ?)`)
        .bind(parsed.amount, bank?.bank_code || 'CASH', bank?.bank_name || 'Tiền mặt', bank?.account_number || null,
          parsed.transaction_type, parsed.transaction_date, parsed.description, Number(hidden)).run();
      invalidateDashboardCache(db);
      const tx = await getTransactionDetail(db, inserted.meta.last_row_id);
      if (tx) {
        await broadcastRealtimeTransactionUpdate(env, tx);
        return send('Đã ghi ' + line(tx), [[button('Chi tiết', `/gd ${tx.id}`), button('Hôm nay', '/homnay')]]);
      }
    }
    return send('Dùng /help để xem hướng dẫn.', menu);
  } catch {
    return send('Không thể hoàn tất thao tác. Kiểm tra /ganday hoặc /link trước khi thử lại.');
  }
}
