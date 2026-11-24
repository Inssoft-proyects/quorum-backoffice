-- 0025_audit_action_device_request.sql
-- MFA device requests: audit action registry.
--
-- The device-request flow writes three granular audit events:
--   - 'device_request.create'  — a student opened (or re-opened) a
--     device request. Written by the student-facing service.
--   - 'device_request.approve' — an administrator approved the request
--     and the device entered the `dispositivos` allowlist.
--   - 'device_request.reject'  — an administrator rejected the request
--     (the reason/comment are stored on the request row and echoed to
--     the app; the audit row records the operator identity).
--
-- This migration MUST run before any INSERT with one of those actions
-- and cannot share a transaction with other DDL (PostgreSQL
-- ALTER TYPE ADD VALUE restriction: the new labels are visible only
-- after COMMIT). Keep this file to the three statements, mirroring the
-- 0016 pattern.

BEGIN;

ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'device_request.create';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'device_request.approve';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'device_request.reject';

COMMIT;
