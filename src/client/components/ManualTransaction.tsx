import React, { useEffect, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { VIETQR_BANKS } from '../../shared/banks';
import type { KnownAccountOption, TransactionDirection } from '../../shared/types';
import { api } from '../api';
import { KnownAccountOptions } from './KnownAccountOptions';
import { useToast } from './Toast';

export function ManualTransaction({ onCreated }: { onCreated: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>
        <Plus size={15} aria-hidden="true" />
        <span>Ghi tay</span>
      </button>
      {open && <ManualForm onClose={() => setOpen(false)} onCreated={onCreated} />}
    </>
  );
}

function ManualForm({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { notify } = useToast();
  const [accounts, setAccounts] = useState<KnownAccountOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [accountError, setAccountError] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [direction, setDirection] = useState<TransactionDirection>('debit');
  const [amount, setAmount] = useState('');
  const [accountKey, setAccountKey] = useState('CASH');
  const [customBank, setCustomBank] = useState('VCB');
  const [customAcc, setCustomAcc] = useState('');
  const [description, setDescription] = useState('');
  const [date, setDate] = useState(() => new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 16));
  const [exclude, setExclude] = useState(false);

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    modal.querySelector('input')?.focus();
    let active = true;
    void api.listKnownAccounts().then(({ data }) => {
      if (!active) return;
      setAccounts(data);
      setAccountKey(data.find(a => a.is_default)?.id ?? 'CASH');
    }).catch(() => {
      if (active) setAccountError(true);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; modal.close(); };
  }, []);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving || loading) return;
    const selected = accounts.find(a => a.id === accountKey);
    const custom = accountKey === 'CUSTOM';
    if (!selected && !custom && accountKey !== 'CASH') return setError('Vui lòng chọn lại tài khoản');
    setError('');
    setSaving(true);
    try {
      const { data } = await api.createTransaction({
        transaction_type: direction,
        amount: Number(amount),
        bank_code: custom ? customBank : selected?.bank_code ?? 'CASH',
        bank_name: selected?.bank_name,
        account_number: custom ? customAcc.trim() || null : selected?.account_number ?? null,
        description: description.trim(),
        transaction_date: date + '+07:00',
        exclude_from_report: exclude,
      });
      notify(data.exclude_from_report ? 'Đã ghi giao dịch và ẩn khỏi báo cáo' : 'Đã ghi giao dịch thủ công');
      onClose();
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không thể lưu giao dịch');
      setSaving(false);
    }
  }

  return (
    <dialog ref={dialog} className="modal-box" style={{ maxWidth: 460 }} aria-labelledby="manual-tx-title"
      onCancel={e => { e.preventDefault(); if (!saving) onClose(); }}>
      <form className="dialog-inner" onSubmit={save}>
        <div className="dialog-head">
          <h3 id="manual-tx-title">Ghi giao dịch thủ công</h3>
          <button type="button" className="btn btn-sm" disabled={saving} aria-label="Đóng" onClick={onClose}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <div className="dialog-body">
          <fieldset disabled={saving} style={{ border: 0, padding: 0, margin: 0, display: 'grid', minWidth: 0, gap: 12 }}>
            <div className="segmented" role="group" aria-label="Loại giao dịch">
              {(['debit', 'credit'] as const).map(type => (
                <button key={type} type="button" style={{ flex: 1 }} aria-pressed={direction === type}
                  className={direction === type ? 'is-active' : ''} onClick={() => setDirection(type)}>
                  {type === 'debit' ? 'Chi tiền (−)' : 'Thu tiền (+)'}
                </button>
              ))}
            </div>
            <label className="field">
              <span className="field-label">Số tiền (VNĐ)</span>
              <input type="number" inputMode="numeric" min={1} max={1_000_000_000_000} step={1} required
                className="input mono" placeholder="150000" value={amount} onChange={e => setAmount(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Tài khoản {direction === 'debit' ? 'chi' : 'nhận'}</span>
              <select className="select" disabled={loading} value={accountKey} onChange={e => setAccountKey(e.target.value)}>
                <option value="CASH">{loading ? 'Đang tải tài khoản…' : 'Tiền mặt'}</option>
                <KnownAccountOptions accounts={accounts} />
                <option value="CUSTOM">Ngân hàng / tài khoản khác…</option>
              </select>
              {accountError && <span className="field-hint">Không tải được danh sách. Bạn vẫn có thể nhập tài khoản khác.</span>}
            </label>
            {accountKey === 'CUSTOM' && (
              <div className="form-grid">
                <label className="field">
                  <span className="field-label">Ngân hàng</span>
                  <select
                    className="select"
                    value={customBank}
                    onChange={(e) => { setCustomBank(e.target.value); setCustomAcc(''); }}
                  >
                    {VIETQR_BANKS.map((b) => (
                      <option key={b.code} value={b.code}>
                        {b.shortName} ({b.code})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span className="field-label">Số tài khoản (tuỳ chọn)</span>
                  <input
                    className="input mono"
                    placeholder="VD: 0123456789"
                    maxLength={60} value={customAcc}
                    onChange={(e) => setCustomAcc(e.target.value)}
                  />
                </label>
              </div>
            )}

            <label className="field">
              <span className="field-label">Nội dung / Ghi chú</span>
              <input
                className="input"
                placeholder="VD: Ăn trưa, thanh toán tiền điện..."
                maxLength={300} value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>

            <label className="field">
              <span className="field-label">Thời gian giao dịch (giờ Việt Nam)</span>
              <input
                type="datetime-local" required
                className="input mono"
                value={date}
                onChange={(e) => setDate(e.target.value)}
              />
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: '13px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={exclude}
                onChange={(e) => setExclude(e.target.checked)}
              />
              <span>Ẩn giao dịch này khỏi báo cáo thu chi</span>
            </label>
          </fieldset>
        </div>
        {error && <div role="alert" className="amount-debit" style={{ padding: '8px 20px' }}>{error}</div>}
        <div className="dialog-foot">
          <button type="button" className="btn" disabled={saving} onClick={onClose}>Huỷ</button>
          <button type="submit" className="btn btn-primary" disabled={saving || loading}>
            {saving ? 'Đang lưu…' : 'Lưu giao dịch'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
