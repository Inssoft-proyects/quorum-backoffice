BEGIN;

ALTER TABLE push_deliveries
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE push_deliveries
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS push_deliveries_due_retries
  ON push_deliveries (next_attempt_at, id)
  WHERE outcome = 'transient' AND attempts < 3;

COMMIT;
