'use strict';

/**
 * Environment configuration for the gateway.
 *
 * All values come from process.env (loaded from .env by server.js / scripts).
 * No credential, token or connection string is ever hardcoded here.
 */
function loadConfig(env = process.env) {
  const parseBool = (value, defaultValue) => {
    if (value === undefined || value === null || value === '') return defaultValue;
    return !['false', '0', 'no', 'off'].includes(String(value).toLowerCase());
  };

  return {
    port: Number(env.PORT) || 4000,

    // --- ShopeePay gateway settings (unchanged semantics) ---
    apiKey: env.API_KEY || '',
    shopeeToken: env.SHOPEE_TOKEN || '',
    qrisStatic: env.QRIS_STATIC || '',
    // Override only for testing / mocking. Defaults to the official endpoint.
    shopeeApiBaseUrl: (env.SHOPEEPAY_API_BASE_URL || 'https://shopeepay.shopee.co.id').replace(/\/+$/, ''),
    tokenCheckIntervalMs: Number(env.TOKEN_CHECK_INTERVAL_MS) || 300000,

    // --- Telegram (optional) ---
    telegramBotToken: env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: env.TELEGRAM_CHAT_ID || '',

    // --- PostgreSQL / Neon ---
    databaseUrl: env.DATABASE_URL || '',
    autoMigrate: parseBool(env.DB_AUTO_MIGRATE, true),
    dbPoolMax: Number(env.DB_POOL_MAX) || 5,
    dbConnectTimeoutMs: Number(env.DB_CONNECT_TIMEOUT_MS) || 10000,
    dbIdleTimeoutMs: Number(env.DB_IDLE_TIMEOUT_MS) || 30000,
    dbStatementTimeoutMs: Number(env.DB_STATEMENT_TIMEOUT_MS) || 15000,
  };
}

module.exports = { loadConfig };
