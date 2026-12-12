import React, { useState } from 'react';
import { VIETQR_BANKS } from '../../shared/banks';
import type { ReportExcludeRule } from '../../shared/types';
import { normalizeReportExcludeRules } from '../../shared/report-exclude';
import { api } from '../api';
import { useToast } from './Toast';

const empty = { name: '', bank_code: '', account_number: '', keyword: '', transaction_type: 'all' };
const directions = { all: 'Thu và chi', credit: 'Tiền vào', debit: 'Tiền ra' };

export function ReportRules({ rules, onChange, onSaved }: {
  rules: ReportExcludeRule[];
  onChange: (rules: ReportExcludeRule[]) => void;
  onSaved: (rules: ReportExcludeRule[]) => void;
}) {
  const { notify } = useToast();
  const [draft, setDraft] = useState(empty);
  const [busy, setBusy] = useState(false);
  function add() {
    const [rule] = normalizeReportExcludeRules([{ ...draft, enabled: true, id: crypto.randomUUID() }]);
    if (!rule) return notify('Nhập từ khóa, ngân hàng hoặc số tài khoản', 'error');
    onChange([...rules, rule]);
    setDraft(empty);
    notify('Đã thêm quy tắc. Bấm lưu cài đặt để áp dụng cho giao dịch mới.');
  }
  async function apply() {
    if (!window.confirm('Lưu quy tắc và ẩn các giao dịch đang hiển thị nếu khớp? Tắt quy tắc sau này sẽ không tự hiện lại giao dịch cũ.')) return;
    setBusy(true);
    let updated = 0;
    try {
      const saved = await api.updateSettings({ report_exclude_rules: rules });
      const active = saved.data.report_exclude_rules || [];
      onSaved(active);
      let cursor: number | undefined;
      do {
        const response = await api.applyReportExcludeRules(active, cursor);
        updated += response.data.updated;
        cursor = response.data.before ?? undefined;
      } while (cursor);
      notify(`Đã ẩn ${updated} giao dịch khỏi báo cáo`);
    } catch {
      notify(`Đã ẩn ${updated} giao dịch trước khi gặp lỗi. Có thể chạy lại để tiếp tục.`, 'error');
    } finally { setBusy(false); }
  }
  return <section className="panel">
    <div className="panel-header"><div>
      <h2>Tự động ẩn giao dịch khỏi báo cáo</h2>
      <p className="panel-sub">Các giao dịch khớp vẫn nằm trong sổ và được đối soát. Bạn có thể hiện lại từng giao dịch trong phần chi tiết.</p>
    </div></div>
    <fieldset className="panel-body" disabled={busy} style={{ border: 0, minWidth: 0, display: 'grid', gap: 14 }}>
      {rules.map(rule => <div key={rule.id} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <input type="checkbox" aria-label={`Bật ${rule.name}`} checked={rule.enabled}
          onChange={() => onChange(rules.map(r => r === rule ? { ...r, enabled: !r.enabled } : r))} />
        <div style={{ flex: 1, overflowWrap: 'anywhere' }}><strong>{rule.name}</strong>
          <div className="panel-sub">{[directions[rule.transaction_type || 'all'], rule.bank_code, rule.account_number, rule.keyword].filter(Boolean).join(' · ')}</div>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => onChange(rules.filter(r => r !== rule))}>Xóa quy tắc</button>
      </div>)}
      <div className="form-grid">
        <label className="field"><span className="field-label">Tên quy tắc</span>
          <input className="input" placeholder="Chuyển nội bộ" maxLength={80} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
        <label className="field"><span className="field-label">Chiều giao dịch</span>
          <select className="select" value={draft.transaction_type} onChange={e => setDraft({ ...draft, transaction_type: e.target.value })}>
            {Object.entries(directions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
        <label className="field"><span className="field-label">Ngân hàng</span>
          <select className="select" value={draft.bank_code} onChange={e => setDraft({ ...draft, bank_code: e.target.value })}>
            <option value="">Tất cả ngân hàng</option><option value="CASH">Tiền mặt</option>
            {VIETQR_BANKS.map(b => <option key={b.code} value={b.code}>{b.shortName} ({b.code})</option>)}
          </select></label>
        <label className="field"><span className="field-label">Số tài khoản đầy đủ</span>
          <input className="input" maxLength={64} placeholder="Tất cả tài khoản" value={draft.account_number}
            onChange={e => setDraft({ ...draft, account_number: e.target.value })} /></label>
      </div>
      <label className="field"><span className="field-label">Từ khóa trong nội dung, tên người gửi, mã đơn hoặc số tài khoản</span>
        <input className="input" placeholder="nội bộ, chuyển quỹ" maxLength={240} value={draft.keyword} onChange={e => setDraft({ ...draft, keyword: e.target.value })} />
      </label>
      <div className="panel-sub">Giao dịch phải khớp mọi điều kiện đã nhập. Các từ khóa cách nhau bằng dấu phẩy, chỉ cần khớp một từ khóa, không phân biệt dấu.</div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button className="btn" type="button" disabled={rules.length >= 50} onClick={add}>Thêm quy tắc ({rules.length}/50)</button>
        <button className="btn" type="button" disabled={!rules.some(r => r.enabled)} onClick={() => void apply()}>
          {busy ? 'Đang quét…' : 'Lưu và áp dụng cho giao dịch cũ'}
        </button>
      </div>
    </fieldset>
  </section>;
}
