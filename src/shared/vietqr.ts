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

export function parseAccountAliases(raw: string | string[] | null | undefined): string[] {
  const parts = Array.isArray(raw)
    ? raw.map((item) => String(item ?? ''))
    : String(raw ?? '').split(/[,;\n]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    const clean = part.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!clean) continue;
    const key = foldAccountAlias(clean) || clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * Matches a possibly masked (e.g. xxxx4567, 10****99, ***123), aliased (text nickname),
 * or missing account number against the user's configured bank_accounts list.
 */
export function matchSavedBankAccount<T extends SavedBankAccountCandidate>(
  bankCode: string | null | undefined,
  rawAccountNumber: string | null | undefined,
  savedAccounts: T[],
): T | null {
  if (!savedAccounts.length) return null;
  const rawCode = String(bankCode || '').trim();
  const canonicalCode = (findBank(rawCode)?.code || rawCode).toUpperCase();
  if (canonicalCode === 'CASH') return null;

  const rawAcc = normalizeAccountNumber(rawAccountNumber);
  const foldedRaw = foldAccountAlias(rawAccountNumber);

  const matchByAlias = (pool: T[]): T | null => {
    if (!foldedRaw || /^\d+$/.test(foldedRaw)) return null;
    const matched = pool.filter((c) =>
      (c.aliases || []).some((alias) => {
        const foldedAlias = foldAccountAlias(alias);
        return foldedAlias.length >= 2 && foldedAlias === foldedRaw;
      }),
    );
    if (matched.length === 1) return matched[0];
    if (matched.length > 1) return matched.find((c) => Boolean(c.is_default)) || matched[0];
    return null;
  };

  if (!canonicalCode || canonicalCode === 'OTHER') {
    return matchByAlias(savedAccounts);
  }

  const candidates = savedAccounts.filter((acc) => {
    const accCode = (findBank(acc.bank_code)?.code || acc.bank_code || '').toUpperCase();
    return accCode === canonicalCode;
  });
  if (candidates.length === 0) {
    return matchByAlias(savedAccounts);
  }

  if (!rawAcc) {
    if (candidates.length === 1) return candidates[0];
    return candidates.find((c) => Boolean(c.is_default)) || null;
  }

  // 1. Exact match
  const exact = candidates.find((c) => normalizeAccountNumber(c.account_number) === rawAcc);
  if (exact) return exact;

  // 1b. Alias match within same bank (or fallback across saved accounts)
  const aliasHit = matchByAlias(candidates) || matchByAlias(savedAccounts);
  if (aliasHit) return aliasHit;

  // 2. Masked pattern match (e.g. xxxx4567890, 10****99, ***123, 9704****1234)
  if (/[xX*]/.test(rawAcc)) {
    const parts = rawAcc.split(/[xX*]+/).filter(Boolean);
    const visibleChars = parts.join('').replace(/[^0-9A-Za-z]/g, '');
    if (visibleChars.length >= 2) {
      const escaped = rawAcc
        .split(/([xX*]+)/)
        .map((seg) => (/^[xX*]+$/.test(seg) ? '.*' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('');
      const re = new RegExp(`^${escaped}$`, 'i');
      const matched = candidates.filter((c) => re.test(normalizeAccountNumber(c.account_number)));
      if (matched.length === 1) return matched[0];
      if (matched.length > 1) return matched.find((c) => Boolean(c.is_default)) || null;
    }
    return null;
  }

  // 3. Trailing-digits only (e.g. "5678" or "789")
  if (/^\d{3,6}$/.test(rawAcc)) {
    const matched = candidates.filter((c) => {
      const clean = normalizeAccountNumber(c.account_number);
      return clean.length > rawAcc.length && clean.endsWith(rawAcc);
    });
    if (matched.length === 1) return matched[0];
    if (matched.length > 1) return matched.find((c) => Boolean(c.is_default)) || null;
  }

  return null;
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

export function formatVND(amount: number | string | null | undefined): string {
  return new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(Number(amount) || 0);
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
