'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  testDatabaseUrl,
  setupPool,
  startTargetApp,
  createMockShopee,
  makeShopeeTransaction,
  uniqueId,
  api,
} = require('./helpers');
const { runMigrations } = require('../src/db');

const dbUrl = testDatabaseUrl();
const skip = dbUrl ? false : 'TEST_DATABASE_URL is not set';
const repoRoot = path.join(__dirname, '..');

function runServer(env, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: repoRoot,
      env: { PATH: process.env.PATH, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test('database failures are handled without corrupting payment state', { skip }, async (t) => {
  await t.test('runtime outage: endpoints return 503 and never report paid:true', async () => {
    const pool = await setupPool(dbUrl);
    const transactionId = uniqueId('outage');
    const mock = await createMockShopee({ list: () => [makeShopeeTransaction({ transactionId, amount: '15000' })] });
    const app = await startTargetApp({ pool, shopeeBaseUrl: mock.url });

    // Simulate the database disappearing while the process is running.
    await pool.end();

    const qris = await api(app.url, '/create-qris', { method: 'POST', body: { amount: 15000 } });
    assert.equal(qris.status, 503);
    assert.equal(qris.json.success, false);
    assert.equal(qris.json.error, 'Payment storage is temporarily unavailable, please retry');

    const check = await api(app.url, '/check-payment', { method: 'POST', body: { amount: 15000 } });
    assert.equal(check.status, 503);
    assert.equal(check.json.success, false);
    assert.notEqual(check.json.paid, true, 'a payment must never be reported as paid when it could not be stored');

    const qr = await api(app.url, '/qr/whatever', { auth: false });
    assert.equal(qr.status, 503);
    assert.equal(qr.text, 'Service temporarily unavailable');

    const dbHealth = await api(app.url, '/api/health/db');
    assert.equal(dbHealth.status, 503);

    // The process itself stays alive and keeps serving non-DB routes.
    const health = await api(app.url, '/api/health', { auth: false });
    assert.equal(health.status, 200);

    const logs = await api(app.url, '/api/logs');
    assert.equal(logs.status, 200);
    const serializedLogs = JSON.stringify(logs.json.data.logs);
    assert.ok(!serializedLogs.includes('test-api-key-123456'), 'API key must not appear in logs');
    assert.ok(!serializedLogs.includes('B:test-shopee-token'), 'Shopee token must not appear in logs');

    await app.close();
    await mock.close();
  });

  await t.test('check-payment refuses to claim when the storage layer throws mid-flight', async () => {
    const pool = await setupPool(dbUrl);
    const transactionId = uniqueId('midflight');
    const mock = await createMockShopee({ list: () => [makeShopeeTransaction({ transactionId, amount: '18000' })] });

    // Fail only the INSERT that claims the payment (the claim runs on a pooled
    // client), after the invoice lookups (plain pool.query) have succeeded.
    let failClaim = false;
    const faultyPool = {
      query: (...args) => pool.query(...args),
      connect: async (...args) => {
        const client = await pool.connect(...args);
        return {
          query: async (text, params) => {
            if (failClaim && /INSERT INTO payment_transactions/i.test(String(text))) {
              throw new Error('simulated write failure');
            }
            return client.query(text, params);
          },
          release: () => client.release(),
        };
      },
    };

    const app = await startTargetApp({ pool: faultyPool, shopeeBaseUrl: mock.url });

    const created = await api(app.url, '/create-qris', { method: 'POST', body: { amount: 18000 } });
    const invoiceId = created.json.data.qris_url.split('/qr/')[1];

    failClaim = true;
    const res = await api(app.url, '/check-payment', { method: 'POST', body: { amount: 18000, invoiceId } });
    failClaim = false;

    assert.equal(res.status, 503);
    assert.notEqual(res.json.paid, true);

    // Nothing was written: the invoice is still pending and the transaction can
    // be claimed on a later, healthy attempt.
    const invoiceAfterFailure = await api(app.url, '/api/invoices/' + invoiceId);
    assert.equal(invoiceAfterFailure.json.data.invoice.status, 'pending');

    const retry = await api(app.url, '/check-payment', { method: 'POST', body: { amount: 18000, invoiceId } });
    assert.equal(retry.status, 200);
    assert.equal(retry.json.paid, true);

    await app.close();
    await mock.close();
    await pool.end();
  });

  await t.test('startup fails fast when DATABASE_URL is unreachable, without leaking the password', async () => {
    const result = await runServer({
      PORT: '0',
      API_KEY: 'test-key',
      SHOPEE_TOKEN: '',
      QRIS_STATIC: 'irrelevant',
      DATABASE_URL: 'postgresql://user:supersecretpw123@127.0.0.1:1/neondb?sslmode=disable',
    });
    const output = result.stdout + result.stderr;
    assert.equal(result.code, 1);
    assert.match(output, /Tidak dapat terhubung ke PostgreSQL/);
    assert.ok(!output.includes('supersecretpw123'), 'the database password must never be printed');
    assert.ok(!output.includes('postgresql://user'), 'the raw connection string must never be printed');
  });

  await t.test('startup fails fast when DATABASE_URL is missing', async () => {
    const result = await runServer({
      PORT: '0',
      API_KEY: 'test-key',
      SHOPEE_TOKEN: '',
      QRIS_STATIC: 'irrelevant',
    });
    assert.equal(result.code, 1);
    assert.match(result.stdout + result.stderr, /DATABASE_URL belum diset/);
  });

  await t.test('a broken migration rolls back atomically and is reported', async () => {
    const pool = await setupPool(dbUrl);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shoppepay-migrations-'));
    const tableName = 'should_not_exist_' + uniqueId('t').replace(/-/g, '_');
    fs.writeFileSync(
      path.join(dir, '001_ok.sql'),
      `CREATE TABLE IF NOT EXISTS ${tableName} (id int);`
    );
    fs.writeFileSync(path.join(dir, '002_broken.sql'), 'THIS IS NOT VALID SQL;');

    try {
      await assert.rejects(runMigrations(pool, { dir }), /syntax error/i);
      // 001 ran inside the same transaction as 002, so it must have been rolled back.
      const { rows } = await pool.query('SELECT to_regclass($1) AS table_name', [tableName]);
      assert.equal(rows[0].table_name, null, 'migrations must be all-or-nothing');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      await pool.end();
    }
  });

  await t.test('concurrent migration runs on the same database are serialised and idempotent', async () => {
    const pool = await setupPool(dbUrl);
    try {
      const results = await Promise.all([
        runMigrations(pool),
        runMigrations(pool),
        runMigrations(pool),
        runMigrations(pool),
      ]);
      // Nothing pending on an already-migrated database.
      assert.ok(results.every((r) => r.total >= 1));
      const { rows } = await pool.query('SELECT count(*)::int AS count FROM schema_migrations');
      assert.equal(rows[0].count, 1);
      const { rows: checksumRows } = await pool.query('SELECT checksum FROM schema_migrations');
      assert.match(checksumRows[0].checksum, /^[0-9a-f]{64}$/);
    } finally {
      await pool.end();
    }
  });
});
