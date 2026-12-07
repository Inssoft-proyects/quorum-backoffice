-- 0027_push_installations.sql
-- Push installation registry.
--
-- One row per push installation of a student. The installation is the
-- opaque 32-character identifier the Flutter app persists in secure
-- storage; it survives a token rotation, so the row is keyed by
-- (project_id, installation_id) and the FCM token is a mutable column.
--
-- Ownership rules encoded here:
--   - one active installation per (project_id, installation_id): a
--     repeated PUT updates the same row instead of creating a second
--     one;
--   - one active token per project: UNIQUE (project_id, fcm_token) so a
--     token cannot be linked to two installations;
--   - the link carries the student, the device that authorized the
--     session, the session reference and its expiry, so delivery can
--     revalidate authorization without consulting the client.
--
-- The session and device references cascade: when a session or a
-- device row is removed, its installations disappear with it.
--
-- Idempotency: the repository convention (see 0020) requires every
-- statement to be a safe no-op on re-run, because several integration
-- suites drop the _migrations bookkeeping and re-apply the whole
-- migration chain against an existing schema.

BEGIN;

CREATE TABLE IF NOT EXISTS push_installations (
  installation_id TEXT NOT NULL CHECK (installation_id ~ '^[A-Za-z0-9_-]{32}$'),
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  fcm_token TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  canvas_user_id BIGINT NOT NULL,
  device_id BIGINT NOT NULL REFERENCES dispositivos(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, installation_id),
  UNIQUE (project_id, fcm_token)
);

CREATE INDEX IF NOT EXISTS idx_push_installations_session ON push_installations(session_id);
CREATE INDEX IF NOT EXISTS idx_push_installations_expiry ON push_installations(expires_at);
CREATE INDEX IF NOT EXISTS idx_push_installations_student ON push_installations(canvas_user_id);

COMMENT ON TABLE push_installations IS
  'Push installation registry: one row per student installation per Firebase project. Token rotation updates fcm_token in place; a new session or token replaces the previous binding atomically.';

COMMENT ON COLUMN push_installations.device_id IS
  'Device that authorized the session behind this installation. Delivery revalidates it before every send.';

COMMENT ON COLUMN push_installations.expires_at IS
  'Expiry of the MFA session that registered the installation. Links whose session expired are excluded from delivery.';

COMMIT;
