import type { BankAccountRecord } from '../shared/types';
import { findBank } from '../shared/banks';
import { foldAccountAlias } from '../shared/vietqr';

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


const MONEY = /(?<![\p{L}\d.,*/-])([+-]?\s*(?:\d+(?:[.,]\d{1,2})?\s*(?:triệu|trieu|tr|k|nghìn|nghin|ngàn)|(?:\d{1,3}(?:[.,]\d{3})+|\d{4,13})\s*(?:đ|₫|d|vnd|vnđ)?))(?![\p{L}\d.,/])/iu;

export function parseMoney(raw: string) {
  const m = raw.trim().match(/^([+-]?)\s*(\d+(?:[.,]\d+)*)\s*(triệu|trieu|tr|k|nghìn|nghin|ngàn|đ|₫|d|vnd|vnđ)?$/i);
  if (!m) return 0;
  const unit = foldForAccountMatch(m[3] || '');
  const scale = unit.startsWith('tr') ? 1_000_000 : /^(k|nghin|ngan)$/.test(unit) ? 1000 : 1;
  if (scale === 1 && !/^(\d+|\d{1,3}(?:[.,]\d{3})+)$/.test(m[2])) return 0;
  const amount = Math.round(Number(scale === 1 ? m[2].replace(/[.,]/g, '') : m[2].replace(',', '.')) * scale);
  return amount > 0 && amount <= 1e12 ? amount : 0;
}

type Account = Pick<BankAccountRecord, 'bank_code' | 'account_number' | 'aliases'>;
export function parseQuickNaturalExpense(text: string, nowMs = Date.now(), accounts: Account[] = []) {
  const clean = text.trim().replace(/\s+/g, ' ');
  if (clean.length > 300) return null;
  const masked = clean.replace(/(?:\b(?:stk|tk)\s*|\*)\d{3,20}\b/gi, m => ' '.repeat(m.length))
    .replace(/\b\d{5,20}\b/g, digits => accounts.some(a => a.account_number === digits) ? ' '.repeat(digits.length) : digits);
  const match = masked.match(MONEY);
  if (match?.index == null || MONEY.test(masked.slice(match.index + match[0].length))) return null;
  const token = match[1].trim();
  const amount = parseMoney(token);
  if (!amount) return null;
  const description = (clean.slice(0, match.index) + ' ' + clean.slice(match.index + match[0].length)).trim() || clean;
  const folded = foldForAccountMatch(description);
  const credit = !token.startsWith('-') && !/^chi\b/.test(folded) &&
    (token.startsWith('+') || /(?:^|\s)(thu|nhận|nhan|lương|luong|cọc|coc|hoàn|nạp|bán|khách chuyển|khach chuyen)(?=\s|$)/i.test(description));
  const bankHints = folded.match(new RegExp(QUICK_BANK_TOKEN_RE, 'gi')) || [];
  const bank = findBank(bankHints[0]);
  if (bankHints.some(hint => !bank || findBank(hint)?.code !== bank.code)) return null;
  const digits = folded.match(/(?:\b(?:stk|tk)\s*|\*)(\d{3,20})\b/)?.[1];
  const words = folded.split(/[^a-z0-9]+/).filter(Boolean);
  // Only whole words match. Never use a default to break a tie across banks.
  const hints = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    let key = '';
    for (let j = i; j < words.length && key.length < 60; j++) {
      key += words[j];
      hints.add(key);
    }
  }
  const aliases = accounts.filter(a => a.aliases?.some(alias => hints.has(foldAccountAlias(alias))) ||
    words.includes(a.account_number.toLowerCase()));
  const cash = /\b(tien mat|cash)\b/.test(folded);
  const matches = cash ? [] : (aliases.length ? aliases : accounts).filter(a =>
    (!bank || a.bank_code === bank.code) && (!digits || a.account_number.endsWith(digits)));
  const hasHint = !cash && !!(aliases.length || digits || bank);
  if (hasHint && matches.length !== 1) return null;
  const matched = hasHint ? matches[0] : null;
  const date = extractNaturalVnDateTime(clean, nowMs);
  if (date && new Date(Date.parse(date) + 7 * 3600000).toISOString().slice(0, 10) !== date.slice(0, 10)) return null;
  return {
    amount, description,
    bank_code: matched?.bank_code || 'CASH',
    account_number: matched?.account_number || null,
    transaction_type: credit ? 'credit' : 'debit',
    transaction_date: new Date(date || nowMs).toISOString(),
  };
}
