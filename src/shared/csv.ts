export function stripCsvFormulaPrefix(raw: string): string {
  const s = raw.trim();
  if (s.startsWith("'") && /^'[=+\-@\t\r\n ]/.test(s)) {
    return s.slice(1).trim();
  }
  return s;
}

export function parseCsvRows(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/, 1)[0].replace(/"(?:[^"]|"")*"/g, '');
  const delimiter = first.split(';').length > first.split(',').length ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(stripCsvFormulaPrefix(field));
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(stripCsvFormulaPrefix(field));
      field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(stripCsvFormulaPrefix(field));
      field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  if (inQuotes) throw new Error('CSV thiếu dấu đóng ngoặc kép.');
  if (field.length > 0 || row.length > 0) {
    row.push(stripCsvFormulaPrefix(field));
    if (row.some((c) => c !== '')) rows.push(row);
  }

  return rows;
}

export function normalizeCsvHeader(h: string): string {
  return h
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
