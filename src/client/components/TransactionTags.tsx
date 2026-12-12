import React, { useEffect, useState } from 'react';
import { Eye, EyeOff, Plus, Tag } from 'lucide-react';
import type { TransactionRecord, TransactionTagRecord } from '../../shared/types';
import { api } from '../api';
import { useToast } from './Toast';

const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' };

export function TagBadges({ tx }: { tx: TransactionRecord }) {
  if (!tx.tags?.length && !tx.exclude_from_report) return null;
  return <div style={{ ...row, gap: 4, marginTop: 4 }}>
    {tx.exclude_from_report && <span className="badge"><EyeOff size={12} /> Ẩn khỏi báo cáo</span>}
    {tx.tags?.map(t => <span key={t.id} className="badge" style={{ borderLeft: `3px solid ${t.color}` }}>{t.name}</span>)}
  </div>;
}

function NewTag({ onCreate }: { onCreate: (tag: TransactionTagRecord) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [color, setColor] = useState('#2563eb');
  const [busy, setBusy] = useState(false);
  const { notify } = useToast();
  if (!open) return <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}><Plus size={14} /> Tạo thẻ</button>;
  return <form style={row} onSubmit={async e => {
    e.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    try {
      const res = await api.createTransactionTag({ name, color });
      await onCreate(res.data);
      setName('');
      setOpen(false);
    } catch (err) { notify(err instanceof Error ? err.message : 'Không tạo được thẻ', 'error'); }
    finally { setBusy(false); }
  }}>
    <input className="input" style={{ maxWidth: 180 }} autoFocus placeholder="Tên thẻ" aria-label="Tên thẻ" value={name} maxLength={40} onChange={e => setName(e.target.value)} />
    <input type="color" aria-label="Màu thẻ" value={color} onChange={e => setColor(e.target.value)} />
    <button className="btn btn-sm btn-primary" disabled={busy || !name.trim()}>Lưu thẻ</button>
    <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setOpen(false)}>Hủy</button>
  </form>;
}

type TagsProps = {
  refresh: number;
  filter: string;
  mode: string;
  onMode: (mode: string) => void;
  visibility: string;
  onFilter: (tag: string, visibility: string) => void;
  selected: number[];
  onChanged: () => void;
};

