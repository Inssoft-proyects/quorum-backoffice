import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { migrate } from '../../src/migrations';
import { PgPushInstallationsRepo } from '../../src/repositories/pg-push-installations';
import { PgPushOccurrencesRepo } from '../../src/repositories/pg-push-occurrences';
import { PortalPushSource, type PushOccurrence } from '../../src/services/portal-push-source';
import { PushSchedulerService } from '../../src/services/push-scheduler-service';
import { registerPushPortalStub } from '../fixtures/push-portal-stub';

const DATABASE_URL = process.env['PUSH_SCHEDULER_DISPOSABLE_DATABASE_URL'];
const ACKNOWLEDGED = process.env['PUSH_SCHEDULER_DATABASE_DISPOSABLE'] === 'YES';
const ENABLED = Boolean(DATABASE_URL && ACKNOWLEDGED);
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', 'migrations');
if (ENABLED && new URL(DATABASE_URL!).pathname !== '/quorum_backoffice_push_test') {
  throw new Error('push scheduler integration requires database quorum_backoffice_push_test');
}
const describeDisposable = ENABLED ? describe : describe.skip;
const makeOccurrence = (id: string, start: Date, version = 1, status: 'confirmed' | 'cancelled' = 'confirmed'): PushOccurrence => ({
  occurrence_id: id, course_id: 'course-push-test', source: 'calendar', source_id: id,
  starts_at: start.toISOString(), ends_at: new Date(start.getTime() + 3_600_000).toISOString(),
  all_day: false, status, version, context_code: 'course_course-push-test',
  section_id: null, group_id: null, updated_at: '2026-01-01T00:00:00.000Z',
});

