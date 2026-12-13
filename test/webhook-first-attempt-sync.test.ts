import { DatabaseSync } from 'node:sqlite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusBadge } from '../src/client/views/DashboardView';
import { InboundView } from '../src/client/views/InboundView';
import { MailboxView } from '../src/client/views/MailboxView';
import { PaymentLinksView } from '../src/client/views/PaymentLinksView';
import { TransactionsView } from '../src/client/views/TransactionsView';
import { WebhooksView } from '../src/client/views/WebhooksView';
import { TransactionDetailDrawer } from '../src/client/components/TransactionDetailDrawer';
import { retryDueDeliveries } from '../src/worker/dispatcher';
import type { Env } from '../src/worker/env';
import worker, { RealtimeHub } from '../src/worker/index';
import { createMemoryD1 } from './helpers/d1-sqlite';

interface MockSocketRecord {
  client: {
    sent: string[];
    closedCode: number | null;
    closedReason: string | null;
    close: (code?: number, reason?: string) => void;
  };
  server: {
    sent: string[];
    closedCode: number | null;
    closedReason: string | null;
    attachment: unknown;
    tags: string[];
    send: (msg: string) => void;
    close: (code?: number, reason?: string) => void;
    serializeAttachment: (val: unknown) => void;
    deserializeAttachment: () => unknown;
  };
}

