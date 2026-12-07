BEGIN;

CREATE TABLE IF NOT EXISTS push_reminder_jobs (
  id BIGSERIAL PRIMARY KEY,
  occurrence_id TEXT NOT NULL REFERENCES push_occurrences(occurrence_id),
  course_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  notice_type TEXT NOT NULL CHECK (notice_type IN ('class_reminder','class_rescheduled','class_cancelled')),
  starts_at TIMESTAMPTZ NOT NULL,
  previous_starts_at TIMESTAMPTZ,
  scheduled_at TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','invalidated','done','failed')) DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (occurrence_id, version, notice_type)
);

ALTER TABLE push_reminder_jobs ADD COLUMN IF NOT EXISTS course_id TEXT;
ALTER TABLE push_reminder_jobs ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE push_reminder_jobs ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ;
ALTER TABLE push_reminder_jobs ADD COLUMN IF NOT EXISTS previous_starts_at TIMESTAMPTZ;
ALTER TABLE push_reminder_jobs ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
ALTER TABLE push_reminder_jobs ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE push_reminder_jobs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE push_reminder_jobs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='push_reminder_jobs' AND column_name='type')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='push_reminder_jobs' AND column_name='notice_type') THEN
    ALTER TABLE push_reminder_jobs RENAME COLUMN type TO notice_type;
  ELSIF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='push_reminder_jobs' AND column_name='notice_type') THEN
    ALTER TABLE push_reminder_jobs ADD COLUMN notice_type TEXT;
  END IF;
END $$;

UPDATE push_reminder_jobs j SET course_id=o.course_id FROM push_occurrences o WHERE j.occurrence_id=o.occurrence_id AND j.course_id IS NULL;
UPDATE push_reminder_jobs j SET starts_at=o.starts_at FROM push_occurrences o WHERE j.occurrence_id=o.occurrence_id AND j.starts_at IS NULL;
UPDATE push_reminder_jobs SET notice_type='class_reminder' WHERE notice_type='reminder';
ALTER TABLE push_reminder_jobs ALTER COLUMN course_id SET NOT NULL;
ALTER TABLE push_reminder_jobs ALTER COLUMN starts_at SET NOT NULL;
ALTER TABLE push_reminder_jobs ALTER COLUMN notice_type SET NOT NULL;
ALTER TABLE push_reminder_jobs ALTER COLUMN scheduled_at SET NOT NULL;

ALTER TABLE push_reminder_jobs DROP CONSTRAINT IF EXISTS push_reminder_jobs_type_check;
ALTER TABLE push_reminder_jobs DROP CONSTRAINT IF EXISTS push_reminder_jobs_state_check;
UPDATE push_reminder_jobs SET state='done' WHERE state='sent';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='push_reminder_jobs'::regclass AND conname='push_reminder_jobs_notice_type_check') THEN
    ALTER TABLE push_reminder_jobs ADD CONSTRAINT push_reminder_jobs_notice_type_check
      CHECK (notice_type IN ('class_reminder','class_rescheduled','class_cancelled'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='push_reminder_jobs'::regclass AND conname='push_reminder_jobs_state_check') THEN
    ALTER TABLE push_reminder_jobs ADD CONSTRAINT push_reminder_jobs_state_check
      CHECK (state IN ('pending','invalidated','done','failed'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS push_reminder_jobs_occurrence_version_notice
  ON push_reminder_jobs (occurrence_id, version, notice_type);
CREATE INDEX IF NOT EXISTS push_reminder_jobs_due ON push_reminder_jobs (scheduled_at) WHERE state = 'pending';

COMMIT;
