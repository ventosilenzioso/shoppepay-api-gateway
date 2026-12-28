-- 001_init.sql
-- ShopeePay API Gateway - persistent storage schema (PostgreSQL / Neon).
--
-- Every statement is idempotent (IF NOT EXISTS), so this file is safe to run
-- repeatedly. The migration runner (src/db.js, scripts/migrate.js) additionally
-- records applied versions in `schema_migrations` and takes a transaction-level
-- advisory lock so parallel instances cannot race each other.

-- ---------------------------------------------------------------------------
-- invoices: one row per dynamic QRIS created by POST /create-qris.
-- `id` is the 8-hex-char identifier embedded in the public /qr/:id URL.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS invoices (
  id            TEXT PRIMARY KEY,
  amount        NUMERIC(18, 2) NOT NULL CHECK (amount > 0),
  qris_payload  TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending'
                CONSTRAINT invoices_status_check CHECK (status IN ('pending', 'paid', 'expired')),
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at       TIMESTAMPTZ,
  CONSTRAINT invoices_paid_at_matches_status CHECK ((status = 'paid') = (paid_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS invoices_expires_at_idx ON invoices (expires_at);
CREATE INDEX IF NOT EXISTS invoices_status_idx ON invoices (status);
CREATE INDEX IF NOT EXISTS invoices_created_at_idx ON invoices (created_at DESC);

-- ---------------------------------------------------------------------------
-- payment_transactions: one row per *claimed* (credited) ShopeePay payment.
--
-- The primary key on `transaction_id` IS the idempotency guard: claiming a
-- payment is a single INSERT ... ON CONFLICT (transaction_id) DO NOTHING, so
-- concurrent requests, retries, restarts and parallel verification workers can
-- never credit the same ShopeePay transaction twice. No application-level
-- "check then insert" logic is trusted for this decision.
--
-- Only payments that were actually verified and handed to the merchant
-- (source = 'check-payment') are stored here. Read-only listings
-- (GET /transactions, GET /transactions/all) do NOT claim transactions and
-- therefore do not write to this table.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payment_transactions (
  transaction_id  TEXT PRIMARY KEY,
  invoice_id      TEXT REFERENCES invoices(id) ON DELETE SET NULL,
  amount          NUMERIC(18, 2) NOT NULL CHECK (amount >= 0),
  status          TEXT NOT NULL,
  shopee_status   SMALLINT,
  transacted_at   TIMESTAMPTZ,
  issuer          TEXT,
  source          TEXT NOT NULL DEFAULT 'check-payment',
  raw_payload     JSONB,
  claimed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One invoice can be settled by at most one payment transaction.
CREATE UNIQUE INDEX IF NOT EXISTS payment_transactions_invoice_id_uidx
  ON payment_transactions (invoice_id) WHERE invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS payment_transactions_claimed_at_idx
  ON payment_transactions (claimed_at DESC);
CREATE INDEX IF NOT EXISTS payment_transactions_amount_idx
  ON payment_transactions (amount);
CREATE INDEX IF NOT EXISTS payment_transactions_transacted_at_idx
  ON payment_transactions (transacted_at DESC);
