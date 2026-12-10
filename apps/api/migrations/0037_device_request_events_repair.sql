-- 0037_device_request_events_repair.sql
-- Repair migration for `device_request_events` (contract S19).
--
-- 0036 creates the transition table with `from_status` / `to_status`, but a
-- database that already carried an older, narrower `device_request_events`
-- (a previous release attempt of this feature) kept it: `CREATE TABLE IF NOT
-- EXISTS` never widens an existing table, so the columns were missing while
-- the migration was recorded as applied. The service then failed on every
-- request with `column "from_status" ... does not exist`.
--
-- This migration converges both shapes: it adds the transition columns when
-- they are absent, backfills `to_status` from the request's current status, and
-- promotes it to NOT NULL once no row is left without a value. On a database
-- created cleanly by 0036 every statement is a no-op.
--
-- Idempotent: safe to re-apply.

BEGIN;

ALTER TABLE device_request_events
  ADD COLUMN IF NOT EXISTS from_status device_request_status;

ALTER TABLE device_request_events
  ADD COLUMN IF NOT EXISTS to_status device_request_status;

-- Backfill the target status of pre-existing rows from the request they belong
-- to. A row whose request disappeared cannot be attributed, so it keeps NULL
-- and the NOT NULL promotion below is skipped.
UPDATE device_request_events e
   SET to_status = d.status
  FROM device_requests d
 WHERE d.request_id = e.request_id
   AND e.to_status IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM device_request_events WHERE to_status IS NULL) THEN
    ALTER TABLE device_request_events ALTER COLUMN to_status SET NOT NULL;
  END IF;
END
$$;

COMMIT;
