// Run after building the Rust worker: node scripts/test-mcp-parity.mjs /path/to/main
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import jsQR from 'jsqr';
import pngjs from 'pngjs';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rustRoot = dirname(dirname(fileURLToPath(import.meta.url)));
if (!process.argv[2]) throw new Error('Pass the TypeScript main checkout as the first argument.');
const mainRoot = resolve(process.argv[2]);
const require = createRequire(import.meta.url);
const { unstable_splitSqlQuery: splitSql } = require('wrangler');
const tooling = createRequire(require.resolve('wrangler'));
const { Miniflare, convertV4MiniflareOptions } = tooling('miniflare');
const { build } = tooling('esbuild');
const key = 'mcp_parity_local_fixture_123456789';
const order = 'DH7101';
const account = '123456789';
const receipt = {
  amount: 45000,
  bank_code: 'VCB',
  recipient_account: account,
  transfer_content: order,
  reference_code: 'FT7101',
  confidence: 0.95,
};
const message = 'ACB: TK(VND) 123456789 +80,000 VND. Noi dung: DH7103. Ref: FT7103';
const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const cases = [
  ['get_profile', {}],
  [
    'upsert_bank_account',
    { bank_code: 'VCB', account_number: account, account_holder: 'SHOP TEST', is_default: true },
  ],
  ['upsert_bank_account', { bank_code: 'ACB', account_number: '987654321', account_holder: 'QUAY HAI' }],
  ['set_default_bank_account', { id: 2 }],
  ['set_default_bank_account', { id: 1 }],
  ['list_bank_accounts', { include_supported_banks: true }],
  ['generate_vietqr', { amount: 45000, content: order, template: 'compact' }],
  ['create_payment_link', { title: 'Don thu', order_code: order, expected_amount: 45000 }],
  ['list_payment_links', {}],
  [
    'record_manual_transaction',
    { amount: 45000, bank_code: 'VCB', account_number: account, order_code: order, reference_code: 'FT7101' },
  ],
  ['check_order_payment', { order_code: order, expected_amount: 45000 }],
  ['check_order_payment', { order_code: 'DH_7101', expected_amount: 45000 }],
  ['get_transaction_detail', { id: 1 }],
  ['list_transactions', { bank_code: 'VCB' }],
  ['verify_transfer_receipt', { image_data_url: png, expected_amount: 45000, expected_order_code: order }],
  ['parse_bank_message', { text: message, source: 'iphone', ai_mode: 'off' }],
  [
    'ingest_notification',
    { text: message, source: 'iphone', external_event_id: 'fixture-notice', ai_mode: 'off' },
  ],
  ['list_inbound_events', {}],
  ['get_dashboard_summary', {}],
  ['update_shop_settings', { shop_name: 'Cua hang mau' }],
  ['configure_receipt_style', { accent_color: '#654321', receipt_footer: 'Cam on ban' }],
  ['configure_alerts_and_security', { strict_email_whitelist: true, telegram_enabled: false }],
  ['configure_catalog_api', { sample_json: [{ sku: 'CF01', name: 'Ca phe', price: 45000 }], save: true }],
  ['manage_product_catalog', { action: 'replace', items: [{ id: 'CF01', name: 'Ca phe', price: 45000 }] }],
  ['get_product_catalog', {}],
  [
    'manage_halftone_presets',
    { action: 'create_procedural', preset_id: 'ht_parity', name: 'Fixture', grid_w: 63 },
  ],
  ['manage_halftone_presets', { action: 'list' }],
  [
    'manage_webhook',
    { action: 'create', name: 'Fixture', url: 'https://fixture.example/notify', is_active: false },
  ],
  ['list_webhooks_and_deliveries', { include_deliveries: true }],
  ['manage_regex_rules', { action: 'set_builtin_fallback', builtin_fallback_enabled: true }],
  ['get_regex_and_ai_config', {}],
  ['manage_workers_ai', { action: 'configure', ai_fallback_enabled: false }],
  ['get_shop_settings', {}],
  ['create_payment_link', { title: 'Don huy', order_code: 'DH7102', expected_amount: 10000 }],
  ['cancel_payment_link', { order_code: 'DH7102' }],
  ['delete_payment_link', { order_code: 'DH7102' }],
  ['delete_bank_account', { id: 2 }],
];

