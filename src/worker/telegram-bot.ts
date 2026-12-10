import { findBank } from '../shared/banks';
import type { AppSettings, ParsedTransactionResult, PaymentLinkRecord, TransactionRecord, TransactionTagRecord } from '../shared/types';
import {
  buildDailyBarSeries,
  buildPieBreakdown,
  type ReportChartMode,
  type ReportChartPeriod,
} from '../shared/report-charts';
import { shouldAutoExcludeFromReport } from '../shared/report-exclude';
import { renderBarChartPng, renderPieChartPng } from './chart-png';
import { formatVND, generateVietQRPayload, matchSavedBankAccount, normalizeAccountNumber } from '../shared/vietqr';
import { classifyWithWorkersAi, isAiRuntimeAvailable } from './ai-classifier';
import { generateRandomSecret } from './crypto';
import {
  cancelPaymentLink,
  createPaymentLink,
  createTransactionTag,
  deleteInboundEvent,
  deleteTransactionTag,
  ensureSchema,
  exportTransactionsCsv,
  getSettings,
  createManualTransaction,
  getTransactionDetail,
  listBankAccounts,
  listKnownAccounts,
  listInboundEvents,
  listPaymentLinks,
  listTransactions,
  addDebtPayment,
  createDebt,
  deleteDebt,
  exportDebtsCsv,
  getDebtById,
  listDebts,
  updateDebt,
  listTransactionTags,
  setTransactionTags,
  updateSettings,
  updateTransaction,
} from './db';
import {
  buildTransactionInlineKeyboard,
  escapeHtml,
  formatTransactionAlertHtml,
  formatVietnamSqlDateTime,
  parseTelegramChatIds,
  retryTransactionDeliveries,
  sendTelegramDocument,
  sendTelegramMessage,
  sendTelegramPhoto,
  telegramApiCall,
} from './dispatcher';
import type { Env } from './env';
import { parseBankNotification } from './parser';
import { reparseInboundEventWithAi } from './pipeline';
import { renderVietQrPng } from './qr-png';

export const TELEGRAM_BOT_COMMANDS = [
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
  { command: 'the', description: 'Lọc giao dịch theo thẻ' },
  { command: 'taothe', description: 'Tạo thẻ mới (/taothe Ăn uống)' },
  { command: 'tim', description: 'Tìm giao dịch (/tim từ khóa)' },
  { command: 'hopthu', description: 'Xem Hộp thư đến & Spam' },
  { command: 'no', description: 'Quản lý Vay / Nợ & biểu đồ công nợ' },
  { command: 'xuat', description: 'Xuất file CSV (chọn thu/chi/ẩn BC)' },
  { command: 'caidat', description: 'Cài đặt nhanh AI & Tài khoản' },
  { command: 'cancel', description: 'Hủy thao tác đang nhập' },
  { command: 'members', description: 'Xem thành viên nhóm / tra cứu User (/members id)' },
  { command: 'id', description: 'Xem User ID & Chat ID của bạn' },
  { command: 'help', description: 'Hướng dẫn ghi thu chi & lệnh bot' },
];

export const QUICK_REPLY_KEYBOARD = {
  keyboard: [
    [{ text: '➕ Ghi thu / chi' }, { text: '📒 Vay / Nợ' }, { text: '🧾 GD gần nhất' }],
    [{ text: '📊 Báo cáo hôm nay' }, { text: '📅 Báo cáo tháng' }, { text: '🏷️ Lọc theo thẻ' }],
    [{ text: '📱 Tạo VietQR' }, { text: '📥 Hộp thư & Spam' }],
    [{ text: '📤 Xuất CSV' }, { text: '⚙️ Cài đặt' }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};

interface PendingBotAction {
  action: 'edit_tx' | 'add_tag' | 'add_bank' | 'add_user' | 'lookup_user' | 'create_qr' | 'search_tx' | 'create_tag' | 'view_tx' | 'edit_tx_cmd' | 'create_debt' | 'pay_debt' | 'create_tx';
  tx_id?: number;
  debt_id?: number;
  tx_type?: 'debit' | 'credit';
  bank_code?: string;
  bank_name?: string;
  account_number?: string | null;
  prompt_msg_id?: number;
  source_msg_id?: number;
  created_at: number;
}

const PENDING_TTL_MS = 15 * 60 * 1000;

async function getSettingValue(db: D1Database, key: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ? LIMIT 1')
    .bind(key)
    .first<{ value: string }>();
  return row ? String(row.value) : null;
}

async function setSettingValue(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    )
    .bind(key, value, new Date().toISOString())
    .run();
}

async function deleteSettingValue(db: D1Database, key: string): Promise<void> {
  await db.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
}

async function getPendingAction(
  db: D1Database,
  chatId: string,
  fromId: string,
): Promise<PendingBotAction | null> {
  const raw = await getSettingValue(db, `tg_pending:${chatId}:${fromId}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PendingBotAction;
    if (!parsed || !parsed.action || Date.now() - Number(parsed.created_at || 0) > PENDING_TTL_MS) {
      await deleteSettingValue(db, `tg_pending:${chatId}:${fromId}`);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function setPendingAction(
  db: D1Database,
  chatId: string,
  fromId: string,
  token: string,
  action: PendingBotAction,
): Promise<void> {
  const prev = await getPendingAction(db, chatId, fromId);
  if (prev?.prompt_msg_id) {
    await telegramApiCall(token, 'deleteMessage', {
      chat_id: chatId,
      message_id: prev.prompt_msg_id,
    }).catch(() => {});
  }
  await setSettingValue(db, `tg_pending:${chatId}:${fromId}`, JSON.stringify(action));
}

async function clearPendingAction(
  db: D1Database,
  chatId: string,
  fromId: string,
  token?: string,
  promptMsgId?: number,
): Promise<void> {
  await deleteSettingValue(db, `tg_pending:${chatId}:${fromId}`);
  if (token && promptMsgId) {
    await telegramApiCall(token, 'deleteMessage', {
      chat_id: chatId,
      message_id: promptMsgId,
    }).catch(() => {});
  }
}

async function sendMenuAndReplaceOld(
  db: D1Database,
  token: string,
  chatId: string,
  category: string,
  htmlText: string,
  extra?: { reply_markup?: unknown },
): Promise<{ ok: boolean; message_id?: number }> {
  const key = `tg_menu:${chatId}:${category}`;
  const oldRaw = await getSettingValue(db, key);
  const oldMsgId = oldRaw ? Number(oldRaw) : 0;
  if (Number.isInteger(oldMsgId) && oldMsgId > 0) {
    await telegramApiCall(token, 'deleteMessage', {
      chat_id: chatId,
      message_id: oldMsgId,
    }).catch(() => {});
  }
  const sent = await sendTelegramMessage(token, chatId, htmlText, extra);
  if (sent.ok && sent.message_id) {
    await setSettingValue(db, key, String(sent.message_id));
  }
  return sent;
}

function vnDateStr(daysOffset = 0): string {
  const d = new Date(Date.now() + daysOffset * 86400 * 1000 + 7 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function vnMonthStartStr(): string {
  return `${vnDateStr(0).slice(0, 7)}-01`;
}

function isAuthorizedTelegramActor(
  settings: AppSettings,
  fromId: string,
  chatId: string,
): boolean {
  const allowed = (settings.telegram_allowed_users || []).map((s) => s.trim()).filter(Boolean);
  if (allowed.length > 0) {
    return allowed.includes(fromId) || allowed.includes(chatId);
  }
  const recipients = parseTelegramChatIds(settings.telegram_chat_id);
  return recipients.includes(fromId) || recipients.includes(chatId);
}

function parseShorthandAmount(raw: string): number {
  const clean = raw.trim();
  if (!clean) return 0;
  const m = clean.match(
    /^([+-]?\s*\d+(?:[.,]\d{1,2})?)\s*(tr|triệu|trieu|k|nghin|ngàn)?$|^([+-]?\s*\d{1,3}(?:[.,]\d{3})+|\d{4,10})\s*(?:đ|₫|d|vnd|vnđ)?$/i,
  );
  if (!m) return 0;
  if (m[1] && m[2]) {
    const num = Number(m[1].replace(/\s+/g, '').replace(',', '.'));
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.round(num * (m[2].toLowerCase().startsWith('tr') ? 1_000_000 : 1_000));
  }
  const digits = (m[3] || m[1] || '').replace(/[^0-9]/g, '');
  const val = Number.parseInt(digits, 10) || 0;
  return val > 0 && val <= 1_000_000_000_000 ? val : 0;
}

export function extractNaturalVnDateTime(text: string, nowMs = Date.now()): string | null {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;

  const vnNow = new Date(nowMs + 7 * 3600 * 1000);
  let year = vnNow.getUTCFullYear();
  let month = vnNow.getUTCMonth() + 1;
  let day = vnNow.getUTCDate();
  const nowHour = vnNow.getUTCHours();
  const nowMinute = vnNow.getUTCMinutes();

  let explicitDate = false;
  if (/\bh[oô]m\s+qua\b/i.test(clean)) {
    const prev = new Date(vnNow.getTime() - 86400 * 1000);
    year = prev.getUTCFullYear();
    month = prev.getUTCMonth() + 1;
    day = prev.getUTCDate();
    explicitDate = true;
  } else if (/\bh[oô]m\s+kia\b/i.test(clean)) {
    const prev = new Date(vnNow.getTime() - 2 * 86400 * 1000);
    year = prev.getUTCFullYear();
    month = prev.getUTCMonth() + 1;
    day = prev.getUTCDate();
    explicitDate = true;
  } else {
    const dateMatch = clean.match(/(?:ng[aà]y\s+)?(?<!\d)(\d{1,2})[/-](\d{1,2})(?:[/-](20\d{2}))?(?!\d)/i);
    if (dateMatch) {
      const d = Number(dateMatch[1]);
      const m = Number(dateMatch[2]);
      if (d >= 1 && d <= 31 && m >= 1 && m <= 12) {
        day = d;
        month = m;
        if (dateMatch[3]) year = Number(dateMatch[3]);
        explicitDate = true;
      }
    }
  }

  const timeMatch = clean.match(
    /(?:l[uú]c\s*)?(?<!\d)(\d{1,2})(?:\s*[h:]\s*(\d{1,2})|\s*h(?![a-zA-Z0-9]))(?:\s*(s[aá]ng|tr[uư]a|chi[eề]u|t[oố]i|[đd][eê]m|am|pm))?(?!\d)/i,
  );
  if (!timeMatch) {
    if (!explicitDate) return null;
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T00:00:00+07:00`;
  }

  let hour = Number(timeMatch[1]);
  const minute = timeMatch[2] ? Number(timeMatch[2]) : 0;
  const period = (timeMatch[3] || '').toLowerCase();

  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;

  if (/^(?:chi[eề]u|t[oố]i|[đd][eê]m|pm)$/.test(period)) {
    if (hour < 12) hour += 12;
  } else if (/^tr[uư]a$/.test(period)) {
    if (hour >= 1 && hour <= 11) hour += 12;
  } else if (/^(?:s[aá]ng|am)$/.test(period)) {
    if (hour === 12) hour = 0;
  }

  if (!explicitDate && (hour > nowHour || (hour === nowHour && minute > nowMinute + 5))) {
    const prev = new Date(Date.UTC(year, month - 1, day) - 86400 * 1000);
    year = prev.getUTCFullYear();
    month = prev.getUTCMonth() + 1;
    day = prev.getUTCDate();
  }

  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+07:00`;
}

const QUICK_BANK_TOKEN_RE =
  /\b(vietcombank|vcb|techcombank|tcb|mbbank|mbb|mb|acb|bidv|vietinbank|vtb|tpbank|tpb|vpbank|vpb|sacombank|stb|vib|hdbank|hdb|msb|ocb|shb|seabank|cake|timo|momo|zalopay|vnpay|agribank|vikki)\b/i;

function foldForAccountMatch(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

export function parseQuickNaturalExpense(
  text: string,
  nowMs = Date.now(),
  savedAccounts: Array<{
    bank_code: string;
    bank_name?: string | null;
    account_number: string;
    account_holder?: string | null;
    aliases?: string[];
    is_saved?: boolean;
    is_default?: boolean;
  }> = [],
): ParsedTransactionResult | null {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 300) return null;

  const amtMatch = clean.match(
    /([+-]?\s*\d+(?:[.,]\d{1,2})?)\s*(tr|triệu|trieu|k|nghin|ngàn)\b|([+-]?\s*\d{1,3}(?:[.,]\d{3})+|\d{4,10})\s*(?:đ|₫|d|vnd|vnđ)?\b/i,
  );
  if (!amtMatch) return null;

  let amount = 0;
  const matchedToken = amtMatch[0];
  if (amtMatch[1] && amtMatch[2]) {
    const num = Number(amtMatch[1].replace(/\s+/g, '').replace(',', '.'));
    if (!Number.isFinite(num) || num <= 0) return null;
    const unit = amtMatch[2].toLowerCase();
    amount = Math.round(num * (unit.startsWith('tr') ? 1_000_000 : 1_000));
  } else if (amtMatch[3]) {
    const digits = amtMatch[3].replace(/[^0-9]/g, '');
    amount = Number.parseInt(digits, 10) || 0;
  }
  if (amount <= 0 || amount > 1_000_000_000_000) return null;

  const isCredit =
    /(?:^\s*\+|\b(?:thu|nhận|nhan|lương|luong|cọc|coc|hoàn|hoan|nạp|nap|bán|ban|khách chuyển|khach chuyen)\b)/i.test(
      clean,
    );
  const desc = clean.replace(matchedToken, '').replace(/\s+/g, ' ').trim() || clean;

  let bankCode = 'CASH';
  let bankName = 'Ghi nhanh Telegram';
  let accountNumber: string | null = null;

  const isExplicitCash = /\b(?:tiền\s+mặt|tien\s+mat|cash)\b/i.test(desc);
  if (!isExplicitCash) {
    const stkMatch = desc.match(/(?:\b(?:stk|tk)\s*|\*)(\d{3,16})\b/i);
    const hintedDigits = stkMatch?.[1] || null;
    const bankMatch = desc.match(QUICK_BANK_TOKEN_RE);
    const matchedBank = bankMatch ? findBank(bankMatch[1]) : undefined;

    // 1. Match known account nicknames or full account numbers (handles spaced/accented names like "tu tk vi ca nhan" -> "ViCaNhan", "quy nhom" -> "QuỹNhóm")
    const compactDesc = foldForAccountMatch(desc).replace(/[^a-z0-9]/g, '');
    let matchedKnown: (typeof savedAccounts)[number] | null = null;
    if (savedAccounts.length > 0) {
      const candidates = savedAccounts
        .map((acc) => {
          const accNorm = normalizeAccountNumber(acc.account_number);
          const accCompact = foldForAccountMatch(accNorm).replace(/[^a-z0-9]/g, '');
          const holderCompact = acc.account_holder
            ? foldForAccountMatch(acc.account_holder).replace(/[^a-z0-9]/g, '')
            : '';
          let score = 0;
          if (accCompact.length >= 3 && !/^\d+$/.test(accCompact) && compactDesc.includes(accCompact)) {
            score = Math.max(score, accCompact.length + 10);
          } else if (accNorm.length >= 5 && /^\d+$/.test(accNorm) && compactDesc.includes(accNorm)) {
            score = Math.max(score, accNorm.length + 10);
          } else if (hintedDigits && accNorm.endsWith(hintedDigits)) {
            score = Math.max(score, hintedDigits.length + 5);
          }
          if (holderCompact.length >= 4 && compactDesc.includes(holderCompact)) {
            score = Math.max(score, holderCompact.length);
          }
          for (const alias of acc.aliases || []) {
            const aliasCompact = foldForAccountMatch(alias).replace(/[^a-z0-9]/g, '');
            if (aliasCompact.length >= 2 && compactDesc.includes(aliasCompact)) {
              score = Math.max(score, aliasCompact.length + 12);
            }
          }
          if (score > 0 && matchedBank && acc.bank_code.toUpperCase() === matchedBank.code.toUpperCase()) {
            score += 20;
          }
          if (score > 0 && acc.is_saved) score += 2;
          if (score > 0 && acc.is_default) score += 1;
          return { acc, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score);

      if (candidates.length > 0) {
        matchedKnown = candidates[0].acc;
      }
    }

    if (matchedKnown) {
      bankCode = matchedKnown.bank_code.toUpperCase();
      bankName = matchedKnown.bank_name || findBank(bankCode)?.shortName || bankCode;
      accountNumber = normalizeAccountNumber(matchedKnown.account_number);
    } else if (matchedBank) {
      bankCode = matchedBank.code;
      bankName = matchedBank.shortName;
      const saved = matchSavedBankAccount(bankCode, hintedDigits, savedAccounts);
      if (saved) {
        accountNumber = normalizeAccountNumber(saved.account_number);
        if (saved.bank_name) bankName = saved.bank_name;
      } else if (hintedDigits) {
        accountNumber = hintedDigits;
      }
    }
  }

  return {
    is_transaction: true,
    amount,
    bank_code: bankCode,
    bank_name: bankName,
    account_number: accountNumber,
    sender_name: null,
    transaction_type: isCredit ? 'credit' : 'debit',
    transaction_date: extractNaturalVnDateTime(clean, nowMs) || new Date(nowMs).toISOString(),
    description: desc.slice(0, 220),
    reference_code: null,
    order_id: null,
    balance_after: null,
    sender_account: null,
    sender_bank: null,
    raw_fields: {},
  };
}

type DebtBotFilter = 'active' | 'lend' | 'borrow' | 'overdue';

async function buildDebtListMessage(
  db: D1Database,
  filter: DebtBotFilter = 'active',
  origin = '',
): Promise<{ text: string; reply_markup: unknown }> {
  const { items, summary } = await listDebts(db, {
    direction: filter === 'lend' || filter === 'borrow' ? filter : undefined,
    status: filter === 'overdue' ? 'overdue' : 'active',
  });
  const lines = [
    '📒 <b>QUẢN LÝ SỔ VAY / NỢ</b>',
    '',
    `↗️ Đang cho vay (Phải thu): <b>${formatVND(summary.total_lend_remaining)}</b> (${summary.open_lend_count} khoản)`,
    `↙️ Đang đi vay (Phải trả): <b>${formatVND(summary.total_borrow_remaining)}</b> (${summary.open_borrow_count} khoản)`,
    `⚖️ Cân đối ròng: <b>${summary.net_balance >= 0 ? '+' : ''}${formatVND(summary.net_balance)}</b>`,
    `⏰ Quá hạn: <b>${summary.overdue_count}</b> · Sắp hạn (7 ngày): <b>${summary.due_soon_count}</b>`,
  ];

  const shown = items.slice(0, 6);
  if (shown.length > 0) {
    lines.push('', '<b>Danh sách (bấm nút bên dưới để thao tác):</b>');
    for (const d of shown) {
      const icon = d.direction === 'lend' ? '↗️' : '↙️';
      const due = d.due_date ? ` · Hạn ${d.due_date}` : '';
      const warn = d.is_overdue ? ' ⚠️<i>Quá hạn</i>' : d.is_due_soon ? ' ⏳<i>Sắp hạn</i>' : '';
      lines.push(`${icon} <code>#${d.id}</code> <b>${escapeHtml(d.counterparty_name)}</b> — ${escapeHtml(d.title)}: <b>${formatVND(d.remaining_amount)}</b>${due}${warn}`);
    }
    if (items.length > 6) {
      lines.push(`<i>...và ${items.length - 6} khoản khác.</i>`);
    }
  } else {
    lines.push('', '<i>Không có khoản vay/nợ nào khớp bộ lọc.</i>');
  }

  const itemRows: Array<Array<{ text: string; callback_data?: string; web_app?: { url: string } }>> = [];
  for (let i = 0; i < shown.length; i += 2) {
    const row = shown.slice(i, i + 2).map((d) => ({
      text: `${d.direction === 'lend' ? '↗️' : '↙️'} #${d.id} ${d.counterparty_name.slice(0, 12)}`,
      callback_data: `debt:view:${d.id}`,
    }));
    itemRows.push(row);
  }

  const keyboard: Array<Array<{ text: string; callback_data?: string; web_app?: { url: string } }>> = [
    [
      { text: filter === 'active' ? '✅ Đang mở' : 'Đang mở', callback_data: 'debt:list:active' },
      { text: filter === 'lend' ? '✅ Cho vay' : 'Cho vay', callback_data: 'debt:list:lend' },
      { text: filter === 'borrow' ? '✅ Đi vay' : 'Đi vay', callback_data: 'debt:list:borrow' },
      { text: filter === 'overdue' ? '✅ Quá hạn' : 'Quá hạn', callback_data: 'debt:list:overdue' },
    ],
    ...itemRows,
    [
      { text: '➕ Tạo khoản mới', callback_data: 'debt:new' },
      { text: '📊 Biểu đồ', callback_data: 'debt:chart' },
      { text: '📤 Xuất CSV', callback_data: 'debt:csv' },
    ],
    [
      ...(origin.startsWith('https://')
        ? [{ text: '🌐 Mở Sổ Vay / Nợ', web_app: { url: `${origin}/#debts` } }]
        : []),
      { text: '❌ Đóng', callback_data: 'ui:close' },
    ],
  ];

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

