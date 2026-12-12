import type {
  BankAccountRecord,
  CreditCardInstallmentRecord,
  CreditCardSummary,
  TransactionRecord,
} from './types';
import { formatVND, matchSavedBankAccount, normalizeAccountNumber } from './vietqr';

function clampDayOfMonth(year: number, monthIndex0: number, day: number): Date {
  const safeDay = Math.max(1, Math.min(31, Math.trunc(day)));
  const lastDay = new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, monthIndex0, Math.min(safeDay, lastDay), 0, 0, 0, 0));
}

function addUtcMonths(year: number, monthIndex0: number, delta: number): { year: number; month: number } {
  const total = year * 12 + monthIndex0 + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12;
  return { year: nextYear, month: nextMonth };
}

function formatIsoDateUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export interface StatementCycleWindow {
  prevCycleStart: Date;
  lastStatementDate: Date;
  currentCycleStart: Date;
  nextStatementDate: Date;
  nextDueDate: Date;
  daysUntilDue: number;
  cycleKey: string;
}

/**
 * Computes statement cycle dates in UTC+7 (Vietnam timezone) so day boundaries
 * align with Vietnamese bank billing cycles.
 */
export function resolveStatementCycleDates(
  statementDay: number,
  paymentDueDay: number | null | undefined,
  now: Date = new Date(),
): StatementCycleWindow {
  const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
  const vnNow = new Date(now.getTime() + VN_OFFSET_MS);
  const vnYear = vnNow.getUTCFullYear();
  const vnMonth = vnNow.getUTCMonth();
  const vnDay = vnNow.getUTCDate();

  const stmtDay = Math.max(1, Math.min(31, Math.trunc(statementDay || 25)));
  const dueDay = paymentDueDay ? Math.max(1, Math.min(31, Math.trunc(paymentDueDay))) : null;

  const thisMonthStmt = clampDayOfMonth(vnYear, vnMonth, stmtDay);
  const todayUtc = new Date(Date.UTC(vnYear, vnMonth, vnDay, 0, 0, 0, 0));

  let lastStatementDate: Date;
  let nextStatementDate: Date;
  let prevCycleStart: Date;

  if (todayUtc.getTime() >= thisMonthStmt.getTime()) {
    lastStatementDate = thisMonthStmt;
    const prevM = addUtcMonths(vnYear, vnMonth, -1);
    const prevStmt = clampDayOfMonth(prevM.year, prevM.month, stmtDay);
    prevCycleStart = new Date(prevStmt.getTime() + 86_400_000);
    const nextM = addUtcMonths(vnYear, vnMonth, 1);
    nextStatementDate = clampDayOfMonth(nextM.year, nextM.month, stmtDay);
  } else {
    const prevM = addUtcMonths(vnYear, vnMonth, -1);
    lastStatementDate = clampDayOfMonth(prevM.year, prevM.month, stmtDay);
    const prev2M = addUtcMonths(vnYear, vnMonth, -2);
    const prev2Stmt = clampDayOfMonth(prev2M.year, prev2M.month, stmtDay);
    prevCycleStart = new Date(prev2Stmt.getTime() + 86_400_000);
    nextStatementDate = thisMonthStmt;
  }

  const currentCycleStart = new Date(lastStatementDate.getTime() + 86_400_000);

  let nextDueDate: Date;
  if (dueDay !== null) {
    const stmtM = lastStatementDate.getUTCMonth();
    const stmtY = lastStatementDate.getUTCFullYear();
    const sameMonthDue = clampDayOfMonth(stmtY, stmtM, dueDay);
    if (sameMonthDue.getTime() > lastStatementDate.getTime()) {
      nextDueDate = sameMonthDue;
    } else {
      const nextM = addUtcMonths(stmtY, stmtM, 1);
      nextDueDate = clampDayOfMonth(nextM.year, nextM.month, dueDay);
    }
    if (nextDueDate.getTime() < todayUtc.getTime()) {
      const afterNextM = addUtcMonths(nextDueDate.getUTCFullYear(), nextDueDate.getUTCMonth(), 1);
      nextDueDate = clampDayOfMonth(afterNextM.year, afterNextM.month, dueDay);
    }
  } else {
    nextDueDate = new Date(lastStatementDate.getTime() + 15 * 86_400_000);
  }

  const daysUntilDue = Math.round((nextDueDate.getTime() - todayUtc.getTime()) / 86_400_000);
  const cycleKey = formatIsoDateUtc(lastStatementDate).slice(0, 7);

  return {
    prevCycleStart,
    lastStatementDate,
    currentCycleStart,
    nextStatementDate,
    nextDueDate,
    daysUntilDue,
    cycleKey,
  };
}

