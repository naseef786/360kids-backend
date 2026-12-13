-- Add the remaining approved child-profile field without fabricating data for legacy rows.
ALTER TABLE app.children ADD COLUMN IF NOT EXISTS area text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'child_area_length'
      AND conrelid = 'app.children'::regclass
  ) THEN
    ALTER TABLE app.children ADD CONSTRAINT child_area_length
      CHECK (area IS NULL OR length(trim(area)) BETWEEN 1 AND 200);
  END IF;
END
$$;