async function runtime(rust, outboundUrls, alerts = [], telegram) {
  const modules = [];
  const wrapper = `
    import impl from './worker.js';
    let offset = 0;
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : ['2026-12-12T05:00:00.000Z'])); }
      static now() { return RealDate.parse('2026-12-12T05:00:00.000Z') + offset; }
    };
    export default { async fetch(request, env, ctx) {
      offset = Number(request.headers.get('x-fixture-offset') || 0);
      const bindings = { ...env, AI: { run: async (model, input) => {
        const prompt = input.messages.at(-1).content;
        const amount = typeof prompt === 'string' && prompt.match(/Fixture (500k|1,5tr)/)?.[1];
        const payload = amount ? { is_transaction: true, transaction_type: 'credit', amount } : ${JSON.stringify(receipt)};
        if (typeof prompt === 'string' && prompt.includes('XXXX6789')) {
          Object.assign(payload, {
            is_transaction: true, transaction_type: 'debit', amount: 1234000,
            description: 'LOTTE', order_id: 'XXXX6789',
          });
        }
        return { response: JSON.stringify(payload) };
      } } };
      if (new URL(request.url).pathname === '/fixture-cron') {
        const event = { cron: '*/5 * * * *', scheduledTime: Date.now() };
        await ${rust ? 'new impl(ctx, bindings).scheduled(event)' : 'impl.scheduled(event, bindings, ctx)'};
        return new Response('ok');
      }
      return ${rust ? 'new impl(ctx, bindings).fetch(request)' : 'impl.fetch(request, bindings, ctx)'};
    }};
  `;
  modules.push({ type: 'ESModule', path: 'entry.js', contents: wrapper });
  if (rust) {
    const dir = join(rustRoot, 'crates/pay-worker/build');
    const entry = await build({
      entryPoints: [join(rustRoot, 'src/worker/rust-entry.js')],
      platform: 'browser', format: 'esm', target: 'esnext', bundle: true, write: false,
      external: ['cloudflare:*', 'node:*', '*.wasm'],
    });
    modules.push(
      { type: 'ESModule', path: 'worker.js', contents: entry.outputFiles[0].text },
      { type: 'CompiledWasm', path: 'index_bg.wasm', contents: await readFile(join(dir, 'index_bg.wasm')) },
    );
  } else {
    const bundle = await build({
      entryPoints: [join(mainRoot, 'src/worker/index.ts')],
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      bundle: true,
      write: false,
      external: ['cloudflare:*', 'node:*'],
    });
    modules.push({ type: 'ESModule', path: 'worker.js', contents: bundle.outputFiles[0].text });
  }
  return new Miniflare(
    convertV4MiniflareOptions({
      modules,
      compatibilityDate: '2026-04-01',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: ['DB'],
      bindings: {
        APP_TITLE: 'Shop Test',
        ADMIN_PASSWORD: 'fixture-admin',
        INGEST_SECRET: 'fixture-ingest',
        SESSION_SECRET: 'fixture-session',
      },
      outboundService: async (request) => {
        outboundUrls.push(request.url);
        if (request.url.startsWith('https://api.telegram.org/')) {
          if (telegram.enabled) {
            const method = request.url.split('/').at(-1);
            if (method === 'sendPhoto' || method === 'sendDocument') {
              const form = await request.formData();
              const file = form.get(method === 'sendPhoto' ? 'photo' : 'document');
              telegram.calls.push({ method, caption: form.get('caption'), file: Buffer.from(await file.arrayBuffer()) });
              if (telegram.failPhoto) return Response.json({ ok: false }, { status: 400 });
            } else {
              const body = await request.json();
              if (method === 'setWebhook') telegram.secret = body.secret_token;
              telegram.calls.push({ method, ...body });
            }
            return Response.json({ ok: true, result: { message_id: telegram.calls.length, username: 'fixture_bot', url: 'https://parity.test/api/telegram/webhook' } });
          }
          alerts.push(await request.json());
          return Response.json({ ok: false }, { status: 503 });
        }
        if (request.url === 'https://ai.example.com/v1/chat/completions') {
          return Response.json({ error: { message: 'secret-key-1234 PRIVATE_TX' } }, { status: 429 });
        }
        if (request.url === 'https://ai.example.com/v1/models') {
          return new Response(null, { status: 307, headers: { Location: 'https://redirect.example/models' } });
        }
        return new Response('offline', { status: 503 });
      },
    }),
  );
}

async function checkMailbox(api, db) {
  const seed = async (id, channel, status, tx = null) => {
    const payload = channel === 'email'
      ? { kind: 'email', text: 'Fixture 500k', from: 'bank@example.com' }
      : { message: 'ACB: TK(VND) 123456789 +87,000 VND. Noi dung: DH7654. Ref: FT7654123' };
    await db.prepare(`INSERT INTO inbound_events(id,channel,external_event_id,status,received_at,
      sender,preview,payload_json,transaction_id) VALUES (?,?,?,?,?,'ACB',?,?,?)`)
      .bind(id, channel, 'mail-' + id, status, '2026-12-01', 'fixture_mail', JSON.stringify(payload), tx).run();
  };
  const post = (path, body, status) => api('inbound-events/' + path, 'POST', body, status);
  const read = async id => (await api('inbound-events/' + id)).data;
  await seed(701, 'email', 'processed', 999991);
  await seed(702, 'webhook', 'confirmed');
  await seed(703, 'email', 'rejected_spoof');
  const list = await api('inbound-events?box=spam&q=fixture_mail&channel=email&view=summary');
  assert.deepEqual(list.data.map(r => [r.id, r.status, r.payload_json]), [[703, 'rejected_spoof', null], [701, 'skipped', null]]);
  assert.equal((await api('inbound-events/701')).mail.text, 'Fixture 500k');
  assert.match((await api('inbound-events/702')).webhook_payload, /DH7654/);
  await post('702/mark-spam');
  await post('703/mark-spam', {}, 409);
  await post('bulk-delete', { all: true }, 400);
  const batch = await post('bulk-reparse', { ids: [701, 702, 703, 702] });
  assert.deepEqual([batch.total, batch.processed, batch.failed], [3, 2, 1]);
  const id = (await read(701)).transaction_id;
  assert.equal(await db.prepare('SELECT amount FROM transactions WHERE id=?').bind(id).first('amount'), 500000);
  const tx = (await read(702)).transaction_id;
  assert.equal((await post('702/reparse')).status, 'already_linked');
  await seed(704, 'email', 'duplicate', tx);
  await api('transactions/' + tx, 'DELETE');
  assert.equal((await read(702)).transaction_id, null);
  assert.equal((await read(704)).status, 'skipped');
  await api('transactions/bulk-delete', 'POST', { ids: [id] });
  assert.equal((await read(701)).transaction_id, null);
  const retry = await post('702/reparse');
  assert.equal(retry.status, 'processed');
  await seed(705, 'webhook', 'duplicate', retry.transaction.id);
  await api('inbound-events/705', 'DELETE');
  assert.equal((await read(702)).transaction_id, retry.transaction.id);
  const removed = await post('bulk-delete', { ids: [702], delete_transaction: true });
  assert.equal(removed.deleted_transactions, 1);
  assert.equal((await post('bulk-delete', { box: 'spam', channel: 'email', all: true, q: 'fixture_mail' })).deleted, 3);
  await api('inbound-events/701', 'GET', undefined, 404);
}

