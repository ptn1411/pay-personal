import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseCsvNumber, parseCsvTable } from '../src/shared/csv';
import { parseXlsxSheets, sheetsToPreciousCsv } from '../src/client/xlsx-reader';
import { buildTransactionWhere } from '../src/worker/db';

function buildMinimalDeflateZip(entries: Array<{ name: string; content: string }>): ArrayBuffer {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const plainBytes = encoder.encode(entry.content);
    const compBytes = new Uint8Array(deflateRawSync(plainBytes));

    const local = new Uint8Array(30 + nameBytes.length + compBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 8, true); // DEFLATE
    lv.setUint32(18, compBytes.length, true);
    lv.setUint32(22, plainBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(compBytes, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 8, true); // DEFLATE
    cv.setUint32(20, compBytes.length, true);
    cv.setUint32(24, plainBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const p of localParts) {
    out.set(p, cursor);
    cursor += p.length;
  }
  for (const p of centralParts) {
    out.set(p, cursor);
    cursor += p.length;
  }
  out.set(eocd, cursor);
  return out.buffer;
}

describe('csv parser helpers', () => {
  it('parses UTF-8 BOM, quoted commas, and formula-escaped strings', () => {
    const csv = '\uFEFFID,Thời gian,Ngân hàng,Loại,Số tiền (VND),Nội dung\r\n'
      + '12,2026-12-11T10:00:00+07:00,VCB,Thu (+),250000,"\'+Chuyển khoản, ăn trưa"\r\n'
      + '13,2026-12-11T11:00:00+07:00,TPB,Chi (-),120.000,"Mua ""cà phê"""\r\n';
    const parsed = parseCsvTable(csv);
    expect(parsed.normalizedHeaders).toEqual(['id', 'thoi gian', 'ngan hang', 'loai', 'so tien vnd', 'noi dung']);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0][5]).toBe('+Chuyển khoản, ăn trưa');
    expect(parsed.rows[1][5]).toBe('Mua "cà phê"');
    expect(parseCsvNumber(parsed.rows[0][4])).toBe(250000);
    expect(parseCsvNumber(parsed.rows[1][4])).toBe(120000);
  });
});

describe('xlsx-reader DEFLATE & Tich Chi conversion', () => {
  it('decompresses DEFLATE-encoded .xlsx sheets without hanging and maps to precious CSV', async () => {
    const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Sổ Vàng" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;
    const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`;
    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>Loại</t></si>
  <si><t>Thương hiệu</t></si>
  <si><t>Ngày mua</t></si>
  <si><t>Đơn vị</t></si>
  <si><t>Số lượng</t></si>
  <si><t>Giá mua</t></si>
  <si><t>VÀNG</t></si>
  <si><t>Vàng nhẫn 9999</t></si>
  <si><t>2026-06-15</t></si>
  <si><t>Chỉ</t></si>
</sst>`;
    const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
      <c r="D1" t="s"><v>3</v></c>
      <c r="E1" t="s"><v>4</v></c>
      <c r="F1" t="s"><v>5</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>6</v></c>
      <c r="B2" t="s"><v>7</v></c>
      <c r="C2" t="s"><v>8</v></c>
      <c r="D2" t="s"><v>9</v></c>
      <c r="E2"><v>2</v></c>
      <c r="F2"><v>8500000</v></c>
    </row>
  </sheetData>
</worksheet>`;

    const buf = buildMinimalDeflateZip([
      { name: 'xl/workbook.xml', content: workbookXml },
      { name: 'xl/_rels/workbook.xml.rels', content: relsXml },
      { name: 'xl/sharedStrings.xml', content: sharedStringsXml },
      { name: 'xl/worksheets/sheet1.xml', content: sheet1Xml },
    ]);

    let supportsDeflateRaw = false;
    try {
      new DecompressionStream('deflate-raw' as CompressionFormat);
      supportsDeflateRaw = true;
    } catch {
      supportsDeflateRaw = false;
    }
    const sheets = await parseXlsxSheets(
      buf,
      supportsDeflateRaw ? undefined : async (data) => new Uint8Array(inflateRawSync(data)),
    );
    expect(sheets).toHaveLength(1);
    expect(sheets[0].name).toBe('Sổ Vàng');
    expect(sheets[0].rows[1]).toEqual(['VÀNG', 'Vàng nhẫn 9999', '2026-06-15', 'Chỉ', '2', '8500000']);

    const csv = sheetsToPreciousCsv(sheets);
    const parsed = parseCsvTable(csv);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toEqual([
      '2026-06-15',
      'VÀNG',
      'Mua',
      'Vàng nhẫn 9999',
      '2',
      'Chỉ',
      '8500000',
      '',
    ]);
  });
});

describe('multi-tag transaction filtering', () => {
  it('builds SQL IN clause when multiple tag_ids are provided', () => {
    const res = buildTransactionWhere({ tag_ids: [2, 5, 9] });
    expect(res.whereSql).toContain('tag_id IN (?, ?, ?)');
    expect(res.params).toEqual([2, 5, 9]);
  });

  it('supports single tag_id fallback', () => {
    const res = buildTransactionWhere({ tag_id: 4 });
    expect(res.whereSql).toContain('tag_id = ?');
    expect(res.params).toEqual([4]);
  });
});
