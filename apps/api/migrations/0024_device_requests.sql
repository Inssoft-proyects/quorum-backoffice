-- 0024_device_requests.sql
-- MFA device requests: the student-facing self-registration queue.
--
-- The student app POSTs a marbete code + the device serial; the request
-- lands here as `pending`; an administrator approves it (the row is
-- promoted into the `dispositivos` allowlist) or rejects it (with the
-- operator-authored reason/comment the app receives verbatim).
--
-- Design notes:
--
--   - The device is an AUTHORIZATION factor, not an identity factor
--     (see odd/tasks/mfa-shared-device-allowlist.md). The row records
--     WHICH device was asked for, never WHO owns it beyond the marbete
--     that requested it.
--   - The raw marbete code is NEVER stored here: `marbete_id` is the
--     FK to the hashed marbete row, exactly like the rest of the MFA
--     chain (`marbetes.code_hash` is the canonical secret store).
--   - Idempotency: one `pending` request per serial (partial unique
--     index). A rejected request does NOT block a new one — the index
--     only covers `status = 'pending'`, so "if the previous one was
--     rejected, create a new one" falls out of the schema.
--   - The queue is global and FIFO: `queue_total` counts every
--     `pending` row and `queue_ahead` counts the `pending` rows
--     ordered before this one by `(requested_at, id)`.
--
-- Idempotent: safe to re-apply (the migration runner tracks applied
-- files; the IF NOT EXISTS guards keep a manual re-run harmless).

BEGIN;

-- The enum is created defensively: the integration suites drop the
-- tables and re-run the whole migration set, and dropping a table does
-- NOT drop the enum that a later migration would recreate. The
-- duplicate_object guard keeps the migration re-appliable.
DO $$
BEGIN
  CREATE TYPE device_request_status AS ENUM ('pending', 'approved', 'rejected');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END
$$;

CREATE TABLE IF NOT EXISTS device_requests (
  id              BIGSERIAL   PRIMARY KEY,
  request_id      UUID        NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  marbete_id      BIGINT      NOT NULL REFERENCES marbetes(id),
  student_id      BIGINT      REFERENCES students_cache(id) ON DELETE SET NULL,
  serial_number   TEXT        NOT NULL,
  brand           TEXT,
  model           TEXT,
  os_version      TEXT,
  app_version     TEXT,
  status          device_request_status NOT NULL DEFAULT 'pending',
  requested_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at      TIMESTAMPTZ,
  decided_by      TEXT,
  reject_reason   TEXT,
  reject_comment  TEXT
);

-- One pending request per device serial. The index is PARTIAL on
-- `status = 'pending'` so decided requests (approved / rejected) never
-- block a fresh request for the same serial.
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_requests_pending_serial
  ON device_requests(serial_number)
  WHERE status = 'pending';

-- Queue ordering: the FIFO read path counts `pending` rows ordered by
-- (requested_at, id) and compares them against the request being read.
CREATE INDEX IF NOT EXISTS idx_device_requests_queue
  ON device_requests(status, requested_at, id);

CREATE INDEX IF NOT EXISTS idx_device_requests_marbete ON device_requests(marbete_id);
CREATE INDEX IF NOT EXISTS idx_device_requests_serial  ON device_requests(serial_number);

COMMENT ON TABLE device_requests IS
  'Student-initiated device registration requests awaiting administrator review. Approval promotes the device into the `dispositivos` allowlist.';

COMMENT ON COLUMN device_requests.request_id IS
  'Public identifier returned to the mobile app (opaque UUID).';

COMMENT ON COLUMN device_requests.marbete_id IS
  'FK to the marbete that requested the device. The raw code is never stored.';

COMMENT ON COLUMN device_requests.reject_reason IS
  'Operator-authored rejection reason, already redacted by the administrator before it is stored.';

COMMENT ON COLUMN device_requests.reject_comment IS
  'Operator-authored rejection comment, already redacted by the administrator before it is stored.';

COMMIT;
