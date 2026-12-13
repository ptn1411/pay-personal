import { findBank } from './banks';

const utf8Encoder = new TextEncoder();

/**
 * EMVCo CRC-16/CCITT-FALSE (Tag 63)
 * Polynomial: 0x1021, Initial value: 0xFFFF
 */
export function crc16(data: string): string {
  let crc = 0xffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function formatTLV(tag: string, value: string | number | null | undefined): string {
  if (value === undefined || value === null || value === '') return '';
  const strVal = String(value);
  const byteLen = utf8Encoder.encode(strVal).length;
  return `${tag}${String(byteLen).padStart(2, '0')}${strVal}`;
}

export interface VietQRPayloadParams {
  bin: string;
  accountNumber: string;
  amount?: number | string | null;
  addInfo?: string | null;
  serviceCode?: 'QRIBFTTC' | 'QRIBFTTA';
}

export function normalizeAccountNumber(raw: string | number | null | undefined): string {
  return String(raw ?? '').replace(/[\s\u00A0\-.]+/g, '');
}

export interface SavedBankAccountCandidate {
  bank_code: string;
  bank_name?: string | null;
  account_number: string;
  aliases?: string[];
  is_default?: boolean;
}

export function foldAccountAlias(raw: string | null | undefined): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

const accountMask = /^(\d*)[xX*]+(\d*)$/;

export function parseAccountAliases(raw: unknown): string[] {
  const error = 'Mỗi bí danh cần có chữ, từ 2 đến 60 ký tự, tối đa 20 bí danh và không được là số tài khoản bị che.';
  const out = new Map<string, string>();
  for (const value of Array.isArray(raw) ? raw : [raw]) {
    if (typeof value !== 'string') throw new Error(error);
    for (const part of value.split(/[,;\r\n]+/)) {
      const alias = part.replace(/\s+/g, ' ').trim();
      if (!alias) continue;
      const key = foldAccountAlias(alias);
      if (key.length < 2 || !/[a-z]/.test(key) || [...alias].length > 60 || accountMask.test(normalizeAccountNumber(alias))) {
        throw new Error(error);
      }
      if (!out.has(key)) out.set(key, alias);
      if (out.size > 20) throw new Error(error);
    }
  }
  return [...out.values()];
}

// Never use the default account to break a tie or look outside an explicit bank.
export function matchSavedBankAccount<T extends SavedBankAccountCandidate>(
  bankCode: string | null | undefined,
  rawAccountNumber: string | null | undefined,
  savedAccounts: T[],
): T | null {
  const canonical = (code: string) => findBank(code)?.code || code.trim().toUpperCase();
  const code = canonical(bankCode || '');
  const number = normalizeAccountNumber(rawAccountNumber);
  if (code === 'CASH' || !number || !savedAccounts.length) return null;
  const unknownBank = !code || code === 'OTHER';
  const candidates = savedAccounts.filter((a) => unknownBank || a.bank_code === code || canonical(a.bank_code) === code);
  const unique = (hits: T[]) => hits.length === 1 ? hits[0] : null;
  const exact = candidates.filter((a) => normalizeAccountNumber(a.account_number) === number);
  if (exact.length) return unknownBank ? null : unique(exact);
  const mask = number.match(accountMask);
  if (mask) {
    const [, prefix, suffix] = mask;
    const visible = prefix.length + suffix.length;
    if (unknownBank || visible < 3) return null;
    return unique(candidates.filter((a) => {
      const n = normalizeAccountNumber(a.account_number);
      return n.length > visible && n.startsWith(prefix) && n.endsWith(suffix);
    }));
  }
  if (/^\d+$/.test(number)) {
    if (unknownBank || number.length < 3 || number.length > 6) return null;
    return unique(candidates.filter((a) => normalizeAccountNumber(a.account_number).endsWith(number)));
  }
  const key = foldAccountAlias(number);
  if (key.length < 2 || !/[a-z]/.test(key)) return null;
  return unique(candidates.filter((a) => a.aliases?.some((alias) => foldAccountAlias(alias) === key)));
}

/**
 * Generates an EMVCo NAPAS 247 VietQR string for local QR rendering (no third-party API required).
 */
export function generateVietQRPayload({
  bin,
  accountNumber,
  amount,
  addInfo,
  serviceCode = 'QRIBFTTA',
}: VietQRPayloadParams): string {
  const cleanBin = String(bin || '').trim();
  const cleanAcc = normalizeAccountNumber(accountNumber);
  if (!cleanBin || !cleanAcc) {
    throw new Error('Thiếu mã BIN ngân hàng hoặc Số tài khoản');
  }

  const numericAmount = amount !== undefined && amount !== null && amount !== '' ? Math.round(Number(amount)) : 0;
  const hasDynamicAmount = Number.isFinite(numericAmount) && numericAmount > 0;

  let payload = formatTLV('00', '01');
  payload += formatTLV('01', hasDynamicAmount ? '12' : '11');

  const napasGuid = formatTLV('00', 'A000000727');
  const beneficiary = formatTLV('00', cleanBin) + formatTLV('01', cleanAcc);
  const paymentNetwork = formatTLV('01', beneficiary);
  const service = formatTLV('02', serviceCode);
  payload += formatTLV('38', napasGuid + paymentNetwork + service);

  payload += formatTLV('53', '704');
  if (hasDynamicAmount) {
    payload += formatTLV('54', String(numericAmount));
  }
  payload += formatTLV('58', 'VN');

  const cleanInfo = addInfo
    ? addInfo
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .replace(/[^A-Za-z0-9 _.-]/g, '')
        .trim()
        .slice(0, 50)
    : '';
  if (cleanInfo) {
    payload += formatTLV('62', formatTLV('08', cleanInfo));
  }

  payload += '6304';
  return payload + crc16(payload);
}

export function buildVietQRImageUrl(params: {
  bankCode: string;
  accountNumber: string;
  accountHolder?: string;
  amount?: number | null;
  addInfo?: string | null;
  template?: 'compact2' | 'compact' | 'qr_only' | 'print';
}): string {
  const bank = findBank(params.bankCode);
  const code = bank?.code || params.bankCode.trim().toUpperCase();
  const tpl = params.template || 'compact2';
  const base = `https://img.vietqr.io/image/${encodeURIComponent(code)}-${encodeURIComponent(normalizeAccountNumber(params.accountNumber))}-${tpl}.png`;
  const qs = new URLSearchParams();
  if (params.amount && params.amount > 0) qs.set('amount', String(Math.round(params.amount)));
  if (params.addInfo?.trim()) qs.set('addInfo', params.addInfo.trim());
  if (params.accountHolder?.trim()) qs.set('accountName', params.accountHolder.trim());
  const query = qs.toString();
  return query ? `${base}?${query}` : base;
}

const vndNumber = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 0 });

export function formatVND(amount: number | string | null | undefined): string {
  return `${vndNumber.format(Number(amount) || 0)}₫`;
}

/**
 * Returns up to 4 smart thousand-VND multiples when the user types a short prefix
 * (e.g. 35 -> [35_000, 350_000, 3_500_000, 35_000_000]; 125 -> [125_000, 1_250_000, 12_500_000, 125_000_000]).
 * Returns [] once a normal full amount (>= 10_000 aligned to 1_000) or 0 is already chosen.
 */
export function getSmartVndSuggestions(rawAmount: number): number[] {
  const n = Math.floor(Number(rawAmount) || 0);
  if (n <= 0) return [];
  if (n >= 10_000 && (n >= 100_000 || n % 1_000 === 0)) return [];

  const multipliers = [10, 100, 1_000, 10_000, 100_000, 1_000_000];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const m of multipliers) {
    const candidate = n * m;
    if (candidate >= 1_000 && candidate <= 500_000_000 && candidate % 1_000 === 0 && candidate !== n) {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        out.push(candidate);
        if (out.length === 4) break;
      }
    }
  }
  return out;
}
