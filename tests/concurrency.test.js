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

const dbUrl = testDatabaseUrl();
const skip = dbUrl ? false : 'TEST_DATABASE_URL is not set';

/** Wait until `count` callers have reached the gate, then release all at once. */
function createBarrier(count) {
  let arrived = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  return async function waitAtBarrier() {
    arrived += 1;
    if (arrived >= count) release();
    await gate;
  };
}

test('concurrency: parallel verification requests credit a payment exactly once', { skip }, async (t) => {
  const pool = await setupPool(dbUrl, { max: 15 });
  t.after(async () => {
    await pool.end().catch(() => {});
  });

  await t.test('10 concurrent /check-payment requests for the same transaction', async () => {
    const N = 10;
    const barrier = createBarrier(N);
    const transactionId = uniqueId('race');
    const mock = await createMockShopee({ list: async () => [] });
    mock.setList(async () => {
      await barrier();
      return [makeShopeeTransaction({ transactionId, amount: '15000' })];
    });

    const app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    const results = await Promise.all(
      Array.from({ length: N }, () =>
        api(app.url, '/check-payment', { method: 'POST', body: { amount: 15000 } })
      )
    );

    assert.equal(results.filter((r) => r.status === 200).length, N, 'no request may fail');
    const paid = results.filter((r) => r.json && r.json.paid === true);
    assert.equal(paid.length, 1, 'exactly one concurrent request may receive paid:true');
    assert.equal(paid[0].json.transaction.transactionId, transactionId);

    const others = results.filter((r) => r.json && r.json.paid === false);
    assert.equal(others.length, N - 1);

    const { rows } = await pool.query(
      'SELECT count(*)::int AS count FROM payment_transactions WHERE transaction_id = $1',
      [transactionId]
    );
    assert.equal(rows[0].count, 1, 'exactly one payment row must exist');

    await app.close();
    await mock.close();
  });

  await t.test('10 concurrent store.claimPayment() calls for the same transaction id', async () => {
    const N = 10;
    const transactionId = uniqueId('repo-race');
    const results = await Promise.all(
      Array.from({ length: N }, () =>
        store.claimPayment(pool, {
          transactionId,
          amount: 9900,
          status: 'success',
          shopeeStatus: 3,
          rawPayload: { transactionId },
        })
      )
    );

    const claimed = results.filter((r) => r.claimed === true);
    assert.equal(claimed.length, 1);
    assert.equal(results.filter((r) => r.reason === 'duplicate_transaction').length, N - 1);
  });

  await t.test('concurrent requests sharing one invoice cannot both be credited', async () => {
    const N = 6;
    const barrier = createBarrier(N);
    const invoiceId = uniqueId('inv-race');
    await store.createInvoice(pool, {
      id: invoiceId,
      amount: 30000,
      qrisPayload: 'payload-' + invoiceId,
      expiresAt: new Date(Date.now() + 600000),
    });

    const txA = uniqueId('race-a');
    const txB = uniqueId('race-b');
    const now = Math.floor(Date.now() / 1000);
    const mock = await createMockShopee({ list: async () => [] });
    mock.setList(async () => {
      await barrier();
      return [
        makeShopeeTransaction({ transactionId: txA, amount: '30000', createTime: now }),
        makeShopeeTransaction({ transactionId: txB, amount: '30000', createTime: now - 2 }),
      ];
    });

    const app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });
    const results = await Promise.all(
      Array.from({ length: N }, () =>
        api(app.url, '/check-payment', { method: 'POST', body: { amount: 30000, invoiceId } })
      )
    );

    const paid = results.filter((r) => r.json && r.json.paid === true);
    assert.equal(paid.length, 1, 'an invoice may only be settled once');
    assert.equal(results.filter((r) => r.json && r.json.paid === false).length, N - 1);

    const { rows } = await pool.query(
      'SELECT count(*)::int AS count FROM payment_transactions WHERE invoice_id = $1',
      [invoiceId]
    );
    assert.equal(rows[0].count, 1);

    const { rows: total } = await pool.query(
      'SELECT count(*)::int AS count FROM payment_transactions WHERE transaction_id = ANY($1::text[])',
      [[txA, txB]]
    );
    assert.equal(total[0].count, 1, 'the losing transaction must not be stored either');

    const invoice = await store.getInvoice(pool, invoiceId);
    assert.equal(invoice.status, 'paid');
    assert.equal(invoice.transaction_id, txA);

    await app.close();
    await mock.close();
  });

  await t.test('two invoices racing for the same transaction: only one is settled', async () => {
    const N = 2;
    const barrier = createBarrier(N);
    const invoiceA = uniqueId('inv-a');
    const invoiceB = uniqueId('inv-b');
    for (const id of [invoiceA, invoiceB]) {
      await store.createInvoice(pool, {
        id,
        amount: 41000,
        qrisPayload: 'payload-' + id,
        expiresAt: new Date(Date.now() + 600000),
      });
    }

    const transactionId = uniqueId('shared-tx');
    const mock = await createMockShopee({ list: async () => [] });
    mock.setList(async () => {
      await barrier();
      return [makeShopeeTransaction({ transactionId, amount: '41000' })];
    });

    const app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });
    const results = await Promise.all([
      api(app.url, '/check-payment', { method: 'POST', body: { amount: 41000, invoiceId: invoiceA } }),
      api(app.url, '/check-payment', { method: 'POST', body: { amount: 41000, invoiceId: invoiceB } }),
    ]);

    const paid = results.filter((r) => r.json && r.json.paid === true);
    assert.equal(paid.length, 1);

    const invA = await store.getInvoice(pool, invoiceA);
    const invB = await store.getInvoice(pool, invoiceB);
    const paidInvoices = [invA, invB].filter((i) => i.status === 'paid');
    assert.equal(paidInvoices.length, 1, 'only the winning invoice becomes paid');
    assert.equal(paidInvoices[0].transaction_id, transactionId);

    const pending = [invA, invB].find((i) => i.status === 'pending');
    assert.ok(pending, 'the losing invoice stays pending for the shop to resolve');

    await app.close();
    await mock.close();
  });

  await t.test('concurrent /create-qris calls produce distinct persisted invoices', async () => {
    const mock = await createMockShopee({ list: () => [] });
    const app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        api(app.url, '/create-qris', { method: 'POST', body: { amount: 1000 + i } })
      )
    );
    assert.ok(results.every((r) => r.status === 200 && r.json.success === true));

    const ids = results.map((r) => r.json.data.qris_url.split('/qr/')[1]);
    assert.equal(new Set(ids).size, ids.length, 'invoice ids must be unique');

    const { rows } = await pool.query(
      'SELECT count(*)::int AS count FROM invoices WHERE id = ANY($1::text[])',
      [ids]
    );
    assert.equal(rows[0].count, ids.length);

    await app.close();
    await mock.close();
  });
});