async function checkAdminFeatures(mf, db, rpc, alerts) {
  let offset = 0;
  const origin = 'https://parity.test';
  let cookie = '';
  async function api(path, method = 'GET', body, expected = 200) {
    const res = await mf.dispatchFetch(origin + '/api/' + path, {
      method,
      headers: { origin, cookie, 'x-fixture-offset': String(offset), 'content-type': 'application/json', 'x-api-key': 'fixture-ingest' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    await res.waitUntil?.();
    assert.equal(res.status, expected, path + ' ' + text.slice(0, 300));
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=86400', path);
    if (path === 'auth/login') cookie = res.headers.get('set-cookie').split(';')[0];
    if (path.includes('export.csv')) return text;
    return JSON.parse(text);
  }
  for (const scheme of ['https', 'http']) {
    const response = await mf.dispatchFetch(scheme + '://parity.test/api/known-accounts');
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('strict-transport-security'), scheme === 'https' ? 'max-age=86400' : null);
    await response.text();
  }
  await api('inbound-events/bulk-delete', 'POST', { all: true, box: 'inbox' }, 401);
  await api('transactions', 'POST', { amount: 1, transaction_type: 'credit' }, 401);
  await api('known-accounts', 'GET', undefined, 401);
  await api('transaction-tags', 'GET', undefined, 401);
  await api('debts', 'GET', undefined, 401);
  await api('auth/login', 'POST', { password: 'fixture-admin' });
  const notices = JSON.parse(await readFile(join(rustRoot, 'test/fixtures/bank-notices.json'), 'utf8'));
  assert.equal((await api('settings')).data.ai_model, '@cf/meta/llama-3.2-3b-instruct');
  const savedModel = '@cf/meta/llama-3.1-8b-instruct-fp8';
  await api('settings', 'PUT', { ai_fallback_enabled: true, ai_model: savedModel });
  assert.equal((await api('settings')).data.ai_model, savedModel);
  await checkMailbox(api, db);
  // Start a fresh simulated minute and stay below the 20 AI calls/minute limit as fixtures grow.
  let parserOffset = 61_000;
  async function parseNotice(args) {
    const result = await rpc('tools/call', { name: 'parse_bank_message', arguments: args }, parserOffset);
    parserOffset += 4_000;
    assert.ok(!result.isError, args.text + ' ' + result.content[0].text);
    return result;
  }
  for (const { expected, ...notice } of notices) {
    const result = await parseNotice({ ...notice, ai_mode: 'auto', source: 'iphone' });
    const { parsed, stages } = result.structuredContent;
    assert.equal(stages.workers_ai.invoked, false, notice.text);
    for (const [field, value] of Object.entries(expected)) {
      assert.equal(parsed[field], value, `${field}: ${notice.text}`);
    }
  }
  for (const text of ['VND1234000', 'ZaloPay 123000', 'Payment received 50000']) {
    const result = await parseNotice({ text, ai_mode: 'auto', source: 'iphone' });
    assert.equal(result.structuredContent.stages.workers_ai.invoked, true, text);
  }
  for (const orderId of [null, 'DH1024']) {
    const text = 'Thẻ XXXX6789 đã thực hiện giao dịch VND1,234,000 tại LOTTE' + (orderId ? ' |ND: ' + orderId : '');
    const result = await parseNotice({ sender: 'HSBC', text, ai_mode: 'force', source: 'iphone' });
    assert.equal(result.structuredContent.used_ai, true);
    assert.equal(result.structuredContent.parsed.order_id, orderId);
  }
  await api('settings', 'PUT', { ai_fallback_enabled: false });
  const path = 'bank-accounts';
  const first = await api(path + '/1', 'PUT', { aliases: 'Quỹ chung; quy-chung, Đi chợ' });
  assert.deepEqual(first.data[0].aliases, ['Quỹ chung', 'Đi chợ']);
  const second = { bank_code: 'VCB', account_number: '222226789', account_holder: 'TEST', aliases: ['di cho'], is_default: true };
  const conflict = await api(path, 'POST', second, 400);
  assert.match(conflict.error, /Bí danh đã được dùng/);
  assert.deepEqual(await api(path), first);
  const next = await api(path, 'POST', { ...second, aliases: ['Học phí'] }, 201);
  const id = next.data[0].id;
  await api(path + '/' + id, 'PUT', { aliases: ['quychung'] }, 400);
  await api(path + '/' + id, 'PUT', { aliases: '123456' }, 400);
  assert.deepEqual(await api(path), next);
  const other = await api(path, 'POST', { ...second, bank_code: 'ACB', aliases: 'Quy chung' }, 201);
  const otherId = other.data[0].id;
  const manual = await rpc('tools/call', {
    name: 'record_manual_transaction',
    arguments: { amount: 82345, account_number: 'Di cho', reference_code: 'ALIAS-MCP' },
  });
  assert.equal(manual.structuredContent.transaction.bank_code, 'VCB');
  assert.equal(manual.structuredContent.transaction.account_number, account);
  const cake = await api(path, 'POST', {
    bank_code: 'CAKE', account_number: '456700001', account_holder: 'CAKE TEST', aliases: 'Quy van hanh',
  }, 201);
  assert.ok(cake.data.some((a) => a.bank_code === 'CAKE'));
  const preview = await rpc('tools/call', {
    name: 'parse_bank_message',
    arguments: {
      sender: 'CAKE BANK',
      text: 'Số dư tài khoản Quỹ vận hành vừa tăng 50.000 đ. Nội dung: nhận tiền từ VPBank. Số dư hiện tại của tài khoản Quỹ vận hành là 2.000.000 đ',
      ai_mode: 'off',
    },
  });
  assert.equal(preview.structuredContent.parsed.bank_code, 'CAKE');
  assert.equal(preview.structuredContent.parsed.account_number, '456700001');
  assert.equal(preview.structuredContent.normalized.account, '456700001');
  let i = 0;
  for (const [bank, raw, expectedBank, expectedNumber] of [
    ['VCB', 'quy-chung', 'VCB', account],
    ['ACB', 'QuyChung', 'ACB', second.account_number],
    ['OTHER', 'quychung', 'OTHER', 'quychung'],
    ['OTHER', 'dicho', 'VCB', account],
    ['TPB', 'dicho', 'TPB', 'dicho'],
    ['ACB', 'dicho', 'ACB', 'dicho'],
    ['VCB', 'xxx6789', 'VCB', 'xxx6789'],
    ['VCB', '22***789', 'VCB', second.account_number],
  ]) {
    const { transaction: tx } = await api('ingest/webhook', 'POST', {
      bank_code: bank, account_number: raw, amount: 81000 + ++i, reference_code: 'ALIAS-' + i,
    });
    assert.equal(tx.bank_code, expectedBank, raw);
    assert.equal(tx.account_number, expectedNumber, raw);
    if (bank === 'OTHER' && expectedBank === 'VCB') assert.equal(tx.bank_name, first.data[0].bank_name);
  }
  await api('transactions/1', 'PUT', { bank_code: 'VCB', account_number: 'hoc phi' });
  assert.equal((await api('transactions/1')).data.account_number, second.account_number);
  const { data: dashboard } = await api('dashboard');
  assert.ok(dashboard.account_summaries.some((a) => a.bank_code === 'VCB' && a.account_number === 'xxx6789'));
  await api(path + '/' + otherId, 'DELETE');
  assert.equal((await db.prepare('SELECT count(*) AS n FROM bank_account_aliases WHERE account_id = ?').bind(otherId).first()).n, 0);
  await api(path + '/' + id, 'PUT', { aliases: '' });
  assert.deepEqual((await api(path)).data.find((a) => a.id === id).aliases, []);
  const accounts = (await api(path)).data;
  assert.equal((await api('settings')).data.ai_fallback_telegram_notify, false);
  await api('settings', 'PUT', {
    telegram_enabled: true, telegram_bot_token: '123456:testsecret_abcdefghijklmnop', telegram_chat_id: '-1234567, 42, -1234567',
    ai_provider: 'openai_compatible', ai_custom_base_url: 'https://ai.example.com/v1',
    ai_custom_api_key: 'secret-key-1234', ai_custom_text_model: 'custom<model>', ai_workers_fallback: true,
  });
  const sample = { text: 'Fixture 500k PRIVATE_TX' };
  await api('settings/test-ai', 'POST', sample);
  assert.equal(alerts.length, 0);
  await api('settings', 'PUT', { ai_fallback_telegram_notify: true });
  assert.equal((await api('settings')).data.ai_fallback_telegram_notify, true);
  const test = await api('settings/test-ai', 'POST', sample);
  assert.equal(test.data.parsed.amount, 500000);
  await api('parser/ai-generate', 'POST', { sample_text: sample.text });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].chat_id, '-1234567');
  assert.match(alerts[0].text, /Phân loại giao dịch/);
  assert.match(alerts[0].text, /custom&lt;model&gt;/);
  assert.match(alerts[0].text, /429/);
  assert.match(alerts[0].text, /Đang thử lại bằng Workers AI/);
  await api('settings', 'PUT', { ai_workers_fallback: false });
  offset = 60000;
  await api('parser/ai-generate', 'POST', { sample_text: sample.text });
  await api('settings/test-ai', 'POST', sample);
  assert.equal(alerts.length, 2);
  assert.match(alerts[1].text, /Sinh Regex/);
  assert.match(alerts[1].text, /Không thể dùng Workers AI/);
  assert.doesNotMatch(JSON.stringify(alerts), /secret-key|testsecret|PRIVATE_TX/);
  // End the simulated AI cooldown and use the same clock as the other ledger fixtures.
  offset = 0;
  const reports = await checkReportRules(api, db, rpc);
  return { accounts, alerts, reports };
}

