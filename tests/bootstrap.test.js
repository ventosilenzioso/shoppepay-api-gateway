'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const path = require('node:path');

const {
  testDatabaseUrl,
  createMockShopee,
  makeShopeeTransaction,
  uniqueId,
  getFreePort,
  waitForHttp,
  SYNTHETIC_QRIS,
  TEST_SHOPEE_TOKEN,
} = require('./helpers');

const dbUrl = testDatabaseUrl();
const skip = dbUrl ? false : 'TEST_DATABASE_URL is not set';
const repoRoot = path.join(__dirname, '..');

function withPassword(connectionString, password) {
  const url = new URL(connectionString);
  url.password = password;
  return url.toString();
}

class ServerProcess {
  constructor(env) {
    this.child = spawn(process.execPath, ['server.js'], {
      cwd: repoRoot,
      env: { PATH: process.env.PATH, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.stdout = '';
    this.stderr = '';
    this.child.stdout.on('data', (chunk) => {
      this.stdout += chunk;
    });
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
    this.exited = new Promise((resolve) => {
      this.child.on('exit', (code, signal) => resolve({ code, signal }));
    });
  }

  async stop(signal = 'SIGTERM') {
    this.child.kill(signal);
    return this.exited;
  }

  async kill() {
    if (this.child.exitCode === null) {
      this.child.kill('SIGKILL');
      await this.exited;
    }
  }
}

test('entrypoint: migrations, HTTP serving and graceful shutdown', { skip }, async (t) => {
  const mock = await createMockShopee({ list: () => [] });
  const transactionId = uniqueId('boot');
  mock.setList(() => [makeShopeeTransaction({ transactionId, amount: '13000' })]);

  const secretPassword = 'bootstrappw456';
  const port = await getFreePort();
  const env = {
    PORT: String(port),
    API_KEY: 'bootstrap-api-key-123',
    SHOPEE_TOKEN: '',
    QRIS_STATIC: SYNTHETIC_QRIS,
    DATABASE_URL: withPassword(dbUrl, secretPassword),
    DB_AUTO_MIGRATE: 'true',
    SHOPEEPAY_API_BASE_URL: mock.url,
    TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_CHAT_ID: '',
  };

  const server = new ServerProcess(env);
  t.after(async () => {
    await server.kill();
    await mock.close();
  });

  await waitForHttp(`http://127.0.0.1:${port}/api/health`);

  const base = `http://127.0.0.1:${port}`;

  await t.test('starts, connects to PostgreSQL and runs migrations automatically', async () => {
    assert.match(server.stdout, /\[INFO\] Database terhubung/);
    assert.match(server.stdout, /Database terhubung: 127\.0\.0\.1/);
    assert.match(server.stdout, /Skema database sudah terbaru|Migrasi diterapkan/);
    assert.ok(!server.stdout.includes(secretPassword), 'password must not be logged');
    assert.ok(!server.stderr.includes(secretPassword), 'password must not be logged');
  });

  let invoiceId;
  await t.test('creates a QRIS invoice through the real HTTP stack', async () => {
    const res = await fetch(base + '/create-qris', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'bootstrap-api-key-123' },
      body: JSON.stringify({ amount: 13000 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    invoiceId = body.data.qris_url.split('/qr/')[1];

    const dbHealth = await fetch(base + '/api/health/db', {
      headers: { 'X-API-Key': 'bootstrap-api-key-123' },
    });
    assert.equal(dbHealth.status, 200);
    const dbJson = await dbHealth.json();
    assert.equal(dbJson.data.database, 'connected');
  });

  await t.test('claims the payment and stores it', async () => {
    const res = await fetch(base + '/check-payment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'bootstrap-api-key-123' },
      body: JSON.stringify({ amount: 13000, invoiceId }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.paid, true);
    assert.equal(body.transaction.transactionId, transactionId);
  });

  await t.test('SIGTERM shuts down gracefully and exits 0', async () => {
    const { code } = await server.stop('SIGTERM');
    assert.equal(code, 0);
    assert.match(server.stdout, /SIGTERM received, shutting down gracefully/);
    assert.match(server.stdout, /Shutdown complete/);
  });

  await t.test('restarting the process reuses the stored invoice and payment', async () => {
    const port2 = await getFreePort();
    const restarted = new ServerProcess({ ...env, PORT: String(port2) });
    try {
      await waitForHttp(`http://127.0.0.1:${port2}/api/health`);

      const qr = await fetch(`http://127.0.0.1:${port2}/qr/${invoiceId}`, { redirect: 'manual' });
      assert.equal(qr.status, 302, 'QR created before restart must still be served');

      const invoice = await (
        await fetch(`http://127.0.0.1:${port2}/api/invoices/${invoiceId}`, {
          headers: { 'X-API-Key': 'bootstrap-api-key-123' },
        })
      ).json();
      assert.equal(invoice.data.invoice.status, 'paid');
      assert.equal(invoice.data.invoice.transaction_id, transactionId);

      const retry = await (
        await fetch(`http://127.0.0.1:${port2}/check-payment`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': 'bootstrap-api-key-123' },
          body: JSON.stringify({ amount: 13000, invoiceId }),
        })
      ).json();
      assert.equal(retry.paid, false, 'the same payment must not be credited again after restart');
    } finally {
      await restarted.stop('SIGTERM');
    }
  });

  await t.test('npm run db:migrate is safe to run twice', async () => {
    const script = path.join(repoRoot, 'scripts', 'migrate.js');
    const run = () =>
      new Promise((resolve, reject) => {
        execFile(
          process.execPath,
          [script],
          {
            cwd: repoRoot,
            env: { PATH: process.env.PATH, ...env },
          },
          (error, stdout, stderr) => {
            if (error) reject(new Error(`${error.message}\n${stderr}`));
            else resolve({ stdout, stderr });
          }
        );
      });

    const first = await run();
    assert.match(first.stdout, /Skema sudah terbaru|migrasi diterapkan/);
    const second = await run();
    assert.match(second.stdout, /Skema sudah terbaru/);
  });
});

test('entrypoint refuses to start with an invalid DATABASE_URL', { skip }, async () => {
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        PORT: '0',
        API_KEY: 'x',
        SHOPEE_TOKEN: TEST_SHOPEE_TOKEN,
        DATABASE_URL: 'mysql://not-a-postgres-url',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('exit', (code) => resolve({ code, out }));
  });
  assert.equal(result.code, 1);
  assert.match(result.out, /DATABASE_URL must use the postgresql:\/\/ scheme/);
});
