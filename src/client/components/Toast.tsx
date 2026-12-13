import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { CheckCircle2, AlertCircle, Info, X, Copy, Check, Bug } from 'lucide-react';
import type { BugReportInitialContext } from '../../shared/types';
import { consumeRecentSystemErrorFlag, openBugReport } from '../error-tracker';

export type ToastTone = 'ok' | 'error' | 'info';

export interface ToastNotifyOptions {
  systemError?: boolean;
  reportDraft?: BugReportInitialContext;
}

interface ToastMessage {
  id: number;
  text: string;
  type: ToastTone;
  systemError?: boolean;
  reportDraft?: BugReportInitialContext;
}

interface ToastContextValue {
  notify: (text: string, type?: ToastTone, opts?: ToastNotifyOptions) => void;
  copyText: (text: string, label?: string) => void;
}

const ToastContext = createContext<ToastContextValue>({
  notify: () => {},
  copyText: () => {},
});

let nextToastId = 1;

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastMessage[]>([]);

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback(
    (text: string, type: ToastTone = 'ok', opts?: ToastNotifyOptions) => {
      const id = nextToastId++;
      const isSystemError =
        type === 'error' &&
        (Boolean(opts?.systemError) ||
          consumeRecentSystemErrorFlag(1500) ||
          /\bHTTP\s*5\d\d\b|Internal\s+.*error|Failed to fetch|NetworkError|Chưa kết nối được máy chủ/i.test(
            text,
          ));
      setItems((prev) => [
        ...prev.slice(-3),
        { id, text, type, systemError: isSystemError, reportDraft: opts?.reportDraft },
      ]);
      window.setTimeout(() => {
        dismiss(id);
      }, isSystemError ? 6000 : 3200);
    },
    [dismiss],
  );

  const copyText = useCallback(
    (text: string, label = 'nội dung') => {
      void navigator.clipboard.writeText(text).then(
        () => notify(`Đã sao chép ${label}`),
        () => notify(`Không thể sao chép ${label}`, 'error'),
      );
    },
    [notify],
  );

  return (
    <ToastContext.Provider value={{ notify, copyText }}>
      {children}
      <div className="toast-stack" role="status" aria-live="polite">
        {items.map((t) => (
          <div
            key={t.id}
            className={`toast-item${t.type === 'error' ? ' is-error' : t.type === 'info' ? ' is-info' : ''}`}
          >
            <span className="toast-icon" aria-hidden="true">
              {t.type === 'error' ? (
                <AlertCircle size={16} />
              ) : t.type === 'info' ? (
                <Info size={16} />
              ) : (
                <CheckCircle2 size={16} />
              )}
            </span>
            <span className="toast-text">{t.text}</span>
            {t.systemError && (
              <button
                type="button"
                className="btn btn-sm"
                style={{ padding: '3px 8px', fontSize: '11.5px', flexShrink: 0 }}
                onClick={() => {
                  openBugReport(
                    t.reportDraft || {
                      category: 'api_webhook',
                      title: `Lỗi hệ thống: ${t.text.slice(0, 90)}`,
                    },
                  );
                  dismiss(t.id);
                }}
              >
                <Bug size={12} aria-hidden="true" />
                <span>Báo lỗi</span>
              </button>
            )}
            <button
              type="button"
              className="toast-close"
              onClick={() => dismiss(t.id)}
              aria-label="Đóng thông báo"
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}

interface CopyChipProps {
  value: string;
  label?: string;
  displayValue?: string;
  className?: string;
  stopPropagation?: boolean;
}

export function CopyChip({
  value,
  label = 'mã',
  displayValue,
  className = 'code-chip',
  stopPropagation = false,
}: CopyChipProps) {
  const { copyText } = useToast();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (stopPropagation) e.stopPropagation();
    copyText(value, label);
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1600);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (stopPropagation && (e.key === 'Enter' || e.key === ' ')) {
      e.stopPropagation();
    }
  };

  return (
    <button
      type="button"
      className={`${className}${copied ? ' is-copied' : ''}`}
      onClick={handleCopy}
      onKeyDown={handleKeyDown}
      title={`Sao chép ${label}: ${value}`}
      aria-label={`Sao chép ${label} ${value}`}
    >
      <span>{displayValue ?? value}</span>
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
    </button>
  );
}

interface CopyIconButtonProps {
  value: string;
  label?: string;
  text?: string;
  copiedText?: string;
  size?: 'sm' | 'md';
  variant?: 'default' | 'ghost';
}

export function CopyButton({
  value,
  label = 'nội dung',
  text,
  copiedText = 'Đã chép',
  size = 'md',
  variant = 'default',
}: CopyIconButtonProps) {
  const { copyText } = useToast();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleClick = () => {
    if (!value) return;
    copyText(value, label);
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <button
      type="button"
      className={`btn${size === 'sm' ? ' btn-sm' : ''}${variant === 'ghost' ? ' btn-ghost' : ''}${copied ? ' is-copied-btn' : ''}`}
      onClick={handleClick}
      disabled={!value}
      aria-label={`Sao chép ${label}`}
      title={`Sao chép ${label}`}
    >
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      {text !== undefined && <span>{copied ? copiedText : text}</span>}
    </button>
  );
}