async function buildDebtDetailMessage(
  db: D1Database,
  debtId: number,
): Promise<{ text: string; reply_markup: unknown } | null> {
  const d = await getDebtById(db, debtId);
  if (!d) return null;

  const statusText: Record<string, string> = {
    open: d.is_overdue ? '⚠️ Quá hạn' : d.is_due_soon ? '⏳ Sắp đến hạn' : 'Đang mở',
    partial: d.is_overdue ? '⚠️ Trả 1 phần (Quá hạn)' : '🔄 Trả 1 phần',
    settled: '✅ Đã tất toán',
    cancelled: '🚫 Đã huỷ',
  };

  const lines = [
    `${d.direction === 'lend' ? '↗️ <b>CHO VAY (PHẢI THU)</b>' : '↙️ <b>ĐI VAY (PHẢI TRẢ)</b>'} <code>#${d.id}</code>`,
    `👤 Đối tác: <b>${escapeHtml(d.counterparty_name)}</b>${d.counterparty_phone ? ` (${escapeHtml(d.counterparty_phone)})` : ''}`,
    `📝 Nội dung: ${escapeHtml(d.title)}`,
    `💵 Tiền gốc: <b>${formatVND(d.principal_amount)}</b>`,
    `✅ Đã ${d.direction === 'lend' ? 'thu' : 'trả'}: <b>${formatVND(d.paid_amount)}</b>`,
    `⏳ Còn lại: <b>${formatVND(d.remaining_amount)}</b>`,
    `📌 Trạng thái: <b>${statusText[d.status] || d.status}</b>`,
    `📅 Ngày lập: <code>${d.started_at}</code>${d.due_date ? ` · Hạn trả: <code>${d.due_date}</code>` : ''}`,
  ];
  if (d.interest_rate > 0) lines.push(`📈 Lãi suất: <b>${d.interest_rate}%/năm</b>`);
  if (d.note) lines.push(`🗒️ Ghi chú: <i>${escapeHtml(d.note)}</i>`);

  if (d.payments && d.payments.length > 0) {
    lines.push('', '<b>Lịch sử thanh toán gần đây:</b>');
    for (const pm of d.payments.slice(0, 5)) {
      lines.push(`• <code>${pm.paid_at}</code>: <b>${formatVND(pm.amount)}</b>${pm.note ? ` (${escapeHtml(pm.note)})` : ''}`);
    }
  }

  const isActive = d.status === 'open' || d.status === 'partial';
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  if (isActive) {
    rows.push([
      { text: '✅ Tất toán (+Sổ GD)', callback_data: `debt:settle_tx:${d.id}` },
      { text: '💵 Nhập trả/thu', callback_data: `debt:pay:${d.id}` },
    ]);
    rows.push([
      { text: '✅ Tất toán (chỉ sổ nợ)', callback_data: `debt:settle:${d.id}` },
    ]);
  }
  rows.push([
    { text: d.status === 'cancelled' ? '♻️ Mở lại' : '🚫 Huỷ khoản', callback_data: `debt:togglecancel:${d.id}` },
    { text: '🗑️ Xoá khoản', callback_data: `debt:del:${d.id}` },
  ]);
  rows.push([
    { text: '⬅️ Danh sách Vay/Nợ', callback_data: 'debt:list:active' },
    { text: '❌ Đóng', callback_data: 'ui:close' },
  ]);

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: rows } };
}

async function buildDebtChartPayload(db: D1Database): Promise<{ png: Uint8Array; caption: string; reply_markup: unknown }> {
  const { summary } = await listDebts(db);
  const lendPaid = Math.max(0, summary.total_lend_principal - summary.total_lend_remaining);
  const borrowPaid = Math.max(0, summary.total_borrow_principal - summary.total_borrow_remaining);
  const slices = [
    { label: 'Phải thu (Cho vay)', value: summary.total_lend_remaining, count: summary.open_lend_count, color: '#10b981' },
    { label: 'Phải trả (Đi vay)', value: summary.total_borrow_remaining, count: summary.open_borrow_count, color: '#ef4444' },
    { label: 'Đã thu/trả xong', value: lendPaid + borrowPaid, count: summary.settled_count, color: '#3b82f6' },
  ].filter((s) => s.value > 0);

  if (slices.length === 0) {
    slices.push({ label: 'Chưa có công nợ', value: 1, count: 0, color: '#94a3b8' });
  }

  const total = slices.reduce((acc, s) => acc + s.value, 0) || 1;
  const normalizedSlices = slices.map((s) => ({
    ...s,
    percent: Math.round((s.value / total) * 100),
  }));

  const png = renderPieChartPng({
    title: 'TONG QUAN CONG NO VAY / CHO VAY',
    subtitle: `Phai thu: ${formatVND(summary.total_lend_remaining)} | Phai tra: ${formatVND(summary.total_borrow_remaining)}`,
    totalLabel: 'Can doi rong',
    slices: normalizedSlices,
  });

  const caption = [
    '📊 <b>BIỂU ĐỒ BÁO CÁO VAY / NỢ</b>',
    `↗️ Phải thu: <b>${formatVND(summary.total_lend_remaining)}</b>`,
    `↙️ Phải trả: <b>${formatVND(summary.total_borrow_remaining)}</b>`,
    `⚖️ Cân đối ròng: <b>${summary.net_balance >= 0 ? '+' : ''}${formatVND(summary.net_balance)}</b>`,
    `⏰ Quá hạn: <b>${summary.overdue_count}</b> · Đã tất toán: <b>${summary.settled_count}</b>`,
  ].join('\n');

  return {
    png,
    caption,
    reply_markup: {
      inline_keyboard: [
        [
          { text: '⬅️ Sổ Vay / Nợ', callback_data: 'debt:list:active' },
          { text: '📤 Xuất CSV', callback_data: 'debt:csv' },
        ],
      ],
    },
  };
}

export async function buildReportMessage(
  db: D1Database,
  period: 'today' | '7d' | 'month',
): Promise<{ text: string; reply_markup: unknown }> {
  const today = vnDateStr(0);
  const dateFrom = period === 'today' ? today : period === '7d' ? vnDateStr(-6) : vnMonthStartStr();
  const title =
    period === 'today'
      ? `📊 <b>BÁO CÁO HÔM NAY</b> (${today})`
      : period === '7d'
        ? `📊 <b>BÁO CÁO 7 NGÀY QUA</b> (${dateFrom} → ${today})`
        : `📅 <b>BÁO CÁO THÁNG ${today.slice(5, 7)}/${today.slice(0, 4)}</b>`;

  const res = await listTransactions(db, {
    page: 1,
    limit: 200,
    date_from: dateFrom,
    date_to: today,
  });

  let credit = 0;
  let debit = 0;
  let creditCount = 0;
  let debitCount = 0;
  let excludedCount = 0;
  const byBank = new Map<string, { credit: number; debit: number; count: number }>();

  for (const tx of res.data) {
    if (tx.exclude_from_report) {
      excludedCount++;
      continue;
    }
    if (tx.transaction_type === 'debit') {
      debit += tx.amount;
      debitCount++;
    } else {
      credit += tx.amount;
      creditCount++;
    }
    const b = byBank.get(tx.bank_name) || { credit: 0, debit: 0, count: 0 };
    if (tx.transaction_type === 'debit') b.debit += tx.amount;
    else b.credit += tx.amount;
    b.count++;
    byBank.set(tx.bank_name, b);
  }

  const net = credit - debit;
  const netSign = net >= 0 ? '+' : '-';
  const countedTotal = creditCount + debitCount;
  const lines = [
    title,
    '',
    `💰 Tổng thu (${creditCount} GD): <b>+${formatVND(credit)}</b>`,
    `🔻 Tổng chi (${debitCount} GD): <b>-${formatVND(debit)}</b>`,
    `⚖️ Chênh lệch: <b>${netSign}${formatVND(Math.abs(net))}</b>`,
    `🧾 Giao dịch tính báo cáo: <b>${countedTotal}</b>${res.total > 200 ? ' <i>(trong 200 GD mới nhất)</i>' : ''}`,
    excludedCount > 0 ? `🙈 Đã ẩn khỏi báo cáo: <b>${excludedCount}</b> GD` : null,
  ].filter(Boolean) as string[];

  if (byBank.size > 0) {
    lines.push('', '🏦 <b>Theo nguồn / ngân hàng:</b>');
    const topBanks = Array.from(byBank.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 6);
    for (const [bank, stats] of topBanks) {
      lines.push(
        `• ${escapeHtml(bank)} (${stats.count}): +${formatVND(stats.credit)} / -${formatVND(stats.debit)}`,
      );
    }
  }

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: period === 'today' ? '✅ Hôm nay' : 'Hôm nay', callback_data: 'rpt:today' },
          { text: period === '7d' ? '✅ 7 ngày' : '7 ngày', callback_data: 'rpt:7d' },
          { text: period === 'month' ? '✅ Tháng này' : 'Tháng này', callback_data: 'rpt:month' },
        ],
        [
          { text: '🥧 Biểu đồ tròn', callback_data: `rptchart:${period}:pie_debit_tag` },
          { text: '📊 Biểu đồ cột', callback_data: `rptchart:${period}:bar` },
        ],
        [
          { text: '📤 CSV Thu', callback_data: `exp:${period}:credit:0` },
          { text: '📤 CSV Chi', callback_data: `exp:${period}:debit:0` },
          { text: '📤 CSV Tất cả', callback_data: `exp:${period}:all:0` },
        ],
        [{ text: '🧾 GD gần nhất', callback_data: 'txs:all:1' }],
        [{ text: '❌ Đóng', callback_data: 'ui:close' }],
      ],
    },
  };
}


export async function buildReportChartPayload(
  db: D1Database,
  period: ReportChartPeriod,
  mode: ReportChartMode = 'pie_debit_tag',
): Promise<{ png: Uint8Array; caption: string; reply_markup: unknown }> {
  const today = vnDateStr(0);
  const dateFrom = period === 'today' ? today : period === '7d' ? vnDateStr(-6) : vnMonthStartStr();
  const periodLabel =
    period === 'today'
      ? `Hom nay (${today})`
      : period === '7d'
        ? `7 ngay (${dateFrom} - ${today})`
        : `Thang ${today.slice(5, 7)}/${today.slice(0, 4)}`;
  const periodTitleHtml =
    period === 'today'
      ? `Hôm nay (${today})`
      : period === '7d'
        ? `7 ngày qua (${dateFrom} → ${today})`
        : `Tháng ${today.slice(5, 7)}/${today.slice(0, 4)}`;

  const res = await listTransactions(db, {
    page: 1,
    limit: 500,
    date_from: dateFrom,
    date_to: today,
  });

  let png: Uint8Array;
  let captionLines: string[];

  if (mode === 'bar') {
    const dateKeys: string[] = [];
    if (period === 'today') {
      dateKeys.push(today);
    } else if (period === '7d') {
      for (let i = -6; i <= 0; i++) dateKeys.push(vnDateStr(i));
    } else {
      const daysInMonthSoFar = Math.max(1, Number(today.slice(8, 10)) || 1);
      for (let d = 1; d <= daysInMonthSoFar; d++) {
        dateKeys.push(`${today.slice(0, 8)}${String(d).padStart(2, '0')}`);
      }
    }
    const series = buildDailyBarSeries(res.data, dateKeys);
    png = renderBarChartPng({
      title: `THU CHI - ${periodLabel}`,
      subtitle: `${series.count} giao dich tinh bao cao`,
      creditTotal: series.creditTotal,
      debitTotal: series.debitTotal,
      bars: series.bars,
    });
    const net = series.creditTotal - series.debitTotal;
    captionLines = [
      `📊 <b>BIỂU ĐỒ CỘT THU CHI — ${periodTitleHtml}</b>`,
      `💰 Tổng thu: <b>+${formatVND(series.creditTotal)}</b>`,
      `🔻 Tổng chi: <b>-${formatVND(series.debitTotal)}</b>`,
      `⚖️ Chênh lệch: <b>${net >= 0 ? '+' : '-'}${formatVND(Math.abs(net))}</b>`,
      series.excludedCount > 0 ? `🙈 Đã ẩn khỏi báo cáo: <b>${series.excludedCount}</b> GD` : '',
    ].filter(Boolean);
  } else {
    const breakdown = buildPieBreakdown(res.data, mode, 6);
    const modeTitle =
      mode === 'pie_debit_tag'
        ? 'CHI THEO THE'
        : mode === 'pie_credit_tag'
          ? 'THU THEO THE'
          : mode === 'pie_bank'
            ? 'THEO NGAN HANG'
            : 'TI LE THU / CHI';
    const modeTitleHtml =
      mode === 'pie_debit_tag'
        ? 'Chi tiêu theo Thẻ'
        : mode === 'pie_credit_tag'
          ? 'Thu nhập theo Thẻ'
          : mode === 'pie_bank'
            ? 'Cơ cấu theo Ngân hàng'
            : 'Tỉ lệ Tiền vào / Tiền ra';

    const compactTotal =
      breakdown.total >= 1_000_000_000
        ? `${(breakdown.total / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`
        : breakdown.total >= 1_000_000
          ? `${(breakdown.total / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
          : breakdown.total >= 1_000
            ? `${Math.round(breakdown.total / 1_000)}k`
            : `${breakdown.total}`;

    png = renderPieChartPng({
      title: `${modeTitle} - ${periodLabel}`,
      subtitle: `${breakdown.count} giao dich tinh bao cao`,
      totalLabel: compactTotal,
      slices: breakdown.slices,
    });
    captionLines = [
      `🥧 <b>BIỂU ĐỒ TRÒN (${modeTitleHtml}) — ${periodTitleHtml}</b>`,
      `🧾 Tổng cộng (${breakdown.count} GD): <b>${formatVND(breakdown.total)}</b>`,
      ...breakdown.slices.slice(0, 5).map(
        (s) => `• ${escapeHtml(s.label)}: <b>${s.percent}%</b> (${formatVND(s.value)})`,
      ),
      breakdown.excludedCount > 0 ? `🙈 Đã ẩn khỏi báo cáo: <b>${breakdown.excludedCount}</b> GD` : '',
    ].filter(Boolean);
  }

  return {
    png,
    caption: captionLines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: mode === 'pie_debit_tag' ? '✅ Chi theo thẻ' : 'Chi theo thẻ', callback_data: `rptchart:${period}:pie_debit_tag` },
          { text: mode === 'pie_credit_tag' ? '✅ Thu theo thẻ' : 'Thu theo thẻ', callback_data: `rptchart:${period}:pie_credit_tag` },
        ],
        [
          { text: mode === 'pie_bank' ? '✅ Ngân hàng' : 'Ngân hàng', callback_data: `rptchart:${period}:pie_bank` },
          { text: mode === 'pie_inout' ? '✅ Thu/Chi' : 'Thu/Chi', callback_data: `rptchart:${period}:pie_inout` },
          { text: mode === 'bar' ? '✅ Cột ngày' : 'Cột ngày', callback_data: `rptchart:${period}:bar` },
        ],
        [
          { text: period === 'today' ? '✅ Hôm nay' : 'Hôm nay', callback_data: `rptchart:today:${mode}` },
          { text: period === '7d' ? '✅ 7 ngày' : '7 ngày', callback_data: `rptchart:7d:${mode}` },
          { text: period === 'month' ? '✅ Tháng này' : 'Tháng này', callback_data: `rptchart:month:${mode}` },
        ],
        mode === 'pie_debit_tag'
          ? [{ text: '📤 Xuất CSV Chi đã lọc', callback_data: `exp:${period}:debit:0` }]
          : mode === 'pie_credit_tag'
            ? [{ text: '📤 Xuất CSV Thu đã lọc', callback_data: `exp:${period}:credit:0` }]
            : [
                { text: '📤 CSV Thu', callback_data: `exp:${period}:credit:0` },
                { text: '📤 CSV Chi', callback_data: `exp:${period}:debit:0` },
                { text: '📤 Tất cả', callback_data: `exp:${period}:all:0` },
              ],
        [{ text: '❌ Đóng', callback_data: 'ui:close' }],
      ],
    },
  };
}

export function buildExportCsvMenu(
  period: 'today' | '7d' | 'month' | 'all' = 'month',
  hiddenMode: '0' | '1' | '2' | boolean = '0',
): { text: string; reply_markup: unknown } {
  const modeFlag: '0' | '1' | '2' =
    hiddenMode === true || hiddenMode === '1'
      ? '1'
      : hiddenMode === '2'
        ? '2'
        : '0';
  const periodLabel =
    period === 'today'
      ? 'Hôm nay'
      : period === '7d'
        ? '7 ngày qua'
        : period === 'month'
          ? 'Tháng này'
          : 'Tất cả giao dịch';
  const modeDesc =
    modeFlag === '2'
      ? 'Chỉ xuất giao dịch đang ẩn báo cáo'
      : modeFlag === '1'
        ? 'Có bao gồm cả giao dịch ẩn báo cáo'
        : 'Không bao gồm (chỉ GD tính báo cáo)';

  return {
    text: [
      '📤 <b>XUẤT FILE CSV CHI TIẾT</b>',
      '',
      `📅 Khoảng thời gian: <b>${periodLabel}</b>`,
      `🙈 Chế độ ẩn báo cáo: <b>${modeDesc}</b>`,
      '',
      '<i>Chọn bộ lọc bên dưới rồi bấm Xuất Thu, Xuất Chi hoặc Tất cả để tải file .csv:</i>',
    ].join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          { text: period === 'today' ? '✅ Hôm nay' : 'Hôm nay', callback_data: `expmenu:today:${modeFlag}` },
          { text: period === '7d' ? '✅ 7 ngày' : '7 ngày', callback_data: `expmenu:7d:${modeFlag}` },
          { text: period === 'month' ? '✅ Tháng này' : 'Tháng này', callback_data: `expmenu:month:${modeFlag}` },
          { text: period === 'all' ? '✅ Tất cả' : 'Tất cả', callback_data: `expmenu:all:${modeFlag}` },
        ],
        [
          { text: modeFlag === '0' ? '✅ Chỉ tính BC' : 'Chỉ tính BC', callback_data: `expmenu:${period}:0` },
          { text: modeFlag === '1' ? '✅ Gồm cả ẩn' : 'Gồm cả ẩn', callback_data: `expmenu:${period}:1` },
          { text: modeFlag === '2' ? '✅ Chỉ GD ẩn BC' : 'Chỉ GD ẩn BC', callback_data: `expmenu:${period}:2` },
        ],
        [
          { text: '💰 Xuất Thu', callback_data: `exp:${period}:credit:${modeFlag}` },
          { text: '🔻 Xuất Chi', callback_data: `exp:${period}:debit:${modeFlag}` },
          { text: '📋 Tất cả', callback_data: `exp:${period}:all:${modeFlag}` },
        ],
        [{ text: '❌ Đóng', callback_data: 'ui:close' }],
      ],
    },
  };
}

function formatTxListLines(items: TransactionRecord[], header: string): string {
  if (items.length === 0) {
    return `${header}\n\n<i>Không tìm thấy giao dịch nào khớp điều kiện.</i>`;
  }
  const lines = [header, ''];
  for (const tx of items) {
    const sign = tx.transaction_type === 'debit' ? '🔻 -' : '💰 +';
    const tagsStr =
      tx.tags && tx.tags.length > 0 ? ` [${tx.tags.map((t) => escapeHtml(t.name)).join(', ')}]` : '';
    const desc = tx.description ? ` — ${escapeHtml(tx.description.slice(0, 70))}` : '';
    const dt = formatVietnamSqlDateTime(tx.transaction_date).slice(0, 16);
    lines.push(
      `<code>#${tx.id}</code> <b>${sign}${formatVND(tx.amount)}</b> (${escapeHtml(tx.bank_name)})${tagsStr}\n   🕒 ${dt}${desc}`,
    );
  }
  lines.push('', '💡 <i>Gõ /gd &lt;số&gt; để xem chi tiết, sửa hoặc gắn thẻ.</i>');
  return lines.join('\n');
}

export function buildTxQuickSelectRows(
  txs: TransactionRecord[],
  backCallback = 'txs:all:1',
): Array<Array<{ text: string; callback_data: string }>> {
  return txs.map((tx) => {
    const sign = tx.transaction_type === 'debit' ? '🔻 -' : '💰 +';
    const bank = (tx.bank_name || tx.bank_code || '').trim();
    const rawDesc = (tx.description || '').replace(/\s+/g, ' ').trim();
    const shortDesc = rawDesc ? rawDesc.slice(0, 18) + (rawDesc.length > 18 ? '…' : '') : '';
    const parts = [`${sign}${formatVND(tx.amount)}`, bank, shortDesc].filter(Boolean);
    const label = `${parts.join(' · ')} (#${tx.id})`;
    const fullCb = `tx:view:${tx.id}|${backCallback}`;
    return [
      {
        text: label.slice(0, 58),
        callback_data: fullCb.length <= 64 ? fullCb : `tx:view:${tx.id}`,
      },
    ];
  });
}

