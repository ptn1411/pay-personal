interface XlsxSheetData {
  name: string;
  rows: string[][];
}

function readUint16LE(buf: Uint8Array, offset: number): number {
  return buf[offset] | (buf[offset + 1] << 8);
}

function readUint32LE(buf: Uint8Array, offset: number): number {
  return (buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16) | (buf[offset + 3] << 24)) >>> 0;
}

async function inflateRaw(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([new Uint8Array(compressed)])
      .stream()
      .pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = stream.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 12_000_000) {
        await reader.cancel();
        throw new Error('Trang Excel quá lớn.');
      }
      chunks.push(new Uint8Array(value));
    }
    return new Uint8Array(await new Blob(chunks).arrayBuffer());
  }
  throw new Error('Trình duyệt không hỗ trợ giải nén file .xlsx (DecompressionStream)');
}

async function unzipXlsxEntries(
  buffer: ArrayBuffer,
  customInflate?: (data: Uint8Array) => Promise<Uint8Array>,
): Promise<Map<string, string>> {
  const bytes = new Uint8Array(buffer);
  const decoder = new TextDecoder('utf-8');
  const entries = new Map<string, string>();

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('File không đúng định dạng .xlsx (ZIP)');
  }

  const totalEntries = readUint16LE(bytes, eocdOffset + 10);
  let cdOffset = readUint32LE(bytes, eocdOffset + 16);

  let remaining = 24_000_000;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (readUint32LE(bytes, cdOffset) !== 0x02014b50) break;
    const method = readUint16LE(bytes, cdOffset + 10);
    const compSize = readUint32LE(bytes, cdOffset + 20);
    const nameLen = readUint16LE(bytes, cdOffset + 28);
    const extraLen = readUint16LE(bytes, cdOffset + 30);
    const commentLen = readUint16LE(bytes, cdOffset + 32);
    const localHeaderOffset = readUint32LE(bytes, cdOffset + 42);
    const name = decoder.decode(bytes.slice(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (!name.endsWith('.xml') && !name.endsWith('.rels')) continue;
    if (readUint32LE(bytes, localHeaderOffset) !== 0x04034b50) continue;

    const lNameLen = readUint16LE(bytes, localHeaderOffset + 26);
    const lExtraLen = readUint16LE(bytes, localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const rawSlice = bytes.slice(dataStart, dataStart + compSize);

    let plain: Uint8Array;
    if (method === 0) {
      plain = rawSlice;
    } else if (method === 8) {
      plain = customInflate ? await customInflate(rawSlice) : await inflateRaw(rawSlice);
    } else {
      continue;
    }
    remaining -= plain.length;
    if (remaining < 0) throw new Error('Tệp Excel sau giải nén quá lớn.');
    entries.set(name, decoder.decode(plain));
  }

  return entries;
}

function colRefToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Za-z]/g, '').toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

function decodeXmlEntities(s: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  // Decode once so a literal &amp;#224; stays text, while &#224; becomes à.
  return s.replace(/&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g, (full, entity: string) => {
    if (entity[0] !== '#') return named[entity];
    const code = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : full;
  });
}

function parseSharedStringsXml(xml: string): string[] {
  const out: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  for (const m of xml.matchAll(siRe)) {
    const inner = m[1];
    const parts: string[] = [];
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    for (const tm of inner.matchAll(tRe)) {
      parts.push(decodeXmlEntities(tm[1]));
    }
    out.push(parts.join(''));
  }
  return out;
}

function parseWorksheetXml(xml: string, sharedStrings: string[]): string[][] {
  const rows: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  for (const rm of xml.matchAll(rowRe)) {
    const rowBody = rm[1];
    const cells: string[] = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    for (const cm of rowBody.matchAll(cellRe)) {
      const attrs = cm[1] || '';
      const body = cm[2] || '';
      const refMatch = attrs.match(/\br="([A-Za-z]+\d+)"/);
      const colIdx = refMatch ? colRefToIndex(refMatch[1]) : cells.length;
      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const cellType = typeMatch ? typeMatch[1] : '';

      let val = '';
      if (cellType === 'inlineStr') {
        const tMatch = body.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/);
        val = tMatch ? decodeXmlEntities(tMatch[1]) : '';
      } else {
        const vMatch = body.match(/<v>([\s\S]*?)<\/v>/);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : '';
        if (cellType === 's') {
          const sIdx = Number(rawV);
          val = Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : '';
        } else {
          val = rawV;
        }
      }

      if (colIdx > 512 || rows.length > 20000) throw new Error('Trang Excel vượt giới hạn.');
      while (cells.length <= colIdx) cells.push('');
      cells[colIdx] = val;
    }
    if (cells.some((c) => c !== '')) {
      rows.push(cells);
    }
  }
  return rows;
}

export async function parseXlsxSheets(
  buffer: ArrayBuffer,
  customInflate?: (data: Uint8Array) => Promise<Uint8Array>,
): Promise<XlsxSheetData[]> {
  const entries = await unzipXlsxEntries(buffer, customInflate);
  const sharedStringsXml = entries.get('xl/sharedStrings.xml') || '';
  const sharedStrings = sharedStringsXml ? parseSharedStringsXml(sharedStringsXml) : [];

  const relsXml = entries.get('xl/_rels/workbook.xml.rels') || '';
  const relMap = new Map<string, string>();
  for (const m of relsXml.matchAll(/<Relationship\b([^>]+?)\/>/g)) {
    const attrs = m[1];
    const id = attrs.match(/\bId="([^"]+)"/)?.[1];
    const target = attrs.match(/\bTarget="([^"]+)"/)?.[1];
    if (id && target) {
      const norm = target.startsWith('/') ? target.slice(1) : target.startsWith('xl/') ? target : `xl/${target}`;
      relMap.set(id, norm);
    }
  }

  const wbXml = entries.get('xl/workbook.xml') || '';
  if (/date1904="(?:1|true)"/.test(wbXml))
    throw new Error('Hãy đổi ngày Excel hệ 1904 sang cột văn bản ngày/tháng/năm.');
  const sheets: XlsxSheetData[] = [];
  for (const m of wbXml.matchAll(/<sheet\b([^>]+?)\/>/g)) {
    const attrs = m[1];
    const name = decodeXmlEntities(attrs.match(/\bname="([^"]+)"/)?.[1] || 'Sheet');
    const rId = attrs.match(/\br:id="([^"]+)"/)?.[1];
    const sheetPath = (rId && relMap.get(rId)) || '';
    const sheetXml = sheetPath ? entries.get(sheetPath) : undefined;
    if (!sheetXml) continue;
    sheets.push({
      name,
      rows: parseWorksheetXml(sheetXml, sharedStrings),
    });
  }

  if (sheets.length === 0) {
    for (const [k, xml] of entries.entries()) {
      if (k.startsWith('xl/worksheets/sheet') && k.endsWith('.xml')) {
        sheets.push({
          name: k,
          rows: parseWorksheetXml(xml, sharedStrings),
        });
      }
    }
  }

  return sheets;
}
