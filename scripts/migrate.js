#!/usr/bin/env node
'use strict';

/**
 * Standalone migration runner: `npm run db:migrate`
 *
 * Safe to run repeatedly and safe to run while the gateway is alive (it uses a
 * transaction-scoped advisory lock). Creates the schema on an empty Neon
 * database, does nothing when already up to date.
 */

require('dotenv').config();

const { loadConfig } = require('../src/config');
const { createPool, runMigrations, describeTarget, closePool } = require('../src/db');
const { createRedactor, databasePassword } = require('../src/redact');

async function main() {
  const config = loadConfig(process.env);
  const redact = createRedactor([config.databaseUrl, databasePassword(config.databaseUrl)]);
  if (!config.databaseUrl) {
    console.error('[ERROR] DATABASE_URL belum diset di environment / .env');
    process.exit(1);
  }

  const pool = createPool(config.databaseUrl, { max: 1 });
  try {
    await pool.query('SELECT 1');
    console.log(`[INFO] Terhubung ke ${describeTarget(config.databaseUrl)}`);
    const result = await runMigrations(pool, { log: (message) => console.log(`[INFO] ${message}`) });
    console.log(
      result.applied > 0
        ? `[INFO] Selesai. ${result.applied} migrasi diterapkan (${result.versions.join(', ')}).`
        : `[INFO] Selesai. Skema sudah terbaru (${result.total} migrasi).`
    );
  } finally {
    await closePool(pool);
  }
}

main().catch((err) => {
  console.error('[ERROR] Migrasi gagal:', err && err.message ? err.message : err);
  process.exit(1);
});
