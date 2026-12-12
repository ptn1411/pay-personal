import React, { useEffect, useState } from 'react';
import { Cloud, Download, Shield, Upload } from 'lucide-react';
import { requestJson } from '../api';
import { useToast } from './Toast';
import { allowedHost, domainConfig, type DomainLock } from '../../shared/domain-lock';
import { decryptBackupPayload, encryptBackupPayload, isEncryptedBackupEnvelope } from '../../shared/backup-crypto';
import {
  order,
  resetLabels,
  tableNames,
  totals,
  accountTotals,
  type FullBackupPayload,
  type Snapshot,
  type ResetGroup,
} from '../../shared/ledger-backup';
import { formatVND } from '../../shared/vietqr';
import type { S3BackupObject } from '../../worker/s3-backup';

function post<T>(action: string, body: unknown = {}) {
  return requestJson<T>('/api/data/' + action, { method: 'POST', body: JSON.stringify(body) });
}

export function downloadFile(name: string, content: string, mime = 'application/json') {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function DomainPanel() {
  const host = window.location.hostname;
  const [enabled, setEnabled] = useState(false);
  const [domains, setDomains] = useState(host);
  const [password, setPassword] = useState('');
  const [sample, setSample] = useState(host);
  const [ready, setReady] = useState(false);
  const { notify } = useToast();
  useEffect(() => {
    requestJson<DomainLock>('/api/data/domains')
      .then((lock) => {
        setEnabled(lock.enabled);
        setDomains(lock.domains.join('\n') || host);
        setReady(true);
      })
      .catch(() => notify('Không tải được cấu hình tên miền.', 'error'));
  }, [notify, host]);
  let draft: DomainLock | undefined;
  let error = '';
  try {
    draft = domainConfig({ enabled, domains: domains.split(/[\s,;]+/) }, host);
  } catch (e) {
    error = (e as Error).message;
  }

  return (
    <section className="panel panel-body ledger-panel">
      <h2>
        <Shield size={17} /> Tên miền được phép
      </h2>
      <label>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Chỉ cho phép các
        tên miền đã khai báo
      </label>
      <p className="panel-sub">
        Mỗi dòng một tên miền. *.example.com chỉ áp dụng cho tên miền con. Thêm riêng example.com nếu cần. Kiểm tra
        cả địa chỉ nhận webhook và link thu tiền trước khi bật.
      </p>
      <textarea
        className="input"
        aria-label="Các tên miền"
        rows={3}
        value={domains}
        onChange={(e) => setDomains(e.target.value)}
      />
      <label>
        Thử tên miền
        <input className="input" value={sample} onChange={(e) => setSample(e.target.value)} />
      </label>
      <strong>
        {error || (draft && allowedHost(sample.trim(), draft) ? 'Được phép truy cập' : 'Sẽ bị chặn')}
      </strong>
      <div className="ledger-actions">
        <input
          type="password"
          autoComplete="current-password"
          className="input"
          aria-label="Mật khẩu quản trị tên miền"
          placeholder="Mật khẩu quản trị"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button
          type="button"
          className="btn btn-primary"
          disabled={!ready || !draft || !password}
          onClick={async () => {
            setReady(false);
            try {
              await post('domains', { ...draft, password });
              setPassword('');
              notify('Đã lưu tên miền truy cập.');
            } catch (err) {
              notify((err as Error).message, 'error');
            } finally {
              setReady(true);
            }
          }}
        >
          Lưu tên miền
        </button>
      </div>
    </section>
  );
}

type Preview = { current: FullBackupPayload; next: Snapshot; digest: string };
type Operation = { operation: 'restore'; file: FullBackupPayload } | { operation: 'reset'; groups: ResetGroup[] };

export function DataPanel() {
  const { notify } = useToast();
  const [passphrase, setPassphrase] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [groups, setGroups] = useState<ResetGroup[]>([]);
  const [busy, setBusy] = useState(false);
  const [cursor, setCursor] = useState('');
  const [objects, setObjects] = useState<S3BackupObject[]>();
  const [plan, setPlan] = useState<Preview & Operation>();
  const [saved, setSaved] = useState(false);
  const [allowEmpty, setAllowEmpty] = useState(false);
  const clearsLedger =
    plan?.operation === 'restore' && plan.current.tables.transactions.length > 0 && !plan.next.transactions.length;
  const report = React.useMemo(() => {
    if (!plan) return;
    const summarize = (tables: Snapshot) => ({
      counts: Object.fromEntries(order.map((t) => [t, tables[t].length])),
      totals: totals(tables.transactions),
      accounts: accountTotals(tables.transactions),
    });
    return {
      before: summarize(plan.current.tables),
      file: plan.operation === 'restore' ? summarize(plan.file.tables) : undefined,
      after: summarize(plan.next),
    };
  }, [plan]);
  const previewRef = React.useRef<HTMLElement>(null);
  useEffect(() => {
    if (plan) previewRef.current?.scrollIntoView?.({ block: 'start' });
  }, [plan]);
  const [message, setMessage] = useState('');

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await task();
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function encode(file: FullBackupPayload) {
    return passphrase.trim() ? encryptBackupPayload(file, passphrase) : file;
  }
  async function save(file: FullBackupPayload, name = 'pay') {
    const payload = await encode(file);
    downloadFile(
      `${name}-${Date.now()}${isEncryptedBackupEnvelope(payload) ? '.enc' : ''}.json`,
      JSON.stringify(payload),
    );
  }
  async function preview(op: Operation) {
    setPlan(undefined);
    setConfirm('');
    setPassword('');
    setSaved(false);
    setAllowEmpty(false);
    const result = await post<Preview>('preview', op);
    setPlan({ ...op, ...result });
  }
  async function open(raw: unknown) {
    const file = isEncryptedBackupEnvelope(raw)
      ? await decryptBackupPayload(raw, passphrase)
      : (raw as FullBackupPayload);
    await preview({ operation: 'restore', file });
  }
  async function list(token = '') {
    const page = await post<{ items: S3BackupObject[]; cursor: string }>('s3-list', { cursor: token });
    setObjects((previous) =>
      [...(token ? previous || [] : []), ...page.items].sort((a, b) =>
        b.lastModified.localeCompare(a.lastModified),
      ),
    );
    setCursor(page.cursor);
  }
  const word = plan?.operation === 'reset' ? 'RESET' : 'RESTORE';

  return (
    <div className="ledger-stack">
      <section className="panel panel-body ledger-panel">
        <h2>Sao lưu và khôi phục</h2>
        <p className="panel-sub">
          Lưu sổ giao dịch, tài khoản, thẻ, vay nợ, link thu tiền và cấu hình hiển thị. Giữ riêng quyền truy cập,
          khóa kết nối, tên miền, dữ liệu thô, lịch sử nhận tin và gửi webhook. Giới hạn sổ 1,5 MB.
        </p>
        <label>
          Mật khẩu mã hóa tệp
          <input
            className="input"
            type="password"
            autoComplete="new-password"
            value={passphrase}
            placeholder="Để trống nếu muốn lưu JSON thường trên máy"
            onChange={(e) => setPassphrase(e.target.value)}
          />
        </label>
        <p className="panel-sub">Ghi nhớ mật khẩu để giải mã. Kho S3/R2 chỉ nhận bản mã hóa AES-256-GCM.</p>
        <div className="ledger-actions">
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() => run(async () => save(await post<FullBackupPayload>('export')))}
          >
            <Download size={15} /> Tải bản sao
          </button>
          <label className="btn">
            <Upload size={15} /> Mở bản sao
            <input
              type="file"
              accept=".json"
              disabled={busy}
              className="ledger-file"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file)
                  void run(async () => {
                    if (file.size > 2500000) throw Error('Tệp vượt quá 2,5 MB.');
                    await open(JSON.parse(await file.text()));
                  });
              }}
            />
          </label>
        </div>
        <details>
          <summary>Kho S3 / Cloudflare R2</summary>
          <p className="panel-sub">
            Với Cloudflare R2, liên kết bucket với Worker bằng tên BACKUP_R2. Với S3, đặt BACKUP_S3_ENDPOINT
            (HTTPS), BACKUP_S3_BUCKET, BACKUP_S3_REGION và lưu BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY
            dưới dạng bí mật. BACKUP_S3_PREFIX là thư mục dùng cho cả hai cách.
          </p>
          <div className="ledger-actions">
            <button className="btn" disabled={busy} onClick={() => run(list)}>
              Kiểm tra và liệt kê
            </button>
            <button
              className="btn"
              disabled={busy || !passphrase.trim()}
              onClick={() =>
                run(async () => {
                  const file = await encode(await post<FullBackupPayload>('export'));
                  await post('s3-put', { file });
                  notify('Đã tải lên và đối chiếu bản sao.');
                  await list();
                })
              }
            >
              <Cloud size={16} /> Sao lưu lên kho
            </button>
          </div>
          {cursor && (
            <button className="btn btn-sm" disabled={busy} onClick={() => run(() => list(cursor))}>
              Xem thêm bản sao
            </button>
          )}
          {!cursor && objects?.length === 0 && <p>Đã kết nối. Chưa có bản sao.</p>}
          {objects?.map((item) => (
            <div className="ledger-actions" key={item.key}>
              <span>
                {new Date(item.lastModified).toLocaleString('vi-VN')} · {Math.ceil(item.size / 1024)} KB
              </span>
              <button
                className="btn btn-sm"
                disabled={busy}
                onClick={() => run(async () => open(await post('s3-get', { key: item.key })))}
              >
                Xem trước
              </button>
              <button
                className="btn btn-sm"
                disabled={busy}
                onClick={() =>
                  run(async () =>
                    downloadFile(
                      item.key.split('/').pop()!,
                      JSON.stringify(await post('s3-get', { key: item.key })),
                    ),
                  )
                }
              >
                Tải tệp
              </button>
            </div>
          ))}
        </details>
      </section>
      <section className="panel panel-body ledger-panel">
        <h2>Đặt lại dữ liệu</h2>
        <p className="panel-sub">
          Chọn nhóm muốn xóa. Nếu giao dịch còn liên kết tin nhận hoặc lịch sử webhook, hệ thống sẽ dừng để giữ
          lịch sử.
        </p>
        {(Object.keys(resetLabels) as ResetGroup[]).map((key) => (
          <label key={key}>
            <input
              type="checkbox"
              checked={groups.includes(key)}
              disabled={busy}
              onChange={(e) => {
                setGroups(e.target.checked ? [...groups, key] : groups.filter((g) => g !== key));
                setPlan(undefined);
              }}
            />{' '}
            {resetLabels[key]}
          </label>
        ))}
        <button
          className="btn"
          disabled={busy || !groups.length}
          onClick={() => run(() => preview({ operation: 'reset', groups }))}
        >
          Xem tác động
        </button>
      </section>
      {plan && (
        <section className="panel panel-body ledger-panel" ref={previewRef}>
          <h2>{plan.operation === 'reset' ? 'Xác nhận đặt lại' : 'Khôi phục và thay thế dữ liệu'}</h2>
          {plan.operation === 'restore' && (
            <p>Tệp tạo lúc {new Date(plan.file.exported_at).toLocaleString('vi-VN')}</p>
          )}
          <div className="ledger-scroll">
            <table>
              <thead>
                <tr>
                  <th>Nhóm</th>
                  <th>Hiện tại</th>
                  {plan.operation === 'restore' && <th>Trong tệp</th>}
                  <th>Sau khi ghi</th>
                </tr>
              </thead>
              <tbody>
                {order.map((t) => (
                  <tr key={t}>
                    <td>{tableNames[t]}</td>
                    <td>{plan.current.tables[t].length}</td>
                    {plan.operation === 'restore' && <td>{plan.file.tables[t].length}</td>}
                    <td>{plan.next[t].length}</td>
                  </tr>
                ))}
                {(['credit', 'debit'] as const).map((type) => (
                  <tr key={type}>
                    <td>{type === 'credit' ? 'Tổng thu' : 'Tổng chi'}</td>
                    <td>{formatVND(totals(plan.current.tables.transactions)[type])}</td>
                    {plan.operation === 'restore' && (
                      <td>{formatVND(totals(plan.file.tables.transactions)[type])}</td>
                    )}
                    <td>{formatVND(totals(plan.next.transactions)[type])}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <details>
            <summary>Đối chiếu thu chi theo tài khoản</summary>
            <div className="ledger-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Tài khoản</th>
                    <th>Thời điểm</th>
                    <th>Số GD</th>
                    <th>Thu</th>
                    <th>Chi</th>
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      ['Hiện tại', report?.before],
                      ['Sau khi ghi', report?.after],
                    ] as const
                  ).map(([label, data]) =>
                    data?.accounts.map((a, i) => (
                      <tr key={label + i}>
                        <td>
                          {a.bank} · {a.account || 'Chưa rõ số'}
                        </td>
                        <td>{label}</td>
                        <td>{a.count}</td>
                        <td>{formatVND(a.credit)}</td>
                        <td>{formatVND(a.debit)}</td>
                      </tr>
                    )),
                  )}
                </tbody>
              </table>
            </div>
          </details>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => downloadFile('doi-chieu.json', JSON.stringify(report, null, 2))}
          >
            Tải báo cáo đối chiếu
          </button>
          {!plan.next.transactions.length && <strong role="alert">Sổ giao dịch sau thao tác sẽ trống.</strong>}
          {clearsLedger && (
            <label>
              <input
                type="checkbox"
                checked={allowEmpty}
                disabled={busy}
                onChange={(e) => setAllowEmpty(e.target.checked)}
              />
              Tôi đồng ý thay thế toàn bộ giao dịch hiện có bằng sổ trống.
            </label>
          )}
          <button
            className="btn"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await save(plan.current, 'truoc-thay-doi');
                setSaved(true);
              })
            }
          >
            1. Tải bản sao hiện tại
          </button>
          <label>
            2. Kiểm tra đã lưu tệp rồi nhập {word}
            <input
              className="input"
              value={confirm}
              disabled={!saved}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </label>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            placeholder="Mật khẩu quản trị"
            aria-label="Mật khẩu quản trị"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <div className="ledger-actions">
            <button
              className="btn btn-danger"
              disabled={busy || !saved || (clearsLedger && !allowEmpty) || confirm !== word || !password}
              onClick={() =>
                run(async () => {
                  const op = plan.operation === 'reset' ? { groups: plan.groups } : { file: plan.file };
                  await post('apply', {
                    operation: plan.operation,
                    ...op,
                    password,
                    confirm,
                    digest: plan.digest,
                    allowEmpty,
                  });
                  setPassword('');
                  setConfirm('');
                  setPlan(undefined);
                  setGroups([]);
                  notify('Đã ghi và đối chiếu dữ liệu.');
                  window.location.reload();
                })
              }
            >
              3. Xác nhận {word}
            </button>
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                setPlan(undefined);
                setPassword('');
              }}
            >
              Hủy
            </button>
          </div>
        </section>
      )}
      {busy && <p role="status">Đang xử lý…</p>}
      {message && (
        <div className="notice notice-warning" role="alert">
          {message}
        </div>
      )}
    </div>
  );
}
