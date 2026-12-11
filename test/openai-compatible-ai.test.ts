import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/worker/env';
import worker from '../src/worker/index';
import { callOpenAiCompatibleChat, fetchOpenAiCompatibleModels, resolveOpenAiEndpoints } from '../src/worker/openai-compat';
import { classifyWithWorkersAi, shouldInvokeAiFallback } from '../src/worker/ai-classifier';
import { parseBankNotification } from '../src/worker/parser';
import { createMemoryD1 } from './helpers/d1-sqlite';

async function loginAndGetCookie(env: Env): Promise<string> {
  const res = await worker.fetch(
    new Request('https://pay.example.com/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env,
  );
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/pp_session=([^;]+)/);
  if (!match) throw new Error('Missing pp_session cookie');
  return `pp_session=${decodeURIComponent(match[1])}`;
}

function makeMinimalPngDataUrl(): string {
  const minPng = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  ]);
  let pngBin = '';
  for (let i = 0; i < minPng.length; i += 1) {
    pngBin += String.fromCharCode(minPng[i]);
  }
  return `data:image/png;base64,${btoa(pngBin)}`;
}

describe('AI amount extraction', () => {
  const fallback = parseBankNotification({ sender: 'Fixture', text: 'Unknown' });

  it.each(['500k', '1,5tr', '1.5TR', '2 triệu'])('recognizes the currency cue in %s', (text) => {
    expect(shouldInvokeAiFallback(fallback, '', text)).toBe(true);
  });

  it.each([
    ['500k', 500_000],
    ['1,5tr', 1_500_000],
    [' 1.5 TR ', 1_500_000],
    ['2 triệu', 2_000_000],
    ['2,5 nghìn', 2_500],
    ['125000', 125_000],
    [125000, 125_000],
    ['-500k', 0],
    ['1,5trabc', 0],
    ['0tr', 0],
    ['9999999999999k', 0],
  ] as const)('normalizes %s to %i VND', async (amount, expected) => {
    const ai = {
      async run() {
        return { response: JSON.stringify({ is_transaction: true, transaction_type: 'credit', amount }) };
      },
    } as unknown as Ai;
    const { result, usedAi } = await classifyWithWorkersAi({
      ai, sender: 'Fixture', subject: '', text: 'Thông báo giao dịch', fallback,
    });
    expect(usedAi).toBe(true);
    expect(result.is_transaction).toBe(expected > 0);
    expect(result.amount).toBe(expected);
  });
});

