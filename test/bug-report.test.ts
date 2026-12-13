import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildBugReportMarkdown,
  buildGitHubIssueSubmission,
  MAX_GITHUB_ISSUE_URL_CHARS,
  redactSensitiveText,
} from '../src/shared/bug-report';
import type { SystemDiagnosticsSnapshot } from '../src/shared/types';
import {
  clearRecentClientErrors,
  consumeRecentSystemErrorFlag,
  getRecentClientErrors,
  installGlobalErrorListeners,
  OPEN_BUG_REPORT_EVENT,
  openBugReport,
  recordClientError,
} from '../src/client/error-tracker';
import { api, setOnUnauthorized, UnauthorizedError } from '../src/client/api';
import type { Env } from '../src/worker/env';
import worker from '../src/worker/index';
import { parseBankNotification } from '../src/worker/parser';
import { createMemoryD1 } from './helpers/d1-sqlite';

async function loginAdmin(env: Env): Promise<string> {
  const res = await worker.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env,
  );
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${match[1]}`;
}

function makeDiagSnapshot(overrides?: Partial<SystemDiagnosticsSnapshot>): SystemDiagnosticsSnapshot {
  return {
    app_version: '1.9.9',
    upstream_repo: 'ptn1411/pay-personal',
    fts5_active: true,
    bank_accounts_count: 2,
    active_webhooks_count: 1,
    failed_deliveries_24h: 0,
    skipped_inbound_24h: 0,
    strict_email_whitelist: false,
    allowed_senders_count: 0,
    universal_builtin_fallback: true,
    universal_active_rules_count: 3,
    universal_total_rules_count: 5,
    ai_provider: 'workers_ai',
    ai_fallback_enabled: true,
    mcp_enabled: true,
    staff_viewer_enabled: false,
    edge_capabilities: {
      ai_bound: true,
      realtime_bound: true,
      turnstile_configured: false,
      access_configured: false,
      google_tts_configured: false,
      smart_placement: false,
    },
    generated_at: '2026-12-09T10:00:00.000Z',
    ...overrides,
  };
}

describe('Bug Reporting & Structure-Preserving PII Redaction', () => {
  const origWindow = (globalThis as { window?: unknown }).window;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    clearRecentClientErrors();
    setOnUnauthorized(null);
  });

  afterEach(() => {
    setOnUnauthorized(null);
    globalThis.fetch = origFetch;
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = origWindow;
    }
    vi.restoreAllMocks();
  });

  it('strips hardcoded credentials, headers, cookies, staff tokens, Telegram tokens, and emails completely', () => {
    const dirty = [
      'X-Api-Key: pp_live_secret_9876543210',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig',
      'Cookie: pp_session=hmac_cookie_secret_value_here; theme=dark',
      'URL: https://pay.example.com/staff/staff_tok_secret_123456',
      'Telegram: 1234567890:AAH_SecretTelegramBotToken12345',
      'Webhook API secret: mcp_sec_9988776655',
      'OpenAI: sk-proj-abcd1234567890xyz, dcr_client12345, dcs_secret998877, mcp_cli_abc12345, mcp_code_xyz98765',
      'turnstile_token="ts_tok_super_secret" cf-turnstile-response=ts_resp_9988',
      'ingest_secret: ing_sec_77777 session_secret=sess_sec_88888',
      'Email: chushop@gmail.com and support@merchant.vn',
      'password="SuperSecretPassword!99"',
    ].join('\n');

    const cleaned = redactSensitiveText(dirty);
    expect(cleaned).not.toContain('pp_live_secret_9876543210');
    expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(cleaned).not.toContain('hmac_cookie_secret_value_here');
    expect(cleaned).not.toContain('staff_tok_secret_123456');
    expect(cleaned).not.toContain('AAH_SecretTelegramBotToken12345');
    expect(cleaned).not.toContain('mcp_sec_9988776655');
    expect(cleaned).not.toContain('sk-proj-abcd1234567890xyz');
    expect(cleaned).not.toContain('dcr_client12345');
    expect(cleaned).not.toContain('dcs_secret998877');
    expect(cleaned).not.toContain('mcp_cli_abc12345');
    expect(cleaned).not.toContain('mcp_code_xyz98765');
    expect(cleaned).not.toContain('ts_tok_super_secret');
    expect(cleaned).not.toContain('ts_resp_9988');
    expect(cleaned).not.toContain('ing_sec_77777');
    expect(cleaned).not.toContain('sess_sec_88888');
    expect(cleaned).not.toContain('chushop@gmail.com');
    expect(cleaned).not.toContain('support@merchant.vn');
    expect(cleaned).not.toContain('SuperSecretPassword!99');
    expect(cleaned).toContain('c***@gmail.com');
    expect(cleaned).toContain('s***@merchant.vn');
    expect(redactSensitiveText('')).toBe('');
  });

  it('masks real bank PII across 12 Vietnamese banks/formats while preserving regex parsing structure', () => {
    const samples: Array<{
      bank: string;
      sender: string;
      text: string;
      expectedAmount: number;
      expectedType: 'credit' | 'debit';
      expectedOrder: string;
      forbidden: string[];
    }> = [
      {
        bank: 'ACB',
        sender: 'ACB',
        text: 'ACB: TK 10203040(VND) + 250,000 luc 09:15 03/12/2026. So du 15,250,000. GD: NGUYEN VAN A CHUYEN TIEN DH1024',
        expectedAmount: 250000,
        expectedType: 'credit',
        expectedOrder: 'DH1024',
        forbidden: ['10203040', '15,250,000', 'NGUYEN VAN A'],
      },
      {
        bank: 'TPBank',
        sender: 'TPBank',
        text: '(TPBank): 26/11/26;21:00TK: xxxx4567890PS:+20.000VNDSD: 83.049VNDND: TRAN THI B CK ORD9988SO GD: 667ITC1260000011',
        expectedAmount: 20000,
        expectedType: 'credit',
        expectedOrder: 'ORD9988',
        forbidden: ['4567890', '83.049', 'TRAN THI B'],
      },
      {
        bank: 'Agribank',
        sender: 'Agribank',
        text: 'Agribank: 21:00 26/11/2026 Tài khoản 1900123456789: +120,000VND. Nội dung giao dịch: LE HOANG NAM SDT 0912345678 thanh toan PAY5566. Số dư cuối: 56,056,789VND',
        expectedAmount: 120000,
        expectedType: 'credit',
        expectedOrder: 'PAY5566',
        forbidden: ['1900123456789', '56,056,789', '0912345678', 'LE HOANG NAM'],
      },
      {
        bank: 'VCB',
        sender: 'Vietcombank',
        text: 'Vietcombank: So du TK 0011001234567 +500,000 VND luc 09/12/2026 10:15:00. So du cuoi 12,500,000 VND. ND: MBVCB.12345678901.6307BFTVG999.DH202601.CT tu 10203040 PHAM THANH NAM toi 0011001234567',
        expectedAmount: 500000,
        expectedType: 'credit',
        expectedOrder: 'DH202601',
        forbidden: ['0011001234567', '12,500,000', '10203040', 'PHAM THANH NAM'],
      },
      {
        bank: 'Techcombank',
        sender: 'Techcombank',
        text: 'Techcombank: TK 19034567890011 +350,000 VND luc 09/12/2026 11:20. So du 9,350,000 VND. ND: NGUYEN TIEN DUNG CHUYEN TIEN ORD1234 +84987654321',
        expectedAmount: 350000,
        expectedType: 'credit',
        expectedOrder: 'ORD1234',
        forbidden: ['19034567890011', '9,350,000', 'NGUYEN TIEN DUNG', '987654321'],
      },
      {
        bank: 'MBBank',
        sender: 'MBBank',
        text: 'MBBank: TK 0868123456789|GD: +180,000 VND 09/12/26 14:30|SD: 4,180,000 VND|ND: LE THI THU HANG DON HANG HD8899',
        expectedAmount: 180000,
        expectedType: 'credit',
        expectedOrder: 'HD8899',
        forbidden: ['0868123456789', '4,180,000', 'LE THI THU HANG'],
      },
      {
        bank: 'BIDV',
        sender: 'BIDV',
        text: 'BIDV: TK 21510001234567 tai BIDV +750,000VND vao 09/12/2026 15:05. So du: 25,750,000VND. ND: DANG VAN TOAN CK PAY4455',
        expectedAmount: 750000,
        expectedType: 'credit',
        expectedOrder: 'PAY4455',
        forbidden: ['21510001234567', '25,750,000', 'DANG VAN TOAN'],
      },
      {
        bank: 'VietinBank',
        sender: 'VietinBank',
        text: 'VietinBank: 09/12/2026 16:00|TK:108001234567|GD:+990,000VND|SDC:18,450,000VND|ND: HOANG CAM TU THANH TOAN BILL7788 SDT 0356789123',
        expectedAmount: 990000,
        expectedType: 'credit',
        expectedOrder: 'BILL7788',
        forbidden: ['108001234567', '18,450,000', 'HOANG CAM TU', '0356789123'],
      },
      {
        bank: 'VPBank',
        sender: 'VPBank',
        text: 'VPBank: TK 223344556677 nhan +420,000 VND luc 16:15 09/12/2026. So du: 6,420,000 VND. Noi dung: TRINH MINH QUANG thanh toan INV3344',
        expectedAmount: 420000,
        expectedType: 'credit',
        expectedOrder: 'INV3344',
        forbidden: ['223344556677', '6,420,000', 'TRINH MINH QUANG'],
      },
      {
        bank: 'Sacombank',
        sender: 'Sacombank',
        text: 'Sacombank: TK 060123456789 +150.000 VND luc 09/12/2026 17:10. So du kha dung: 3.450.000 VND. Noi dung: TRUONG VAN TAI chuyen tien AUTO9012',
        expectedAmount: 150000,
        expectedType: 'credit',
        expectedOrder: 'AUTO9012',
        forbidden: ['060123456789', '3.450.000', 'TRUONG VAN TAI'],
      },
      {
        bank: 'VIB',
        sender: 'VIB',
        text: 'VIB: TK 601704061234567 -85,000 VND luc 09/12/2026 18:00. So du: 2,115,000 VND. ND: DINH QUOC BAO thanh toan DH5500',
        expectedAmount: 85000,
        expectedType: 'debit',
        expectedOrder: 'DH5500',
        forbidden: ['601704061234567', '2,115,000', 'DINH QUOC BAO'],
      },
      {
        bank: 'Cake',
        sender: 'Cake',
        text: 'Cake: Tai khoan 0909888777 +65,000đ luc 09/12/2026 19:20. So du hien tai: 1,065,000đ. Loi nhan: LUONG THI MAI ORD7711',
        expectedAmount: 65000,
        expectedType: 'credit',
        expectedOrder: 'ORD7711',
        forbidden: ['0909888777', '1,065,000', 'LUONG THI MAI'],
      },
    ];

    for (const s of samples) {
      const redacted = redactSensitiveText(s.text);
      for (const secretFragment of s.forbidden) {
        expect(redacted, `${s.bank} leaked "${secretFragment}" in: ${redacted}`).not.toContain(secretFragment);
      }
      const parsed = parseBankNotification({ sender: s.sender, text: redacted });
      expect(parsed.is_transaction, `${s.bank} parse failed after redaction: ${redacted}`).toBe(true);
      expect(parsed.transaction_type, s.bank).toBe(s.expectedType);
      expect(parsed.amount, s.bank).toBe(s.expectedAmount);
      expect(parsed.order_id, s.bank).toBe(s.expectedOrder);
    }
  });

  it('masks JSON webhook account keys, standalone 9-20 digit spans, decimal balances, and strict amounts/orders', () => {
    const jsonPayload = JSON.stringify({
      accountNumber: '102030405060',
      account_number: '998877665544',
      receiver_account: '001122334455',
      sender_account: '667788990011',
      routing: '123456789012',
      phone: '+84701234567',
      altPhone: '0812345678',
      balance: 'So du 15,250,000.50 VND',
      eurBalance: 'SD: 83.049,25 VND',
    });
    const cleanJson = redactSensitiveText(jsonPayload);
    expect(cleanJson).not.toContain('102030405060');
    expect(cleanJson).not.toContain('998877665544');
    expect(cleanJson).not.toContain('001122334455');
    expect(cleanJson).not.toContain('667788990011');
    expect(cleanJson).not.toContain('123456789012');
    expect(cleanJson).not.toContain('84701234567');
    expect(cleanJson).not.toContain('0812345678');
    expect(cleanJson).not.toContain('15,250,000.50');
    expect(cleanJson).not.toContain('83.049,25');
    expect(cleanJson).toContain('.00 VND');
    expect(cleanJson).toContain(',00 VND');

    // Verify strict masking across negative amounts and every order prefix/currency variant
    const strictInput = [
      'GD: +250,000 VND -85,500 USD 150.000đ 99,000₫ 45,000 VNĐ',
      'Orders: DH1024 ORD9988 PAY5566 AUTO-12A HD8899 BILL7788 INV-2026_88',
    ].join('\n');
    const masked = redactSensitiveText(strictInput, { maskAmountsAndOrders: true });
    expect(masked).not.toContain('250,000');
    expect(masked).not.toContain('85,500');
    expect(masked).not.toContain('150.000');
    expect(masked).not.toContain('99,000');
    expect(masked).not.toContain('45,000');
    expect(masked).not.toContain('DH1024');
    expect(masked).not.toContain('ORD9988');
    expect(masked).not.toContain('PAY5566');
    expect(masked).not.toContain('AUTO-12A');
    expect(masked).not.toContain('HD8899');
    expect(masked).not.toContain('BILL7788');
    expect(masked).not.toContain('INV-2026_88');
    expect(masked).toContain('DH0000');
    expect(masked).toContain('INV-0000_00');
  });

  it('handles buildBugReportMarkdown toggles, caps, offline fallback, and all GitHub submission branches', () => {
    // 1. Minimal toggles (includeSample: false, includeDiagnostics: false, empty title/desc)
    const minimalMd = buildBugReportMarkdown({
      category: 'feedback',
      title: '   ',
      description: '',
      includeSample: false,
      maskAmountsAndOrders: false,
      sampleText: 'SHOULD NOT APPEAR TK 10203040',
      parsedSummary: '{"secret":true}',
      errorStack: 'Error: hidden stack',
      includeDiagnostics: false,
    });
    expect(minimalMd).toContain('# [Góp ý] Góp ý / Khác');
    expect(minimalMd).toContain('(Người dùng chưa nhập mô tả bổ sung)');
    expect(minimalMd).not.toContain('SHOULD NOT APPEAR');
    expect(minimalMd).not.toContain('Kết quả tách hiện tại');
    expect(minimalMd).not.toContain('Stack trace');
    expect(minimalMd).not.toContain('Chẩn đoán hệ thống');

    // 2. Full toggles with >5 errors, oversized sample/summary/stack, offline Worker diagnostics
    const recentErrors = Array.from({ length: 7 }, (_, i) =>
      recordClientError({
        kind: 'api_5xx',
        status: 500,
        source: `/api/item/${i + 1}`,
        message: `Failure #${i + 1} Bearer secret_tok_${i + 1}99999`,
      }),
    );
    const fullMd = buildBugReportMarkdown({
      category: 'ui_crash',
      title: 'Crash X-Api-Key: pp_live_secret_title99',
      description: 'Details',
      includeSample: true,
      maskAmountsAndOrders: false,
      sampleText: `SAMPLE_${'X'.repeat(3000)}`,
      sourceChannel: 'email',
      sender: 'chushop@gmail.com',
      parsedSummary: `PARSED_${'Y'.repeat(1600)}`,
      errorStack: `STACK_${'Z'.repeat(2400)}`,
      includeDiagnostics: true,
      activeTab: 'webhooks',
      userAgent: 'Mozilla/5.0 Bearer ua_secret_12345678',
      online: false,
      realtimeStatus: 'reconnecting',
      diagnostics: null,
      recentErrors,
    });
    expect(fullMd).not.toContain('pp_live_secret_title99');
    expect(fullMd).not.toContain('chushop@gmail.com');
    expect(fullMd).not.toContain('ua_secret_12345678');
    expect(fullMd).toContain('Trình duyệt online: `false`');
    expect(fullMd).toContain('Realtime WS: `reconnecting`');
    expect(fullMd).toContain('Không lấy được do ngoại tuyến');
    expect(fullMd).toContain('Failure #1');
    expect(fullMd).not.toContain('Failure #6');

    const sampleBlock = fullMd.match(/```text\n(SAMPLE_X+)\n```/)?.[1] || '';
    expect(sampleBlock.length).toBe(2500);
    const jsonBlock = fullMd.match(/```json\n(PARSED_Y+)\n```/)?.[1] || '';
    expect(jsonBlock.length).toBe(1200);
    const stackBlock = fullMd.match(/Chi tiết lỗi \/ Stack trace[\s\S]*?```text\n(STACK_Z+)\n```/)?.[1] || '';
    expect(stackBlock.length).toBe(1800);

    // 3. Diagnostics populated formatting
    const diagMd = buildBugReportMarkdown({
      category: 'api_webhook',
      title: 'Webhook timeout',
      description: '502 on hook',
      includeSample: false,
      maskAmountsAndOrders: false,
      includeDiagnostics: true,
      diagnostics: makeDiagSnapshot({ app_version: '2.0.1', active_webhooks_count: 3, failed_deliveries_24h: 2 }),
    });
    expect(diagMd).toContain('`v2.0.1`');
    expect(diagMd).toContain('Webhook bật: `3` · Lỗi gửi 24h: `2`');
    expect(diagMd).toContain('AI: `workers_ai` (fallback=`true`, ai_bound=`true`)');

    // 4. GitHub Issue title prefix idempotency & repo validation edge cases
    const prefixed = buildGitHubIssueSubmission({
      upstreamRepo: 'ptn1411/custom-fork',
      category: 'parser_mismatch',
      title: '[Parser] Duplicate prefix check',
      markdownBody: 'Body',
    });
    expect(prefixed.repo).toBe('ptn1411/custom-fork');
    expect(new URL(prefixed.url).searchParams.get('title')).toBe('[Parser] Duplicate prefix check');
    expect(new URL(prefixed.url).searchParams.get('labels')).toBe('bug,parser');

    for (const badRepo of ['../evil/repo', 'javascript:alert(1)', 'a/b/c', 'invalid', '']) {
      const safe = buildGitHubIssueSubmission({
        upstreamRepo: badRepo,
        category: 'feedback',
        title: 'Test',
        markdownBody: 'Body',
      });
      expect(safe.repo).toBe('ptn1411/pay-personal');
    }
  });

  it('installs global error/rejection listeners, dispatches OPEN_BUG_REPORT_EVENT, and cleans up cleanly', () => {
    const winTarget = new EventTarget();
    (globalThis as { window?: unknown }).window = winTarget;

    const cleanup = installGlobalErrorListeners();
    try {
      let receivedDetail: unknown = null;
      winTarget.addEventListener(OPEN_BUG_REPORT_EVENT, (ev) => {
        receivedDetail = (ev as CustomEvent).detail;
      });
      openBugReport({ category: 'parser_mismatch', title: 'Custom event test', sampleText: 'ACB' });
      expect(receivedDetail).toEqual({
        category: 'parser_mismatch',
        title: 'Custom event test',
        sampleText: 'ACB',
      });

      // Runtime error event
      const errEv = new Event('error') as Event & {
        error?: Error;
        message?: string;
        filename?: string;
        lineno?: number;
      };
      errEv.error = new Error('UI crash with Bearer topsecret123456');
      errEv.filename = 'https://pay.example.com/staff/staff_secret_9999/app.js';
      errEv.lineno = 42;
      winTarget.dispatchEvent(errEv);

      // Promise rejection with non-Error string
      const rejEv = new Event('unhandledrejection') as Event & { reason?: unknown };
      rejEv.reason = 'Async fail X-Api-Key=pp_live_async_secret_12345';
      winTarget.dispatchEvent(rejEv);

      const logs = getRecentClientErrors();
      expect(logs).toHaveLength(2);
      expect(logs[0].kind).toBe('unhandled_rejection');
      expect(logs[0].message).not.toContain('pp_live_async_secret_12345');
      expect(logs[1].kind).toBe('runtime');
      expect(logs[1].source).toContain(':42');
      expect(logs[1].source).not.toContain('staff_secret_9999');
      expect(logs[1].message).not.toContain('topsecret123456');
      // Global listeners intentionally avoid triggering system toast flag noisily
      expect(consumeRecentSystemErrorFlag()).toBe(false);
    } finally {
      cleanup();
    }

    // After cleanup, additional window errors must NOT be recorded
    const afterEv = new Event('error') as Event & { message?: string };
    afterEv.message = 'Should not record after cleanup';
    winTarget.dispatchEvent(afterEv);
    expect(getRecentClientErrors()).toHaveLength(2);
  });

  it('records only 5xx/network errors in api.ts client while ignoring AbortError, 4xx, and diagnostics self-calls', async () => {
    const unauthorizedCalls: number[] = [];
    setOnUnauthorized(() => {
      unauthorizedCalls.push(1);
    });

    // 1. 502 error on normal endpoint -> records api_5xx + sets system error toast flag
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'Bad Gateway Bearer secret_gw_998877' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as typeof fetch;
    await expect(api.dashboard()).rejects.toThrow('Bad Gateway');
    expect(consumeRecentSystemErrorFlag()).toBe(true);
    expect(getRecentClientErrors()).toHaveLength(1);
    expect(getRecentClientErrors()[0]).toMatchObject({
      kind: 'api_5xx',
      status: 502,
      source: '/api/dashboard',
    });
    expect(getRecentClientErrors()[0].message).not.toContain('secret_gw_998877');

    // 2. Network TypeError -> records network + sets flag
    clearRecentClientErrors();
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    await expect(api.dashboard()).rejects.toThrow('Failed to fetch');
    expect(consumeRecentSystemErrorFlag()).toBe(true);
    expect(getRecentClientErrors()[0]).toMatchObject({
      kind: 'network',
      source: '/api/dashboard',
      message: 'Failed to fetch',
    });

    // 3. AbortError -> must NOT pollute error log or flag
    clearRecentClientErrors();
    globalThis.fetch = vi.fn(async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }) as typeof fetch;
    await expect(api.dashboard()).rejects.toThrow('aborted');
    expect(getRecentClientErrors()).toHaveLength(0);
    expect(consumeRecentSystemErrorFlag()).toBe(false);

    // 4. 400 / 404 / 429 -> user/validation errors must NOT trigger system error log/toast
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'Dữ liệu không hợp lệ' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as typeof fetch;
    await expect(api.dashboard()).rejects.toThrow('Dữ liệu không hợp lệ');
    expect(getRecentClientErrors()).toHaveLength(0);
    expect(consumeRecentSystemErrorFlag()).toBe(false);

    // 5. 401 -> invokes onUnauthorized for /api/dashboard, skips for /api/auth/login
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 401 })) as typeof fetch;
    await expect(api.login('wrong-password')).rejects.toThrow('Lỗi HTTP 401');
    expect(unauthorizedCalls).toHaveLength(0);
    await expect(api.dashboard()).rejects.toBeInstanceOf(UnauthorizedError);
    expect(unauthorizedCalls).toHaveLength(1);

    // 6. Diagnostics endpoint 500 -> does NOT self-record
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: 'Diag broken' }), { status: 500 }),
    ) as typeof fetch;
    await expect(api.getSystemDiagnostics()).rejects.toThrow('Diag broken');
    expect(getRecentClientErrors()).toHaveLength(0);
    expect(consumeRecentSystemErrorFlag()).toBe(false);
  });

  it('serves authenticated read-only GET /api/system/diagnostics with 24h cutoff and active parser/webhook counters', async () => {
    const db = createMemoryD1();
    const env: Env = {
      DB: db,
      ADMIN_PASSWORD: 'super-secret-admin-password',
      SESSION_SECRET: 'super-secret-session-signing-key',
      INGEST_SECRET: 'pp_live_ingest_secret_key_777',
      APP_TITLE: 'Pay Personal Diag Test',
    };

    const unauth = await worker.fetch(new Request('http://localhost/api/system/diagnostics'), env);
    expect(unauth.status).toBe(401);

    const cookie = await loginAdmin(env);

    // Seed 1 bank account & 1 active + 1 disabled webhook
    await worker.fetch(
      new Request('http://localhost/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          bank_code: 'ACB',
          account_number: '1020304050',
          account_holder: 'NGUYEN VAN SHOP',
          is_default: true,
        }),
      }),
      env,
    );
    await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Active Hook',
          url: 'https://shop.example/hook',
          api_key: 'hook_secret_xyz_12345',
          is_active: true,
        }),
      }),
      env,
    );
    await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Disabled Hook',
          url: 'https://shop.example/hook2',
          is_active: false,
        }),
      }),
      env,
    );

    // Seed 2 Universal Parser rules (1 active, 1 disabled) and strict email whitelist
    const r1 = await worker.fetch(
      new Request('http://localhost/api/parser/rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Rule Active',
          enabled: true,
          mode: 'regex',
          regex_pattern: 'AMT\\s*(?<amount>[0-9.,]+)',
          sources: ['*'],
          required_fields: ['amount'],
        }),
      }),
      env,
    );
    expect(r1.status).toBe(200);
    const r2 = await worker.fetch(
      new Request('http://localhost/api/parser/rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: 'Rule Disabled',
          enabled: false,
          mode: 'regex',
          regex_pattern: 'OTHER\\s*(?<amount>[0-9.,]+)',
          sources: ['*'],
          required_fields: ['amount'],
        }),
      }),
      env,
    );
    expect(r2.status).toBe(200);
    await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          strict_email_whitelist: true,
          allowed_email_senders: ['mail@acb.com.vn', 'alert@vcb.com.vn'],
        }),
      }),
      env,
    );

    // Seed 1 recent skipped inbound event via API and 1 >24h old skipped inbound event directly in D1
    await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': env.INGEST_SECRET! },
        body: JSON.stringify({ sender: 'UnknownApp', message: 'Not a payment notice' }),
      }),
      env,
    );
    const oldIso = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
    const recentIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await db
      .prepare(
        `INSERT INTO inbound_events (channel, external_event_id, status, sender, preview, received_at)
         VALUES ('webhook', 'old-evt-1', 'skipped', 'OldApp', 'stale skipped msg', ?)`,
      )
      .bind(oldIso)
      .run();

    // Seed 1 recent dead delivery (within 24h), 1 old >24h dead delivery, and 1 recent success delivery
    const webhookRow = await db.prepare('SELECT id, name FROM webhooks LIMIT 1').first<{ id: number; name: string }>();
    await db
      .prepare(
        `INSERT INTO transactions (bank_code, bank_name, amount, transaction_type, transaction_date, webhook_status)
         VALUES ('ACB', 'ACB', 100000, 'credit', ?, 'partial')`,
      )
      .bind(recentIso)
      .run();
    const txRow = await db.prepare('SELECT id FROM transactions LIMIT 1').first<{ id: number }>();
    await db
      .prepare(
        `INSERT INTO webhook_deliveries (transaction_id, webhook_id, webhook_name, url, payload_json, status, attempt_number, next_attempt_at, created_at)
         VALUES
           (?, ?, ?, 'https://shop.example/hook', '{}', 'dead', 1, ?, ?),
           (?, ?, ?, 'https://shop.example/hook', '{}', 'dead', 2, ?, ?),
           (?, ?, ?, 'https://shop.example/hook', '{}', 'success', 1, ?, ?)`,
      )
      .bind(
        txRow!.id,
        webhookRow!.id,
        webhookRow!.name,
        recentIso,
        recentIso,
        txRow!.id,
        webhookRow!.id,
        webhookRow!.name,
        oldIso,
        oldIso,
        txRow!.id,
        webhookRow!.id,
        webhookRow!.name,
        recentIso,
        recentIso,
      )
      .run();

    const diagRes = await worker.fetch(
      new Request('http://localhost/api/system/diagnostics', {
        headers: { Cookie: cookie },
      }),
      env,
    );
    expect(diagRes.status).toBe(200);
    const rawText = await diagRes.text();
    expect(rawText).not.toContain(env.ADMIN_PASSWORD!);
    expect(rawText).not.toContain(env.SESSION_SECRET!);
    expect(rawText).not.toContain(env.INGEST_SECRET!);
    expect(rawText).not.toContain('1020304050');
    expect(rawText).not.toContain('hook_secret_xyz_12345');
    expect(rawText).not.toContain('mail@acb.com.vn');

    const body = JSON.parse(rawText) as {
      data: SystemDiagnosticsSnapshot;
    };
    expect(body.data.app_version).toBeTruthy();
    expect(body.data.upstream_repo).toBe('ptn1411/pay-personal');
    expect(body.data.bank_accounts_count).toBe(1);
    expect(body.data.active_webhooks_count).toBe(1);
    expect(body.data.failed_deliveries_24h).toBe(1);
    expect(body.data.skipped_inbound_24h).toBe(1);
    expect(body.data.strict_email_whitelist).toBe(true);
    expect(body.data.allowed_senders_count).toBe(2);
    expect(body.data.universal_active_rules_count).toBe(1);
    expect(body.data.universal_total_rules_count).toBe(2);
  });
});
