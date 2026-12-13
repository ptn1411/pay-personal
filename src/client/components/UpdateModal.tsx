import React, { useEffect, useRef } from 'react';
import { ExternalLink, RefreshCw, Sparkles, CheckCircle2, X, GitBranch, Users, Heart, Bug } from 'lucide-react';
import type { SystemVersionStatus } from '../../shared/types';
import { APP_VERSION } from '../../shared/version';
import { openBugReport } from '../error-tracker';

interface UpdateModalProps {
  open: boolean;
  status: SystemVersionStatus | null;
  checking: boolean;
  onClose: () => void;
  onCheckNow: () => void;
  onDismissVersion: (version: string) => void;
}

export function UpdateModal({
  open,
  status,
  checking,
  onClose,
  onCheckNow,
  onDismissVersion,
}: UpdateModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  const currentVersion = status?.current_version || APP_VERSION;
  const latestVersion = status?.latest_version || currentVersion;
  const hasUpdate = Boolean(status?.update_available);
  const upstreamRepo = status?.upstream_repo || 'ptn1411/pay-personal';
  const releaseUrl = status?.release_url || `https://github.com/${upstreamRepo}/releases`;

  return (
    <dialog
      ref={dialogRef}
      className="drawer"
      aria-label="Thông tin phiên bản & Cập nhật hệ thống"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <Sparkles size={16} aria-hidden="true" />
              <span>Cập nhật phiên bản Pay Personal</span>
            </h3>
            {hasUpdate ? (
              <span className="badge badge-brand mono">Có bản mới v{latestVersion}</span>
            ) : (
              <span className="badge badge-success mono" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <CheckCircle2 size={12} aria-hidden="true" />
                <span>Đang mới nhất (v{currentVersion})</span>
              </span>
            )}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Đóng cửa sổ cập nhật">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="dialog-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="ledger-table">
            <div className="ledger-cell">
              <span className="ledger-label">Phiên bản đang chạy</span>
              <div className="ledger-val mono" style={{ fontWeight: 700 }}>
                v{currentVersion}
              </div>
            </div>
            <div className="ledger-cell">
              <span className="ledger-label">Phiên bản mới nhất trên GitHub</span>
              <div className="ledger-val mono" style={{ fontWeight: 700 }}>
                v{latestVersion}
              </div>
            </div>
          </div>

          {status?.check_error && (
            <div className="flat-well" style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
              Không lấy được bản phát hành mới từ GitHub lúc này ({status.check_error}). Dữ liệu thanh toán vẫn hoạt động bình thường.
            </div>
          )}

          {status?.release_notes && (
            <div>
              <div className="field-label" style={{ marginBottom: 6 }}>
                Ghi chú phát hành ({status.release_name || `v${latestVersion}`})
              </div>
              <pre
                className="flat-well"
                style={{
                  margin: 0,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                  maxHeight: 200,
                  overflowY: 'auto',
                  fontSize: '12.5px',
                  lineHeight: 1.55,
                  fontFamily: 'inherit',
                }}
              >
                {status.release_notes}
              </pre>
            </div>
          )}

          <div className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '13.5px' }}>
              <GitBranch size={14} aria-hidden="true" />
              <span>Cách cập nhật trong 1 phút (Không mất dữ liệu D1)</span>
            </strong>
            <ol style={{ margin: 0, paddingLeft: 18, fontSize: '13px', lineHeight: 1.6, color: 'var(--ink-secondary)' }}>
              <li>
                <strong>Nếu bạn đã Fork repo trên GitHub:</strong> mở kho <code className="mono">pay-personal</code> trong tài khoản GitHub của bạn → bấm nút <strong>Sync fork</strong> → chọn <strong>Update branch</strong>.
              </li>
              <li>
                <strong>Nếu trước đây bạn bấm Deploy to Cloudflare (Clone):</strong> mở kho của bạn trên GitHub → vào tab <strong>Actions</strong> → chọn <strong>Sync Upstream (Cập nhật bản mới)</strong> → bấm <strong>Run workflow</strong>.
              </li>
              <li>
                <strong>Cloudflare Workers Builds</strong> sẽ tự động build lại và đẩy bản mới trong ~1 phút. Mọi giao dịch, tài khoản ngân hàng, webhook và cấu hình trên D1 được giữ nguyên 100%.
              </li>
            </ol>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <a
                href={releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-primary btn-sm"
              >
                <ExternalLink size={13} aria-hidden="true" />
                <span>Xem chi tiết trên GitHub</span>
              </a>
              <button type="button" className="btn btn-sm" disabled={checking} onClick={onCheckNow}>
                <RefreshCw size={13} className={checking ? 'spin-icon' : ''} aria-hidden="true" />
                <span>{checking ? 'Đang kiểm tra...' : 'Kiểm tra lại ngay'}</span>
              </button>
            </div>
            {hasUpdate && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onDismissVersion(latestVersion)}
              >
                Tạm ẩn bản v{latestVersion}
              </button>
            )}
          </div>

          <div className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '13.5px' }}>
              <Users size={14} aria-hidden="true" />
              <span>Cộng đồng & Ủng hộ dự án</span>
            </strong>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <a
                href="https://www.facebook.com/ptn1411/"
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-sm"
              >
                <ExternalLink size={13} aria-hidden="true" />
                <span>Facebook tác giả</span>
              </a>
              <a
                href="https://www.facebook.com/groups/1131270302617994"
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-sm"
              >
                <Users size={13} aria-hidden="true" />
                <span>Nhóm cộng đồng Facebook</span>
              </a>
              <a
                href="https://me.momo.vn/ptn1411"
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-sm"
              >
                <Heart size={13} aria-hidden="true" />
                <span>Donate (MoMo)</span>
              </a>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  onClose();
                  openBugReport({
                    category: 'feedback',
                    title: `Phản hồi phiên bản v${currentVersion}`,
                  });
                }}
              >
                <Bug size={13} aria-hidden="true" />
                <span>Báo lỗi phiên bản này</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </dialog>
  );
}