function buildSingleTxActionRows(
  tx: TransactionRecord,
  allTags: TransactionTagRecord[],
  tagPage = 1,
): Array<Array<{ text: string; callback_data: string }>> {
  const perPage = 6;
  const totalTagPages = Math.max(1, Math.ceil(allTags.length / perPage));
  const safeTagPage = Math.min(totalTagPages, Math.max(1, Math.floor(tagPage) || 1));
  const sliceTags = allTags.slice((safeTagPage - 1) * perPage, safeTagPage * perPage);
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < sliceTags.length; i += 3) {
    rows.push(
      sliceTags.slice(i, i + 3).map((tg) => {
        const active = Boolean(tx.tags?.some((x) => x.id === tg.id));
        return {
          text: `${active ? '✅ ' : '🏷️ '}${tg.name}`,
          callback_data: `tx:tag:${tx.id}:${tg.id}:${safeTagPage}`,
        };
      }),
    );
  }
  if (totalTagPages > 1) {
    const tNav: Array<{ text: string; callback_data: string }> = [];
    if (safeTagPage > 1) tNav.push({ text: '⬅️ Thẻ trước', callback_data: `tx:tagpage:${tx.id}:${safeTagPage - 1}` });
    tNav.push({ text: `📑 Thẻ ${safeTagPage}/${totalTagPages}`, callback_data: 'ui:noop' });
    if (safeTagPage < totalTagPages) tNav.push({ text: 'Thẻ sau ➡️', callback_data: `tx:tagpage:${tx.id}:${safeTagPage + 1}` });
    rows.push(tNav);
  }
  rows.push([
    { text: '✏️ Sửa nội dung', callback_data: `tx:editprompt:${tx.id}` },
    { text: '🏦 Đổi TK', callback_data: `tx:setacc:${tx.id}` },
  ]);
  rows.push([
    { text: '➕ Thêm thẻ', callback_data: `tx:addtagprompt:${tx.id}` },
    { text: '🗑️ Xóa GD', callback_data: `tx:del:${tx.id}` },
  ]);
  return rows;
}

async function buildRecentTxMessage(
  db: D1Database,
  typeFilter: 'all' | 'credit' | 'debit',
  page: number,
): Promise<{ text: string; reply_markup: unknown }> {
  const limit = 6;
  const safePage = Math.max(1, page);
  const res = await listTransactions(db, {
    page: safePage,
    limit,
    type: typeFilter === 'all' ? undefined : typeFilter,
  });
  const totalPages = Math.max(1, Math.ceil(res.total / limit));
  const currentPage = Math.min(totalPages, safePage);
  const label =
    typeFilter === 'credit' ? 'Tiền vào (+)' : typeFilter === 'debit' ? 'Tiền ra (-)' : 'Tất cả';
  const header = `🧾 <b>GIAO DỊCH GẦN NHẤT · ${label}</b> (Trang ${currentPage}/${totalPages} · ${res.total} GD)`;

  const txRows = buildTxQuickSelectRows(res.data, `txs:${typeFilter}:${currentPage}`);

  const navRow: Array<{ text: string; callback_data: string }> = [];
  if (totalPages > 1) {
    if (currentPage > 1) navRow.push({ text: '⬅️ Trang trước', callback_data: `txs:${typeFilter}:${currentPage - 1}` });
    navRow.push({ text: `📄 ${currentPage}/${totalPages}`, callback_data: 'ui:noop' });
    if (currentPage < totalPages) navRow.push({ text: 'Trang sau ➡️', callback_data: `txs:${typeFilter}:${currentPage + 1}` });
  }

  const keyboard = [
    [
      { text: typeFilter === 'all' ? '✅ Tất cả' : 'Tất cả', callback_data: 'txs:all:1' },
      { text: typeFilter === 'credit' ? '✅ Tiền vào (+)' : 'Tiền vào (+)', callback_data: 'txs:credit:1' },
      { text: typeFilter === 'debit' ? '✅ Tiền ra (-)' : 'Tiền ra (-)', callback_data: 'txs:debit:1' },
    ],
    ...txRows,
    ...(navRow.length > 0 ? [navRow] : []),
    [
      { text: '📤 Xuất CSV đang lọc', callback_data: `exp:all:${typeFilter}:1` },
      { text: '📊 Xem báo cáo', callback_data: 'rpt:today' },
    ],
    [{ text: '❌ Đóng', callback_data: 'ui:close' }],
  ];

  return {
    text:
      res.data.length > 0
        ? `${header}\n<i>Chọn một giao dịch bên dưới để xem chi tiết & tùy chỉnh:</i>`
        : `${header}\n\n<i>Chưa có giao dịch nào.</i>`,
    reply_markup: { inline_keyboard: keyboard },
  };
}

async function buildTxDetailMessage(
  db: D1Database,
  txId: number,
  tagPage = 1,
  backCallback = 'txs:all:1',
): Promise<{ text: string; reply_markup: unknown } | null> {
  const tx = await getTransactionDetail(db, txId);
  if (!tx) return null;
  const tags = await listTransactionTags(db);
  const sign = tx.transaction_type === 'debit' ? '🔻 -' : '💰 +';
  const tagLabels =
    tx.tags && tx.tags.length > 0
      ? tx.tags.map((t) => `#${escapeHtml(t.name)}`).join(' ')
      : '<i>Chưa gắn</i>';

  const lines = [
    `🧾 <b>CHI TIẾT GIAO DỊCH #${tx.id}</b>`,
    `<b>${sign}${formatVND(tx.amount)}</b> — <b>${escapeHtml(tx.bank_name)}</b>`,
    tx.account_number ? `🏦 STK: <code>${escapeHtml(tx.account_number)}</code>` : null,
    tx.order_id ? `📦 Mã đơn: <code>${escapeHtml(tx.order_id)}</code>` : null,
    tx.reference_code ? `🔗 Mã GD NH: <code>${escapeHtml(tx.reference_code)}</code>` : null,
    tx.balance_after !== null && tx.balance_after !== undefined
      ? `💵 Số dư sau: <code>${formatVND(tx.balance_after)}</code>`
      : null,
    tx.sender_name ? `👤 Đối ứng: ${escapeHtml(tx.sender_name)}` : null,
    `📝 Nội dung: ${escapeHtml(tx.description || '—')}`,
    `🏷️ Thẻ: ${tagLabels}`,
    tx.linked_debt
      ? `📒 Vay/Nợ: <b>${tx.linked_debt.direction === 'lend' ? 'Cho vay' : 'Đi vay'} — ${escapeHtml(tx.linked_debt.counterparty_name)}</b> (#${tx.linked_debt.id} · ${tx.linked_debt.status === 'settled' ? 'Đã tất toán' : `Còn ${formatVND(tx.linked_debt.remaining_amount)}`})`
      : null,
    tx.exclude_from_report ? '🙈 Báo cáo: <i>Đã ẩn khỏi báo cáo thu chi</i>' : null,
    `🕒 Thời gian GD: <code>${formatVietnamSqlDateTime(tx.transaction_date)}</code>`,
    `📌 Lưu sổ lúc: <code>${formatVietnamSqlDateTime(tx.created_at)}</code>`,
    '',
    `✏️ <i>Sửa nhanh:</i> <code>/sua ${tx.id} 250k | Nội dung mới</code>`,
  ].filter(Boolean);

  const perPage = 6;
  const totalPages = Math.max(1, Math.ceil(tags.length / perPage));
  const safePage = Math.min(totalPages, Math.max(1, Math.floor(tagPage) || 1));
  const tagButtons: Array<Array<{ text: string; callback_data: string }>> = [];
  const sliceTags = tags.slice((safePage - 1) * perPage, safePage * perPage);
  for (let i = 0; i < sliceTags.length; i += 3) {
    tagButtons.push(
      sliceTags.slice(i, i + 3).map((tg) => {
        const active = Boolean(tx.tags?.some((x) => x.id === tg.id));
        return {
          text: `${active ? '✅ ' : '🏷️ '}${tg.name}`,
          callback_data: `txd:tag:${tx.id}:${tg.id}:${safePage}`,
        };
      }),
    );
  }
  if (totalPages > 1) {
    const navRow: Array<{ text: string; callback_data: string }> = [];
    if (safePage > 1) navRow.push({ text: '⬅️ Thẻ trước', callback_data: `txd:tagpage:${tx.id}:${safePage - 1}` });
    navRow.push({ text: `📑 Thẻ ${safePage}/${totalPages}`, callback_data: 'ui:noop' });
    if (safePage < totalPages) navRow.push({ text: 'Thẻ sau ➡️', callback_data: `txd:tagpage:${tx.id}:${safePage + 1}` });
    tagButtons.push(navRow);
  }

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        ...tagButtons,
        [
          { text: '✏️ Sửa nội dung', callback_data: `tx:editprompt:${tx.id}` },
          { text: '➕ Thêm thẻ', callback_data: `tx:addtagprompt:${tx.id}` },
        ],
        [
          {
            text: tx.exclude_from_report ? '👁️ Hiện trong BC' : '🙈 Ẩn khỏi BC',
            callback_data: `tx:togglereport:${tx.id}|${backCallback}`,
          },
          tx.linked_debt
            ? { text: `📒 Xem Vay/Nợ #${tx.linked_debt.id}`, callback_data: `debt:view:${tx.linked_debt.id}` }
            : { text: '📒 Chuyển Vay/Nợ', callback_data: `tx:todebt:${tx.id}` },
        ],
        [
          { text: '🏦 Đổi tài khoản', callback_data: `tx:setacc:${tx.id}` },
          ...(tags.length > 0 ? [{ text: '🗑️ Xóa thẻ', callback_data: `tx:deltagmenu:${tx.id}` }] : []),
        ],
        [
          { text: '🔄 Gửi lại Webhook', callback_data: `tx:retry:${tx.id}` },
          { text: '🗑️ Xóa GD', callback_data: `tx:del:${tx.id}` },
        ],
        [
          { text: '⬅️ Quay lại DS giao dịch', callback_data: backCallback },
          { text: '❌ Đóng', callback_data: 'ui:close' },
        ],
      ],
    },
  };
}

async function buildTagsMenuMessage(db: D1Database, page = 1): Promise<{ text: string; reply_markup: unknown }> {
  const tags = await listTransactionTags(db);
  if (tags.length === 0) {
    return {
      text: '🏷️ <b>Chưa có thẻ phân loại nào.</b>\nGõ <code>/taothe Ăn uống</code> để tạo thẻ ngay trên Bot.',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🧾 GD gần nhất', callback_data: 'txs:all:1' },
            { text: '❌ Đóng', callback_data: 'ui:close' },
          ],
        ],
      },
    };
  }
  const perPage = 8;
  const totalPages = Math.max(1, Math.ceil(tags.length / perPage));
  const safePage = Math.min(totalPages, Math.max(1, page));
  const slice = tags.slice((safePage - 1) * perPage, safePage * perPage);
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < slice.length; i += 2) {
    rows.push(
      slice.slice(i, i + 2).map((tg) => ({
        text: `🏷️ ${tg.name} (${tg.count ?? 0})`,
        callback_data: `tag:filter:${tg.id}:1`,
      })),
    );
  }
  const navRow: Array<{ text: string; callback_data: string }> = [];
  if (safePage > 1) navRow.push({ text: '⬅️ Trước', callback_data: `tags:list:${safePage - 1}` });
  if (safePage < totalPages) navRow.push({ text: 'Sau ➡️', callback_data: `tags:list:${safePage + 1}` });
  if (navRow.length > 0) rows.push(navRow);
  rows.push([
    { text: '🧾 GD gần nhất', callback_data: 'txs:all:1' },
    { text: '❌ Đóng', callback_data: 'ui:close' },
  ]);
  return {
    text: `🏷️ <b>Chọn thẻ để lọc nhanh giao dịch</b> (Trang ${safePage}/${totalPages}):\n💡 <i>Tạo thêm thẻ:</i> <code>/taothe Tên thẻ</code>`,
    reply_markup: { inline_keyboard: rows },
  };
}

async function buildTagFilteredTxMessage(
  db: D1Database,
  tagId: number,
  page: number,
): Promise<{ text: string; reply_markup: unknown }> {
  const limit = 6;
  const safePage = Math.max(1, page);
  const [tags, res] = await Promise.all([
    listTransactionTags(db),
    listTransactions(db, { page: safePage, limit, tag_id: tagId }),
  ]);
  const tag = tags.find((t) => t.id === tagId);
  const totalPages = Math.max(1, Math.ceil(res.total / limit));
  const currentPage = Math.min(totalPages, safePage);
  const header = `🏷️ <b>THẺ: ${escapeHtml(tag?.name || `#${tagId}`)}</b> (Trang ${currentPage}/${totalPages} · ${res.total} GD)`;

  const txRows = buildTxQuickSelectRows(res.data, `tag:filter:${tagId}:${currentPage}`);
  const navRow: Array<{ text: string; callback_data: string }> = [];
  if (totalPages > 1) {
    if (currentPage > 1) navRow.push({ text: '⬅️ Trang trước', callback_data: `tag:filter:${tagId}:${currentPage - 1}` });
    navRow.push({ text: `📄 ${currentPage}/${totalPages}`, callback_data: 'ui:noop' });
    if (currentPage < totalPages) navRow.push({ text: 'Trang sau ➡️', callback_data: `tag:filter:${tagId}:${currentPage + 1}` });
  }

  return {
    text:
      res.data.length > 0
        ? `${header}\n<i>Chọn một giao dịch bên dưới để xem chi tiết & tùy chỉnh:</i>`
        : `${header}\n\n<i>Chưa có giao dịch nào gắn thẻ này.</i>`,
    reply_markup: {
      inline_keyboard: [
        ...txRows,
        ...(navRow.length > 0 ? [navRow] : []),
        [
          { text: '📤 Xuất CSV thẻ này', callback_data: `exp:all:all:1:${tagId}` },
          { text: '🏷️ Đổi thẻ khác', callback_data: 'tags:list:1' },
        ],
        [
          { text: '📊 Báo cáo', callback_data: 'rpt:today' },
          { text: '❌ Đóng', callback_data: 'ui:close' },
        ],
      ],
    },
  };
}

async function buildInboundBoxMessage(
  db: D1Database,
  box: 'inbox' | 'spam',
  page = 1,
): Promise<{ text: string; reply_markup: unknown }> {
  const perPage = 5;
  const safePage = Math.max(1, page);
  const fetched = await listInboundEvents(db, {
    box,
    limit: perPage + 1,
    offset: (safePage - 1) * perPage,
    includePayload: false,
  });
  const hasNext = fetched.length > perPage;
  const events = fetched.slice(0, perPage);

  const title =
    box === 'spam'
      ? `🛡️ <b>HỘP THƯ SPAM / BỎ QUA</b> (Trang ${safePage})`
      : `📥 <b>HỘP THƯ CHÍNH</b> (Trang ${safePage})`;

  const lines = [title, ''];
  if (events.length === 0) {
    lines.push('<i>Không có tin nào ở trang này.</i>');
  } else {
    for (const ev of events) {
      const dt = formatVietnamSqlDateTime(ev.received_at).slice(0, 16);
      const ch = ev.channel === 'email' ? 'Email' : 'Webhook';
      const prev = escapeHtml((ev.preview || ev.subject || '').slice(0, 75));
      lines.push(
        `<code>#${ev.id}</code> [${ch}] <b>${escapeHtml(ev.sender || '—')}</b> (${ev.status})\n   🕒 ${dt} · ${prev}`,
      );
    }
  }

  const actionRows: Array<Array<{ text: string; callback_data: string }>> = [];
  if (box === 'spam') {
    for (const ev of events.slice(0, 4)) {
      actionRows.push([
        { text: `✨ AI đọc #${ev.id}`, callback_data: `ev:reparse:${ev.id}` },
        { text: `🗑️ Xóa #${ev.id}`, callback_data: `ev:del:${ev.id}` },
      ]);
    }
  }
  const navRow: Array<{ text: string; callback_data: string }> = [];
  if (safePage > 1) navRow.push({ text: '⬅️ Trang trước', callback_data: `box:${box}:${safePage - 1}` });
  if (hasNext) navRow.push({ text: 'Trang sau ➡️', callback_data: `box:${box}:${safePage + 1}` });
  if (navRow.length > 0) actionRows.push(navRow);

  actionRows.push([
    { text: box === 'inbox' ? '✅ Hộp thư chính' : '📥 Hộp thư chính', callback_data: 'box:inbox:1' },
    { text: box === 'spam' ? '✅ Hộp thư Spam' : '🛡️ Hộp thư Spam', callback_data: 'box:spam:1' },
    { text: '❌ Đóng', callback_data: 'ui:close' },
  ]);

  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: actionRows },
  };
}

interface TelegramUserInfo {
  id?: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TelegramChatMemberInfo {
  status?: string;
  user?: TelegramUserInfo;
  can_delete_messages?: boolean;
  custom_title?: string;
}

interface TrackedGroupMember {
  id: string;
  username?: string;
  name: string;
  is_bot?: boolean;
  last_seen_at: string;
}

function formatTelegramUserName(u?: TelegramUserInfo | null): string {
  if (!u) return 'Người dùng';
  const full = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
  const base = full || (u.username ? `@${u.username}` : `User ${u.id ?? ''}`);
  return u.username && full ? `${base} (@${u.username})` : base;
}

function formatChatMemberStatus(status?: string): string {
  switch ((status || '').toLowerCase()) {
    case 'creator':
      return '👑 Chủ nhóm';
    case 'administrator':
      return '🛡️ Quản trị viên';
    case 'member':
      return '👤 Thành viên';
    case 'restricted':
      return '⚠️ Bị hạn chế';
    case 'left':
      return '🚪 Đã rời nhóm';
    case 'kicked':
      return '🚫 Bị chặn';
    default:
      return status || 'Không rõ';
  }
}

async function getTrackedGroupMembers(db: D1Database, chatId: string): Promise<TrackedGroupMember[]> {
  const raw = await getSettingValue(db, `tg_members:${chatId}`);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as TrackedGroupMember[]) : [];
  } catch {
    return [];
  }
}

async function recordGroupMembersSeen(
  db: D1Database,
  chatId: string,
  users: Array<TelegramUserInfo | undefined | null>,
  removedUserId?: string,
): Promise<void> {
  const validUsers = users.filter((u): u is TelegramUserInfo => Boolean(u?.id));
  if (validUsers.length === 0 && !removedUserId) return;
  const existing = await getTrackedGroupMembers(db, chatId);
  const byId = new Map(existing.map((m) => [m.id, m]));
  if (removedUserId) byId.delete(removedUserId);
  const nowIso = new Date().toISOString();
  for (const u of validUsers) {
    const id = String(u.id);
    byId.set(id, {
      id,
      username: u.username || byId.get(id)?.username,
      name: [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || u.username || `User ${id}`,
      is_bot: Boolean(u.is_bot),
      last_seen_at: nowIso,
    });
  }
  const merged = Array.from(byId.values())
    .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at))
    .slice(0, 100);
  await setSettingValue(db, `tg_members:${chatId}`, JSON.stringify(merged));
}

