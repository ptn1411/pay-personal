export function stripCsvFormulaPrefix(raw: string): string {
  const s = raw.trim();
  if (s.startsWith("'") && /^'[=+\-@\t\r\n ]/.test(s)) {
    return s.slice(1).trim();
  }
  return s;
}

export function parseCsvRows(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, '');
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
    } else if (ch === ',') {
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

export function parseCsvNumber(raw: string | undefined): number {
  if (!raw) return Number.NaN;
  const s = stripCsvFormulaPrefix(raw).replace(/[₫đ\s]/gi, '');
  if (!s) return Number.NaN;
  // Handle Vietnamese thousands separators like 1.500.000 or 1,500,000
  if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) {
    return Number(s.replace(/\./g, ''));
  }
  if (/^-?\d{1,3}(,\d{3})+$/.test(s)) {
    return Number(s.replace(/,/g, ''));
  }
  return Number(s.replace(/,/g, '.'));
}

export function parseCsvTable(rawText: string): {
  headers: string[];
  normalizedHeaders: string[];
  rows: string[][];
} {
  const allRows = parseCsvRows(rawText);
  if (allRows.length === 0) {
    return { headers: [], normalizedHeaders: [], rows: [] };
  }
  const headers = allRows[0];
  return {
    headers,
    normalizedHeaders: headers.map(normalizeCsvHeader),
    rows: allRows.slice(1),
  };
}
