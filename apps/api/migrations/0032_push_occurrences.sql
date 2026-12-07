BEGIN;

CREATE TABLE IF NOT EXISTS push_occurrences (
  occurrence_id TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  previous_starts_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('confirmed','cancelled')),
  version INTEGER NOT NULL CHECK (version > 0),
  last_seen TIMESTAMPTZ NOT NULL
);

ALTER TABLE push_occurrences ADD COLUMN IF NOT EXISTS course_id TEXT;
ALTER TABLE push_occurrences ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ;
ALTER TABLE push_occurrences ADD COLUMN IF NOT EXISTS previous_starts_at TIMESTAMPTZ;
ALTER TABLE push_occurrences ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'confirmed';
ALTER TABLE push_occurrences ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE push_occurrences ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS push_notice_audit (
  id BIGSERIAL PRIMARY KEY,
  occurrence_id TEXT NOT NULL REFERENCES push_occurrences(occurrence_id),
  version INTEGER NOT NULL,
  notice_type TEXT NOT NULL CHECK (notice_type IN ('class_reminder','class_rescheduled','class_cancelled')),
  scheduled_at TIMESTAMPTZ NOT NULL,
  previous_starts_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (occurrence_id, version, notice_type)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='push_notice_audit' AND column_name='type')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='push_notice_audit' AND column_name='notice_type') THEN
    ALTER TABLE push_notice_audit RENAME COLUMN type TO notice_type;
  ELSIF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='push_notice_audit' AND column_name='notice_type') THEN
    ALTER TABLE push_notice_audit ADD COLUMN notice_type TEXT;
  END IF;
END $$;
ALTER TABLE push_notice_audit DROP CONSTRAINT IF EXISTS push_notice_audit_type_check;
UPDATE push_notice_audit SET notice_type='class_reminder' WHERE notice_type='reminder';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='push_notice_audit'::regclass AND conname='push_notice_audit_notice_type_check') THEN
    ALTER TABLE push_notice_audit ADD CONSTRAINT push_notice_audit_notice_type_check
      CHECK (notice_type IN ('class_reminder','class_rescheduled','class_cancelled'));
  END IF;
END $$;

COMMIT;
