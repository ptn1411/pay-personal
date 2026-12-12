import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseXlsxSheets } from '../src/client/xlsx-reader';
import { autoMap, parseStatement } from '../src/shared/statement';

describe('Excel bank statements', () => {
  it('reads a Vietnamese multi-sheet workbook with numeric dates and text account numbers', async () => {
    const bytes = readFileSync(new URL('./fixtures/sao-ke-mau.xlsx', import.meta.url));
    // Older Node 22 builds lack the browser's deflate-raw stream.
    let inflate;
    try {
      new DecompressionStream('deflate-raw');
    } catch {
      inflate = async (compressed: Uint8Array) => inflateRawSync(compressed);
    }
    const sheets = await parseXlsxSheets(new Uint8Array(bytes).buffer, inflate);
    expect(sheets.map((sheet) => sheet.name)).toEqual(['Mẫu', 'Thu & Chi']);
    const [headers, ...rows] = sheets[1].rows;
    expect(headers).toEqual(['Ngày', 'Số tiền', 'Nội dung', 'Mã tham chiếu', 'STK']);
    const result = parseStatement(rows, autoMap(headers), 'VCB', '0000123401');
    expect(result[0].row).toMatchObject({
      amount: 300000,
      type: 'credit',
      date: '2026-12-12T05:00:00.000Z',
      memo: 'Đơn mới',
    });
    expect(result[1].row).toMatchObject({ amount: 40000, type: 'debit', memo: 'Cước giao hàng' });
    expect(result[2].row?.ref).toBe('DEMO03');
  });

  it('reports an invalid workbook instead of displaying an empty sheet', async () => {
    await expect(parseXlsxSheets(new ArrayBuffer(0))).rejects.toThrow(/xlsx/);
  });
});