function createHubWithSqliteAndAlarm(env: Env) {
  const sqlite = new DatabaseSync(':memory:');
  const activeSockets: MockSocketRecord['server'][] = [];
  const origWsPair = (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
  let scheduledAlarmMs: number | null = null;

  const execSql = (query: string, ...params: unknown[]) => {
    const trimmed = query.trim();
    const isSelect = /^(?:SELECT|PRAGMA|WITH)/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed);
    const stmt = sqlite.prepare(trimmed);
    const bound = params.map((p) => (p === undefined ? null : p)) as Array<string | number | bigint | Uint8Array | null>;
    if (isSelect) {
      const rows = stmt.all(...bound) as Record<string, unknown>[];
      return { toArray: () => rows };
    }
    stmt.run(...bound);
    return { toArray: () => [] };
  };

  const state = {
    blockConcurrencyWhile: (fn: () => Promise<void>) => {
      void fn();
    },
    storage: {
      sql: { exec: execSql },
      getAlarm: async () => scheduledAlarmMs,
      setAlarm: async (ms: number | Date) => {
        scheduledAlarmMs = ms instanceof Date ? ms.getTime() : ms;
      },
      deleteAlarm: async () => {
        scheduledAlarmMs = null;
      },
    },
    setWebSocketAutoResponse: () => {},
    acceptWebSocket: (ws: MockSocketRecord['server'], tags: string[] = []) => {
      ws.tags = [...tags];
      activeSockets.push(ws);
    },
    getTags: (ws: MockSocketRecord['server']) => ws.tags || [],
    getWebSockets: (tag?: string) => {
      const open = activeSockets.filter((s) => s.closedCode === null);
      if (!tag) return open as unknown as WebSocket[];
      return open.filter((s) => s.tags.includes(tag)) as unknown as WebSocket[];
    },
  } as unknown as DurableObjectState;

  const hub = new RealtimeHub(state, env);

  const installWsPairShim = () => {
    let lastServer: MockSocketRecord['server'] | null = null;
    (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = class {
      0: MockSocketRecord['client'];
      1: MockSocketRecord['server'];
      constructor() {
        const serverSent: string[] = [];
        const clientObj: MockSocketRecord['client'] = {
          sent: serverSent,
          closedCode: null,
          closedReason: null,
          close: (code = 1000, reason = '') => {
            clientObj.closedCode = code;
            serverObj.closedCode = code;
            serverObj.closedReason = reason;
          },
        };
        const serverObj: MockSocketRecord['server'] = {
          sent: serverSent,
          closedCode: null,
          closedReason: null,
          attachment: null,
          tags: [],
          send: (msg: string) => {
            if (serverObj.closedCode !== null) throw new Error('Socket closed');
            serverSent.push(msg);
          },
          close: (code = 1000, reason = '') => {
            serverObj.closedCode = code;
            serverObj.closedReason = reason;
            clientObj.closedCode = code;
            clientObj.closedReason = reason;
          },
          serializeAttachment: (val: unknown) => {
            serverObj.attachment = val;
          },
          deserializeAttachment: () => serverObj.attachment,
        };
        this[0] = clientObj;
        this[1] = serverObj;
        lastServer = serverObj;
      }
    };
    return () => lastServer;
  };

  const restoreWsPairShim = () => {
    (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair = origWsPair;
  };

  return {
    hub,
    getScheduledAlarmMs: () => scheduledAlarmMs,
    installWsPairShim,
    restoreWsPairShim,
    asStubEnv(): Env {
      return {
        ...env,
        REALTIME_HUB: {
          getByName: () => hub as unknown as DurableObjectStub<RealtimeHub>,
        } as unknown as Env['REALTIME_HUB'],
      };
    },
  };
}

async function loginAndGetCookie(env: Env): Promise<string> {
  const res = await worker.fetch(
    new Request('https://pay.example.com/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env,
  );
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${decodeURIComponent(match[1])}`;
}

function parseWsEvents<T = { type: string; [k: string]: unknown }>(sent: string[]): T[] {
  return sent.map((raw) => JSON.parse(raw) as T);
}

describe('Webhook First-Attempt Realtime Sync & Status Display Regression Suite', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'test-admin-password-2026',
      SESSION_SECRET: 'test-session-secret-2026',
      INGEST_SECRET: 'pp_live_test_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'true',
      APP_TITLE: 'Pay Personal Sync Test',
    };
    sessionCookie = await loginAndGetCookie(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Test 1: reproduces ctx.waitUntil ingest race and resolves via Admin-only transaction.updated on Attempt 1 success', async () => {
    const hubHarness = createHubWithSqliteAndAlarm(env);
    const rtEnv = hubHarness.asStubEnv();
    const getLastServer = hubHarness.installWsPairShim();
    let releaseOutbound: (() => void) | undefined;

    try {
      // Enable Staff Viewer (TPB) & create Open API ppk_ key (TPB)
      const staffToken = 'stf_sync_test_token';
      const settingsRes = await worker.fetch(
        new Request('https://pay.example.com/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            staff_viewer_enabled: true,
            staff_viewer_token: staffToken,
            staff_allowed_banks: ['TPB'],
          }),
        }),
        rtEnv,
      );
      expect(settingsRes.status).toBe(200);

      const apiKeyRes = await worker.fetch(
        new Request('https://pay.example.com/api/open-api/keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'POS Stream Key',
            scopes: ['events:stream', 'transactions:read'],
            allowed_banks: ['TPB'],
          }),
        }),
        rtEnv,
      );
      expect(apiKeyRes.status).toBe(201);
      const { raw_key: openApiKey } = (await apiKeyRes.json()) as { raw_key: string };

      // Create active outbound webhook rule
      const whRes = await worker.fetch(
        new Request('https://pay.example.com/api/webhooks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'Shop Hook',
            url: 'https://shop.example.com/hook',
            payload_format: 'sepay',
            auth_type: 'none',
            filter_type: 'credit',
          }),
        }),
        rtEnv,
      );
      expect(whRes.status).toBe(201);

      // Connect Admin WS, Staff WS, and Open API ppk_ WS
      const adminWsRes = await worker.fetch(
        new Request('https://pay.example.com/api/realtime/ws', {
          headers: {
            Upgrade: 'websocket',
            Cookie: sessionCookie,
            Origin: 'https://pay.example.com',
          },
        }),
        rtEnv,
      );
      expect(adminWsRes.status).toBe(101);
      const adminSocket = getLastServer()!;

      const staffWsRes = await worker.fetch(
        new Request(`https://pay.example.com/api/realtime/ws?staff_token=${staffToken}`, {
          headers: {
            Upgrade: 'websocket',
            Origin: 'https://pay.example.com',
          },
        }),
        rtEnv,
      );
      expect(staffWsRes.status).toBe(101);
      const staffSocket = getLastServer()!;

      const openApiWsRes = await worker.fetch(
        new Request('https://pay.example.com/api/v1/stream', {
          headers: {
            Upgrade: 'websocket',
            'X-Api-Key': openApiKey,
          },
        }),
        rtEnv,
      );
      expect(openApiWsRes.status).toBe(101);
      const openApiSocket = getLastServer()!;

      // Mock outbound webhook fetch with async delay controlled by a gate
      let outboundCalls = 0;
      let signalOutboundStarted!: () => void;
      const outboundStarted = new Promise<void>((resolve) => {
        signalOutboundStarted = resolve;
      });
      let releaseOutboundGate!: () => void;
      const outboundGate = new Promise<void>((resolve) => {
        releaseOutboundGate = resolve;
      });
      releaseOutbound = releaseOutboundGate;

      const origFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (targetUrl === 'https://shop.example.com/hook') {
          outboundCalls += 1;
          signalOutboundStarted();
          await outboundGate;
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return origFetch(input, init);
      });

      // Ingest transaction WITH ctx.waitUntil (production path)
      const pendingPromises: Promise<unknown>[] = [];
      const mockCtx = {
        waitUntil(p: Promise<unknown>) {
          pendingPromises.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      const ingestRes = await worker.fetch(
        new Request('https://pay.example.com/api/ingest/webhook', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': 'pp_live_test_ingest_key',
          },
          body: JSON.stringify({
            id: 'SYNC_RACE_1',
            gateway: 'TPBank',
            accountNumber: '69238686888',
            transferType: 'in',
            transferAmount: 150000,
            content: 'DH1001 thanh toan don hang',
          }),
        }),
        rtEnv,
        mockCtx,
      );
      expect(ingestRes.status).toBe(200);
      const ingestBody = (await ingestRes.json()) as {
        status: string;
        transaction: { id: number; webhook_status: string; deliveries?: unknown[] };
      };
      expect(ingestBody.status).toBe('processed');
      expect(ingestBody.transaction.webhook_status).toBe('pending');

      // Wait until outbound fetch has started inside waitUntil & broadcastRealtimeTransaction has flushed
      await outboundStarted;
      await new Promise((r) => setTimeout(r, 15));

      // Before waitUntil settles: Admin WS has initial transaction.created ('pending') and outbound Attempt 1 is in-flight
      const adminEventsBefore = parseWsEvents<{
        type: string;
        transaction?: { id: number; webhook_status: string };
      }>(adminSocket.sent);
      const createdBefore = adminEventsBefore.find((e) => e.type === 'transaction.created');
      expect(createdBefore?.transaction?.id).toBe(ingestBody.transaction.id);
      expect(createdBefore?.transaction?.webhook_status).toBe('pending');
      expect(adminEventsBefore.some((e) => e.type === 'transaction.updated')).toBe(false);
      expect(outboundCalls).toBe(1);

      // Let Attempt 1 complete inside waitUntil
      releaseOutboundGate();
      await Promise.all(pendingPromises);

      // Outbound webhook succeeded on Attempt 1 (called exactly once)
      expect(outboundCalls).toBe(1);

      // Admin WS received transaction.updated with webhook_status === 'success'
      const adminEventsAfter = parseWsEvents<{
        type: string;
        transaction?: { id: number; webhook_status: string };
      }>(adminSocket.sent);
      const updatedEvent = adminEventsAfter.find((e) => e.type === 'transaction.updated');
      expect(updatedEvent).toBeDefined();
      expect(updatedEvent?.transaction?.id).toBe(ingestBody.transaction.id);
      expect(updatedEvent?.transaction?.webhook_status).toBe('success');

      // Staff WS & Open API ppk_ WS received transaction.created, NEVER transaction.updated
      const staffEvents = parseWsEvents(staffSocket.sent);
      expect(staffEvents.some((e) => e.type === 'transaction.created')).toBe(true);
      expect(staffEvents.some((e) => e.type === 'transaction.updated')).toBe(false);

      const openApiEvents = parseWsEvents(openApiSocket.sent);
      expect(openApiEvents.some((e) => e.type === 'transaction.created')).toBe(true);
      expect(openApiEvents.some((e) => e.type === 'transaction.updated')).toBe(false);

      // GET /api/transactions/:id reflects final success and 1 Attempt-1 delivery
      const detailRes = await worker.fetch(
        new Request(`https://pay.example.com/api/transactions/${ingestBody.transaction.id}`, {
          headers: { Cookie: sessionCookie },
        }),
        rtEnv,
      );
      expect(detailRes.status).toBe(200);
      const detailJson = (await detailRes.json()) as {
        data: {
          webhook_status: string;
          deliveries: Array<{ status: string; attempt_number: number; response_code: number | null }>;
        };
      };
      expect(detailJson.data.webhook_status).toBe('success');
      expect(detailJson.data.deliveries).toHaveLength(1);
      expect(detailJson.data.deliveries[0].status).toBe('success');
      expect(detailJson.data.deliveries[0].attempt_number).toBe(1);
      expect(detailJson.data.deliveries[0].response_code).toBe(200);

      // Reconnecting Admin WS receives connected.recent with updated webhook_status: 'success'
      const reconnectRes = await worker.fetch(
        new Request('https://pay.example.com/api/realtime/ws', {
          headers: {
            Upgrade: 'websocket',
            Cookie: sessionCookie,
            Origin: 'https://pay.example.com',
          },
        }),
        rtEnv,
      );
      expect(reconnectRes.status).toBe(101);
      const reconnectSocket = getLastServer()!;
      const reconnectEvents = parseWsEvents<{
        type: string;
        recent?: Array<{ id: number; webhook_status: string }>;
      }>(reconnectSocket.sent);
      const welcome = reconnectEvents.find((e) => e.type === 'connected');
      const cachedTx = welcome?.recent?.find((t) => t.id === ingestBody.transaction.id);
      expect(cachedTx).toBeDefined();
      expect(cachedTx?.webhook_status).toBe('success');
    } finally {
      releaseOutbound?.();
      hubHarness.restoreWsPairShim();
    }
  });

  it('Test 2: emits transaction.updated with no_endpoint under waitUntil when 0 webhook rules match', async () => {
    const hubHarness = createHubWithSqliteAndAlarm(env);
    const rtEnv = hubHarness.asStubEnv();
    const getLastServer = hubHarness.installWsPairShim();

    try {
      const adminWsRes = await worker.fetch(
        new Request('https://pay.example.com/api/realtime/ws', {
          headers: {
            Upgrade: 'websocket',
            Cookie: sessionCookie,
            Origin: 'https://pay.example.com',
          },
        }),
        rtEnv,
      );
      expect(adminWsRes.status).toBe(101);
      const adminSocket = getLastServer()!;

      const pendingPromises: Promise<unknown>[] = [];
      const mockCtx = {
        waitUntil(p: Promise<unknown>) {
          pendingPromises.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      const ingestRes = await worker.fetch(
        new Request('https://pay.example.com/api/ingest/webhook', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': 'pp_live_test_ingest_key',
          },
          body: JSON.stringify({
            id: 'NO_ENDPOINT_1',
            gateway: 'TPBank',
            accountNumber: '69238686888',
            transferType: 'in',
            transferAmount: 90000,
            content: 'DH2002 khong co webhook',
          }),
        }),
        rtEnv,
        mockCtx,
      );
      expect(ingestRes.status).toBe(200);
      const ingestBody = (await ingestRes.json()) as {
        transaction: { id: number; webhook_status: string };
      };
      expect(ingestBody.transaction.webhook_status).toBe('pending');

      await Promise.all(pendingPromises);

      const adminEvents = parseWsEvents<{
        type: string;
        transaction?: { id: number; webhook_status: string };
      }>(adminSocket.sent);
      const created = adminEvents.find((e) => e.type === 'transaction.created');
      const updated = adminEvents.find((e) => e.type === 'transaction.updated');
      expect(created?.transaction?.webhook_status).toBe('pending');
      expect(updated?.transaction?.id).toBe(ingestBody.transaction.id);
      expect(updated?.transaction?.webhook_status).toBe('no_endpoint');

      // Reconnecting Admin WS also gets no_endpoint in recent cache
      const reconnectRes = await worker.fetch(
        new Request('https://pay.example.com/api/realtime/ws', {
          headers: {
            Upgrade: 'websocket',
            Cookie: sessionCookie,
            Origin: 'https://pay.example.com',
          },
        }),
        rtEnv,
      );
      expect(reconnectRes.status).toBe(101);
      const reconnectSocket = getLastServer()!;
      const welcome = parseWsEvents<{
        type: string;
        recent?: Array<{ id: number; webhook_status: string }>;
      }>(reconnectSocket.sent).find((e) => e.type === 'connected');
      expect(welcome?.recent?.find((t) => t.id === ingestBody.transaction.id)?.webhook_status).toBe('no_endpoint');
    } finally {
      hubHarness.restoreWsPairShim();
    }
  });

  it('Test 3: actual Attempt 1 HTTP 502 failure followed by Attempt 2 DO hub.alarm() recovery emits transaction.updated (success)', async () => {
    const hubHarness = createHubWithSqliteAndAlarm(env);
    const rtEnv = hubHarness.asStubEnv();
    const getLastServer = hubHarness.installWsPairShim();

    try {
      await worker.fetch(
        new Request('https://pay.example.com/api/webhooks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'Flaky Hook',
            url: 'https://flaky.example.com/hook',
            payload_format: 'sepay',
            auth_type: 'none',
            filter_type: 'credit',
          }),
        }),
        rtEnv,
      );

      // Connect Admin WS + Staff WS
      await worker.fetch(
        new Request('https://pay.example.com/api/realtime/ws', {
          headers: {
            Upgrade: 'websocket',
            Cookie: sessionCookie,
            Origin: 'https://pay.example.com',
          },
        }),
        rtEnv,
      );
      const adminSocket = getLastServer()!;

      let attemptCount = 0;
      let shouldPass = false;
      const origFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (targetUrl === 'https://flaky.example.com/hook') {
          attemptCount += 1;
          return shouldPass
            ? new Response(JSON.stringify({ success: true }), { status: 200 })
            : new Response('Bad Gateway', { status: 502 });
        }
        return origFetch(input, init);
      });

      const pendingPromises: Promise<unknown>[] = [];
      const mockCtx = {
        waitUntil(p: Promise<unknown>) {
          pendingPromises.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      const ingestRes = await worker.fetch(
        new Request('https://pay.example.com/api/ingest/webhook', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': 'pp_live_test_ingest_key',
          },
          body: JSON.stringify({
            id: 'ALARM_RECOVER_1',
            gateway: 'TPBank',
            accountNumber: '69238686888',
            transferType: 'in',
            transferAmount: 220000,
            content: 'DH3003 retry recovery',
          }),
        }),
        rtEnv,
        mockCtx,
      );
      const ingestBody = (await ingestRes.json()) as { transaction: { id: number } };
      await Promise.all(pendingPromises);

      // Attempt 1 failed with 502 -> pending, attempt_number: 1, alarm scheduled
      expect(attemptCount).toBe(1);
      expect(hubHarness.getScheduledAlarmMs()).not.toBeNull();
      const afterAttempt1 = await rtEnv.DB
        .prepare('SELECT id, status, attempt_number, response_code FROM webhook_deliveries WHERE transaction_id = ?')
        .bind(ingestBody.transaction.id)
        .first<{ id: number; status: string; attempt_number: number; response_code: number | null }>();
      expect(afterAttempt1?.status).toBe('pending');
      expect(afterAttempt1?.attempt_number).toBe(1);
      expect(afterAttempt1?.response_code).toBe(502);

      // Attempt 2 recovers via DO hub.alarm()
      const eventsBeforeAlarmCount = adminSocket.sent.length;
      shouldPass = true;
      await rtEnv.DB
        .prepare("UPDATE webhook_deliveries SET next_attempt_at = '2020-01-01T00:00:00Z' WHERE id = ?")
        .bind(afterAttempt1!.id)
        .run();

      await hubHarness.hub.alarm();

      expect(attemptCount).toBe(2);
      const afterAttempt2 = await rtEnv.DB
        .prepare('SELECT status, attempt_number, response_code FROM webhook_deliveries WHERE id = ?')
        .bind(afterAttempt1!.id)
        .first<{ status: string; attempt_number: number; response_code: number | null }>();
      expect(afterAttempt2?.status).toBe('success');
      expect(afterAttempt2?.attempt_number).toBe(2);
      expect(afterAttempt2?.response_code).toBe(200);

      const postAlarmEvents = parseWsEvents<{
        type: string;
        transaction?: { id: number; webhook_status: string };
      }>(adminSocket.sent.slice(eventsBeforeAlarmCount));
      const recoveredUpdate = postAlarmEvents.find(
        (e) => e.type === 'transaction.updated' && e.transaction?.id === ingestBody.transaction.id,
      );
      expect(recoveredUpdate).toBeDefined();
      expect(recoveredUpdate?.transaction?.webhook_status).toBe('success');
    } finally {
      hubHarness.restoreWsPairShim();
    }
  });

  it('Test 4: 30s initial next_attempt_at lease prevents concurrent retryDueDeliveries and manual retry double-delivery during in-flight Attempt 1', async () => {
    const hubHarness = createHubWithSqliteAndAlarm(env);
    const rtEnv = hubHarness.asStubEnv();
    hubHarness.installWsPairShim();
    let releaseSlowOutbound: (() => void) | undefined;

    try {
      await worker.fetch(
        new Request('https://pay.example.com/api/webhooks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'Slow Hook',
            url: 'https://slow.example.com/hook',
            payload_format: 'sepay',
            auth_type: 'none',
            filter_type: 'credit',
          }),
        }),
        rtEnv,
      );

      let outboundCalls = 0;
      let signalOutboundStarted!: () => void;
      const outboundStarted = new Promise<void>((resolve) => {
        signalOutboundStarted = resolve;
      });
      let releaseSlowGate!: () => void;
      const outboundGate = new Promise<void>((resolve) => {
        releaseSlowGate = resolve;
      });
      releaseSlowOutbound = releaseSlowGate;

      const origFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (targetUrl === 'https://slow.example.com/hook') {
          outboundCalls += 1;
          signalOutboundStarted();
          await outboundGate;
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return origFetch(input, init);
      });

      const pendingPromises: Promise<unknown>[] = [];
      const mockCtx = {
        waitUntil(p: Promise<unknown>) {
          pendingPromises.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      const beforeIngestMs = Date.now();
      const ingestRes = await worker.fetch(
        new Request('https://pay.example.com/api/ingest/webhook', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': 'pp_live_test_ingest_key',
          },
          body: JSON.stringify({
            id: 'LEASE_GUARD_1',
            gateway: 'TPBank',
            accountNumber: '69238686888',
            transferType: 'in',
            transferAmount: 310000,
            content: 'DH4004 slow attempt 1',
          }),
        }),
        rtEnv,
        mockCtx,
      );
      const ingestBody = (await ingestRes.json()) as { transaction: { id: number } };

      // Pause while Attempt 1 is actively in-flight
      await outboundStarted;
      expect(outboundCalls).toBe(1);

      const inFlightRow = await rtEnv.DB
        .prepare('SELECT id, status, attempt_number, next_attempt_at FROM webhook_deliveries WHERE transaction_id = ?')
        .bind(ingestBody.transaction.id)
        .first<{ id: number; status: string; attempt_number: number; next_attempt_at: string }>();
      expect(inFlightRow).toBeTruthy();
      expect(inFlightRow!.status).toBe('pending');
      expect(inFlightRow!.attempt_number).toBe(0);
      expect(Date.parse(inFlightRow!.next_attempt_at) - beforeIngestMs).toBeGreaterThan(20_000);

      // Concurrent retryDueDeliveries must NOT pick up the leased in-flight Attempt 1 row
      const retriedCount = await retryDueDeliveries(rtEnv.DB, true);
      expect(retriedCount).toBe(0);
      expect(outboundCalls).toBe(1);

      // Manual retry endpoints must ALSO respect the active in-flight lease and NOT duplicate Attempt 1
      const txRetryRes = await worker.fetch(
        new Request(`https://pay.example.com/api/transactions/${ingestBody.transaction.id}/retry`, {
          method: 'POST',
          headers: { Cookie: sessionCookie },
        }),
        rtEnv,
      );
      expect(txRetryRes.status).toBe(200);
      expect(outboundCalls).toBe(1);

      const delivRetryRes = await worker.fetch(
        new Request(`https://pay.example.com/api/deliveries/${inFlightRow!.id}/retry`, {
          method: 'POST',
          headers: { Cookie: sessionCookie },
        }),
        rtEnv,
      );
      expect(delivRetryRes.status).toBe(200);
      expect(outboundCalls).toBe(1);

      // Release Attempt 1 and verify single clean completion
      releaseSlowGate();
      await Promise.all(pendingPromises);

      expect(outboundCalls).toBe(1);
      const finalDetailRes = await worker.fetch(
        new Request(`https://pay.example.com/api/transactions/${ingestBody.transaction.id}`, {
          headers: { Cookie: sessionCookie },
        }),
        rtEnv,
      );
      const finalDetail = (await finalDetailRes.json()) as {
        data: {
          webhook_status: string;
          deliveries: Array<{ status: string; attempt_number: number; response_code: number | null }>;
        };
      };
      expect(finalDetail.data.webhook_status).toBe('success');
      expect(finalDetail.data.deliveries).toHaveLength(1);
      expect(finalDetail.data.deliveries[0].status).toBe('success');
      expect(finalDetail.data.deliveries[0].attempt_number).toBe(1);
      expect(finalDetail.data.deliveries[0].response_code).toBe(200);
    } finally {
      releaseSlowOutbound?.();
      hubHarness.restoreWsPairShim();
    }
  });

  it('Test 5: UI StatusBadge & PaymentLinksView render accurate attempt-aware labels in Node without DOM', () => {
    const defaultPendingHtml = renderToStaticMarkup(React.createElement(StatusBadge, { status: 'pending' }));
    expect(defaultPendingHtml).toContain('Đang chờ báo đơn');
    expect(defaultPendingHtml).not.toContain('Đang gửi lại');

    const attempt0Html = renderToStaticMarkup(
      React.createElement(StatusBadge, { status: 'pending', attemptNumber: 0 }),
    );
    expect(attempt0Html).toContain('Đang gửi...');

    const attempt1Html = renderToStaticMarkup(
      React.createElement(StatusBadge, { status: 'pending', attemptNumber: 1 }),
    );
    expect(attempt1Html).toContain('Đang chờ gửi lại');

    const paymentLinkPendingHtml = renderToStaticMarkup(
      React.createElement(StatusBadge, { status: 'pending', pendingLabel: 'Chờ thanh toán' }),
    );
    expect(paymentLinkPendingHtml).toContain('Chờ thanh toán');

    const inboundPendingHtml = renderToStaticMarkup(
      React.createElement(StatusBadge, { status: 'pending', pendingLabel: 'Đang xử lý' }),
    );
    expect(inboundPendingHtml).toContain('Đang xử lý');

    const successHtml = renderToStaticMarkup(React.createElement(StatusBadge, { status: 'success' }));
    expect(successHtml).toContain('Đã báo đơn');

    const failedHtml = renderToStaticMarkup(React.createElement(StatusBadge, { status: 'failed' }));
    expect(failedHtml).toContain('Gửi lỗi');

    const noEndpointHtml = renderToStaticMarkup(React.createElement(StatusBadge, { status: 'no_endpoint' }));
    expect(noEndpointHtml).toContain('Đã lưu sổ');

    const paymentLinksViewHtml = renderToStaticMarkup(React.createElement(PaymentLinksView, {
      receivingAccounts: { accounts: null, error: false },
    }));
    expect(paymentLinksViewHtml).toContain('Chờ thanh toán');
    expect(paymentLinksViewHtml).toContain('Đang tải tài khoản nhận tiền');
    expect(paymentLinksViewHtml).not.toContain('Chưa có tài khoản nhận cố định');
    expect(paymentLinksViewHtml).not.toContain('Đang gửi lại');
  });

  it('Test 6: multi-rule concurrent dispatch (Rule A 5ms 200 vs Rule B 45ms 502) deterministically resolves to pending and retries only Rule B', async () => {
    const hubHarness = createHubWithSqliteAndAlarm(env);
    const rtEnv = hubHarness.asStubEnv();
    const getLastServer = hubHarness.installWsPairShim();

    try {
      for (const rule of [
        { name: 'Fast OK Rule', url: 'https://fast-ok.example.com/hook' },
        { name: 'Slow Fail Rule', url: 'https://slow-fail.example.com/hook' },
      ]) {
        const res = await worker.fetch(
          new Request('https://pay.example.com/api/webhooks', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
            body: JSON.stringify({
              name: rule.name,
              url: rule.url,
              payload_format: 'sepay',
              auth_type: 'none',
              filter_type: 'credit',
            }),
          }),
          rtEnv,
        );
        expect(res.status).toBe(201);
      }

      await worker.fetch(
        new Request('https://pay.example.com/api/realtime/ws', {
          headers: {
            Upgrade: 'websocket',
            Cookie: sessionCookie,
            Origin: 'https://pay.example.com',
          },
        }),
        rtEnv,
      );
      const adminSocket = getLastServer()!;

      let fastCalls = 0;
      let slowCalls = 0;
      let slowShouldPass = false;
      const origFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (targetUrl === 'https://fast-ok.example.com/hook') {
          fastCalls += 1;
          await new Promise((r) => setTimeout(r, 5));
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        if (targetUrl === 'https://slow-fail.example.com/hook') {
          slowCalls += 1;
          await new Promise((r) => setTimeout(r, 45));
          return slowShouldPass
            ? new Response(JSON.stringify({ success: true }), { status: 200 })
            : new Response('Bad Gateway', { status: 502 });
        }
        return origFetch(input, init);
      });

      const pendingPromises: Promise<unknown>[] = [];
      const mockCtx = {
        waitUntil(p: Promise<unknown>) {
          pendingPromises.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      const ingestRes = await worker.fetch(
        new Request('https://pay.example.com/api/ingest/webhook', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': 'pp_live_test_ingest_key',
          },
          body: JSON.stringify({
            id: 'MULTI_RULE_RACE_1',
            gateway: 'TPBank',
            accountNumber: '69238686888',
            transferType: 'in',
            transferAmount: 500000,
            content: 'DH6006 multi rule race',
          }),
        }),
        rtEnv,
        mockCtx,
      );
      const ingestBody = (await ingestRes.json()) as { transaction: { id: number } };
      await Promise.all(pendingPromises);

      expect(fastCalls).toBe(1);
      expect(slowCalls).toBe(1);

      const detailRes = await worker.fetch(
        new Request(`https://pay.example.com/api/transactions/${ingestBody.transaction.id}`, {
          headers: { Cookie: sessionCookie },
        }),
        rtEnv,
      );
      const detail = (await detailRes.json()) as {
        data: {
          webhook_status: string;
          deliveries: Array<{ webhook_name: string; status: string; attempt_number: number; response_code: number | null }>;
        };
      };
      expect(detail.data.webhook_status).toBe('pending');
      expect(detail.data.deliveries).toHaveLength(2);
      expect(detail.data.deliveries.find((d) => d.webhook_name === 'Fast OK Rule')?.status).toBe('success');
      expect(detail.data.deliveries.find((d) => d.webhook_name === 'Slow Fail Rule')?.status).toBe('pending');
      expect(detail.data.deliveries.find((d) => d.webhook_name === 'Slow Fail Rule')?.response_code).toBe(502);

      const eventsAfterFirst = parseWsEvents<{
        type: string;
        transaction?: { id: number; webhook_status: string };
      }>(adminSocket.sent);
      const firstUpdate = eventsAfterFirst.find((e) => e.type === 'transaction.updated');
      expect(firstUpdate?.transaction?.webhook_status).toBe('pending');

      // Manual transaction retry only retries the failed rule, never duplicating Fast OK Rule
      const eventsBeforeRetryCount = adminSocket.sent.length;
      slowShouldPass = true;
      const retryRes = await worker.fetch(
        new Request(`https://pay.example.com/api/transactions/${ingestBody.transaction.id}/retry`, {
          method: 'POST',
          headers: { Cookie: sessionCookie },
        }),
        rtEnv,
      );
      expect(retryRes.status).toBe(200);
      const retryJson = (await retryRes.json()) as { data: { webhook_status: string } };
      expect(retryJson.data.webhook_status).toBe('success');
      expect(fastCalls).toBe(1);
      expect(slowCalls).toBe(2);

      const retryWsEvents = parseWsEvents<{
        type: string;
        transaction?: { id: number; webhook_status: string };
      }>(adminSocket.sent.slice(eventsBeforeRetryCount));
      const finalUpdate = retryWsEvents.find((e) => e.type === 'transaction.updated');
      expect(finalUpdate?.transaction?.webhook_status).toBe('success');
    } finally {
      hubHarness.restoreWsPairShim();
    }
  });

  it('Test 7: dispatchWebhooksForTransaction tolerates Telegram outage and partial network throw while still firing transaction.updated', async () => {
    const hubHarness = createHubWithSqliteAndAlarm(env);
    const rtEnv = hubHarness.asStubEnv();
    const getLastServer = hubHarness.installWsPairShim();

    try {
      await worker.fetch(
        new Request('https://pay.example.com/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            telegram_enabled: true,
            telegram_bot_token: '123456:ABCDEF_test_token_1234567890',
            telegram_chat_id: '-100123456',
          }),
        }),
        rtEnv,
      );

      for (const rule of [
        { name: 'Healthy Rule', url: 'https://healthy-tg.example.com/hook' },
        { name: 'Crashing Rule', url: 'https://crash-tg.example.com/hook' },
      ]) {
        await worker.fetch(
          new Request('https://pay.example.com/api/webhooks', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
            body: JSON.stringify({
              name: rule.name,
              url: rule.url,
              payload_format: 'sepay',
              auth_type: 'none',
              filter_type: 'credit',
            }),
          }),
          rtEnv,
        );
      }

      await worker.fetch(
        new Request('https://pay.example.com/api/realtime/ws', {
          headers: {
            Upgrade: 'websocket',
            Cookie: sessionCookie,
            Origin: 'https://pay.example.com',
          },
        }),
        rtEnv,
      );
      const adminSocket = getLastServer()!;

      const origFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (targetUrl.startsWith('https://api.telegram.org/')) {
          throw new Error('Telegram API connection refused');
        }
        if (targetUrl === 'https://healthy-tg.example.com/hook') {
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        if (targetUrl === 'https://crash-tg.example.com/hook') {
          throw new Error('ECONNRESET peer reset');
        }
        return origFetch(input, init);
      });

      const pendingPromises: Promise<unknown>[] = [];
      const mockCtx = {
        waitUntil(p: Promise<unknown>) {
          pendingPromises.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      const ingestRes = await worker.fetch(
        new Request('https://pay.example.com/api/ingest/webhook', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': 'pp_live_test_ingest_key',
          },
          body: JSON.stringify({
            id: 'TG_CRASH_RESILIENCE_1',
            gateway: 'TPBank',
            accountNumber: '69238686888',
            transferType: 'in',
            transferAmount: 175000,
            content: 'DH7007 telegram outage resilience',
          }),
        }),
        rtEnv,
        mockCtx,
      );
      expect(ingestRes.status).toBe(200);
      const ingestBody = (await ingestRes.json()) as { transaction: { id: number } };

      await Promise.all(pendingPromises);

      const adminEvents = parseWsEvents<{
        type: string;
        transaction?: { id: number; webhook_status: string };
      }>(adminSocket.sent);
      const updated = adminEvents.find(
        (e) => e.type === 'transaction.updated' && e.transaction?.id === ingestBody.transaction.id,
      );
      expect(updated).toBeDefined();
      expect(updated?.transaction?.webhook_status).toBe('pending');

      const detailRes = await worker.fetch(
        new Request(`https://pay.example.com/api/transactions/${ingestBody.transaction.id}`, {
          headers: { Cookie: sessionCookie },
        }),
        rtEnv,
      );
      const detail = (await detailRes.json()) as {
        data: {
          webhook_status: string;
          deliveries: Array<{ webhook_name: string; status: string; error_code: string | null; attempt_number: number }>;
        };
      };
      expect(detail.data.webhook_status).toBe('pending');
      expect(detail.data.deliveries.find((d) => d.webhook_name === 'Healthy Rule')?.status).toBe('success');
      const crashing = detail.data.deliveries.find((d) => d.webhook_name === 'Crashing Rule');
      expect(crashing?.status).toBe('pending');
      expect(crashing?.error_code).toBe('NETWORK_ERROR');
      expect(crashing?.attempt_number).toBe(1);
    } finally {
      hubHarness.restoreWsPairShim();
    }
  });

  it('Test 8: MCP retry_transaction respects active 30s lease, attempt_number>=1 retries immediately, and expired lease recovers', async () => {
    const hubHarness = createHubWithSqliteAndAlarm(env);
    const rtEnv = hubHarness.asStubEnv();
    const getLastServer = hubHarness.installWsPairShim();
    let releaseGate: (() => void) | undefined;

    try {
      const settingsGet = await worker.fetch(
        new Request('https://pay.example.com/api/settings', {
          headers: { Cookie: sessionCookie },
        }),
        rtEnv,
      );
      const mcpKey = String(((await settingsGet.json()) as { data: { mcp_api_key: string } }).data.mcp_api_key);

      await worker.fetch(
        new Request('https://pay.example.com/api/webhooks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
          body: JSON.stringify({
            name: 'Lease Edge Hook',
            url: 'https://lease-edge.example.com/hook',
            payload_format: 'sepay',
            auth_type: 'none',
            filter_type: 'credit',
          }),
        }),
        rtEnv,
      );

      await worker.fetch(
        new Request('https://pay.example.com/api/realtime/ws', {
          headers: {
            Upgrade: 'websocket',
            Cookie: sessionCookie,
            Origin: 'https://pay.example.com',
          },
        }),
        rtEnv,
      );
      const adminSocket = getLastServer()!;

      let calls = 0;
      let mode: 'hold_502' | 'pass_200' = 'hold_502';
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      releaseGate = openGate;

      const origFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (targetUrl === 'https://lease-edge.example.com/hook') {
          calls += 1;
          if (mode === 'hold_502') {
            signalStarted();
            await gate;
            return new Response('Bad Gateway', { status: 502 });
          }
          return new Response(JSON.stringify({ success: true }), { status: 200 });
        }
        return origFetch(input, init);
      });

      const pendingPromises: Promise<unknown>[] = [];
      const mockCtx = {
        waitUntil(p: Promise<unknown>) {
          pendingPromises.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext;

      const ingestRes = await worker.fetch(
        new Request('https://pay.example.com/api/ingest/webhook', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Api-Key': 'pp_live_test_ingest_key',
          },
          body: JSON.stringify({
            id: 'LEASE_MCP_1',
            gateway: 'TPBank',
            accountNumber: '69238686888',
            transferType: 'in',
            transferAmount: 290000,
            content: 'DH8008 lease and mcp retry',
          }),
        }),
        rtEnv,
        mockCtx,
      );
      const ingestBody = (await ingestRes.json()) as { transaction: { id: number } };

      // 1. In-flight within 30s lease: MCP retry_transaction must NOT duplicate Attempt 1
      await started;
      expect(calls).toBe(1);
      const mcpInFlightRes = await worker.fetch(
        new Request('https://pay.example.com/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${mcpKey}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'manage_webhook',
              arguments: { action: 'retry_transaction', transaction_id: ingestBody.transaction.id },
            },
          }),
        }),
        rtEnv,
      );
      expect(mcpInFlightRes.status).toBe(200);
      expect(calls).toBe(1);

      // 2. Release Attempt 1 -> fails with 502 (attempt_number = 1, next_attempt_at ~5s in future)
      openGate();
      await Promise.all(pendingPromises);
      expect(calls).toBe(1);

      const failedRow = await rtEnv.DB
        .prepare('SELECT id, attempt_number, next_attempt_at FROM webhook_deliveries WHERE transaction_id = ?')
        .bind(ingestBody.transaction.id)
        .first<{ id: number; attempt_number: number; next_attempt_at: string }>();
      expect(failedRow?.attempt_number).toBe(1);
      expect(failedRow!.next_attempt_at > new Date().toISOString()).toBe(true);

      // 3. Manual POST /api/deliveries/:id/retry immediately executes when attempt_number >= 1 even before 5s backoff
      mode = 'pass_200';
      const eventsBeforeDelivRetry = adminSocket.sent.length;
      const delivRetryRes = await worker.fetch(
        new Request(`https://pay.example.com/api/deliveries/${failedRow!.id}/retry`, {
          method: 'POST',
          headers: { Cookie: sessionCookie },
        }),
        rtEnv,
      );
      expect(delivRetryRes.status).toBe(200);
      expect(calls).toBe(2);
      const delivRetryJson = (await delivRetryRes.json()) as { data: { status: string; attempt_number: number } };
      expect(delivRetryJson.data.status).toBe('success');
      expect(delivRetryJson.data.attempt_number).toBe(1);

      const postDelivRetryWs = parseWsEvents<{
        type: string;
        transaction?: { id: number; webhook_status: string };
      }>(adminSocket.sent.slice(eventsBeforeDelivRetry));
      expect(
        postDelivRetryWs.some(
          (e) => e.type === 'transaction.updated' && e.transaction?.id === ingestBody.transaction.id && e.transaction.webhook_status === 'success',
        ),
      ).toBe(true);

      // 4. Expired 30s lease on crashed Attempt 0 (status='pending', attempt_number=0, next_attempt_at <= nowIso) recovers via MCP retry_transaction
      await rtEnv.DB
        .prepare(
          "UPDATE webhook_deliveries SET status = 'pending', attempt_number = 0, response_code = NULL, next_attempt_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
        )
        .bind(failedRow!.id)
        .run();
      await rtEnv.DB
        .prepare("UPDATE transactions SET webhook_status = 'pending' WHERE id = ?")
        .bind(ingestBody.transaction.id)
        .run();

      const mcpRecoverRes = await worker.fetch(
        new Request('https://pay.example.com/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${mcpKey}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'manage_webhook',
              arguments: { action: 'retry_transaction', transaction_id: ingestBody.transaction.id },
            },
          }),
        }),
        rtEnv,
      );
      expect(mcpRecoverRes.status).toBe(200);
      expect(calls).toBe(3);

      const recoveredRow = await rtEnv.DB
        .prepare('SELECT status, attempt_number FROM webhook_deliveries WHERE id = ?')
        .bind(failedRow!.id)
        .first<{ status: string; attempt_number: number }>();
      expect(recoveredRow?.status).toBe('success');
      expect(recoveredRow?.attempt_number).toBe(1);
    } finally {
      releaseGate?.();
      hubHarness.restoreWsPairShim();
    }
  });

  it('Test 9: UI views (TransactionsView, WebhooksView, InboundView, MailboxView, TransactionDetailDrawer) and StatusBadge edge states render cleanly without stale retry wording', () => {
    const txViewHtml = renderToStaticMarkup(
      React.createElement(TransactionsView, { onInspectTransaction: () => {}, refreshTrigger: 0 }),
    );
    expect(txViewHtml).toContain('Lịch sử giao dịch');
    expect(txViewHtml).not.toContain('Đang chờ gửi lại');

    const whViewHtml = renderToStaticMarkup(React.createElement(WebhooksView, { refreshTrigger: 0 }));
    expect(whViewHtml).not.toContain('Đang chờ thử lại');
    expect(whViewHtml).not.toContain('Đang gửi lại');

    const inboundViewHtml = renderToStaticMarkup(
      React.createElement(InboundView, { onTransactionCreated: () => {} }),
    );
    expect(inboundViewHtml).not.toContain('Đang gửi lại');

    const mailboxViewHtml = renderToStaticMarkup(
      React.createElement(MailboxView, {
        selectedId: null,
        onSelectMail: () => {},
        onInspectTransaction: () => {},
        onNavigate: () => {},
      }),
    );
    expect(mailboxViewHtml).not.toContain('Đang gửi lại');

    const drawerHtml = renderToStaticMarkup(
      React.createElement(TransactionDetailDrawer, {
        transactionId: null,
        refreshTrigger: 0,
        onClose: () => {},
        onChanged: () => {},
      }),
    );
    expect(drawerHtml).toContain('Chi tiết giao dịch');

    // Verify StatusBadge edge cases for Attempt 0, Attempt 1+, dead, and domain-specific pending labels
    expect(renderToStaticMarkup(React.createElement(StatusBadge, { status: 'pending', attemptNumber: 0 }))).toContain(
      'Đang gửi...',
    );
    expect(renderToStaticMarkup(React.createElement(StatusBadge, { status: 'pending', attemptNumber: 1 }))).toContain(
      'Đang chờ gửi lại',
    );
    expect(renderToStaticMarkup(React.createElement(StatusBadge, { status: 'dead' }))).toContain('Gửi lỗi');
    expect(
      renderToStaticMarkup(React.createElement(StatusBadge, { status: 'pending', pendingLabel: 'Đang xử lý' })),
    ).toContain('Đang xử lý');
  });
});
