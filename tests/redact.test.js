'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRedactor, redactDatabaseUrl, databasePassword } = require('../src/redact');

test('createRedactor masks every configured secret', () => {
  const redact = createRedactor(['api-key-abcdef', 'B:shopee-token-123456', 'super-secret-db-pass']);
  const output = redact(
    'failed: api-key-abcdef / B:shopee-token-123456 / postgres://user:super-secret-db-pass@host/db'
  );
  assert.ok(!output.includes('api-key-abcdef'));
  assert.ok(!output.includes('B:shopee-token-123456'));
  assert.ok(!output.includes('super-secret-db-pass'));
  assert.ok(output.includes('***'));
});

test('redactDatabaseUrl hides the password but keeps host and database', () => {
  const masked = redactDatabaseUrl('postgresql://neondb_owner:s3cr3t-pass@ep-x.aws.neon.tech/neondb?sslmode=require');
  assert.ok(!masked.includes('s3cr3t-pass'));
  assert.ok(masked.includes('ep-x.aws.neon.tech'));
  assert.ok(masked.includes('neondb'));
  assert.ok(masked.includes('***'));
});

test('redactDatabaseUrl handles invalid input without throwing', () => {
  assert.equal(redactDatabaseUrl(''), '<DATABASE_URL not set>');
  assert.equal(redactDatabaseUrl('not a url'), '<unparseable DATABASE_URL>');
});

test('databasePassword extracts (and URL-decodes) the password for redaction', () => {
  assert.equal(databasePassword('postgresql://user:p%40ssword@host/db'), 'p@ssword');
  assert.equal(databasePassword('postgresql://user@host/db'), '');
  assert.equal(databasePassword(''), '');
  assert.equal(databasePassword('not a url'), '');
});