export function TagFilters({ refresh, filter, mode, onMode, visibility, onFilter, selected, onChanged }: TagsProps) {
  const [tags, setTags] = useState<TransactionTagRecord[]>([]);
  const [bulk, setBulk] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const { notify } = useToast();
  useEffect(() => {
    let active = true;
    api.listTransactionTags().then(r => { if (active) setTags(r.data); }).catch(() => notify('Không tải được thẻ', 'error'));
    return () => { active = false; };
  }, [refresh, revision, notify]);
  const active = filter ? filter.split(',') : [];
  const tag = tags.find(t => String(t.id) === filter);
  async function change(action: 'add' | 'remove' | 'delete') {
    setBusy(true);
    try {
      if (action === 'delete') {
        if (!tag || !window.confirm(`Xóa thẻ “${tag.name}” khỏi mọi giao dịch? Các giao dịch sẽ được giữ lại.`)) return;
        await api.deleteTransactionTag(tag.id);
        onFilter('', visibility);
      } else {
        const { updated } = await api.bulkTagTransactions(selected, Number(bulk), action);
        notify(`Đã ${action === 'add' ? 'gắn' : 'gỡ'} thẻ cho ${updated} giao dịch`);
      }
      setRevision(v => v + 1);
      setBulk('');
      onChanged();
    } catch (err) { notify(err instanceof Error ? err.message : 'Không cập nhật được thẻ', 'error'); }
    finally { setBusy(false); }
  }
  const options = tags.map(t => <option key={t.id} value={t.id}>{t.name} ({t.count})</option>);
  return <div style={{ ...row, padding: '10px 18px', borderBottom: '1px solid var(--border-subtle)' }}>
    <Tag size={16} aria-hidden />
    <select className="select" style={{ width: 'auto', maxWidth: '100%' }} aria-label="Lọc theo thẻ" value="" onChange={e => onFilter(e.target.value ? [...new Set([...active, e.target.value])].join(',') : '', visibility)}>
      <option value="">{active.length ? 'Thêm thẻ lọc' : 'Tất cả thẻ'}</option>{options}
    </select>
    {active.map(id => <button type="button" className="btn btn-sm" key={id}
      onClick={() => onFilter(active.filter(item => item !== id).join(','), visibility)}>
      {tags.find(t => String(t.id) === id)?.name || id} ×
    </button>)}
    {active.length > 1 && <select className="select" style={{ width: 'auto' }} aria-label="Cách kết hợp thẻ" value={mode} onChange={e => onMode(e.target.value)}>
      <option value="any">Có ít nhất một thẻ</option>
      <option value="all">Có đủ các thẻ</option>
    </select>}
    {tag && <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void change('delete')}>Xóa thẻ</button>}
    <select className="select" style={{ width: 'auto' }} aria-label="Hiển thị trong báo cáo" value={visibility} onChange={e => onFilter(filter, e.target.value)}>
      <option value="">Tất cả giao dịch</option>
      <option value="visible">Trong báo cáo</option>
      <option value="hidden">Ẩn khỏi báo cáo</option>
    </select>
    <NewTag onCreate={async () => { setRevision(v => v + 1); }} />
    {!!selected.length && !!tags.length && <div style={{ ...row, width: '100%' }}>
      <select className="select" style={{ width: 'auto', maxWidth: '100%' }} aria-label="Thẻ cho giao dịch đã chọn" value={bulk} onChange={e => setBulk(e.target.value)}>
        <option value="">Chọn thẻ cho {selected.length} GD</option>{options}
      </select>
      <button className="btn btn-sm" disabled={!bulk || busy} onClick={() => void change('add')}>Gắn thẻ</button>
      <button className="btn btn-sm" disabled={!bulk || busy} onClick={() => void change('remove')}>Gỡ thẻ</button>
    </div>}
  </div>;
}

export function TransactionTags({ tx, onChanged }: { tx: TransactionRecord; onChanged: () => void }) {
  const [tags, setTags] = useState<TransactionTagRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const { notify } = useToast();
  useEffect(() => {
    api.listTransactionTags().then(r => setTags(r.data)).catch(() => notify('Không tải được thẻ', 'error'));
  }, [notify]);
  const attached = (id: number) => tx.tags?.some(t => t.id === id);
  async function change(tag?: TransactionTagRecord, create = false) {
    setBusy(true);
    try {
      if (!tag) await api.updateTransaction(tx.id, { exclude_from_report: !tx.exclude_from_report });
      else await api.bulkTagTransactions([tx.id], tag.id, !create && attached(tag.id) ? 'remove' : 'add');
      onChanged();
    } catch (err) { notify(err instanceof Error ? err.message : 'Không cập nhật được giao dịch', 'error'); }
    finally { setBusy(false); }
  }
  return <section style={{ display: 'grid', gap: 10 }}>
    <div style={{ ...row, justifyContent: 'space-between' }}>
      <strong>Thẻ giao dịch</strong>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void change()}>
        {tx.exclude_from_report ? <><Eye size={14} /> Hiện trong báo cáo</> : <><EyeOff size={14} /> Ẩn khỏi báo cáo</>}
      </button>
    </div>
    <div style={row}>
      {tags.map(t => <button type="button" key={t.id} aria-pressed={!!attached(t.id)} disabled={busy}
        className={attached(t.id) ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
        style={{ borderLeft: `4px solid ${t.color}` }} onClick={() => void change(t)}>{t.name}</button>)}
      <NewTag onCreate={async tag => {
        setTags(prev => [...prev.filter(t => t.id !== tag.id), tag]);
        await change(tag, true);
      }} />
    </div>
  </section>;
}
