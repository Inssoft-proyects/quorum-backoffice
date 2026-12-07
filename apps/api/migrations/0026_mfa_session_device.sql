-- 0026_mfa_session_device.sql
-- MFA student session: remember the device used as an authorization factor.
--
-- The MFA chain authenticates a student with (marbete code + device
-- serial + OTP). The device is an authorization factor (an approved
-- hardware allowlist), not an identity factor, and the session row did
-- not record it. Push delivery needs to know which device authorized
-- the session: an installation registered by a session whose device was
-- later revoked must stop receiving notifications, even when the client
-- never sends the DELETE request.
--
-- The column is NULLABLE and ON DELETE SET NULL:
--   - existing sessions stay valid for their existing uses and simply
--     carry no device binding, so they fail closed for push until the
--     student authenticates again;
--   - deleting a device row does not delete the session.
--
-- Idempotency: the repository convention (see 0020) is that every
-- statement is a safe no-op on re-run, because several integration
-- suites drop the _migrations bookkeeping and re-apply the whole
-- migration chain against an existing schema.

BEGIN;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS device_id BIGINT REFERENCES dispositivos(id) ON DELETE SET NULL;

COMMENT ON COLUMN sessions.device_id IS
  'Device that authorized this MFA student session (dispositivos.id). NULL for sessions issued before 0026 and for sessions whose device row was deleted. A NULL or revoked binding fails closed for push delivery.';

COMMIT;
