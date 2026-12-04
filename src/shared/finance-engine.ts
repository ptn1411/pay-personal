import {
  type AssetRecord,
  type BillRecord,
  type BudgetCategoryAllocation,
  type BudgetRecord,
  type CashFlowAnalyticsReport,
  type CashFlowCategorySlice,
  type CashFlowSeriesPoint,
  type DebtPayoffPlan,
  type DebtRecord,
  type FinanceCategoryKind,
  type FinanceCategoryRecord,
  type FinancePeriod,
  type FinanceRuleRecord,
  type FinanceTransactionRecord,
  type FinanceTxType,
  type FinancialAccountRecord,
  type RecurringTransactionRecord,
  type SavingsGoalRecord,
} from './finance-types';

const FORBIDDEN_CREDENTIAL_KEY_RE =
  /(?:internet[_-]?banking|ib[_-]?(?:user|pass)|bank[_-]?(?:pass|pin|secret|otp)|pin[_-]?code|otp[_-]?code|^otp$|^cvv$|^cvc$)/i;

/** Masks sensitive account identifiers so full numbers are never displayed unnecessarily. */
export function maskAccountIdentifier(raw?: string | null): string {
  const digits = String(raw || '').replace(/\s+/g, '');
  if (!digits) return '';
  if (digits.length <= 4) return digits;
  return `${'*'.repeat(Math.min(8, Math.max(4, digits.length - 4)))}${digits.slice(-4)}`;
}

/** Rejects any API payload trying to pass Internet Banking passwords, PINs, or OTP codes. */
const BANK_SECRET_ERROR =
  'Pay Finance không thu thập và tuyệt đối không lưu mật khẩu Internet Banking, mã PIN hoặc OTP.';

function scanForbiddenBankSecrets(value: unknown, depth: number, seen: Set<unknown>): void {
  if (!value || typeof value !== 'object' || depth > 8 || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      scanForbiddenBankSecrets(item, depth + 1, seen);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_CREDENTIAL_KEY_RE.test(key)) {
      throw new Error(BANK_SECRET_ERROR);
    }
    if (nested && typeof nested === 'object') {
      scanForbiddenBankSecrets(nested, depth + 1, seen);
    }
  }
}

export function assertNoForbiddenBankSecrets(payload: Record<string, unknown> | null | undefined): void {
  scanForbiddenBankSecrets(payload, 0, new Set());
}

