-- Durable leasing, retries, and dead-letter tracking for booking notification outbox (D13/D25).
ALTER TABLE app.outbox
  ADD COLUMN IF NOT EXISTS attempts int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS lease_until timestamptz,
  ADD COLUMN IF NOT EXISTS sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS push_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS push_attempts int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS push_next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS push_lease_until timestamptz,
  ADD COLUMN IF NOT EXISTS push_sent_at timestamptz;

CREATE INDEX IF NOT EXISTS outbox_email_due_idx
  ON app.outbox(next_attempt_at, id)
  WHERE status IN ('pending', 'retry', 'sending');

CREATE INDEX IF NOT EXISTS outbox_push_due_idx
  ON app.outbox(push_next_attempt_at, id)
  WHERE push_status IN ('pending', 'retry', 'sending');
