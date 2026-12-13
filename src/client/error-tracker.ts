import { redactSensitiveText } from '../shared/bug-report';
import type { BugReportInitialContext, ClientErrorLogEntry } from '../shared/types';

export const OPEN_BUG_REPORT_EVENT = 'pp:open-bug-report';

const MAX_CLIENT_ERROR_LOGS = 10;
const recentErrors: ClientErrorLogEntry[] = [];
let nextErrorId = 1;
let lastSystemErrorAt = 0;

export function openBugReport(context?: BugReportInitialContext): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<BugReportInitialContext>(OPEN_BUG_REPORT_EVENT, {
      detail: context || {},
    }),
  );
}

export function recordClientError(
  input: Omit<ClientErrorLogEntry, 'id' | 'timestamp'>,
  markSystemToast = true,
): ClientErrorLogEntry {
  const entry: ClientErrorLogEntry = {
    id: nextErrorId++,
    timestamp: new Date().toISOString(),
    kind: input.kind,
    message: redactSensitiveText(String(input.message || 'Unknown error')).slice(0, 400),
    ...(input.source ? { source: redactSensitiveText(String(input.source)).slice(0, 180) } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.stack ? { stack: redactSensitiveText(String(input.stack)).slice(0, 1200) } : {}),
  };
  recentErrors.unshift(entry);
  if (recentErrors.length > MAX_CLIENT_ERROR_LOGS) {
    recentErrors.length = MAX_CLIENT_ERROR_LOGS;
  }
  if (markSystemToast) {
    lastSystemErrorAt = Date.now();
  }
  return entry;
}

export function getRecentClientErrors(): ClientErrorLogEntry[] {
  return recentErrors.map((e) => ({ ...e }));
}

export function clearRecentClientErrors(): void {
  recentErrors.length = 0;
  lastSystemErrorAt = 0;
}

export function consumeRecentSystemErrorFlag(windowMs = 1500): boolean {
  if (!lastSystemErrorAt) return false;
  const withinWindow = Date.now() - lastSystemErrorAt <= windowMs;
  lastSystemErrorAt = 0;
  return withinWindow;
}

export function installGlobalErrorListeners(): () => void {
  if (typeof window === 'undefined') return () => {};

  const onError = (event: ErrorEvent) => {
    const err = event.error instanceof Error ? event.error : null;
    recordClientError(
      {
        kind: 'runtime',
        message: err?.message || event.message || 'Unhandled runtime error',
        source: event.filename ? `${event.filename}:${event.lineno || 0}` : undefined,
        stack: err?.stack,
      },
      false,
    );
  };

  const onRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    const msg =
      reason instanceof Error
        ? reason.message
        : typeof reason === 'string'
          ? reason
          : 'Unhandled promise rejection';
    recordClientError(
      {
        kind: 'unhandled_rejection',
        message: msg,
        stack: reason instanceof Error ? reason.stack : undefined,
      },
      false,
    );
  };

  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}
