-- Store an immutable plan snapshot on subscription invoices so later plan repricing never alters historical invoice display.
ALTER TABLE app.subscription_invoices
  ADD COLUMN IF NOT EXISTS plan_snapshot jsonb;
