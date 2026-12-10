import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bug,
  Copy,
  Download,
  ExternalLink,
  RotateCcw,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import { buildBugReportMarkdown, buildGitHubIssueSubmission } from '../../shared/bug-report';
import type {
  BugReportCategory,
  BugReportInitialContext,
  SystemDiagnosticsSnapshot,
} from '../../shared/types';
import { APP_VERSION } from '../../shared/version';
import { api } from '../api';
import { getRecentClientErrors } from '../error-tracker';
import { useToast } from './Toast';

interface BugReportModalProps {
  open: boolean;
  initialContext: BugReportInitialContext | null;
  activeTab: string;
  upstreamRepo?: string | null;
  realtimeStatus?: string;
  isOnline?: boolean;
  onClose: () => void;
}

const CATEGORIES: Array<{ id: BugReportCategory; label: string }> = [
  { id: 'parser_mismatch', label: 'Lỗi tách tin NH' },
  { id: 'ui_crash', label: 'Crash / Lỗi UI' },
  { id: 'api_webhook', label: 'Webhook / API' },
  { id: 'feedback', label: 'Góp ý / Khác' },
];

export function BugReportModal({
  open,
  initialContext,
  activeTab,
  upstreamRepo,
  realtimeStatus,
  isOnline = true,
  onClose,
}: BugReportModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const { notify, copyText } = useToast();

  const [category, setCategory] = useState<BugReportCategory>('parser_mismatch');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [includeSample, setIncludeSample] = useState(true);
  const [maskAmountsAndOrders, setMaskAmountsAndOrders] = useState(false);
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);
  const [customMarkdown, setCustomMarkdown] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<SystemDiagnosticsSnapshot | null>(null);
  const [loadingDiag, setLoadingDiag] = useState(false);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) {
      dlg.showModal();
    } else if (!open && dlg.open) {
      dlg.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setCategory(initialContext?.category || 'feedback');
    setTitle(initialContext?.title || '');
    setDescription(initialContext?.description || '');
    setIncludeSample(
      Boolean(
        initialContext?.sampleText?.trim() ||
          initialContext?.parsedSummary?.trim() ||
          initialContext?.errorStack?.trim(),
      ),
    );
    setMaskAmountsAndOrders(false);
    setIncludeDiagnostics(true);
    setCustomMarkdown(null);

    let cancelled = false;
    setLoadingDiag(true);
    void api
      .getSystemDiagnostics()
      .then((res) => {
        if (!cancelled) setDiagnostics(res.data);
      })
      .catch(() => {
        if (!cancelled) setDiagnostics(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDiag(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, initialContext]);

  const recentErrors = useMemo(() => (open ? getRecentClientErrors() : []), [open]);

  const generatedMarkdown = useMemo(
    () =>
      buildBugReportMarkdown({
        category,
        title,
        description,
        includeSample,
        maskAmountsAndOrders,
        sampleText: initialContext?.sampleText,
        sourceChannel: initialContext?.sourceChannel,
        sender: initialContext?.sender,
        parsedSummary: initialContext?.parsedSummary,
        errorStack: initialContext?.errorStack,
        includeDiagnostics,
        activeTab: initialContext?.activeTab || activeTab,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
        online: isOnline,
        realtimeStatus,
        diagnostics,
        recentErrors,
      }),
    [
      category,
      title,
      description,
      includeSample,
      maskAmountsAndOrders,
      initialContext,
      includeDiagnostics,
      activeTab,
      isOnline,
      realtimeStatus,
      diagnostics,
      recentErrors,
    ],
  );

  const effectiveMarkdown = customMarkdown ?? generatedMarkdown;

  const handleOpenGitHubIssue = async () => {
    const sub = buildGitHubIssueSubmission({
      upstreamRepo: upstreamRepo || diagnostics?.upstream_repo,
      category,
      title,
      markdownBody: effectiveMarkdown,
    });
    if (sub.truncatedForUrl && typeof navigator !== 'undefined' && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(sub.fullMarkdown);
        notify('Nội dung chi tiết đã chép vào Clipboard — bấm Ctrl+V dán thêm vào GitHub Issue', 'info');
      } catch {
        // ignore clipboard errors when offline/blocked
      }
    }
    window.open(sub.url, '_blank', 'noopener,noreferrer');
  };

  const handleDownloadMd = () => {
    const blob = new Blob([effectiveMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pay-personal-bug-report-${new Date().toISOString().slice(0, 10)}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    notify('Đã tải file báo cáo .md về máy');
  };

  const hasAttachableContext = Boolean(
    initialContext?.sampleText?.trim() ||
      initialContext?.parsedSummary?.trim() ||
      initialContext?.errorStack?.trim(),
  );

  return (
    <dialog
      ref={dialogRef}
      className="drawer"
      aria-label="Báo cáo lỗi & Góp ý hệ thống"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h3 style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <Bug size={16} aria-hidden="true" />
              <span>Báo cáo lỗi &amp; Góp ý (v{diagnostics?.app_version || APP_VERSION})</span>
            </h3>
            <span className="badge badge-success" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <ShieldCheck size={12} aria-hidden="true" />
              <span>Tự động ẩn STK, SĐT, số dư &amp; Token</span>
            </span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            aria-label="Đóng cửa sổ báo cáo lỗi"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="dialog-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <div className="field-label" style={{ marginBottom: 6 }}>
              Phân loại sự cố
            </div>
            <div className="segmented" role="tablist" aria-label="Phân loại báo cáo lỗi">
              {CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={category === c.id ? 'is-active' : ''}
                  onClick={() => setCategory(c.id)}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>

          <label className="field">
            <span className="field-label">Tiêu đề ngắn gọn</span>
            <input
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Ví dụ: Thông báo ACB không tách được mã đơn hoặc webhook báo lỗi"
            />
          </label>

          <label className="field">
            <span className="field-label">Mô tả chi tiết / Mong muốn xử lý</span>
            <textarea
              className="input"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Bạn đang thao tác ở màn hình nào? Kết quả đúng bạn kỳ vọng là gì?"
            />
          </label>

          <div className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: '13px' }}>
            {hasAttachableContext && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={includeSample}
                  onChange={(e) => setIncludeSample(e.target.checked)}
                />
                <span>
                  Đính kèm mẫu thông báo / log lỗi ngữ cảnh (đã ẩn STK, SĐT, số dư, họ tên nhưng giữ nguyên cấu trúc tách Regex)
                </span>
              </label>
            )}
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={maskAmountsAndOrders}
                onChange={(e) => setMaskAmountsAndOrders(e.target.checked)}
              />
              <span>Ẩn luôn cả số tiền giao dịch &amp; mã đơn hàng (thành 100,000 / DH0000)</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={includeDiagnostics}
                onChange={(e) => setIncludeDiagnostics(e.target.checked)}
              />
              <span>
                Đính kèm chẩn đoán hệ thống ({loadingDiag ? 'đang lấy cờ Worker...' : diagnostics ? 'đã kèm cờ Worker an toàn' : 'chỉ dữ liệu trình duyệt'} + {recentErrors.length} lỗi JS/API gần nhất)
              </span>
            </label>
          </div>

          <div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                marginBottom: 6,
              }}
            >
              <span className="field-label" style={{ margin: 0 }}>
                Bản xem trước báo cáo (Có thể xoá / sửa tay trực tiếp trước khi gửi)
              </span>
              {customMarkdown !== null && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setCustomMarkdown(null)}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  <span>Khôi phục bản tự tạo</span>
                </button>
              )}
            </div>
            <textarea
              className="input mono"
              rows={9}
              style={{ fontSize: '12px', lineHeight: 1.5 }}
              value={effectiveMarkdown}
              onChange={(e) => setCustomMarkdown(e.target.value)}
            />
            <div className="field-hint" style={{ marginTop: 4 }}>
              Mẹo: Sau khi mở trang GitHub Issue, nếu có ảnh chụp màn hình bạn có thể nhấn Ctrl+V để dán thẳng vào mô tả.
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleOpenGitHubIssue()}
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>Mở GitHub Issue điền sẵn</span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => copyText(effectiveMarkdown, 'báo cáo lỗi Markdown')}
            >
              <Copy size={13} aria-hidden="true" />
              <span>Sao chép Markdown</span>
            </button>
            <button type="button" className="btn btn-sm" onClick={handleDownloadMd}>
              <Download size={13} aria-hidden="true" />
              <span>Tải file .md</span>
            </button>
          </div>

          <div className="flat-well" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>
              Không dùng GitHub? Chép bản báo lỗi ở trên rồi gửi nhanh qua:
            </span>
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
              href="https://www.facebook.com/ptn1411/"
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-sm"
            >
              <ExternalLink size={13} aria-hidden="true" />
              <span>Facebook tác giả</span>
            </a>
          </div>
        </div>
      </div>
    </dialog>
  );
}