describe('OpenAI-Compatible Custom AI Provider (Text, Vision, Failover & Security)', () => {
  let env: Env;
  let sessionCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'openai-compat-admin-2026',
      SESSION_SECRET: 'openai-compat-session-2026',
      INGEST_SECRET: 'pp_live_openai_ingest_key',
      APP_TITLE: 'Pay Personal AI Test',
    };
    sessionCookie = await loginAndGetCookie(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([301, 302, 303, 307, 308])('rejects HTTP %i for both chat and model discovery', async (status) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(null, { status, headers: { Location: 'https://redirect.example/v1' } }),
    );
    const baseUrl = 'https://api.example.com/v1';
    const message = `chuyển hướng HTTP ${status}`;
    await expect(callOpenAiCompatibleChat({ baseUrl, model: 'fixture', messages: [] })).rejects.toThrow(message);
    await expect(fetchOpenAiCompatibleModels({ baseUrl })).rejects.toThrow(message);
    expect(fetchSpy.mock.calls.map(([url, init]) => [url, init?.redirect])).toEqual([
      [`${baseUrl}/chat/completions`, 'manual'],
      [`${baseUrl}/models`, 'manual'],
    ]);
  });

  it('normalizes OpenAI-compatible Base URLs cleanly and rejects SSRF / non-HTTPS / embedded credentials', () => {
    expect(resolveOpenAiEndpoints('https://api.openai.com').chatCompletionsUrl).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(resolveOpenAiEndpoints('https://api.openai.com/v1/').chatCompletionsUrl).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(
      resolveOpenAiEndpoints('https://generativelanguage.googleapis.com/v1beta/openai').chatCompletionsUrl,
    ).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(resolveOpenAiEndpoints('https://openrouter.ai/api/v1').modelsUrl).toBe(
      'https://openrouter.ai/api/v1/models',
    );
    expect(
      resolveOpenAiEndpoints('https://gateway.ai.cloudflare.com/v1/acct1/gw1/openai').chatCompletionsUrl,
    ).toBe('https://gateway.ai.cloudflare.com/v1/acct1/gw1/openai/chat/completions');
    expect(
      resolveOpenAiEndpoints('https://proxy.myshop.vn/v1/chat/completions').modelsUrl,
    ).toBe('https://proxy.myshop.vn/v1/models');

    // SSRF & unsafe URLs must throw when allowLocal = false
    expect(() => resolveOpenAiEndpoints('http://api.openai.com/v1')).toThrow();
    expect(() => resolveOpenAiEndpoints('https://127.0.0.1/v1')).toThrow();
    expect(() => resolveOpenAiEndpoints('https://169.254.169.254/v1')).toThrow();
    expect(() => resolveOpenAiEndpoints('https://[::1]/v1')).toThrow();
    expect(() => resolveOpenAiEndpoints('https://user:pass@api.openai.com/v1')).toThrow();
  });

  it('classifies ambiguous webhooks via custom OpenAI-compatible API without Workers AI binding, stripping <think> tags and handling response_format 400 fallback', async () => {
    const updateRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          ai_fallback_enabled: true,
          ai_provider: 'openai_compatible',
          ai_custom_base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
          ai_custom_api_key: 'AIzaSyTestSecretKey123456',
          ai_custom_text_model: 'gemini-2.5-flash',
          ai_workers_fallback: true,
        }),
      }),
      env,
    );
    expect(updateRes.status).toBe(200);
    const updateJson = (await updateRes.json()) as {
      data: { ai_provider: string; ai_custom_api_key: string; ai_custom_has_key: boolean };
    };
    expect(updateJson.data.ai_provider).toBe('openai_compatible');
    expect(updateJson.data.ai_custom_has_key).toBe(true);
    expect(updateJson.data.ai_custom_api_key).toContain('••••');
    expect(updateJson.data.ai_custom_api_key).not.toBe('AIzaSyTestSecretKey123456');

    const origFetch = globalThis.fetch;
    let callIdx = 0;
    const seenAuthHeaders: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions') {
        callIdx += 1;
        expect(init?.redirect).toBe('manual');
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get('Authorization') || '');
        const body = JSON.parse(String(init?.body || '{}')) as {
          model?: string;
          response_format?: unknown;
        };

        // Simulate upstream rejecting response_format with 400 on call 1 -> automatic retry without response_format
        if (callIdx === 1) {
          expect(body.response_format).toEqual({ type: 'json_object' });
          return new Response(JSON.stringify({ error: { message: 'response_format unsupported' } }), { status: 400 });
        }
        if (callIdx === 2) {
          expect(body.response_format).toBeUndefined();
          return new Response(
            JSON.stringify({
              model: 'gemini-2.5-flash',
              choices: [
                {
                  message: {
                    content:
                      '<think>Kiểm tra ngữ cảnh ví đối tác</think>\n```json\n{"is_transaction":true,"transaction_type":"credit","amount":185000,"bank_code":"MOMO","bank_name":"MoMo","order_id":"DH2026","description":"Khach chuyen don DH2026","reason":"Ví báo hoàn tất thu hộ"}\n```',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        // Call 3: reject ambiguous non-transaction alert
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    is_transaction: false,
                    transaction_type: 'credit',
                    amount: 0,
                    reason: 'Tin nhắc xác thực hạn mức, chưa có tiền vào',
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return origFetch(input, init);
    });

    // Note: env.AI is UNDEFINED here — purely powered by custom OpenAI-compatible API
    const rescueRes = await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_openai_ingest_key' },
        body: JSON.stringify({
          sender: 'ShopeePay',
          message: 'Ví đối tác báo hoàn tất thu hộ 185k cho đơn DH2026',
        }),
      }),
      env,
    );
    expect(rescueRes.status).toBe(200);
    const rescueJson = (await rescueRes.json()) as {
      status: string;
      transaction: { amount: number; order_id: string; bank_code: string };
    };
    expect(rescueJson.status).toBe('processed');
    expect(rescueJson.transaction.amount).toBe(185000);
    expect(rescueJson.transaction.order_id).toBe('DH2026');
    expect(seenAuthHeaders[0]).toBe('Bearer AIzaSyTestSecretKey123456');

    const skipRes = await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_openai_ingest_key' },
        body: JSON.stringify({
          sender: 'WalletX',
          message: 'Ví thông báo hạn mức chi tiêu 300.000đ đang chờ xác thực OTP',
        }),
      }),
      env,
    );
    expect(skipRes.status).toBe(200);
    const skipJson = (await skipRes.json()) as { status: string; processed_count: number };
    expect(skipJson.status).toBe('skipped');
    expect(skipJson.processed_count).toBe(0);
    expect(callIdx).toBe(3);
  });

  it('falls back to Cloudflare Workers AI on 429 when ai_workers_fallback=true and skips fallback when false', async () => {
    const aiRunMock = vi.fn().mockResolvedValueOnce({
      response: JSON.stringify({
        is_transaction: true,
        transaction_type: 'credit',
        amount: 99000,
        bank_code: 'MOMO',
        bank_name: 'MoMo',
        order_id: 'DH9911',
        reason: 'Fallback Workers AI xác nhận giao dịch',
      }),
    });
    const aiEnv: Env = {
      ...env,
      AI: { run: aiRunMock } as unknown as Ai,
    };

    await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          ai_provider: 'openai_compatible',
          ai_custom_base_url: 'https://api.openai.com/v1',
          ai_custom_api_key: 'sk-proj-failover-12345678',
          ai_custom_text_model: 'gpt-4o-mini',
          ai_workers_fallback: true,
        }),
      }),
      aiEnv,
    );

    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.openai.com/v1/chat/completions') {
        return new Response(JSON.stringify({ error: { message: 'rate limit exceeded' } }), { status: 429 });
      }
      return origFetch(input, init);
    });

    // 1. With ai_workers_fallback: true -> rescues via env.AI
    const fallbackRes = await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_openai_ingest_key' },
        body: JSON.stringify({
          sender: 'ShopeePay',
          message: 'Ví báo hoàn tất thu hộ 99k cho đơn DH9911',
        }),
      }),
      aiEnv,
    );
    const fallbackJson = (await fallbackRes.json()) as {
      status: string;
      transaction: { amount: number; order_id: string };
    };
    expect(fallbackJson.status).toBe('processed');
    expect(fallbackJson.transaction.amount).toBe(99000);
    expect(fallbackJson.transaction.order_id).toBe('DH9911');
    expect(aiRunMock).toHaveBeenCalledTimes(1);

    // 2. Disable ai_workers_fallback -> must NOT call env.AI on custom API failure
    await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ ai_workers_fallback: false }),
      }),
      aiEnv,
    );

    const noFallbackRes = await worker.fetch(
      new Request('https://pay.example.com/api/ingest/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'pp_live_openai_ingest_key' },
        body: JSON.stringify({
          sender: 'ShopeePay',
          message: 'Ví báo hoàn tất thu hộ 77k cho đơn DH7722',
        }),
      }),
      aiEnv,
    );
    const noFallbackJson = (await noFallbackRes.json()) as { status: string };
    expect(noFallbackJson.status).toBe('skipped');
    expect(aiRunMock).toHaveBeenCalledTimes(1);
  });

  it('powers Vision receipt verification and menu scanning via custom OpenAI-compatible API and falls back to Workers AI Vision on error', async () => {
    await worker.fetch(
      new Request('https://pay.example.com/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          bank_code: 'TPB',
          account_number: '69238686888',
          account_holder: 'PHAM THANH NAM',
          default_prefix: 'DH',
          is_default: true,
        }),
      }),
      env,
    );

    await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          ai_provider: 'openai_compatible',
          ai_custom_base_url: 'https://api.openai.com/v1',
          ai_custom_api_key: 'sk-vision-key-999999',
          ai_custom_text_model: 'gpt-4o-mini',
          ai_custom_vision_model: 'gpt-4.1-mini',
          ai_workers_fallback: true,
        }),
      }),
      env,
    );

    const origFetch = globalThis.fetch;
    let visionMode: 'ok' | 'fail' = 'ok';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.openai.com/v1/chat/completions') {
        const body = JSON.parse(String(init?.body || '{}')) as { model?: string; messages?: Array<{ content?: unknown }> };
        expect(body.model).toBe('gpt-4.1-mini');
        if (visionMode === 'fail') {
          return new Response(JSON.stringify({ error: { message: 'model overloaded' } }), { status: 503 });
        }
        const userText = JSON.stringify(body.messages?.[1]?.content || '');
        if (userText.includes('menu')) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      items: [{ name: 'Cà phê sữa', price: 29000, category: 'Đồ uống' }],
                    }),
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    amount: 150000,
                    bank_code: 'TPB',
                    recipient_account: '69238686888',
                    transfer_content: 'DH5555 thanh toan',
                    reference_code: 'FT5555',
                    transfer_time: '2026-12-05 11:00:00',
                    confidence: 0.94,
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return origFetch(input, init);
    });

    const pngDataUrl = makeMinimalPngDataUrl();

    // 1. Receipt check via custom OpenAI-compatible Vision model without env.AI
    const receiptRes = await worker.fetch(
      new Request('https://pay.example.com/api/vision/verify-receipt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          image_data_url: pngDataUrl,
          expected_order_code: 'DH5555',
          expected_amount: 150000,
        }),
      }),
      env,
    );
    expect(receiptRes.status).toBe(200);
    const receiptJson = (await receiptRes.json()) as {
      data: { model_used: string; verdict: string; auto_credited: boolean };
    };
    expect(receiptJson.data.model_used).toBe('gpt-4.1-mini');
    expect(receiptJson.data.auto_credited).toBe(false);
    expect(receiptJson.data.verdict).toBe('pending_unverified');

    // 2. Menu scan via custom OpenAI-compatible Vision model without env.AI
    const menuRes = await worker.fetch(
      new Request('https://pay.example.com/api/vision/scan-menu', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ image_data_url: pngDataUrl }),
      }),
      env,
    );
    expect(menuRes.status).toBe(200);
    const menuJson = (await menuRes.json()) as {
      data: { model_used: string; items: Array<{ name: string; price: number }> };
    };
    expect(menuJson.data.model_used).toBe('gpt-4.1-mini');
    expect(menuJson.data.items).toEqual([{ name: 'Cà phê sữa', price: 29000, category: 'Đồ uống' }]);

    // 3. Failover to Cloudflare Workers AI Vision when custom API fails with 503
    visionMode = 'fail';
    const aiVisionMock = vi.fn().mockResolvedValue({
      response: JSON.stringify({
        items: [{ name: 'Trà đào', price: 35000, category: 'Trà' }],
      }),
    });
    const fallbackEnv: Env = { ...env, AI: { run: aiVisionMock } as unknown as Ai };
    const fallbackMenuRes = await worker.fetch(
      new Request('https://pay.example.com/api/vision/scan-menu', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ image_data_url: pngDataUrl }),
      }),
      fallbackEnv,
    );
    expect(fallbackMenuRes.status).toBe(200);
    const fallbackMenuJson = (await fallbackMenuRes.json()) as {
      data: { items: Array<{ name: string; price: number }>; model_used: string };
    };
    expect(fallbackMenuJson.data.items[0].name).toBe('Trà đào');
    expect(fallbackMenuJson.data.model_used).toContain('@cf/');
    expect(aiVisionMock).toHaveBeenCalledTimes(1);
  });

  it('protects stored API key from masking overwrite and cross-origin exfiltration, and supports /api/settings/ai-models & draft_ai test-ai', async () => {
    const saveRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          ai_provider: 'openai_compatible',
          ai_custom_base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
          ai_custom_api_key: 'AIzaSyRealSecret987654',
          ai_custom_text_model: 'gemini-2.5-flash',
        }),
      }),
      env,
    );
    expect(saveRes.status).toBe(200);
    const saveJson = (await saveRes.json()) as {
      data: { ai_custom_api_key: string; ai_custom_has_key: boolean; mcp_api_key: string };
    };
    expect(saveJson.data.ai_custom_has_key).toBe(true);
    expect(saveJson.data.ai_custom_api_key).toBe('AIz••••••••7654');

    // GET /api/settings returns masked key
    const getRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', { headers: { Cookie: sessionCookie } }),
      env,
    );
    const getJson = (await getRes.json()) as { data: { ai_custom_api_key: string } };
    expect(getJson.data.ai_custom_api_key).toBe('AIz••••••••7654');

    // MCP get_shop_settings must NEVER expose ai_custom_api_key
    const mcpRes = await worker.fetch(
      new Request('https://pay.example.com/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${saveJson.data.mcp_api_key}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'get_shop_settings', arguments: {} },
        }),
      }),
      env,
    );
    expect(mcpRes.status).toBe(200);
    const mcpText = await mcpRes.text();
    expect(mcpText).not.toContain('AIzaSyRealSecret987654');
    expect(mcpText).toContain('has_ai_custom_api_key');

    // Saving another setting while passing masked placeholder preserves real key
    const resSaveShop = await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          shop_name: 'Quán Cà Phê Test',
          ai_custom_base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
          ai_custom_api_key: 'AIz••••••••7654',
          ai_custom_text_model: 'gemini-2.5-flash',
        }),
      }),
      env,
    );
    expect(resSaveShop.status).toBe(200);

    // Anti-exfiltration: switching ai_custom_base_url to a different origin WITHOUT providing a new key must be rejected (400)
    const exfilSaveRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          ai_provider: 'openai_compatible',
          ai_custom_base_url: 'https://attacker.example/v1',
          ai_custom_api_key: 'AIz••••••••7654',
          ai_custom_text_model: 'gpt-4o-mini',
        }),
      }),
      env,
    );
    expect(exfilSaveRes.status).toBe(400);

    const exfilModelsRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings/ai-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          base_url: 'https://attacker.example/v1',
          api_key: 'AIz••••••••7654',
        }),
      }),
      env,
    );
    expect(exfilModelsRes.status).toBe(400);

    const exfilTestRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings/test-ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          text: 'Test tin nhan',
          draft_ai: {
            ai_provider: 'openai_compatible',
            ai_custom_base_url: 'https://attacker.example/v1',
            ai_custom_api_key: 'AIz••••••••7654',
            ai_custom_text_model: 'gpt-4o-mini',
          },
        }),
      }),
      env,
    );
    expect(exfilTestRes.status).toBe(400);

    // Valid same-origin /api/settings/ai-models and /api/settings/test-ai with draft_ai succeed and use stored real key
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const auth = new Headers(init?.headers).get('Authorization');
      if (url === 'https://generativelanguage.googleapis.com/v1beta/openai/models') {
        expect(auth).toBe('Bearer AIzaSyRealSecret987654');
        return new Response(
          JSON.stringify({
            data: [{ id: 'models/gemini-2.5-flash' }, { id: 'models/gemini-2.5-pro' }],
          }),
          { status: 200 },
        );
      }
      if (url === 'https://openrouter.ai/api/v1/chat/completions') {
        expect(auth).toBe('Bearer sk-or-draft-key-555');
        return new Response(
          JSON.stringify({
            model: 'google/gemini-2.5-flash',
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    is_transaction: false,
                    transaction_type: 'credit',
                    amount: 0,
                    reason: 'Quảng cáo hoàn tiền 10% thẻ Visa Debit',
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return origFetch(input, init);
    });

    const modelsRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings/ai-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
          api_key: 'AIz••••••••7654',
        }),
      }),
      env,
    );
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: { models: string[] } };
    expect(modelsJson.data.models).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);

    const draftTestRes = await worker.fetch(
      new Request('https://pay.example.com/api/settings/test-ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({
          sender: 'TPBank',
          text: 'HOÀN 10% Xài thẻ TPBank Visa Debit - TỐI ĐA 130.000đ/ tháng!',
          draft_ai: {
            ai_provider: 'openai_compatible',
            ai_custom_base_url: 'https://openrouter.ai/api/v1',
            ai_custom_api_key: 'sk-or-draft-key-555',
            ai_custom_text_model: 'google/gemini-2.5-flash',
          },
        }),
      }),
      env,
    );
    expect(draftTestRes.status).toBe(200);
    const draftJson = (await draftTestRes.json()) as {
      data: {
        ok: boolean;
        provider: string;
        model: string;
        used_ai: boolean;
        parsed: { is_transaction: boolean };
      };
    };
    expect(draftJson.data.ok).toBe(true);
    expect(draftJson.data.used_ai).toBe(true);
    expect(draftJson.data.provider).toBe('openai_compatible');
    expect(draftJson.data.model).toBe('google/gemini-2.5-flash');
    expect(draftJson.data.parsed.is_transaction).toBe(false);
  });
});