async function buildGroupMembersMessage(
  db: D1Database,
  token: string,
  chatId: string,
  chatType: string,
  settings: AppSettings,
): Promise<{ text: string; reply_markup: unknown }> {
  const allowedSet = new Set((settings.telegram_allowed_users || []).map((x) => x.trim()).filter(Boolean));
  const isGroup = chatType === 'group' || chatType === 'supergroup';

  if (!isGroup) {
    const allowedList = Array.from(allowedSet);
    const lines = [
      '👥 <b>QUẢN LÝ USER & THÀNH VIÊN</b>',
      `💬 Chat hiện tại: <code>${escapeHtml(chatId)}</code> (Chat riêng)`,
      `🔐 User được cấp quyền Bot (${allowedList.length}): ${
        allowedList.length > 0 ? allowedList.map((id) => `<code>${escapeHtml(id)}</code>`).join(', ') : '<i>Chưa giới hạn</i>'
      }`,
      '',
      '💡 <i>Gửi lệnh <code>/members</code> trong nhóm để xem Admin & thành viên nhóm, hoặc nhập User ID để tra cứu.</i>',
    ];
    return {
      text: lines.join('\n'),
      reply_markup: {
        inline_keyboard: [
          [{ text: '🔍 Tra cứu User ID', callback_data: 'cfg:lookupuser' }],
          [{ text: '❌ Đóng', callback_data: 'ui:close' }],
        ],
      },
    };
  }

  const [countRes, adminsRes, tracked] = await Promise.all([
    telegramApiCall<number>(token, 'getChatMemberCount', { chat_id: chatId }),
    telegramApiCall<TelegramChatMemberInfo[]>(token, 'getChatAdministrators', { chat_id: chatId }),
    getTrackedGroupMembers(db, chatId),
  ]);

  const admins = adminsRes.ok && Array.isArray(adminsRes.result) ? adminsRes.result : [];
  const adminIds = new Set(admins.map((a) => String(a.user?.id || '')));

  const candidateIds = Array.from(
    new Set([
      ...tracked.map((m) => m.id),
      ...Array.from(allowedSet),
    ]),
  )
    .filter((id) => id && !adminIds.has(id))
    .slice(0, 12);

  const memberDetails = await Promise.all(
    candidateIds.map(async (uid) => {
      const res = await telegramApiCall<TelegramChatMemberInfo>(token, 'getChatMember', {
        chat_id: chatId,
        user_id: Number(uid) || uid,
      });
      return { uid, info: res.ok ? res.result : undefined };
    }),
  );

  const lines: string[] = [
    '👥 <b>THÀNH VIÊN NHÓM</b>',
    `💬 Chat ID: <code>${escapeHtml(chatId)}</code> · Tổng TV: <b>${countRes.ok && countRes.result ? countRes.result : '—'}</b>`,
    '',
    `🛡️ <b>Quản trị viên (${admins.length}):</b>`,
  ];

  if (admins.length === 0) {
    lines.push('<i>Không lấy được danh sách Quản trị viên.</i>');
  } else {
    for (const adm of admins) {
      const uid = String(adm.user?.id || '');
      const role = adm.status === 'creator' ? '👑' : adm.user?.is_bot ? '🤖' : '🛡️';
      const perm = adm.user?.is_bot
        ? adm.can_delete_messages
          ? ' · ✅ Xóa tin'
          : ' · ⚠️ Chưa bật quyền xóa tin'
        : allowedSet.has(uid)
          ? ' · ✅ Bot'
          : '';
      lines.push(
        `• ${role} <b>${escapeHtml(formatTelegramUserName(adm.user))}</b> — <code>${escapeHtml(uid)}</code>${perm}`,
      );
    }
  }

  lines.push('');
  lines.push('👤 <b>Thành viên đã ghi nhận / cấp quyền:</b>');
  const grantCandidates: Array<{ id: string; name: string }> = [];
  if (memberDetails.length === 0) {
    lines.push('<i>Chưa ghi nhận thành viên thường nào tương tác. Reply tin của thành viên và gõ /user hoặc bấm Tra cứu User ID.</i>');
  } else {
    for (const { uid, info } of memberDetails) {
      const trackedInfo = tracked.find((m) => m.id === uid);
      const displayName = info?.user
        ? formatTelegramUserName(info.user)
        : trackedInfo
          ? `${trackedInfo.name}${trackedInfo.username ? ` (@${trackedInfo.username})` : ''}`
          : `User ${uid}`;
      const statusLbl = info?.status ? formatChatMemberStatus(info.status) : 'Đã từng tương tác';
      const hasBotAccess = allowedSet.has(uid);
      if (!hasBotAccess && info?.status !== 'left' && info?.status !== 'kicked' && !info?.user?.is_bot) {
        grantCandidates.push({ id: uid, name: trackedInfo?.name || info?.user?.first_name || uid });
      }
      lines.push(
        `• <b>${escapeHtml(displayName)}</b> — <code>${escapeHtml(uid)}</code> (${statusLbl}${hasBotAccess ? ' · ✅ Bot' : ''})`,
      );
    }
  }

  const inlineRows: Array<Array<{ text: string; callback_data: string }>> = [];
  if (grantCandidates.length > 0) {
    inlineRows.push(
      grantCandidates.slice(0, 2).map((c) => ({
        text: `➕ Cấp quyền ${c.name.slice(0, 14)}`,
        callback_data: `cfg:grantuser:${c.id}`,
      })),
    );
  }
  inlineRows.push([
    { text: '🔍 Tra cứu User ID', callback_data: 'cfg:lookupuser' },
    { text: '🔄 Làm mới', callback_data: 'cfg:members' },
  ]);
  inlineRows.push([{ text: '❌ Đóng', callback_data: 'ui:close' }]);

  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: inlineRows },
  };
}

async function buildUserLookupMessage(
  token: string,
  chatId: string,
  targetUserId: string,
  settings: AppSettings,
): Promise<{ text: string; reply_markup: unknown }> {
  const cleanId = targetUserId.trim();
  const allowedSet = new Set((settings.telegram_allowed_users || []).map((x) => x.trim()).filter(Boolean));
  const res = await telegramApiCall<TelegramChatMemberInfo>(token, 'getChatMember', {
    chat_id: chatId,
    user_id: Number(cleanId) || cleanId,
  });

  if (!res.ok || !res.result?.user) {
    return {
      text: `⚠️ Không tìm thấy User <code>${escapeHtml(cleanId)}</code> trong nhóm này.\n<i>Chi tiết: ${escapeHtml(res.description || 'User chưa ở trong nhóm hoặc ID không đúng')}</i>`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: '👥 Thành viên nhóm', callback_data: 'cfg:members' },
            { text: '❌ Đóng', callback_data: 'ui:close' },
          ],
        ],
      },
    };
  }

  const m = res.result;
  const u = m.user!;
  const uid = String(u.id || cleanId);
  const hasBotAccess = allowedSet.has(uid);
  const lines = [
    '👤 <b>THÔNG TIN THÀNH VIÊN</b>',
    `• Tên: <b>${escapeHtml([u.first_name, u.last_name].filter(Boolean).join(' ') || '—')}</b>`,
    `• Username: ${u.username ? `@${escapeHtml(u.username)}` : '<i>Không có</i>'}`,
    `• User ID: <code>${escapeHtml(uid)}</code>`,
    `• Loại: ${u.is_bot ? '🤖 Bot' : '👤 Người dùng'}`,
    `• Vai trò nhóm: ${formatChatMemberStatus(m.status)}${m.custom_title ? ` (${escapeHtml(m.custom_title)})` : ''}`,
    m.status === 'administrator'
      ? `• Quyền xóa tin: ${m.can_delete_messages ? '✅ Có' : '⛔ Chưa bật'}`
      : null,
    `• Quyền điều khiển Bot: ${hasBotAccess ? '✅ Đã cấp quyền' : '⛔ Chưa cấp quyền'}`,
  ].filter(Boolean);

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          hasBotAccess
            ? { text: '➖ Gỡ quyền Bot', callback_data: `cfg:revokeuser:${uid}` }
            : { text: '➕ Cấp quyền Bot', callback_data: `cfg:grantuser:${uid}` },
        ],
        [
          { text: '👥 Thành viên nhóm', callback_data: 'cfg:members' },
          { text: '❌ Đóng', callback_data: 'ui:close' },
        ],
      ],
    },
  };
}

async function buildQuickSettingsMessage(
  db: D1Database,
  env: Env,
): Promise<{ text: string; reply_markup: unknown }> {
  const [settings, banks] = await Promise.all([getSettings(db, env), listBankAccounts(db)]);
  const lines = [
    '⚙️ <b>CÀI ĐẶT NHANH HỆ THỐNG</b>',
    '',
    `🤖 AI lọc & đọc giao dịch: <b>${settings.ai_fallback_enabled ? 'Đang BẬT' : 'Đang TẮT'}</b>`,
    `📡 Báo đơn Telegram: <b>${settings.telegram_enabled ? 'Đang BẬT' : 'Đang TẮT'}</b>`,
    `⏱️ Thời gian chờ QR tự xóa: <b>${settings.telegram_qr_ttl_minutes || 10} phút</b>`,
    `👥 User điều khiển Bot: <code>${(settings.telegram_allowed_users || []).join(', ') || '(theo Chat ID)'}</code>`,
    `🙈 Kênh nhận GD ẩn BC: <code>${escapeHtml(settings.telegram_hidden_chat_id || '(chưa cấu hình)')}</code> (${
      settings.telegram_hidden_mode === 'only_hidden'
        ? 'Chỉ gửi kênh ẩn giao dịch'
        : settings.telegram_hidden_mode === 'parallel'
          ? 'Gửi song song'
          : 'Gửi kênh chính'
    })`,
    '',
    '🏦 <b>Tài khoản ngân hàng mặc định (bấm để đổi):</b>',
  ];

  const bankButtons: Array<Array<{ text: string; callback_data: string }>> = [];
  for (const b of banks.slice(0, 6)) {
    const mark = b.is_default ? '✅ ' : '';
    lines.push(`• ${mark}${escapeHtml(b.bank_name)} — <code>${escapeHtml(b.account_number)}</code>`);
    bankButtons.push([
      {
        text: `${mark}${b.bank_code} · ${b.account_number}`,
        callback_data: `cfg:bank:${b.id}`,
      },
    ]);
  }
  if (banks.length === 0) {
    lines.push('<i>Chưa thêm tài khoản ngân hàng nào trên Web.</i>');
  }

  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: settings.ai_fallback_enabled ? '🤖 Tắt AI tự động' : '🤖 Bật AI tự động',
            callback_data: 'cfg:ai:toggle',
          },
        ],
        [
          { text: `${settings.telegram_qr_ttl_minutes === 5 ? '✅ ' : ''}QR 5p`, callback_data: 'cfg:qrttl:5' },
          { text: `${(settings.telegram_qr_ttl_minutes || 10) === 10 ? '✅ ' : ''}QR 10p`, callback_data: 'cfg:qrttl:10' },
          { text: `${settings.telegram_qr_ttl_minutes === 15 ? '✅ ' : ''}QR 15p`, callback_data: 'cfg:qrttl:15' },
          { text: `${settings.telegram_qr_ttl_minutes === 30 ? '✅ ' : ''}QR 30p`, callback_data: 'cfg:qrttl:30' },
        ],
        ...bankButtons,
        [
          { text: '➕ Thêm tài khoản NH', callback_data: 'cfg:addbank' },
          { text: '➕ Thêm User điều khiển', callback_data: 'cfg:adduser' },
        ],
        [
          {
            text: `${(settings.telegram_hidden_mode || 'same') === 'same' ? '✅ ' : ''}Ẩn→Chính`,
            callback_data: 'cfg:hiddenmode:same',
          },
          {
            text: `${settings.telegram_hidden_mode === 'parallel' ? '✅ ' : ''}Ẩn→Song song`,
            callback_data: 'cfg:hiddenmode:parallel',
          },
          {
            text: `${settings.telegram_hidden_mode === 'only_hidden' ? '✅ ' : ''}Chỉ gửi kênh ẩn`,
            callback_data: 'cfg:hiddenmode:only_hidden',
          },
        ],
        [{ text: '👥 Thành viên nhóm', callback_data: 'cfg:members' }],
        [{ text: '❌ Đóng', callback_data: 'ui:close' }],
      ],
    },
  };
}

async function buildSearchTxMessage(
  db: D1Database,
  query: string,
  page = 1,
): Promise<{ text: string; reply_markup: unknown }> {
  const limit = 6;
  const safePage = Math.max(1, page);
  const res = await listTransactions(db, { page: safePage, limit, search: query });
  const totalPages = Math.max(1, Math.ceil(res.total / limit));
  const currentPage = Math.min(totalPages, safePage);
  const encodedQ = query.slice(0, 24);
  const header = `🔍 <b>TÌM "${escapeHtml(query)}"</b> (Trang ${currentPage}/${totalPages} · ${res.total} GD)`;
  const txRows = buildTxQuickSelectRows(res.data, `srch:${currentPage}:${encodedQ}`);
  const navRow: Array<{ text: string; callback_data: string }> = [];
  if (totalPages > 1) {
    if (currentPage > 1) navRow.push({ text: '⬅️ Trang trước', callback_data: `srch:${currentPage - 1}:${encodedQ}` });
    navRow.push({ text: `📄 ${currentPage}/${totalPages}`, callback_data: 'ui:noop' });
    if (currentPage < totalPages) navRow.push({ text: 'Trang sau ➡️', callback_data: `srch:${currentPage + 1}:${encodedQ}` });
  }

  return {
    text:
      res.data.length > 0
        ? `${header}\n<i>Chọn một giao dịch bên dưới để xem chi tiết & tùy chỉnh:</i>`
        : `${header}\n\n<i>Không tìm thấy giao dịch phù hợp.</i>`,
    reply_markup: {
      inline_keyboard: [
        ...txRows,
        ...(navRow.length > 0 ? [navRow] : []),
        [{ text: '❌ Đóng', callback_data: 'ui:close' }],
      ],
    },
  };
}

function buildMainMenuText(): string {
  return [
    '🤖 <b>Trợ lý Pay Personal Bot</b>',
    '',
    '<b>Ghi giao dịch nhanh:</b>',
    '• Nhắn tự do: <code>ăn phở 55k</code>, <code>185k ăn tối lúc 8h tối</code>, <code>nhận lương 15tr</code>',
    '• Hoặc forward tin nhắn biến động ngân hàng vào đây.',
    '',
    '<b>Các lệnh đầy đủ:</b>',
    '• /homnay · /thang — Báo cáo thu chi & top ngân hàng',
    '• /ganday · /gd <i>id</i> — Xem, sửa, gắn thẻ, xóa GD',
    '• /sua <i>id số_tiền | nội_dung</i> — Sửa nhanh giao dịch',
    '• /qr <i>số_tiền nội_dung</i> — Tạo ảnh VietQR nhận tiền',
    '• /link [<i>số_tiền tiêu_đề</i>] — Xem / tạo link thanh toán',
    '• /the · /taothe <i>tên</i> — Lọc & tạo thẻ phân loại',
    '• /tim <i>từ_khóa</i> — Tìm giao dịch',
    '• /hopthu · /spam — Xem hộp thư đến & phân tích AI',
    '• /no — Xem tổng hợp sổ Vay / Nợ đang theo dõi',
    '• /xuat [<i>homnay|thang</i>] — Mở menu xuất file CSV',
    '• /members [id] — Xem thành viên nhóm & tra cứu User',
    '• /caidat · /id — Cài đặt nhanh & xem ID',
  ].join('\n');
}

async function createTransactionFromTelegramText(params: {
  db: D1Database;
  env: Env;
  settings: AppSettings;
  chatId: string;
  messageId: number;
  senderLabel: string;
  text: string;
}): Promise<{ tx: TransactionRecord | null; note?: string }> {
  const { db, env, settings, senderLabel, text } = params;
  let parsed = parseBankNotification({
    sender: senderLabel,
    subject: '',
    text,
    customPrefixes: settings.order_prefixes,
  });

  const savedAccounts = await listKnownAccounts(db);
  if (!parsed.is_transaction || parsed.amount <= 0) {
    const quick = parseQuickNaturalExpense(text, Date.now(), savedAccounts);
    if (quick) parsed = quick;
  }

  if (
    (!parsed.is_transaction || parsed.amount <= 0) &&
    settings.ai_fallback_enabled &&
    isAiRuntimeAvailable(env, settings)
  ) {
    const aiOut = await classifyWithWorkersAi({
      ai: env.AI,
      model: settings.ai_model,
      settings,
      allowLocal: env.ALLOW_LOCAL_WEBHOOKS === 'true',
      sender: senderLabel,
      subject: 'Telegram Message',
      text,
      customPrefixes: settings.order_prefixes,
      fallback: parsed,
    });
    parsed = aiOut.result;
  }

  if (parsed.is_transaction && parsed.amount > 0) {
    if (!parsed.transaction_date) {
      const naturalDt = extractNaturalVnDateTime(text);
      if (naturalDt) parsed.transaction_date = naturalDt;
    }
    if (parsed.bank_code && parsed.bank_code !== 'CASH') {
      const matchedAcc = matchSavedBankAccount(parsed.bank_code, parsed.account_number, savedAccounts);
      if (matchedAcc) {
        parsed.account_number = normalizeAccountNumber(matchedAcc.account_number);
      }
    }
  }

  if (!parsed.is_transaction || parsed.amount <= 0) {
    return {
      tx: null,
      note: 'Không nhận diện được số tiền giao dịch. Thử gõ kiểu: <code>ăn trưa 45k</code> hoặc <code>/tim từ khóa</code>.',
    };
  }

  const nowIso = new Date().toISOString();
  const txDateIso = (() => {
    if (parsed.transaction_date) {
      const d = new Date(parsed.transaction_date);
      if (!Number.isNaN(d.getTime())) return d.toISOString();
    }
    return nowIso;
  })();

  const autoExclude = shouldAutoExcludeFromReport(
    {
      bank_code: parsed.bank_code || 'CASH',
      bank_name: parsed.bank_name || 'Telegram',
      account_number: parsed.account_number,
      sender_name: parsed.sender_name || senderLabel || null,
      order_id: parsed.order_id,
      description: parsed.description,
      transaction_type: parsed.transaction_type,
    },
    settings.report_exclude_rules,
  )
    ? 1
    : 0;

  const ins = await db
    .prepare(
      `INSERT INTO transactions (
        order_id, reference_code, amount, bank_code, bank_name, account_number,
        sender_name, transaction_type, transaction_date, description, balance_after,
        source, webhook_status, exclude_from_report, raw_data, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'telegram', 'no_endpoint', ?, ?, ?)`,
    )
    .bind(
      parsed.order_id,
      parsed.reference_code,
      Math.round(parsed.amount),
      parsed.bank_code || 'CASH',
      parsed.bank_name || 'Telegram',
      parsed.account_number,
      parsed.sender_name || senderLabel || null,
      parsed.transaction_type,
      txDateIso,
      parsed.description,
      parsed.balance_after,
      autoExclude,
      text.slice(0, 4000),
      nowIso,
    )
    .run();

  const txId = Number(ins.meta.last_row_id);
  const tx = await getTransactionDetail(db, txId);
  return { tx };
}