describeDisposable('push planner integration (isolated schema on disposable PostgreSQL)', () => {
  let adminPool: Pool;
  let pool: Pool;
  let schema: string;
  let occurrences: PgPushOccurrencesRepo;
  const now = new Date('2026-01-01T00:00:00.000Z');

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: DATABASE_URL!, max: 2 });
    schema = `push_scheduler_${randomUUID().replace(/-/g, '')}`;
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: DATABASE_URL!, max: 8, options: `-c search_path=${schema}` });
    const result = await migrate({ pool, dir: MIGRATIONS_DIR });
    expect(result.applied).toContain('0032_push_occurrences.sql');
    expect(result.applied).toContain('0033_push_jobs.sql');
    expect(result.applied).toContain('0043_push_created_deleted_notices.sql');
    occurrences = new PgPushOccurrencesRepo(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE push_deliveries,push_notice_audit,push_reminder_jobs,push_occurrences,push_installations,sessions,dispositivos,students_cache CASCADE');
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (adminPool && schema) {
      await adminPool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await adminPool.end();
    }
  });

  it('re-applies planner migrations safely and exposes the exact S13/S14 job and audit names', async () => {
    for (const filename of ['0032_push_occurrences.sql', '0033_push_jobs.sql']) {
      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, filename), 'utf8');
      await pool.query(sql);
      await pool.query(sql);
    }
    const jobs = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='push_reminder_jobs' ORDER BY ordinal_position`, [schema],
    );
    expect(jobs.rows.map((row) => row.column_name)).toEqual([
      'id','occurrence_id','course_id','version','notice_type','starts_at','previous_starts_at','scheduled_at','state','created_at','updated_at',
    ]);
    const audit = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='push_notice_audit'`, [schema],
    );
    expect(audit.rows.map((row) => row.column_name)).toContain('notice_type');
    expect(audit.rows.map((row) => row.column_name)).not.toContain('type');
  });

  it('persists the exact ten-minute boundary and omits a reminder below it', async () => {
    const exact = makeOccurrence('exact-ten', new Date(now.getTime() + 600_000));
    const short = makeOccurrence('under-ten', new Date(now.getTime() + 599_999));
    await occurrences.reconcile([exact, short], { start: new Date(now.getTime() - 86_400_000), end: new Date(now.getTime() + 31 * 86_400_000) }, now);
    const jobs = await pool.query<{ occurrence_id: string; notice_type: string; scheduled_at: Date }>(
      'SELECT occurrence_id,notice_type,scheduled_at FROM push_reminder_jobs ORDER BY occurrence_id,notice_type',
    );
    expect(jobs.rows).toEqual([
      { occurrence_id: 'exact-ten', notice_type: 'class_created', scheduled_at: now },
      { occurrence_id: 'exact-ten', notice_type: 'class_reminder', scheduled_at: now },
      { occurrence_id: 'under-ten', notice_type: 'class_created', scheduled_at: now },
    ]);
  });

  it('announces creation and deletion of future occurrences', async () => {
    const future = new Date(now.getTime() + 48 * 60 * 60_000);
    const scope = { start: now, end: new Date(now.getTime() + 3 * 86_400_000) };
    await occurrences.reconcile([makeOccurrence('lifecycle', future)], scope, now);
    const created = await pool.query<{ notice_type: string }>(
      "SELECT notice_type FROM push_reminder_jobs WHERE occurrence_id='lifecycle' ORDER BY notice_type",
    );
    expect(created.rows.map((row) => row.notice_type)).toEqual(['class_created', 'class_reminder']);

    await occurrences.reconcile([], scope, now);
    const jobs = await pool.query<{ notice_type: string; version: number; state: string }>(
      "SELECT notice_type,version,state FROM push_reminder_jobs WHERE occurrence_id='lifecycle' ORDER BY notice_type,version",
    );
    expect(jobs.rows).toEqual([
      { notice_type: 'class_created', version: 1, state: 'invalidated' },
      { notice_type: 'class_deleted', version: 2, state: 'pending' },
      { notice_type: 'class_reminder', version: 1, state: 'invalidated' },
    ]);
    const occurrence = await pool.query<{ status: string; version: number; previous_starts_at: Date | null }>(
      "SELECT status,version,previous_starts_at FROM push_occurrences WHERE occurrence_id='lifecycle'",
    );
    expect(occurrence.rows).toEqual([{ status: 'cancelled', version: 2, previous_starts_at: future }]);

    // A repeated empty snapshot must not duplicate the deletion notice.
    await occurrences.reconcile([], scope, now);
    const deleted = await pool.query<{ notice_type: string; state: string }>(
      "SELECT notice_type,state FROM push_reminder_jobs WHERE occurrence_id='lifecycle' AND notice_type='class_deleted'",
    );
    expect(deleted.rows).toEqual([{ notice_type: 'class_deleted', state: 'pending' }]);
  });

  it('uses the previous start for cancellation and applies inclusive 24-hour reschedule boundary', async () => {
    const atBoundaryStart = new Date(now.getTime() + 1440 * 60_000);
    const overBoundaryStart = new Date(now.getTime() + 1441 * 60_000);
    const cancelledStart = new Date(now.getTime() + 90 * 60_000);
    const scope = { start: now, end: new Date(now.getTime() + 2 * 86_400_000) };
    await occurrences.reconcile([
      makeOccurrence('at-24h', atBoundaryStart),
      makeOccurrence('over-24h', overBoundaryStart),
      makeOccurrence('cancelled', cancelledStart),
    ], scope, now);
    await occurrences.reconcile([
      makeOccurrence('at-24h', new Date(now.getTime() + 60 * 60_000), 2),
      makeOccurrence('over-24h', new Date(now.getTime() + 60 * 60_000), 2),
      makeOccurrence('cancelled', cancelledStart, 2, 'cancelled'),
    ], scope, now);

    const rows = await pool.query<{ occurrence_id: string; notice_type: string; previous_starts_at: Date | null; state: string }>(
      `SELECT occurrence_id,notice_type,previous_starts_at,state FROM push_reminder_jobs
        WHERE notice_type IN ('class_rescheduled','class_cancelled') ORDER BY occurrence_id`,
    );
    expect(rows.rows).toEqual([
      { occurrence_id: 'at-24h', notice_type: 'class_rescheduled', previous_starts_at: new Date(now.getTime() + 1440 * 60_000), state: 'pending' },
      { occurrence_id: 'cancelled', notice_type: 'class_cancelled', previous_starts_at: cancelledStart, state: 'pending' },
    ]);
  });

  it('invalidates old reminders and enforces occurrence/version/notice uniqueness', async () => {
    const oldStart = new Date(now.getTime() + 60 * 60_000);
    await occurrences.reconcile([makeOccurrence('rotate', oldStart)], { start: now, end: new Date(now.getTime() + 2 * 86_400_000) }, now);
    await occurrences.reconcile([makeOccurrence('rotate', new Date(now.getTime() + 2 * 60 * 60_000), 2)], { start: now, end: new Date(now.getTime() + 2 * 86_400_000) }, now);
    const states = await pool.query<{ version: number; notice_type: string; state: string }>(
      `SELECT version,notice_type,state FROM push_reminder_jobs WHERE occurrence_id='rotate' ORDER BY version`,
    );
    expect(states.rows).toEqual([
      { version: 1, notice_type: 'class_created', state: 'invalidated' },
      { version: 1, notice_type: 'class_reminder', state: 'invalidated' },
      { version: 2, notice_type: 'class_rescheduled', state: 'pending' },
      { version: 2, notice_type: 'class_reminder', state: 'pending' },
    ]);
    await expect(pool.query(`INSERT INTO push_reminder_jobs
      (occurrence_id,course_id,version,notice_type,starts_at,scheduled_at,state)
      VALUES ('rotate','course-push-test',2,'class_reminder',$1,$1,'pending')`, [now])).rejects.toThrow();
  });

  it('leaves durable occurrence and job state untouched when complete source reconciliation fails', async () => {
    await occurrences.reconcile([makeOccurrence('stable', new Date(now.getTime() + 60 * 60_000))], { start: now, end: new Date(now.getTime() + 2 * 86_400_000) }, now);
    const before = await pool.query('SELECT * FROM push_occurrences ORDER BY occurrence_id');
    const jobsBefore = await pool.query('SELECT * FROM push_reminder_jobs ORDER BY id');
    const portal = Fastify();
    registerPushPortalStub(portal, 'integration-token', 503);
    const address = await portal.listen({ host: '127.0.0.1', port: 0 });
    try {
      const source = new PortalPushSource({ baseUrl: address, serviceToken: 'integration-token' });
      const scheduler = new PushSchedulerService(source, occurrences, {} as never, {} as never, {
        intervalMs: 1000, lookAheadMs: 31 * 86_400_000, reconcilePastMs: 86_400_000,
        reconcileFutureMs: 31 * 86_400_000, environment: 'test', projectId: 'project',
      });
      await expect(scheduler.reconcile(now)).rejects.toMatchObject({ message: 'canvas_api_503' });
      expect((await pool.query('SELECT * FROM push_occurrences ORDER BY occurrence_id')).rows).toEqual(before.rows);
      expect((await pool.query('SELECT * FROM push_reminder_jobs ORDER BY id')).rows).toEqual(jobsBefore.rows);
    } finally {
      await portal.close();
    }
  });

  it('marks a due job failed when the sink reports a recipient failure', async () => {
    // Start in the past so the newly observed occurrence plans no class_created job
    // and this test isolates the manually seeded due reminders.
    const start = new Date(now.getTime() - 5 * 60_000);
    await occurrences.reconcile([makeOccurrence('failed-job', start), makeOccurrence('succeeded-job', start)], { start: now, end: new Date(now.getTime() + 2 * 86_400_000) }, now);
    await pool.query(`INSERT INTO push_reminder_jobs (occurrence_id,course_id,version,notice_type,starts_at,scheduled_at,state)
      VALUES ('failed-job','course-push-test',1,'class_reminder',$1,$2,'pending'),
             ('succeeded-job','course-push-test',1,'class_reminder',$1,$2,'pending')`, [start, new Date(now.getTime() - 1000)]);
    const seen: string[] = [];
    await occurrences.processDue(now, async (notices) => {
      seen.push(...notices.map((notice) => notice.occurrenceId));
      return notices.map((notice) => notice.occurrenceId === 'failed-job'
        ? { sent: 0, skipped: 0, failed: 1, uncertain: 0 }
        : { sent: 1, skipped: 0, failed: 0, uncertain: 0 });
    });
    expect(seen).toEqual(['failed-job', 'succeeded-job']);
    expect((await pool.query<{ occurrence_id: string; state: string }>("SELECT occurrence_id,state FROM push_reminder_jobs WHERE occurrence_id IN ('failed-job','succeeded-job') ORDER BY occurrence_id")).rows).toEqual([
      { occurrence_id: 'failed-job', state: 'failed' }, { occurrence_id: 'succeeded-job', state: 'done' },
    ]);
  });

  it('parses S9 envelopes from a local portal stub and preserves fail-closed restrictions', async () => {
    const app = Fastify();
    registerPushPortalStub(app, 'integration-token');
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const source = new PortalPushSource({ baseUrl: address, serviceToken: 'integration-token' });
      expect(await source.getAudiences('c-10')).toMatchObject({ course_id: 'c-10', restriction: 'course', unresolved_restriction: false,
        eligible: [{ canvas_user_id: 101, enrollment_state: 'active', section_ids: ['20'], group_ids: [] }] });
      expect(await source.fetchOccurrences(new Date('2025-12-31T00:00:00Z'), new Date('2026-01-02T00:00:00Z'))).toMatchObject([
        { occurrence_id: 'restricted', course_id: 'c-10', ends_at: null }, { occurrence_id: 'unresolved', course_id: 'c-10' },
      ]);
      expect(await source.getAudiences('c-10', 'restricted')).toMatchObject({ restriction: 'section', eligible: [], unresolved_restriction: false });
      expect(await source.getAudiences('c-10', 'unresolved')).toMatchObject({ restriction: 'unresolved', eligible: [], unresolved_restriction: true });
      const unauthorized = new PortalPushSource({ baseUrl: address, serviceToken: 'wrong-token' });
      await expect(unauthorized.getAudiences('c-10')).rejects.toMatchObject({ message: 'canvas_api_401' });
    } finally {
      await app.close();
    }
  });

  it('dispatches only audience members with active installations, valid sessions, and authorized devices', async () => {
    // Start in the past so creation notices are not planned for these fixtures and
    // only the manually seeded reminder jobs drive the dispatch assertions.
    const start = new Date(now.getTime() - 5 * 60_000);
    const occurrence = makeOccurrence('due', start);
    await occurrences.reconcile([occurrence], { start: now, end: new Date(now.getTime() + 2 * 86_400_000) }, now);
    await pool.query(`INSERT INTO push_reminder_jobs (occurrence_id,course_id,version,notice_type,starts_at,scheduled_at,state)
      VALUES ('due','course-push-test',1,'class_reminder',$1,$2,'pending')`, [start, new Date(now.getTime() - 1000)]);

    const device = await pool.query<{ id: number }>(`INSERT INTO dispositivos(serial_number,status,created_by)
      VALUES ('push-scheduler-device','active','integration-test') RETURNING id`);
    const deviceId = device.rows[0]!.id;
    const seed = async (userId: number, expiry: Date, deviceIsActive = true) => {
      const sessionId = `sched-${userId}-${randomUUID()}`;
      await pool.query('INSERT INTO students_cache(canvas_user_id,full_name,email) VALUES($1,$2,$3)', [userId, `Student ${userId}`, `student-${userId}@example.invalid`]);
      let linkedDeviceId = deviceId;
      if (!deviceIsActive) {
        const revoked = await pool.query<{ id: number }>(`INSERT INTO dispositivos(serial_number,status,created_by)
          VALUES($1,'active','integration-test') RETURNING id`, [`push-scheduler-revoked-${userId}`]);
        linkedDeviceId = revoked.rows[0]!.id;
        await pool.query("UPDATE dispositivos SET status='revoked',revoked_at=now() WHERE id=$1", [linkedDeviceId]);
      }
      await pool.query(`INSERT INTO sessions(id,user_id,kind,canvas_user_id,device_id,expires_at)
        VALUES($1,NULL,'student',$2,$3,$4)`, [sessionId,userId,linkedDeviceId,expiry]);
      await pool.query(`INSERT INTO push_installations(installation_id,project_id,environment,fcm_token,platform,canvas_user_id,device_id,session_id,expires_at)
        VALUES($1,'project','test',$2,'android',$3,$4,$5,$6)`, [String(userId).padStart(32, '0'),`token-${userId}`,userId,linkedDeviceId,sessionId,expiry]);
    };
    await seed(101, new Date(Date.now() + 3_600_000));
    await seed(102, new Date(Date.now() - 1000));
    await seed(103, new Date(Date.now() + 3_600_000));
    await seed(104, new Date(Date.now() + 3_600_000), false);
    const unresolvedOccurrence = makeOccurrence('unresolved', start);
    const source = {
      fetchOccurrences: jest.fn().mockResolvedValue([occurrence, unresolvedOccurrence]),
      getAudiences: jest.fn(async (_courseId: string, occurrenceId: string) => occurrenceId === 'unresolved'
        ? { course_id: 'course-push-test', occurrence_id: 'unresolved', restriction: 'unresolved', unresolved_restriction: true, generated_at: now.toISOString(), eligible: [] }
        : { course_id: 'course-push-test', occurrence_id: 'due', restriction: 'course', unresolved_restriction: false, generated_at: now.toISOString(), eligible: [
          { canvas_user_id: 101, enrollment_state: 'active', section_ids: [], group_ids: [] },
          { canvas_user_id: 102, enrollment_state: 'active', section_ids: [], group_ids: [] },
          { canvas_user_id: 104, enrollment_state: 'active', section_ids: [], group_ids: [] },
        ] }),
    };
    const sink = { dispatch: jest.fn().mockResolvedValue({ sent: 1, skipped: 0, failed: 0, uncertain: 0 }) };
    const scheduler = new PushSchedulerService(source as never, occurrences, new PgPushInstallationsRepo(pool), sink, {
      intervalMs: 1000, lookAheadMs: 31 * 86_400_000, reconcilePastMs: 86_400_000,
      reconcileFutureMs: 31 * 86_400_000, environment: 'test', projectId: 'project',
    });
    await scheduler.runExclusive(now);
    const recipients = sink.dispatch.mock.calls[0]?.[1] as Array<{ canvasUserId: number }>;
    expect(recipients.map((recipient) => recipient.canvasUserId)).toEqual([101]);
    expect((await pool.query<{ state: string }>("SELECT state FROM push_reminder_jobs WHERE occurrence_id='due'")).rows[0]?.state).toBe('done');

    await pool.query(`INSERT INTO push_reminder_jobs (occurrence_id,course_id,version,notice_type,starts_at,scheduled_at,state)
      VALUES ('unresolved','course-push-test',1,'class_reminder',$1,$2,'pending')`, [start, new Date(now.getTime() - 1000)]);
    await scheduler.runExclusive(now);
    expect(sink.dispatch.mock.calls[1]?.[1]).toEqual([]);
    expect((await pool.query<{ state: string }>("SELECT state FROM push_reminder_jobs WHERE occurrence_id='unresolved'")).rows[0]?.state).toBe('done');
  });
});
