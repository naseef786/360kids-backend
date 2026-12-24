-- Phase 1.1 / D21-D24 additive schema for recommendations, opt-in preferences,
-- Expo push token lifecycle, and non-PII funnel analytics.
-- All marketing/recommendation delivery opt-ins default strictly to FALSE (fail-closed).

ALTER TABLE app.bookings
  ADD COLUMN IF NOT EXISTS cancelled_by_role text
  CHECK (cancelled_by_role IS NULL OR cancelled_by_role IN ('parent', 'provider', 'admin', 'system'));

-- Fast lookup for open future sessions used by recommendation matching.
CREATE INDEX IF NOT EXISTS sessions_open_activity_starts
  ON app.sessions(activity_id, starts_at, cutoff_at)
  WHERE allocated < capacity;

CREATE TABLE IF NOT EXISTS app.parent_preferences (
  user_id uuid PRIMARY KEY REFERENCES app.profiles(id) ON DELETE CASCADE,
  preferred_area text CHECK (preferred_area IS NULL OR length(trim(preferred_area)) BETWEEN 1 AND 100),
  preferred_categories text[] NOT NULL DEFAULT '{}' CHECK (cardinality(preferred_categories) <= 10),
  email_recommendations_opt_in boolean NOT NULL DEFAULT false,
  push_recommendations_opt_in boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app.push_tokens (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES app.profiles(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE CHECK (length(trim(token)) BETWEEN 10 AND 256),
  platform text NOT NULL CHECK (platform IN ('ios', 'android')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS push_tokens_active_user
  ON app.push_tokens(user_id)
  WHERE active;

-- Minimal non-PII funnel metrics (no child IDs, names, DOBs, emails, or free-text queries).
CREATE TABLE IF NOT EXISTS app.recommendation_events (
  id uuid PRIMARY KEY,
  trigger text NOT NULL CHECK (trigger IN ('empty_search', 'declined_booking', 'expired_booking', 'cancelled_by_provider')),
  event_type text NOT NULL CHECK (event_type IN ('impression', 'click', 'booking_created')),
  activity_id uuid REFERENCES app.activities(id) ON DELETE SET NULL,
  position integer CHECK (position IS NULL OR position BETWEEN 0 AND 50),
  relaxed_filters text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS recommendation_events_created
  ON app.recommendation_events(created_at DESC, trigger, event_type);

REVOKE ALL ON app.parent_preferences, app.push_tokens, app.recommendation_events FROM PUBLIC;