async function checkManualLedger(api) {
  const known = async () => (await api('known-accounts')).data;
  const before = await known();
  const baseline = (await api('dashboard')).data.today_credit;
  const add = async body => (await api('transactions', 'POST', body, 201)).data;
  const credit = { transaction_type: 'credit', amount: 156789 };
  await api('transactions', 'POST', { ...credit, amount: -1 }, 400);
  const cash = await add(credit);
  assert.equal(cash.source, 'manual');
  assert.equal(cash.bank_code, 'CASH');
  assert.equal(cash.webhook_status, 'no_endpoint');
  const hidden = await add({ ...credit, bank_code: 'VCB', account_number: account, description: 'Chuyển nội bộ' });
  assert.equal(hidden.exclude_from_report, true);
  assert.equal((await api('dashboard')).data.today_credit, baseline + credit.amount);
  const debit = await add({ transaction_type: 'debit', amount: 777, bank_code: 'ACB',
    account_number: '00-011.123456', transaction_date: '2026-10-01T02:00+07:00', exclude_from_report: true });
  assert.equal(debit.transaction_date, '2026-09-30T19:00:00.000Z');
  assert.equal(debit.exclude_from_report, true);
  assert.equal((await api('transactions?source=manual')).data.some(tx => tx.id === debit.id), true);
  const extra = (await known()).filter(a => !before.some(b => b.id === a.id));
  assert.deepEqual(extra.map(a => [a.bank_code, a.account_number, a.is_saved]), [['ACB', '00011123456', false]]);
  for (const item of [debit, hidden, cash]) await api('transactions/' + item.id, 'DELETE');
  assert.deepEqual(await known(), before);
  assert.equal((await api('dashboard')).data.today_credit, baseline);
}

