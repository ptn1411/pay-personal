import React, { useEffect, useState } from 'react';
import { Fingerprint, Plus, Trash2 } from 'lucide-react';
import type { AdminPasskey } from '../../shared/types';
import { api } from '../api';
import { passkeyError, supportsPasskeys } from '../passkeys';
import { useToast } from './Toast';

function timestamp(value: string) {
  return new Date(value).toLocaleString('vi-VN', { dateStyle: 'short', timeStyle: 'short' });
}

export function PasskeySettings({ defaultName }: { defaultName: string }) {
  const { notify } = useToast();
  const [keys, setKeys] = useState<AdminPasskey[] | null>(null);
  const [name, setName] = useState(defaultName);
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [busy, setBusy] = useState<'add' | 'delete' | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    setError('');
    api.listPasskeys().then(({ data }) => {
      if (active) setKeys(data);
    }).catch(err => {
      if (active) setError(passkeyError(err));
    });
    return () => { active = false; };
  }, [reload]);

  async function update(id?: number) {
    if (busy || !keys || (!id && !name.trim())) return;
    setBusy(id ? 'delete' : 'add');
    setError('');
    try {
      const result = id ? await api.deletePasskey(id) : await api.addPasskey(name.trim());
      setKeys(result.data);
      setConfirmId(null);
      if (!id) setName(defaultName);
      notify(id ? 'Đã xoá passkey' : 'Đã thêm passkey');
    } catch (err) {
      setError(passkeyError(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-label="Passkey" style={{ display: 'grid', gap: 12 }}>
      <div className="switch-copy">
        <strong>Passkey{keys && ` (${keys.length})`}</strong>
        <span>Đăng nhập bằng khuôn mặt, vân tay hoặc mã PIN của thiết bị. Mật khẩu quản trị vẫn dùng được.</span>
      </div>
      {supportsPasskeys() ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'end', gap: 8 }}>
          <label className="field" style={{ flex: '1 1 210px', minWidth: 0 }}>
            <span className="field-label">Tên passkey</span>
            <input className="input" value={name} maxLength={64} placeholder="Ví dụ: Điện thoại cá nhân"
              disabled={!!busy} onChange={e => setName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void update();
                }
              }} />
          </label>
          <button type="button" className="btn" disabled={!!busy || !keys || !name.trim()}
            onClick={() => void update()}>
            <Plus size={15} aria-hidden="true" />
            {busy === 'add' ? 'Đang xác minh…' : 'Thêm passkey'}
          </button>
        </div>
      ) : (
        <div className="notice notice-warning">Để thêm passkey, hãy dùng trình duyệt hỗ trợ WebAuthn trên HTTPS hoặc localhost.</div>
      )}
      {error && (
        <div role="alert" className="notice notice-danger">
          {error}
          {!keys && <button type="button" className="btn btn-sm" onClick={() => setReload(n => n + 1)}>Thử lại</button>}
        </div>
      )}
      {!keys && !error && <span className="panel-sub">Đang tải passkey…</span>}
      {keys?.map(key => (
        <div key={key.id} className="flat-well" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: 12 }}>
          <Fingerprint size={19} aria-hidden="true" />
          <div className="switch-copy" style={{ flex: '1 1 190px', overflowWrap: 'anywhere' }}>
            <strong>{key.name}</strong>
            <span>{key.rp_id} · Thêm lúc {timestamp(key.created_at)}</span>
            <span>{key.last_used_at ? 'Dùng gần nhất ' + timestamp(key.last_used_at) : 'Chưa dùng để đăng nhập'}</span>
          </div>
          {confirmId !== key.id ? (
            <button type="button" className="btn btn-sm btn-ghost" disabled={!!busy}
              aria-label={`Xoá passkey ${key.name}`} onClick={() => setConfirmId(key.id)}>
              <Trash2 size={14} aria-hidden="true" /> Xoá
            </button>
          ) : (
            <div style={{ flexBasis: '100%', display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <span className="panel-sub" style={{ flex: '1 1 220px' }}>
                Khoá này sẽ mất quyền đăng nhập. Các phiên đang mở vẫn hoạt động.
              </span>
              <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => setConfirmId(null)}>Huỷ</button>
              <button type="button" className="btn btn-sm btn-danger" disabled={!!busy}
                onClick={() => void update(key.id)}>Xác nhận xoá</button>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}