function toVnDayStartTimestamp(isoDate: string): number | null {
  const ms = Date.parse(isoDate);
  if (!Number.isFinite(ms)) return null;
  const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
  const vn = new Date(ms + VN_OFFSET_MS);
  return Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate(), 0, 0, 0, 0);
}

export function doesTransactionMatchCard(
  tx: Pick<TransactionRecord, 'bank_code' | 'account_number'> & { description?: string | null },
  card: BankAccountRecord,
): boolean {
  const cardAcc = normalizeAccountNumber(card.account_number);
  if (!cardAcc) return false;

  const txAcc = normalizeAccountNumber(tx.account_number);
  if (txAcc) {
    const matched = matchSavedBankAccount(tx.bank_code, tx.account_number, [card]);
    if (matched) return true;
    if (String(tx.bank_code || '').toUpperCase() === String(card.bank_code || '').toUpperCase()) {
      if (txAcc === cardAcc) return true;
      const isMasked = (v: string) => /[xX*]/.test(v) || /^\d{4}$/.test(v);
      const txTail = txAcc.match(/(\d{4})$/)?.[1];
      const cardTail = cardAcc.match(/(\d{4})$/)?.[1];
      if (txTail && cardTail && txTail === cardTail && (isMasked(txAcc) || isMasked(cardAcc))) {
        return true;
      }
    }
    return false;
  }

  // Fallback for legacy transactions saved before card extraction (account_number is null/empty)
  const txBank = String(tx.bank_code || '').toUpperCase();
  const cardBank = String(card.bank_code || '').toUpperCase();
  const tail4 = cardAcc.match(/(\d{4})$/)?.[1];
  if (txBank && txBank === cardBank && tail4 && tx.description) {
    const cardDescRe = new RegExp(
      `(?:th[eẻ](?:\\s+(?:t[ií]n\\s+d[uụ]ng|ghi\\s+n[oợ]|qt|qu[oố]c\\s+t[eế]|td))?|(?:credit|debit)?\\s*card)[^\\n]{0,30}(?:(?:[0-9xX*]{4}[\\s.-]*){0,3}[xX*]{1,12}[\\s.-]*|(?:[dđ]u[oô]i|s[oố]\\s+cu[oố]i|ending(?:\\s+in)?|\\.{2,}|…)\\s*)${tail4}\\b`,
      'i',
    );
    if (cardDescRe.test(tx.description)) return true;
  }

  return false;
}

