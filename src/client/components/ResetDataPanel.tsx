import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { Lock, Trash2 } from 'lucide-react';
import {
  RESET_SCOPE_DEFINITIONS,
  getDefaultResetScopes,
  toggleResetScope,
  type ResetScopeId,
} from '../../shared/reset-data';
import { api } from '../api';
import { useToast } from './Toast';

interface ResetDataPanelProps {
  onResetSuccess?: () => void | Promise<void>;
}

export function ResetDataPanel({ onResetSuccess }: ResetDataPanelProps) {
  const { notify } = useToast();
  const [resetScopes, setResetScopes] = useState<ResetScopeId[]>(() => getDefaultResetScopes());
  const [resetSequenceFlag, setResetSequenceFlag] = useState(true);
  const [showResetModal, setShowResetModal] = useState(false);
  const [resetPassword, setResetPassword] = useState('');
  const [resetError, setResetError] = useState('');
  const [resettingData, setResettingData] = useState(false);

  return (
    <>
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Reset dữ liệu &amp; Đặt lại bộ đếm ID (#1)</h2>
            <p className="panel-sub">
              Xoá sạch dữ liệu phát sinh để nhận lại giao dịch từ đầu. Cấu hình Bot Telegram, AI Key, Webhook và Tài khoản quản trị được giữ nguyên.
            </p>
          </div>
          <span className="badge badge-danger">Thao tác không thể hoàn tác</span>
        </div>

        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
              Đang chọn <strong>{resetScopes.length}</strong> / {RESET_SCOPE_DEFINITIONS.length} nhóm bảng. Các bảng có ràng buộc liên kết sẽ tự động được chọn cùng nhau để tránh lỗi.
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setResetScopes(getDefaultResetScopes())}
              >
                Chọn mặc định (bắt buộc)
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setResetScopes(RESET_SCOPE_DEFINITIONS.map((d) => d.id))}
              >
                Chọn tất cả
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--ink-primary)' }}>
              1. Nội dung mặc định (Bắt buộc khi nhận lại giao dịch từ đầu)
            </div>
            {RESET_SCOPE_DEFINITIONS.filter((d) => d.group === 'required').map((def) => {
              const checked = resetScopes.includes(def.id);
              const requiredBy = RESET_SCOPE_DEFINITIONS.filter(
                (parent) => parent.id !== def.id && resetScopes.includes(parent.id) && parent.requires.includes(def.id),
              );
              return (
                <label
                  key={def.id}
                  className="flat-well"
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 10,
                    padding: '10px 12px',
                    cursor: 'pointer',
                    borderColor: checked ? 'var(--danger-border, rgba(220,38,38,0.35))' : undefined,
                    background: checked ? 'var(--danger-soft, rgba(220,38,38,0.05))' : undefined,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    style={{ marginTop: 3 }}
                    onChange={(e) => setResetScopes((prev) => toggleResetScope(prev, def.id, e.target.checked))}
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: '13.5px' }}>{def.label}</strong>
                      <code className="mono" style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>{def.id}</code>
                      <span className="badge badge-warning" style={{ fontSize: '10.5px' }}>Mặc định</span>
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: 2 }}>
                      {def.description}
                    </div>
                    {def.requires.length > 0 && (
                      <div style={{ fontSize: '11.5px', color: 'var(--ink-muted)', marginTop: 2 }}>
                        Tự động chọn kèm:{' '}
                        {def.requires
                          .map((r) => RESET_SCOPE_DEFINITIONS.find((x) => x.id === r)?.label || r)
                          .join(', ')}
                      </div>
                    )}
                    {requiredBy.length > 0 && (
                      <div style={{ fontSize: '11.5px', color: 'var(--danger)', marginTop: 2 }}>
                        Đang liên kết bắt buộc với: {requiredBy.map((p) => p.label).join(', ')}
                      </div>
                    )}
                  </div>
                </label>
              );
            })}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--ink-primary)' }}>
              2. Nội dung tuỳ chọn (Không tích mặc định)
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: 8 }}>
              {RESET_SCOPE_DEFINITIONS.filter((d) => d.group === 'optional').map((def) => {
                const checked = resetScopes.includes(def.id);
                const requiredBy = RESET_SCOPE_DEFINITIONS.filter(
                  (parent) => parent.id !== def.id && resetScopes.includes(parent.id) && parent.requires.includes(def.id),
                );
                return (
                  <label
                    key={def.id}
                    className="flat-well"
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 10,
                      padding: '10px 12px',
                      cursor: 'pointer',
                      borderColor: checked ? 'var(--danger-border, rgba(220,38,38,0.35))' : undefined,
                      background: checked ? 'var(--danger-soft, rgba(220,38,38,0.05))' : undefined,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      style={{ marginTop: 3 }}
                      onChange={(e) => setResetScopes((prev) => toggleResetScope(prev, def.id, e.target.checked))}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: '13px' }}>{def.label}</strong>
                        <code className="mono" style={{ fontSize: '10.5px', color: 'var(--ink-muted)' }}>{def.id}</code>
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: 2 }}>
                        {def.description}
                      </div>
                      {def.requires.length > 0 && (
                        <div style={{ fontSize: '11px', color: 'var(--ink-muted)', marginTop: 2 }}>
                          Tự động chọn kèm:{' '}
                          {def.requires
                            .map((r) => RESET_SCOPE_DEFINITIONS.find((x) => x.id === r)?.label || r)
                            .join(', ')}
                        </div>
                      )}
                      {requiredBy.length > 0 && (
                        <div style={{ fontSize: '11px', color: 'var(--danger)', marginTop: 2 }}>
                          Đang liên kết với: {requiredBy.map((p) => p.label).join(', ')}
                        </div>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          </div>

          <label className="switch-row" style={{ cursor: 'pointer' }}>
            <div className="switch-copy">
              <strong>Đặt lại bộ đếm ID (sqlite_sequence) về #1</strong>
              <span>Giao dịch mới nhận vào sau khi reset sẽ đếm lại từ #1 cho các bảng đã chọn xoá.</span>
            </div>
            <input
              type="checkbox"
              checked={resetSequenceFlag}
              onChange={(e) => setResetSequenceFlag(e.target.checked)}
            />
          </label>

          <div
            className="flat-well"
            style={{
              borderColor: 'var(--danger-border, rgba(220,38,38,0.35))',
              background: 'var(--danger-soft, rgba(220,38,38,0.05))',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ fontSize: '12.5px', color: 'var(--danger)', flex: '1 1 260px' }}>
              Hãy tải bản sao lưu ở tab <strong>Sao lưu &amp; Khôi phục</strong> trước nếu cần giữ lại lịch sử cũ. Khi bấm nút bên cạnh, hệ thống sẽ mở popup yêu cầu nhập lại mật khẩu quản trị để xác nhận.
            </div>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={resettingData || resetScopes.length === 0}
              onClick={() => {
                setResetPassword('');
                setResetError('');
                setShowResetModal(true);
              }}
            >
              <Trash2 size={14} aria-hidden="true" />
              <span>Thực hiện Reset dữ liệu</span>
            </button>
          </div>
        </div>
      </section>

      {showResetModal && createPortal(
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!resettingData) setShowResetModal(false);
          }}
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 460 }}>
            <div className="modal-header">
              <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8, color: 'var(--danger)' }}>
                <Lock size={16} aria-hidden="true" />
                <span>Xác nhận mật khẩu để Reset dữ liệu</span>
              </h3>
            </div>
            <form
              className="modal-body"
              style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
              onSubmit={async (e) => {
                e.preventDefault();
                if (!resetPassword) {
                  setResetError('Vui lòng nhập mật khẩu quản trị');
                  return;
                }
                setResettingData(true);
                setResetError('');
                try {
                  const res = await api.resetSelectedData({
                    scopes: resetScopes,
                    reset_sequence: resetSequenceFlag,
                    password: resetPassword,
                  });
                  setResetPassword('');
                  setShowResetModal(false);
                  notify(
                    `Đã xoá ${res.data.cleared_tables.length} bảng dữ liệu${res.data.reset_sequence ? ' và đặt lại ID về #1' : ''}!`,
                  );
                  await onResetSuccess?.();
                } catch (err) {
                  setResetError(err instanceof Error ? err.message : 'Xác thực hoặc reset dữ liệu thất bại');
                } finally {
                  setResettingData(false);
                }
              }}
            >
              <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                Bạn sắp xoá sạch dữ liệu của <strong>{resetScopes.length} nhóm bảng</strong> (
                {resetScopes
                  .map((id) => RESET_SCOPE_DEFINITIONS.find((d) => d.id === id)?.label || id)
                  .join(', ')}
                )
                {resetSequenceFlag ? ' và đặt lại bộ đếm ID về #1' : ''}. Thao tác này không thể hoàn tác.
              </div>

              <label className="field">
                <span className="field-label">Nhập lại mật khẩu quản trị</span>
                <input
                  type="password"
                  className="input"
                  autoFocus
                  required
                  placeholder="Nhập mật khẩu đăng nhập..."
                  value={resetPassword}
                  onChange={(e) => {
                    setResetPassword(e.target.value);
                    if (resetError) setResetError('');
                  }}
                />
              </label>

              {resetError && (
                <div style={{ fontSize: '12.5px', color: 'var(--danger)' }}>
                  {resetError}
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button
                  type="button"
                  className="btn"
                  disabled={resettingData}
                  onClick={() => setShowResetModal(false)}
                >
                  Huỷ
                </button>
                <button
                  type="submit"
                  className="btn btn-danger"
                  disabled={resettingData || !resetPassword}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  <span>{resettingData ? 'Đang xoá...' : 'Xác nhận xoá dữ liệu'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
