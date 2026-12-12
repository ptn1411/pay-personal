import { useState } from 'react';
import type { DebtRecord, TransactionRecord } from '../../shared/types';
import { formatVND } from '../../shared/vietqr';
import { toVnDateKey } from '../../shared/report-charts';
import { api } from '../api';
import { useToast } from './Toast';

export function TransactionDebtPanel({ transaction: tx, onChanged }: {
  transaction: TransactionRecord;
  onChanged: () => void;
}) {
  const { notify } = useToast();
  const [mode, setMode] = useState<'new' | 'attach' | null>(null);
  const [party, setParty] = useState(tx.sender_name || '');
  const [title, setTitle] = useState(tx.description || `Giao dịch #${tx.id}`);
  const [choices, setChoices] = useState<DebtRecord[]>([]);
  const [selected, setSelected] = useState('');
  const [saved, setSaved] = useState<TransactionRecord['linked_debt']>(tx.linked_debt);
  const [busy, setBusy] = useState(false);
  const date = toVnDateKey(tx.transaction_date || tx.created_at);
  const debit = tx.transaction_type === 'debit';
  const linked = saved || tx.linked_debt;

  async function chooseDebt() {
    setBusy(true);
    try {
      const { items } = await api.listDebts({ status: 'active', direction: debit ? 'borrow' : 'lend' });
      setChoices(items.filter(d => d.remaining_amount >= tx.amount && d.started_at <= date));
      setSelected('');
      setMode('attach');
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Không thể tải sổ vay nợ', 'error');
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (busy || !mode) return;
    setBusy(true);
    try {
      const debt = mode === 'new' ? await api.createDebt({
        direction: debit ? 'lend' : 'borrow', counterparty_name: party, title,
        principal_amount: tx.amount, started_at: date, linked_transaction_id: tx.id,
      }) : await api.addDebtPayment(Number(selected), {
        amount: tx.amount, paid_at: date, note: tx.description || `Giao dịch #${tx.id}`, linked_transaction_id: tx.id,
      });
      setSaved({ ...debt, link_role: mode === 'new' ? 'origin' : 'payment' });
      notify('Đã gắn giao dịch vào sổ vay nợ');
      onChanged();
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Không thể gắn giao dịch', 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flat-well" style={{ display: 'grid', gap: 10 }}>
      <strong>Sổ vay nợ</strong>
      {linked ? (
        <span>#{linked.id} · {linked.counterparty_name} · {linked.title} · {linked.link_role === 'origin' ? 'Tiền gốc' : 'Thanh toán'}
          {' · '}{linked.status === 'cancelled' ? 'Đã hủy' : `Còn ${formatVND(linked.remaining_amount)}`}</span>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setMode('new')}>
              {debit ? 'Tạo khoản cho vay' : 'Tạo khoản đi vay'}
            </button>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void chooseDebt()}>
              {debit ? 'Gắn vào lần trả nợ' : 'Gắn vào lần thu nợ'}
            </button>
          </div>
          {mode === 'new' && <>
            <input aria-label="Tên đối tác" className="input" placeholder="Tên đối tác" maxLength={150} value={party} onChange={e => setParty(e.target.value)} />
            <input aria-label="Nội dung khoản vay" className="input" placeholder="Nội dung khoản vay" maxLength={300} value={title} onChange={e => setTitle(e.target.value)} />
          </>}
          {mode === 'attach' && (choices.length ? (
            <select className="input" aria-label="Chọn khoản vay" value={selected} onChange={e => setSelected(e.target.value)}>
              <option value="">Chọn khoản vay</option>
              {choices.map(d => <option key={d.id} value={d.id}>#{d.id} · {d.counterparty_name} · {d.title} · {formatVND(d.remaining_amount)}</option>)}
            </select>
          ) : <span>Không có khoản đang mở phù hợp với ngày và số tiền của giao dịch.</span>)}
          {mode && <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void save()}
              disabled={busy || (mode === 'new' ? !party.trim() || !title.trim() : !selected)}>
              Gắn {formatVND(tx.amount)}
            </button>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setMode(null)}>Hủy</button>
          </div>}
        </>
      )}
    </section>
  );
}
