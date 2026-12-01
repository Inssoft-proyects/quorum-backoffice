-- 0027_device_assignments.sql
-- Device deliveries: which physical device was handed to which marbete.
--
-- The registration plane ends here. `device_enrollments` records the
-- administrator authority and the devices it registered; this table records
-- the hand-over to the student, keyed by the SIS-bearing marbete. Recording a
-- delivery grants NOTHING: the access plane keeps deciding with
-- `device_requests` + the `dispositivos` allowlist, and a device delivered to
-- student A remains eligible for student B there by design
-- (odd/tasks/mfa-shared-device-allowlist.md S5).
--
-- Design notes:
--
--   - The marbete is the identity, and the marbete public_uid IS the SIS
--     (S3/S4). `marbete_id` is stored instead of any raw code, so no marbete
--     secret is duplicated here and a re-assigned marbete (new SIS, S4) is a
--     new row rather than an overwrite.
--   - "Vigente" means `estado = 'entregado'`. The two partial unique indexes
--     below make "one current delivery per device" and "one current delivery
--     per marbete" database facts, so the concurrent assignment race is
--     resolved by PostgreSQL, not by a read-then-write check in the service.
--     `devuelto` and `perdido` are historical and free both slots.
--   - `alta_pendiente` is the honest state of D7/S6: the student was created
--     from the SIS alone (no Canvas user id yet), and the Canvas creation is
--     an explicit audited sub-step. A delivery is never rolled back because
--     Canvas is unavailable; it is recorded as pending instead.
--   - `entregado_por` is either the administrator actor id (E3') or the
--     enrollment actor (E3, chain redemption, no session). `enrollment_id`
--     keeps the provenance link and disappears with the enrollment.
--
-- Idempotent: safe to re-apply (IF NOT EXISTS guards, guarded enum DO-block).

BEGIN;

DO $$
BEGIN
  CREATE TYPE device_assignment_status AS ENUM ('entregado', 'devuelto', 'perdido');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END
$$;

CREATE TABLE IF NOT EXISTS device_assignments (
  id                 BIGSERIAL                PRIMARY KEY,
  dispositivo_id     BIGINT                   NOT NULL REFERENCES dispositivos(id) ON DELETE CASCADE,
  marbete_id         BIGINT                   NOT NULL REFERENCES marbetes(id) ON DELETE CASCADE,
  student_id         BIGINT                   REFERENCES students_cache(id) ON DELETE SET NULL,
  enrollment_id      BIGINT                   REFERENCES device_enrollments(id) ON DELETE SET NULL,
  estado             device_assignment_status NOT NULL DEFAULT 'entregado',
  entregado_en       TIMESTAMPTZ              NOT NULL DEFAULT now(),
  entregado_por      TEXT                     NOT NULL,
  alta_pendiente     BOOLEAN                  NOT NULL DEFAULT false,
  devuelto_en        TIMESTAMPTZ,
  devuelto_por       TEXT,
  motivo_devolucion  TEXT,
  created_at         TIMESTAMPTZ              NOT NULL DEFAULT now(),
  CONSTRAINT chk_device_assignments_returned_fields
    CHECK (estado <> 'devuelto' OR (devuelto_en IS NOT NULL AND motivo_devolucion IS NOT NULL)),
  CONSTRAINT chk_device_assignments_reason_on_return
    CHECK (estado <> 'devuelto' OR length(btrim(motivo_devolucion)) > 0)
);

-- One current delivery per device: the assignment race is settled here.
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_assignments_current_dispositivo
  ON device_assignments(dispositivo_id)
  WHERE estado = 'entregado';

-- One current delivery per marbete: a marbete that was returned can be
-- delivered again, a marbete that is out cannot be handed out twice.
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_assignments_current_marbete
  ON device_assignments(marbete_id)
  WHERE estado = 'entregado';

CREATE INDEX IF NOT EXISTS idx_device_assignments_marbete_history
  ON device_assignments(marbete_id, entregado_en DESC);

CREATE INDEX IF NOT EXISTS idx_device_assignments_dispositivo_history
  ON device_assignments(dispositivo_id, entregado_en DESC);

CREATE INDEX IF NOT EXISTS idx_device_assignments_student
  ON device_assignments(student_id)
  WHERE student_id IS NOT NULL;

COMMENT ON TABLE device_assignments IS
  'Delivery log of a registered device to a student marbete. Recording a delivery takes no part in any access decision.';

COMMENT ON COLUMN device_assignments.marbete_id IS
  'FK to the marbete handed over. The marbete public_uid is the SIS; no raw code is stored here.';

COMMENT ON COLUMN device_assignments.estado IS
  'entregado = current delivery (holds the partial unique slots); devuelto and perdido are historical.';

COMMENT ON COLUMN device_assignments.alta_pendiente IS
  'True when the student exists from the SIS alone and the Canvas creation sub-step is still owed.';

COMMENT ON COLUMN device_assignments.entregado_por IS
  'Administrator actor id, or the enrollment actor for a chain-authenticated delivery.';

COMMENT ON COLUMN device_assignments.motivo_devolucion IS
  'Operator-authored reason for the return. Required when estado = devuelto.';

COMMIT;
