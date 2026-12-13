import assert from 'node:assert/strict';
import { run } from '../plugins/pay-personal-commerce/cli.mjs';

// Called by test-ledger-parity.mjs with an isolated TS or Rust WASM Worker.
// Only the shop is simulated. All Pay Personal requests go through Miniflare.
export async function checkCommerce({ api, mf, origin, ingest }) {
  const receiver = { bank_code: 'VCB', account_number: '0012345678' };
  await api('bank-accounts', { ...receiver, account_holder: 'TEST SHOP' }, 201);
  const { raw_key } = await api('open-api/keys', {
    name: 'Commerce fixture', scopes: ['links:read', 'links:write'],
    allowed_banks: ['VCB'], order_prefixes: ['PAYC1', 'PAYLP1'],
  }, 201);
  const links = origin + '/api/v1/payment-links';
  const headers = { authorization: 'Bearer ' + raw_key, 'content-type': 'application/json' };
  async function request(url, init, status = 200) {
    const res = await mf.dispatchFetch(url, init);
    assert.equal(res.status, status, (init?.method ?? 'GET') + ' ' + url);
    return res.json();
  }
  async function detail(key) {
    return (await request(links + '/' + key, { headers })).data;
  }
  async function checkPending(code, minutes) {
    const link = await detail(code);
    assert.match(link.slug, /^[a-f0-9]{12}$/);
    assert.deepEqual(await detail(link.slug), link);
    assert.equal(link.checkout_url, origin + '/pay/' + link.slug);
    assert.equal(link.order_code, code);
    assert.equal(link.bank_code, receiver.bank_code);
    assert.equal(link.account_number, receiver.account_number);
    assert.equal(link.status, 'pending');
    assert.equal(link.discount, 0);
    assert.equal(link.expected_amount, 100000);
    assert.equal(link.remaining_amount, 100000);
    assert.equal(link.paid_amount, 0);
    assert.equal(link.matched_tx_id, null);
    assert.equal(link.paid_at, null);
    for (const iso of [link.created_at, link.expires_at]) assert.equal(new Date(iso).toISOString(), iso);
    assert.equal(Date.parse(link.expires_at) - Date.parse(link.created_at), minutes * 60000);
    return link;
  }

  // PHP gateways use 30 minutes and read by slug or order code after creation.
  const php = { ...receiver, amount: 100000, title: 'LearnPress #42',
    order_code: 'PAYLP1' + 'AB'.repeat(9), expires_in_minutes: 30 };
  const create = { method: 'POST', headers, body: JSON.stringify(php) };
  const issued = await request(links, create, 201);
  await request(links, create, 409);
  assert.deepEqual(await checkPending(php.order_code, 30), issued.data);

  const id = 'abcdef0123456789abcdef01';
  const config = {
    PP_ORIGIN: origin, PP_BANK_CODE: receiver.bank_code, PP_ACCOUNT_NUMBER: receiver.account_number, PP_API_KEY: raw_key,
    SHOP_PLATFORM: 'callio', CALLIO_CLIENT_ID: '1'.repeat(24), CALLIO_ENV: 'sandbox',
    CALLIO_TOKEN: 'fixture', CALLIO_TRANSFER_FIELD: 'method',
  };
  async function fetchFn(url, { method, headers, body }) {
    if (url === links || url.startsWith(links + '/')) return mf.dispatchFetch(url, { method, headers, body });
    assert.equal(url, 'https://clientapidev.phonenet.io/product-order/' + id);
    assert.equal(method, 'GET');
    return Response.json({
      _id: id, client: config.CALLIO_CLIENT_ID, totalAmount: 100000, status: 'new', createTime: 1724050101519,
      cancelTime: 0, finishTime: 0, isPayment: false, depositAmount: 0, transferAmount: 0,
      customFields: [{ key: 'method', val: ['PAY_PERSONAL_VND_TRANSFER'] }],
    });
  }
  const invoke = action => run([action, id], config, { fetchFn });
  assert.equal((await invoke('check')).state, 'no_link');
  const first = await invoke('link');
  assert.equal(first.state, 'awaiting_payment');
  assert.deepEqual(await invoke('link'), first);
  const pending = await checkPending(first.order_code, 60);
  assert.equal(first.checkout_url, pending.checkout_url);

  const snapshots = [];
  async function checkout(status, paid) {
    const link = await detail(first.order_code);
    const { data } = await request(origin + '/api/public/pay/' + pending.slug);
    for (const field of ['slug', 'order_code', 'status', 'expected_amount', 'paid_amount', 'remaining_amount', 'paid_at']) {
      assert.equal(data[field], link[field], 'Public checkout: ' + field);
    }
    assert.ok(!Object.hasOwn(data, 'matched_tx_id'));
    assert.deepEqual([data.status, data.paid_amount, data.remaining_amount], [status, paid, 100000 - paid]);
    snapshots.push([data.order_code, data.status, data.paid_amount, data.remaining_amount]);
  }
  async function credit(amount, reference_code) {
    const outcome = await request(origin + '/api/ingest/webhook', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': ingest },
      body: JSON.stringify({ ...receiver, amount, reference_code, order_id: first.order_code }),
    });
    assert.equal(outcome.status, 'processed');
    return outcome.transaction.id;
  }
  await checkout('pending', 0);
  await credit(40000, 'COMMERCE001');
  await checkout('underpaid', 40000);
  const partial = await invoke('check');
  assert.equal(partial.state, 'review_required');
  assert.ok(!Object.hasOwn(partial, 'checkout_url'));
  const receipt = await credit(60000, 'COMMERCE002');
  await checkout('paid', 100000);
  const exact = await invoke('check');
  assert.equal(exact.state, 'ready_for_manual_confirmation');
  assert.equal(exact.matched_tx_id, receipt);
  assert.ok(!Object.hasOwn(exact, 'checkout_url'));
  return snapshots;
}