async function checkReportRules(api, db, rpc) {
  const tags = 'transaction-tags';
  const a = (await api(tags, 'POST', { name: '  Quỹ   nhà ', color: '#abcdef' }, 201)).data;
  const b = (await api(tags, 'POST', { name: 'Test' }, 201)).data;
  assert.equal((await api(tags, 'POST', { name: 'QUỸ NHÀ' }, 201)).data.id, a.id);
  await api(tags, 'POST', { name: ' ' }, 400);
  const rules = [{ keyword: 'chuyen noi bo, quy khac', bank_code: 'VCB', account_number: account, transaction_type: 'credit' }];
  const saved = (await api('settings', 'PUT', { report_exclude_rules: rules })).data.report_exclude_rules;
  assert.equal(saved[0].enabled, true);
  await checkManualLedger(api);
  const before = (await api('dashboard')).data;
  const record = await api('ingest/webhook', 'POST', {
    bank_code: 'VCB', account_number: account, amount: 894321, reference_code: 'TAG-HIDDEN', description: 'Chuyển Nội Bộ',
  });
  const id = record.transaction.id;
  const detail = 'transactions/' + id;
  assert.equal((await api(detail)).data.exclude_from_report, true, JSON.stringify(record.transaction));
  assert.equal((await api('dashboard')).data.today_credit, before.today_credit);
  const attached = await api(detail + '/tags', 'PUT', { tag_ids: [a.id, a.id, b.id] });
  assert.equal(attached.data.length, 2);
  await api(detail + '/tags', 'PUT', { tag_ids: [999999] }, 400);
  assert.equal((await api(detail)).data.tags.length, 2);
  const bulk = { ids: [1, id], tag_id: a.id };
  assert.equal((await api('transactions/bulk-tag', 'POST', bulk)).updated, 1);
  await api('transactions/bulk-tag', 'POST', { ...bulk, ids: [1], action: 'remove' });
  const filters = '?report_visibility=hidden&tag_id=' + a.id;
  const filtered = await api('transactions' + filters);
  assert.equal(filtered.total, 1);
  assert.equal(filtered.data[0].id, id);
  const list = await rpc('tools/call', { name: 'list_transactions', arguments: { tag_id: a.id, report_visibility: 'hidden' } });
  assert.equal(list.structuredContent.total, 1);
  const csv = await api('transactions/export.csv' + filters);
  assert.match(csv, /Quỹ nhà/);
  assert.doesNotMatch(await api('transactions/export.csv?report_visibility=visible'), /TAG-HIDDEN/);
  const links = await db.prepare('SELECT * FROM payment_links ORDER BY id').all();
  await api(detail, 'PUT', { exclude_from_report: false });
  await api('transactions/1', 'PUT', { exclude_from_report: true });
  assert.deepEqual((await db.prepare('SELECT * FROM payment_links ORDER BY id').all()).results, links.results);
  await api('transactions/1', 'PUT', { exclude_from_report: false });
  assert.equal((await api('dashboard')).data.today_credit, before.today_credit + 894321);
  const applied = await api('settings/report-exclude-apply', 'POST', {});
  assert.equal(applied.data.updated, 1);
  assert.equal((await api('settings/report-exclude-apply', 'POST', {})).data.updated, 0);
  assert.equal((await api('dashboard')).data.today_credit, before.today_credit);
  await api(tags + '/' + b.id, 'DELETE');
  assert.equal((await api(detail)).data.tags.length, 1);
  return { saved, filtered, csv, applied };
}

