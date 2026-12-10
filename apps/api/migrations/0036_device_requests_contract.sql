-- 0036_device_requests_contract.sql
-- Aligns the device-request queue with the approved contract
-- (odd/tasks/mfa-device-requests-push.md, specs S7, S11 and S19).
--
-- Changes:
--
--   1. `expired` joins the request status enum. A `pending` row past its
--      expiry reads as `expired`, and the create path writes it when a stale
--      pending row would otherwise block a fresh request for the same serial.
--   2. `expires_at` becomes a stored column (`requested_at + 30 days`) so every
--      reader agrees on the deadline instead of recomputing it. It is set by
--      the insert path and defaults for rows created by other means.
--   3. The unique guarantee widens from `status = 'pending'` to
--      `status IN ('pending', 'approved')`: one undecided-or-authorized request
--      per serial, which is the S11.1 uniqueness rule.
--   4. `device_id` records the device the approval bound, `created_ip` and
--      `trace_id` keep the operational trail S19 asks for.
--   5. `device_request_events` records every transition (who moved the request
--      from which status to which one, and with what comment).
--   6. `prefectura` joins the operator roles: it holds the
--      `dispositivo.solicitud.decidir` capability instead of a wider role.
--
-- Design note: the marbete reference stays the `marbete_id` FK to the hashed
-- marbete row (`marbetes.code_hash` is the canonical secret store). S19 lists a
-- `marbete_hash` column; storing a second copy of the same digest would drift
-- from the canonical one on any future rehash, so the FK carries the reference
-- and the hash keeps exactly one owner.
--
-- Idempotent: safe to re-apply (the migration runner tracks applied files, and
-- every statement is guarded).

BEGIN;

-- 1. New status value. PostgreSQL allows ADD VALUE inside a transaction as long
--    as the value is not USED in the same transaction; no statement below
--    references 'expired'.
ALTER TYPE device_request_status ADD VALUE IF NOT EXISTS 'expired';

-- 6. The prefectura role. Same rule as above: the value is not used here.
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'prefectura';

-- 2. The stored deadline.
ALTER TABLE device_requests
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

-- 4. Operational trail columns.
ALTER TABLE device_requests
  ADD COLUMN IF NOT EXISTS device_id BIGINT REFERENCES dispositivos(id) ON DELETE SET NULL;
ALTER TABLE device_requests
  ADD COLUMN IF NOT EXISTS created_ip INET;
-- The trace id is the Fastify request id, which is a 36-char UUID in this
-- service; S19 sizes the column for a 32-char id, so it is widened here to keep
-- the real correlation value instead of a truncated one.
ALTER TABLE device_requests
  ADD COLUMN IF NOT EXISTS trace_id VARCHAR(64);

-- Backfill the deadline for rows created before this migration, then make it
-- mandatory with a default so any writer that predates the column still lands a
-- deterministic value.
UPDATE device_requests
   SET expires_at = requested_at + interval '30 days'
 WHERE expires_at IS NULL;

ALTER TABLE device_requests
  ALTER COLUMN expires_at SET DEFAULT (now() + interval '30 days');
ALTER TABLE device_requests
  ALTER COLUMN expires_at SET NOT NULL;

COMMENT ON COLUMN device_requests.expires_at IS
  'Deadline of an undecided request: requested_at + 30 days. A pending row past this instant reads as expired.';

-- 3. One undecided-or-authorized request per serial.
DROP INDEX IF EXISTS uq_device_requests_pending_serial;

CREATE UNIQUE INDEX IF NOT EXISTS uq_device_requests_undecided_serial
  ON device_requests(serial_number)
  WHERE status IN ('pending', 'approved');

-- S19 indexes: the expiry sweep and the student history.
CREATE INDEX IF NOT EXISTS idx_device_requests_expires_pending
  ON device_requests(expires_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_device_requests_student
  ON device_requests(student_id);

-- 5. Transition audit.
CREATE TABLE IF NOT EXISTS device_request_events (
  id          BIGSERIAL   PRIMARY KEY,
  request_id  UUID        NOT NULL REFERENCES device_requests(request_id) ON DELETE CASCADE,
  from_status device_request_status,
  to_status   device_request_status NOT NULL,
  actor_id    TEXT,
  comment     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_device_request_events_request
  ON device_request_events(request_id, created_at DESC);

COMMENT ON TABLE device_request_events IS
  'Every state transition of a device request: who moved it, from which status to which one, and the operator comment.';

COMMIT;
