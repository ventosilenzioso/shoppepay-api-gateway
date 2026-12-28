'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseTLV, buildTLV, crc16CCITT, generateDynamicQRIS } = require('../src/qris');
const { makeStaticQris } = require('./helpers');

test('parseTLV and buildTLV round-trip', () => {
  const entries = [
    ['00', '01'],
    ['53', '360'],
    ['59', 'TEST MERCHANT'],
  ];
  const encoded = buildTLV(entries);
  assert.deepEqual(parseTLV(encoded), entries);
});

test('crc16CCITT matches the EMVCo check value for "123456789"', () => {
  // Standard CRC-16/CCITT-FALSE check value for the ASCII string "123456789".
  assert.equal(crc16CCITT('123456789'), '29B1');
});

test('generateDynamicQRIS injects tag 54 and recomputes a valid CRC', () => {
  const staticQris = makeStaticQris();
  const dynamic = generateDynamicQRIS(staticQris, 15000);
  const entries = parseTLV(dynamic);

  const amount = entries.find(([tag]) => tag === '54');
  assert.ok(amount, 'tag 54 must be present');
  assert.equal(amount[1], '15000');

  // Tag 54 must sit right after tag 53 (transaction currency) per the original algorithm.
  const tags = entries.map(([tag]) => tag);
  assert.equal(tags.indexOf('54'), tags.indexOf('53') + 1);

  // The last 4 characters are the CRC of everything before them.
  const body = dynamic.slice(0, -4);
  assert.equal(dynamic.slice(-4), crc16CCITT(body));
  assert.ok(dynamic.startsWith(body.slice(0, -4) + '6304'));
});

test('generateDynamicQRIS replaces an existing amount instead of duplicating it', () => {
  const first = generateDynamicQRIS(makeStaticQris(), 10000);
  const second = generateDynamicQRIS(first, 20000);
  const amounts = parseTLV(second).filter(([tag]) => tag === '54');
  assert.equal(amounts.length, 1);
  assert.equal(amounts[0][1], '20000');
});

test('generateDynamicQRIS rejects a missing QRIS_STATIC', () => {
  assert.throws(() => generateDynamicQRIS('', 1000), /QRIS_STATIC/);
});
