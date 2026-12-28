'use strict';

/**
 * Secret redaction helpers.
 *
 * The gateway handles several secrets (DATABASE_URL password, API_KEY,
 * SHOPEE_TOKEN, TELEGRAM_BOT_TOKEN). Nothing in this project may write them to
 * stdout, to the in-memory log ring buffer (/api/logs) or to HTTP error
 * responses. Every log line and error message that can contain external input
 * is passed through a redactor built here.
 */

const MIN_SECRET_LENGTH = 4;

/**
 * Build a function that replaces every occurrence of the given secrets with
 * "***". Longer secrets are replaced first so a short secret cannot partially
 * mangle a longer one.
 */
function createRedactor(secrets) {
  const list = (Array.isArray(secrets) ? secrets : [secrets])
    .filter((s) => typeof s === 'string' && s.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);

  return function redact(value) {
    let text = value instanceof Error ? value.message : String(value == null ? '' : value);
    for (const secret of list) {
      text = text.split(secret).join('***');
    }
    return text;
  };
}

/**
 * Mask the password (and any credential-like query params) of a PostgreSQL
 * connection string so it can be logged or printed at startup. Returns a
 * constant placeholder when the string cannot be parsed.
 */
function redactDatabaseUrl(connectionString) {
  if (!connectionString) return '<DATABASE_URL not set>';
  try {
    const url = new URL(connectionString);
    if (url.password) url.password = '***';
    for (const key of ['password', 'pass', 'token', 'sslpassword']) {
      if (url.searchParams.has(key)) url.searchParams.set(key, '***');
    }
    return url.toString();
  } catch (_err) {
    return '<unparseable DATABASE_URL>';
  }
}

/**
 * Extract the password of a PostgreSQL connection string so it can be added to
 * the redaction list (the full URL alone would not mask a bare password that a
 * driver error might echo).
 */
function databasePassword(connectionString) {
  if (!connectionString) return '';
  try {
    const url = new URL(connectionString);
    return url.password ? decodeURIComponent(url.password) : '';
  } catch (_err) {
    return '';
  }
}

module.exports = { createRedactor, redactDatabaseUrl, databasePassword, MIN_SECRET_LENGTH };
