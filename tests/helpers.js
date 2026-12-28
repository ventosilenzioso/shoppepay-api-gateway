'use strict';

const http = require('http');
const crypto = require('crypto');
const { once } = require('events');

const { createPool, runMigrations } = require('../src/db');
const { createApp } = require('../src/app');
const { buildTLV, crc16CCITT } = require('../src/qris');

const TEST_API_KEY = 'test-api-key-123456';
const TEST_SHOPEE_TOKEN = 'B:test-shopee-token-0000000000';

/**
 * Synthetic static QRIS built from scratch (no real merchant data) so the QRIS
 * tests never depend on a production payload.
 */
function makeStaticQris() {
  const merchantAccount = buildTLV([
    ['00', 'ID.CO.SHOPEE.WWW'],
    ['01', '936000000000000001'],
    ['02', '00000001'],
    ['03', 'UMI'],
  ]);
  const entries = [
    ['00', '01'],
    ['01', '12'],
    ['26', merchantAccount],
    ['52', '5722'],
    ['53', '360'],
    ['58', 'ID'],
    ['59', 'TEST MERCHANT'],
    ['60', 'JAKARTA'],
    ['61', '10110'],
  ];
  let body = buildTLV(entries);
  body += '6304';
  return body + crc16CCITT(body);
}

const SYNTHETIC_QRIS = makeStaticQris();

function testDatabaseUrl() {
  return process.env.TEST_DATABASE_URL || '';
}

function uniqueId(prefix = 'tx') {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
}

async function setupPool(databaseUrl, options = {}) {
  const pool = createPool(databaseUrl, { max: options.max || 10 });
  await runMigrations(pool);
  return pool;
}

/**
 * Mock ShopeePay partner API. Only the two read-only endpoints used by the
 * gateway are implemented; responses can be swapped per test via setList/setDetail.
 */
async function createMockShopee(options = {}) {
  const state = {
    listCalls: 0,
    detailCalls: 0,
    listHandler: options.list || (() => []),
    detailHandler: options.detail || (() => ({ issuer: 'Seabank' })),
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', async () => {
      let payload = {};
      try {
        payload = body ? JSON.parse(body) : {};
      } catch (_err) {
        payload = {};
      }

      let response;
      if (req.url.includes('/merchant/v1/partner-web/get-transaction-list')) {
        state.listCalls += 1;
        const list = await state.listHandler(payload);
        response = {
          code: 0,
          data: { list: Array.isArray(list) ? list : [], next_position: '', totalNetSales: '0' },
        };
      } else if (req.url.includes('/merchant/v1/partner-web/get-transaction-detail')) {
        state.detailCalls += 1;
        const orderSn = payload.data && payload.data.order_sn;
        const detail = await state.detailHandler(orderSn);
        response = { code: 0, data: detail };
      } else {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 404, msg: 'not found' }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    state,
    setList(handler) {
      state.listHandler = typeof handler === 'function' ? handler : () => handler;
    },
    setDetail(handler) {
      state.detailHandler = typeof handler === 'function' ? handler : () => handler;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Build a ShopeePay transaction row as returned by get-transaction-list. */
function makeShopeeTransaction(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const transactionId = overrides.transactionId || uniqueId('shopee');
  return {
    transactionId,
    displayTransactionId: transactionId,
    amount: '15000',
    status: 3,
    createTime: now,
    ...overrides,
  };
}

/**
 * Start the real Express app on an ephemeral port against the given pool.
 */
async function startTargetApp({ pool, shopeeBaseUrl, config = {} }) {
  const bundle = createApp({
    pool,
    config: {
      port: 0,
      apiKey: TEST_API_KEY,
      shopeeToken: TEST_SHOPEE_TOKEN,
      shopeeApiBaseUrl: shopeeBaseUrl || 'http://127.0.0.1:1',
      qrisStatic: SYNTHETIC_QRIS,
      telegramBotToken: '',
      telegramChatId: '',
      tokenCheckIntervalMs: 300000,
      databaseUrl: '',
      ...config,
    },
  });

  const server = bundle.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    bundle,
    async close() {
      bundle.stopTokenChecker();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Minimal fetch wrapper. */
async function api(baseUrl, path, options = {}) {
  const { method = 'GET', body, headers = {}, auth = true } = options;
  const finalHeaders = { 'Content-Type': 'application/json', ...headers };
  if (auth && !finalHeaders['X-API-Key'] && !finalHeaders['x-api-key']) {
    finalHeaders['X-API-Key'] = TEST_API_KEY;
  }
  const response = await fetch(baseUrl + path, {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_err) {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

/** A pool whose queries always fail, for testing behaviour without a database. */
function createFailingPool(message = 'database is down') {
  return {
    query: async () => {
      throw new Error(message);
    },
    connect: async () => {
      throw new Error(message);
    },
  };
}

/**
 * Start the real entrypoint (server.js) as a child process for end-to-end
 * startup / shutdown / migration tests.
 */
async function getFreePort() {
  const net = require('net');
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitForHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return response;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${url}${lastError ? `: ${lastError.message}` : ''}`);
}

module.exports = {
  TEST_API_KEY,
  TEST_SHOPEE_TOKEN,
  SYNTHETIC_QRIS,
  makeStaticQris,
  testDatabaseUrl,
  uniqueId,
  setupPool,
  createMockShopee,
  makeShopeeTransaction,
  startTargetApp,
  api,
  createFailingPool,
  getFreePort,
  waitForHttp,
};
