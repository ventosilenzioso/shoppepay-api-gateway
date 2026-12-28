'use strict';

/**
 * Express application factory for the ShopeePay API Gateway.
 *
 * Every route, response shape and workflow of the original gateway is preserved.
 * The only behavioural change is where transaction state lives: the two
 * in-memory Maps (dynamic QRIS store and used-transaction-id set) are replaced
 * by PostgreSQL (`invoices` and `payment_transactions` tables) through
 * src/store.js. ShopeePay itself is still only read, never modified.
 */

const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');

const { generateDynamicQRIS } = require('./qris');
const store = require('./store');
const { createRedactor, databasePassword } = require('./redact');
const { pingDatabase } = require('./db');

const STATUS_MAP = { 1: 'pending', 2: 'failed', 3: 'success', 4: 'refunded', 5: 'expired' };
const WIB_OFFSET_MINUTES = 420; // Asia/Jakarta (UTC+7), same constant as the original gateway
const QRIS_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MAX_LOGS = 100;

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0',
  'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:127.0) Gecko/20100101 Firefox/127.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
];

function randomUA() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** Format an epoch (seconds) as "YYYY-MM-DD HH:MM:SS" in WIB, like the original. */
function formatWibFromEpochSeconds(epochSeconds) {
  const date = new Date((Number(epochSeconds) + WIB_OFFSET_MINUTES * 60) * 1000);
  return (
    date.getUTCFullYear() +
    '-' +
    pad2(date.getUTCMonth() + 1) +
    '-' +
    pad2(date.getUTCDate()) +
    ' ' +
    pad2(date.getUTCHours()) +
    ':' +
    pad2(date.getUTCMinutes()) +
    ':' +
    pad2(date.getUTCSeconds())
  );
}

/** Format a Date as "YYYY-MM-DD HH:MM:SS" in WIB. */
function formatWibFromDate(date) {
  return formatWibFromEpochSeconds(Math.floor(new Date(date).getTime() / 1000));
}

/** Original transaction formatter: amount as integer, mapped status, WIB time. */
function formatTransaction(raw) {
  const amount = parseInt(String(raw.amount || '0').replace(/\./g, '').replace(/,/g, ''), 10) || 0;
  return {
    amount,
    status: STATUS_MAP[raw.status] || 'unknown_' + raw.status,
    time: formatWibFromEpochSeconds(raw.createTime),
  };
}

