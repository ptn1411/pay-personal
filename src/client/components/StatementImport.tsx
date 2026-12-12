import React, { useEffect, useState } from 'react';
import { api, requestJson } from '../api';
import { parseCsvRows } from '../../shared/csv';
import { autoMap, fields, parseStatement, type Mapping, type Review } from '../../shared/statement';
import { formatVND } from '../../shared/vietqr';
import type { BankAccountRecord } from '../../shared/types';
import { downloadFile } from './DataPanel';

type Sheet = { name: string; rows: string[][] };
export function StatementImport({ onChanged }: { onChanged: () => void }) {
  const [accounts, setAccounts] = useState<BankAccountRecord[]>([]);
  const [id, setId] = useState('');
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [index, setIndex] = useState(0);
  const [map, setMap] = useState(autoMap([]));
  const [review, setReview] = useState<Review[]>([]);
  const [approved, setApproved] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const account = accounts.find((a) => String(a.id) === id);
  const rows = sheets[index]?.rows;
  const selected = review.flatMap((r) => (r.row && (!r.duplicate || approved.includes(r.line)) ? [r.row] : []));
  const skipped = review.filter((r) => r.error || r.duplicate);
  const total = (type: string) =>
    formatVND(selected.reduce((sum, r) => (r.type === type ? sum + r.amount : sum), 0));
  useEffect(() => {
    api
      .listBankAccounts()
      .then((r) => setAccounts(r.data))
      .catch(() => setMessage('Không tải được tài khoản.'));
  }, []);

  function reset() {
    setReview([]);
    setApproved([]);
    setMessage('');
  }
  function selectSheet(all: Sheet[], pos: number) {
    reset();
    setIndex(pos);
    setSheets(all);
    setMap(autoMap(all[pos]?.rows[0] || []));
  }
  async function run(task: () => Promise<void>) {
    setBusy(true);
    setMessage('');
    try {
      await task();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function choose(file: File) {
    selectSheet([], 0);
    if (file.size > 5_000_000) throw Error('Tệp vượt 5 MB.');
    const all = /\.xlsx$/i.test(file.name)
      ? await (await import('../xlsx-reader')).parseXlsxSheets(await file.arrayBuffer())
      : [{ name: file.name, rows: parseCsvRows(await file.text()) }];
    if (!all.length || !all.some((s) => s.rows.length > 1)) throw Error('Không có dữ liệu ngoài dòng tiêu đề.');
    selectSheet(
      all,
      all.findIndex((s) => s.rows.length > 1),
    );
  }
  async function send(commit: boolean) {
    if (!account || !rows) return;
    const parsed = commit ? review : parseStatement(rows.slice(1), map, account.bank_code, account.account_number);
    const valid = parsed.flatMap((r) => (r.row ? [r.row] : []));
    if (!valid.length) {
      setReview(parsed);
      return;
    }
    const result = await requestJson<{ review: Review[]; inserted: number; skipped: number }>(
      '/api/transactions/import',
      {
        method: 'POST',
        body: JSON.stringify({
          rows: commit ? selected : valid,
          accountId: account.id,
          number: account.account_number,
          bank: account.bank_code,
          commit,
          approved,
        }),
      },
    );
    if (commit) {
      reset();
      setMessage(
        `Đã nhập ${result.inserted} dòng, bỏ qua ${parsed.length - result.inserted} dòng. Lọc nguồn Sao kê để đối chiếu.`,
      );
      onChanged();
    } else {
      const checked = new Map(result.review.map((r) => [r.line, r.duplicate]));
      setReview(parsed.map((r) => ({ ...r, duplicate: checked.get(r.line) })));
      setApproved([]);
    }
  }
  return (
    <section className="panel panel-body ledger-panel">
      <h2>Nhập sao kê ngân hàng</h2>
      <p className="panel-sub">
        CSV hoặc XLSX, tối đa 5.000 dòng mỗi lô. Dòng đầu là tiêu đề. Ngày theo giờ Việt Nam. Tiền âm là chi. Giao
        dịch cũ không phát loa hay gửi báo đơn.
      </p>
      <fieldset disabled={busy} className="ledger-panel">
        <div className="ledger-actions">
          <button
            className="btn"
            onClick={() =>
              downloadFile(
                'mau-sao-ke.csv',
                '\uFEFFNgày giao dịch;Số tiền;Nội dung;Mã tham chiếu\n12/12/2026;250000;Ví dụ;DEMO01\n',
                'text/csv',
              )
            }
          >
            Tải mẫu
          </button>
          <input
            type="file"
            aria-label="Tệp sao kê"
            accept=".xlsx,.csv"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void run(() => choose(file));
            }}
          />
          <select
            className="select"
            aria-label="Tài khoản nhập"
            value={id}
            onChange={(e) => {
              reset();
              setId(e.target.value);
            }}
          >
            <option value="">Chọn tài khoản ngân hàng</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.bank_code} · {a.account_number}
              </option>
            ))}
          </select>
        </div>
        {sheets.length > 1 && (
          <select
            className="select"
            aria-label="Trang tính"
            value={index}
            onChange={(e) => selectSheet(sheets, Number(e.target.value))}
          >
            {sheets.map((s, i) => (
              <option key={i} value={i}>
                {s.name}
              </option>
            ))}
          </select>
        )}
        {rows && rows.length < 2 && <p role="status">Trang này không có dòng dữ liệu. Hãy chọn trang khác.</p>}
        {rows && rows.length > 1 && (
          <>
            <div className="ledger-fields">
              {(Object.keys(fields) as (keyof Mapping)[]).map((key) => (
                <label key={key}>
                  {fields[key][0]}
                  <select
                    className="select"
                    value={map[key]}
                    onChange={(e) => {
                      reset();
                      setMap({ ...map, [key]: Number(e.target.value) });
                    }}
                  >
                    <option value={-1}>Bỏ qua</option>
                    {rows[0]?.map((h, i) => (
                      <option key={i} value={i}>
                        {h || 'Cột ' + (i + 1)}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
            <button className="btn" disabled={!account} onClick={() => run(() => send(false))}>
              Xem trước {rows.length - 1} dòng
            </button>
          </>
        )}
        {!!review.length && (
          <>
            <strong>
              {selected.length} sẽ nhập · {review.length - selected.length} bỏ qua · Thu {total('credit')} · Chi{' '}
              {total('debit')}
            </strong>
            <div className="ledger-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Dòng</th>
                    <th>Ngày</th>
                    <th>Nội dung</th>
                    <th>Số tiền</th>
                    <th>Kiểm tra</th>
                  </tr>
                </thead>
                <tbody>
                  {review.map((r) => (
                    <tr key={r.line}>
                      <td>{r.line}</td>
                      <td>
                        {r.row && new Date(r.row.date).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}
                      </td>
                      <td>
                        {r.row?.memo} {r.row?.ref}
                      </td>
                      <td>{r.row && formatVND(r.row.amount * (r.row.type === 'credit' ? 1 : -1))}</td>
                      <td>
                        {r.error ||
                          (r.duplicate === 'certain' ? (
                            'Trùng · bỏ qua'
                          ) : r.duplicate === 'possible' ? (
                            <label>
                              <input
                                type="checkbox"
                                checked={approved.includes(r.line)}
                                onChange={(e) =>
                                  setApproved(
                                    e.target.checked
                                      ? [...approved, r.line]
                                      : approved.filter((n) => n !== r.line),
                                  )
                                }
                              />{' '}
                              Nghi trùng · vẫn nhập
                            </label>
                          ) : (
                            'Hợp lệ'
                          ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="ledger-actions">
              <button
                className="btn btn-primary"
                disabled={!selected.length}
                onClick={() => run(() => send(true))}
              >
                Nhập {selected.length} dòng
              </button>
              {!!skipped.length && (
                <button
                  className="btn"
                  onClick={() =>
                    downloadFile(
                      'kiem-tra-sao-ke.csv',
                      '\uFEFFDòng;Kết quả\n' +
                        skipped
                          .map(
                            (r) => `${r.line};${r.error || (r.duplicate === 'certain' ? 'Trùng' : 'Nghi trùng')}`,
                          )
                          .join('\n'),
                      'text/csv',
                    )
                  }
                >
                  Tải danh sách cần kiểm tra
                </button>
              )}
            </div>
          </>
        )}
      </fieldset>
      {busy && <p role="status">Đang xử lý sao kê…</p>}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