async function checkDebtApi(mf, db) {
  const origin = 'https://parity.test';
  let cookie = '';
  async function api(path, method = 'GET', body, expected = 200) {
    const res = await mf.dispatchFetch(origin + '/api/' + path, {
      method, headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, expected, method + ' ' + path + ' ' + text.slice(0, 220));
    if (path === 'auth/login') cookie = res.headers.get('set-cookie').split(';')[0];
    if (path.includes('export.csv')) {
      assert.match(res.headers.get('content-type'), /text\/csv/);
      return text;
    }
    return JSON.parse(text);
  }
  await api('auth/login', 'POST', { password: 'fixture-admin' });
  const input = {
    direction: 'lend', counterparty_name: 'Nguyễn Minh', principal_amount: 1500000,
    started_at: '2026-12-01', due_date: '2026-12-11', title: 'Khoản vay', create_transaction: true, request_id: 'orig1',
  };
  const debt = await api('debts', 'POST', input, 201);
  assert.equal(debt.is_overdue, true);
  await api('debts', 'POST', input, 400);
  const url = 'debts/' + debt.id;
  const tx = (await api('transactions/' + debt.linked_transaction_id)).data;
  assert.equal(tx.linked_debt.link_role, 'origin');
  assert.equal(tx.transaction_type, 'debit');
  await api('transactions/' + tx.id, 'PUT', { amount: tx.amount + 1 }, 400);
  await api(url, 'PATCH', { principal_amount: 2 }, 400);
  const due = await api(url, 'PATCH', { due_date: '2026-12-19' });
  assert.ok(due.is_due_soon);
  const payments = url + '/payments';
  const pay = { amount: 500000, request_id: 'retry1', create_transaction: true };
  const partial = await api(payments, 'POST', pay);
  assert.equal(partial.remaining_amount, 1000000);
  await api(payments, 'POST', pay, 400);
  await api(payments, 'POST', { amount: 1000001 }, 400);
  const paid = await api(payments, 'POST', { amount: 1000000, paid_at: '2026-12-12' });
  assert.equal(paid.status, 'settled');
  const undone = await api(payments + '/' + paid.payments[0].id, 'DELETE');
  assert.equal(undone.status, 'partial');
  const cancelled = await api(url, 'PATCH', { status: 'cancelled' });
  assert.equal(cancelled.status, 'cancelled');
  await api(payments, 'POST', { amount: 100 }, 400);
  await api(url, 'PATCH', { status: 'open' });
  const filtered = await api('debts?status=due_soon&q=Minh');
  assert.equal(filtered.items.length, 1);
  assert.equal(filtered.summary.net_balance, 1000000);
  const csv = await api('debts/export.csv?direction=lend');
  assert.match(csv, /Nguyễn Minh/);
  await api(url, 'DELETE');
  await api(url, 'GET', undefined, 404);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE source=?').bind('debt').first('n'), 0);
  const external = (await api('transactions/1')).data;
  const attached = await api('debts', 'POST', {
    direction: external.transaction_type === 'debit' ? 'lend' : 'borrow',
    title: 'Đã liên kết', principal_amount: external.amount, linked_transaction_id: 1, counterparty_name: 'Hà',
  }, 201);
  assert.equal((await api('transactions/1')).data.linked_debt.id, attached.id);
  // SQLite's deletion trigger uses the D1 wall clock, independent of the fixture's JS Date.
  assert.ok(Number.isFinite(Date.parse(undone.updated_at)));
  const { updated_at, ...undoState } = undone;
  return { debt, partial, paid, undoState, filtered, csv, attached };
}

async function checkBot(mf, db, tg) {
  tg.enabled = true;
  const origin = 'https://parity.test';
  let cookie = '';
  async function request(path, body, status = 200, secret = '') {
    const res = await mf.dispatchFetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { origin, cookie, 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      body: JSON.stringify(body),
    });
    const result = await res.text();
    await res.waitUntil?.();
    assert.equal(res.status, status, path + ' ' + result.slice(0, 250));
    if (path === 'auth/login') cookie = res.headers.get('set-cookie').split(';')[0];
    return JSON.parse(result);
  }
  await request('telegram/setup-webhook', {}, 401);
  await request('auth/login', { password: 'fixture-admin' });
  await request('telegram/setup-webhook', {}, 400);
  const setup = await request('telegram/setup-webhook', { allowed_users: '42,43' });
  assert.equal(setup.data.active, true);
  assert.match(tg.secret, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(await request('settings')).includes(tg.secret), false);
  assert.equal((await request('telegram/webhook-info')).data.active, true);
  const webhook = 'telegram/webhook';
  const update = (id, text, user = 42, chat = -1234567) => {
    const from = { id: user };
    const message = { chat: { id: chat, type: chat > 0 ? 'private' : 'supergroup' }, text, from };
    return text.startsWith('callback:') ? { update_id: id, callback_query: { message, from, id: 'cb'+id, data: text.slice(9) } }
      : { update_id: id, message };
  };
  const send = async (...args) => {
    await request(webhook, update(...args), 200, tg.secret);
    return tg.calls.at(-1);
  };
  const firstAlert = tg.calls.length;
  await request('settings/test-telegram', {});
  assert.deepEqual(tg.calls.slice(firstAlert).map(c => c.chat_id).sort(), ['-1234567', '42']);
  const n = tg.calls.length;
  await request(webhook, update(1, '/menu'), 403, 'wrong');
  await send(2, '/thang', 44);
  await send(3, '/menu', 42, -9876);
  await send(4, 'callback:rptchart:today:bar', 44);
  await send(5, '/menu@otherbot');
  assert.equal(tg.calls.length, n);
  const before = await db.prepare('SELECT count(*) AS n FROM transactions').first('n');
  const saved = await send(6, '/ghinhanh@fixture_bot +1,5tr nhận lương Quỹ chung');
  assert.match(saved.text, /Đã ghi/);
  await send(6, '/ghinhanh +1,5tr nhận lương Quỹ chung');
  const tx = await db.prepare('SELECT * FROM transactions ORDER BY id DESC LIMIT 1').first();
  assert.equal(tx.amount, 1500000);
  assert.equal(tx.account_number, account);
  assert.equal(tx.transaction_type, 'credit');
  assert.equal(await db.prepare('SELECT count(*) AS n FROM transactions').first('n'), before + 1);
  await send(7, 'callback:quick:0');
  const calls = tg.calls.length;
  await send(8, '185k không phải của tôi', 43);
  assert.equal(tg.calls.length, calls);
  assert.match((await send(9, '185k ăn tối hôm qua lúc 8h tối')).text, /Đã ghi/);
  assert.equal(await db.prepare('SELECT transaction_date FROM transactions ORDER BY id DESC LIMIT 1').first('transaction_date'), '2026-12-11T13:00:00.000Z');
  assert.match((await send(10, '/sua ' + tx.id + ' 500k | Lương')).text, /Đã sửa/);
  assert.match((await send(11, '/gd ' + tx.id)).text, /500\.000/);
  assert.match((await send(12, '/tim Lương')).text, /Lương/);
  const charts = [];
  for (const command of ['/homnay', '/thang', 'callback:rptchart:7d:pie_bank']) {
    const photo = await send(20 + charts.length, command);
    assert.equal(photo.method, 'sendPhoto', photo.text);
    const { width, height, data } = pngjs.PNG.sync.read(photo.file);
    assert.deepEqual([width, height], [640, 360]);
    charts.push({ caption: photo.caption, digest: createHash('sha256').update(data).digest('hex') });
  }
  assert.equal(new Set(charts.map(c => c.digest)).size, 3);
  tg.failPhoto = true;
  assert.equal((await send(25, '/homnay')).text, charts[0].caption);
  tg.failPhoto = false;
  assert.equal((await send(26, '/xuat all')).method, 'sendDocument');
  await db.prepare('UPDATE bank_accounts SET is_default = (id = 1)').run();
  const qr = await send(27, '/qr 125k Test');
  assert.equal(qr.method, 'sendPhoto', qr.text);
  assert.match(summarizeQr('data:image/png;base64,' + qr.file.toString('base64')).payload, /125000/);
  const qrId = await db.prepare('SELECT link_id FROM telegram_qr_sessions').first('link_id');
  assert.ok(qrId);
  assert.match((await send(28, 'callback:qr:cancel:' + qrId)).text, /Đã hủy/);
  assert.equal(await db.prepare('SELECT status FROM payment_links WHERE id=?').bind(qrId).first('status'), 'cancelled');
  assert.equal(await db.prepare('SELECT count(*) AS n FROM telegram_qr_sessions').first('n'), 0);
  await send(29, '/qr 150k Test paid');
  await send(30, '/qr 180k Test expired');
  await db.prepare("UPDATE payment_links SET status='paid', paid_amount=expected_amount WHERE title='Test paid'").run();
  await db.prepare("UPDATE telegram_qr_sessions SET expires_at='2026-12-11T00:00:00Z'").run();
  const cron = await mf.dispatchFetch(origin + '/fixture-cron');
  assert.equal(cron.status, 200, await cron.text());
  await cron.waitUntil?.();
  assert.equal(await db.prepare('SELECT count(*) AS n FROM telegram_qr_sessions').first('n'), 0);
  assert.ok(tg.calls.some(c => c.text?.includes('Đã nhận thanh toán')));
  assert.ok(tg.calls.some(c => c.text?.includes('Hết thời gian chờ')));
  assert.match((await send(31, '50k bữa trưa', 42, 42)).text, /Đã ghi/);
  const event = await db.prepare(`INSERT INTO inbound_events
    (channel,external_event_id,status,sender,preview,received_at) VALUES
    ('webhook','telegram-fixture','skipped','VCB',?,'2026-12-12T05:00:00Z')`)
    .bind('VCB: So du TK 0071001234567 +250,000VND. ND: Mua banh sinh nhat cake ORD5566').run();
  const eventId = event.meta.last_row_id;
  const reparse = 'callback:reparse:' + eventId;
  assert.match((await send(32, reparse)).text, /250\.000/);
  const linked = await db.prepare('SELECT transaction_id FROM inbound_events WHERE id=?').bind(eventId).first('transaction_id');
  assert.ok(linked);
  await send(33, reparse);
  assert.equal(await db.prepare('SELECT transaction_id FROM inbound_events WHERE id=?').bind(eventId).first('transaction_id'), linked);
  await send(34, '/no');
  await send(35, 'callback:debt:new');
  assert.match((await send(36, 'đi vay | An & Hà | 1,5tr | Tiền nhà')).text, /An &amp; Hà/);
  const debtId = await db.prepare('SELECT MAX(id) AS id FROM debts').first('id');
  await send(37, 'callback:debt:pay:' + debtId);
  await send(38, '500k | Chuyển khoản');
  await send(38, '500k | Chuyển khoản');
  assert.equal(await db.prepare('SELECT paid_amount FROM debts WHERE id=?').bind(debtId).first('paid_amount'), 500000);
  const chart = await send(39, 'callback:debt:chart');
  assert.equal(chart.method, 'sendPhoto', chart.text);
  const debtPng = pngjs.PNG.sync.read(chart.file);
  charts.push({ caption: chart.caption, digest: createHash('sha256').update(debtPng.data).digest('hex') });
  assert.match((await send(40, 'callback:debt:settle:' + debtId)).text, /Đã tất toán/);
  assert.equal((await send(41, 'callback:debt:csv')).method, 'sendDocument');
  await send(42, 'callback:newtag:' + tx.id);
  assert.match((await send(43, 'Thu nhập')).text, /#Thu nhập/);
  assert.match((await send(44, 'callback:tag:' + tx.id + ':1:add')).text, /#Quỹ nhà/);
  const tagged = await send(45, 'callback:rptchart:today:pie_credit_tag');
  assert.match(tagged.caption, /Quỹ nhà · 500\.000/);
  assert.doesNotMatch(tagged.caption, /Thu nhập/);
  charts.push({ caption: tagged.caption, digest: createHash('sha256').update(pngjs.PNG.sync.read(tagged.file).data).digest('hex') });
  assert.match((await send(46, 'callback:report:' + tx.id + ':1')).text, /Ẩn khỏi báo cáo/);
  const hidden = await send(47, 'callback:rptchart:today:pie_credit_tag');
  assert.doesNotMatch(hidden.caption || hidden.text, /Quỹ nhà/);
  await request('telegram/remove-webhook', {});
  await request(webhook, update(30, '/menu'), 403, tg.secret);
  return charts;
}

async function run(rust) {
  const outboundUrls = [];
  const alerts = [];
  const telegram = { enabled: false, calls: [] };
  const mf = await runtime(rust, outboundUrls, alerts, telegram);
  try {
    const db = await mf.getD1Database('DB');
    const migrations = join(rust ? rustRoot : mainRoot, 'migrations');
    for (const file of (await readdir(migrations)).filter((n) => n.endsWith('.sql')).sort()) {
      const statements = splitSql(await readFile(join(migrations, file), 'utf8'));
      await db.batch(statements.map((sql) => db.prepare(sql)));
    }
    for (const [k, v] of Object.entries({
      mcp_api_key: key,
      mcp_profile_id: 'fixture-shop',
      staff_viewer_token: 'fixture-staff',
      ingest_api_key: 'fixture-ingest',
      ingest_hmac_secret: 'fixture-hmac',
    })) {
      await db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').bind(k, v).run();
    }
    await db.prepare("UPDATE settings SET updated_at='2026-12-12T05:00:00.000Z'").run();
    // More than 25 near matches must not crowd the literal order out of the SQL candidate window.
    const payments = Array.from({ length: 27 }, (_, i) =>
      db
        .prepare(
          "INSERT INTO transactions(id, amount, bank_code, bank_name, transaction_date, created_at, description) VALUES (?, 10000, 'VCB', 'Vietcombank', '2026-12-01', '2026-12-01', ?)",
        )
        .bind(i - 30, i === 0 ? 'TT DH_7101' : 'TT DHX7101'),
    );
    await db.batch(payments);
    async function rpc(method, params, clockOffset = 0) {
      const res = await mf.dispatchFetch('https://parity.test/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'x-fixture-offset': String(clockOffset) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const text = await res.text();
      assert.equal(res.status, 200, text.slice(0, 300));
      const response = JSON.parse(text);
      assert.ok(response.result, JSON.stringify(response.error));
      return response.result;
    }
    const tools = await rpc('tools/list', {});
    assert.deepEqual(new Set(tools.tools.map((t) => t.name)), new Set(cases.map(([name]) => name)));
    const outputs = [];
    for (const [name, args] of cases) {
      const result = await rpc('tools/call', { name, arguments: args });
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent, name);
      assert.ok(!result.isError, name + ': ' + result.content[0].text);
      if (name === 'check_order_payment' && args.order_code === 'DH_7101')
        assert.equal(result.structuredContent.total_received, 10000);
      if (name === 'verify_transfer_receipt')
        assert.equal(result.structuredContent.verdict, 'matched_ledger');
      if (name === 'ingest_notification') assert.equal(result.structuredContent.status, 'processed');
      outputs.push({ name, data: result.structuredContent });
    }
    for (const [amount, expected] of [['500k', 500_000], ['1,5tr', 1_500_000]]) {
      const result = await rpc('tools/call', {
        name: 'parse_bank_message',
        arguments: { text: 'Fixture ' + amount, ai_mode: 'force' },
      });
      assert.equal(result.structuredContent.used_ai, true);
      assert.equal(result.structuredContent.parsed.amount, expected);
    }
    const previousRequests = outboundUrls.length;
    const redirect = await rpc('tools/call', {
      name: 'manage_workers_ai',
      arguments: { action: 'list_models', base_url: 'https://ai.example.com/v1' },
    });
    assert.equal(redirect.isError, true);
    assert.match(redirect.structuredContent.error, /chuyển hướng HTTP 307/);
    assert.deepEqual(outboundUrls.slice(previousRequests), ['https://ai.example.com/v1/models']);
    outputs.push({ name: 'account aliases and AI fallback alerts', data: await checkAdminFeatures(mf, db, rpc, alerts) });
    outputs.push({ name: 'Debts ledger', data: await checkDebtApi(mf, db) });
    const state = {};
    for (const table of [
      'transactions',
      'transaction_tags',
      'transaction_tag_links',
      'debts',
      'debt_payments',
      'inbound_events',
      'payment_links',
      'bank_accounts',
      'bank_account_aliases',
      'settings',
      'webhooks',
      'webhook_deliveries',
    ]) {
      state[table] = (await db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()).results;
    }
    outputs.push({ name: 'Telegram Bot & PNG', data: await checkBot(mf, db, telegram) });
    return { outputs, state };
  } finally {
    await mf.dispose();
  }
}

function summarizeQr(dataUrl) {
  assert.ok(dataUrl.startsWith('data:image/png;base64,'));
  const { width, height, data } = pngjs.PNG.sync.read(Buffer.from(dataUrl.split(',')[1], 'base64'));
  const qr = jsQR(new Uint8ClampedArray(data), width, height);
  assert.ok(qr, 'The generated PNG must be scannable');
  const { topLeftCorner: tl, bottomRightCorner: br } = qr.location;
  const box = [tl.x, tl.y, br.x, br.y].map(Math.round);
  // QR encoders can choose different masks. Compare the surrounding artwork pixel for pixel.
  for (let y = box[1]; y < box[3]; y++) data.fill(0, 4 * (y * width + box[0]), 4 * (y * width + box[2]));
  return { width, height, box, payload: qr.data, artwork: createHash('sha256').update(data).digest('hex') };
}

function comparable({ outputs, state }) {
  const slugs = new Map();
  for (const { name, data } of outputs.filter((o) => o.name === 'create_payment_link')) {
    const { slug, order_code } = data.payment_link;
    assert.match(slug, /^[a-f0-9]{12}$/, name);
    assert.ok(!slugs.has(slug), 'Each new link needs a distinct slug');
    slugs.set(slug, order_code);
  }
  function normalize(value, key) {
    if (Array.isArray(value)) return value.map((item) => normalize(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalize(v, k)]));
    }
    if (typeof value !== 'string') return value;
    if (key === 'slug' && slugs.has(value)) return slugs.get(value);
    if (key === 'checkout_url') {
      const url = new URL(value);
      const slug = url.pathname.split('/').pop();
      if (slugs.has(slug)) {
        assert.equal(url.pathname, '/pay/' + slug);
        url.pathname = '/pay/' + slugs.get(slug);
      }
      return url.href;
    }
    if (key === 'qr_png_data_url') return summarizeQr(value);
    if (['raw_data', 'payload_json', 'value'].includes(key) && /^[{\[]/.test(value)) return JSON.parse(value);
    return value;
  }
  return normalize({ outputs, state });
}

const [main, rust] = await Promise.all([run(false), run(true)]);
console.log('Matched manual income, expenses, historical accounts, mailbox operations, Telegram commands, authorization, QR lifecycle, debt ledger, transaction tags, report rules and five decoded PNG reports.');
console.log('Matched card payments, ignored notices, masked order IDs and AI fallback decisions. Both workers parsed 500k and 1,5tr and rejected a 307 without following it.');

const expected = comparable(main);
const actual = comparable(rust);
for (const [index, output] of expected.outputs.entries()) {
  assert.deepEqual(actual.outputs[index], output, `Call ${index + 1}: ${output.name}`);
}
for (const table of Object.keys(expected.state)) {
  assert.deepEqual(actual.state[table], expected.state[table], `D1 table: ${table}`);
}
console.log(
  `Matched ${cases.length} calls covering ${new Set(cases.map(([name]) => name)).size} tools and ${Object.keys(expected.state).length} D1 tables.`,
);
