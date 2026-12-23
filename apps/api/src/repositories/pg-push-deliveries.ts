import type pg from 'pg';
import type { PushNoticeType } from '../lib/push-notice-types';
import type { PushNotice, PushRecipient } from '../services/push-notice-sink';

type Db = pg.Pool | pg.PoolClient;
export interface DeliveryKey { environment: string; installationId: string; occurrenceId: string; noticeType: PushNoticeType; version: number }
export interface RetryDelivery { key: DeliveryKey; notice: PushNotice; recipient: PushRecipient; attempts: number }
export class PgPushDeliveriesRepo {
  constructor(private readonly db: Db) {}
  async beginDelivery(key: DeliveryKey): Promise<boolean> {
    const r = await this.db.query(`INSERT INTO push_deliveries(environment,installation_id,occurrence_id,notice_type,version,outcome,attempts) VALUES($1,$2,$3,$4,$5,'sending',1) ON CONFLICT DO NOTHING`, [key.environment,key.installationId,key.occurrenceId,key.noticeType,key.version]);
    return r.rowCount === 1;
  }
  async finishDelivery(key: DeliveryKey, outcome: string): Promise<void> {
    await this.db.query(`UPDATE push_deliveries SET outcome=$6,response_outcome=$6,completed_at=now(),
        next_attempt_at=CASE WHEN $6='transient' AND attempts < 3 THEN now()+CASE attempts WHEN 1 THEN interval '1 minute' WHEN 2 THEN interval '5 minutes' ELSE interval '15 minutes' END ELSE NULL END
      WHERE environment=$1 AND installation_id=$2 AND occurrence_id=$3 AND notice_type=$4 AND version=$5`, [key.environment,key.installationId,key.occurrenceId,key.noticeType,key.version,outcome]);
    if (outcome === 'invalid_token') await this.db.query('UPDATE push_installations SET expires_at=now() WHERE installation_id=$1 AND project_id=$2 AND environment=$3', [key.installationId, process.env.FCM_PROJECT_ID ?? '', key.environment]);
  }

  async claimDueRetries(now: Date, limit = 500): Promise<RetryDelivery[]> {
    // A delivery still in `sending` past the grace window means the process died between claiming
    // it and recording an outcome, so the acceptance is unknown. S5 forbids resending it, but
    // leaving it invisible to every claim query is worse than recording it: close it as a
    // terminal uncertain attempt so it is reportable and can never be resent.
    await this.db.query(`UPDATE push_deliveries SET outcome='uncertain',completed_at=$1,next_attempt_at=NULL
        WHERE outcome='sending' AND attempted_at < $1::timestamptz - interval '15 minutes'`, [now]);
    const result = await this.db.query<{
      environment: string; installation_id: string; occurrence_id: string; notice_type: PushNoticeType; version: number; attempts: number;
      course_id: string; starts_at: Date; previous_starts_at: Date | null; scheduled_at: Date; project_id: string;
      canvas_user_id: number; fcm_token: string; platform: 'android' | 'ios'; session_id: string; device_id: number; session_expires_at: Date;
    }>(`WITH due AS (
        SELECT id FROM push_deliveries
         WHERE outcome='transient' AND attempts < 3 AND next_attempt_at <= $1
         ORDER BY next_attempt_at,id LIMIT $2 FOR UPDATE SKIP LOCKED
      ), claimed AS (
        UPDATE push_deliveries d SET outcome='sending',attempts=d.attempts+1,attempted_at=$1,completed_at=NULL,next_attempt_at=NULL
         FROM due WHERE d.id=due.id RETURNING d.environment,d.installation_id,d.occurrence_id,d.notice_type,d.version,d.attempts
      )
      SELECT c.environment,c.installation_id,c.occurrence_id,c.notice_type,c.version,c.attempts,
             j.course_id,j.starts_at,j.previous_starts_at,j.scheduled_at,p.project_id,p.canvas_user_id::int,
             p.fcm_token,p.platform,s.id AS session_id,s.device_id::int,s.expires_at AS session_expires_at
        FROM claimed c
        JOIN push_reminder_jobs j ON j.occurrence_id=c.occurrence_id AND j.version=c.version AND j.notice_type=c.notice_type
        JOIN push_installations p ON p.installation_id=c.installation_id AND p.environment=c.environment AND p.project_id=$3
        JOIN sessions s ON s.id=p.session_id` , [now, limit, process.env.FCM_PROJECT_ID ?? '']);
    return result.rows.map((row) => ({
      key: { environment: row.environment, installationId: row.installation_id, occurrenceId: row.occurrence_id, noticeType: row.notice_type, version: row.version },
      notice: { occurrenceId: row.occurrence_id, courseId: row.course_id, version: row.version, noticeType: row.notice_type,
        startsAt: new Date(row.starts_at), previousStartsAt: row.previous_starts_at ? new Date(row.previous_starts_at) : null,
        scheduledAt: new Date(row.scheduled_at), environment: row.environment, projectId: row.project_id },
      recipient: { installationId: row.installation_id, canvasUserId: row.canvas_user_id, fcmToken: row.fcm_token, platform: row.platform,
        sessionId: row.session_id, deviceId: row.device_id, sessionExpiresAt: new Date(row.session_expires_at) },
      attempts: row.attempts,
    }));
  }
}
