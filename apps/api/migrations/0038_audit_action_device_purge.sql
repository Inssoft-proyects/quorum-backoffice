-- Add the audit label for explicit physical device deletion.
BEGIN;
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'dispositivo.purge';
COMMIT;
