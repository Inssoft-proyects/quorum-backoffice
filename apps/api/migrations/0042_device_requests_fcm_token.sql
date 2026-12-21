-- 0042_device_requests_fcm_token.sql
-- Optional FCM token captured by the student-facing device-request creation
-- (odd/tasks/device-requests-fcm-token.md, S3).
--
-- The request is created before any MFA session exists, so the student cannot
-- register a push installation yet. Storing the token on the request row lets
-- the operator decision (approval or rejection) notify the mobile app
-- immediately, and the token is retained with the row after approval (S2.3).
--
-- The token is never returned by the API, never shown in the operator queue or
-- request events, and never logged.
--
-- Idempotent: safe to re-apply (the migration runner tracks applied files, and
-- the statement is guarded).

BEGIN;

ALTER TABLE device_requests
  ADD COLUMN IF NOT EXISTS fcm_token TEXT NULL;

COMMENT ON COLUMN device_requests.fcm_token IS
  'Optional FCM token supplied by the mobile app when the request was created; used for the immediate approval/rejection push. Never logged or exposed.';

COMMIT;
