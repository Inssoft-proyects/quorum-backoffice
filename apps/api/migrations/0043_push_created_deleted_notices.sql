-- 0043_push_created_deleted_notices.sql
-- Extend the push notice contract with immediate Canvas calendar lifecycle
-- notices: class_created (a new occurrence appeared) and class_deleted (an
-- existing occurrence disappeared from the complete portal snapshot).

BEGIN;

ALTER TABLE push_notice_audit DROP CONSTRAINT IF EXISTS push_notice_audit_notice_type_check;
ALTER TABLE push_notice_audit ADD CONSTRAINT push_notice_audit_notice_type_check
  CHECK (notice_type IN ('class_created','class_reminder','class_rescheduled','class_cancelled','class_deleted'));

ALTER TABLE push_reminder_jobs DROP CONSTRAINT IF EXISTS push_reminder_jobs_notice_type_check;
ALTER TABLE push_reminder_jobs ADD CONSTRAINT push_reminder_jobs_notice_type_check
  CHECK (notice_type IN ('class_created','class_reminder','class_rescheduled','class_cancelled','class_deleted'));

ALTER TABLE push_deliveries DROP CONSTRAINT IF EXISTS push_deliveries_notice_type_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_notice_type_check
  CHECK (notice_type IN ('class_created','class_reminder','class_rescheduled','class_cancelled','class_deleted'));

COMMIT;
