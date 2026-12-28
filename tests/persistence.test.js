'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  testDatabaseUrl,
  setupPool,
  startTargetApp,
  createMockShopee,
  makeShopeeTransaction,
  uniqueId,
  api,
} = require('./helpers');
const store = require('../src/store');
const { createPool } = require('../src/db');

const dbUrl = testDatabaseUrl();
const skip = dbUrl ? false : 'TEST_DATABASE_URL is not set';

test('persistence: state survives a full application restart', { skip }, async (t) => {
  let pool = await setupPool(dbUrl);

  t.after(async () => {
    await pool.end().catch(() => {});
  });

  await t.test('invoice created before a restart is still served afterwards', async () => {
    const mock = await createMockShopee({ list: () => [] });
    let app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    const created = await api(app.url, '/create-qris', { method: 'POST', body: { amount: 15000 } });
    assert.equal(created.status, 200);
    assert.equal(created.json.success, true);

    const invoiceId = created.json.data.qris_url.split('/qr/')[1];
    assert.match(invoiceId, /^[0-9a-f]{8}$/);
    assert.equal(created.json.data.amount, 15000);
    assert.equal(created.json.data.expires_in, '15 menit');
    assert.match(created.json.data.expires_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    // expires_at must be the stored expiry rendered in WIB (UTC+7), exactly the
    // formatting rule of the original gateway.
    const storedInvoice = await api(app.url, '/api/invoices/' + invoiceId);
    const expiry = new Date(storedInvoice.json.data.invoice.expires_at);
    const expectedExpiry = new Date(expiry.getTime() + 420 * 60 * 1000);
    const p = (n) => String(n).padStart(2, '0');
    assert.equal(
      created.json.data.expires_at,
      expectedExpiry.getUTCFullYear() +
        '-' +
        p(expectedExpiry.getUTCMonth() + 1) +
        '-' +
        p(expectedExpiry.getUTCDate()) +
        ' ' +
        p(expectedExpiry.getUTCHours()) +
        ':' +
        p(expectedExpiry.getUTCMinutes()) +
        ':' +
        p(expectedExpiry.getUTCSeconds())
    );

    const before = await api(app.url, '/qr/' + invoiceId, { auth: false });
    assert.equal(before.status, 302);
    assert.ok(before.headers.get('location').startsWith('https://api.qrserver.com/v1/create-qr-code/'));
    const redirectOnce = before.headers.get('location');

    // Simulate a restart: HTTP server and pg pool are both torn down.
    await app.close();
    await pool.end();
    pool = await setupPool(dbUrl);
    app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    const after = await api(app.url, '/qr/' + invoiceId, { auth: false });
    assert.equal(after.status, 302, 'the QR link must keep working after a restart');
    assert.equal(after.headers.get('location'), redirectOnce, 'stored QRIS payload must be identical');

    const stored = await api(app.url, '/api/invoices/' + invoiceId);
    assert.equal(stored.status, 200);
    assert.equal(stored.json.data.invoice.id, invoiceId);
    assert.equal(stored.json.data.invoice.amount, 15000);
    assert.equal(stored.json.data.invoice.status, 'pending');
    assert.equal(stored.json.data.invoice.qris_payload.length > 0, true);

    await app.close();
    await mock.close();
  });

  await t.test('expired invoice returns 410 and the status is persisted', async () => {
    const id = uniqueId('exp');
    await store.createInvoice(pool, {
      id,
      amount: 5000,
      qrisPayload: 'payload-' + id,
      expiresAt: new Date(Date.now() - 1000),
    });

    const mock = await createMockShopee({ list: () => [] });
    const app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    const first = await api(app.url, '/qr/' + id, { auth: false });
    assert.equal(first.status, 410);
    assert.equal(first.text, 'QR expired');

    // Second hit (also read by a "new" app instance) stays 410.
    const second = await api(app.url, '/qr/' + id, { auth: false });
    assert.equal(second.status, 410);

    const invoice = await store.getInvoice(pool, id);
    assert.equal(invoice.status, 'expired');

    const unknown = await api(app.url, '/qr/' + uniqueId('missing'), { auth: false });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.text, 'QR not found');

    await app.close();
    await mock.close();
  });

  await t.test('claimed payment and paid invoice survive a restart; retry is not credited again', async () => {
    const mock = await createMockShopee({ list: () => [] });
    let app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    const created = await api(app.url, '/create-qris', { method: 'POST', body: { amount: 20000 } });
    const invoiceId = created.json.data.qris_url.split('/qr/')[1];

    const transactionId = uniqueId('tx');
    mock.setList(() => [makeShopeeTransaction({ transactionId, amount: '20000' })]);

    const paid = await api(app.url, '/check-payment', {
      method: 'POST',
      body: { amount: 20000, invoiceId },
    });
    assert.equal(paid.status, 200);
    assert.equal(paid.json.paid, true);
    assert.equal(paid.json.transaction.transactionId, transactionId);

    // Restart again.
    await app.close();
    await pool.end();
    pool = await setupPool(dbUrl);
    app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    const invoice = await store.getInvoice(pool, invoiceId);
    assert.equal(invoice.status, 'paid');
    assert.equal(invoice.transaction_id, transactionId);
    assert.ok(invoice.paid_at instanceof Date);

    const payment = await store.getPayment(pool, transactionId);
    assert.equal(payment.invoice_id, invoiceId);
    assert.equal(payment.amount, 20000);
    assert.equal(payment.status, 'success');
    assert.equal(payment.issuer, 'Seabank');
    assert.equal(payment.source, 'check-payment');
    assert.equal(payment.shopee_status, 3);

    const stored = await api(app.url, '/api/payments/' + transactionId);
    assert.equal(stored.status, 200);
    assert.equal(stored.json.data.payment.transaction_id, transactionId);

    // Retry after restart: the same transaction must never be credited twice.
    const retry = await api(app.url, '/check-payment', {
      method: 'POST',
      body: { amount: 20000, invoiceId },
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.json.paid, false);

    const retryWithoutInvoice = await api(app.url, '/check-payment', {
      method: 'POST',
      body: { amount: 20000 },
    });
    assert.equal(retryWithoutInvoice.json.paid, false);

    const { rows } = await pool.query('SELECT count(*)::int AS count FROM payment_transactions WHERE transaction_id = $1', [
      transactionId,
    ]);
    assert.equal(rows[0].count, 1);

    await app.close();
    await mock.close();
  });

  await t.test('a fresh pool sees the same data (nothing is kept only in process memory)', async () => {
    const secondPool = createPool(dbUrl, { max: 2 });
    const invoiceId = uniqueId('mem');
    await store.createInvoice(secondPool, {
      id: invoiceId,
      amount: 777,
      qrisPayload: 'payload-' + invoiceId,
      expiresAt: new Date(Date.now() + 60000),
    });

    const fromFirstPool = await store.getInvoice(pool, invoiceId);
    assert.ok(fromFirstPool, 'row written through one pool must be visible through another');
    assert.equal(fromFirstPool.amount, 777);
    await secondPool.end();
  });
});
