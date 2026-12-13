-- D06-D07: Payment exception resolution and D14 eligible moderated reviews.
ALTER TABLE app.payment_exceptions
  ADD COLUMN IF NOT EXISTS resolution_outcome text CHECK(resolution_outcome IN ('refund_required','matched_other','no_funds_received')),
  ADD COLUMN IF NOT EXISTS resolution_reference text,
  ADD COLUMN IF NOT EXISTS resolution_notes text,
  ADD COLUMN IF NOT EXISTS resolved_by uuid REFERENCES app.profiles,
  ADD COLUMN IF NOT EXISTS resolved_at timestamptz;

CREATE TABLE IF NOT EXISTS app.reviews (
  id uuid PRIMARY KEY,
  booking_id uuid NOT NULL UNIQUE REFERENCES app.bookings,
  activity_id uuid NOT NULL REFERENCES app.activities,
  parent_id uuid NOT NULL REFERENCES app.profiles,
  rating int NOT NULL CHECK(rating BETWEEN 1 AND 5),
  comment text NOT NULL CHECK(length(trim(comment)) BETWEEN 5 AND 1000),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  moderated_by uuid REFERENCES app.profiles,
  moderated_at timestamptz,
  moderation_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON app.reviews FROM PUBLIC;
CREATE INDEX IF NOT EXISTS reviews_activity_approved ON app.reviews(activity_id, created_at DESC, id) WHERE status='approved';
CREATE INDEX IF NOT EXISTS reviews_moderation_queue ON app.reviews(status, created_at DESC, id);
