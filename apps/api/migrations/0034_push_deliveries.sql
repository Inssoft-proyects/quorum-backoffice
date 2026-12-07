CREATE TABLE IF NOT EXISTS push_deliveries (
  id BIGSERIAL PRIMARY KEY,
  environment TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  occurrence_id TEXT NOT NULL,
  notice_type TEXT NOT NULL CHECK (notice_type IN ('class_reminder','class_rescheduled','class_cancelled')),
  version INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('sending','sent','invalid_token','transient','configuration','uncertain','expired','stale')),
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  response_outcome TEXT,
  UNIQUE (environment, installation_id, occurrence_id, notice_type, version)
);
CREATE INDEX IF NOT EXISTS push_deliveries_pending_attempt ON push_deliveries (attempted_at) WHERE outcome = 'sending';
