'use strict';

/**
 * EMVCo QRIS helpers (TLV parsing/building, CRC16-CCITT, dynamic amount
 * injection). This is the original algorithm of the gateway, moved into its own
 * module so it can be unit-tested without a database.
 */

function parseTLV(input) {
  const out = [];
  let index = 0;
  while (index < input.length) {
    if (index + 4 > input.length) break;
    const tag = input.slice(index, index + 2);
    const length = parseInt(input.slice(index + 2, index + 4), 10);
    if (Number.isNaN(length)) break;
    index += 4;
    if (index + length > input.length) break;
    const value = input.slice(index, index + length);
    index += length;
    out.push([tag, value]);
  }
  return out;
}

function buildTLV(entries) {
  let out = '';
  for (const [tag, value] of entries) {
    out += tag + String(value.length).padStart(2, '0') + value;
  }
  return out;
}

function crc16CCITT(input) {
  let crc = 0xffff;
  for (let i = 0; i < input.length; i++) {
    crc ^= input.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * Inject the amount (tag 54) into a static QRIS payload and recompute the
 * CRC16-CCITT checksum (tag 63).
 */
function generateDynamicQRIS(qrisStatic, amount) {
  if (!qrisStatic) {
    throw new Error('QRIS_STATIC belum diset di .env');
  }
  const entries = parseTLV(qrisStatic);
  if (entries.length === 0) {
    throw new Error('invalid QRIS format');
  }

  const result = [];
  let hasAmount = false;
  for (const entry of entries) {
    if (entry[0] === '63') continue;
    if (entry[0] === '54') {
      result.push(['54', String(amount)]);
      hasAmount = true;
      continue;
    }
    result.push(entry);
  }

  if (!hasAmount) {
    const injected = [];
    for (const entry of result) {
      injected.push(entry);
      if (entry[0] === '53') {
        injected.push(['54', String(amount)]);
      }
    }
    result.length = 0;
    result.push(...injected);
  }

  let payload = buildTLV(result);
  payload += '6304';
  return payload + crc16CCITT(payload);
}

module.exports = { parseTLV, buildTLV, crc16CCITT, generateDynamicQRIS };
