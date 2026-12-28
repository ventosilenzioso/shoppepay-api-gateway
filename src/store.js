'use strict';

/**
 * Repository layer: the only place that talks SQL for invoices and payment
 * transactions.
 *
 * Idempotency contract (important):
 *   claimPayment() is the single point where a ShopeePay transaction becomes
 *   "credited". It performs INSERT ... ON CONFLICT (transaction_id) DO NOTHING
 *   inside a database transaction. The primary key is the guard, not an
 *   in-memory Map or a pre-flight SELECT. If two requests (or two server
 *   instances on the same database) race, exactly one INSERT returns a row and
 *   exactly one caller receives { claimed: true }.
 */

const INVOICE_STATUS = Object.freeze({ PENDING: 'pending', PAID: 'paid', EXPIRED: 'expired' });

function toNumber(value) {
  return value === null || value === undefined ? null : Number(value);
}

function normalizeInvoice(row) {
  if (!row) return null;
  return {
    id: row.id,
    amount: toNumber(row.amount),
    qris_payload: row.qris_payload,
    status: row.status,
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    paid_at: row.paid_at,
    transaction_id: row.transaction_id || null,
    claimed_at: row.claimed_at || null,
  };
}

function normalizePayment(row) {
  if (!row) return null;
  return {
    transaction_id: row.transaction_id,
    invoice_id: row.invoice_id || null,
    amount: toNumber(row.amount),
    status: row.status,
    shopee_status: row.shopee_status === null || row.shopee_status === undefined ? null : Number(row.shopee_status),
    transacted_at: row.transacted_at || null,
    issuer: row.issuer || null,
    source: row.source,
    claimed_at: row.claimed_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Persist a freshly generated dynamic QRIS as an invoice. */
async function createInvoice(pool, { id, amount, qrisPayload, expiresAt }) {
  const { rows } = await pool.query(
    `INSERT INTO invoices (id, amount, qris_payload, status, expires_at)
     VALUES ($1, $2, $3, 'pending', $4)
     RETURNING *`,
    [id, amount, qrisPayload, expiresAt]
  );
  return normalizeInvoice(rows[0]);
}

/** Fetch an invoice together with the payment that settled it (if any). */
async function getInvoice(pool, id) {
  const { rows } = await pool.query(
    `SELECT i.*, t.transaction_id, t.claimed_at
       FROM invoices i
       LEFT JOIN payment_transactions t ON t.invoice_id = i.id
      WHERE i.id = $1`,
    [id]
  );
  return normalizeInvoice(rows[0]);
}

/** Fetch a claimed payment by its ShopeePay transaction id. */
async function getPayment(pool, transactionId) {
  const { rows } = await pool.query('SELECT * FROM payment_transactions WHERE transaction_id = $1', [
    String(transactionId),
  ]);
  return normalizePayment(rows[0]);
}

/** Transition pending -> expired. No-op when the invoice is already paid/expired. */
async function markInvoiceExpired(pool, id) {
  const { rowCount } = await pool.query(
    `UPDATE invoices
        SET status = 'expired', updated_at = now()
      WHERE id = $1 AND status = 'pending' AND expires_at < now()`,
    [id]
  );
  return rowCount === 1;
}

/**
 * Which of the given transaction ids have already been claimed? Used only as a
 * cheap pre-filter to avoid unnecessary detail lookups; claimPayment() remains
 * the authoritative guard.
 */
async function findClaimedTransactionIds(pool, transactionIds) {
  if (!transactionIds || transactionIds.length === 0) return new Set();
  const { rows } = await pool.query(
    'SELECT transaction_id FROM payment_transactions WHERE transaction_id = ANY($1::text[])',
    [transactionIds.map(String)]
  );
  return new Set(rows.map((r) => r.transaction_id));
}

/**
 * Atomically claim a verified payment.
 *
 * @returns {Promise<{claimed: true, payment: object} | {claimed: false, reason: string}>}
 *   reason: 'duplicate_transaction' | 'invoice_already_paid' | 'invoice_amount_mismatch' | 'invoice_not_found'
 * @throws {Error} on any database error (nothing is committed in that case)
 */
async function claimPayment(pool, payment) {
  const {
    transactionId,
    amount,
    status = 'success',
    shopeeStatus = null,
    transactedAt = null,
    issuer = null,
    source = 'check-payment',
    rawPayload = null,
    invoiceId = null,
  } = payment;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (invoiceId) {
      // Lock the invoice row first so two payments cannot be attached to the
      // same invoice concurrently (the partial unique index is the backstop).
      const { rows } = await client.query('SELECT id, amount, status FROM invoices WHERE id = $1 FOR UPDATE', [
        invoiceId,
      ]);
      const invoice = rows[0];
      if (!invoice) {
        await client.query('ROLLBACK');
        return { claimed: false, reason: 'invoice_not_found' };
      }
      if (invoice.status === INVOICE_STATUS.PAID) {
        await client.query('ROLLBACK');
        return { claimed: false, reason: 'invoice_already_paid' };
      }
      if (Number(invoice.amount) !== Number(amount)) {
        await client.query('ROLLBACK');
        return { claimed: false, reason: 'invoice_amount_mismatch' };
      }
    }

    const inserted = await client.query(
      `INSERT INTO payment_transactions
         (transaction_id, invoice_id, amount, status, shopee_status, transacted_at, issuer, source, raw_payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
       ON CONFLICT (transaction_id) DO NOTHING
       RETURNING *`,
      [
        String(transactionId),
        invoiceId,
        amount,
        status,
        shopeeStatus,
        transactedAt,
        issuer,
        source,
        rawPayload === null || rawPayload === undefined ? null : JSON.stringify(rawPayload),
      ]
    );

    if (inserted.rowCount === 0) {
      await client.query('ROLLBACK');
      return { claimed: false, reason: 'duplicate_transaction' };
    }

    if (invoiceId) {
      const updated = await client.query(
        `UPDATE invoices
            SET status = 'paid', paid_at = now(), updated_at = now()
          WHERE id = $1 AND status <> 'paid'`,
        [invoiceId]
      );
      if (updated.rowCount !== 1) {
        throw new Error('failed to mark invoice as paid');
      }
    }

    await client.query('COMMIT');
    return { claimed: true, payment: normalizePayment(inserted.rows[0]) };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_rollbackErr) {
      /* connection may already be gone; rethrow the original error */
    }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  INVOICE_STATUS,
  createInvoice,
  getInvoice,
  getPayment,
  markInvoiceExpired,
  findClaimedTransactionIds,
  claimPayment,
};
