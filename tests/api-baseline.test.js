'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  startTargetApp,
  createMockShopee,
  createFailingPool,
  makeShopeeTransaction,
  api,
} = require('./helpers');

// These tests exercise every route that does NOT touch PostgreSQL, proving the
// original API contract (paths, auth, payload shapes) is unchanged. A pool that
// always throws is used on purpose: none of these endpoints may need the DB.

test('baseline API contract (no database required)', async (t) => {
  const mock = await createMockShopee({
    list: () => [
      makeShopeeTransaction({ transactionId: 'baseline-1', amount: '15000' }),
      makeShopeeTransaction({ transactionId: 'baseline-2', amount: '20000' }),
    ],
    detail: () => ({ issuer: 'OVO', order_sn: 'baseline-1' }),
  });
  const app = await startTargetApp({ pool: createFailingPool(), shopeeBaseUrl: mock.url });
  t.after(async () => {
    await app.close();
    await mock.close();
  });

  await t.test('GET / returns the original plain-text health string', async () => {
    const res = await fetch(app.url + '/');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'Shoppe API Running');
  });

  await t.test('GET /api/health keeps the original response shape', async () => {
    const { status, json } = await api(app.url, '/api/health', { auth: false });
    assert.equal(status, 200);
    assert.equal(json.success, true);
    assert.equal(json.message, 'ShopeePay API Service is running');
    assert.ok(!Number.isNaN(Date.parse(json.timestamp)));
  });

  await t.test('protected endpoints reject missing / wrong API key with 401', async () => {
    const noKey = await fetch(app.url + '/create-qris', { method: 'POST' });
    assert.equal(noKey.status, 401);
    assert.deepEqual(await noKey.json(), { success: false, error: 'Invalid or missing API key' });

    const wrongKey = await fetch(app.url + '/token-status', { headers: { 'X-API-Key': 'wrong' } });
    assert.equal(wrongKey.status, 401);
  });

  await t.test('POST /create-qris validates amount before touching storage', async () => {
    const res = await fetch(app.url + '/create-qris', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-api-key-123456' },
      body: JSON.stringify({ amount: 0 }),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), {
      success: false,
      error: 'Provide valid amount (positive integer)',
    });
  });

  await t.test('POST /check-payment validates amount before touching storage', async () => {
    const res = await fetch(app.url + '/check-payment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-api-key-123456' },
      body: JSON.stringify({ amount: -5 }),
    });
    assert.equal(res.status, 400);
  });

  await t.test('POST /update-token updates the runtime token', async () => {
    const missing = await api(app.url, '/update-token', { method: 'POST', body: {} });
    assert.equal(missing.status, 400);

    const ok = await api(app.url, '/update-token', { method: 'POST', body: { token: 'B:new-token-xyz' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.success, true);
    assert.equal(ok.json.data.message, 'Token updated');
  });

  await t.test('GET /token-status reports token validity', async () => {
    const res = await api(app.url, '/token-status');
    assert.equal(res.status, 200);
    assert.equal(res.json.data.token_status, 'valid');
  });

  await t.test('GET /transactions proxies ShopeePay list with issuer detail', async () => {
    const res = await api(app.url, '/transactions?pageSize=5');
    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    assert.equal(res.json.data.transactions.length, 2);
    assert.equal(res.json.data.transactions[0].issuer, 'OVO');
    assert.equal(res.json.data.transactions[0].status, 'success');
    assert.equal(typeof res.json.data.transactions[0].time, 'string');
    assert.match(res.json.data.transactions[0].time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  await t.test('GET /transactions/all paginates and returns a period label', async () => {
    const res = await api(app.url, '/transactions/all');
    assert.equal(res.status, 200);
    assert.equal(res.json.total_amount, '2');
    assert.equal(res.json.data.total_count, 2);
    assert.match(res.json.data.period, /^\d{4}-\d{2}-\d{2} s\/d \d{4}-\d{2}-\d{2}$/);
  });

  await t.test('GET /api/logs returns the in-memory log ring buffer', async () => {
    const res = await api(app.url, '/api/logs');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json.data.logs));
    assert.ok(res.json.data.logs.length <= 100);
  });

  await t.test('GET /api/health/db reports 503 when the database is unreachable', async () => {
    const res = await api(app.url, '/api/health/db');
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'Database unavailable');
  });

  await t.test('GET /api/invoices/:id reports 503 (not 500) when storage is unavailable', async () => {
    const res = await api(app.url, '/api/invoices/does-not-matter');
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'Payment storage is temporarily unavailable, please retry');
  });
});