function createApp({ pool, config }) {
  if (!pool) throw new Error('createApp requires a PostgreSQL pool');
  if (!config) throw new Error('createApp requires a config object');

  const app = express();

  const redact = createRedactor([
    config.apiKey,
    config.shopeeToken,
    config.telegramBotToken,
    config.databaseUrl,
    databasePassword(config.databaseUrl),
  ]);

  // -------------------------------------------------------------------------
  // Runtime state that is intentionally volatile (not transaction data):
  //   - shopeeToken: updated via POST /update-token, falls back to .env on restart
  //   - tokenValid / tokenNotifSent: result of the last token probe
  //   - logs: last 100 diagnostic lines (GET /api/logs)
  // Invoices and claimed payments are stored in PostgreSQL.
  // -------------------------------------------------------------------------
  let shopeeToken = config.shopeeToken || '';
  let tokenValid = true;
  let tokenNotifSent = false;
  const logs = [];
  let tokenCheckTimer = null;

  function logEvent(level, message) {
    const timestamp = new Date().toISOString();
    const safe = redact(message);
    if (level === 'ERROR') {
      console.error(`[${timestamp}] [${level}] ${safe}`);
    } else if (level === 'WARN') {
      console.warn(`[${timestamp}] [${level}] ${safe}`);
    } else {
      console.log(`[${timestamp}] [${level}] ${safe}`);
    }
    logs.push({ timestamp, level, message: safe });
    if (logs.length > MAX_LOGS) {
      logs.shift();
    }
  }

  function apiKeyMiddleware(req, res, next) {
    const provided = req.headers['x-api-key'] || req.query.api_key;
    if (!provided || provided !== config.apiKey) {
      return res.status(401).json({ success: false, error: 'Invalid or missing API key' });
    }
    next();
  }

  function getReqToken(req) {
    return req.headers['x-shopee-token'] || shopeeToken;
  }

  /** 503 when PostgreSQL is unreachable/failing. Never leaks driver details. */
  function respondStorageUnavailable(res, context, err) {
    logEvent('ERROR', `Penyimpanan database gagal (${context}): ${err && err.message ? err.message : err}`);
    if (res.headersSent) return;
    res.status(503).json({
      success: false,
      error: 'Payment storage is temporarily unavailable, please retry',
    });
  }

  // -------------------------------------------------------------------------
  // ShopeePay upstream calls (read-only, unchanged from the original gateway)
  // -------------------------------------------------------------------------

  async function callShopeeAPI(startTime, endTime, pageSize, nextPosition, token = shopeeToken) {
    const body = {
      data: {
        metadata: { token, language: 'id', timezone: 'Asia/Jakarta' },
        pageSize,
        filter: { startTime, endTime, serviceList: [1, 3] },
        sorter: { field: 'createTime', order: 'descend' },
        next_position: nextPosition || '',
      },
    };
    const headers = {
      'Content-Type': 'application/json',
      Origin: 'https://partner.shopee.co.id',
      Referer: 'https://partner.shopee.co.id/',
      'User-Agent': randomUA(),
      'X-Timestamp-Ms': String(Date.now()),
    };
    const response = await axios.post(
      config.shopeeApiBaseUrl + '/merchant/v1/partner-web/get-transaction-list',
      body,
      { headers, timeout: 20000 }
    );
    return response.data;
  }

  async function callShopeeDetailAPI(orderSn, token = shopeeToken) {
    const body = {
      data: {
        metadata: { token, language: 'id', timezone: 'Asia/Jakarta' },
        order_sn: orderSn,
      },
    };
    const headers = {
      'Content-Type': 'application/json',
      Origin: 'https://partner.shopee.co.id',
      Referer: 'https://partner.shopee.co.id/',
      'User-Agent': randomUA(),
      'X-Timestamp-Ms': String(Date.now()),
    };
    const response = await axios.post(
      config.shopeeApiBaseUrl + '/merchant/v1/partner-web/get-transaction-detail',
      body,
      { headers, timeout: 20000 }
    );
    return response.data;
  }

  /**
   * Optional Telegram alert. Fire-and-forget best effort: a Telegram failure
   * (bad token, network down, rate limit) must never affect payment
   * verification or persistence.
   */
  async function sendTelegramNotif(text) {
    if (!config.telegramBotToken || !config.telegramChatId) {
      console.log('[TELEGRAM] Bot token atau chat ID belum diset');
      return;
    }
    const url = 'https://api.telegram.org/bot' + config.telegramBotToken + '/sendMessage';
    try {
      await axios.post(
        url,
        { chat_id: config.telegramChatId, text, parse_mode: 'HTML' },
        { timeout: 10000 }
      );
      console.log('[TELEGRAM] Notif sent');
    } catch (err) {
      console.error('[TELEGRAM] Send failed:', redact(err && err.message ? err.message : err));
    }
  }

  async function checkToken() {
    const now = Math.floor(Date.now() / 1000);
    const startTime = now - 3600;
    try {
      const response = await callShopeeAPI(startTime, now, 1, '');
      if (!response || response.code !== 0) {
        const msg = response ? response.msg : 'Invalid response format';
        logEvent('ERROR', 'Token invalid: ' + msg);
        tokenValid = false;
        if (!tokenNotifSent) {
          await sendTelegramNotif(
            '⚠️ <b>Shopee API</b>\n\nToken invalid: ' + msg + '\n\nUpdate token via POST /update-token'
          );
          tokenNotifSent = true;
        }
        return;
      }
      logEvent('INFO', 'Token valid');
      tokenValid = true;
      tokenNotifSent = false;
    } catch (err) {
      logEvent('ERROR', 'Token check failed: ' + (err && err.message ? err.message : err));
      tokenValid = false;
      if (!tokenNotifSent) {
        await sendTelegramNotif(
          '⚠️ <b>Shopee API</b>\n\nToken error: ' +
            (err && err.message ? err.message : err) +
            '\n\nUpdate token via POST /update-token'
        );
        tokenNotifSent = true;
      }
    }
  }

  function startTokenChecker() {
    if (tokenCheckTimer) return tokenCheckTimer;
    checkToken();
    tokenCheckTimer = setInterval(checkToken, config.tokenCheckIntervalMs || 300000);
    if (tokenCheckTimer.unref) tokenCheckTimer.unref();
    return tokenCheckTimer;
  }

  function stopTokenChecker() {
    if (tokenCheckTimer) {
      clearInterval(tokenCheckTimer);
      tokenCheckTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Middleware (unchanged)
  // -------------------------------------------------------------------------
  app.use(cors({ origin: '*', credentials: true }));
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.set('trust proxy', 1)

  // -------------------------------------------------------------------------
  // Routes
  // -------------------------------------------------------------------------

  app.get('/api/health', (req, res) => {
    res.json({
      success: true,
      message: 'ShopeePay API Service is running',
      timestamp: new Date().toISOString(),
    });
  });

  // New (persistence layer): database readiness probe for deploy platforms.
  app.get('/api/health/db', async (req, res) => {
    try {
      const { latencyMs } = await pingDatabase(pool);
      res.json({ success: true, data: { database: 'connected', latency_ms: latencyMs } });
    } catch (err) {
      logEvent('ERROR', 'Database health check failed: ' + (err && err.message ? err.message : err));
      res.status(503).json({ success: false, error: 'Database unavailable' });
    }
  });

  app.post('/update-token', apiKeyMiddleware, (req, res) => {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ success: false, error: 'Provide token in body' });
    }
    shopeeToken = token;
    logEvent('INFO', 'Token updated via API');
    res.json({ success: true, data: { message: 'Token updated' } });
  });

  app.get('/token-status', apiKeyMiddleware, (req, res) => {
    res.json({
      success: tokenValid,
      data: {
        token_status: tokenValid ? 'valid' : 'invalid',
        message: tokenValid
          ? 'Token is working'
          : 'Token expired/invalid. Please update via POST /update-token',
      },
    });
  });

  app.post('/create-qris', apiKeyMiddleware, async (req, res) => {
    const { amount } = req.body;
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, error: 'Provide valid amount (positive integer)' });
    }

    let payload;
    try {
      payload = generateDynamicQRIS(config.qrisStatic, amount);
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }

    const id = crypto.randomBytes(4).toString('hex');
    const expiresAt = new Date(Date.now() + QRIS_TTL_MS);

    try {
      await store.createInvoice(pool, { id, amount, qrisPayload: payload, expiresAt });
    } catch (err) {
      return respondStorageUnavailable(res, 'create-qris', err);
    }

    const host = req.get('host');
    const protocol = req.protocol;
    const qrisUrl = protocol + '://' + host + '/qr/' + id;

    res.json({
      success: true,
      data: {
        qris_url: qrisUrl,
        amount,
        expires_at: formatWibFromDate(expiresAt),
        expires_in: '15 menit',
      },
    });
  });

  // Public QR endpoint, unchanged: same 404/410/302 semantics, now backed by
  // PostgreSQL so an existing QR link keeps working after a restart.
  app.get('/qr/:id', async (req, res) => {
    const id = req.params.id;
    let invoice;
    try {
      invoice = await store.getInvoice(pool, id);
    } catch (err) {
      logEvent('ERROR', 'Gagal membaca invoice ' + id + ': ' + (err && err.message ? err.message : err));
      return res.status(503).send('Service temporarily unavailable');
    }

    if (!invoice) {
      return res.status(404).send('QR not found');
    }
    if (Date.now() > new Date(invoice.expires_at).getTime()) {
      try {
        await store.markInvoiceExpired(pool, id);
      } catch (err) {
        logEvent('WARN', 'Gagal menandai invoice ' + id + ' kedaluwarsa: ' + (err && err.message ? err.message : err));
      }
      return res.status(410).send('QR expired');
    }

    const imageUrl =
      'https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=' + encodeURIComponent(invoice.qris_payload);
    res.redirect(302, imageUrl);
  });

  app.get('/transactions', apiKeyMiddleware, async (req, res) => {
    const now = Math.floor(Date.now() / 1000);
    let startTime = parseInt(req.query.startTime, 10);
    let endTime = parseInt(req.query.endTime, 10);
    let pageSize = parseInt(req.query.pageSize, 10);
    const nextPosition = req.query.next_position || '';

    if (Number.isNaN(startTime) || startTime === 0) startTime = now - 259200;
    if (Number.isNaN(endTime) || endTime === 0) endTime = now;
    if (Number.isNaN(pageSize) || pageSize === 0) pageSize = 10;

    const token = getReqToken(req);
    try {
      const response = await callShopeeAPI(startTime, endTime, pageSize, nextPosition, token);
      if (!response) {
        return res.status(500).json({ success: false, error: 'Empty response from ShopeePay API' });
      }
      if (response.code !== 0) {
        return res.status(400).json({
          success: false,
          error: response.msg || 'API error code ' + response.code,
        });
      }

      const list = (response.data && response.data.list) || [];
      const transactions = [];
      for (const item of list) {
        const formatted = formatTransaction(item);
        try {
          const detail = await callShopeeDetailAPI(item.displayTransactionId || item.transactionId, token);
          if (detail && detail.code === 0 && detail.data) {
            formatted.issuer = detail.data.issuer;
          }
        } catch (err) {
          logEvent(
            'ERROR',
            'Error checking detail for ' + item.transactionId + ': ' + (err && err.message ? err.message : err)
          );
        }
        transactions.push(formatted);
      }

      res.json({
        success: true,
        total_amount: (response.data && response.data.totalNetSales) || '0',
        data: { transactions },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/transactions/all', apiKeyMiddleware, async (req, res) => {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();
    // Start of the month in WIB (UTC+7), expressed as a UTC timestamp.
    const monthStartWib = new Date(Date.UTC(year, month, 1, 0, 0, 0) - 25200000);
    const startEpoch = Math.floor(monthStartWib.getTime() / 1000);
    const endEpoch = Math.floor(now.getTime() / 1000);
    const transactions = [];
    let nextPosition = '';
    const pageSize = 100;
    const token = getReqToken(req);

    try {
      while (true) {
        const response = await callShopeeAPI(startEpoch, endEpoch, pageSize, nextPosition, token);
        if (!response) {
          return res.status(500).json({ success: false, error: 'Empty response from ShopeePay API' });
        }
        if (response.code !== 0) {
          return res.status(400).json({
            success: false,
            error: response.msg || 'API error code ' + response.code,
          });
        }

        const list = (response.data && response.data.list) || [];
        for (const item of list) {
          const formatted = formatTransaction(item);
          try {
            const detail = await callShopeeDetailAPI(item.displayTransactionId || item.transactionId, token);
            if (detail && detail.code === 0 && detail.data) {
              formatted.issuer = detail.data.issuer;
            }
          } catch (err) {
            logEvent(
              'ERROR',
              'Error checking detail for ' + item.transactionId + ': ' + (err && err.message ? err.message : err)
            );
          }
          transactions.push(formatted);
        }

        if (!response.data || !response.data.next_position || list.length < pageSize) {
          break;
        }
        nextPosition = response.data.next_position;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }

      const periodStart = new Date(monthStartWib.getTime() + 25200000);
      const periodEnd = new Date(now.getTime() + 25200000);
      const period =
        periodStart.getUTCFullYear() +
        '-' +
        pad2(periodStart.getUTCMonth() + 1) +
        '-' +
        pad2(periodStart.getUTCDate()) +
        ' s/d ' +
        periodEnd.getUTCFullYear() +
        '-' +
        pad2(periodEnd.getUTCMonth() + 1) +
        '-' +
        pad2(periodEnd.getUTCDate());

      res.json({
        success: true,
        total_amount: String(transactions.length),
        data: {
          period,
          total_count: transactions.length,
          transactions,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post('/check-payment', apiKeyMiddleware, async (req, res) => {
    const { amount, startTime } = req.body;
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, error: 'Provide valid amount (positive integer)' });
    }

    // Optional, additive field: link the claimed payment to an invoice created
    // by POST /create-qris. Existing callers that send only { amount, startTime }
    // keep the exact previous behaviour.
    const invoiceIdRaw = req.body.invoiceId !== undefined ? req.body.invoiceId : req.body.invoice_id;
    let invoice = null;
    if (invoiceIdRaw !== undefined && invoiceIdRaw !== null && String(invoiceIdRaw).trim() !== '') {
      const invoiceId = String(invoiceIdRaw).trim();
      try {
        invoice = await store.getInvoice(pool, invoiceId);
      } catch (err) {
        return respondStorageUnavailable(res, 'check-payment:invoice-lookup', err);
      }
      if (!invoice) {
        return res.status(400).json({ success: false, error: 'Invoice not found' });
      }
      if (Number(invoice.amount) !== Number(amount)) {
        return res.status(400).json({ success: false, error: 'Invoice amount does not match request amount' });
      }
      if (invoice.status === store.INVOICE_STATUS.PAID) {
        logEvent('WARN', 'Invoice ' + invoiceId + ' sudah lunas (transaksi ' + invoice.transaction_id + ').');
        return res.json({ success: true, paid: false });
      }
    }

    const token = getReqToken(req);
    const nowEpoch = Math.floor(Date.now() / 1000);
    let windowStart = parseInt(startTime, 10);
    if (Number.isNaN(windowStart) || windowStart === 0) {
      windowStart = nowEpoch - 1800;
    }

    logEvent(
      'INFO',
      'Memulai pengecekan pembayaran stateless. Nominal: Rp ' +
        amount +
        ', Waktu Mulai: ' +
        new Date(windowStart * 1000).toISOString() +
        (invoice ? ', Invoice: ' + invoice.id : '')
    );

    try {
      const response = await callShopeeAPI(windowStart, nowEpoch, 50, '', token);
      if (!response) {
        logEvent('ERROR', 'Respons dari ShopeePay API kosong.');
        return res.status(500).json({ success: false, error: 'Empty response from ShopeePay API' });
      }
      if (response.code !== 0) {
        logEvent('ERROR', 'API ShopeePay mengembalikan kode ' + response.code + ': ' + response.msg);
        return res.status(400).json({
          success: false,
          error: response.msg || 'API error code ' + response.code,
        });
      }

      const list = (response.data && response.data.list) || [];
      const wantedAmount = Number(amount);

      // Same matching rules as the original gateway (status 3 = success, exact
      // amount, created inside the requested window), minus the in-memory
      // "already used" Map which is replaced by the database below.
      const candidates = list.filter((entry) => {
        const entryAmount =
          parseInt(String(entry.amount || '0').replace(/\./g, '').replace(/,/g, ''), 10) || 0;
        return entry.status === 3 && entryAmount === wantedAmount && entry.createTime >= windowStart;
      });

      if (candidates.length === 0) {
        logEvent('INFO', 'Pengecekan selesai. Nominal Rp ' + amount + ' BELUM ditemukan.');
        return res.json({ success: true, paid: false });
      }

      const candidateIds = candidates
        .map((entry) => entry.transactionId || entry.displayTransactionId)
        .filter((id) => id !== undefined && id !== null && String(id) !== '')
        .map(String);

      let alreadyClaimed;
      try {
        alreadyClaimed = await store.findClaimedTransactionIds(pool, candidateIds);
      } catch (err) {
        return respondStorageUnavailable(res, 'check-payment:lookup-claimed', err);
      }

      for (const candidate of candidates) {
        const rawTransactionId = candidate.transactionId || candidate.displayTransactionId;
        if (rawTransactionId === undefined || rawTransactionId === null || String(rawTransactionId) === '') {
          logEvent('WARN', 'Transaksi tanpa transactionId dilewati.');
          continue;
        }
        const transactionId = String(rawTransactionId);

        // Already claimed before this request? Skip the detail lookup entirely.
        if (alreadyClaimed.has(transactionId)) {
          continue;
        }

        logEvent('INFO', 'Pencocokan berhasil! Transaksi ditemukan: ' + transactionId + '. Mengambil detail...');
        const formatted = formatTransaction(candidate);
        try {
          const detail = await callShopeeDetailAPI(candidate.displayTransactionId || candidate.transactionId, token);
          if (detail && detail.code === 0 && detail.data) {
            formatted.issuer = detail.data.issuer;
          }
        } catch (err) {
          logEvent(
            'WARN',
            'Gagal mengambil detail transaksi ' +
              candidate.transactionId +
              ': ' +
              (err && err.message ? err.message : err)
          );
        }

        // THE commit point. The primary key on payment_transactions makes this
        // atomic across concurrent requests, retries and server instances.
        let claim;
        try {
          claim = await store.claimPayment(pool, {
            transactionId,
            invoiceId: invoice ? invoice.id : null,
            amount: formatted.amount,
            status: formatted.status,
            shopeeStatus: typeof candidate.status === 'number' ? candidate.status : null,
            transactedAt: candidate.createTime
              ? new Date(Number(candidate.createTime) * 1000).toISOString()
              : null,
            issuer: formatted.issuer || null,
            source: 'check-payment',
            rawPayload: candidate,
          });
        } catch (err) {
          return respondStorageUnavailable(res, 'check-payment:claim', err);
        }

        if (!claim.claimed) {
          if (claim.reason === 'invoice_already_paid') {
            logEvent('WARN', 'Invoice ' + invoice.id + ' sudah dibayar transaksi lain. Pembayaran tidak dikreditkan.');
            return res.json({ success: true, paid: false });
          }
          // 'duplicate_transaction' -> already credited (this or another request);
          // try the next matching transaction, exactly like the original loop
          // skipped ids that were already in usedTransactionIds.
          logEvent('INFO', 'Transaksi ' + transactionId + ' sudah pernah diklaim (' + claim.reason + ').');
          continue;
        }

        logEvent(
          'INFO',
          'Pembayaran terverifikasi lunas via ' + (formatted.issuer || 'ShopeePay/QRIS') + '.'
        );
        return res.json({
          success: true,
          paid: true,
          transaction: {
            transactionId: rawTransactionId,
            amount: formatted.amount,
            status: formatted.status,
            time: formatted.time,
            issuer: formatted.issuer || 'QRIS / ShopeePay',
          },
        });
      }

      logEvent('INFO', 'Semua transaksi kandidat sudah pernah diklaim. paid: false.');
      return res.json({ success: true, paid: false });
    } catch (err) {
      logEvent('ERROR', 'Pengecekan gagal karena exception: ' + (err && err.message ? err.message : err));
      res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get('/api/logs', apiKeyMiddleware, (req, res) => {
    res.json({ success: true, data: { logs } });
  });

  // New (persistence layer): read-only inspection of stored records.
  app.get('/api/invoices/:id', apiKeyMiddleware, async (req, res) => {
    try {
      const invoice = await store.getInvoice(pool, req.params.id);
      if (!invoice) return res.status(404).json({ success: false, error: 'Invoice not found' });
      res.json({ success: true, data: { invoice } });
    } catch (err) {
      return respondStorageUnavailable(res, 'get-invoice', err);
    }
  });

  app.get('/api/payments/:transactionId', apiKeyMiddleware, async (req, res) => {
    try {
      const payment = await store.getPayment(pool, req.params.transactionId);
      if (!payment) return res.status(404).json({ success: false, error: 'Payment not found' });
      res.json({ success: true, data: { payment } });
    } catch (err) {
      return respondStorageUnavailable(res, 'get-payment', err);
    }
  });

  app.get('/', (req, res) => {
    res.send('Shoppe API Running');
  });

  return { app, logEvent, startTokenChecker, stopTokenChecker, getLogs: () => logs };
}

module.exports = { createApp, formatTransaction, formatWibFromEpochSeconds };
