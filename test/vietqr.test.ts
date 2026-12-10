import { describe, expect, it } from 'vitest';
import {
  crc16,
  generateVietQRPayload,
  buildVietQRImageUrl,
  getSmartVndSuggestions,
  matchSavedBankAccount,
  parseAccountAliases, normalizeAccountNumber,
} from '../src/shared/vietqr';
import { findBank, VIETQR_BANKS } from '../src/shared/banks';
import { renderVietQrPng } from '../src/worker/qr-png';
import QRCode from 'qrcode';

describe('VietQR & Banks Catalog', () => {
  it('resolves major Vietnamese banks by code, shortName, or BIN', () => {
    expect(VIETQR_BANKS.length).toBeGreaterThanOrEqual(35);
    expect(findBank('TPB')?.bin).toBe('970423');
    expect(findBank('Vietcombank')?.code).toBe('VCB');
    expect(findBank('970416')?.code).toBe('ACB');
    expect(findBank('Cake by VPBank')?.code).toBe('CAKE');
  });

  it('generates valid EMVCo NAPAS247 QR strings with accurate CRC16', () => {
    const dynamicQr = generateVietQRPayload({
      bin: '970423',
      accountNumber: '1234567890',
      amount: 150000,
      addInfo: 'DH1024',
    });
    expect(dynamicQr.startsWith('000201010212')).toBe(true);
    expect(dynamicQr).toContain('A000000727');
    expect(dynamicQr).toContain('1234567890');
    expect(dynamicQr).toContain('5406150000');
    expect(dynamicQr).toContain('0806DH1024');
    // Verify trailing CRC16 matches payload prefix including '6304'
    const bodyWithoutCrc = dynamicQr.slice(0, -4);
    const expectedCrc = crc16(bodyWithoutCrc);
    expect(dynamicQr.slice(-4)).toBe(expectedCrc);
  });

  it('generates static QR (tag 01 = 11) when amount is omitted or zero', () => {
    const staticQr = generateVietQRPayload({
      bin: '970416',
      accountNumber: '10203040',
    });
    expect(staticQr.startsWith('000201010211')).toBe(true);
  });

  it('builds VietQR image URL with query params', () => {
    const url = buildVietQRImageUrl({
      bankCode: 'ACB',
      accountNumber: '10203040',
      accountHolder: 'NGUYEN VAN A',
      amount: 50000,
      addInfo: 'DH999',
    });
    expect(url).toContain('https://img.vietqr.io/image/ACB-10203040-compact2.png');
    expect(url).toContain('amount=50000');
    expect(url).toContain('addInfo=DH999');
  });

  it('suggests scaled VND amounts for short prefixes and omits already-aligned full amounts', () => {
    expect(getSmartVndSuggestions(35)).toEqual([35_000, 350_000, 3_500_000, 35_000_000]);
    expect(getSmartVndSuggestions(125)).toEqual([125_000, 1_250_000, 12_500_000, 125_000_000]);
    expect(getSmartVndSuggestions(5)).toEqual([5_000, 50_000, 500_000, 5_000_000]);
    expect(getSmartVndSuggestions(0)).toEqual([]);
    expect(getSmartVndSuggestions(150_000)).toEqual([]);
  });

  it('normalizes spaces, NBSP, hyphens, and dots in account numbers across VietQR helpers', () => {
    expect(normalizeAccountNumber(' 6923\u00A08686-888. ')).toBe('69238686888');
    expect(normalizeAccountNumber('**** 8686 888')).toBe('****8686888');
    expect(normalizeAccountNumber(null)).toBe('');

    const spaced = generateVietQRPayload({
      bin: '970423',
      accountNumber: '6923 8686 888',
      amount: 10000,
      addInfo: 'TEST',
    });
    const clean = generateVietQRPayload({
      bin: '970423',
      accountNumber: '69238686888',
      amount: 10000,
      addInfo: 'TEST',
    });
    expect(spaced).toBe(clean);

    const spacedImg = buildVietQRImageUrl({
      bankCode: 'TPB',
      accountNumber: '6923 8686 888',
    });
    const cleanImg = buildVietQRImageUrl({
      bankCode: 'TPB',
      accountNumber: '69238686888',
    });
    expect(spacedImg).toBe(cleanImg);
    expect(spacedImg).toContain('/TPB-69238686888-compact2.png');

    const nickQr = generateVietQRPayload({
      bin: '970423',
      accountNumber: 'xinmotnghin',
      amount: 10000,
    });
    expect(nickQr).toContain('QRIBFTTA');
    expect(nickQr).toContain('xinmotnghin');
    expect(nickQr.slice(-4)).toBe(crc16(nickQr.slice(0, -4)));
  });

  it('renders unified qronly PNG with 4-module quiet zone and no center badge', () => {
    const payload = generateVietQRPayload({
      bin: '546034',
      accountNumber: '0901234567',
      amount: 150000,
      addInfo: 'PAY559271 Thanh toan don DH101',
    });
    const png = renderVietQrPng({
      payload,
      template: 'qronly',
      bankCode: 'CAKE',
      accountNumber: '0901234567',
      amount: 150000,
      addInfo: 'PAY559271 Thanh toan don DH101',
    });
    // Valid PNG signature + IHDR width/height
    expect(Array.from(png.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
    const width = dv.getUint32(16);
    const height = dv.getUint32(20);
    const qr = QRCode.create(payload, { errorCorrectionLevel: 'H' });
    const expectedSize = qr.modules.size * 10 + 40 * 2;
    expect(width).toBe(expectedSize);
    expect(height).toBe(expectedSize);
  });

  it('matches masked, short-suffix, and missing account numbers against saved bank_accounts', () => {
    const saved = [
      { bank_code: 'ACB', bank_name: 'ACB', account_number: '1012345699', is_default: false },
      { bank_code: 'TPB', bank_name: 'TPBank', account_number: '00004567890', is_default: true },
      { bank_code: 'VIB', bank_name: 'VIB', account_number: '601704060012345', is_default: false },
      { bank_code: 'VCB', bank_name: 'Vietcombank', account_number: '0011001111111', is_default: true },
      { bank_code: 'VCB', bank_name: 'Vietcombank', account_number: '0011002222222', is_default: false },
    ];

    expect(matchSavedBankAccount('TPB', 'xxxx4567890', saved)?.account_number).toBe('00004567890');
    expect(matchSavedBankAccount('ACB', '10****99', saved)?.account_number).toBe('1012345699');
    expect(matchSavedBankAccount('VIB', '***345', saved)?.account_number).toBe('601704060012345');
    expect(matchSavedBankAccount('VIB', null, saved)?.account_number).toBe('601704060012345');
    expect(matchSavedBankAccount('VCB', null, saved)?.account_number).toBe('0011001111111');
    expect(matchSavedBankAccount('VCB', '2222', saved)?.account_number).toBe('0011002222222');
  });
});

describe('parseAccountAliases & alias matching', () => {
  it('parses comma/semicolon-separated aliases and deduplicates case-insensitively', () => {
    expect(parseAccountAliases('Vi chinh, vi chính; Quy chung,  Chi tieu ')).toEqual([
      'Vi chinh',
      'Quy chung',
      'Chi tieu',
    ]);
  });

  it('matches text-based account alias back to saved numeric account', () => {
    const saved = [
      {
        bank_code: 'CAKE',
        bank_name: 'Cake by VPBank',
        account_number: '123456789',
        aliases: ['ViChinh', 'Quy chung'],
        is_default: false,
      },
    ];
    expect(matchSavedBankAccount('CAKE', 'vi chinh', saved)?.account_number).toBe('123456789');
    expect(matchSavedBankAccount('CAKE', 'QuỹChung', saved)?.account_number).toBe('123456789');
    expect(matchSavedBankAccount('OTHER', 'ViChinh', saved)?.account_number).toBe('123456789');
  });
});
