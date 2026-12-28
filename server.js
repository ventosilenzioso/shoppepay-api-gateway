'use strict';

/**
 * ShopeePay API Gateway - entrypoint.
 *
 * Startup sequence:
 *   1. load .env
 *   2. validate DATABASE_URL and create the pg pool
 *   3. verify connectivity, then run pending SQL migrations (idempotent)
 *   4. start HTTP server and the optional Shopee token checker
 *   5. on SIGTERM/SIGINT: stop accepting requests, close the pool, exit 0
 */

require('dotenv').config();

const { loadConfig } = require('./src/config');
const { createPool, runMigrations, describeTarget, closePool } = require('./src/db');
const { createApp } = require('./src/app');
const { createRedactor, databasePassword } = require('./src/redact');

const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10000;

function printBanner(config) {
  console.log('ShopeePay API (express) running at http://localhost:' + config.port);
  console.log('Endpoints:');
  console.log('  POST /update-token       - Update ShopeeToken');
  console.log('  GET  /token-status       - Check ShopeeToken Validity status');
  console.log('  POST /create-qris        - Generate Dynamic QRIS from static template');
  console.log('  GET  /qr/:id             - Fetch Dynamic QRIS Image Redirect');
  console.log('  GET  /transactions       - Fetch transactions list');
  console.log('  GET  /transactions/all   - Fetch all transactions of the month');
  console.log('  POST /check-payment      - Verify payment and claim it in PostgreSQL');
  console.log('  GET  /api/invoices/:id   - Read a stored invoice');
  console.log('  GET  /api/payments/:txid - Read a stored payment claim');
  console.log('  GET  /api/health/db      - Database connectivity probe');
  console.log('  GET  /api/logs           - Last 100 log lines');
}

function installProcessHandlers({ server, pool, app, redact }) {
  let shuttingDown = false;

  const shutdown = (signal, exitCode) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[${new Date().toISOString()}] [INFO] ${signal} received, shutting down gracefully...`);

    const forceExit = setTimeout(() => {
      console.error(`[${new Date().toISOString()}] [ERROR] Graceful shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms`);
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    if (forceExit.unref) forceExit.unref();

    if (app && typeof app.stopTokenChecker === 'function') {
      app.stopTokenChecker();
    }

    const finish = async () => {
      await closePool(pool);
      clearTimeout(forceExit);
      console.log(`[${new Date().toISOString()}] [INFO] Shutdown complete`);
      process.exit(exitCode);
    };

    if (!server) {
      finish();
      return;
    }

    // Stop accepting new connections, let in-flight requests finish.
    server.close((err) => {
      if (err) {
        console.error(`[${new Date().toISOString()}] [ERROR] HTTP server close error: ${redact(err.message)}`);
      }
      finish();
    });

    // Keep-alive sockets can delay server.close(); drop idle ones immediately.
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('SIGINT', () => shutdown('SIGINT', 0));

  process.on('unhandledRejection', (reason) => {
    const message = reason && reason.message ? reason.message : String(reason);
    console.error(`[${new Date().toISOString()}] [ERROR] Unhandled rejection: ${redact(message)}`);
  });

  process.on('uncaughtException', (err) => {
    console.error(`[${new Date().toISOString()}] [ERROR] Uncaught exception: ${redact(err && err.message ? err.message : err)}`);
    shutdown('uncaughtException', 1);
  });
}

async function bootstrap(env = process.env) {
  const config = loadConfig(env);
  const redact = createRedactor([
    config.apiKey,
    config.shopeeToken,
    config.telegramBotToken,
    config.databaseUrl,
    databasePassword(config.databaseUrl),
  ]);

  if (!config.databaseUrl) {
    console.error('[ERROR] DATABASE_URL belum diset. Salin .env.example ke .env dan isi connection string Neon PostgreSQL.');
    process.exit(1);
  }

  let pool;
  try {
    pool = createPool(config.databaseUrl);
  } catch (err) {
    console.error(`[ERROR] Konfigurasi database tidak valid: ${redact(err.message)}`);
    process.exit(1);
  }

  try {
    await pool.query('SELECT 1');
  } catch (err) {
    console.error(
      `[ERROR] Tidak dapat terhubung ke PostgreSQL (${describeTarget(config.databaseUrl)}): ${redact(err.message)}`
    );
    await closePool(pool);
    process.exit(1);
  }

  console.log(`[INFO] Database terhubung: ${describeTarget(config.databaseUrl)}`);

  if (config.autoMigrate) {
    try {
      const result = await runMigrations(pool, {
        log: (message) => console.log(`[INFO] [migrasi] ${message}`),
      });
      console.log(
        result.applied > 0
          ? `[INFO] Migrasi diterapkan: ${result.versions.join(', ')}`
          : `[INFO] Skema database sudah terbaru (${result.total} migrasi)`
      );
    } catch (err) {
      console.error(`[ERROR] Migrasi database gagal: ${redact(err.message)}`);
      await closePool(pool);
      process.exit(1);
    }
  } else {
    console.log('[INFO] DB_AUTO_MIGRATE=false, migrasi otomatis dilewati (jalankan "npm run db:migrate")');
  }

  const app = createApp({ pool, config });
  const server = app.app.listen(config.port, () => {
    printBanner(config);
    if (config.shopeeToken && config.apiKey) {
      app.startTokenChecker();
    } else {
      console.warn('WARNING: SHOPEE_TOKEN and API_KEY must be set in .env to run checks.');
    }
  });

  server.on('error', (err) => {
    console.error(`[ERROR] HTTP server error: ${redact(err.message)}`);
  });

  installProcessHandlers({ server, pool, app, redact });
  return { server, pool, app, config };
}

if (require.main === module) {
  bootstrap().catch((err) => {
    console.error('[ERROR] Fatal startup error:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

module.exports = { bootstrap };