function normalizeVietnameseMatchText(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const KEYWORD_CATEGORY_RULES: Array<{
  kind: FinanceCategoryKind;
  categoryName: string;
  keywords: string[];
}> = [
  // Expense rules
  {
    kind: 'expense',
    categoryName: 'Ăn uống',
    keywords: [
      'cafe', 'ca phe', 'coffee', 'highlands', 'phuc long', 'katinat', 'the coffee house',
      'tra sua', 'com ', 'pho ', 'bun ', 'banh mi', 'an uong', 'nha hang', 'quan an',
      'grabfood', 'shopeefood', 'baemin', 'loship', 'lotteria', 'kfc', 'jollibee', 'pizza', 'lau ', 'nuong ',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Đi lại',
    keywords: [
      'grab', 'be ', 'xanh sm', 'xanhsm', 'taxi', 'xang', 'petrolimex', 'pvoil', 'guixe',
      'gui xe', 've xe', 've tau', 'vexe', 'vetc', 'epass', 'cau duong', 'sua xe', 'bao duong',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Điện nước',
    keywords: [
      'evn', 'dien luc', 'tien dien', 'hoa don dien', 'tien nuoc', 'cap nuoc', 'sawaco', 'hawaco', 'nuoc sach',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Internet',
    keywords: [
      'viettel', 'vnpt', 'fpt telecom', 'mobifone', 'vinaphone', 'internet', 'cuoc vien thong', 'nap the', 'data 4g', '5g',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Nhà ở',
    keywords: [
      'tien nha', 'thue nha', 'chung cu', 'phi quan ly', 'tien phong', 'noi that', 'sua nha',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Sức khỏe',
    keywords: [
      'nha thuoc', 'long chau', 'pharmacity', 'an khang', 'benh vien', 'phong kham', 'y te', 'kham benh', 'bao hiem y te', 'gym',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Giáo dục',
    keywords: [
      'hoc phi', 'nha sach', 'fahasa', 'sach', 'khoa hoc', 'udemy', 'coursera', 'anh ngu', 'ielts', 'truong hoc',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Mua sắm',
    keywords: [
      'shopee', 'lazada', 'tiki', 'tiktok shop', 'bach hoa xanh', 'winmart', 'coopmart',
      'aeon', 'lotte mart', 'sieu thi', 'uniqlo', 'zara', 'dien may xanh', 'the gioi di dong', 'fpt shop', 'cellphones',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Giải trí',
    keywords: [
      'cgv', 'lotte cinema', 'galaxy', 'netflix', 'spotify', 'youtube', 'apple.com/bill', 'google play', 'game', 'karaoke',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Du lịch',
    keywords: [
      'vietnam airlines', 'vietjet', 'bamboo', 'traveloka', 'booking.com', 'agoda', 'khach san', 'resort', 'homestay', 'du lich', 've may bay',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Gia đình',
    keywords: [
      'bo me', 'gia dinh', 'con ', 'bim sua', 'concung', 'kids', 'bieu tet', 'mung cuoi', 'dam cuoi',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Trả nợ',
    keywords: [
      'tra no', 'tra gop', 'thanh toan the tin dung', 'fe credit', 'home credit', 'mirae', 'hd saison', 'lai vay', 'goc vay',
    ],
  },
  {
    kind: 'expense',
    categoryName: 'Phí ngân hàng',
    keywords: [
      'phi dich vu', 'phi quan ly tai khoan', 'phi thuong nien', 'phi sms', 'sms banking', 'phi chuyen khoan', 'vat ',
    ],
  },
  // Income rules
  {
    kind: 'income',
    categoryName: 'Lương',
    keywords: ['luong', 'salary', 'payroll', 'thanh toan tien luong', 'chi luong', 'thu nhap thang'],
  },
  {
    kind: 'income',
    categoryName: 'Thưởng',
    keywords: ['thuong', 'bonus', 'hoa hong', 'commission', 'li xi'],
  },
  {
    kind: 'income',
    categoryName: 'Kinh doanh',
    keywords: ['ban hang', 'doanh thu', 'thanh toan don', 'don hang', 'dh', 'tt don', 'shop'],
  },
  {
    kind: 'income',
    categoryName: 'Đầu tư',
    keywords: ['co tuc', 'lai tien gui', 'lai tiet kiem', 'trai phieu', 'chung khoan', 'vndirect', 'ssi', 'tcbs', 'phan tich loi nhuan'],
  },
  {
    kind: 'income',
    categoryName: 'Tiền được chuyển',
    keywords: ['chuyen khoan', 'nhan tien', 'ck tu', 'nguoi than gui'],
  },
];

/**
 * Smart categorization following priority:
 * 1) User custom rules sorted by priority
 * 2) User historical counterparty classification
 * 3) Vietnamese merchant/keyword rules
 * 4) Default fallback ("Khác" / "Thu nhập khác")
 */
export function categorizeTransaction(
  input: {
    description: string;
    counterparty?: string | null;
    tx_type: FinanceTxType;
  },
  categories: FinanceCategoryRecord[],
  userRules: FinanceRuleRecord[] = [],
  historyByCounterparty: Record<string, string> = {},
): { category_id: string | null; matched_by: 'rule' | 'history' | 'keyword' | 'fallback' | 'none'; matched_rule_id?: string } {
  if (input.tx_type === 'transfer') {
    return { category_id: null, matched_by: 'none' };
  }

  const desiredKind: FinanceCategoryKind = input.tx_type === 'income' ? 'income' : 'expense';
  const validCategories = categories.filter((c) => c.kind === desiredKind);
  const categoryById = new Map(validCategories.map((c) => [c.id, c]));
  const descNorm = normalizeVietnameseMatchText(input.description);
  const cpNorm = normalizeVietnameseMatchText(input.counterparty || '');
  const combinedNorm = `${cpNorm} ${descNorm}`.trim();

  // 1. Active custom rules sorted by ascending priority number
  const sortedRules = [...userRules]
    .filter((r) => r.is_active && (!r.tx_type || r.tx_type === input.tx_type) && categoryById.has(r.category_id))
    .sort((a, b) => a.priority - b.priority);

  for (const rule of sortedRules) {
    const patternNorm = normalizeVietnameseMatchText(rule.pattern);
    if (!patternNorm) continue;
    const hay =
      rule.match_field === 'counterparty'
        ? cpNorm
        : rule.match_field === 'description'
          ? descNorm
          : combinedNorm;
    if (hay.includes(patternNorm)) {
      return { category_id: rule.category_id, matched_by: 'rule', matched_rule_id: rule.id };
    }
  }

  // 2. Historical counterparty memory
  if (cpNorm && historyByCounterparty[cpNorm] && categoryById.has(historyByCounterparty[cpNorm])) {
    return { category_id: historyByCounterparty[cpNorm], matched_by: 'history' };
  }

  // 3. Built-in Vietnamese merchant keywords
  for (const rule of KEYWORD_CATEGORY_RULES) {
    if (rule.kind !== desiredKind) continue;
    if (rule.keywords.some((kw) => combinedNorm.includes(kw))) {
      const cat = validCategories.find(
        (c) => normalizeVietnameseMatchText(c.name) === normalizeVietnameseMatchText(rule.categoryName),
      );
      if (cat) {
        return { category_id: cat.id, matched_by: 'keyword' };
      }
    }
  }

  // 4. Fallback
  const fallback =
    validCategories.find((c) =>
      desiredKind === 'expense'
        ? normalizeVietnameseMatchText(c.name) === 'khac'
        : normalizeVietnameseMatchText(c.name) === 'thu nhap khac',
    ) || validCategories[0];

  return { category_id: fallback?.id ?? null, matched_by: fallback ? 'fallback' : 'none' };
}

/** Deterministic deduplication signature across manual, email, webhook, and CSV statement imports. */
export function computeFinanceDedupeHash(input: {
  account_id: string;
  tx_type: FinanceTxType;
  transfer_direction?: 'out' | 'in' | null;
  amount: number;
  transacted_at: string;
  bank_ref_id?: string | null;
  description?: string | null;
  occurrence?: number;
}): string {
  const ref = String(input.bank_ref_id || '').trim().toUpperCase();
  const safeAmount = Math.max(0, Math.round(Number(input.amount) || 0));
  const dateDay = String(input.transacted_at || '').slice(0, 10);
  const dirPart = input.tx_type === 'transfer' ? `:${input.transfer_direction || 'out'}` : '';
  if (ref) {
    return `ref:${input.account_id}:${input.tx_type}${dirPart}:${safeAmount}:${ref}`;
  }
  const descKey = normalizeVietnameseMatchText(input.description || '').slice(0, 64);
  const minuteSlice = String(input.transacted_at || '').slice(0, 16);
  const occ = input.occurrence ? `#${input.occurrence}` : '';
  return `sig:${input.account_id}:${input.tx_type}${dirPart}:${safeAmount}:${minuteSlice || dateDay}:${descKey}${occ}`;
}

export interface ParsedCsvStatementRow {
  rowNumber: number;
  transacted_at: string;
  tx_type: 'income' | 'expense';
  amount: number;
  description: string;
  counterparty: string | null;
  bank_ref_id: string | null;
}

export interface CsvStatementParseResult {
  rows: ParsedCsvStatementRow[];
  errors: Array<{ rowNumber: number; message: string }>;
  totalRows: number;
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseFlexibleVietnameseDate(raw: string): string | null {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!cleaned) return null;

  // ISO YYYY-MM-DD[ HH:mm:ss]
  const iso = cleaned.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (iso) {
    const yyyy = Number(iso[1]);
    const mm = Number(iso[2]);
    const dd = Number(iso[3]);
    const hh = Number(iso[4] || 9);
    const mi = Number(iso[5] || 0);
    const ss = Number(iso[6] || 0);
    const d = new Date(Date.UTC(yyyy, mm - 1, dd, Math.max(0, hh - 7), mi, ss));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  // DD/MM/YYYY[ HH:mm:ss] or DD-MM-YYYY
  const dmy = cleaned.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (dmy) {
    const dd = Number(dmy[1]);
    const mm = Number(dmy[2]);
    const yyyy = Number(dmy[3]);
    const hh = Number(dmy[4] || 9);
    const mi = Number(dmy[5] || 0);
    const ss = Number(dmy[6] || 0);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
    const d = new Date(Date.UTC(yyyy, mm - 1, dd, Math.max(0, hh - 7), mi, ss));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  const fallback = new Date(cleaned);
  return Number.isNaN(fallback.getTime()) ? null : fallback.toISOString();
}

function parseStatementMoneyCell(raw: string): { sign: 1 | -1; value: number } {
  const str = String(raw || '')
    .replace(/(?:vnd|vnđ|đ|₫)/gi, '')
    .replace(/\s+/g, '')
    .trim();
  if (!str) return { sign: 1, value: 0 };
  const isNeg = str.startsWith('-') || (str.startsWith('(') && str.endsWith(')'));
  const unsigned = str.replace(/[()+-]/g, '');
  if (!unsigned) return { sign: 1, value: 0 };

  let value = 0;
  if (/^\d+\.\d{1,2}$/.test(unsigned)) {
    value = Math.round(Number.parseFloat(unsigned));
  } else if (/^\d{1,3}(?:[.,]\d{3})+$/.test(unsigned)) {
    value = Number.parseInt(unsigned.replace(/[.,]/g, ''), 10) || 0;
  } else {
    const digits = unsigned.replace(/\D/g, '');
    value = digits ? Number.parseInt(digits, 10) || 0 : 0;
  }
  return { sign: isNeg ? -1 : 1, value: Math.max(0, value) };
}

/**
 * Parses Vietnamese/International bank CSV statements into normalized rows.
 * Supports VCB/TCB/ACB/MB dual Debit/Credit columns or single signed Amount column.
 */
export function parseFinanceStatementCsv(rawText: string): CsvStatementParseResult {
  const cleanText = String(rawText || '').replace(/^\uFEFF/, '');
  const lines = cleanText
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  if (lines.length < 2) {
    return {
      rows: [],
      errors: [{ rowNumber: 1, message: 'Tệp CSV phải có dòng tiêu đề và ít nhất 1 dòng giao dịch' }],
      totalRows: 0,
    };
  }

  const headerSample = lines[0];
  const delimiter = headerSample.includes('\t')
    ? '\t'
    : (headerSample.match(/;/g)?.length || 0) > (headerSample.match(/,/g)?.length || 0)
      ? ';'
      : ',';

  const headers = splitCsvLine(lines[0], delimiter).map((h) => normalizeVietnameseMatchText(h));
  const findCol = (candidates: string[]) =>
    headers.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));

  const dateCol = findCol(['ngay giao dich', 'ngay', 'date', 'thoi gian', 'transacted_at', 'transaction date']);
  const descCol = findCol(['noi dung', 'dien giai', 'mo ta', 'description', 'content', 'particulars', 'remark']);
  const creditCol = findCol(['ghi co', 'tien vao', 'credit', 'thu ', 'so tien vao', 'amount_in']);
  const debitCol = findCol(['ghi no', 'tien ra', 'debit', 'chi ', 'so tien ra', 'amount_out']);
  const amountCol = findCol(['so tien', 'amount', 'gia tri', 'money']);
  const typeCol = findCol(['loai', 'type', 'tx_type', 'in/out']);
  const counterpartyCol = findCol(['doi tuong', 'counterparty', 'nguoi gui', 'nguoi nhan', 'merchant']);
  const refCol = findCol(['ma tham chieu', 'ma gd', 'so but toan', 'reference', 'ref', 'trace']);

  if (dateCol < 0 || (amountCol < 0 && creditCol < 0 && debitCol < 0)) {
    return {
      rows: [],
      errors: [
        {
          rowNumber: 1,
          message: 'Không tìm thấy cột Ngày giao dịch hoặc cột Số tiền (Số tiền / Ghi có / Ghi nợ)',
        },
      ],
      totalRows: lines.length - 1,
    };
  }

  const rows: ParsedCsvStatementRow[] = [];
  const errors: Array<{ rowNumber: number; message: string }> = [];

  for (let i = 1; i < lines.length && rows.length < 2000; i += 1) {
    const cells = splitCsvLine(lines[i], delimiter);
    const rowNumber = i + 1;
    const rawDate = cells[dateCol] || '';
    const isoDate = parseFlexibleVietnameseDate(rawDate);
    if (!isoDate) {
      errors.push({ rowNumber, message: `Ngày không hợp lệ: "${rawDate}"` });
      continue;
    }

    let amount = 0;
    let txType: 'income' | 'expense' = 'expense';

    const creditVal = creditCol >= 0 ? parseStatementMoneyCell(cells[creditCol] || '').value : 0;
    const debitVal = debitCol >= 0 ? parseStatementMoneyCell(cells[debitCol] || '').value : 0;

    if (creditVal > 0 && debitVal === 0) {
      amount = creditVal;
      txType = 'income';
    } else if (debitVal > 0 && creditVal === 0) {
      amount = debitVal;
      txType = 'expense';
    } else if (amountCol >= 0) {
      const parsedCell = parseStatementMoneyCell(cells[amountCol] || '');
      amount = parsedCell.value;
      const typeRaw = typeCol >= 0 ? normalizeVietnameseMatchText(cells[typeCol] || '') : '';
      if (parsedCell.sign < 0 || typeRaw === 'expense' || typeRaw === 'chi' || typeRaw === 'out' || typeRaw === 'debit') {
        txType = 'expense';
      } else if (
        typeRaw === 'income' ||
        typeRaw === 'thu' ||
        typeRaw === 'in' ||
        typeRaw === 'credit' ||
        String(cells[amountCol] || '').trim().startsWith('+')
      ) {
        txType = 'income';
      } else {
        txType = parsedCell.sign > 0 && typeCol < 0 ? 'income' : 'expense';
      }
    }

    if (amount <= 0) {
      errors.push({ rowNumber, message: 'Số tiền bằng 0 hoặc không đọc được' });
      continue;
    }

    const description = (descCol >= 0 ? cells[descCol] : '') || '';
    const counterparty = counterpartyCol >= 0 && cells[counterpartyCol] ? cells[counterpartyCol].slice(0, 120) : null;
    const bankRef = refCol >= 0 && cells[refCol] ? cells[refCol].slice(0, 64) : null;

    rows.push({
      rowNumber,
      transacted_at: isoDate,
      tx_type: txType,
      amount,
      description: description.slice(0, 400),
      counterparty,
      bank_ref_id: bankRef,
    });
  }

  return { rows, errors, totalRows: lines.length - 1 };
}

/** Calculates rollover carryover from a completed budget period (never negative). */
export function calculateRolloverAmount(limitAmount: number, prevRollover: number, spentAmount: number): number {
  const effective = Math.max(0, Math.round(limitAmount)) + Math.max(0, Math.round(prevRollover));
  return Math.max(0, effective - Math.max(0, Math.round(spentAmount)));
}

/** Enriches a budget and its category limits with actual monthly spending (transfers excluded). */
export function computeBudgetProgress(
  budget: {
    id: string;
    user_id: string;
    family_group_id: string | null;
    month: string;
    name: string;
    total_limit: number;
    rollover_enabled: boolean;
    rollover_amount: number;
    currency: string;
    alert_thresholds: number[];
    created_at: string;
    updated_at: string;
  },
  allocations: Array<{ id: string; category_id: string; limit_amount: number; rollover_amount: number }>,
  transactions: FinanceTransactionRecord[],
  categories: FinanceCategoryRecord[],
): BudgetRecord {
  const categoryMap = new Map(categories.map((c) => [c.id, c]));
  const monthPrefix = budget.month.slice(0, 7);

  const spentByCategory = new Map<string, number>();
  let totalMonthExpense = 0;

  for (const tx of transactions) {
    if (tx.tx_type !== 'expense') continue;
    if (!tx.transacted_at.startsWith(monthPrefix)) continue;
    totalMonthExpense += tx.amount;
    if (tx.category_id) {
      spentByCategory.set(tx.category_id, (spentByCategory.get(tx.category_id) || 0) + tx.amount);
    }
  }

  const enrichedCats: BudgetCategoryAllocation[] = allocations.map((al) => {
    const cat = categoryMap.get(al.category_id);
    const effective = Math.max(0, al.limit_amount) + (budget.rollover_enabled ? Math.max(0, al.rollover_amount) : 0);
    const spent = spentByCategory.get(al.category_id) || 0;
    const pct = effective > 0 ? Math.round((spent / effective) * 100) : spent > 0 ? 100 : 0;
    const alertLevel: 0 | 50 | 80 | 100 = pct >= 100 ? 100 : pct >= 80 ? 80 : pct >= 50 ? 50 : 0;
    return {
      id: al.id,
      budget_id: budget.id,
      category_id: al.category_id,
      category_name: cat?.name || 'Danh mục',
      category_color: cat?.color || '#1d70e8',
      limit_amount: al.limit_amount,
      rollover_amount: al.rollover_amount,
      effective_limit: effective,
      spent_amount: spent,
      remaining_amount: effective - spent,
      utilization_pct: pct,
      alert_level: alertLevel,
    };
  });

  const sumAllocLimit = enrichedCats.reduce((s, c) => s + c.effective_limit, 0);
  const effectiveTotalLimit =
    budget.total_limit > 0
      ? budget.total_limit + (budget.rollover_enabled ? Math.max(0, budget.rollover_amount) : 0)
      : sumAllocLimit;
  const allocatedSpent =
    enrichedCats.length > 0 && budget.total_limit <= 0
      ? enrichedCats.reduce((s, c) => s + c.spent_amount, 0)
      : totalMonthExpense;
  const utilizationPct = effectiveTotalLimit > 0 ? Math.round((allocatedSpent / effectiveTotalLimit) * 100) : 0;

  return {
    ...budget,
    categories: enrichedCats,
    total_spent: allocatedSpent,
    total_remaining: effectiveTotalLimit - allocatedSpent,
    utilization_pct: utilizationPct,
  };
}

/** Computes completion %, months remaining, and required monthly savings for a Savings Goal. */
export function computeGoalProgress(
  goal: {
    id: string;
    user_id: string;
    family_group_id: string | null;
    linked_account_id: string | null;
    name: string;
    goal_kind: SavingsGoalRecord['goal_kind'];
    target_amount: number;
    current_amount: number;
    currency: string;
    start_date: string;
    target_date: string;
    status: SavingsGoalRecord['status'];
    notes: string | null;
    created_at: string;
    updated_at: string;
  },
  now = new Date(),
): SavingsGoalRecord {
  const target = Math.max(0, Math.round(goal.target_amount));
  const current = Math.max(0, Math.round(goal.current_amount));
  const remaining = Math.max(0, target - current);
  const progressPct = target > 0 ? Math.min(100, Math.round((current / target) * 100)) : 100;

  const targetDate = new Date(goal.target_date);
  let monthsRemaining = 1;
  if (!Number.isNaN(targetDate.getTime())) {
    const yearDiff = targetDate.getUTCFullYear() - now.getUTCFullYear();
    const monthDiff = targetDate.getUTCMonth() - now.getUTCMonth();
    const dayBonus = targetDate.getUTCDate() > now.getUTCDate() ? 1 : 0;
    monthsRemaining = Math.max(1, yearDiff * 12 + monthDiff + dayBonus);
  }

  const requiredMonthly = remaining > 0 ? Math.ceil(remaining / monthsRemaining) : 0;

  return {
    ...goal,
    progress_pct: progressPct,
    remaining_amount: remaining,
    months_remaining: remaining === 0 ? 0 : monthsRemaining,
    required_monthly_saving: requiredMonthly,
  };
}

/**
 * Simulates debt repayment schedules under Avalanche (highest APR first) vs Snowball (lowest balance first).
 * Interest rate is stored in integer basis points (e.g. 1200 bps = 12.00% APR).
 */
export function simulateDebtPayoffStrategy(
  debts: DebtRecord[],
  extraMonthlyPayment = 0,
): { avalanche: DebtPayoffPlan; snowball: DebtPayoffPlan } {
  const payableDebts = debts.filter((d) => d.direction === 'payable' && d.status === 'active' && d.current_balance > 0);
  const extra = Math.max(0, Math.round(extraMonthlyPayment));

  const runSimulation = (strategy: 'avalanche' | 'snowball', extraBudget: number): DebtPayoffPlan => {
    if (payableDebts.length === 0) {
      return {
        strategy,
        months_to_payoff: 0,
        total_interest_paid: 0,
        interest_saved_vs_min: 0,
        payoff_order: [],
      };
    }

    const state = payableDebts.map((d) => ({
      debt_id: d.id,
      name: d.name,
      interest_bps: Math.max(0, d.interest_bps),
      starting_balance: d.current_balance,
      balance: d.current_balance,
      min_payment:
        d.minimum_monthly_payment > 0
          ? d.minimum_monthly_payment
          : Math.max(100_000, Math.ceil(d.current_balance / 24)),
      payoff_month: 0,
      total_interest: 0,
    }));

    let month = 0;
    let totalInterest = 0;
    const maxMonths = 360;

    while (month < maxMonths && state.some((item) => item.balance > 0)) {
      month += 1;
      let freedMin = 0;

      // 1. Accrue monthly interest & apply minimum payments
      for (const item of state) {
        if (item.balance <= 0) {
          freedMin += item.min_payment;
          continue;
        }
        const monthlyInterest = Math.round((item.balance * item.interest_bps) / (12 * 10_000));
        item.balance += monthlyInterest;
        item.total_interest += monthlyInterest;
        totalInterest += monthlyInterest;

        const minPay = Math.min(item.balance, item.min_payment);
        item.balance -= minPay;
        if (item.balance <= 0 && item.payoff_month === 0) {
          item.payoff_month = month;
          freedMin += item.min_payment - minPay;
        }
      }

      // 2. Apply extra snowball/avalanche payment to prioritized targets
      let pool = extraBudget + freedMin;
      const targets = state
        .filter((i) => i.balance > 0)
        .sort((a, b) =>
          strategy === 'avalanche'
            ? b.interest_bps - a.interest_bps || a.balance - b.balance
            : a.balance - b.balance || b.interest_bps - a.interest_bps,
        );

      for (const target of targets) {
        if (pool <= 0) break;
        const pay = Math.min(target.balance, pool);
        target.balance -= pay;
        pool -= pay;
        if (target.balance <= 0 && target.payoff_month === 0) {
          target.payoff_month = month;
        }
      }
    }

    const payoffOrder = [...state]
      .sort((a, b) => (a.payoff_month || 999) - (b.payoff_month || 999))
      .map((item) => ({
        debt_id: item.debt_id,
        name: item.name,
        interest_bps: item.interest_bps,
        starting_balance: item.starting_balance,
        payoff_month: item.payoff_month || maxMonths,
        total_interest: item.total_interest,
      }));

    return {
      strategy,
      months_to_payoff: month,
      total_interest_paid: totalInterest,
      interest_saved_vs_min: 0,
      payoff_order: payoffOrder,
    };
  };

  const baseline = runSimulation('avalanche', 0);
  const avalanche = runSimulation('avalanche', extra);
  const snowball = runSimulation('snowball', extra);

  avalanche.interest_saved_vs_min = Math.max(0, baseline.total_interest_paid - avalanche.total_interest_paid);
  snowball.interest_saved_vs_min = Math.max(0, baseline.total_interest_paid - snowball.total_interest_paid);

  return { avalanche, snowball };
}

function formatIsoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Resolves UTC+7 Vietnam calendar bounds for day, week, month, quarter, and year periods. */
export function getPeriodDateRange(period: FinancePeriod, now = new Date()): {
  startIso: string;
  endIso: string;
  prevStartIso: string;
  prevEndIso: string;
  yoyStartIso: string;
  yoyEndIso: string;
  daysElapsed: number;
  daysTotalInMonth: number;
} {
  // Use Vietnam timezone (+07:00) calendar day for Vietnamese personal finance accuracy
  const vnNow = new Date(now.getTime() + 7 * 3600 * 1000);
  const y = vnNow.getUTCFullYear();
  const m = vnNow.getUTCMonth();
  const day = vnNow.getUTCDate();

  let startVn: Date;
  let endVn: Date;
  let prevStartVn: Date;
  let prevEndVn: Date;

  if (period === 'day') {
    startVn = new Date(Date.UTC(y, m, day, 0, 0, 0));
    endVn = new Date(Date.UTC(y, m, day, 23, 59, 59));
    prevStartVn = new Date(Date.UTC(y, m, day - 1, 0, 0, 0));
    prevEndVn = new Date(Date.UTC(y, m, day - 1, 23, 59, 59));
  } else if (period === 'week') {
    const dow = vnNow.getUTCDay() === 0 ? 7 : vnNow.getUTCDay(); // Monday = 1
    startVn = new Date(Date.UTC(y, m, day - (dow - 1), 0, 0, 0));
    endVn = new Date(Date.UTC(startVn.getUTCFullYear(), startVn.getUTCMonth(), startVn.getUTCDate() + 6, 23, 59, 59));
    prevStartVn = new Date(Date.UTC(startVn.getUTCFullYear(), startVn.getUTCMonth(), startVn.getUTCDate() - 7, 0, 0, 0));
    prevEndVn = new Date(Date.UTC(startVn.getUTCFullYear(), startVn.getUTCMonth(), startVn.getUTCDate() - 1, 23, 59, 59));
  } else if (period === 'quarter') {
    const qStartMonth = Math.floor(m / 3) * 3;
    startVn = new Date(Date.UTC(y, qStartMonth, 1, 0, 0, 0));
    endVn = new Date(Date.UTC(y, qStartMonth + 3, 0, 23, 59, 59));
    prevStartVn = new Date(Date.UTC(y, qStartMonth - 3, 1, 0, 0, 0));
    prevEndVn = new Date(Date.UTC(y, qStartMonth, 0, 23, 59, 59));
  } else if (period === 'year') {
    startVn = new Date(Date.UTC(y, 0, 1, 0, 0, 0));
    endVn = new Date(Date.UTC(y, 11, 31, 23, 59, 59));
    prevStartVn = new Date(Date.UTC(y - 1, 0, 1, 0, 0, 0));
    prevEndVn = new Date(Date.UTC(y - 1, 11, 31, 23, 59, 59));
  } else {
    startVn = new Date(Date.UTC(y, m, 1, 0, 0, 0));
    endVn = new Date(Date.UTC(y, m + 1, 0, 23, 59, 59));
    prevStartVn = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
    prevEndVn = new Date(Date.UTC(y, m, 0, 23, 59, 59));
  }

  const yoyStartVn = new Date(Date.UTC(startVn.getUTCFullYear() - 1, startVn.getUTCMonth(), startVn.getUTCDate(), 0, 0, 0));
  const yoyEndVn = new Date(Date.UTC(endVn.getUTCFullYear() - 1, endVn.getUTCMonth(), endVn.getUTCDate(), 23, 59, 59));

  const toUtcIso = (d: Date) => new Date(d.getTime() - 7 * 3600 * 1000).toISOString();
  const daysTotalInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

  return {
    startIso: toUtcIso(startVn),
    endIso: toUtcIso(endVn),
    prevStartIso: toUtcIso(prevStartVn),
    prevEndIso: toUtcIso(prevEndVn),
    yoyStartIso: toUtcIso(yoyStartVn),
    yoyEndIso: toUtcIso(yoyEndVn),
    daysElapsed: Math.max(1, day),
    daysTotalInMonth,
  };
}

function pctDelta(curr: number, prev: number): number {
  if (prev === 0) return curr > 0 ? 100 : 0;
  return Math.round(((curr - prev) / prev) * 100);
}

/**
 * Computes full Cash Flow Analytics strictly excluding internal transfers (tx_type === 'transfer').
 */
export function computeCashFlowAnalytics(params: {
  transactions: FinanceTransactionRecord[];
  accounts: FinancialAccountRecord[];
  categories: FinanceCategoryRecord[];
  assets: AssetRecord[];
  debts: DebtRecord[];
  bills: BillRecord[];
  recurring: RecurringTransactionRecord[];
  snapshots?: Array<{ snapshot_date: string; net_worth: number; total_assets: number; total_debts: number }>;
  period: FinancePeriod;
  accountIdFilter?: string | null;
  now?: Date;
}): CashFlowAnalyticsReport {
  const {
    transactions,
    accounts,
    categories,
    assets,
    debts,
    bills,
    recurring,
    snapshots = [],
    period,
    accountIdFilter,
    now = new Date(),
  } = params;

  const range = getPeriodDateRange(period, now);
  const filteredTxs = accountIdFilter
    ? transactions.filter((t) => t.account_id === accountIdFilter)
    : transactions;

  const categoryMap = new Map(categories.map((c) => [c.id, c]));

  let totalIncome = 0;
  let totalExpense = 0;
  let prevIncome = 0;
  let prevExpense = 0;
  let yoyIncome = 0;
  let yoyExpense = 0;

  const catTotals = new Map<string, number>();
  const seriesMap = new Map<string, { income: number; expense: number }>();

  for (const tx of filteredTxs) {
    // Internal transfers MUST NEVER inflate income or expense totals
    if (tx.tx_type === 'transfer') continue;

    const ts = tx.transacted_at;
    if (ts >= range.startIso && ts <= range.endIso) {
      if (tx.tx_type === 'income') {
        totalIncome += tx.amount;
      } else {
        totalExpense += tx.amount;
        const cKey = tx.category_id || '__uncategorized__';
        catTotals.set(cKey, (catTotals.get(cKey) || 0) + tx.amount);
      }

      const vnDate = new Date(new Date(ts).getTime() + 7 * 3600 * 1000);
      const bucket = period === 'year' || period === 'quarter' ? formatIsoDay(vnDate).slice(0, 7) : formatIsoDay(vnDate);
      const entry = seriesMap.get(bucket) || { income: 0, expense: 0 };
      if (tx.tx_type === 'income') entry.income += tx.amount;
      else entry.expense += tx.amount;
      seriesMap.set(bucket, entry);
    } else if (ts >= range.prevStartIso && ts <= range.prevEndIso) {
      if (tx.tx_type === 'income') prevIncome += tx.amount;
      else prevExpense += tx.amount;
    } else if (ts >= range.yoyStartIso && ts <= range.yoyEndIso) {
      if (tx.tx_type === 'income') yoyIncome += tx.amount;
      else yoyExpense += tx.amount;
    }
  }

  const netCashflow = totalIncome - totalExpense;
  const savingsRate = totalIncome > 0 ? Math.max(-100, Math.min(100, Math.round((netCashflow / totalIncome) * 100))) : 0;

  const spanDays = Math.max(
    1,
    Math.ceil((Math.min(now.getTime(), new Date(range.endIso).getTime()) - new Date(range.startIso).getTime()) / 86_400_000) + 1,
  );
  const avgDailyExpense = Math.round(totalExpense / spanDays);

  const relevantAccounts = accountIdFilter
    ? accounts.filter((a) => a.id === accountIdFilter && !a.is_archived)
    : accounts.filter((a) => !a.is_archived);
  const currentTotalBalance = relevantAccounts.reduce((s, a) => s + a.balance, 0);

  // Forecast remaining days of current month using average daily burn + upcoming unpaid bills/recurring
  const remainingDaysInMonth = Math.max(0, range.daysTotalInMonth - range.daysElapsed);
  const currentMonthRange = getPeriodDateRange('month', now);
  const monthEndDay = currentMonthRange.endIso.slice(0, 10);
  const todayDay = formatIsoDay(new Date(now.getTime() + 7 * 3600 * 1000));

  let monthSpentSoFar = 0;
  for (const tx of filteredTxs) {
    if (tx.tx_type === 'expense' && tx.transacted_at >= currentMonthRange.startIso && tx.transacted_at <= now.toISOString()) {
      monthSpentSoFar += tx.amount;
    }
  }
  const monthDailySpend = Math.round(monthSpentSoFar / range.daysElapsed);

  const unpaidUpcomingBills = bills
    .filter((b) => b.status === 'pending' && b.due_date >= todayDay && b.due_date <= monthEndDay)
    .reduce((s, b) => s + b.expected_amount, 0);

  const recurringNetRemaining = recurring
    .filter((r) => r.is_active && r.next_run_date >= todayDay && r.next_run_date <= monthEndDay && r.tx_type !== 'transfer')
    .reduce((s, r) => s + (r.tx_type === 'income' ? r.amount : -r.amount), 0);

  const projectedEomBalance =
    currentTotalBalance - monthDailySpend * remainingDaysInMonth - unpaidUpcomingBills + recurringNetRemaining;

  const series: CashFlowSeriesPoint[] = Array.from(seriesMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, vals]) => ({
      bucket,
      label: bucket.length === 7 ? `T${bucket.slice(5)}/${bucket.slice(2, 4)}` : `${bucket.slice(8)}/${bucket.slice(5, 7)}`,
      income: vals.income,
      expense: vals.expense,
      net: vals.income - vals.expense,
    }));

  const categoryBreakdown: CashFlowCategorySlice[] = Array.from(catTotals.entries())
    .map(([catId, amount]) => {
      const cat = catId === '__uncategorized__' ? undefined : categoryMap.get(catId);
      return {
        category_id: cat ? cat.id : null,
        category_name: cat ? cat.name : 'Chưa phân loại',
        color: cat ? cat.color : '#64748b',
        amount,
        percentage: totalExpense > 0 ? Math.round((amount / totalExpense) * 100) : 0,
      };
    })
    .sort((a, b) => b.amount - a.amount);

  const standaloneAssetsValue = assets.filter((a) => !a.linked_account_id).reduce((s, a) => s + a.current_value, 0);
  const payableDebt = debts
    .filter((d) => d.direction === 'payable' && d.status === 'active')
    .reduce((s, d) => s + d.current_balance, 0);
  const receivableDebt = debts
    .filter((d) => d.direction === 'receivable' && d.status === 'active')
    .reduce((s, d) => s + d.current_balance, 0);

  const currentNetWorth = currentTotalBalance + standaloneAssetsValue + receivableDebt - payableDebt;
  const netWorthTrend =
    snapshots.length > 0
      ? snapshots.map((s) => ({
          date: s.snapshot_date,
          net_worth: s.net_worth,
          total_assets: s.total_assets,
          total_debts: s.total_debts,
        }))
      : [
          {
            date: todayDay,
            net_worth: currentNetWorth,
            total_assets: currentTotalBalance + standaloneAssetsValue + receivableDebt,
            total_debts: payableDebt,
          },
        ];

  return {
    period,
    date_from: range.startIso,
    date_to: range.endIso,
    total_income: totalIncome,
    total_expense: totalExpense,
    net_cashflow: netCashflow,
    savings_rate_pct: savingsRate,
    avg_daily_expense: avgDailyExpense,
    projected_eom_balance: projectedEomBalance,
    current_total_balance: currentTotalBalance,
    previous_period: {
      income: prevIncome,
      expense: prevExpense,
      net: prevIncome - prevExpense,
      income_change_pct: pctDelta(totalIncome, prevIncome),
      expense_change_pct: pctDelta(totalExpense, prevExpense),
    },
    year_over_year: {
      prev_year_income: yoyIncome,
      prev_year_expense: yoyExpense,
      income_change_pct: pctDelta(totalIncome, yoyIncome),
      expense_change_pct: pctDelta(totalExpense, yoyExpense),
    },
    series,
    category_breakdown: categoryBreakdown,
    net_worth_trend: netWorthTrend,
  };
}