export async function handleTelegramWebhookUpdate(
  env: Env,
  update: Record<string, unknown>,
  origin = '',
): Promise<void> {
  await ensureSchema(env.DB);
  const settings = await getSettings(env.DB, env);
  const token = settings.telegram_bot_token.trim();
  if (!token) return;

  // 0. Handle Bot Membership / Admin Promotion Events (my_chat_member)
  const myChatMember = update.my_chat_member as
    | {
        chat?: { id?: number; type?: string; title?: string };
        from?: TelegramUserInfo;
        new_chat_member?: { status?: string; user?: TelegramUserInfo };
      }
    | undefined;

  if (myChatMember?.chat?.id) {
    const chatId = String(myChatMember.chat.id);
    const chatType = myChatMember.chat.type || '';
    const isGroupOrChannel = chatType === 'group' || chatType === 'supergroup' || chatType === 'channel';
    const newStatus = myChatMember.new_chat_member?.status || '';
    const isAdmin = newStatus === 'administrator' || newStatus === 'creator';
    const actorId = String(myChatMember.from?.id ?? '');

    if ((chatType === 'group' || chatType === 'supergroup') && myChatMember.from?.id) {
      await recordGroupMembersSeen(env.DB, chatId, [myChatMember.from]);
    }

    if (isGroupOrChannel && isAdmin) {
      const existingIds = parseTelegramChatIds(settings.telegram_chat_id);
      const hasConfiguredAuth =
        (settings.telegram_allowed_users || []).length > 0 || existingIds.length > 0;
      const actorAllowed =
        !hasConfiguredAuth || (actorId ? isAuthorizedTelegramActor(settings, actorId, chatId) : false);

      if (actorAllowed && !existingIds.includes(chatId)) {
        const nextIds = [...existingIds, chatId];
        await updateSettings(env.DB, { telegram_chat_id: nextIds.join(', ') }, env);
        const title = myChatMember.chat.title ? ` (<b>${escapeHtml(myChatMember.chat.title)}</b>)` : '';
        await sendTelegramMessage(
          token,
          chatId,
          `✅ Đã tự động lưu ID nhóm <code>${escapeHtml(chatId)}</code>${title} vào danh sách nhận thông báo đơn hàng.`,
        );
      }
    }
    return;
  }

  // 1. Handle Inline Button Callback Queries
  const cb = update.callback_query as
    | {
        id?: string;
        from?: TelegramUserInfo;
        message?: { chat?: { id?: number; type?: string }; message_id?: number };
        data?: string;
      }
    | undefined;

  if (cb && cb.id && cb.message?.chat?.id && cb.message?.message_id) {
    const chatId = String(cb.message.chat.id);
    const chatType = cb.message.chat.type || 'private';
    const msgId = cb.message.message_id;
    const fromId = String(cb.from?.id ?? chatId);

    if ((chatType === 'group' || chatType === 'supergroup') && cb.from?.id) {
      await recordGroupMembersSeen(env.DB, chatId, [cb.from]);
    }

    if (!isAuthorizedTelegramActor(settings, fromId, chatId)) {
      await telegramApiCall(token, 'answerCallbackQuery', {
        callback_query_id: cb.id,
        text: `Bạn chưa được cấp quyền điều khiển bot (ID: ${fromId}).`,
        show_alert: true,
      });
      return;
    }

    const data = String(cb.data || '');
    await telegramApiCall(token, 'answerCallbackQuery', { callback_query_id: cb.id });

    if (data === 'ui:close') {
      const delRes = await telegramApiCall(token, 'deleteMessage', {
        chat_id: chatId,
        message_id: msgId,
      });
      if (!delRes.ok) {
        await telegramApiCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: '✅ Đã đóng.',
          reply_markup: { inline_keyboard: [] },
        });
      }
      return;
    }

    if (data === 'tx:hidekbd') {
      await telegramApiCall(token, 'editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: msgId,
        reply_markup: { inline_keyboard: [] },
      });
      return;
    }

    const debtListMatch = data.match(/^debt:list:(active|lend|borrow|overdue)$/);
    if (debtListMatch) {
      const msg = await buildDebtListMessage(env.DB, debtListMatch[1] as DebtBotFilter, origin);
      const isPhotoMsg = Boolean((cb.message as { photo?: unknown[] } | undefined)?.photo?.length);
      if (isPhotoMsg) {
        await telegramApiCall(token, 'deleteMessage', { chat_id: chatId, message_id: msgId }).catch(() => {});
        await sendTelegramMessage(token, chatId, msg.text, { reply_markup: msg.reply_markup });
      } else {
        await telegramApiCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: msg.text,
          parse_mode: 'HTML',
          reply_markup: msg.reply_markup,
        });
      }
      return;
    }

    if (data === 'debt:chart') {
      const chart = await buildDebtChartPayload(env.DB);
      await sendTelegramPhoto(token, chatId, chart.png, chart.caption, {
        reply_markup: chart.reply_markup,
      });
      return;
    }

    if (data === 'debt:csv') {
      const csv = await exportDebtsCsv(env.DB);
      const filename = `so-vay-no-${new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10)}.csv`;
      await sendTelegramDocument(
        token,
        chatId,
        csv,
        filename,
        '📤 File CSV danh sách Vay / Nợ hiện tại.',
      );
      return;
    }

    if (data === 'debt:new') {
      const promptRes = await sendTelegramMessage(
        token,
        chatId,
        [
          '➕ <b>Tạo khoản Vay / Nợ mới</b>',
          'Nhập theo mẫu: <code>cho_vay | Tên người | Số tiền | Nội dung</code>',
          'Hoặc đi vay: <code>di_vay | Tên người | Số tiền | Nội dung</code>',
          'VD: <code>cho_vay | Anh Minh | 2tr | Ứng tiền nhập hàng</code>',
          '• Gõ /cancel để hủy',
        ].join('\n'),
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'create_debt',
        prompt_msg_id: promptRes.message_id,
        source_msg_id: msgId,
        created_at: Date.now(),
      });
      return;
    }

    const debtViewMatch = data.match(/^debt:view:(\d+)$/);
    if (debtViewMatch) {
      const msg = await buildDebtDetailMessage(env.DB, Number(debtViewMatch[1]));
      if (!msg) {
        await sendTelegramMessage(token, chatId, 'Không tìm thấy khoản vay/nợ này.');
        return;
      }
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    const debtPayPromptMatch = data.match(/^debt:pay:(\d+)$/);
    if (debtPayPromptMatch) {
      const debtId = Number(debtPayPromptMatch[1]);
      const d = await getDebtById(env.DB, debtId);
      if (!d) return;
      const promptRes = await sendTelegramMessage(
        token,
        chatId,
        [
          `💵 <b>Nhập số tiền ${d.direction === 'lend' ? 'thu nợ' : 'trả nợ'} cho ${escapeHtml(d.counterparty_name)}</b>`,
          `Còn lại: <b>${formatVND(d.remaining_amount)}</b>`,
          'Nhập: <code>số_tiền | ghi chú</code> (VD: <code>500k | CK VCB</code>)',
          '• Gõ /cancel để hủy',
        ].join('\n'),
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'pay_debt',
        debt_id: debtId,
        prompt_msg_id: promptRes.message_id,
        source_msg_id: msgId,
        created_at: Date.now(),
      });
      return;
    }

    const debtSettleMatch = data.match(/^debt:(settle|settle_tx):(\d+)$/);
    if (debtSettleMatch) {
      const withTx = debtSettleMatch[1] === 'settle_tx';
      const debtId = Number(debtSettleMatch[2]);
      const d = await getDebtById(env.DB, debtId);
      if (!d || d.remaining_amount <= 0) return;
      await addDebtPayment(env.DB, debtId, {
        amount: d.remaining_amount,
        note: 'Tất toán qua Telegram',
        create_transaction: withTx,
      });
      const updatedMsg = await buildDebtDetailMessage(env.DB, debtId);
      if (updatedMsg) {
        await telegramApiCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: updatedMsg.text,
          parse_mode: 'HTML',
          reply_markup: updatedMsg.reply_markup,
        });
      }
      return;
    }

    const debtCancelMatch = data.match(/^debt:togglecancel:(\d+)$/);
    if (debtCancelMatch) {
      const debtId = Number(debtCancelMatch[1]);
      const d = await getDebtById(env.DB, debtId);
      if (!d) return;
      await updateDebt(env.DB, debtId, { status: d.status === 'cancelled' ? 'open' : 'cancelled' });
      const updatedMsg = await buildDebtDetailMessage(env.DB, debtId);
      if (updatedMsg) {
        await telegramApiCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: updatedMsg.text,
          parse_mode: 'HTML',
          reply_markup: updatedMsg.reply_markup,
        });
      }
      return;
    }

    const debtDelMatch = data.match(/^debt:del:(\d+)$/);
    if (debtDelMatch) {
      await deleteDebt(env.DB, Number(debtDelMatch[1]));
      const listMsg = await buildDebtListMessage(env.DB, 'active', origin);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: listMsg.text,
        parse_mode: 'HTML',
        reply_markup: listMsg.reply_markup,
      });
      return;
    }

    if (data === 'tx:newmenu') {
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: '➕ <b>Ghi thu / chi thủ công</b>\nChọn loại giao dịch bạn muốn ghi:',
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '💸 Chi tiền (-)', callback_data: 'tx:new:debit' },
              { text: '💰 Thu tiền (+)', callback_data: 'tx:new:credit' },
            ],
            [{ text: '❌ Đóng', callback_data: 'ui:close' }],
          ],
        },
      });
      return;
    }

    const txNewDirMatch = data.match(/^tx:new:(debit|credit)$/);
    if (txNewDirMatch) {
      const dir = txNewDirMatch[1] as 'debit' | 'credit';
      const accounts = await listKnownAccounts(env.DB);
      const buttons: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < accounts.length; i += 2) {
        buttons.push(
          accounts.slice(i, i + 2).map((acc, offset) => {
            const labelAcc = acc.account_number.length > 10 ? `•••${acc.account_number.slice(-4)}` : acc.account_number;
            return {
              text: `${acc.bank_code} • ${labelAcc}`,
              callback_data: `tx:newacc:${dir}:k:${i + offset}`,
            };
          }),
        );
      }
      buttons.push([
        { text: '💵 Tiền mặt (CASH)', callback_data: `tx:newacc:${dir}:CASH` },
        { text: '⬅️ Quay lại', callback_data: 'tx:newmenu' },
      ]);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: `${dir === 'debit' ? '💸 <b>Chi tiền (-)</b>' : '💰 <b>Thu tiền (+)</b>'}\nChọn tài khoản ${dir === 'debit' ? 'chi' : 'nhận'}:`,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons },
      });
      return;
    }

    const txNewAccMatch = data.match(/^tx:newacc:(debit|credit):(CASH|k:\d+)$/);
    if (txNewAccMatch) {
      const dir = txNewAccMatch[1] as 'debit' | 'credit';
      const target = txNewAccMatch[2];
      let bankCode = 'CASH';
      let bankName = 'Tiền mặt / Ghi tay';
      let accountNumber: string | null = null;
      if (target.startsWith('k:')) {
        const idx = Number(target.slice(2));
        const accounts = await listKnownAccounts(env.DB);
        const picked = accounts[idx];
        if (picked) {
          bankCode = picked.bank_code;
          bankName = picked.bank_name;
          accountNumber = picked.account_number;
        }
      }
      const promptRes = await sendTelegramMessage(
        token,
        chatId,
        [
          `${dir === 'debit' ? '💸 <b>Ghi chi</b>' : '💰 <b>Ghi thu</b>'} từ <b>${escapeHtml(bankName)}</b>${accountNumber ? ` (<code>${escapeHtml(accountNumber)}</code>)` : ''}`,
          'Nhập: <code>số_tiền | nội dung</code> (VD: <code>150k | Ăn trưa</code>)',
          '• Gõ /cancel để hủy',
        ].join('\n'),
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'create_tx',
        tx_type: dir,
        bank_code: bankCode,
        bank_name: bankName,
        account_number: accountNumber,
        prompt_msg_id: promptRes.message_id,
        source_msg_id: msgId,
        created_at: Date.now(),
      });
      return;
    }

    const txSetAccMatch = data.match(/^tx:setacc:(\d+)$/);
    if (txSetAccMatch) {
      const txId = Number(txSetAccMatch[1]);
      const tx = await getTransactionDetail(env.DB, txId);
      if (!tx) return;
      const accounts = await listKnownAccounts(env.DB);
      const buttons: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < accounts.length; i += 2) {
        const pair = accounts.slice(i, i + 2).map((acc, offset) => {
          const labelAcc = acc.account_number.length > 10 ? `•••${acc.account_number.slice(-4)}` : acc.account_number;
          const isCurrent =
            tx.bank_code.toUpperCase() === acc.bank_code.toUpperCase() &&
            normalizeAccountNumber(tx.account_number) === normalizeAccountNumber(acc.account_number);
          return {
            text: `${isCurrent ? '✅ ' : ''}${acc.bank_code} • ${labelAcc}`,
            callback_data: `tx:pickacc:${txId}:k:${i + offset}`,
          };
        });
        buttons.push(pair);
      }
      const isCash = tx.bank_code.toUpperCase() === 'CASH';
      buttons.push([
        {
          text: `${isCash ? '✅ ' : ''}💵 Tiền mặt (CASH)`,
          callback_data: `tx:pickacc:${txId}:CASH`,
        },
        { text: '⬅️ Quay lại chi tiết GD', callback_data: `tx:view:${txId}` },
      ]);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: `🏦 <b>Chọn tài khoản cho giao dịch #${txId}</b>\nSố tiền: <b>${formatVND(tx.amount)}</b>\nHiện tại: <b>${escapeHtml(tx.bank_name || tx.bank_code)}</b>${tx.account_number ? ` (<code>${escapeHtml(tx.account_number)}</code>)` : ''}`,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: buttons },
      });
      return;
    }

    const txPickAccMatch = data.match(/^tx:pickacc:(\d+):(CASH|k:\d+)$/);
    if (txPickAccMatch) {
      const txId = Number(txPickAccMatch[1]);
      const target = txPickAccMatch[2];
      if (target === 'CASH') {
        await updateTransaction(env.DB, txId, {
          bank_code: 'CASH',
          bank_name: 'Tiền mặt / Ghi tay',
          account_number: null,
        });
      } else if (target.startsWith('k:')) {
        const idx = Number(target.slice(2));
        const accounts = await listKnownAccounts(env.DB);
        const picked = accounts[idx];
        if (picked) {
          await updateTransaction(env.DB, txId, {
            bank_code: picked.bank_code,
            bank_name: picked.bank_name,
            account_number: picked.account_number,
          });
        }
      }
      const msg = await buildTxDetailMessage(env.DB, txId);
      if (msg) {
        await telegramApiCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: msg.text,
          parse_mode: 'HTML',
          reply_markup: msg.reply_markup,
        });
      }
      return;
    }

    const txToDebtMenuMatch = data.match(/^tx:todebt:(\d+)$/);
    if (txToDebtMenuMatch) {
      const txId = Number(txToDebtMenuMatch[1]);
      const tx = await getTransactionDetail(env.DB, txId);
      if (!tx) return;
      if (tx.linked_debt) {
        const msg = await buildDebtDetailMessage(env.DB, tx.linked_debt.id);
        if (msg) {
          await telegramApiCall(token, 'editMessageText', {
            chat_id: chatId,
            message_id: msgId,
            text: msg.text,
            parse_mode: 'HTML',
            reply_markup: msg.reply_markup,
          });
          return;
        }
      }
      const matchDir = tx.transaction_type === 'credit' ? 'lend' : 'borrow';
      const { items: openDebts } = await listDebts(env.DB, { status: 'active', direction: matchDir });
      const attachRows = openDebts.slice(0, 3).map((d) => [
        {
          text: `💵 Gắn ${d.direction === 'lend' ? 'thu nợ' : 'trả nợ'}: ${d.counterparty_name} (${formatVND(d.remaining_amount)})`,
          callback_data: `tx:paydebt:${tx.id}:${d.id}`,
        },
      ]);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: [
          `📒 <b>Chuyển giao dịch #${tx.id} (${formatVND(tx.amount)}) sang Vay / Nợ</b>`,
          `Đối ứng: <b>${escapeHtml(tx.sender_name || 'Chưa rõ')}</b>`,
          `Nội dung: <i>${escapeHtml(tx.description || '—')}</i>`,
        ].join('\n'),
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '↗️ Tạo khoản Cho vay', callback_data: `tx:mkdebt:${tx.id}:lend` },
              { text: '↙️ Tạo khoản Đi vay', callback_data: `tx:mkdebt:${tx.id}:borrow` },
            ],
            ...attachRows,
            [{ text: '⬅️ Quay lại chi tiết GD', callback_data: `tx:view:${tx.id}` }],
          ],
        },
      });
      return;
    }

    const txMkDebtMatch = data.match(/^tx:mkdebt:(\d+):(lend|borrow)$/);
    if (txMkDebtMatch) {
      const txId = Number(txMkDebtMatch[1]);
      const dir = txMkDebtMatch[2] as 'lend' | 'borrow';
      const tx = await getTransactionDetail(env.DB, txId);
      if (!tx) return;
      const created = await createDebt(env.DB, {
        direction: dir,
        counterparty_name: tx.sender_name || 'Đối tác',
        title: tx.description || `Giao dịch #${tx.id}`,
        principal_amount: tx.amount,
        started_at: (tx.transaction_date || tx.created_at).slice(0, 10),
        note: `Tạo từ giao dịch #${tx.id} qua Telegram`,
        linked_transaction_id: tx.id,
        create_transaction: false,
      });
      const detailMsg = await buildDebtDetailMessage(env.DB, created.id);
      if (detailMsg) {
        await telegramApiCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: detailMsg.text,
          parse_mode: 'HTML',
          reply_markup: detailMsg.reply_markup,
        });
      }
      return;
    }

    const txPayDebtMatch = data.match(/^tx:paydebt:(\d+):(\d+)$/);
    if (txPayDebtMatch) {
      const txId = Number(txPayDebtMatch[1]);
      const debtId = Number(txPayDebtMatch[2]);
      const tx = await getTransactionDetail(env.DB, txId);
      if (!tx) return;
      await addDebtPayment(env.DB, debtId, {
        amount: tx.amount,
        paid_at: (tx.transaction_date || tx.created_at).slice(0, 10),
        note: tx.description || `Thanh toán từ GD #${tx.id}`,
        linked_transaction_id: tx.id,
        create_transaction: false,
      });
      const detailMsg = await buildDebtDetailMessage(env.DB, debtId);
      if (detailMsg) {
        await telegramApiCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: detailMsg.text,
          parse_mode: 'HTML',
          reply_markup: detailMsg.reply_markup,
        });
      }
      return;
    }

    const chartMatch = data.match(/^rptchart:(today|7d|month)(?::(pie_debit_tag|pie_credit_tag|pie_bank|pie_inout|bar))?$/);
    if (chartMatch) {
      const period = chartMatch[1] as ReportChartPeriod;
      const mode = (chartMatch[2] || 'pie_debit_tag') as ReportChartMode;
      const chart = await buildReportChartPayload(env.DB, period, mode);
      const isPhotoMsg = Boolean((cb.message as { photo?: unknown[] } | undefined)?.photo?.length);
      if (isPhotoMsg) {
        await telegramApiCall(token, 'deleteMessage', { chat_id: chatId, message_id: msgId }).catch(() => {});
      }
      await sendTelegramPhoto(token, chatId, chart.png, chart.caption, {
        reply_markup: chart.reply_markup,
      });
      return;
    }

    if (data === 'rpt:today' || data === 'rpt:7d' || data === 'rpt:month') {
      const period = data === 'rpt:7d' ? '7d' : data === 'rpt:month' ? 'month' : 'today';
      const msg = await buildReportMessage(env.DB, period);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    const expMenuMatch = data.match(/^expmenu:(today|7d|month|all):(0|1|2)$/);
    if (expMenuMatch) {
      const period = expMenuMatch[1] as 'today' | '7d' | 'month' | 'all';
      const modeFlag = expMenuMatch[2] as '0' | '1' | '2';
      const menu = buildExportCsvMenu(period, modeFlag);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: menu.text,
        parse_mode: 'HTML',
        reply_markup: menu.reply_markup,
      });
      return;
    }

    const expMatch = data.match(/^exp:(today|7d|month|all)(?::(all|credit|debit)(?::(0|1|2)(?::(\d+))?)?)?$/);
    if (expMatch) {
      const period = expMatch[1] as 'today' | '7d' | 'month' | 'all';
      const dir = (expMatch[2] || 'all') as 'all' | 'credit' | 'debit';
      const modeFlag: '0' | '1' | '2' =
        expMatch[3] === '1' ? '1' : expMatch[3] === '2' ? '2' : '0';
      const tagId = expMatch[4] ? Number(expMatch[4]) : undefined;
      const today = vnDateStr(0);
      const dateFrom =
        period === 'today'
          ? today
          : period === '7d'
            ? vnDateStr(-6)
            : period === 'month'
              ? vnMonthStartStr()
              : undefined;
      const csv = await exportTransactionsCsv(env.DB, {
        date_from: dateFrom,
        date_to: dateFrom ? today : undefined,
        type: dir === 'all' ? undefined : dir,
        report_visibility: modeFlag === '2' ? 'hidden' : modeFlag === '1' ? 'all' : 'visible',
        tag_id: tagId,
      });
      const dirLabel = dir === 'credit' ? 'Tiền vào (Thu)' : dir === 'debit' ? 'Tiền ra (Chi)' : 'Tất cả';
      const periodLabel =
        period === 'today'
          ? `Hôm nay (${today})`
          : period === '7d'
            ? `7 ngày (${dateFrom} → ${today})`
            : period === 'month'
              ? `Tháng này (${dateFrom} → ${today})`
              : 'Tất cả thời gian';
      const hiddenLabel =
        modeFlag === '2'
          ? 'Chỉ GD ẩn BC'
          : modeFlag === '1'
            ? 'Gồm cả GD ẩn BC'
            : 'Chỉ GD tính BC';
      const tagSuffix = tagId ? ` · Thẻ #${tagId}` : '';
      const payloadCsv = csv.startsWith('\uFEFF') ? csv : `\uFEFF${csv}`;
      await sendTelegramDocument(
        token,
        chatId,
        `pay-personal-${period}-${dir}-${today}.csv`,
        payloadCsv,
        'text/csv; charset=utf-8',
        `📤 CSV ${dirLabel} · ${periodLabel} · ${hiddenLabel}${tagSuffix}`,
      );
      return;
    }

    const txsMatch = data.match(/^txs:(all|credit|debit):(\d+)$/);
    if (txsMatch) {
      const msg = await buildRecentTxMessage(
        env.DB,
        txsMatch[1] as 'all' | 'credit' | 'debit',
        Number(txsMatch[2]),
      );
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    const txViewMatch = data.match(/^tx:view:(\d+)(?:\|(.+))?$/);
    if (txViewMatch) {
      const backCb = txViewMatch[2] || 'txs:all:1';
      const msg = await buildTxDetailMessage(env.DB, Number(txViewMatch[1]), 1, backCb);
      if (msg) {
        await telegramApiCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: msg.text,
          parse_mode: 'HTML',
          reply_markup: msg.reply_markup,
        });
      }
      return;
    }

    const txRetryMatch = data.match(/^tx:retry:(\d+)$/);
    if (txRetryMatch) {
      const txId = Number(txRetryMatch[1]);
      const detail = await getTransactionDetail(env.DB, txId);
      if (detail) {
        const retryRes = await retryTransactionDeliveries(env.DB, detail, settings, env.ALLOW_LOCAL_WEBHOOKS === 'true');
        const teleNote = retryRes.telegram.skipped
          ? ''
          : retryRes.telegram.ok
            ? '\n✅ Đã gửi lại thông báo Telegram.'
            : `\n⚠️ Telegram lỗi: ${escapeHtml(retryRes.telegram.description || 'Không xác định')}`;
        await sendTelegramMessage(
          token,
          chatId,
          `🔄 Đã kích hoạt gửi lại cho GD <code>#${txId}</code>.${teleNote}`,
        );
      }
      return;
    }

    const tagsListMatch = data.match(/^tags:list(?::(\d+))?$/);
    if (tagsListMatch) {
      const msg = await buildTagsMenuMessage(env.DB, Number(tagsListMatch[1] || 1));
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    const tagFilterMatch = data.match(/^tag:filter:(\d+):(\d+)$/);
    if (tagFilterMatch) {
      const msg = await buildTagFilteredTxMessage(
        env.DB,
        Number(tagFilterMatch[1]),
        Number(tagFilterMatch[2]),
      );
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    if (data === 'ui:noop') return;

    const txToggleReportMatch = data.match(/^tx:togglereport:(\d+)(?:\|(.+))?$/);
    if (txToggleReportMatch) {
      const txId = Number(txToggleReportMatch[1]);
      const backCb = txToggleReportMatch[2];
      const existing = await getTransactionDetail(env.DB, txId);
      if (!existing) return;
      const updated = await updateTransaction(env.DB, txId, {
        exclude_from_report: !existing.exclude_from_report,
      });
      if (!updated) return;
      if (backCb) {
        const msg = await buildTxDetailMessage(env.DB, txId, 1, backCb);
        if (msg) {
          await telegramApiCall(token, 'editMessageText', {
            chat_id: chatId,
            message_id: msgId,
            text: msg.text,
            parse_mode: 'HTML',
            reply_markup: msg.reply_markup,
          });
        }
      } else {
        const allTags = await listTransactionTags(env.DB);
        await telegramApiCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: formatTransactionAlertHtml(updated.transaction),
          parse_mode: 'HTML',
          reply_markup: buildTransactionInlineKeyboard(updated.transaction, allTags),
        });
      }
      return;
    }

    const txTagPageMatch = data.match(/^tx:tagpage:(\d+):(\d+)$/);
    if (txTagPageMatch) {
      const txId = Number(txTagPageMatch[1]);
      const tagPage = Number(txTagPageMatch[2]);
      const [tx, allTags] = await Promise.all([
        getTransactionDetail(env.DB, txId),
        listTransactionTags(env.DB),
      ]);
      if (!tx) return;
      await telegramApiCall(token, 'editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: msgId,
        reply_markup: buildTransactionInlineKeyboard(tx, allTags, tagPage),
      });
      return;
    }

    const txTagMatch = data.match(/^tx:tag:(\d+):(\d+)(?::(\d+))?$/);
    if (txTagMatch) {
      const txId = Number(txTagMatch[1]);
      const tagId = Number(txTagMatch[2]);
      const tagPage = Number(txTagMatch[3] || 1);
      const tx = await getTransactionDetail(env.DB, txId);
      if (!tx) return;
      const currentIds = (tx.tags || []).map((t) => t.id);
      const nextIds = currentIds.includes(tagId)
        ? currentIds.filter((x) => x !== tagId)
        : [...currentIds, tagId];
      const updatedTags = await setTransactionTags(env.DB, txId, nextIds);
      tx.tags = updatedTags;
      const allTags = await listTransactionTags(env.DB);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: formatTransactionAlertHtml(tx),
        parse_mode: 'HTML',
        reply_markup: buildTransactionInlineKeyboard(tx, allTags, tagPage),
      });
      return;
    }

    const txdTagPageMatch = data.match(/^txd:tagpage:(\d+):(\d+)$/);
    if (txdTagPageMatch) {
      const txId = Number(txdTagPageMatch[1]);
      const tagPage = Number(txdTagPageMatch[2]);
      const msg = await buildTxDetailMessage(env.DB, txId, tagPage);
      if (!msg) return;
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    const txdTagMatch = data.match(/^txd:tag:(\d+):(\d+)(?::(\d+))?$/);
    if (txdTagMatch) {
      const txId = Number(txdTagMatch[1]);
      const tagId = Number(txdTagMatch[2]);
      const tagPage = Number(txdTagMatch[3] || 1);
      const tx = await getTransactionDetail(env.DB, txId);
      if (!tx) return;
      const currentIds = (tx.tags || []).map((t) => t.id);
      const nextIds = currentIds.includes(tagId)
        ? currentIds.filter((x) => x !== tagId)
        : [...currentIds, tagId];
      await setTransactionTags(env.DB, txId, nextIds);
      const msg = await buildTxDetailMessage(env.DB, txId, tagPage);
      if (!msg) return;
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    const txCardMatch = data.match(/^tx:card:(\d+)$/);
    if (txCardMatch) {
      const txId = Number(txCardMatch[1]);
      const [tx, allTags] = await Promise.all([
        getTransactionDetail(env.DB, txId),
        listTransactionTags(env.DB),
      ]);
      if (!tx) return;
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: formatTransactionAlertHtml(tx),
        parse_mode: 'HTML',
        reply_markup: buildTransactionInlineKeyboard(tx, allTags),
      });
      return;
    }

    const txEditPromptMatch = data.match(/^tx:editprompt:(\d+)$/);
    if (txEditPromptMatch) {
      const txId = Number(txEditPromptMatch[1]);
      const sent = await sendTelegramMessage(
        token,
        chatId,
        [
          `✏️ <b>Nhập nội dung mới cho GD #${txId}</b> (hoặc <code>số_tiền | nội_dung</code>):`,
          '• Gõ /empty để xóa trắng nội dung',
          '• Gõ /cancel để hủy',
        ].join('\n'),
        { reply_markup: QUICK_REPLY_KEYBOARD },
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'edit_tx',
        tx_id: txId,
        prompt_msg_id: sent.message_id,
        source_msg_id: msgId,
        created_at: Date.now(),
      });
      return;
    }

    const txAddTagPromptMatch = data.match(/^tx:addtagprompt:(\d+)$/);
    if (txAddTagPromptMatch) {
      const txId = Number(txAddTagPromptMatch[1]);
      const sent = await sendTelegramMessage(
        token,
        chatId,
        [
          `➕ <b>Nhập tên thẻ mới để tạo & gắn cho GD #${txId}:</b>`,
          '• Gõ /cancel để hủy',
        ].join('\n'),
        { reply_markup: QUICK_REPLY_KEYBOARD },
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'add_tag',
        tx_id: txId,
        prompt_msg_id: sent.message_id,
        source_msg_id: msgId,
        created_at: Date.now(),
      });
      return;
    }

    const txDelTagMenuMatch = data.match(/^tx:deltagmenu:(\d+)$/);
    if (txDelTagMenuMatch) {
      const txId = Number(txDelTagMenuMatch[1]);
      const allTags = await listTransactionTags(env.DB);
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < allTags.length; i += 2) {
        rows.push(
          allTags.slice(i, i + 2).map((tg) => ({
            text: `🗑️ Xóa "${tg.name}"`,
            callback_data: `tx:deltag:${txId}:${tg.id}`,
          })),
        );
      }
      rows.push([
        { text: '⬅️ Quay lại giao dịch', callback_data: `tx:card:${txId}` },
        { text: '❌ Đóng', callback_data: 'ui:close' },
      ]);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: `🏷️ <b>Chọn thẻ muốn xóa khỏi hệ thống</b> (GD #${txId}):`,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: rows },
      });
      return;
    }

    const txDelTagMatch = data.match(/^tx:deltag:(\d+):(\d+)$/);
    if (txDelTagMatch) {
      const txId = Number(txDelTagMatch[1]);
      const tagId = Number(txDelTagMatch[2]);
      await deleteTransactionTag(env.DB, tagId);
      const [tx, allTags] = await Promise.all([
        getTransactionDetail(env.DB, txId),
        listTransactionTags(env.DB),
      ]);
      if (tx) {
        await telegramApiCall(token, 'editMessageText', {
          chat_id: chatId,
          message_id: msgId,
          text: formatTransactionAlertHtml(tx),
          parse_mode: 'HTML',
          reply_markup: buildTransactionInlineKeyboard(tx, allTags),
        });
      }
      return;
    }

    const txDelMatch = data.match(/^tx:del:(\d+)$/);
    if (txDelMatch) {
      const txId = Number(txDelMatch[1]);
      await env.DB.batch([
        env.DB
          .prepare(
            "UPDATE inbound_events SET status = 'skipped', transaction_id = NULL, error_message = 'Giao dịch liên kết đã bị xóa', processed_at = NULL WHERE transaction_id = ?",
          )
          .bind(txId),
        env.DB.prepare('DELETE FROM transaction_tag_links WHERE transaction_id = ?').bind(txId),
        env.DB.prepare('DELETE FROM webhook_deliveries WHERE transaction_id = ?').bind(txId),
        env.DB.prepare('DELETE FROM transactions WHERE id = ?').bind(txId),
      ]);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: `🗑️ Đã xóa giao dịch <code>#${txId}</code> khỏi sổ.`,
        parse_mode: 'HTML',
      });
      return;
    }

    const boxMatch = data.match(/^box:(inbox|spam)(?::(\d+))?$/);
    if (boxMatch) {
      const msg = await buildInboundBoxMessage(
        env.DB,
        boxMatch[1] === 'spam' ? 'spam' : 'inbox',
        Number(boxMatch[2] || 1),
      );
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    const evReparseMatch = data.match(/^ev:reparse:(\d+)$/);
    if (evReparseMatch) {
      const evId = Number(evReparseMatch[1]);
      try {
        const out = await reparseInboundEventWithAi({ db: env.DB, env, eventId: evId });
        await sendTelegramMessage(
          token,
          chatId,
          out.ok && out.transaction
            ? `✅ AI đã ghi sổ tin <code>#${evId}</code> → GD <code>#${out.transaction.id}</code> (${formatVND(out.transaction.amount)})`
            : `ℹ️ Tin <code>#${evId}</code>: ${escapeHtml(out.message)}`,
        );
      } catch (err) {
        await sendTelegramMessage(
          token,
          chatId,
          `⚠️ Lỗi phân tích tin <code>#${evId}</code>: ${escapeHtml(err instanceof Error ? err.message : 'Lỗi')}`,
        );
      }
      return;
    }

    const evDelMatch = data.match(/^ev:del:(\d+)$/);
    if (evDelMatch) {
      const evId = Number(evDelMatch[1]);
      await deleteInboundEvent(env.DB, evId);
      await sendTelegramMessage(token, chatId, `🗑️ Đã xóa tin đến <code>#${evId}</code>.`);
      return;
    }

    const plCancelMatch = data.match(/^pl:cancel:(\d+)$/);
    if (plCancelMatch) {
      await cancelPaymentLink(env.DB, Number(plCancelMatch[1]));
      await sendTelegramMessage(token, chatId, `❌ Đã hủy link thanh toán #${plCancelMatch[1]}.`);
      return;
    }

    const qrCancelMatch = data.match(/^qr:cancel:([A-Za-z0-9_-]+)$/);
    if (qrCancelMatch) {
      const code = qrCancelMatch[1];
      const sess = await env.DB
        .prepare("SELECT id, payment_link_id FROM telegram_qr_sessions WHERE order_code = ? AND status = 'pending' LIMIT 1")
        .bind(code)
        .first<{ id: number; payment_link_id: number | null }>();
      if (sess) {
        await env.DB
          .prepare("UPDATE telegram_qr_sessions SET status = 'cancelled' WHERE id = ?")
          .bind(sess.id)
          .run();
        if (sess.payment_link_id) {
          await cancelPaymentLink(env.DB, Number(sess.payment_link_id)).catch(() => {});
        }
      }
      await telegramApiCall(token, 'deleteMessage', { chat_id: chatId, message_id: msgId }).catch(() => {});
      await sendTelegramMessage(token, chatId, `❌ Đã hủy và xóa mã VietQR (<code>${escapeHtml(code)}</code>).`, {
        reply_markup: { inline_keyboard: [[{ text: '❌ Đóng', callback_data: 'ui:close' }]] },
      });
      return;
    }

    const hiddenModeMatch = data.match(/^cfg:hiddenmode:(same|parallel|only_hidden)$/);
    if (hiddenModeMatch) {
      const mode = hiddenModeMatch[1] as 'same' | 'parallel' | 'only_hidden';
      await updateSettings(env.DB, { telegram_hidden_mode: mode }, env);
      const msg = await buildQuickSettingsMessage(env.DB, env);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    const qrTtlMatch = data.match(/^cfg:qrttl:(\d+)$/);
    if (qrTtlMatch) {
      const ttl = Math.min(1440, Math.max(1, Number(qrTtlMatch[1]) || 10));
      await updateSettings(env.DB, { telegram_qr_ttl_minutes: ttl }, env);
      const msg = await buildQuickSettingsMessage(env.DB, env);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    if (data === 'cfg:ai:toggle') {
      await updateSettings(env.DB, { ai_fallback_enabled: !settings.ai_fallback_enabled }, env);
      const msg = await buildQuickSettingsMessage(env.DB, env);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    const srchMatch = data.match(/^srch:(\d+):(.+)$/);
    if (srchMatch) {
      const msg = await buildSearchTxMessage(env.DB, srchMatch[2], Number(srchMatch[1]));
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    if (data === 'cfg:addbank') {
      const sent = await sendTelegramMessage(
        token,
        chatId,
        [
          '🏦 <b>Nhập thông tin tài khoản mới theo mẫu:</b>',
          '<code>MãNH | Số tài khoản | Tên chủ TK</code>',
          '(VD: <code>VCB | 1012345678 | NGUYEN VAN A</code>)',
          '• Gõ /empty để bỏ qua tên chủ TK (hoặc <code>MãNH | STK</code>)',
          '• Gõ /cancel để hủy',
        ].join('\n'),
        { reply_markup: QUICK_REPLY_KEYBOARD },
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'add_bank',
        prompt_msg_id: sent.message_id,
        source_msg_id: msgId,
        created_at: Date.now(),
      });
      return;
    }

    if (data === 'cfg:members') {
      const msg = await buildGroupMembersMessage(env.DB, token, chatId, chatType, settings);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    if (data === 'cfg:lookupuser') {
      const sent = await sendTelegramMessage(
        token,
        chatId,
        [
          '🔍 <b>Nhập Telegram User ID cần tra cứu</b> (VD: <code>123456789</code>):',
          '• Hoặc reply tin nhắn của thành viên đó với lệnh <code>/user</code>',
          '• Gõ /cancel để hủy',
        ].join('\n'),
        { reply_markup: QUICK_REPLY_KEYBOARD },
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'lookup_user',
        prompt_msg_id: sent.message_id,
        source_msg_id: msgId,
        created_at: Date.now(),
      });
      return;
    }

    const grantUserMatch = data.match(/^cfg:grantuser:(-?\d+)$/);
    if (grantUserMatch) {
      const targetId = grantUserMatch[1];
      const nextAllowed = Array.from(new Set([...(settings.telegram_allowed_users || []), targetId]));
      await updateSettings(env.DB, { telegram_allowed_users: nextAllowed }, env);
      const updatedSettings = await getSettings(env.DB, env);
      const msg = await buildUserLookupMessage(token, chatId, targetId, updatedSettings);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    const revokeUserMatch = data.match(/^cfg:revokeuser:(-?\d+)$/);
    if (revokeUserMatch) {
      const targetId = revokeUserMatch[1];
      const nextAllowed = (settings.telegram_allowed_users || []).filter((id) => id !== targetId);
      await updateSettings(env.DB, { telegram_allowed_users: nextAllowed }, env);
      const updatedSettings = await getSettings(env.DB, env);
      const msg = await buildUserLookupMessage(token, chatId, targetId, updatedSettings);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }

    if (data === 'cfg:adduser') {
      const sent = await sendTelegramMessage(
        token,
        chatId,
        [
          '👤 <b>Nhập Telegram User ID muốn cấp quyền điều khiển Bot</b> (gõ /id để xem ID):',
          '• Gõ /cancel để hủy',
        ].join('\n'),
        { reply_markup: QUICK_REPLY_KEYBOARD },
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'add_user',
        prompt_msg_id: sent.message_id,
        source_msg_id: msgId,
        created_at: Date.now(),
      });
      return;
    }

    const cfgBankMatch = data.match(/^cfg:bank:(\d+)$/);
    if (cfgBankMatch) {
      await env.DB.batch([
        env.DB.prepare('UPDATE bank_accounts SET is_default = 0'),
        env.DB.prepare('UPDATE bank_accounts SET is_default = 1 WHERE id = ?').bind(Number(cfgBankMatch[1])),
      ]);
      const msg = await buildQuickSettingsMessage(env.DB, env);
      await telegramApiCall(token, 'editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: msg.text,
        parse_mode: 'HTML',
        reply_markup: msg.reply_markup,
      });
      return;
    }
    return;
  }

  // 2. Handle Regular Messages & Commands
  const message = update.message as
    | {
        message_id?: number;
        text?: string;
        caption?: string;
        from?: TelegramUserInfo;
        chat?: { id?: number; type?: string };
        reply_to_message?: { text?: string; from?: TelegramUserInfo };
        new_chat_members?: TelegramUserInfo[];
        left_chat_member?: TelegramUserInfo;
        migrate_to_chat_id?: number;
        migrate_from_chat_id?: number;
      }
    | undefined;

  if (!message?.chat?.id) return;
  const chatId = String(message.chat.id);
  const chatType = message.chat.type || 'private';
  const fromId = String(message.from?.id ?? chatId);

  if (chatType === 'group' || chatType === 'supergroup') {
    await recordGroupMembersSeen(
      env.DB,
      chatId,
      [message.from, message.reply_to_message?.from, ...(message.new_chat_members || [])],
      message.left_chat_member?.id ? String(message.left_chat_member.id) : undefined,
    );
  }

  if (message.migrate_to_chat_id) {
    const newChatId = String(message.migrate_to_chat_id);
    const existingIds = parseTelegramChatIds(settings.telegram_chat_id);
    if (existingIds.includes(chatId)) {
      const nextIds = Array.from(new Set(existingIds.map((id) => (id === chatId ? newChatId : id))));
      await updateSettings(env.DB, { telegram_chat_id: nextIds.join(', ') }, env);
      await sendTelegramMessage(
        token,
        newChatId,
        `🔄 Nhóm vừa nâng cấp lên Supergroup — đã tự động cập nhật Chat ID từ <code>${escapeHtml(chatId)}</code> sang <code>${escapeHtml(newChatId)}</code>.`,
      );
    }
    return;
  }

  const rawText = (message.text || message.caption || '').trim();
  if (!rawText) return;

  const cmd = rawText.split(/\s+/)[0].toLowerCase().replace(/@[a-z0-9_]+$/i, '');

  if (cmd === '/id') {
    const repliedUser = message.reply_to_message?.from;
    const lines = [
      `🆔 User ID của bạn: <code>${escapeHtml(fromId)}</code>`,
      repliedUser?.id
        ? `👤 User ID của <b>${escapeHtml(formatTelegramUserName(repliedUser))}</b>: <code>${escapeHtml(String(repliedUser.id))}</code>`
        : null,
      `💬 Chat ID hiện tại: <code>${escapeHtml(chatId)}</code>`,
    ].filter(Boolean);
    await sendTelegramMessage(token, chatId, lines.join('\n'));
    return;
  }

  if (!isAuthorizedTelegramActor(settings, fromId, chatId)) {
    if (message.chat.type === 'private' || rawText.startsWith('/')) {
      await sendTelegramMessage(
        token,
        chatId,
        `⛔ Bạn chưa được cấp quyền điều khiển bot.\nGửi ID <code>${escapeHtml(fromId)}</code> cho quản trị viên để thêm vào danh sách điều khiển.`,
      );
    }
    return;
  }

  const QUICK_MENU_LABELS = new Set([
    '➕ Ghi thu / chi',
    '📒 Vay / Nợ',
    '📊 Báo cáo hôm nay',
    '📅 Báo cáo tháng',
    '🧾 GD gần nhất',
    '🏷️ Lọc theo thẻ',
    '📱 Tạo VietQR',
    '📥 Hộp thư & Spam',
    '📤 Xuất CSV',
    '📤 Xuất Excel',
    '⚙️ Cài đặt',
    '🔍 Tìm giao dịch',
    '❓ Hướng dẫn',
  ]);

  const pending = await getPendingAction(env.DB, chatId, fromId);
  const replyText = message.reply_to_message?.text || '';

  if (cmd === '/cancel' || cmd === '/huy') {
    await clearPendingAction(env.DB, chatId, fromId, token, pending?.prompt_msg_id);
    if (message.message_id) {
      await telegramApiCall(token, 'deleteMessage', {
        chat_id: chatId,
        message_id: message.message_id,
      }).catch(() => {});
    }
    return;
  }

  const isQuickMenuTap = QUICK_MENU_LABELS.has(rawText);
  if (isQuickMenuTap && message.message_id) {
    await telegramApiCall(token, 'deleteMessage', {
      chat_id: chatId,
      message_id: message.message_id,
    }).catch(() => {});
  }

  // If user invokes another command or taps a quick menu button, clear stale pending state first
  if (pending && (rawText.startsWith('/') && cmd !== '/empty' || isQuickMenuTap)) {
    await clearPendingAction(env.DB, chatId, fromId, token, pending.prompt_msg_id);
  } else {
    const isEmptyCmd = cmd === '/empty';
    const editTxId =
      pending?.action === 'edit_tx' && pending.tx_id
        ? pending.tx_id
        : replyText.match(/Nhập nội dung mới cho GD #(\d+)/i)?.[1]
          ? Number(replyText.match(/Nhập nội dung mới cho GD #(\d+)/i)![1])
          : null;

    if (editTxId && (!rawText.startsWith('/') || isEmptyCmd)) {
      const patch: Record<string, unknown> = {};
      if (isEmptyCmd) {
        patch.description = null;
      } else {
        const parts = rawText.split('|').map((s) => s.trim());
        if (parts.length >= 2) {
          const amt = parseShorthandAmount(parts[0]);
          if (amt > 0) patch.amount = amt;
          patch.description = parts[1] === '/empty' ? null : parts[1];
        } else {
          patch.description = rawText;
        }
      }
      await clearPendingAction(env.DB, chatId, fromId, token, pending?.prompt_msg_id);
      try {
        const updated = await updateTransaction(env.DB, editTxId, patch);
        if (!updated) {
          await sendTelegramMessage(token, chatId, `Không tìm thấy giao dịch <code>#${editTxId}</code>.`);
          return;
        }
        const allTags = await listTransactionTags(env.DB);
        if (pending?.source_msg_id) {
          await telegramApiCall(token, 'editMessageText', {
            chat_id: chatId,
            message_id: pending.source_msg_id,
            text: formatTransactionAlertHtml(updated.transaction),
            parse_mode: 'HTML',
            reply_markup: buildTransactionInlineKeyboard(updated.transaction, allTags),
          }).catch(() => {});
          await sendTelegramMessage(token, chatId, `✅ Đã cập nhật nội dung GD <code>#${editTxId}</code>.`);
        } else {
          await sendTelegramMessage(
            token,
            chatId,
            `✅ <b>Đã cập nhật GD #${editTxId}</b>\n\n${formatTransactionAlertHtml(updated.transaction)}`,
            { reply_markup: buildTransactionInlineKeyboard(updated.transaction, allTags) },
          );
        }
      } catch (err) {
        await sendTelegramMessage(
          token,
          chatId,
          `⚠️ ${escapeHtml(err instanceof Error ? err.message : 'Không sửa được giao dịch')}`,
        );
      }
      return;
    }

    const addTagTxId =
      pending?.action === 'add_tag' && pending.tx_id
        ? pending.tx_id
        : replyText.match(/Nhập tên thẻ mới để tạo & gắn cho GD #(\d+)/i)?.[1]
          ? Number(replyText.match(/Nhập tên thẻ mới để tạo & gắn cho GD #(\d+)/i)![1])
          : null;

    if (addTagTxId && !rawText.startsWith('/')) {
      await clearPendingAction(env.DB, chatId, fromId, token, pending?.prompt_msg_id);
      try {
        const tag = await createTransactionTag(env.DB, { name: rawText });
        const tx = await getTransactionDetail(env.DB, addTagTxId);
        if (tx) {
          const nextIds = Array.from(new Set([...(tx.tags || []).map((t) => t.id), tag.id]));
          tx.tags = await setTransactionTags(env.DB, addTagTxId, nextIds);
          const allTags = await listTransactionTags(env.DB);
          if (pending?.source_msg_id) {
            await telegramApiCall(token, 'editMessageText', {
              chat_id: chatId,
              message_id: pending.source_msg_id,
              text: formatTransactionAlertHtml(tx),
              parse_mode: 'HTML',
              reply_markup: buildTransactionInlineKeyboard(tx, allTags),
            }).catch(() => {});
            await sendTelegramMessage(
              token,
              chatId,
              `🏷️ Đã tạo & gắn thẻ <b>${escapeHtml(tag.name)}</b> cho GD <code>#${addTagTxId}</code>.`,
            );
          } else {
            await sendTelegramMessage(
              token,
              chatId,
              `🏷️ <b>Đã tạo & gắn thẻ "${escapeHtml(tag.name)}" cho GD #${addTagTxId}</b>\n\n${formatTransactionAlertHtml(tx)}`,
              { reply_markup: buildTransactionInlineKeyboard(tx, allTags) },
            );
          }
        }
      } catch (err) {
        await sendTelegramMessage(
          token,
          chatId,
          `⚠️ ${escapeHtml(err instanceof Error ? err.message : 'Không tạo được thẻ')}`,
        );
      }
      return;
    }

    const isAddBank =
      pending?.action === 'add_bank' || /Nhập thông tin tài khoản mới theo mẫu/i.test(replyText);
    if (isAddBank && !rawText.startsWith('/')) {
      const parts = rawText.split('|').map((s) => s.trim());
      if (parts.length < 2 || !parts[0] || !parts[1]) {
        await sendTelegramMessage(
          token,
          chatId,
          '⚠️ Sai định dạng. Nhập: <code>VCB | 1012345678 | NGUYEN VAN A</code> (hoặc gõ /cancel để hủy).',
        );
        return;
      }
      const bank = findBank(parts[0]);
      if (!bank) {
        await sendTelegramMessage(
          token,
          chatId,
          `⚠️ Không tìm thấy mã ngân hàng "${escapeHtml(parts[0])}" (VD: VCB, TCB, MB, ACB, VPB, TPB, BIDV, CAKE...). Gõ /cancel để hủy.`,
        );
        return;
      }
      await clearPendingAction(env.DB, chatId, fromId, token, pending?.prompt_msg_id);
      const accNum = parts[1].replace(/\s+/g, '');
      const rawHolder = parts[2] || '';
      const holder = !rawHolder || rawHolder === '/empty' ? 'CHU TAI KHOAN' : rawHolder.toUpperCase();
      const existingBanks = await listBankAccounts(env.DB);
      const isDef = existingBanks.length === 0 ? 1 : 0;
      await env.DB
        .prepare(
          'INSERT INTO bank_accounts (bank_code, bank_bin, bank_name, account_number, account_holder, default_prefix, is_default) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(bank.code, bank.bin, bank.shortName, accNum, holder, 'DH', isDef)
        .run();
      const msg = await buildQuickSettingsMessage(env.DB, env);
      await sendMenuAndReplaceOld(
        env.DB,
        token,
        chatId,
        'settings',
        `✅ Đã thêm tài khoản <b>${escapeHtml(bank.shortName)}</b> (${escapeHtml(accNum)})!\n\n${msg.text}`,
        { reply_markup: msg.reply_markup },
      );
      return;
    }

    if (pending?.action === 'lookup_user' && !rawText.startsWith('/')) {
      const targetId = rawText.trim();
      if (!/^-?\d{4,20}$/.test(targetId)) {
        await sendTelegramMessage(
          token,
          chatId,
          '⚠️ User ID không hợp lệ (phải là dãy số, VD: <code>123456789</code>). Gõ /cancel để hủy.',
          { reply_markup: QUICK_REPLY_KEYBOARD },
        );
        return;
      }
      await clearPendingAction(env.DB, chatId, fromId, token, pending.prompt_msg_id);
      const msg = await buildUserLookupMessage(token, chatId, targetId, settings);
      await sendMenuAndReplaceOld(env.DB, token, chatId, 'members', msg.text, { reply_markup: msg.reply_markup });
      return;
    }

    const isAddUser =
      pending?.action === 'add_user' || /Nhập Telegram User ID muốn cấp quyền điều khiển Bot/i.test(replyText);
    if (isAddUser && !rawText.startsWith('/')) {
      const newId = rawText.trim();
      if (!/^-?\d{4,20}$/.test(newId)) {
        await sendTelegramMessage(
          token,
          chatId,
          '⚠️ User ID không hợp lệ (phải là dãy số, VD: 123456789). Gõ /cancel để hủy.',
        );
        return;
      }
      await clearPendingAction(env.DB, chatId, fromId, token, pending?.prompt_msg_id);
      const nextAllowed = Array.from(new Set([...(settings.telegram_allowed_users || []), newId]));
      await updateSettings(env.DB, { telegram_allowed_users: nextAllowed }, env);
      const msg = await buildQuickSettingsMessage(env.DB, env);
      await sendMenuAndReplaceOld(
        env.DB,
        token,
        chatId,
        'settings',
        `✅ Đã cấp quyền điều khiển Bot cho User ID <code>${escapeHtml(newId)}</code>!\n\n${msg.text}`,
        { reply_markup: msg.reply_markup },
      );
      return;
    }

    if (pending?.action === 'create_qr' && (!rawText.startsWith('/') || isEmptyCmd)) {
      await clearPendingAction(env.DB, chatId, fromId, token, pending.prompt_msg_id);
      await sendTelegramVietQr(env, settings, token, chatId, isEmptyCmd ? '' : rawText);
      return;
    }

    if (pending?.action === 'search_tx' && !rawText.startsWith('/')) {
      await clearPendingAction(env.DB, chatId, fromId, token, pending.prompt_msg_id);
      const msg = await buildSearchTxMessage(env.DB, rawText, 1);
      await sendMenuAndReplaceOld(env.DB, token, chatId, 'search', msg.text, { reply_markup: msg.reply_markup });
      return;
    }

    if (pending?.action === 'create_tag' && !rawText.startsWith('/')) {
      await clearPendingAction(env.DB, chatId, fromId, token, pending.prompt_msg_id);
      try {
        const tag = await createTransactionTag(env.DB, { name: rawText });
        await sendTelegramMessage(token, chatId, `🏷️ Đã tạo thẻ: <b>${escapeHtml(tag.name)}</b>`);
      } catch (err) {
        await sendTelegramMessage(
          token,
          chatId,
          `⚠️ ${escapeHtml(err instanceof Error ? err.message : 'Không tạo được thẻ')}`,
        );
      }
      return;
    }

    if (pending?.action === 'create_debt' && !rawText.startsWith('/')) {
      const parts = rawText.split('|').map((x) => x.trim()).filter(Boolean);
      if (parts.length < 3) {
        await sendTelegramMessage(
          token,
          chatId,
          '⚠️ Nhập đúng mẫu: <code>cho_vay | Tên người | Số tiền | Nội dung</code> (gõ /cancel để hủy).',
        );
        return;
      }
      const firstLower = parts[0].toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const hasDir = firstLower.includes('cho') || firstLower.includes('lend') || firstLower.includes('di') || firstLower.includes('vay') || firstLower.includes('borrow');
      const dir = firstLower.includes('di') || firstLower.includes('borrow') ? 'borrow' : 'lend';
      const counterparty = hasDir ? parts[1] : parts[0];
      const amountRaw = hasDir ? parts[2] : parts[1];
      const title = (hasDir ? parts[3] : parts[2]) || `Khoản ${dir === 'lend' ? 'cho vay' : 'đi vay'}`;
      const amount = parseShorthandAmount(amountRaw);
      if (!counterparty || amount <= 0) {
        await sendTelegramMessage(token, chatId, '⚠️ Tên đối tác hoặc số tiền không hợp lệ. Gõ /cancel để hủy.');
        return;
      }
      await clearPendingAction(env.DB, chatId, fromId, token, pending.prompt_msg_id);
      const created = await createDebt(env.DB, {
        direction: dir,
        counterparty_name: counterparty,
        title,
        principal_amount: amount,
        create_transaction: false,
      });
      const detail = await buildDebtDetailMessage(env.DB, created.id);
      if (detail) await sendTelegramMessage(token, chatId, detail.text, { reply_markup: detail.reply_markup });
      return;
    }

    if (pending?.action === 'create_tx' && !rawText.startsWith('/')) {
      const parts = rawText.split('|').map((x) => x.trim());
      let amount = parseShorthandAmount(parts[0] || '');
      let description = parts.slice(1).join(' | ').trim();
      if (amount <= 0 && parts.length === 1) {
        const quick = parseQuickNaturalExpense(rawText);
        if (quick) {
          amount = quick.amount;
          description = quick.description || '';
        }
      }
      if (amount <= 0) {
        await sendTelegramMessage(token, chatId, '⚠️ Số tiền không hợp lệ (VD: <code>150k | Ăn trưa</code>). Gõ /cancel để hủy.');
        return;
      }
      const created = await createManualTransaction(env.DB, {
        transaction_type: pending.tx_type === 'credit' ? 'credit' : 'debit',
        amount,
        bank_code: pending.bank_code || 'CASH',
        bank_name: pending.bank_name,
        account_number: pending.account_number ?? null,
        description: description || (pending.tx_type === 'credit' ? 'Thu tiền thủ công' : 'Chi tiền thủ công'),
        sender_name: message.from?.first_name || message.from?.username || null,
      });
      await clearPendingAction(env.DB, chatId, fromId, token, pending.prompt_msg_id);
      const detail = await buildTxDetailMessage(env.DB, created.id);
      if (detail) {
        await sendTelegramMessage(token, chatId, detail.text, { reply_markup: detail.reply_markup });
      }
      return;
    }

    if (pending?.action === 'pay_debt' && pending.debt_id && !rawText.startsWith('/')) {
      const parts = rawText.split('|').map((x) => x.trim());
      const amount = parseShorthandAmount(parts[0] || '');
      const note = parts[1] || 'Thanh toán qua Telegram';
      if (amount <= 0) {
        await sendTelegramMessage(token, chatId, '⚠️ Số tiền không hợp lệ (VD: 500k | CK VCB). Gõ /cancel để hủy.');
        return;
      }
      await clearPendingAction(env.DB, chatId, fromId, token, pending.prompt_msg_id);
      await addDebtPayment(env.DB, pending.debt_id, {
        amount,
        note,
        create_transaction: true,
      });
      const detail = await buildDebtDetailMessage(env.DB, pending.debt_id);
      if (detail) await sendTelegramMessage(token, chatId, detail.text, { reply_markup: detail.reply_markup });
      return;
    }

    if (pending?.action === 'view_tx' && !rawText.startsWith('/')) {
      const txId = Number(rawText.replace(/^#/, '').trim());
      if (!Number.isInteger(txId) || txId <= 0) {
        await sendTelegramMessage(token, chatId, '⚠️ ID giao dịch không hợp lệ (VD: 12). Gõ /cancel để hủy.');
        return;
      }
      await clearPendingAction(env.DB, chatId, fromId, token, pending.prompt_msg_id);
      const msg = await buildTxDetailMessage(env.DB, txId);
      if (!msg) {
        await sendTelegramMessage(token, chatId, `Không tìm thấy giao dịch <code>#${txId}</code>.`);
        return;
      }
      await sendTelegramMessage(token, chatId, msg.text, { reply_markup: msg.reply_markup });
      return;
    }

    if (pending?.action === 'edit_tx_cmd' && !rawText.startsWith('/')) {
      const match = rawText.match(/^#?(\d+)\s+(.+)$/);
      if (!match) {
        await sendTelegramMessage(
          token,
          chatId,
          '⚠️ Sai định dạng. Nhập: <code>ID số_tiền | nội_dung</code> (VD: 12 250k | Nội dung mới) hoặc gõ /cancel để hủy.',
        );
        return;
      }
      await clearPendingAction(env.DB, chatId, fromId, token, pending.prompt_msg_id);
      const txId = Number(match[1]);
      const bodyArg = match[2].trim();
      const parts = bodyArg.split('|').map((x) => x.trim());
      const patch: Record<string, unknown> = {};
      if (parts.length >= 2) {
        const amt = parseShorthandAmount(parts[0]);
        if (amt > 0) patch.amount = amt;
        if (parts[1]) patch.description = parts[1];
      } else {
        const amt = parseShorthandAmount(bodyArg);
        if (amt > 0) patch.amount = amt;
        else patch.description = bodyArg;
      }
      try {
        const updated = await updateTransaction(env.DB, txId, patch);
        if (!updated) {
          await sendTelegramMessage(token, chatId, `Không tìm thấy giao dịch <code>#${txId}</code>.`);
          return;
        }
        const msg = await buildTxDetailMessage(env.DB, txId);
        await sendTelegramMessage(
          token,
          chatId,
          `✅ Đã cập nhật GD <code>#${txId}</code>!\n\n${msg?.text || ''}`,
          msg ? { reply_markup: msg.reply_markup } : undefined,
        );
      } catch (err) {
        await sendTelegramMessage(
          token,
          chatId,
          `⚠️ ${escapeHtml(err instanceof Error ? err.message : 'Không sửa được giao dịch')}`,
        );
      }
      return;
    }
  }

    if (cmd === '/start' || cmd === '/menu' || cmd === '/help' || rawText === '❓ Hướng dẫn') {
    await sendTelegramMessage(token, chatId, buildMainMenuText(), {
      reply_markup: QUICK_REPLY_KEYBOARD,
    });
    if (origin) {
      await sendTelegramMessage(token, chatId, '🌐 <b>Truy cập nhanh giao diện Web quản trị:</b>', {
        reply_markup: {
          inline_keyboard: [
            [
              message.chat.type === 'private'
                ? { text: '🌐 Mở Web App quản trị', web_app: { url: origin } }
                : { text: '🌐 Mở trang quản trị Web', url: origin },
            ],
          ],
        },
      });
    }
    return;
  }

  if (cmd === '/ghinhanh' || cmd === '/ghitay' || rawText === '➕ Ghi thu / chi') {
    await sendTelegramMessage(token, chatId, '➕ <b>Ghi thu / chi thủ công</b>\nChọn loại giao dịch bạn muốn ghi:', {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '💸 Chi tiền (-)', callback_data: 'tx:new:debit' },
            { text: '💰 Thu tiền (+)', callback_data: 'tx:new:credit' },
          ],
          [{ text: '❌ Đóng', callback_data: 'ui:close' }],
        ],
      },
    });
    return;
  }

  if (cmd === '/no' || cmd === '/vayno' || rawText === '📒 Vay / Nợ') {
    const msg = await buildDebtListMessage(env.DB, 'active', origin);
    await sendTelegramMessage(token, chatId, msg.text, { reply_markup: msg.reply_markup });
    return;
  }

  if (cmd === '/homnay' || cmd === '/baocao' || rawText === '📊 Báo cáo hôm nay') {
    const msg = await buildReportMessage(env.DB, 'today');
    await sendMenuAndReplaceOld(env.DB, token, chatId, 'report', msg.text, { reply_markup: msg.reply_markup });
    return;
  }

  if (cmd === '/bieudo' || cmd === '/chart') {
    const arg = rawText.split(/\s+/)[1]?.toLowerCase() || '';
    const period: ReportChartPeriod = arg.includes('homnay') || arg === 'today' ? 'today' : arg.includes('7') ? '7d' : 'month';
    const mode: ReportChartMode = arg.includes('cot') || arg === 'bar' ? 'bar' : 'pie_debit_tag';
    const chart = await buildReportChartPayload(env.DB, period, mode);
    await sendTelegramPhoto(token, chatId, chart.png, chart.caption, {
      reply_markup: chart.reply_markup,
    });
    return;
  }

  if (cmd === '/thang' || rawText === '📅 Báo cáo tháng') {
    const msg = await buildReportMessage(env.DB, 'month');
    await sendMenuAndReplaceOld(env.DB, token, chatId, 'report', msg.text, { reply_markup: msg.reply_markup });
    return;
  }

  if (cmd === '/ganday' || rawText === '🧾 GD gần nhất') {
    const msg = await buildRecentTxMessage(env.DB, 'all', 1);
    await sendMenuAndReplaceOld(env.DB, token, chatId, 'txlist', msg.text, { reply_markup: msg.reply_markup });
    return;
  }

  if (cmd === '/gd') {
    const arg = rawText.slice(3).trim();
    if (!arg) {
      const sent = await sendTelegramMessage(
        token,
        chatId,
        ['🧾 <b>Nhập ID giao dịch cần xem</b> (VD: 12):', '• Gõ /cancel để hủy'].join('\n'),
        { reply_markup: QUICK_REPLY_KEYBOARD },
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'view_tx',
        prompt_msg_id: sent.message_id,
        created_at: Date.now(),
      });
      return;
    }
    const txId = Number(arg.replace(/^#/, ''));
    if (!Number.isInteger(txId) || txId <= 0) {
      await sendTelegramMessage(token, chatId, '⚠️ ID giao dịch không hợp lệ (VD: <code>/gd 12</code>).');
      return;
    }
    const msg = await buildTxDetailMessage(env.DB, txId);
    if (!msg) {
      await sendTelegramMessage(token, chatId, `Không tìm thấy giao dịch <code>#${txId}</code>.`);
      return;
    }
    await sendTelegramMessage(token, chatId, msg.text, { reply_markup: msg.reply_markup });
    return;
  }

  if (cmd === '/sua') {
    const rest = rawText.slice(4).trim();
    const match = rest.match(/^#?(\d+)\s+(.+)$/);
    if (!rest) {
      const sent = await sendTelegramMessage(
        token,
        chatId,
        [
          '✏️ <b>Nhập ID & nội dung sửa giao dịch</b> (<code>ID số_tiền | nội_dung</code>, VD: <code>12 250k | Nội dung mới</code>):',
          '• Gõ /cancel để hủy',
        ].join('\n'),
        { reply_markup: QUICK_REPLY_KEYBOARD },
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'edit_tx_cmd',
        prompt_msg_id: sent.message_id,
        created_at: Date.now(),
      });
      return;
    }
    if (!match) {
      await sendTelegramMessage(
        token,
        chatId,
        '⚠️ Sai cú pháp. Nhập: <code>/sua 12 250k | Nội dung mới</code>',
      );
      return;
    }
    const txId = Number(match[1]);
    const bodyArg = match[2].trim();
    const parts = bodyArg.split('|').map((s) => s.trim());
    const patch: Record<string, unknown> = {};
    if (parts.length >= 2) {
      const amt = parseShorthandAmount(parts[0]);
      if (amt > 0) patch.amount = amt;
      if (parts[1]) patch.description = parts[1];
    } else {
      const amt = parseShorthandAmount(bodyArg);
      if (amt > 0) patch.amount = amt;
      else patch.description = bodyArg;
    }
    try {
      const updated = await updateTransaction(env.DB, txId, patch);
      if (!updated) {
        await sendTelegramMessage(token, chatId, `Không tìm thấy giao dịch <code>#${txId}</code>.`);
        return;
      }
      const msg = await buildTxDetailMessage(env.DB, txId);
      await sendTelegramMessage(
        token,
        chatId,
        `✅ Đã cập nhật GD <code>#${txId}</code>!\n\n${msg?.text || ''}`,
        msg ? { reply_markup: msg.reply_markup } : undefined,
      );
    } catch (err) {
      await sendTelegramMessage(
        token,
        chatId,
        `⚠️ ${escapeHtml(err instanceof Error ? err.message : 'Không sửa được giao dịch')}`,
      );
    }
    return;
  }

  if (cmd === '/taothe') {
    const tagName = rawText.slice(7).trim();
    if (!tagName) {
      const sent = await sendTelegramMessage(
        token,
        chatId,
        ['🏷️ <b>Nhập tên thẻ mới cần tạo</b> (VD: Ăn uống):', '• Gõ /cancel để hủy'].join('\n'),
        { reply_markup: QUICK_REPLY_KEYBOARD },
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'create_tag',
        prompt_msg_id: sent.message_id,
        created_at: Date.now(),
      });
      return;
    }
    try {
      const tag = await createTransactionTag(env.DB, { name: tagName });
      await sendTelegramMessage(token, chatId, `🏷️ Đã tạo thẻ: <b>${escapeHtml(tag.name)}</b>`);
    } catch (err) {
      await sendTelegramMessage(
        token,
        chatId,
        `⚠️ ${escapeHtml(err instanceof Error ? err.message : 'Không tạo được thẻ')}`,
      );
    }
    return;
  }

  if (cmd === '/the' || rawText === '🏷️ Lọc theo thẻ') {
    const arg = rawText.startsWith('/the') ? rawText.slice(4).trim() : '';
    if (arg) {
      const tags = await listTransactionTags(env.DB);
      const matched = tags.find((t) => t.name.toLowerCase() === arg.toLowerCase());
      if (matched) {
        const msg = await buildTagFilteredTxMessage(env.DB, matched.id, 1);
        await sendTelegramMessage(token, chatId, msg.text, { reply_markup: msg.reply_markup });
        return;
      }
    }
    const msg = await buildTagsMenuMessage(env.DB, 1);
    await sendMenuAndReplaceOld(env.DB, token, chatId, 'tags', msg.text, { reply_markup: msg.reply_markup });
    return;
  }

  if (rawText === '🔍 Tìm giao dịch' || cmd === '/tim') {
    const q = cmd === '/tim' ? rawText.slice(4).trim() : '';
    if (!q) {
      const sent = await sendTelegramMessage(
        token,
        chatId,
        ['🔍 <b>Nhập từ khóa cần tìm giao dịch</b> (VD: Cafe hoặc DH1024):', '• Gõ /cancel để hủy'].join('\n'),
        { reply_markup: QUICK_REPLY_KEYBOARD },
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'search_tx',
        prompt_msg_id: sent.message_id,
        created_at: Date.now(),
      });
      return;
    }
    const msg = await buildSearchTxMessage(env.DB, q, 1);
    await sendMenuAndReplaceOld(env.DB, token, chatId, 'search', msg.text, { reply_markup: msg.reply_markup });
    return;
  }

  if (cmd === '/qr' || rawText === '📱 Tạo VietQR') {
    const arg = cmd === '/qr' ? rawText.slice(3).trim() : '';
    if (!arg) {
      const sent = await sendTelegramMessage(
        token,
        chatId,
        [
          '📱 <b>Nhập số tiền & nội dung tạo VietQR</b> (VD: <code>150k Thanh toan don DH101</code> hoặc <code>500000</code>):',
          '• Gõ /empty để tạo QR không cố định số tiền',
          '• Gõ /cancel để hủy',
        ].join('\n'),
        { reply_markup: QUICK_REPLY_KEYBOARD },
      );
      await setPendingAction(env.DB, chatId, fromId, token, {
        action: 'create_qr',
        prompt_msg_id: sent.message_id,
        created_at: Date.now(),
      });
      return;
    }
    await sendTelegramVietQr(env, settings, token, chatId, arg);
    return;
  }

  if (cmd === '/link') {
    const arg = rawText.slice(5).trim();
    if (!arg) {
      const links = await listPaymentLinks(env.DB, { limit: 6 });
      if (links.length === 0) {
        await sendTelegramMessage(
          token,
          chatId,
          '🔗 Chưa có link thanh toán nào.\nTạo nhanh bằng lệnh: <code>/link 250k Đơn hàng A</code>',
        );
        return;
      }
      const lines = ['🔗 <b>LINK THANH TOÁN GẦN ĐÂY</b>', ''];
      const cancelRows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (const lk of links) {
        const payUrl = origin ? `${origin}/#/pay/${lk.slug}` : `/#/pay/${lk.slug}`;
        lines.push(
          `• <b>${escapeHtml(lk.title)}</b> — ${formatVND(lk.expected_amount)} (${lk.status})\n  <code>${escapeHtml(lk.order_code)}</code> · ${escapeHtml(payUrl)}`,
        );
        if (lk.status === 'pending' && cancelRows.length < 3) {
          cancelRows.push([{ text: `❌ Hủy ${lk.order_code}`, callback_data: `pl:cancel:${lk.id}` }]);
        }
      }
      await sendTelegramMessage(token, chatId, lines.join('\n'), {
        reply_markup: { inline_keyboard: [...cancelRows, [{ text: '❌ Đóng', callback_data: 'ui:close' }]] },
      });
      return;
    }

    const tokens = arg.split(/\s+/);
    const amt = parseShorthandAmount(tokens[0]);
    if (amt <= 0) {
      await sendTelegramMessage(token, chatId, 'Cú pháp: <code>/link 250k Đơn hàng A</code>');
      return;
    }
    const title = tokens.slice(1).join(' ').trim() || `Thanh toán ${formatVND(amt)}`;
    try {
      const banks = await listBankAccounts(env.DB);
      const defaultBank = banks.find((b) => b.is_default) || banks[0];
      if (!defaultBank) {
        await sendTelegramMessage(token, chatId, '⚠️ Chưa có tài khoản ngân hàng mặc định để tạo link.');
        return;
      }
      const created = await createPaymentLink(env.DB, {
        title,
        expected_amount: amt,
        bank_code: defaultBank.bank_code,
        account_number: defaultBank.account_number,
        account_holder: defaultBank.account_holder,
      });
      const payUrl = origin ? `${origin}/#/pay/${created.slug}` : `/#/pay/${created.slug}`;
      await sendTelegramMessage(
        token,
        chatId,
        [
          '✅ <b>Đã tạo Link thanh toán mới</b>',
          `🧾 Tiêu đề: ${escapeHtml(created.title)}`,
          `💰 Số tiền: <b>${formatVND(created.expected_amount)}</b>`,
          `📦 Mã đơn: <code>${escapeHtml(created.order_code)}</code>`,
          `🔗 Link: ${escapeHtml(payUrl)}`,
        ].join('\n'),
        {
          reply_markup: {
            inline_keyboard: [[{ text: `❌ Hủy ${created.order_code}`, callback_data: `pl:cancel:${created.id}` }, { text: '❌ Đóng', callback_data: 'ui:close' }]],
          },
        },
      );
    } catch (err) {
      await sendTelegramMessage(
        token,
        chatId,
        `⚠️ ${escapeHtml(err instanceof Error ? err.message : 'Không tạo được link thanh toán')}`,
      );
    }
    return;
  }

  if (cmd === '/hopthu' || cmd === '/spam' || rawText === '📥 Hộp thư & Spam') {
    const msg = await buildInboundBoxMessage(env.DB, cmd === '/spam' ? 'spam' : 'inbox', 1);
    await sendMenuAndReplaceOld(env.DB, token, chatId, 'box', msg.text, { reply_markup: msg.reply_markup });
    return;
  }

  if (cmd === '/xuat' || rawText === '📤 Xuất CSV' || rawText === '📤 Xuất Excel') {
    const arg = cmd === '/xuat' ? rawText.slice(5).trim().toLowerCase() : 'month';
    const initialPeriod: 'today' | '7d' | 'month' | 'all' =
      arg === 'homnay' || arg === 'today'
        ? 'today'
        : arg === '7d' || arg === '7ngay'
          ? '7d'
          : arg === 'all' || arg === 'tatca'
            ? 'all'
            : 'month';
    const menu = buildExportCsvMenu(initialPeriod, false);
    await sendMenuAndReplaceOld(env.DB, token, chatId, 'report', menu.text, {
      reply_markup: menu.reply_markup,
    });
    return;
  }

  if (cmd === '/members' || cmd === '/thanhvien' || cmd === '/user') {
    const arg = rawText.replace(/^\/(?:members|thanhvien|user)(?:@[a-z0-9_]+)?\s*/i, '').trim();
    const repliedUserId = message.reply_to_message?.from?.id ? String(message.reply_to_message.from.id) : '';
    const targetId = /^-?\d{4,20}$/.test(arg) ? arg : repliedUserId;
    if (targetId) {
      const msg = await buildUserLookupMessage(token, chatId, targetId, settings);
      await sendMenuAndReplaceOld(env.DB, token, chatId, 'members', msg.text, { reply_markup: msg.reply_markup });
      return;
    }
    const msg = await buildGroupMembersMessage(env.DB, token, chatId, chatType, settings);
    await sendMenuAndReplaceOld(env.DB, token, chatId, 'members', msg.text, { reply_markup: msg.reply_markup });
    return;
  }

  if (cmd === '/caidat' || rawText === '⚙️ Cài đặt') {
    const msg = await buildQuickSettingsMessage(env.DB, env);
    await sendMenuAndReplaceOld(env.DB, token, chatId, 'settings', msg.text, { reply_markup: msg.reply_markup });
    return;
  }

  if (rawText.startsWith('/')) {
    await sendTelegramMessage(
      token,
      chatId,
      'Lệnh không hợp lệ. Bấm /menu hoặc /help để xem danh sách lệnh.',
    );
    return;
  }

  // 3. Natural language / Forwarded bank notification -> Record Transaction
  const senderLabel = message.from?.first_name || message.from?.username || `TG#${fromId}`;
  const outcome = await createTransactionFromTelegramText({
    db: env.DB,
    env,
    settings,
    chatId,
    messageId: message.message_id || 0,
    senderLabel,
    text: rawText,
  });

  if (!outcome.tx) {
    if (message.chat.type === 'private') {
      await sendTelegramMessage(token, chatId, outcome.note || 'Không ghi nhận được giao dịch.');
    }
    return;
  }

  const tx = outcome.tx;
  const tags = await listTransactionTags(env.DB);
  await sendTelegramMessage(token, chatId, formatTransactionAlertHtml(tx), {
    reply_markup: buildTransactionInlineKeyboard(tx, tags),
  });
}

export async function setupTelegramBotWebhook(params: {
  db: D1Database;
  env: Env;
  origin: string;
}): Promise<{
  ok: boolean;
  webhook_url: string;
  description?: string;
  info?: TelegramWebhookStatusInfo | null;
}> {
  const { db, env, origin } = params;
  await ensureSchema(db);
  let settings = await getSettings(db, env);
  const token = settings.telegram_bot_token.trim();
  if (!token) {
    throw new Error('Vui lòng nhập và lưu Telegram Bot Token trước');
  }

  let secret = (settings.telegram_webhook_secret || '').trim();
  if (!secret) {
    secret = generateRandomSecret('tgwh_', 20).replace(/[^A-Za-z0-9_-]/g, '');
    settings = await updateSettings(db, { telegram_webhook_secret: secret }, env);
  }

  const webhookUrl = `${origin}/api/telegram/webhook`;
  const whRes = await telegramApiCall(token, 'setWebhook', {
    url: webhookUrl,
    secret_token: secret,
    allowed_updates: ['message', 'callback_query', 'my_chat_member'],
  });
  if (!whRes.ok) {
    return { ok: false, webhook_url: webhookUrl, description: whRes.description };
  }

  await Promise.all([
    telegramApiCall(token, 'setMyCommands', {
      commands: TELEGRAM_BOT_COMMANDS,
    }),
    telegramApiCall(token, 'setChatMenuButton', {
      menu_button: {
        type: 'web_app',
        text: 'Mở Web',
        web_app: { url: origin },
      },
    }),
  ]);

  const info = await getTelegramWebhookInfo(db, env);
  return { ok: true, webhook_url: webhookUrl, info };
}

export interface TelegramWebhookStatusInfo {
  url: string;
  pending_update_count: number;
  last_error_date?: number;
  last_error_message?: string;
  max_connections?: number;
}

export async function getTelegramWebhookInfo(
  db: D1Database,
  env: Env,
): Promise<TelegramWebhookStatusInfo | null> {
  await ensureSchema(db);
  const settings = await getSettings(db, env);
  const token = settings.telegram_bot_token.trim();
  if (!token) return null;
  const res = await telegramApiCall<TelegramWebhookStatusInfo>(token, 'getWebhookInfo', {});
  return res.ok && res.result ? res.result : null;
}

async function sendTelegramVietQr(
  env: Env,
  settings: AppSettings,
  token: string,
  chatId: string,
  arg: string,
): Promise<void> {
  const banks = await listBankAccounts(env.DB);
  const defaultBank = banks.find((b) => b.is_default) || banks[0];
  if (!defaultBank) {
    await sendTelegramMessage(
      token,
      chatId,
      '⚠️ Chưa có tài khoản ngân hàng nào. Vui lòng thêm ít nhất 1 tài khoản trong Cài đặt trên Web hoặc /caidat.',
    );
    return;
  }
  const cleanArg = arg === '/empty' ? '' : arg.trim();
  const tokens = cleanArg ? cleanArg.split(/\s+/) : [];
  const parsedAmt = tokens.length > 0 ? parseShorthandAmount(tokens[0]) : 0;
  const amount = parsedAmt > 0 ? parsedAmt : 0;
  const userNote = (parsedAmt > 0 ? tokens.slice(1).join(' ') : cleanArg).trim();
  const ttlMinutes = Math.min(1440, Math.max(1, settings.telegram_qr_ttl_minutes || 10));

  let paymentLinkId: number | null = null;
  let orderCode = `QR${Date.now().toString(36).toUpperCase().slice(-6)}`;
  if (amount > 0) {
    const link = await createPaymentLink(env.DB, {
      title: userNote || `VietQR Telegram ${formatVND(amount)}`,
      expected_amount: amount,
      bank_code: defaultBank.bank_code,
      account_number: defaultBank.account_number,
      account_holder: defaultBank.account_holder,
      expires_in_minutes: ttlMinutes,
    });
    paymentLinkId = link.id;
    orderCode = link.order_code;
  }

  const resolvedBank = findBank(defaultBank.bank_code);
  const resolvedBin = resolvedBank?.bin || defaultBank.bank_bin;
  const addInfo = userNote ? `${orderCode} ${userNote}`.slice(0, 60) : orderCode;
  const payload = generateVietQRPayload({
    bin: resolvedBin,
    accountNumber: defaultBank.account_number,
    amount: amount > 0 ? amount : undefined,
    addInfo,
  });
  // Use clean standard QR ('qronly', no center badge, 4-module quiet zone) identical to Web payment QR
  // so Telegram JPEG compression never breaks strict banking app scanners (CAKE, VCB, TCB, MB, etc.).
  const png = renderVietQrPng({
    payload,
    template: 'qronly',
    badge: 'none',
    bankCode: resolvedBank?.code || defaultBank.bank_code,
    bankShortName: resolvedBank?.shortName || defaultBank.bank_name,
    accountNumber: defaultBank.account_number,
    accountHolder: defaultBank.account_holder,
    amount: amount > 0 ? amount : undefined,
    addInfo,
  });
  const captionLines = [
    `📱 <b>MÃ VIETQR · ${escapeHtml(defaultBank.bank_name)}</b>`,
    `🏦 STK: <code>${escapeHtml(defaultBank.account_number)}</code> (${escapeHtml(defaultBank.account_holder)})`,
    amount > 0 ? `💰 Số tiền: <b>${formatVND(amount)}</b>` : '💰 Số tiền: <i>Khách tự nhập</i>',
    `📦 Mã đơn: <code>${escapeHtml(orderCode)}</code>`,
    `📝 Nội dung CK: <code>${escapeHtml(addInfo)}</code>`,
    `⏳ <i>Tự động xóa & báo khi nhận tiền hoặc hết hạn sau ${ttlMinutes} phút.</i>`,
  ].filter(Boolean);
  const sent = await sendTelegramPhoto(token, chatId, png, captionLines.join('\n'), {
    reply_markup: {
      inline_keyboard: [[{ text: '❌ Hủy QR này', callback_data: `qr:cancel:${orderCode}` }]],
    },
  });
  if (sent.ok && sent.message_id) {
    const nowMs = Date.now();
    const expiresIso = new Date(nowMs + ttlMinutes * 60_000).toISOString();
    await env.DB
      .prepare(
        `INSERT INTO telegram_qr_sessions (
          chat_id, message_id, payment_link_id, order_code, expected_amount, ttl_minutes, status, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .bind(
        chatId,
        sent.message_id,
        paymentLinkId,
        orderCode,
        amount,
        ttlMinutes,
        expiresIso,
        new Date(nowMs).toISOString(),
      )
      .run();
  }
}

export async function handlePaidTelegramQrSessions(
  db: D1Database,
  env: Env,
  tx: TransactionRecord,
  matchedLink: PaymentLinkRecord | null,
): Promise<number> {
  if (tx.transaction_type !== 'credit') return 0;
  await ensureSchema(db);
  const settings = await getSettings(db, env);
  const token = settings.telegram_bot_token.trim();
  if (!token) return 0;

  const { results } = await db
    .prepare("SELECT * FROM telegram_qr_sessions WHERE status = 'pending' ORDER BY id DESC LIMIT 50")
    .all<{
      id: number;
      chat_id: string;
      message_id: number;
      payment_link_id: number | null;
      order_code: string;
      expected_amount: number;
      ttl_minutes: number;
    }>();

  if (!results || results.length === 0) return 0;

  const txOrder = (tx.order_id || '').trim().toUpperCase();
  const txDesc = (tx.description || '').toUpperCase();
  let handled = 0;

  for (const sess of results) {
    const codeUpper = (sess.order_code || '').trim().toUpperCase();
    const matchedByLink = Boolean(matchedLink && sess.payment_link_id && sess.payment_link_id === matchedLink.id);
    const matchedByCode =
      Boolean(codeUpper) &&
      (txOrder === codeUpper || txDesc.includes(codeUpper)) &&
      (sess.expected_amount <= 0 || tx.amount >= sess.expected_amount);

    if (!matchedByLink && !matchedByCode) continue;

    const upd = await db
      .prepare("UPDATE telegram_qr_sessions SET status = 'paid' WHERE id = ? AND status = 'pending'")
      .bind(sess.id)
      .run();
    if (Number(upd.meta.changes || 0) === 0) continue;

    await telegramApiCall(token, 'deleteMessage', {
      chat_id: sess.chat_id,
      message_id: sess.message_id,
    }).catch(() => {});

    await sendTelegramMessage(
      token,
      sess.chat_id,
      [
        '✅ <b>THANH TOÁN VIETQR THÀNH CÔNG!</b>',
        `💰 Đã nhận: <b>+${formatVND(tx.amount)}</b> · ${escapeHtml(tx.bank_name)}`,
        `📦 Mã đơn: <code>${escapeHtml(sess.order_code)}</code>`,
        `🧾 Giao dịch: <code>#${tx.id}</code>`,
      ].join('\n'),
      { reply_markup: { inline_keyboard: [[{ text: '❌ Đóng', callback_data: 'ui:close' }]] } },
    ).catch(() => {});
    handled++;
  }
  return handled;
}

export async function expireDueTelegramQrSessions(db: D1Database, env: Env): Promise<number> {
  await ensureSchema(db);
  const settings = await getSettings(db, env);
  const token = settings.telegram_bot_token.trim();
  const nowIso = new Date().toISOString();

  const { results } = await db
    .prepare("SELECT * FROM telegram_qr_sessions WHERE status = 'pending' AND expires_at <= ? LIMIT 50")
    .bind(nowIso)
    .all<{
      id: number;
      chat_id: string;
      message_id: number;
      payment_link_id: number | null;
      order_code: string;
      ttl_minutes: number;
    }>();

  if (!results || results.length === 0) return 0;

  let expiredCount = 0;
  for (const sess of results) {
    const upd = await db
      .prepare("UPDATE telegram_qr_sessions SET status = 'expired' WHERE id = ? AND status = 'pending'")
      .bind(sess.id)
      .run();
    if (Number(upd.meta.changes || 0) === 0) continue;

    if (sess.payment_link_id) {
      await db
        .prepare("UPDATE payment_links SET status = 'expired' WHERE id = ? AND status = 'pending'")
        .bind(sess.payment_link_id)
        .run()
        .catch(() => {});
    }

    if (token) {
      await telegramApiCall(token, 'deleteMessage', {
        chat_id: sess.chat_id,
        message_id: sess.message_id,
      }).catch(() => {});

      await sendTelegramMessage(
        token,
        sess.chat_id,
        `⌛ Mã VietQR (<code>${escapeHtml(sess.order_code)}</code>) đã hết thời gian chờ (${sess.ttl_minutes} phút) và đã được tự động xóa.`,
        { reply_markup: { inline_keyboard: [[{ text: '❌ Đóng', callback_data: 'ui:close' }]] } },
      ).catch(() => {});
    }
    expiredCount++;
  }
  return expiredCount;
}
