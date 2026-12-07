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
  it('enforces one durable attempt per environment, installation, occurrence, type and version', async () => {
    const repo = new PgPushDeliveriesRepo(pool);
    const key = { environment: 'qa', installationId: 'install', occurrenceId: 'o', noticeType: 'class_reminder' as const, version: 1 };
    expect(await repo.beginDelivery(key)).toBe(true);
    expect(await repo.beginDelivery(key)).toBe(false);
    await repo.finishDelivery(key, 'uncertain');
    expect((await pool.query('SELECT outcome FROM push_deliveries')).rows).toEqual([{ outcome: 'uncertain' }]);
  });
});
