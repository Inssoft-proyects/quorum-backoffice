import type pg from 'pg';
import type { PushOccurrence } from '../services/portal-push-source';
import { planOccurrence, type PlannedNotice } from '../services/push-schedule-rules';
import type { PushDispatchResult, PushNotice } from '../services/push-notice-sink';

interface PushDb {
  query<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<pg.QueryResult<T>>;
  tx?<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  connect?(): Promise<pg.PoolClient>;
}
type Client = pg.Pool | pg.PoolClient | PushDb;

interface DueJob extends PushNotice { id: number; status: 'confirmed' | 'cancelled'; currentVersion: number }

export class PgPushOccurrencesRepo {
  constructor(private readonly db: Client) {}

  async reconcile(items: PushOccurrence[], scope: { start: Date; end: Date }, now = new Date()): Promise<void> {
    await this.transaction(async (client) => {
      const ids = items.map((item) => item.occurrence_id);
      for (const item of items) {
        const prior = await client.query<{ starts_at: Date; version: number; status: 'confirmed' | 'cancelled' }>(
          'SELECT starts_at, version, status FROM push_occurrences WHERE occurrence_id=$1 FOR UPDATE',
          [item.occurrence_id],
        );
        const old = prior.rows[0];
        const changed = !old || old.version !== item.version || old.status !== item.status || new Date(old.starts_at).getTime() !== Date.parse(item.starts_at);
        const previous = old && changed && old.status === 'confirmed' ? new Date(old.starts_at) : null;
        await client.query(`INSERT INTO push_occurrences (occurrence_id,course_id,starts_at,previous_starts_at,status,version,last_seen,title)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (occurrence_id) DO UPDATE SET course_id=EXCLUDED.course_id,
          starts_at=EXCLUDED.starts_at, previous_starts_at=EXCLUDED.previous_starts_at,status=EXCLUDED.status,
          version=EXCLUDED.version,last_seen=EXCLUDED.last_seen,title=EXCLUDED.title`,
        [item.occurrence_id, item.course_id, item.starts_at, previous, item.status, item.version, now, item.title ?? null]);

        if (!changed) {
          await client.query('UPDATE push_occurrences SET last_seen=$2 WHERE occurrence_id=$1', [item.occurrence_id, now]);
          continue;
        }

        await client.query("UPDATE push_reminder_jobs SET state='invalidated',updated_at=$2 WHERE occurrence_id=$1 AND state='pending'", [item.occurrence_id, now]);
        const notices = planOccurrence({ status: item.status, startsAt: new Date(item.starts_at), previousStartsAt: previous, now, isNew: !old });
        await this.insertNotices(client, item.occurrence_id, item.course_id, item.version, new Date(item.starts_at), notices);
      }

      // Missing rows are tombstoned only after the complete portal page set has been fetched.
      const missing = await client.query<{ occurrence_id: string; course_id: string; starts_at: Date; version: number }>(
        `SELECT occurrence_id,course_id,starts_at,version FROM push_occurrences
          WHERE status='confirmed' AND starts_at >= $1 AND starts_at < $2
            AND NOT (occurrence_id = ANY($3::text[])) FOR UPDATE`,
        [scope.start, scope.end, ids],
      );
      for (const row of missing.rows) {
        const startsAt = new Date(row.starts_at);
        const version = row.version + 1;
        await client.query("UPDATE push_occurrences SET status='cancelled',previous_starts_at=starts_at,version=$2,last_seen=$3 WHERE occurrence_id=$1", [row.occurrence_id, version, now]);
        await client.query("UPDATE push_reminder_jobs SET state='invalidated',updated_at=$2 WHERE occurrence_id=$1 AND state='pending'", [row.occurrence_id, now]);
        const notices = planOccurrence({ status: 'cancelled', startsAt, previousStartsAt: startsAt, now, deleted: true });
        await this.insertNotices(client, row.occurrence_id, row.course_id, version, startsAt, notices);
      }
    });
  }

  async processDue(now: Date, dispatch: (notices: PushNotice[]) => Promise<PushDispatchResult[]>, limit = 100): Promise<number> {
    return this.transaction(async (client) => {
      const due = await client.query<DueJob>(
        `SELECT j.id,j.occurrence_id AS "occurrenceId",j.course_id AS "courseId",j.version,
                j.notice_type AS "noticeType",j.starts_at AS "startsAt",j.previous_starts_at AS "previousStartsAt",
                j.scheduled_at AS "scheduledAt",o.status,o.version AS "currentVersion",o.title AS "title"
           FROM push_reminder_jobs j JOIN push_occurrences o USING (occurrence_id)
          WHERE j.state='pending' AND j.scheduled_at <= $1
          ORDER BY j.scheduled_at,j.id LIMIT $2 FOR UPDATE OF j SKIP LOCKED`,
        [now, limit],
      );

      const dispatchable: Array<{ row: DueJob; notice: PushNotice }> = [];
      for (const row of due.rows) {
        const expectsCancelled = row.noticeType === 'class_cancelled' || row.noticeType === 'class_deleted';
        const validState = row.version === row.currentVersion && (expectsCancelled ? row.status === 'cancelled' : row.status === 'confirmed');
        if (!validState) {
          await client.query("UPDATE push_reminder_jobs SET state='invalidated',updated_at=$2 WHERE id=$1", [row.id, now]);
          continue;
        }
        dispatchable.push({ row, notice: {
          occurrenceId: row.occurrenceId,
          courseId: row.courseId,
          version: row.version,
          noticeType: row.noticeType,
          startsAt: new Date(row.startsAt),
          previousStartsAt: row.previousStartsAt ? new Date(row.previousStartsAt) : null,
          scheduledAt: new Date(row.scheduledAt),
          environment: '',
          projectId: '',
          title: row.title ?? null,
        } });
      }
      if (dispatchable.length) {
        let results: PushDispatchResult[];
        try {
          results = await dispatch(dispatchable.map(({ notice }) => notice));
        } catch {
          results = [];
        }
        for (const [index, { row }] of dispatchable.entries()) {
          const state = results[index] && results[index]!.failed === 0 ? 'done' : 'failed';
          await client.query('UPDATE push_reminder_jobs SET state=$2,updated_at=$3 WHERE id=$1 AND state=\'pending\'', [row.id, state, now]);
        }
      }
      return due.rows.length;
    });
  }

  private async insertNotices(client: pg.PoolClient, occurrenceId: string, courseId: string, version: number, startsAt: Date, notices: PlannedNotice[]): Promise<void> {
    for (const notice of notices) {
      await client.query(`INSERT INTO push_reminder_jobs
        (occurrence_id,course_id,version,notice_type,starts_at,previous_starts_at,scheduled_at,state)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'pending') ON CONFLICT (occurrence_id,version,notice_type) DO NOTHING`,
      [occurrenceId, courseId, version, notice.type, startsAt, notice.previousStartsAt, notice.scheduledAt]);
      await client.query(`INSERT INTO push_notice_audit
        (occurrence_id,version,notice_type,scheduled_at,previous_starts_at)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (occurrence_id,version,notice_type) DO NOTHING`,
      [occurrenceId, version, notice.type, notice.scheduledAt, notice.previousStartsAt]);
    }
  }

  private async transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    if ('tx' in this.db && typeof this.db.tx === 'function') return this.db.tx(fn);
    if (!('connect' in this.db) || typeof this.db.connect !== 'function') return fn(this.db as pg.PoolClient);
    const client = await (this.db as pg.Pool).connect();
    try {
      await client.query('BEGIN');
      const value = await fn(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
