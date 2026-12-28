'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'db', 'migrations');
const MIGRATION_LOCK_KEY = 'shoppepay_api_gateway_schema_migrations';

/**
 * Parse a standard PostgreSQL connection string (Neon format:
 * postgresql://user:password@host/dbname?sslmode=require) into a node-postgres
 * config object.
 *
 * Unknown query parameters (for example `channel_binding`, which Neon appends
 * to its connection strings but node-postgres does not implement) are ignored
 * instead of failing the connection.
 */
function parseConnectionString(connectionString) {
  if (!connectionString || typeof connectionString !== 'string') {
    throw new Error('DATABASE_URL is not set');
  }

  let url;
  try {
    url = new URL(connectionString);
  } catch (_err) {
    throw new Error('DATABASE_URL is not a valid PostgreSQL connection string');
  }

  if (!/^postgres(ql)?:$/.test(url.protocol)) {
    throw new Error('DATABASE_URL must use the postgresql:// scheme');
  }

  const params = url.searchParams;
  const hostParam = params.get('host');
  const host = hostParam || decodeURIComponent(url.hostname) || '';
  if (!host) {
    throw new Error('DATABASE_URL does not contain a host');
  }
  const port = Number(params.get('port') || url.port || 5432);
  const database = decodeURIComponent(url.pathname.replace(/^\//, '')) || undefined;
  const user = url.username ? decodeURIComponent(url.username) : process.env.PGUSER || undefined;
  const password = url.password ? decodeURIComponent(url.password) : undefined;

  const sslmode = String(params.get('sslmode') || process.env.PGSSLMODE || '').toLowerCase();
  const isLocalHost =
    host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.startsWith('/');

  let ssl;
  if (sslmode === 'disable') {
    ssl = false;
  } else if (sslmode === 'verify-full' || sslmode === 'verify-ca') {
    ssl = { rejectUnauthorized: true };
  } else if (sslmode === 'require' || sslmode === 'prefer' || sslmode === 'allow') {
    // Neon requires TLS; its certificate is issued by a public CA, but the
    // default here mirrors `sslmode=require` (encrypt without strict CA checks).
    // Use sslmode=verify-full to enforce full certificate validation.
    ssl = { rejectUnauthorized: false };
  } else {
    ssl = isLocalHost ? false : { rejectUnauthorized: false };
  }

  return { host, port, user, password, database, ssl };
}

/**
 * Human readable connection target without credentials, for startup logs.
 */
function describeTarget(connectionString) {
  try {
    const parsed = parseConnectionString(connectionString);
    return `${parsed.host}:${parsed.port}/${parsed.database || '(default)'}`;
  } catch (_err) {
    return '<unknown>';
  }
}

/**
 * Create the shared pg Pool.
 *
 * The pool is deliberately small: this gateway serves low-volume, short-lived
 * queries and Neon's serverless endpoints limit concurrent connections.
 * `pool.on('error')` prevents an idle-client failure from crashing the process.
 */
function createPool(connectionString, options = {}) {
  const parsed = parseConnectionString(connectionString);
  const pool = new Pool({
    host: parsed.host,
    port: parsed.port,
    user: parsed.user,
    password: parsed.password,
    database: parsed.database,
    ssl: parsed.ssl,
    application_name: 'shoppepay-api-gateway',
    max: options.max || Number(process.env.DB_POOL_MAX) || 5,
    idleTimeoutMillis: options.idleTimeoutMillis || Number(process.env.DB_IDLE_TIMEOUT_MS) || 30000,
    connectionTimeoutMillis: options.connectionTimeoutMillis || Number(process.env.DB_CONNECT_TIMEOUT_MS) || 10000,
    statement_timeout: options.statementTimeoutMillis || Number(process.env.DB_STATEMENT_TIMEOUT_MS) || 15000,
    allowExitOnIdle: false,
  });

  pool.on('error', (err) => {
    // Idle client errors are expected on serverless databases that drop
    // connections. Never include the connection string here.
    console.error(`[DB] idle client error: ${err && err.message ? err.message : err}`);
  });

  return pool;
}

/**
 * Apply every pending SQL migration inside one transaction.
 *
 * - `pg_advisory_xact_lock` serialises concurrent instances (safe with Neon's
 *   transaction-mode pooler because the lock is released on COMMIT/ROLLBACK).
 * - Applied versions + checksums are stored in `schema_migrations`, so a re-run
 *   is a no-op and an edited, already-applied migration is rejected loudly.
 * - Each migration file is also written with IF NOT EXISTS, so running the SQL
 *   by hand is harmless as well.
 *
 * @returns {Promise<{applied: number, total: number, versions: string[]}>}
 */
async function runMigrations(pool, options = {}) {
  const dir = options.dir || MIGRATIONS_DIR;
  const log = options.log || (() => {});

  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  } catch (err) {
    throw new Error(`Cannot read migrations directory ${dir}: ${err.message}`);
  }

  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query('BEGIN');
    inTransaction = true;
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    TEXT PRIMARY KEY,
        checksum   TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const { rows } = await client.query('SELECT version, checksum FROM schema_migrations');
    const applied = new Map(rows.map((r) => [r.version, r.checksum]));
    const versions = [];

    for (const file of files) {
      const version = file.replace(/\.sql$/, '');
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');

      if (applied.has(version)) {
        if (applied.get(version) !== checksum) {
          throw new Error(
            `Migration ${version} changed after it was applied (checksum mismatch); ` +
              'create a new migration file instead of editing an applied one'
          );
        }
        continue;
      }

      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [version, checksum]);
      versions.push(version);
      log(`applied migration ${version}`);
    }

    await client.query('COMMIT');
    inTransaction = false;
    return { applied: versions.length, total: files.length, versions };
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query('ROLLBACK');
      } catch (_rollbackErr) {
        /* connection already broken; the original error is what matters */
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Cheap connectivity probe used by startup, /api/health/db and tests.
 */
async function pingDatabase(pool) {
  const startedAt = process.hrtime.bigint();
  await pool.query('SELECT 1');
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  return { latencyMs: Math.round(elapsedMs * 100) / 100 };
}

/** Close the pool without throwing, used by graceful shutdown paths. */
async function closePool(pool) {
  if (!pool) return;
  try {
    await pool.end();
  } catch (err) {
    console.error(`[DB] error while closing pool: ${err && err.message ? err.message : err}`);
  }
}

module.exports = {
  MIGRATIONS_DIR,
  parseConnectionString,
  describeTarget,
  createPool,
  runMigrations,
  pingDatabase,
  closePool,
};
