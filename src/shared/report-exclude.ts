import type { ReportExcludeRule, TransactionDirection } from './types';

function foldVietnameseForMatch(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ReportExcludeMatchTarget {
  bank_code?: string | null;
  bank_name?: string | null;
  account_number?: string | null;
  sender_name?: string | null;
  order_id?: string | null;
  description?: string | null;
  transaction_type?: TransactionDirection | string | null;
}

export function normalizeReportExcludeRules(raw: unknown): ReportExcludeRule[] {
  if (!Array.isArray(raw)) return [];
  const out: ReportExcludeRule[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const idRaw = String(obj.id || `rule_${i + 1}`).trim().slice(0, 64);
    const id = idRaw && !seen.has(idRaw) ? idRaw : `rule_${i + 1}_${out.length}`;
    seen.add(id);

    const keyword = String(obj.keyword || '').trim().slice(0, 240);
    const bankCode = String(obj.bank_code || '').trim().toUpperCase().slice(0, 32);
    const accountNumber = String(obj.account_number || '').trim().slice(0, 64);
    const txTypeRaw = String(obj.transaction_type || 'all').trim().toLowerCase();
    const transaction_type: 'all' | 'credit' | 'debit' =
      txTypeRaw === 'credit' || txTypeRaw === 'debit' ? txTypeRaw : 'all';

    if (!keyword && !bankCode && !accountNumber) continue;

    const name =
      String(obj.name || '').trim().slice(0, 80) ||
      [keyword, bankCode, accountNumber].filter(Boolean).join(' · ') ||
      `Quy tắc #${out.length + 1}`;

    out.push({
      id,
      name,
      enabled: obj.enabled !== false,
      keyword,
      bank_code: bankCode,
      account_number: accountNumber,
      transaction_type,
    });
    if (out.length >= 50) break;
  }
  return out;
}

export function matchesReportExcludeRule(
  tx: ReportExcludeMatchTarget,
  rule: ReportExcludeRule,
): boolean {
  if (!rule.enabled) return false;
  const keyword = (rule.keyword || '').trim();
  const bankCode = (rule.bank_code || '').trim().toUpperCase();
  const accountNumber = (rule.account_number || '').trim();
  const ruleType = rule.transaction_type || 'all';

  if (!keyword && !bankCode && !accountNumber) return false;

  if (ruleType !== 'all' && String(tx.transaction_type || '').toLowerCase() !== ruleType) {
    return false;
  }

  if (bankCode) {
    const txBankCode = String(tx.bank_code || '').trim().toUpperCase();
    const txBankName = foldVietnameseForMatch(String(tx.bank_name || ''));
    const targetFolded = foldVietnameseForMatch(bankCode);
    if (txBankCode !== bankCode && !txBankName.includes(targetFolded)) {
      return false;
    }
  }

  if (accountNumber) {
    const cleanTargetAcc = foldVietnameseForMatch(accountNumber).replace(/\s+/g, '');
    const cleanTxAcc = foldVietnameseForMatch(String(tx.account_number || '')).replace(/\s+/g, '');
    if (!cleanTxAcc.includes(cleanTargetAcc)) {
      return false;
    }
  }

  if (keyword) {
    const haystack = foldVietnameseForMatch(
      [tx.description, tx.sender_name, tx.order_id, tx.account_number].filter(Boolean).join(' '),
    );
    const terms = keyword
      .split(/[,;\n|]+/)
      .map((t) => foldVietnameseForMatch(t))
      .filter(Boolean);
    if (terms.length === 0 || !terms.some((term) => haystack.includes(term))) {
      return false;
    }
  }

  return true;
}

export function shouldAutoExcludeFromReport(
  tx: ReportExcludeMatchTarget,
  rules: ReportExcludeRule[] | undefined | null,
): boolean {
  if (!rules || rules.length === 0) return false;
  return rules.some((rule) => matchesReportExcludeRule(tx, rule));
}
