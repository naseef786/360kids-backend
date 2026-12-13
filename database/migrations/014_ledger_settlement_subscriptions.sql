-- D07-D10: Integer-fils allocation ledger, weekly settlement batches, and annual subscription plans/invoices.
ALTER TABLE app.providers
  ADD COLUMN IF NOT EXISTS commission_bps int CHECK(commission_bps BETWEEN 0 AND 10000),
  ADD COLUMN IF NOT EXISTS tax_bps int CHECK(tax_bps BETWEEN 0 AND 10000);

CREATE TABLE IF NOT EXISTS app.settlement_batches (
  id uuid PRIMARY KEY,
  batch_date date NOT NULL,
  status text NOT NULL DEFAULT 'prepared' CHECK(status IN ('prepared','executed','cancelled')),
  total_fils int NOT NULL CHECK(total_fils>=0),
  execution_reference text UNIQUE,
  created_by uuid NOT NULL REFERENCES app.profiles,
  executed_by uuid REFERENCES app.profiles,
  created_at timestamptz NOT NULL DEFAULT now(),
  executed_at timestamptz
);

CREATE TABLE IF NOT EXISTS app.ledger_entries (
  id uuid PRIMARY KEY,
  booking_id uuid REFERENCES app.bookings,
  provider_id uuid NOT NULL REFERENCES app.providers,
  settlement_batch_id uuid REFERENCES app.settlement_batches,
  entry_type text NOT NULL CHECK(entry_type IN ('charge','commission','tax','refund','settlement')),
  amount_fils int NOT NULL,
  reference text,
  created_by uuid REFERENCES app.profiles,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app.subscription_plans (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE CHECK(code IN ('discover','spotlight','signature')),
  name text NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 120),
  annual_price_fils int CHECK(annual_price_fils>0),
  tax_bps int CHECK(tax_bps BETWEEN 0 AND 10000),
  promotion_slots int CHECK(promotion_slots>=0),
  published boolean NOT NULL DEFAULT false,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app.subscription_invoices (
  id uuid PRIMARY KEY,
  provider_id uuid NOT NULL REFERENCES app.providers,
  plan_id uuid NOT NULL REFERENCES app.subscription_plans,
  amount_fils int NOT NULL CHECK(amount_fils>0),
  due_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','expired','cancelled')),
  payment_reference text,
  verified_by uuid REFERENCES app.profiles,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON app.settlement_batches FROM PUBLIC;
REVOKE ALL ON app.ledger_entries FROM PUBLIC;
REVOKE ALL ON app.subscription_plans FROM PUBLIC;
REVOKE ALL ON app.subscription_invoices FROM PUBLIC;

CREATE INDEX IF NOT EXISTS ledger_booking_idx ON app.ledger_entries(booking_id, created_at);
CREATE INDEX IF NOT EXISTS ledger_provider_settlement_idx ON app.ledger_entries(provider_id, settlement_batch_id);
CREATE INDEX IF NOT EXISTS sub_invoices_provider_idx ON app.subscription_invoices(provider_id, status, due_at);
