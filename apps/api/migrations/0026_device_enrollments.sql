-- 0026_device_enrollments.sql
-- Device enrollment sessions: the administrator-presented QR that puts the
-- mobile app into "registration mode".
--
-- The administrator opens a registro from the web app (session + admin role
-- + operator OTP). The registro is a short-lived, revocable authority that
-- the QR carries as a per-window chain. While it lives, the mobile app that
-- scanned the QR may (a) register its own device and (b) record the delivery
-- of that device against a student marbete. Both redemptions happen WITHOUT
-- an administrator session, because the app runs on the device being
-- registered (see odd/tasks/device-enrollment-registro.md D1/D2).
--
-- Design notes:
--
--   - This plane is SEPARATE from the access plane. A device registered here
--     takes no part in any access decision; `device_requests` and
--     `/api/v1/mfa/*` are untouched by this migration.
--   - The chain is never stored. The row keeps a `nonce` from which the
--     server derives the chain per 5-minute window; validity is decided by
--     the server clock, never by the client (`expires_at`, `revoked_at`).
--   - `role_at_issue` snapshots the issuer role for the audit trail as TEXT,
--     deliberately NOT as a reference to the `user_role` enum: it is history,
--     and history must not be rewritten when a role is renamed or an enum type
--     is recreated. A live enum reference would also make this table's column
--     disappear on `DROP TYPE user_role CASCADE`, which the existing
--     integration suites do between runs. The issuer's CURRENT role is
--     re-read from `users` on every redemption, so a demoted administrator
--     cannot keep enrolling (D2).
--   - Quota is per registro, never per IP: `max_equipos` 1..50 (default 10)
--     and `equipos_registrados` is the consumed counter (D3). The counter is
--     advanced in the same transaction as the child row insert, so two
--     concurrent redemptions cannot oversell the quota.
--   - `device_enrollment_devices` is the idempotency spine: the unique pair
--     (enrollment_id, serial_number) makes "the same device scanned twice in
--     the same registro" a no-op instead of a second quota charge (D8), and
--     the unique `dispositivo_id` makes a device belong to one registro at a
--     time. It is what lets the assignment endpoint answer 403
--     `deny.serial_fuera_del_registro` for a serial that was never registered
--     under this registro.
--   - The raw serial is stored here (it is the device identifier the app
--     reports, D8/S8) but it is NEVER written to logs, error envelopes or the
--     audit log (D9).
--
-- Idempotent: safe to re-apply (the migration runner tracks applied files;
-- the IF NOT EXISTS guards and the enum DO-block keep a manual re-run
-- harmless).

BEGIN;

DO $$
BEGIN
  CREATE TYPE device_enrollment_status AS ENUM ('open', 'closed', 'revoked');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END
$$;

CREATE TABLE IF NOT EXISTS device_enrollments (
  id                  BIGSERIAL                PRIMARY KEY,
  registro_id         UUID                     NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  actor_id            TEXT                     NOT NULL,
  role_at_issue       TEXT                     NOT NULL,
  nonce               TEXT                     NOT NULL,
  lote                TEXT,
  status              device_enrollment_status NOT NULL DEFAULT 'open',
  max_equipos         SMALLINT                 NOT NULL DEFAULT 10,
  equipos_registrados SMALLINT                 NOT NULL DEFAULT 0,
  issued_at           TIMESTAMPTZ              NOT NULL DEFAULT now(),
  expires_at          TIMESTAMPTZ              NOT NULL,
  closed_at           TIMESTAMPTZ,
  revoked_at          TIMESTAMPTZ,
  revoked_by          TEXT,
  CONSTRAINT chk_device_enrollments_max_equipos
    CHECK (max_equipos BETWEEN 1 AND 50),
  CONSTRAINT chk_device_enrollments_equipos_registrados
    CHECK (equipos_registrados >= 0 AND equipos_registrados <= max_equipos),
  CONSTRAINT chk_device_enrollments_ttl
    CHECK (expires_at > issued_at)
);

CREATE TABLE IF NOT EXISTS device_enrollment_devices (
  id             BIGSERIAL   PRIMARY KEY,
  enrollment_id  BIGINT      NOT NULL REFERENCES device_enrollments(id) ON DELETE CASCADE,
  dispositivo_id BIGINT      NOT NULL REFERENCES dispositivos(id) ON DELETE CASCADE,
  serial_number  TEXT        NOT NULL,
  os_version     TEXT,
  app_version    TEXT,
  registered_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One registration per (registro, serial): the idempotency key of D8.
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_enrollment_devices_pair
  ON device_enrollment_devices(enrollment_id, serial_number);

-- A physical device belongs to at most one registro at a time, so a serial
-- cannot be smuggled into a second registro's quota.
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_enrollment_devices_dispositivo
  ON device_enrollment_devices(dispositivo_id);

CREATE INDEX IF NOT EXISTS idx_device_enrollment_devices_enrollment
  ON device_enrollment_devices(enrollment_id, registered_at);

-- The hot lookup is "which registros may still accept devices for this actor".
CREATE INDEX IF NOT EXISTS idx_device_enrollments_open
  ON device_enrollments(expires_at)
  WHERE status = 'open' AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_device_enrollments_actor
  ON device_enrollments(actor_id, issued_at DESC);

COMMENT ON TABLE device_enrollments IS
  'Administrator-issued device registration sessions. Separate from the access plane: nothing here feeds /mfa/* or /access-decisions.';

COMMENT ON COLUMN device_enrollments.registro_id IS
  'Public identifier carried by the QR (opaque UUID). Never the chain itself.';

COMMENT ON COLUMN device_enrollments.nonce IS
  'Server-side secret from which the per-window chain is derived. Rotating the window invalidates older chains.';

COMMENT ON COLUMN device_enrollments.role_at_issue IS
  'Issuer role snapshot as text, for audit only. Not an enum reference: history must survive a role rename. The issuer current role is re-read on every redemption.';

COMMENT ON COLUMN device_enrollments.lote IS
  'Free-form operator batch label (grouping aid only, no access meaning).';

COMMENT ON COLUMN device_enrollments.max_equipos IS
  'Quota of devices this registro may register (1..50, default 10). Per registro, never per IP.';

COMMENT ON COLUMN device_enrollments.equipos_registrados IS
  'Consumed quota. Advanced in the same transaction as the child row insert.';

COMMENT ON COLUMN device_enrollments.revoked_at IS
  'When set, every live chain is dead: the validator checks this column on each redemption.';

COMMENT ON TABLE device_enrollment_devices IS
  'Devices registered under an enrollment session. Unique (enrollment_id, serial_number) provides D8 idempotency.';

COMMENT ON COLUMN device_enrollment_devices.serial_number IS
  'Device identifier reported by the mobile app. Stored for idempotency only; never logged or echoed in errors.';

COMMENT ON COLUMN device_enrollment_devices.os_version IS
  'OS version the app reported at registration (S9). Displayed to the administrator, no access meaning.';

COMMIT;
