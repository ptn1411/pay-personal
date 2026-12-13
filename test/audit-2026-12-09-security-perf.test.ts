import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_UNIVERSAL_PARSER_CONFIG,
  runUniversalParserEngine,
  sanitizeUniversalParserRuleInput,
} from '../src/shared/universal-parser';
import {
  invalidateBankAccountsCache,
  listBankAccounts,
} from '../src/worker/db';
import type { Env } from '../src/worker/env';
import worker from '../src/worker/index';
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

describe('Bank and parser cache parity', () => {
  let env: Env;
  let adminCookie: string;

  beforeEach(async () => {
    env = {
      DB: createMemoryD1(),
      ADMIN_PASSWORD: 'test-admin-password-2026',
      SESSION_SECRET: 'test-session-secret-2026',
      INGEST_SECRET: 'pp_live_test_ingest_key',
      ALLOW_LOCAL_WEBHOOKS: 'true',
      APP_TITLE: 'Pay Personal Audit',
    };
    adminCookie = await loginAdmin(env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Optimization: invalidates bank account cache on mutations and produces identical parser outputs on cache hits', async () => {
    const initial = await listBankAccounts(env.DB);
    expect(initial).toHaveLength(0);

    // Create via API -> invalidates cache immediately
    const postAcc = await worker.fetch(
      new Request('http://localhost/api/bank-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          bank_code: 'ACB',
          account_number: '10203040',
          account_holder: 'NGUYEN VAN CACHE',
          is_default: true,
        }),
      }),
      env,
    );
    expect(postAcc.status).toBe(201);

    const afterCreate = await listBankAccounts(env.DB);
    expect(afterCreate).toHaveLength(1);
    expect(afterCreate[0].account_number).toBe('10203040');

    // Manual SQL write while cache is warm returns cached value until invalidated
    await env.DB.prepare(
      "INSERT INTO bank_accounts (bank_code, bank_bin, bank_name, account_number, account_holder, default_prefix, is_default, created_at) VALUES ('VCB', '970436', 'Vietcombank', '999888777', 'TEST', 'DH', 0, ?)",
    )
      .bind(new Date().toISOString())
      .run();
    expect(await listBankAccounts(env.DB)).toHaveLength(1);
    invalidateBankAccountsCache(env.DB);
    expect(await listBankAccounts(env.DB)).toHaveLength(2);

    // Universal Parser regex/template cache returns deterministic output across repeated evaluations
    const tplRule = sanitizeUniversalParserRuleInput(
      {
        name: 'Cache Perf Rule',
        mode: 'template',
        template_pattern: 'PAY {amount} {currency} ID:{transactionId} ND:{description}',
        sources: ['sms', 'webhook'],
        include_keywords: ['PAY'],
        exclude_keywords: ['CANCELLED'],
        priority: 300,
      },
      null,
      'perf_owner',
    ).rule!;
    const cfg = { ...DEFAULT_UNIVERSAL_PARSER_CONFIG, rules: [tplRule], builtin_fallback_enabled: false };

    const first = runUniversalParserEngine({
      payload: 'PAY 420,000 VND ID:TX100 ND:DH555',
      source: 'sms',
      ownerId: 'perf_owner',
      config: cfg,
    });
    const second = runUniversalParserEngine({
      payload: 'PAY 420,000 VND ID:TX100 ND:DH555',
      source: 'sms',
      ownerId: 'perf_owner',
      config: cfg,
    });
    expect(first.matched).toBe(true);
    expect(first.normalized.amount).toBe(420000);
    expect(second.normalized).toEqual(first.normalized);
    expect(second.matched_rule).toEqual(first.matched_rule);
  });
});
