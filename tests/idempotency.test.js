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

test('idempotency: one ShopeePay transaction can only be claimed once', { skip }, async (t) => {
  const pool = await setupPool(dbUrl);
  t.after(async () => {
    await pool.end().catch(() => {});
  });

  await t.test('sequential retries return paid:false after the first success', async () => {
    const mock = await createMockShopee({ list: () => [] });
    const app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    const transactionId = uniqueId('seq');
    mock.setList(() => [makeShopeeTransaction({ transactionId, amount: '15000' })]);

    const first = await api(app.url, '/check-payment', { method: 'POST', body: { amount: 15000 } });
    assert.equal(first.json.paid, true);

    for (let i = 0; i < 4; i++) {
      const retry = await api(app.url, '/check-payment', { method: 'POST', body: { amount: 15000 } });
      assert.equal(retry.status, 200);
      assert.equal(retry.json.paid, false);
    }

    const { rows } = await pool.query('SELECT count(*)::int AS count FROM payment_transactions WHERE transaction_id = $1', [
      transactionId,
    ]);
    assert.equal(rows[0].count, 1);

    await app.close();
    await mock.close();
  });

  await t.test('claimPayment() itself rejects a second claim of the same transaction id', async () => {
    const transactionId = uniqueId('repo');
    const payload = {
      transactionId,
      amount: 10000,
      status: 'success',
      shopeeStatus: 3,
      transactedAt: new Date(),
      issuer: 'Seabank',
      rawPayload: { transactionId, amount: '10000' },
    };

    const first = await store.claimPayment(pool, payload);
    assert.equal(first.claimed, true);
    assert.equal(first.payment.transaction_id, transactionId);

    const second = await store.claimPayment(pool, payload);
    assert.equal(second.claimed, false);
    assert.equal(second.reason, 'duplicate_transaction');

    const { rows } = await pool.query('SELECT count(*)::int AS count FROM payment_transactions WHERE transaction_id = $1', [
      transactionId,
    ]);
    assert.equal(rows[0].count, 1);
  });

  await t.test('the database refuses two payments linked to the same invoice (unique index)', async () => {
    const invoiceId = uniqueId('inv');
    await store.createInvoice(pool, {
      id: invoiceId,
      amount: 12345,
      qrisPayload: 'payload-' + invoiceId,
      expiresAt: new Date(Date.now() + 600000),
    });

    const txA = uniqueId('txa');
    const txB = uniqueId('txb');

    const first = await store.claimPayment(pool, {
      transactionId: txA,
      invoiceId,
      amount: 12345,
      status: 'success',
      shopeeStatus: 3,
    });
    assert.equal(first.claimed, true);

    const second = await store.claimPayment(pool, {
      transactionId: txB,
      invoiceId,
      amount: 12345,
      status: 'success',
      shopeeStatus: 3,
    });
    assert.equal(second.claimed, false);
    assert.equal(second.reason, 'invoice_already_paid');

    // Even bypassing the repository, the partial unique index blocks a second row.
    await assert.rejects(
      pool.query(
        `INSERT INTO payment_transactions (transaction_id, invoice_id, amount, status) VALUES ($1, $2, 12345, 'success')`,
        [uniqueId('txc'), invoiceId]
      ),
      (err) => err.code === '23505'
    );

    const invoice = await store.getInvoice(pool, invoiceId);
    assert.equal(invoice.status, 'paid');
    assert.equal(invoice.transaction_id, txA);

    const { rows } = await pool.query('SELECT count(*)::int AS count FROM payment_transactions WHERE invoice_id = $1', [
      invoiceId,
    ]);
    assert.equal(rows[0].count, 1);
  });

  await t.test('invoice amount mismatch is rejected and nothing is claimed', async () => {
    const invoiceId = uniqueId('mismatch');
    await store.createInvoice(pool, {
      id: invoiceId,
      amount: 50000,
      qrisPayload: 'payload-' + invoiceId,
      expiresAt: new Date(Date.now() + 600000),
    });

    const result = await store.claimPayment(pool, {
      transactionId: uniqueId('txm'),
      invoiceId,
      amount: 45000,
      status: 'success',
    });
    assert.equal(result.claimed, false);
    assert.equal(result.reason, 'invoice_amount_mismatch');

    const invoice = await store.getInvoice(pool, invoiceId);
    assert.equal(invoice.status, 'pending');
  });

  await t.test('check-payment with an unknown invoice id fails with 400 before calling ShopeePay', async () => {
    const mock = await createMockShopee({ list: () => [] });
    const app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    const before = mock.state.listCalls;
    const res = await api(app.url, '/check-payment', {
      method: 'POST',
      body: { amount: 15000, invoiceId: uniqueId('nope') },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'Invoice not found');
    assert.equal(mock.state.listCalls, before, 'ShopeePay must not be queried for an invalid invoice');

    await app.close();
    await mock.close();
  });

  await t.test('a claimed transaction is skipped in favour of the next unclaimed one', async () => {
    const mock = await createMockShopee({ list: () => [] });
    const app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    const txA = uniqueId('first');
    const txB = uniqueId('second');
    const now = Math.floor(Date.now() / 1000);
    mock.setList(() => [
      makeShopeeTransaction({ transactionId: txA, amount: '25000', createTime: now }),
      makeShopeeTransaction({ transactionId: txB, amount: '25000', createTime: now - 5 }),
    ]);

    const first = await api(app.url, '/check-payment', { method: 'POST', body: { amount: 25000 } });
    assert.equal(first.json.paid, true);
    assert.equal(first.json.transaction.transactionId, txA);

    // Same amount, same window: the first transaction is already credited, so
    // the second (different) transaction is returned, matching the original
    // `find(... !usedTransactionIds.has(id))` behaviour.
    const second = await api(app.url, '/check-payment', { method: 'POST', body: { amount: 25000 } });
    assert.equal(second.json.paid, true);
    assert.equal(second.json.transaction.transactionId, txB);

    const third = await api(app.url, '/check-payment', { method: 'POST', body: { amount: 25000 } });
    assert.equal(third.json.paid, false);

    await app.close();
    await mock.close();
  });
});
