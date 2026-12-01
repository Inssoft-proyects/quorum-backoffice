-- 0028_audit_action_device_registro.sql
-- Registration-plane audit labels (odd/tasks/device-enrollment-registro.md D10).
--
-- The five labels below describe the NEW flow: an administrator opens a
-- registro, a device is registered under it, a device is delivered against a
-- marbete, a delivery is returned, and a delivery is replaced.
--
-- They are deliberately NOT the deprecated `dispositivo.assign` /
-- `dispositivo.unassign` pair (0016). Those two literally meant "bind this
-- device to this student for the ACCESS plane" and were superseded when
-- `dispositivos.assigned_student_id` was dropped in 0022. Reusing them would
-- silently rewrite the meaning of historical rows and would make the audit
-- trail claim an access relationship that this feature never creates.
--
-- This migration MUST run BEFORE any INSERT with these actions, and the
-- labels become visible only after COMMIT (PostgreSQL restriction on
-- ALTER TYPE ADD VALUE). Keep this file to the ALTER statements only,
-- mirroring 0025.

BEGIN;

ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'dispositivo.registro_emitido';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'dispositivo.registrado';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'dispositivo.entregado';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'dispositivo.devuelto';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'dispositivo.entrega_reemplazada';

COMMIT;
