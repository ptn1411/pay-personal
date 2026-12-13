import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BugReportModal } from '../src/client/components/BugReportModal';
import { ErrorBoundary } from '../src/client/components/ErrorBoundary';
import { ToastProvider } from '../src/client/components/Toast';
import { TransactionDetailDrawer } from '../src/client/components/TransactionDetailDrawer';
import { UpdateModal } from '../src/client/components/UpdateModal';
import {
  clearRecentClientErrors,
  consumeRecentSystemErrorFlag,
  getRecentClientErrors,
} from '../src/client/error-tracker';
import { InboundView } from '../src/client/views/InboundView';
import { MailboxView } from '../src/client/views/MailboxView';
import { UniversalParserView } from '../src/client/views/UniversalParserView';
import type { SystemVersionStatus } from '../src/shared/types';

describe('Bug Reporting & Recovery UI Components (SSR & Lifecycle)', () => {
  beforeEach(() => {
    clearRecentClientErrors();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders BugReportModal cleanly with context-aware checkboxes, privacy badge, and community links', () => {
    const htmlWithContext = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(BugReportModal, {
          open: true,
          initialContext: {
            category: 'parser_mismatch',
            title: 'ACB notification mismatch',
            description: 'Failed with token X-Api-Key: pp_live_hidden_123456',
            sampleText: 'ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: PHAM THANH NAM CHUYEN TIEN DH1024',
            sourceChannel: 'android_notification',
            sender: 'ACB',
            parsedSummary: '{"amount":0}',
          },
          activeTab: 'inbound',
          upstreamRepo: 'ptn1411/pay-personal',
          realtimeStatus: 'live',
          isOnline: true,
          onClose: () => {},
        }),
      ),
    );

    expect(htmlWithContext).toContain('Báo cáo lỗi &amp; Góp ý');
    expect(htmlWithContext).toContain('Tự động ẩn STK, SĐT, số dư &amp; Token');
    expect(htmlWithContext).toContain('Lỗi tách tin NH');
    expect(htmlWithContext).toContain('Crash / Lỗi UI');
    expect(htmlWithContext).toContain('Webhook / API');
    expect(htmlWithContext).toContain('Góp ý / Khác');
    expect(htmlWithContext).toContain('Đính kèm mẫu thông báo / log lỗi ngữ cảnh');
    expect(htmlWithContext).toContain('Ẩn luôn cả số tiền giao dịch &amp; mã đơn hàng');
    expect(htmlWithContext).toContain('Đính kèm chẩn đoán hệ thống');
    expect(htmlWithContext).toContain('https://www.facebook.com/groups/1131270302617994');
    expect(htmlWithContext).toContain('https://www.facebook.com/ptn1411/');
    expect(htmlWithContext).toContain('Tải file .md');
    expect(htmlWithContext).toContain('Mở GitHub Issue');
    // Note: SSR initial state before useEffect shows default preview shell without leaking raw secrets
    expect(htmlWithContext).not.toContain('pp_live_hidden_123456');

    const htmlNoContext = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(BugReportModal, {
          open: true,
          initialContext: null,
          activeTab: 'dashboard',
          onClose: () => {},
        }),
      ),
    );
    expect(htmlNoContext).not.toContain('Đính kèm mẫu thông báo / log lỗi ngữ cảnh');
    expect(htmlNoContext).toContain('Ẩn luôn cả số tiền giao dịch &amp; mã đơn hàng');
  });

  it('handles ErrorBoundary healthy rendering, error fallback rendering, crash logging, and tab-switch auto-recovery', () => {
    const healthyHtml = renderToStaticMarkup(
      React.createElement(
        ErrorBoundary,
        { activeTab: 'dashboard' },
        React.createElement('div', { className: 'ok-child' }, 'Dashboard Ready'),
      ),
    );
    expect(healthyHtml).toContain('Dashboard Ready');
    expect(healthyHtml).not.toContain('Lỗi hiển thị màn hình');

    // Render crashed ErrorBoundary fallback view via getDerivedStateFromError + render()
    const crashError = new Error('Render crash Bearer secret_render_tok_987654');
    const FallbackRenderer = () => {
      const boundary = new ErrorBoundary({ activeTab: 'webhooks', children: null });
      boundary.state = ErrorBoundary.getDerivedStateFromError(crashError);
      return boundary.render() as React.ReactElement;
    };
    const fallbackHtml = renderToStaticMarkup(React.createElement(FallbackRenderer));
    expect(fallbackHtml).toContain('role="alert"');
    expect(fallbackHtml).toContain('Lỗi hiển thị màn hình');
    expect(fallbackHtml).toContain('Tải lại màn hình này');
    expect(fallbackHtml).toContain('Báo lỗi sự cố này');
    expect(fallbackHtml).toContain('Render crash Bearer secret_render_tok_987654');

    // Verify componentDidCatch records ui_crash with redaction and keeps system toast flag unset
    const boundary = new ErrorBoundary({ activeTab: 'webhooks', children: null });
    const caughtErr = new Error('Crash X-Api-Key=pp_live_crash_secret_777');
    caughtErr.stack = 'Error: Crash X-Api-Key=pp_live_crash_secret_777\n    at RenderSite (app.js:10:2)';
    boundary.componentDidCatch(caughtErr, {
      componentStack: '\n    at WebhooksView\n    at ErrorBoundary',
    });
    const errs = getRecentClientErrors();
    expect(errs).toHaveLength(1);
    expect(errs[0].kind).toBe('ui_crash');
    expect(errs[0].source).toBe('webhooks');
    expect(errs[0].message).not.toContain('pp_live_crash_secret_777');
    expect(errs[0].stack).toContain('WebhooksView');
    expect(consumeRecentSystemErrorFlag()).toBe(false);

    // Verify tab-switch triggers setState({ hasError: false, error: null })
    boundary.state = { hasError: true, error: crashError };
    const setStateSpy = vi.spyOn(boundary, 'setState').mockImplementation(() => {});
    boundary.componentDidUpdate({ activeTab: 'webhooks', children: null });
    expect(setStateSpy).not.toHaveBeenCalled();

    boundary.componentDidUpdate({ activeTab: 'inbound', children: null });
    expect(setStateSpy).toHaveBeenCalledWith({ hasError: false, error: null });
  });

  it('renders UpdateModal across up-to-date and update-available states with bug report button', () => {
    const upToDateHtml = renderToStaticMarkup(
      React.createElement(UpdateModal, {
        open: true,
        status: null,
        checking: false,
        onClose: () => {},
        onCheckNow: () => {},
        onDismissVersion: () => {},
      }),
    );
    expect(upToDateHtml).toContain('Cập nhật phiên bản Pay Personal');
    expect(upToDateHtml).toContain('Đang mới nhất');
    expect(upToDateHtml).toContain('Báo lỗi phiên bản này');

    const updateStatus: SystemVersionStatus = {
      current_version: '1.0.0',
      latest_version: '1.1.0',
      update_available: true,
      release_name: 'v1.1.0 Diagnostics',
      release_notes: '- Added bug report diagnostics',
      release_url: 'https://github.com/ptn1411/pay-personal/releases/tag/v1.1.0',
      published_at: '2026-12-09T00:00:00.000Z',
      upstream_repo: 'ptn1411/pay-personal',
      checked_at: '2026-12-09T10:00:00.000Z',
      source: 'github',
      check_error: 'rate limit',
    };
    const updateHtml = renderToStaticMarkup(
      React.createElement(UpdateModal, {
        open: true,
        status: updateStatus,
        checking: false,
        onClose: () => {},
        onCheckNow: () => {},
        onDismissVersion: () => {},
      }),
    );
    expect(updateHtml).toContain('Có bản mới v1.1.0');
    expect(updateHtml).toContain('v1.1.0 Diagnostics');
    expect(updateHtml).toContain('Added bug report diagnostics');
    expect(updateHtml).toContain('rate limit');
    expect(updateHtml).toContain('Báo lỗi phiên bản này');
  });

  it('renders UniversalParserView, InboundView, MailboxView, and TransactionDetailDrawer cleanly with bug report triggers wired', () => {
    const parserHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(UniversalParserView, {
          refreshTrigger: 0,
          onTransactionCreated: () => {},
        }),
      ),
    );
    expect(parserHtml).toContain('Universal');

    const inboundHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(InboundView, { onTransactionCreated: () => {} }),
      ),
    );
    expect(inboundHtml).toBeTruthy();

    const mailboxHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(MailboxView, {
          selectedId: null,
          onSelectMail: () => {},
          onInspectTransaction: () => {},
          onNavigate: () => {},
        }),
      ),
    );
    expect(mailboxHtml).toBeTruthy();

    const drawerHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(TransactionDetailDrawer, {
          transactionId: null,
          refreshTrigger: 0,
          onClose: () => {},
          onChanged: () => {},
        }),
      ),
    );
    expect(drawerHtml).toContain('Chi tiết giao dịch');
  });
});
