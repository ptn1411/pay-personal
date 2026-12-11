import { describe, expect, it } from 'vitest';
import { matchSavedBankAccount, parseAccountAliases } from '../src/shared/vietqr';

describe('bank account aliases', () => {
  const a = { bank_code: 'VCB', account_number: '0012345678', aliases: ['Quỹ chung', 'Đi chợ'], is_default: true };
  const b = { bank_code: 'VCB', account_number: '0099945678', aliases: ['Đi chợ'] };
  const c = { bank_code: 'ACB', account_number: '1111222233', aliases: ['Quỹ chung'] };
  const saved = [a, b, c];
  const match = (bank: string, value: string | null) => matchSavedBankAccount(bank, value, saved);

  it('deduplicates Vietnamese labels and validates ambiguous input', () => {
    expect(parseAccountAliases(' Quỹ   chung; quy-chung\nĐi chợ,DI CHO')).toEqual(['Quỹ chung', 'Đi chợ']);
    expect(parseAccountAliases(['Ví chính', 'vi.chinh'])).toEqual(['Ví chính']);
    expect(parseAccountAliases('')).toEqual([]);
    for (const invalid of ['123', 'x123', '***456', 'x', 'a'.repeat(61), Array.from({ length: 21 }, (_, i) => 'Ví' + i)]) {
      expect(() => parseAccountAliases(invalid)).toThrow();
    }
  });

  it('respects the bank, including aliases for the bank itself', () => {
    expect(match('Vietcombank', 'quy-chung')).toBe(a);
    expect(match('ACB', 'Quy Chung')).toBe(c);
    expect(match('TPB', 'Quy Chung')).toBeNull();
    expect(match('ACB', 'di cho')).toBeNull();
    expect(match('CASH', 'Quỹ chung')).toBeNull();
    expect(match('OTHER', 'Quỹ chung')).toBeNull();
    expect(matchSavedBankAccount('OTHER', 'đi chợ', [a, c])).toBe(a);
    expect(matchSavedBankAccount('XYZ', 'đi chợ', [a])).toBeNull();
  });

  it('never breaks ties using default status, order or a suffix', () => {
    for (const raw of ['đi chợ', 'xxxx5678', '5678', null]) expect(match('VCB', raw)).toBeNull();
    expect(match('VCB', '00.1234.5678')).toBe(a);
    expect(match('VCB', '009***78')).toBe(b);
    expect(match('ACB', '2233')).toBe(c);
    expect(match('OTHER', '2233')).toBeNull();
    const named = { bank_code: 'VCB', account_number: 'quychung' };
    expect(matchSavedBankAccount('VCB', 'quychung', [a, named])).toBe(named);
  });
});