export function computeCreditCardSummary(
  card: BankAccountRecord,
  transactions: TransactionRecord[],
  now: Date = new Date(),
  installments: CreditCardInstallmentRecord[] = [],
): CreditCardSummary {
  const stmtDay = card.statement_day ?? 25;
  const window = resolveStatementCycleDates(stmtDay, card.payment_due_day, now);
  const cardTxs = transactions
    .filter((tx) => doesTransactionMatchCard(tx, card))
    .sort((a, b) => Date.parse(b.transaction_date || b.created_at) - Date.parse(a.transaction_date || a.created_at));

  let totalDebit = 0;
  let totalCredit = 0;
  let prevCycleDebit = 0;
  let prevCycleRefunds = 0;
  let postStatementCredits = 0;
  let currentCycleDebit = 0;
  let currentCycleCredits = 0;

  const prevStartMs = window.prevCycleStart.getTime();
  const lastStmtMs = window.lastStatementDate.getTime();
  const curStartMs = window.currentCycleStart.getTime();

  for (const tx of cardTxs) {
    const amt = Math.max(0, Math.round(Number(tx.amount || 0)));
    if (amt <= 0) continue;

    if (tx.transaction_type === 'debit') totalDebit += amt;
    else totalCredit += amt;

    const txDayMs = toVnDayStartTimestamp(tx.transaction_date || tx.created_at);
    if (txDayMs === null) continue;

    if (txDayMs >= prevStartMs && txDayMs <= lastStmtMs) {
      if (tx.transaction_type === 'debit') prevCycleDebit += amt;
      else prevCycleRefunds += amt;
    } else if (txDayMs >= curStartMs) {
      if (tx.transaction_type === 'debit') currentCycleDebit += amt;
      else if (tx.exclude_from_report) postStatementCredits += amt;
      else currentCycleCredits += amt;
    }
  }

  const totalDebt = Math.max(0, totalDebit - totalCredit);
  const rawBilled = Math.max(0, prevCycleDebit - prevCycleRefunds);
  const billedAmount = Math.max(0, rawBilled - postStatementCredits);
  const unbilledAmount = Math.max(0, currentCycleDebit - currentCycleCredits);
  const creditLimit = Math.max(0, Math.round(Number(card.credit_limit || 0)));
  const availableCredit = creditLimit > 0 ? Math.max(0, creditLimit - totalDebt) : 0;
  const utilizationPct =
    creditLimit > 0 ? Math.min(100, Math.round((totalDebt / creditLimit) * 1000) / 10) : 0;

  const cashbackRate = Math.max(0, Number(card.cashback_rate_pct || 0));
  const cashbackCap = Math.max(0, Math.round(Number(card.cashback_cap_monthly || 0)));
  const rawCashback = cashbackRate > 0 ? Math.round((unbilledAmount * cashbackRate) / 100) : 0;
  const estimatedCashback = cashbackCap > 0 ? Math.min(rawCashback, cashbackCap) : rawCashback;

  const activePlans = installments.filter((p) => p.status === 'active' && p.paid_months < p.total_months);
  let installmentMonthlyDue = 0;
  let installmentRemainingTotal = 0;
  for (const plan of activePlans) {
    const remainingMonths = Math.max(0, plan.total_months - plan.paid_months);
    installmentMonthlyDue += Math.max(0, plan.monthly_amount);
    installmentRemainingTotal += Math.max(0, remainingMonths * plan.monthly_amount);
  }

  const dueReminderEnabled = Boolean(card.due_reminder_enabled);
  const rawLead = Number(card.due_reminder_days_before);
  const dueReminderDaysBefore = Number.isFinite(rawLead) ? Math.max(0, Math.min(30, Math.round(rawLead))) : 3;

  return {
    card,
    credit_limit: creditLimit,
    statement_day: stmtDay,
    payment_due_day: card.payment_due_day ?? null,
    cashback_rate_pct: cashbackRate,
    cashback_cap_monthly: cashbackCap,
    estimated_cashback: estimatedCashback,
    billed_amount: billedAmount,
    unbilled_amount: unbilledAmount,
    total_debt: totalDebt,
    available_credit: availableCredit,
    utilization_pct: utilizationPct,
    installment_monthly_due: installmentMonthlyDue,
    installment_remaining_total: installmentRemainingTotal,
    installments,
    statement_date: formatIsoDateUtc(window.lastStatementDate),
    next_statement_date: formatIsoDateUtc(window.nextStatementDate),
    due_date: formatIsoDateUtc(window.nextDueDate),
    days_until_due: window.daysUntilDue,
    due_reminder_enabled: dueReminderEnabled,
    due_reminder_days_before: dueReminderDaysBefore,
    cycle_key: window.cycleKey,
    recent_transactions: cardTxs.slice(0, 10),
  };
}

