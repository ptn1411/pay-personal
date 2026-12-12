import { normalizeCsvHeader } from './csv';

export const fields = {
  date: ['Ngày giao dịch', 'Thời gian', 'Ngày', 'date', 'transaction date'],
  amount: ['Số tiền', 'Số tiền (VND)', 'amount'],
  credit: ['Tiền vào', 'Ghi có', 'Thu', 'credit'],
  debit: ['Tiền ra', 'Ghi nợ', 'Chi', 'debit'],
  type: ['Loại', 'Loại giao dịch', 'type'],
  ref: ['Mã tham chiếu', 'Mã giao dịch', 'reference', 'ref'],
  memo: ['Nội dung', 'Diễn giải', 'description'],
  account: ['Số tài khoản', 'STK', 'account'],
  bank: ['Ngân hàng', 'bank'],
  hidden: ['Ẩn khỏi báo cáo', 'hidden'],
};
export type Mapping = Record<keyof typeof fields, number>;
export function autoMap(headers: string[]): Mapping {
  return Object.fromEntries(
    Object.entries(fields).map(([key, aliases]) => [
      key,
      headers.findIndex((h) => aliases.map(normalizeCsvHeader).includes(normalizeCsvHeader(h))),
    ]),
  ) as Mapping;
}

function parseDate(input: string): string {
  if (/^\d{5}(?:\.\d+)?$/.test(input)) {
    const serial = Math.round((Number(input) - 25569) * 86400);
    return new Date((serial - 7 * 3600) * 1000).toISOString();
  }
  const vn = input.replace(
    /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/,
    (_, d, m, y) => `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`,
  );
  if (!/^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(vn)) {
    throw Error('Ngày phải là ngày/tháng/năm hoặc ISO.');
  }
  const iso = vn.length === 10 ? vn + 'T00:00:00' : vn.replace(' ', 'T');
  if (new Date(iso.slice(0, 10)).toISOString().slice(0, 10) !== iso.slice(0, 10))
    throw Error('Ngày không tồn tại.');
  return new Date(/(Z|[+-]\d\d:\d\d)$/.test(iso) ? iso : iso + '+07:00').toISOString();
}

function money(value: string): number {
  if (!value) return 0;
  const clean = value.replace(/\s*(?:₫|VND|đ)$/i, '').trim();
  if (!/^[+-]?(?:\d+|\d{1,3}([., ])\d{3}(?:\1\d{3})*)$/.test(clean))
    throw Error('Số tiền VND không rõ định dạng.');
  const amount = Number(clean.replace(/[., ]/g, ''));
  if (!Number.isSafeInteger(amount)) throw Error('Số tiền quá lớn.');
  return amount;
}

export type StatementRow = {
  line: number;
  amount: number;
  type: 'credit' | 'debit';
  date: string;
  memo: string;
  ref: string;
  hidden: boolean;
};
export type Review = { line: number; row?: StatementRow; error?: string; duplicate?: 'certain' | 'possible' };

export function parseStatement(rows: string[][], map: Mapping, bank: string, account: string): Review[] {
  if (rows.length > 5000 || !rows.length) throw Error('Chọn từ 1 đến 5.000 dòng dữ liệu.');
  const mapped = Object.values(map).filter((i) => i >= 0);
  if (new Set(mapped).size !== mapped.length) throw Error('Không ghép một cột cho hai trường.');
  if (map.date < 0 || (map.amount < 0 && map.credit < 0 && map.debit < 0)) throw Error('Cần ngày và số tiền.');
  if (map.amount >= 0 && (map.credit >= 0 || map.debit >= 0))
    throw Error('Chọn cột số tiền hoặc hai cột thu và chi.');
  return rows.map((cells, i) => {
    const line = i + 2;
    const get = (key: keyof Mapping) => String(cells[map[key]] ?? '').trim();
    try {
      if (
        (get('account') && get('account') !== account) ||
        (get('bank') && get('bank').toUpperCase() !== bank.toUpperCase())
      ) {
        throw Error('Khác ngân hàng hoặc số tài khoản đã chọn.');
      }
      const credit = money(get('credit')),
        debit = money(get('debit'));
      if ((credit && debit) || credit < 0 || debit < 0) throw Error('Cột thu/chi không hợp lệ.');
      const amount = map.amount >= 0 ? money(get('amount')) : credit - debit;
      if (!amount) throw Error('Thiếu số tiền hoặc số tiền bằng 0.');
      const direction = normalizeCsvHeader(get('type'));
      const out = ['chi', 'debit', 'tien ra', 'ghi no'].includes(direction);
      const incoming = ['thu', 'credit', 'tien vao', 'ghi co'].includes(direction);
      if ((direction && !out && !incoming) || (incoming && amount < 0) || (out && credit))
        throw Error('Chiều thu chi mâu thuẫn.');
      const type = out || amount < 0 ? 'debit' : 'credit';
      const memo = get('memo'),
        ref = get('ref');
      if (memo.length > 1000 || ref.length > 128) throw Error('Nội dung hoặc mã tham chiếu quá dài.');
      return {
        line,
        row: {
          line,
          type,
          amount: Math.abs(amount),
          date: parseDate(get('date')),
          memo,
          ref,
          hidden: ['1', 'co', 'true', 'yes'].includes(normalizeCsvHeader(get('hidden'))),
        },
      };
    } catch (err) {
      return { line, error: (err as Error).message };
    }
  });
}
