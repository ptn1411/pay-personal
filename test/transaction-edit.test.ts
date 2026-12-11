import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaymentLinkRecord, TransactionRecord } from '../src/shared/types';
import type { Env } from '../src/worker/env';
import worker from '../src/worker/index';
import { createMemoryD1 } from './helpers/d1-sqlite';

function extractSessionCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie in login response');
  return `pp_session=${match[1]}`;
}

describe('Transaction Edit (PATCH / PUT /api/transactions/:id)', () => {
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
    sessionCookie = extractSessionCookie(loginRes);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const adminReq = (path: string, method = 'GET', body?: unknown, extraHeaders: Record<string, string> = {}) =>
    worker.fetch(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          Cookie: sessionCookie,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...extraHeaders,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      env,
    );

  it('keeps aliases unique per bank and never links the counterparty or a different bank', async () => {
    const path = '/api/bank-accounts';
    const account = { bank_code: 'ACB', account_number: '11991234', account_holder: 'TEST', aliases: 'Đi chợ, di-cho' };
    const saved = await adminReq(path, 'POST', account);
    expect(saved.status).toBe(201);
    const original = await saved.json();
    expect(original).toMatchObject({ data: [{ aliases: ['Đi chợ'] }] });
    const duplicate = await adminReq(path, 'POST', {
      ...account, bank_code: 'acb', account_number: '22221234', aliases: ['DI CHO'], is_default: true,
    });
    expect(duplicate.status).toBe(400);
    expect(await (await adminReq(path)).json()).toEqual(original);

    const send = async (transaction: object) => {
      const response = await adminReq('/api/ingest/webhook', 'POST', { event: 'tx', transaction }, {
        'X-Api-Key': 'pp_live_test_ingest_key',
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { transaction: TransactionRecord }).transaction;
    };
    const incoming = { bank_code: 'ACB', amount: 91001, direction: 'IN', receiver_account: 'di-cho' };
    expect(await send(incoming)).toMatchObject({ bank_code: 'ACB', account_number: account.account_number });
    const wrongBank = await send({ ...incoming, bank_code: 'VCB', amount: 91002 });
    expect(wrongBank).toMatchObject({ bank_code: 'VCB', account_number: 'dicho' });
    expect(await send({ ...incoming, direction: 'OUT', amount: 91003 })).toMatchObject({ account_number: null });

    expect((await adminReq(path + '/1', 'PUT', { aliases: 'Học phí' })).status).toBe(200);
    const edited = await adminReq('/api/transactions/' + wrongBank.id, 'PUT', {
      bank_code: 'ACB', account_number: 'hoc phi',
    });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ data: { bank_code: 'ACB', account_number: account.account_number } });
  });

  it('enforces auth, same-origin CSRF, validation rules, and 404 on missing transaction', async () => {
    const unauth = await worker.fetch(
      new Request('http://localhost/api/transactions/1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: 100000 }),
      }),
      env,
    );
    expect(unauth.status).toBe(401);

    const crossOrigin = await adminReq(
      '/api/transactions/1',
      'PATCH',
      { amount: 100000 },
      { Origin: 'https://evil.example' },
    );
    expect([401, 403]).toContain(crossOrigin.status);

    const missing = await adminReq('/api/transactions/99999', 'PATCH', { amount: 100000 });
    expect(missing.status).toBe(404);

    // Seed a transaction via /api/ingest/webhook
    const simRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: JSON.stringify({
          event: 'tx',
          transaction: {
            bank: 'ACB',
            amount: 160925989257,
            direction: 'IN',
            account_number: '26420041',
            description: '160925989257 0377733251 AUTO8B3A8C4886',
          },
        }),
      }),
      env,
    );
    expect(simRes.status).toBe(200);
    const simJson = (await simRes.json()) as { transaction: TransactionRecord };
    const txId = simJson.transaction.id;

    for (const invalidPayload of [
      { amount: 0 },
      { amount: -100 },
      { balance_after: -5 },
      { transaction_type: 'bad' },
      { transaction_date: 'invalid' },
      { bank_code: '   ' },
    ]) {
      const badRes = await adminReq(`/api/transactions/${txId}`, 'PATCH', invalidPayload);
      expect(badRes.status).toBe(400);
    }
  });

  it('edits mis-parsed transaction in-place, updates FTS5 & dashboard, reconciles payment links, and optionally re-dispatches webhooks', async () => {
    // 1. Add shop bank account & pending Payment Link (AUTO8B3A8C4886 for 360,000 VND)
    const bankRes = await adminReq('/api/bank-accounts', 'POST', {
      bank_code: 'ACB',
      account_number: '26420041',
      account_holder: 'PHAM THANH NAM',
      default_prefix: 'AUTO',
      is_default: true,
    });
    expect(bankRes.status).toBe(201);

    const linkRes = await adminReq('/api/payment-links', 'POST', {
      order_code: 'AUTO8B3A8C4886',
      title: 'Thanh toán đơn AUTO8B3A8C4886',
      expected_amount: 360000,
      bank_code: 'ACB',
      account_number: '26420041',
      account_holder: 'PHAM THANH NAM',
    });
    expect(linkRes.status).toBe(201);

    // 2. Record a mis-parsed transaction (simulating wrong amount 160,925,989,257 & wrong sender/no order_id)
    const simRes = await worker.fetch(
      new Request('http://localhost/api/ingest/webhook', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Api-Key': 'pp_live_test_ingest_key',
        },
        body: JSON.stringify({
          event: 'tx',
          transaction: {
            bank: 'OTHER',
            amount: 160925989257,
            direction: 'IN',
            account_number: '26420041',
            transaction_id: '160925989257',
            sender_name: 'OLDWRONGSENDER',
            description: 'OLDMISPARSEDTOKEN 160925989257',
          },
        }),
      }),
      env,
    );
    expect(simRes.status).toBe(200);
    const txId = ((await simRes.json()) as { transaction: TransactionRecord }).transaction.id;

    // 3. Register an active SePay webhook & seed a stale pending webhook delivery row to verify SUPERSEDED cleanup
    const whRes = await adminReq('/api/webhooks', 'POST', {
      name: 'Shop Hook',
      url: 'https://shop.example/webhook',
      http_method: 'POST',
      payload_format: 'sepay',
      auth_type: 'none',
      filter_type: 'credit',
      is_active: true,
    });
    expect(whRes.status).toBe(201);
    const whId = ((await whRes.json()) as { data: { id: number } }).data.id;

    // Seed a stale pending webhook delivery row on this transaction to verify SUPERSEDED cleanup
    await env.DB.prepare(
      `INSERT INTO webhook_deliveries (transaction_id, webhook_id, webhook_name, url, payload_json, status, attempt_number, next_attempt_at, created_at)
       VALUES (?, ?, 'Shop Hook', 'https://shop.example/webhook', '{"transferAmount":160925989257}', 'pending', 1, '2026-12-09T00:00:00Z', '2026-12-08T20:57:00Z')`,
    )
      .bind(txId, whId)
      .run();

    // 4. Edit transaction via PATCH /api/transactions/:id (without resending webhooks yet)
    const patchRes = await adminReq(`/api/transactions/${txId}`, 'PATCH', {
      amount: 360000,
      transaction_type: 'credit',
      bank_code: 'ACB',
      order_id: 'auto8b3a8c4886',
      reference_code: '6342BIDVELQ4BYZI',
      sender_name: '',
      balance_after: 43914325,
      description: '160925989257 0377733251 AUTO8B3A8C4886 GD 6342BIDVELQ4BYZI 081226-20:57:27',
      transaction_date: '2026-12-08T20:57:27',
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { ok: boolean; data: TransactionRecord };
    expect(patchJson.ok).toBe(true);
    expect(patchJson.data.amount).toBe(360000);
    expect(patchJson.data.bank_code).toBe('ACB');
    expect(patchJson.data.bank_name).toBe('ACB');
    expect(patchJson.data.order_id).toBe('AUTO8B3A8C4886');
    expect(patchJson.data.reference_code).toBe('6342BIDVELQ4BYZI');
    expect(patchJson.data.sender_name).toBeNull();
    expect(patchJson.data.balance_after).toBe(43914325);
    expect(patchJson.data.transaction_date).toBe('2026-12-08T20:57:27+07:00');

    // Stale pending delivery must be marked dead / SUPERSEDED
    const staleDelivery = patchJson.data.deliveries?.find((d) => d.error_code === 'SUPERSEDED');
    expect(staleDelivery?.status).toBe('dead');

    // GET /api/transactions/:id & dashboard reflect corrected amount
    const getRes = await adminReq(`/api/transactions/${txId}`);
    const getJson = (await getRes.json()) as { data: TransactionRecord };
    expect(getJson.data.amount).toBe(360000);

    const dashRes = await adminReq('/api/dashboard');
    const dashJson = (await dashRes.json()) as {
      data: { recent_transactions: TransactionRecord[] };
    };
    const dashTx = dashJson.data.recent_transactions.find((t) => t.id === txId);
    expect(dashTx?.amount).toBe(360000);
    expect(dashTx?.order_id).toBe('AUTO8B3A8C4886');

    // FTS5 search finds new order_id and no longer matches removed OLDWRONGSENDER
    const ftsNew = (await (await adminReq('/api/transactions?search=AUTO8B3A8C4886')).json()) as {
      data: TransactionRecord[];
    };
    expect(ftsNew.data.some((t) => t.id === txId)).toBe(true);

    const ftsOld = (await (await adminReq('/api/transactions?search=OLDWRONGSENDER')).json()) as {
      data: TransactionRecord[];
    };
    expect(ftsOld.data.some((t) => t.id === txId)).toBe(false);

    // Pending payment link automatically reconciled to PAID (360,000 / 360,000)
    const linksAfter1 = (await (await adminReq('/api/payment-links')).json()) as {
      data: PaymentLinkRecord[];
    };
    const link1 = linksAfter1.data.find((l) => l.order_code === 'AUTO8B3A8C4886');
    expect(link1?.status).toBe('paid');
    expect(link1?.paid_amount).toBe(360000);
    expect(link1?.matched_tx_id).toBe(txId);

    // 5. Edit amount down to 200,000 AND resend_webhooks: true -> adjusts payment_link to underpaid + dispatches new webhook payload
    const deliveredPayloads: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      deliveredPayloads.push(String(init?.body || ''));
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const patch2Res = await adminReq(`/api/transactions/${txId}`, 'PUT', {
      amount: 200000,
      resend_webhooks: true,
    });
    expect(patch2Res.status).toBe(200);
    const patch2Json = (await patch2Res.json()) as { ok: boolean; data: TransactionRecord };
    expect(patch2Json.data.amount).toBe(200000);
    expect(patch2Json.data.webhook_status).toBe('success');

    const linksAfter2 = (await (await adminReq('/api/payment-links')).json()) as {
      data: PaymentLinkRecord[];
    };
    const link2 = linksAfter2.data.find((l) => l.order_code === 'AUTO8B3A8C4886');
    expect(link2?.status).toBe('underpaid');
    expect(link2?.paid_amount).toBe(200000);

    expect(deliveredPayloads).toHaveLength(1);
    const sentBody = JSON.parse(deliveredPayloads[0]) as { transferAmount: number; code: string | null };
    expect(sentBody.transferAmount).toBe(200000);
    expect(sentBody.code).toBe('AUTO8B3A8C4886');
  });
});
