-- 0040_reconcile_device_request_single_approved.sql
-- Reconciles legacy duplicate approvals for the same marbete.
--
-- Reassigning a marbete could leave the previous device `active` with an
-- `approved` device_requests row after its delivery was already returned.
-- This migration enforces one approved device request per marbete:
--
--   1. keeps the approved request whose device holds the marbete's current
--      `entregado` delivery (or the most recent approved one otherwise),
--   2. expires the remaining approved requests for that marbete and records
--      the `approved -> expired` event plus audit row,
--   3. revokes the previous active device when it holds no current delivery
--      for another marbete, and returns any leftover delivery of that marbete,
--      recording both in the audit trail.
--
-- Idempotent: a second run finds no duplicate approved requests.

BEGIN;

DO $$
DECLARE
  r RECORD;
  expired device_requests%ROWTYPE;
  dev dispositivos%ROWTYPE;
  revoked dispositivos%ROWTYPE;
  returned device_assignments%ROWTYPE;
BEGIN
  FOR r IN
    SELECT x.request_id, x.serial_number, x.device_id, x.marbete_id
      FROM (
        SELECT dr.request_id,
               dr.serial_number,
               dr.device_id,
               dr.marbete_id,
               row_number() OVER (
                 PARTITION BY dr.marbete_id
                 ORDER BY
                   CASE WHEN EXISTS (
                     SELECT 1
                       FROM device_assignments a
                       JOIN dispositivos ad ON ad.id = a.dispositivo_id
                      WHERE a.marbete_id = dr.marbete_id
                        AND a.estado = 'entregado'
                        AND (
                          (dr.device_id IS NOT NULL AND a.dispositivo_id = dr.device_id)
                          OR lower(btrim(ad.serial_number)) = lower(btrim(dr.serial_number))
                        )
                   ) THEN 0 ELSE 1 END,
                   dr.decided_at DESC NULLS LAST,
                   dr.id DESC
               ) AS rn
          FROM device_requests dr
         WHERE dr.status = 'approved'
      ) x
     WHERE x.rn > 1
  LOOP
    UPDATE device_requests
       SET status = 'expired'::device_request_status
     WHERE request_id = r.request_id
       AND status = 'approved'
    RETURNING * INTO expired;
    IF expired IS NULL THEN
      CONTINUE;
    END IF;

    INSERT INTO device_request_events (request_id, from_status, to_status, actor_id, comment)
    SELECT expired.request_id, 'approved', 'expired', 'system:reconcile',
           'Superseded by the current device-marbete assignment'
     WHERE NOT EXISTS (
       SELECT 1
         FROM device_request_events e
        WHERE e.request_id = expired.request_id
          AND e.from_status = 'approved'
          AND e.to_status = 'expired'
     );

    INSERT INTO audit_log
      (actor_id, actor_email, action, entity_type, entity_id, after_jsonb, otp_id, ip, user_agent)
    VALUES
      ('system:reconcile', NULL, 'device_request.expire', 'device_request',
       expired.request_id::text,
       jsonb_build_object(
         'from_status', 'approved',
         'to_status', 'expired',
         'reason', 'single_approved_per_marbete'
       ),
       NULL, NULL, NULL);

    SELECT d.* INTO dev
      FROM dispositivos d
     WHERE (r.device_id IS NOT NULL AND d.id = r.device_id)
        OR lower(btrim(d.serial_number)) = lower(btrim(r.serial_number))
     ORDER BY CASE WHEN d.id = r.device_id THEN 0 ELSE 1 END
     LIMIT 1;
    IF dev.id IS NULL THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
        FROM device_assignments a
       WHERE a.dispositivo_id = dev.id
         AND a.estado = 'entregado'
         AND a.marbete_id <> r.marbete_id
    ) THEN
      CONTINUE;
    END IF;

    UPDATE device_assignments
       SET estado = 'devuelto',
           devuelto_en = now(),
           devuelto_por = 'system:reconcile',
           motivo_devolucion = 'replaced'
     WHERE dispositivo_id = dev.id
       AND estado = 'entregado'
       AND marbete_id = r.marbete_id
    RETURNING * INTO returned;
    IF returned.id IS NOT NULL THEN
      INSERT INTO audit_log
        (actor_id, actor_email, action, entity_type, entity_id, after_jsonb, otp_id, ip, user_agent)
      VALUES
        ('system:reconcile', NULL, 'dispositivo.devuelto', 'device_assignment',
         returned.id::text,
         jsonb_build_object(
           'assignment_id', returned.id,
           'dispositivo_id', returned.dispositivo_id,
           'marbete_id', returned.marbete_id
         ),
         NULL, NULL, NULL);
    END IF;

    UPDATE dispositivos
       SET status = 'revoked',
           revoked_at = now(),
           revoked_reason = 'marbete_reasignado'
     WHERE id = dev.id
       AND status = 'active'
    RETURNING * INTO revoked;
    IF revoked.id IS NOT NULL THEN
      INSERT INTO audit_log
        (actor_id, actor_email, action, entity_type, entity_id, after_jsonb, otp_id, ip, user_agent)
      VALUES
        ('system:reconcile', NULL, 'dispositivo.revoke', 'dispositivo',
         revoked.id::text,
         jsonb_build_object(
           'serial_number', revoked.serial_number,
           'reason', 'marbete_reasignado'
         ),
         NULL, NULL, NULL);
    END IF;
  END LOOP;
END $$;

COMMIT;