const CARD_REPAYMENT_PATTERNS = [
  /\b(?:thanh\s+toan|tra\s+no|tat\s+toan|nop\s+tien|dong\s+tien)\s+(?:du\s+no\s+)?(?:the\s+tin\s+dung|the\s+visa|the\s+master(?:card)?|the\s+jcb|the\s+amex|the\b)/i,
  /\b(?:credit\s+card\s+payment|card\s+repayment|pay\s+credit\s+card)\b/i,
];

function stripVietnameseTones(str: string): string {
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

export function isCreditCardRepaymentText(
  description: string | null | undefined,
  matchedAccount?: Pick<BankAccountRecord, 'account_type'> | null,
  transactionType?: 'credit' | 'debit',
): boolean {
  const clean = stripVietnameseTones(String(description || '')).toLowerCase().trim();
  if (!clean) return false;
  if (CARD_REPAYMENT_PATTERNS.some((re) => re.test(clean))) {
    return true;
  }
  if (
    matchedAccount?.account_type === 'credit_card' &&
    transactionType === 'credit' &&
    /(?:thanh\s+toan|cam\s+on\s+quy\s+khach|payment\s+received|received\s+payment|tra\s+no)/i.test(clean)
  ) {
    return true;
  }
  return false;
}

export function normalizeReminderTime(raw: string | null | undefined): string {
  const m = String(raw || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return '08:00';
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return '08:00';
  }
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function isWithinReminderWindow(
  now: Date,
  reminderTimeHHMM: string | null | undefined,
  windowMinutes = 5,
): boolean {
  const norm = normalizeReminderTime(reminderTimeHHMM);
  const [hh, mm] = norm.split(':').map(Number);
  const targetMinutes = hh * 60 + mm;
  const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
  const vnNow = new Date(now.getTime() + VN_OFFSET_MS);
  const currentMinutes = vnNow.getUTCHours() * 60 + vnNow.getUTCMinutes();
  return currentMinutes >= targetMinutes && currentMinutes < targetMinutes + Math.max(1, windowMinutes);
}

export function selectDueReminderCards(cards: CreditCardSummary[]): CreditCardSummary[] {
  return cards.filter(
    (item) =>
      item.due_reminder_enabled &&
      item.billed_amount > 0 &&
      item.payment_due_day !== null &&
      item.days_until_due === item.due_reminder_days_before,
  );
}

export function formatCreditCardReminderMessage(dueCards: CreditCardSummary[]): string {
  if (dueCards.length === 0) return '';
  if (dueCards.length === 1) {
    const item = dueCards[0];
    const tail = item.card.account_number.slice(-4);
    const whenLabel =
      item.days_until_due === 0
        ? '<b>HÔM NAY là hạn thanh toán</b>'
        : `còn <b>${item.days_until_due} ngày</b> đến hạn (${item.due_date})`;
    return [
      `💳 <b>Nhắc thanh toán thẻ tín dụng</b>`,
      `• <b>Thẻ</b>: ${item.card.bank_name} (<code>*${tail}</code>)`,
      `• <b>Thời hạn</b>: ${whenLabel}`,
      `• <b>Dư nợ đã chốt cần trả</b>: <b>${formatVND(item.billed_amount)}</b>`,
      item.credit_limit > 0 ? `• <b>Hạn mức còn lại</b>: ${formatVND(item.available_credit)}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  const totalBilled = dueCards.reduce((sum, c) => sum + c.billed_amount, 0);
  const lines = [
    `💳 <b>Tổng hợp nhắc thanh toán ${dueCards.length} thẻ tín dụng</b>`,
    `• <b>Tổng dư nợ đã chốt cần trả</b>: <b>${formatVND(totalBilled)}</b>`,
    '',
  ];
  for (const item of dueCards) {
    const tail = item.card.account_number.slice(-4);
    const whenLabel =
      item.days_until_due === 0 ? 'HÔM NAY' : `còn ${item.days_until_due} ngày (${item.due_date})`;
    lines.push(
      `• <b>${item.card.bank_name}</b> (<code>*${tail}</code>): <b>${formatVND(item.billed_amount)}</b> — ${whenLabel}`,
    );
  }
  return lines.join('\n');
}
