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

async function runtime(rust, outboundUrls, alerts = []) {
  const modules = [];
  const wrapper = `
    import impl from './worker.js';
    let offset = 0;
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : ['2026-12-12T05:00:00.000Z'])); }
      static now() { return RealDate.parse('2026-12-12T05:00:00.000Z') + offset; }
    };
    export default { fetch(request, env, ctx) {
      offset = Number(request.headers.get('x-fixture-offset') || 0);
      const bindings = { ...env, AI: { run: async (model, input) => {
        const prompt = input.messages.at(-1).content;
        const amount = typeof prompt === 'string' && prompt.match(/Fixture (500k|1,5tr)/)?.[1];
        const payload = amount ? { is_transaction: true, transaction_type: 'credit', amount } : ${JSON.stringify(receipt)};
        return { response: JSON.stringify(payload) };
      } } };
      return ${rust ? 'new impl(ctx, bindings).fetch(request)' : 'impl.fetch(request, bindings, ctx)'};
    }};
  `;
  modules.push({ type: 'ESModule', path: 'entry.js', contents: wrapper });
  if (rust) {
    const dir = join(rustRoot, 'crates/pay-worker/build');
    modules.push(
      { type: 'ESModule', path: 'worker.js', contents: await readFile(join(dir, 'index.js'), 'utf8') },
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
    if (path === 'auth/login') cookie = res.headers.get('set-cookie').split(';')[0];
    return JSON.parse(text);
  }
  await api('auth/login', 'POST', { password: 'fixture-admin' });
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
    telegram_enabled: true, telegram_bot_token: '123456:testsecret_abcdefghijklmnop', telegram_chat_id: '-1234567',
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
  return { accounts, alerts };
}

async function run(rust) {
  const outboundUrls = [];
  const alerts = [];
  const mf = await runtime(rust, outboundUrls, alerts);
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
    async function rpc(method, params) {
      const res = await mf.dispatchFetch('https://parity.test/mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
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
    const state = {};
    for (const table of [
      'transactions',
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
console.log('Both workers parsed 500k and 1,5tr and rejected a 307 without following it.');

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
