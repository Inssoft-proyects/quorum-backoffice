import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Pool } from 'pg';
import { migrate } from '../../src/migrations';
import { PgPushDeliveriesRepo } from '../../src/repositories/pg-push-deliveries';

const url = process.env['PUSH_DISPATCH_DISPOSABLE_DATABASE_URL'];
const enabled = Boolean(url && process.env['PUSH_DISPATCH_DATABASE_DISPOSABLE'] === 'YES');
if (enabled && new URL(url!).pathname !== '/quorum_backoffice_push_test') throw new Error('push dispatch integration tests require database quorum_backoffice_push_test');
const describeDisposable = enabled ? describe : describe.skip;
describeDisposable('push dispatch delivery persistence (disposable PostgreSQL only)', () => {
  let admin: Pool; let pool: Pool; let schema: string;
  beforeAll(async () => {
    admin = new Pool({ connectionString: url }); schema = `push_dispatch_${randomUUID().replace(/-/g, '')}`;
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await migrate({ pool, dir: path.resolve(__dirname, '..', '..', 'migrations') });
  });
  afterAll(async () => { await pool?.end(); if (schema) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin?.end(); });
  it('enforces delivery uniqueness and schedules transient attempts with a three-attempt terminal cap', async () => {
    const repo = new PgPushDeliveriesRepo(pool);
    const key = { environment: 'qa', installationId: 'install', occurrenceId: 'o', noticeType: 'class_reminder' as const, version: 1 };
    expect(await repo.beginDelivery(key)).toBe(true);
    expect(await repo.beginDelivery(key)).toBe(false);
    await repo.finishDelivery(key, 'transient');
    const first = (await pool.query(`SELECT attempts, EXTRACT(EPOCH FROM (next_attempt_at-now())) AS delay FROM push_deliveries`)).rows[0];
    expect(first.attempts).toBe(1);
    expect(Number(first.delay)).toBeGreaterThan(59);
    expect(Number(first.delay)).toBeLessThanOrEqual(60);
    await pool.query('UPDATE push_deliveries SET attempts=2,next_attempt_at=now()');
    await repo.finishDelivery(key, 'transient');
    const second = Number((await pool.query(`SELECT EXTRACT(EPOCH FROM (next_attempt_at-now())) AS delay FROM push_deliveries`)).rows[0].delay);
    expect(second).toBeGreaterThan(299);
    expect(second).toBeLessThanOrEqual(300);
    await pool.query('UPDATE push_deliveries SET attempts=3,next_attempt_at=now()');
    await repo.finishDelivery(key, 'transient');
    // The third attempt is terminal. Nothing may be rescheduled, otherwise an operator or a
    // later pass reads a finished delivery as a pending retry.
    expect((await pool.query('SELECT next_attempt_at FROM push_deliveries')).rows).toEqual([{ next_attempt_at: null }]);
    expect(await repo.claimDueRetries(new Date())).toEqual([]);
    await repo.finishDelivery(key, 'uncertain');
    expect((await pool.query('SELECT outcome, next_attempt_at FROM push_deliveries')).rows).toEqual([{ outcome: 'uncertain', next_attempt_at: null }]);
  });

  it('turns a delivery abandoned in sending into a terminal uncertain record instead of leaving it invisible', async () => {
    const repo = new PgPushDeliveriesRepo(pool);
    const key = { environment: 'qa', installationId: 'orphan', occurrenceId: 'orphan-o', noticeType: 'class_reminder' as const, version: 1 };
    expect(await repo.beginDelivery(key)).toBe(true);
    await pool.query(`UPDATE push_deliveries SET attempted_at=now()-interval '16 minutes' WHERE installation_id='orphan'`);
    await repo.claimDueRetries(new Date());
    expect((await pool.query(`SELECT outcome,next_attempt_at,attempts FROM push_deliveries WHERE installation_id='orphan'`)).rows)
      .toEqual([{ outcome: 'uncertain', next_attempt_at: null, attempts: 1 }]);
    // A lost acceptance is never resent, per S5, not even long afterwards.
    expect(await repo.claimDueRetries(new Date(Date.now() + 3_600_000))).toEqual([]);
  });

  it('skips locked retry rows and atomically claims a due delivery only once', async () => {
    const repo = new PgPushDeliveriesRepo(pool);
    const key = { environment: 'qa', installationId: 'locked-install', occurrenceId: 'locked-retry', noticeType: 'class_reminder' as const, version: 1 };
    await repo.beginDelivery(key);
    await repo.finishDelivery(key, 'transient');
    await pool.query(`UPDATE push_deliveries SET next_attempt_at=now()-interval '1 second'`);
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM push_deliveries FOR UPDATE');
      expect(await repo.claimDueRetries(new Date())).toEqual([]);
      await blocker.query('COMMIT');
      expect(await repo.claimDueRetries(new Date())).toEqual([]);
      expect((await pool.query('SELECT attempts,outcome FROM push_deliveries WHERE occurrence_id=$1', [key.occurrenceId])).rows).toEqual([{ attempts: 2, outcome: 'sending' }]);
      expect(await repo.claimDueRetries(new Date())).toEqual([]);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  });

  it('deactivates only definitive invalid tokens, not configuration failures', async () => {
    const installationId = '12345678901234567890123456789012';
    const sessionId = 'push_dispatch_test_session';
    const projectId = 'push-dispatch-project';
    await pool.query(`INSERT INTO students_cache (canvas_user_id,full_name,email,is_active) VALUES (778001,'Test','test@example.invalid',TRUE)`);
    const device = await pool.query<{ id: number }>(`INSERT INTO dispositivos (serial_number,status,created_by) VALUES ('PUSH-DISPATCH-DEVICE','active','integration-test') RETURNING id`);
    await pool.query(`INSERT INTO sessions (id,user_id,kind,canvas_user_id,device_id,expires_at) VALUES ($1,NULL,'student',778001,$2,now()+interval '1 hour')`, [sessionId, device.rows[0]!.id]);
    await pool.query(`INSERT INTO push_installations (installation_id,project_id,environment,fcm_token,platform,canvas_user_id,device_id,session_id,expires_at) VALUES ($1,$2,'qa','not-a-real-token','android',778001,$3,$4,now()+interval '1 hour')`, [installationId, projectId, device.rows[0]!.id, sessionId]);
    const previousProject = process.env.FCM_PROJECT_ID;
    process.env.FCM_PROJECT_ID = projectId;
    try {
      const repo = new PgPushDeliveriesRepo(pool);
      const key = { environment: 'qa', installationId, occurrenceId: 'invalidate-test', noticeType: 'class_reminder' as const, version: 1 };
      await repo.beginDelivery(key);
      await repo.finishDelivery(key, 'configuration');
      expect(Number((await pool.query(`SELECT EXTRACT(EPOCH FROM (expires_at-now())) AS remaining FROM push_installations`)).rows[0]!.remaining)).toBeGreaterThan(0);
      expect(await repo.claimDueRetries(new Date(Date.now() + 60_000))).toEqual([]);
      expect((await pool.query('SELECT outcome,attempts FROM push_deliveries WHERE occurrence_id=$1', [key.occurrenceId])).rows).toEqual([{ outcome: 'configuration', attempts: 1 }]);
      await repo.finishDelivery(key, 'invalid_token');
      expect(Number((await pool.query(`SELECT EXTRACT(EPOCH FROM (expires_at-now())) AS remaining FROM push_installations`)).rows[0]!.remaining)).toBeLessThanOrEqual(0);
    } finally {
      if (previousProject === undefined) delete process.env.FCM_PROJECT_ID;
      else process.env.FCM_PROJECT_ID = previousProject;
    }
  });
});
