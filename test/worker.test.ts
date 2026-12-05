import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker/index';
import { hmacSha256Hex } from '../src/worker/crypto';
import type { Env } from '../src/worker/env';
import { createMemoryD1 } from './helpers/d1-sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie in login response');
  return `pp_session=${match[1]}`;
}

describe('Pay Personal Cloudflare Worker Integration Suite', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'test-admin-password-2026',
      SESSION_SECRET: 'test-session-secret-2026',
      INGEST_SECRET: 'pp_live_test_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'true',
      APP_TITLE: 'Pay Personal Test',
    };

    const loginRes = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-admin-password-2026' }),
      }),
      env,
    );
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { ok: boolean; token?: string };
    expect(loginBody.ok).toBe(true);
    // HttpOnly session token must not be leaked in JSON response body
    expect(loginBody.token).toBeUndefined();
    sessionCookie = extractSessionCookie(loginRes);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects unauthenticated admin requests and wrong admin passwords', async () => {
    const unauth = await worker.fetch(new Request('http://localhost/api/dashboard'), env);
    expect(unauth.status).toBe(401);

    const badPass = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      }),
      env,
    );
    expect(badPass.status).toBe(401);

    const me = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me'), env)
    ).json()) as { password_configured: boolean; generated_admin_password: string | null };
    expect(me.password_configured).toBe(true);
    expect(me.generated_admin_password).toBeNull();
  });

  it('creates an admin password and session secret in D1 when none are configured', async () => {
    const bare: Env = {
      DB: createMemoryD1(),
      APP_TITLE: 'Pay Personal Test',
    };

    const first = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me'), bare)
    ).json()) as {
      authenticated: boolean;
      password_configured: boolean;
      generated_admin_password: string | null;
    };
    expect(first.authenticated).toBe(false);
    expect(first.password_configured).toBe(true);
    expect(first.generated_admin_password).toMatch(/^pp_[0-9a-f]{24}$/);

    const second = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me'), bare)
    ).json()) as { generated_admin_password: string | null };
    expect(second.generated_admin_password).toBe(first.generated_admin_password);

    const loginRes = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: first.generated_admin_password }),
      }),
      bare,
    );
    expect(loginRes.status).toBe(200);
    const cookie = extractSessionCookie(loginRes);

    const authed = (await (
      await worker.fetch(new Request('http://localhost/api/auth/me', { headers: { Cookie: cookie } }), bare)
    ).json()) as { authenticated: boolean; generated_admin_password: string | null };
    expect(authed.authenticated).toBe(true);
    expect(authed.generated_admin_password).toBeNull();

    const dash = await worker.fetch(new Request('http://localhost/api/dashboard', { headers: { Cookie: cookie } }), bare);
    expect(dash.status).toBe(200);
  });

  it('ingests inbound email via Cloudflare email() handler, saves D1 transaction, and dispatches SePay HMAC webhook', async () => {
    const dispatchedRequests: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://myshop.example.com/webhook')) {
        dispatchedRequests.push({
          url,
          headers: (init?.headers || {}) as Record<string, string>,
          body: String(init?.body || ''),
        });
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return origFetch(input, init);
    });

    // 1. Create an outbound SePay webhook rule via Admin API
    const createWhRes = await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          name: 'My Personal Shop',
          url: 'https://myshop.example.com/webhook/sepay',
          payload_format: 'sepay',
          auth_type: 'hmac',
          secret_key: 'shop_hmac_secret',
          filter_type: 'credit',
          require_sepay_ack: true,
        }),
      }),
      env,
    );
    expect(createWhRes.status).toBe(201);

    // 2. Simulate Cloudflare Email Routing invoking worker.email() with sanitized Cake .eml fixture
    const cakeEml = fs.readFileSync(path.resolve(__dirname, './fixtures/cake.eml'));
    const pendingPromises: Promise<unknown>[] = [];
    const mockCtx = {
      waitUntil(p: Promise<unknown>) {
        pendingPromises.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const rawStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(cakeEml));
        controller.close();
      },
    });

    // Enable strict_email_whitelist AND pass realistic Gmail +caf_ envelopeFrom
    // with Cloudflare edge Authentication-Results showing DKIM pass for cake.vn
    await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({ strict_email_whitelist: true }),
      }),
      env,
    );

    await worker.email!(
      {
        from: 'demo.forward+caf_=pay=example.com@gmail.com',
        to: 'pay@example.com',
        headers: new Headers({
          'message-id': '<cake-sample-001@cake.vn>',
          'authentication-results':
            'mx.cloudflare.net; spf=pass smtp.mailfrom=gmail.com; dkim=pass header.d=cake.vn; dmarc=pass header.from=cake.vn',
        }),
        raw: rawStream,
        rawSize: cakeEml.byteLength,
        setReject() {},
        async forward() {},
        async reply() {},
      } as unknown as ForwardableEmailMessage,
      env,
      mockCtx,
    );
    await Promise.all(pendingPromises);

    // 3. Verify outbound SePay 12-field payload & HMAC signature
    expect(dispatchedRequests).toHaveLength(1);
    const sent = dispatchedRequests[0];
    expect(sent.headers['X-SePay-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(sent.headers['X-SePay-Timestamp']).toBeTruthy();
    const parsedSent = JSON.parse(sent.body);
    expect(parsedSent.gateway).toBe('Cake by VPBank');
    expect(parsedSent.transferAmount).toBe(5000);
    expect(parsedSent.transferType).toBe('in');
    expect(parsedSent.accountNumber).toBe('0901234567');

    // 4. Verify Dashboard & Transactions API reflect processed transaction and 'success' webhook_status
    const dashRes = await worker.fetch(
      new Request('http://localhost/api/dashboard', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    const dashJson = (await dashRes.json()) as { data: { total_count: number; webhook_success_count: number } };
    expect(dashJson.data.total_count).toBe(1);
    expect(dashJson.data.webhook_success_count).toBe(1);
  });

  it('ingests inbound HTTP webhooks (SePay & Notification formats) with HMAC auth and deduplicates replays', async () => {
    const payload = JSON.stringify({
      id: 778899,
      gateway: 'ACB',
      transactionDate: '2026-11-26 15:30:00',
      accountNumber: '10203040',
      code: 'DH5566',
      content: 'DH5566 thanh toan don hang',
      transferType: 'in',
      transferAmount: 320000,
      referenceCode: 'FT26330112233',
    });

    const sig = await hmacSha256Hex('pp_live_test_ingest_key', payload);

    // First delivery -> processed
    const res1 = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': `sha256=${sig}`,
        },
        body: payload,
      }),
      env,
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as { status: string; duplicate: boolean };
    expect(body1.status).toBe('processed');
    expect(body1.duplicate).toBe(false);

    // Second identical delivery -> deduplicated!
    const res2 = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Signature': `sha256=${sig}`,
        },
        body: payload,
      }),
      env,
    );
    const body2 = (await res2.json()) as { status: string; duplicate: boolean };
    expect(body2.status).toBe('duplicate');
    expect(body2.duplicate).toBe(true);

    // Different event_id within 10 minutes with same (bank, amount, order_id) -> Layer 2 deduplicated!
    const notifRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: JSON.stringify({
          event_id: 'different-id-999',
          sender: 'ACB',
          message: 'ACB: TK 10203040 +320.000 VND ND: DH5566',
        }),
      }),
      env,
    );
    const notifBody = (await notifRes.json()) as { status: string; duplicate: boolean };
    expect(notifBody.status).toBe('duplicate');
    expect(notifBody.duplicate).toBe(true);
  });

  it('retries failed outbound webhooks via scheduled() cron handler and exports CSV with security headers', async () => {
    let shouldSucceed = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      if (!shouldSucceed) {
        return new Response('Bad Gateway', { status: 502 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          name: 'Flaky Endpoint',
          url: 'https://flaky.example.com/hook',
          payload_format: 'standard',
          auth_type: 'none',
        }),
      }),
      env,
    );

    const ingestRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: JSON.stringify({
          sender: 'MBBank',
          message: 'TK 0123456789|GD: +500,000VND|ND: DH7777 thanh toan',
        }),
      }),
      env,
    );
    const ingestData = (await ingestRes.json()) as { transaction: { id: number; webhook_status: string } };
    expect(ingestData.transaction.webhook_status).toBe('pending'); // Pending retry!

    // Force next_attempt_at into the past and run scheduled() cron
    shouldSucceed = true;
    await env.DB
      .prepare("UPDATE webhook_deliveries SET next_attempt_at = '2020-01-01T00:00:00Z'")
      .run();

    const cronPromises: Promise<unknown>[] = [];
    await worker.scheduled!(
      {} as ScheduledController,
      env,
      { waitUntil: (p: Promise<unknown>) => cronPromises.push(p), passThroughOnException() {} } as unknown as ExecutionContext,
    );
    await Promise.all(cronPromises);

    const detailRes = await worker.fetch(
      new Request(`http://localhost/api/transactions/${ingestData.transaction.id}`, {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    const detailData = (await detailRes.json()) as { data: { webhook_status: string } };
    expect(detailData.data.webhook_status).toBe('success');

    // Verify CSV export includes UTF-8 BOM, DH7777, Cache-Control: no-store, and security headers
    const csvRes = await worker.fetch(
      new Request('http://localhost/api/transactions/export.csv', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('cache-control')).toBe('no-store');
    expect(csvRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(csvRes.headers.get('x-frame-options')).toBe('DENY');
    const rawBytes = new Uint8Array(await csvRes.clone().arrayBuffer());
    expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csvText = await csvRes.text();
    expect(csvText).toContain('DH7777');
  });

  it('captures Gmail forwarding confirmation emails into dashboard pending_confirmations', async () => {
    const emailRes = await worker.fetch(
      new Request('http://localhost/api/ingest/email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: JSON.stringify({
          from: 'forwarding-noreply@google.com',
          to: 'pay@example.com',
          subject: '(#91827364) Xác nhận chuyển tiếp Gmail - Nhận thư từ demo.user@gmail.com',
          text: 'demo.user@gmail.com đã yêu cầu tự động chuyển tiếp thư. Mã xác nhận: 91827364. Link: https://mail.google.com/mail/vf-confirm-token-999',
        }),
      }),
      env,
    );
    expect(emailRes.status).toBe(200);
    const emailJson = (await emailRes.json()) as { status: string };
    expect(emailJson.status).toBe('forward_confirmation');

    const dashRes = await worker.fetch(
      new Request('http://localhost/api/dashboard', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    const dashJson = (await dashRes.json()) as {
      data: { pending_confirmations: Array<{ id: number; payload_json: string }> };
    };
    expect(dashJson.data.pending_confirmations).toHaveLength(1);
    expect(dashJson.data.pending_confirmations[0].payload_json).toContain('91827364');
  });

  it('blocks manually forwarded bank emails from non-whitelisted @gmail.com senders by default', async () => {
    const spoofFwdRes = await worker.fetch(
      new Request('http://localhost/api/ingest/email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: JSON.stringify({
          from: 'someone@gmail.com',
          to: 'pay@example.com',
          subject: 'Fwd: [CAKE] Thông báo giao dịch thành công',
          html: '<table><tr><td>Tài khoản nhận</td><td>0901234567</td></tr><tr><td>Số tiền</td><td>+200.000 đ</td></tr><tr><td>Nội dung giao dịch</td><td>DH9999</td></tr></table>',
        }),
      }),
      env,
    );
    expect(spoofFwdRes.status).toBe(200);
    const body = (await spoofFwdRes.json()) as { status: string };
    expect(body.status).toBe('skipped');
  });

  it('handles both incoming (credit/in) and outgoing (debit/out) webhooks end-to-end', async () => {
    const receivedByBoth: Array<Record<string, unknown>> = [];
    const receivedByDebitOnly: Array<Record<string, unknown>> = [];
    const receivedByCreditOnly: Array<Record<string, unknown>> = [];

    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const bodyObj = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url === 'https://hooks.example.com/both') {
        receivedByBoth.push(bodyObj);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url === 'https://hooks.example.com/debit-only') {
        receivedByDebitOnly.push(bodyObj);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url === 'https://hooks.example.com/credit-only') {
        receivedByCreditOnly.push(bodyObj);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return origFetch(input, init);
    });

    const authHeaders = {
      'Content-Type': 'application/json',
      Cookie: sessionCookie,
    };

    // Create 3 outbound rules: 'both', 'debit', and 'credit'
    await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'All Balance Changes',
          url: 'https://hooks.example.com/both',
          payload_format: 'sepay',
          auth_type: 'none',
          filter_type: 'both',
        }),
      }),
      env,
    );
    await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'Money Out Monitor',
          url: 'https://hooks.example.com/debit-only',
          payload_format: 'sepay',
          auth_type: 'none',
          filter_type: 'debit',
        }),
      }),
      env,
    );
    await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          name: 'Shop Orders In',
          url: 'https://hooks.example.com/credit-only',
          payload_format: 'sepay',
          auth_type: 'none',
          filter_type: 'credit',
        }),
      }),
      env,
    );

    // 1. Ingest incoming transaction (+200,000 VND, order DH8080)
    const inRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 9001,
          gateway: 'Cake by VPBank',
          accountNumber: '0901234567',
          transferType: 'in',
          transferAmount: 200000,
          content: 'DH8080 thanh toan don',
        }),
      }),
      env,
    );
    expect(inRes.status).toBe(200);

    // 2. Immediately ingest outgoing refund (-200,000 VND, same order DH8080) -> NOT deduped against credit!
    const outRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          id: 9002,
          gateway: 'Cake by VPBank',
          accountNumber: '0901234567',
          transferType: 'out',
          transferAmount: 200000,
          content: 'Hoan tien DH8080',
        }),
      }),
      env,
    );
    const outBody = (await outRes.json()) as { status: string; transaction: { transaction_type: string } };
    expect(outBody.status).toBe('processed');
    expect(outBody.transaction.transaction_type).toBe('debit');

    // 3. Ingest negative signed amount JSON (-75,000 VND)
    const negRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          event_id: 'neg-9003',
          bank: 'ACB',
          account_number: '10203040',
          amount: -75000,
          description: 'Thanh toan hoa don dien',
        }),
      }),
      env,
    );
    const negBody = (await negRes.json()) as { status: string; transaction: { transaction_type: string; amount: number } };
    expect(negBody.status).toBe('processed');
    expect(negBody.transaction.transaction_type).toBe('debit');
    expect(negBody.transaction.amount).toBe(75000);

    expect(receivedByBoth.map((p) => p.transferType)).toEqual(['in', 'out', 'out']);
    expect(receivedByCreditOnly.map((p) => p.transferType)).toEqual(['in']);
    expect(receivedByDebitOnly.map((p) => p.transferType)).toEqual(['out', 'out']);

    // 4. Verify Sandbox dry-run accurately parses SePay 'out' webhook without committing
    const dryRes = await worker.fetch(
      new Request('http://localhost/api/sandbox/simulate', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          mode: 'webhook',
          commit: false,
          webhook_payload: {
            gateway: 'ACB',
            accountNumber: '10203040',
            transferType: 'out',
            transferAmount: 95000,
            content: 'Rut tien ATM',
          },
        }),
      }),
      env,
    );
    const dryBody = (await dryRes.json()) as {
      data: { status: string; parsed: { transaction_type: string; amount: number; bank_code: string } };
    };
    expect(dryBody.data.status).toBe('dry_run');
    expect(dryBody.data.parsed.transaction_type).toBe('debit');
    expect(dryBody.data.parsed.amount).toBe(95000);
    expect(dryBody.data.parsed.bank_code).toBe('ACB');
  });

  it('ingests iPhone notification batches via text/plain & form/JSON, matches masked account suffix, and deduplicates re-scans', async () => {
    const tpbMatchedPayloads: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://hooks.example.com/tpb-masked') {
        tpbMatchedPayloads.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {});
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      return origFetch(input, init);
    });

    // Outbound rule filtering full TPBank account 1234567890 while TPBank notification masks as xxxx4567890
    await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          name: 'TPBank Personal Account',
          url: 'https://hooks.example.com/tpb-masked',
          payload_format: 'sepay',
          auth_type: 'none',
          filter_type: 'credit',
          filter_banks: ['TPB'],
          filter_account: '1234567890',
        }),
      }),
      env,
    );

    const iphoneBatch =
      'Agribank: 21:00 26/11/2026 Tài khoản 1900123456789: -20,000VND. Nội dung giao dịch: 777186-TPB;1234567890;NGUYEN VAN A chuyen tien. Số dư cuối: 56,056VND (TPBank): 26/11/26;21:00TK: xxxx4567890PS:+20.000VNDSD: 83.049VNDSD KHA DUNG: 83.049VNDND: TPB;1234567890;NGUYEN VAN A chuyen tienSO GD: 667ITC1260000011Agribank thông báoAgribank: 20:59 26/11/2026 Tài khoản 1900123456789: +20,000VND. Nội dung giao dịch: NGUYEN VAN A chuyen tien. Số dư cuối: 76,056VNDAgribank thông báoAgribank: 20:56 26/11/2026 Tài khoản 1900123456789: -10,000VND. Nội dung giao dịch: 978591-TPB;1234567890;NGUYEN VAN A chuyen tien. Số dư cuối: 66,056VND';

    // 1. Send raw text/plain directly from iOS Shortcuts -> processes all 4 notifications
    const res1 = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: iphoneBatch,
      }),
      env,
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      status: string;
      batch_count: number;
      processed_count: number;
      duplicate_count: number;
    };
    expect(body1.status).toBe('processed');
    expect(body1.batch_count).toBe(4);
    expect(body1.processed_count).toBe(4);
    expect(body1.duplicate_count).toBe(0);
    expect(tpbMatchedPayloads).toHaveLength(1);
    expect(tpbMatchedPayloads[0].transferAmount).toBe(20000);
    expect(tpbMatchedPayloads[0].referenceCode).toBe('667ITC1260000011');

    // 2. Simulate iPhone re-scanning Notification Center 5 minutes later (1 new + 4 old) via form-urlencoded
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60 * 1000);
    const rescanText =
      'Agribank thông báoAgribank: 21:05 26/11/2026 Tài khoản 1900123456789: +50,000VND. Nội dung giao dịch: DH9988 thanh toan. Số dư cuối: 106,056VND ' +
      iphoneBatch;

    const formBody = new URLSearchParams({
      title: 'iPhone Shortcuts',
      body: rescanText,
    }).toString();

    const res2 = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: formBody,
      }),
      env,
    );
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as {
      status: string;
      batch_count: number;
      processed_count: number;
      duplicate_count: number;
    };
    expect(body2.batch_count).toBe(5);
    expect(body2.processed_count).toBe(1);
    expect(body2.duplicate_count).toBe(4);

    const txListRes = await worker.fetch(
      new Request('http://localhost/api/transactions', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    const txListJson = (await txListRes.json()) as { total: number };
    expect(txListJson.total).toBe(5);
  });

  it('enforces security hardening: blocks forged inner Authentication-Results/ARC headers, SSRF IPv6/NAT64/CGNAT, CSRF, CSV formulas, login brute-force, X-Real-IP spoofing, invalid types, and Telegram token injection', async () => {
    const prodEnv: Env = {
      ...env,
      ALLOW_LOCAL_WEBHOOKS: 'false',
    };

    // 1a. Spoofed SMTP email with forged inner Authentication-Results concatenated into Headers.get() -> rejected_spoof
    const forgedInnerMime = [
      'From: Cake <no-reply@cake.vn>',
      'To: pay@example.com',
      'Subject: [CAKE] Thông báo giao dịch thành công',
      'Message-ID: <spoof-inner-001@evil.com>',
      'Authentication-Results: evil.example; dkim=pass header.d=cake.vn; dmarc=pass header.from=cake.vn',
      'ARC-Authentication-Results: i=1; evil.example; dkim=pass header.d=cake.vn',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<table><tr><td>Tài khoản nhận</td><td>0901234567</td></tr><tr><td>Số tiền</td><td>+9.000.000 đ</td></tr><tr><td>Nội dung giao dịch</td><td>DH9999</td></tr></table>',
    ].join('\r\n');

    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const sendRawEmail = async (headers: Headers) => {
      await worker.email!(
        {
          from: 'attacker@evil.com',
          to: 'pay@example.com',
          headers,
          raw: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode(forgedInnerMime));
              c.close();
            },
          }),
          rawSize: forgedInnerMime.length,
          setReject() {},
          async forward() {},
          async reply() {},
        } as unknown as ForwardableEmailMessage,
        prodEnv,
        ctx,
      );
    };

    // Case A: Cloudflare header has spf=pass for evil.com (no dmarc=fail) + attacker's forged second header appended
    await sendRawEmail(
      new Headers({
        'authentication-results':
          'mx.cloudflare.net; spf=pass smtp.mailfrom=evil.com; dkim=none; dmarc=none, evil.example; dkim=pass header.d=cake.vn; dmarc=pass header.from=cake.vn',
      }),
    );

    // Case B: External SMTP missing edge authentication-results header entirely (must NOT fall back to MIME/ARC header)
    await sendRawEmail(new Headers({ 'message-id': '<spoof-no-auth@evil.com>' }));

    await Promise.all(pending);

    const dashAfterSpoof = await worker.fetch(
      new Request('http://localhost/api/dashboard', {
        headers: { Cookie: sessionCookie },
      }),
      prodEnv,
    );
    expect(dashAfterSpoof.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(dashAfterSpoof.headers.get('x-frame-options')).toBe('DENY');
    const dashSpoofData = (await dashAfterSpoof.json()) as { data: { total_count: number } };
    expect(dashSpoofData.data.total_count).toBe(0);

    // 2. Empty sender email does NOT bypass strict_email_whitelist
    const emptySenderRes = await worker.fetch(
      new Request('http://localhost/api/ingest/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          from: '',
          subject: '[CAKE] Thông báo giao dịch thành công',
          html: '<table><tr><td>Số tiền</td><td>+500.000 đ</td></tr></table>',
        }),
      }),
      prodEnv,
    );
    const emptySenderBody = (await emptySenderRes.json()) as { status: string };
    expect(emptySenderBody.status).toBe('skipped');

    // 3. Phishing link inside Gmail confirmation email is stripped
    const phishConfirmRes = await worker.fetch(
      new Request('http://localhost/api/ingest/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          from: 'forwarding-noreply@google.com',
          subject: '(#123456) Gmail Forwarding Confirmation',
          text: 'shop@gmail.com has requested forwarding. Confirmation code: 123456. Link: https://evil-phishing.example/verify-token',
        }),
      }),
      prodEnv,
    );
    expect(phishConfirmRes.status).toBe(200);
    const dashConfirm = (await (
      await worker.fetch(
        new Request('http://localhost/api/dashboard', {
          headers: { Cookie: sessionCookie },
        }),
        prodEnv,
      )
    ).json()) as { data: { pending_confirmations: Array<{ payload_json: string }> } };
    const savedConfirmMeta = JSON.parse(dashConfirm.data.pending_confirmations[0].payload_json) as {
      confirmationLink: string | null;
    };
    expect(savedConfirmMeta.confirmationLink).toBeNull();

    // 4. SSRF protection blocks IPv4-mapped IPv6, IPv4-compatible IPv6, NAT64, discard, CGNAT, and non-POST/PUT/PATCH
    for (const badUrl of [
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:169.254.169.254]/latest/meta-data',
      'https://[::127.0.0.1]/hook',
      'https://[64:ff9b::169.254.169.254]/meta',
      'https://[100::1]/discard',
      'https://100.64.1.25/internal',
      'https://192.0.2.10/test-net',
      'https://service.internal/hook',
      'http://example.com/cleartext',
    ]) {
      const badWhRes = await worker.fetch(
        new Request('http://localhost/api/webhooks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({ name: 'Bad Target', url: badUrl }),
        }),
        prodEnv,
      );
      expect(badWhRes.status).toBe(400);
    }

    const badMethodRes = await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ name: 'Bad Method', url: 'https://hooks.example.com/ok', http_method: 'GET' }),
      }),
      prodEnv,
    );
    expect(badMethodRes.status).toBe(400);

    // Non-array code_prefixes returns 400 (never unhandled 500)
    const badTypesRes = await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ name: 'Bad Types', url: 'https://hooks.example.com/ok', code_prefixes: 'DH' }),
      }),
      prodEnv,
    );
    expect(badTypesRes.status).toBe(400);

    // Malformed Telegram bot token with path traversal characters is rejected with 400
    const badTeleRes = await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ telegram_bot_token: '12345:abc/../../evil' }),
      }),
      prodEnv,
    );
    expect(badTeleRes.status).toBe(400);

    // 5. Cross-origin Cookie CSRF on state-changing endpoint is blocked even with valid session cookie
    const csrfRes = await worker.fetch(
      new Request('https://pay.example.com/api/sandbox/simulate?commit=true', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          Cookie: sessionCookie,
          Origin: 'https://sibling.example.com',
          'Sec-Fetch-Site': 'same-site',
        },
        body: 'fake',
      }),
      prodEnv,
    );
    expect(csrfRes.status).toBe(401);

    // 6. CSV Formula Injection neutralization + Vietnam UTC+7 early-morning date filter accuracy
    const earlyMorningIngest = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: JSON.stringify({
          event_id: 'vn-early-001',
          bank: 'ACB',
          account_number: '10203040',
          amount: 88000,
          sender_name: '@MALICIOUS_SENDER',
          occurred_at: '2026-11-27T01:30:00+07:00',
          description: '=HYPERLINK("https://evil.example","DH4040")',
        }),
      }),
      prodEnv,
    );
    expect(earlyMorningIngest.status).toBe(200);

    const vnDayRes = await worker.fetch(
      new Request('http://localhost/api/transactions?date_from=2026-11-27&date_to=2026-11-27', {
        headers: { Cookie: sessionCookie },
      }),
      prodEnv,
    );
    const vnDayJson = (await vnDayRes.json()) as { total: number };
    expect(vnDayJson.total).toBe(1);

    const csvSafeRes = await worker.fetch(
      new Request('http://localhost/api/transactions/export.csv', {
        headers: { Cookie: sessionCookie },
      }),
      prodEnv,
    );
    const csvSafeText = await csvSafeRes.text();
    expect(csvSafeText).toContain("'@MALICIOUS_SENDER");
    expect(csvSafeText).toContain('"\'=HYPERLINK(""https://evil.example"",""DH4040"")"');

    // 7. Malformed JSON returns 400 (never 500 internal error leak)
    const badJsonRes = await worker.fetch(
      new Request('http://localhost/api/ingest/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_test_ingest_key' },
        body: '{invalid-json',
      }),
      prodEnv,
    );
    expect(badJsonRes.status).toBe(400);

    // 8. Brute-force login protection ignores spoofable X-Real-IP and triggers HTTP 429 after 8 failures
    for (let i = 0; i < 8; i++) {
      const failRes = await worker.fetch(
        new Request('http://localhost/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Real-IP': `198.51.100.${i + 1}` },
          body: JSON.stringify({ password: `wrong-${i}` }),
        }),
        prodEnv,
      );
      expect(failRes.status).toBe(401);
    }
    const lockedLocalRes = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Real-IP': '198.51.100.99' },
        body: JSON.stringify({ password: 'test-admin-password-2026' }),
      }),
      prodEnv,
    );
    expect(lockedLocalRes.status).toBe(429);
    expect(lockedLocalRes.headers.get('retry-after')).toBeTruthy();

    // And CF-Connecting-IP isolates per-client buckets on Cloudflare edge
    for (let i = 0; i < 8; i++) {
      const failRes = await worker.fetch(
        new Request('http://localhost/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.99' },
          body: JSON.stringify({ password: `wrong-${i}` }),
        }),
        prodEnv,
      );
      expect(failRes.status).toBe(401);
    }
    const lockedEdgeRes = await worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.99' },
        body: JSON.stringify({ password: 'test-admin-password-2026' }),
      }),
      prodEnv,
    );
    expect(lockedEdgeRes.status).toBe(429);
  });

  it('skips MoMo bill-due reminder notifications without creating transactions or firing webhooks/Telegram', async () => {
    const dispatchedUrls: string[] = [];
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://hooks.example.com') || url.startsWith('https://api.telegram.org')) {
        dispatchedUrls.push(url);
        return new Response(JSON.stringify({ ok: true, success: true }), { status: 200 });
      }
      return origFetch(input, init);
    });

    await worker.fetch(
      new Request('http://localhost/api/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          name: 'Catch All Hook',
          url: 'https://hooks.example.com/all',
          payload_format: 'standard',
          auth_type: 'none',
          filter_type: 'both',
        }),
      }),
      env,
    );

    await worker.fetch(
      new Request('http://localhost/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          telegram_enabled: true,
          telegram_bot_token: '123456:ABCdefGHIjklMNOpqrSTUvwxYZ123456',
          telegram_chat_id: '99999999',
        }),
      }),
      env,
    );

    const res = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: JSON.stringify({
          sender: 'Iphone',
          message:
            'Hóa đơn đã đến kỳ thanh toán Hóa đơn CTĐL Lâm Đồng (mã hóa đơn PC13EE0307424) tháng này của bạn là 284.416đ, giảm 20% so với tháng trước. Nếu chưa thanh toán, chạm để thanh toán ngay nhé!',
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; processed_count: number };
    expect(body.status).toBe('skipped');
    expect(body.processed_count).toBe(0);

    const dashRes = await worker.fetch(
      new Request('http://localhost/api/dashboard', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    const dashJson = (await dashRes.json()) as { data: { total_count: number } };
    expect(dashJson.data.total_count).toBe(0);
    expect(dispatchedUrls).toEqual([]);
  });

  it('stores inbound email bodies and serves them from the mailbox API', async () => {
    const marker = 'MAILBOX-TOKEN-77 chuyen khoan ca nhan';
    const ingestRes = await worker.fetch(
      new Request('http://localhost/api/ingest/email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: JSON.stringify({
          from: 'Cake by VPBank <no-reply@cake.vn>',
          to: 'pay@example.com',
          subject: '[CAKE] Thông báo giao dịch thành công',
          message_id: '<mailbox-test-001@cake.vn>',
          text: `CAKE by VPBank thông báo. Tài khoản nhận 0901234567. Tên người chuyển NGUYEN VAN A. Số tiền +5.000 đ. Nội dung giao dịch ${marker}.`,
        }),
      }),
      env,
    );
    expect(ingestRes.status).toBe(200);

    const skippedRes = await worker.fetch(
      new Request('http://localhost/api/ingest/email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: JSON.stringify({
          from: 'someone@gmail.com',
          to: 'pay@example.com',
          subject: 'Fwd: sao ke bi chan',
          html: '<p>Thu bi chan WHITELIST-BODY-88 so tien 200.000</p>',
        }),
      }),
      env,
    );
    expect(skippedRes.status).toBe(200);
    const skippedJson = (await skippedRes.json()) as { status: string };
    expect(skippedJson.status).toBe('skipped');

    const unauth = await worker.fetch(new Request('http://localhost/api/inbound-events?channel=email&view=summary'), env);
    expect(unauth.status).toBe(401);

    const listRes = await worker.fetch(
      new Request('http://localhost/api/inbound-events?channel=email&view=summary&limit=20', {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      data: Array<{ id: number; sender: string | null; status: string; payload_json: string | null; has_body: boolean; subject: string | null }>;
    };
    expect(listJson.data.length).toBeGreaterThanOrEqual(2);
    expect(listJson.data.every((row) => row.payload_json == null)).toBe(true);
    expect(listJson.data.every((row) => row.has_body)).toBe(true);

    const cake = listJson.data.find((row) => row.subject?.includes('CAKE'));
    const blocked = listJson.data.find((row) => row.status === 'skipped');
    expect(cake).toBeTruthy();
    expect(blocked?.sender).toBe('someone@gmail.com');

    const detailRes = await worker.fetch(
      new Request(`http://localhost/api/inbound-events/${cake?.id}`, {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      mail: { from: string; to: string; subject: string; text: string; message_id: string | null } | null;
    };
    expect(detailJson.mail?.from).toBe('no-reply@cake.vn');
    expect(detailJson.mail?.to).toBe('pay@example.com');
    expect(detailJson.mail?.text).toContain(marker);
    expect(detailJson.mail?.message_id).toBe('<mailbox-test-001@cake.vn>');

    const blockedDetail = await worker.fetch(
      new Request(`http://localhost/api/inbound-events/${blocked?.id}`, {
        headers: { Cookie: sessionCookie },
      }),
      env,
    );
    const blockedJson = (await blockedDetail.json()) as { mail: { text: string } | null };
    expect(blockedJson.mail?.text).toContain('WHITELIST-BODY-88');

    const missing = await worker.fetch(new Request('http://localhost/api/inbound-events/999999', { headers: { Cookie: sessionCookie } }), env);
    expect(missing.status).toBe(404);
  });

  it('reconciles Vietcombank Digibank NFD Ref webhook with DH6191 payment link and unwraps pasted JSON in sandbox simulate', async () => {
    const createLinkRes = await worker.fetch(
      new Request('http://localhost/api/payment-links', {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: 'Test VCB DH6191',
          order_code: 'DH6191',
          expected_amount: 14000,
          bank_code: 'VCB',
          account_number: '9819853853',
          account_holder: 'NGUYEN VAN A',
        }),
      }),
      env,
    );
    expect(createLinkRes.status).toBe(201);
    const createdLink = ((await createLinkRes.json()) as { data: { id: number; slug: string } }).data;

    const vcbWebhookPayload = {
      title: 'Vietcombank',
      message:
        'Thông báo VCB\nSố dư TK VCB 9819853853 +14,000 VND lu\u0301c 05-12-2026 11:29:05. Sô\u0301 dư 384,091,215 VND. Ref 6339MCOBQ2FMF4WD.DH6191.20261205.112904.80000415617.BUI DUC LONG.970426',
    };

    const ingestRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: JSON.stringify(vcbWebhookPayload),
      }),
      env,
    );
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as {
      status: string;
      transaction: {
        id: number;
        bank_code: string;
        account_number: string | null;
        balance_after: number | null;
        order_id: string | null;
        reference_code: string | null;
      };
    };
    expect(ingestJson.status).toBe('processed');
    expect(ingestJson.transaction.bank_code).toBe('VCB');
    expect(ingestJson.transaction.account_number).toBe('9819853853');
    expect(ingestJson.transaction.balance_after).toBe(384091215);
    expect(ingestJson.transaction.order_id).toBe('DH6191');
    expect(ingestJson.transaction.reference_code).toBe('6339MCOBQ2FMF4WD');

    // Payment link DH6191 must be reconciled as paid
    const pubLinkRes = await worker.fetch(
      new Request(`http://localhost/api/public/pay/${createdLink.slug}`),
      env,
    );
    expect(pubLinkRes.status).toBe(200);
    const pubLink = ((await pubLinkRes.json()) as { data: { status: string; paid_amount: number } }).data;
    expect(pubLink.status).toBe('paid');
    expect(pubLink.paid_amount).toBe(14000);

    // Sandbox text simulate must also unwrap raw JSON pasted inside plain-text message
    const simRes = await worker.fetch(
      new Request('http://localhost/api/sandbox/simulate', {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          mode: 'webhook',
          commit: false,
          webhook_payload: {
            title: 'Kiểm tra trực tiếp',
            message: JSON.stringify(vcbWebhookPayload),
          },
        }),
      }),
      env,
    );
    expect(simRes.status).toBe(200);
    const simJson = (await simRes.json()) as {
      data: {
        parsed: {
          bank_code: string;
          account_number: string | null;
          balance_after: number | null;
          order_id: string | null;
          reference_code: string | null;
          description: string | null;
        };
      };
    };
    expect(simJson.data.parsed.bank_code).toBe('VCB');
    expect(simJson.data.parsed.account_number).toBe('9819853853');
    expect(simJson.data.parsed.balance_after).toBe(384091215);
    expect(simJson.data.parsed.order_id).toBe('DH6191');
    expect(simJson.data.parsed.reference_code).toBe('6339MCOBQ2FMF4WD');
    expect(simJson.data.parsed.description).toBe('DH6191');
  });

  it('ingests MacroDroid text/plain APP/TITLE/BIG/TEXT envelopes, empty BIG fallback, SMS envelopes, and raw + form-urlencoded bodies', async () => {
    // 1. Long VCB Digibank alert where TEXT is truncated on collapsed shade while BIG holds full Ref + DH6195
    const macroLongRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: [
          'APP: VCB Digibank',
          'TITLE: Thông báo VCB',
          'BIG: Số dư TK VCB 9819853853 +14,000 VND lu\u0301c 05-12-2026 11:29:05. Sô\u0301 dư 384,091,215 VND. Ref 6339MCOBQ2FMF4WD.DH6195.20261205.112904.80000415617.BUI DUC LONG.970426',
          'TEXT: Số dư TK VCB 9819853853 +14,000 VND lúc 05-12-2026 11:29:05...',
        ].join('\n'),
      }),
      env,
    );
    expect(macroLongRes.status).toBe(200);
    const macroLongJson = (await macroLongRes.json()) as {
      status: string;
      transaction: {
        bank_code: string;
        amount: number;
        account_number: string | null;
        balance_after: number | null;
        order_id: string | null;
        reference_code: string | null;
        description: string | null;
        sender_name: string | null;
      };
    };
    expect(macroLongJson.status).toBe('processed');
    expect(macroLongJson.transaction.bank_code).toBe('VCB');
    expect(macroLongJson.transaction.amount).toBe(14000);
    expect(macroLongJson.transaction.account_number).toBe('9819853853');
    expect(macroLongJson.transaction.balance_after).toBe(384091215);
    expect(macroLongJson.transaction.order_id).toBe('DH6195');
    expect(macroLongJson.transaction.reference_code).toBe('6339MCOBQ2FMF4WD');
    expect(macroLongJson.transaction.description).toBe('DH6195');
    expect(macroLongJson.transaction.sender_name).toBe('BUI DUC LONG');

    // 2. Short single-line notification where BIG is empty/unexpanded -> falls back cleanly to TEXT & APP populates bank
    const macroShortRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: [
          'APP: TPBank Mobile',
          'TITLE: Biến động số dư',
          'BIG: [not_text_big]',
          'TEXT: 05/12/26;13:15 TK: xxxx6888 PS:+25.000VND SD: 5.155.000VND ND: DH6196 SO GD: 667ITC1260000088',
        ].join('\n'),
      }),
      env,
    );
    expect(macroShortRes.status).toBe(200);
    const macroShortJson = (await macroShortRes.json()) as {
      status: string;
      transaction: { bank_code: string; amount: number; order_id: string | null };
    };
    expect(macroShortJson.status).toBe('processed');
    expect(macroShortJson.transaction.bank_code).toBe('TPB');
    expect(macroShortJson.transaction.amount).toBe(25000);
    expect(macroShortJson.transaction.order_id).toBe('DH6196');

    // 3. MacroDroid SMS envelope where bank name is ONLY in SMS_FROM header
    const macroSmsRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: 'SMS_FROM: Vietcombank\nSMS_BODY: SD TK 9819853853 +30,000VND 05/12/2026 13:20. Ref 9988AA.DH6197',
      }),
      env,
    );
    expect(macroSmsRes.status).toBe(200);
    const macroSmsJson = (await macroSmsRes.json()) as {
      status: string;
      transaction: { bank_code: string; amount: number; order_id: string | null };
    };
    expect(macroSmsJson.status).toBe('processed');
    expect(macroSmsJson.transaction.bank_code).toBe('VCB');
    expect(macroSmsJson.transaction.amount).toBe(30000);
    expect(macroSmsJson.transaction.order_id).toBe('DH6197');

    // 4. Legacy raw form-urlencoded body without %2B encoding preserves + amount direction
    const legacyFormRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: 'title=Vietcombank&body=TK 9819853853 +45,000 trong ngay 05-12-2026. ND: DH6198',
      }),
      env,
    );
    expect(legacyFormRes.status).toBe(200);
    const legacyFormJson = (await legacyFormRes.json()) as {
      status: string;
      transaction: { amount: number; transaction_type: string; order_id: string | null };
    };
    expect(legacyFormJson.status).toBe('processed');
    expect(legacyFormJson.transaction.amount).toBe(45000);
    expect(legacyFormJson.transaction.transaction_type).toBe('credit');
    expect(legacyFormJson.transaction.order_id).toBe('DH6198');
  });
});
