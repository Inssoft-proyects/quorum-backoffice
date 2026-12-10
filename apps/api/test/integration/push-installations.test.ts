import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { Pool } from 'pg';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { MFA_SESSION_COOKIE_NAME } from '@quorum-backoffice/shared';
import { migrate } from '../../src/migrations';
import { registerPushInstallationRoutes } from '../../src/routes/push-installations';

const DATABASE_URL = process.env['PUSH_INSTALLATIONS_DISPOSABLE_DATABASE_URL'];
const DISPOSABLE_ACKNOWLEDGED = process.env['PUSH_INSTALLATIONS_DATABASE_DISPOSABLE'] === 'YES';
const ENABLED = Boolean(DATABASE_URL && DISPOSABLE_ACKNOWLEDGED);
const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', 'migrations');
const INSTALLATION_ID = '12345678901234567890123456789012';
const INSTALLATION_ID_OTHER = 'abcdefghijklmnopqrstuvABCDEFGHIJ';
const SESSION_A = 'push_integration_session_A';
const SESSION_B = 'push_integration_session_B';
const SESSION_C = 'push_integration_session_C';
const PROJECT_ID = 'push-integration-project';

if (ENABLED && new URL(DATABASE_URL!).pathname !== '/quorum_backoffice_push_test') {
  throw new Error('push integration tests require database quorum_backoffice_push_test');
}

const describeDisposable = ENABLED ? describe : describe.skip;

describeDisposable('push installation HTTP integration (disposable PostgreSQL only)', () => {
  let adminPool: Pool;
  let pool: Pool;
  let app: FastifyInstance;
  let qaApp: FastifyInstance;
  let schema: string;
  let deviceId: number;

  const registerApp = async (environment: string): Promise<FastifyInstance> => {
    const instance = Fastify({ logger: false });
    await instance.register(cookie);
    instance.decorate('config', {
      FCM_PROJECT_ID: PROJECT_ID,
      FCM_ENVIRONMENT: environment,
      // S12: 30 requests per minute per MFA session.
      PUSH_INSTALLATION_RATE_LIMIT_MAX: 30,
      PUSH_INSTALLATION_RATE_LIMIT_WINDOW_SECONDS: 60,
    } as never);
    instance.decorate('pg', pool as never);
    // The route charges a per-session budget; a counter map keeps the suite
    // independent from a live Redis while exercising the same code path.
    const counters = new Map<string, number>();
    instance.decorate('redis', {
      incr: async (key: string) => {
        const next = (counters.get(key) ?? 0) + 1;
        counters.set(key, next);
        return next;
      },
      expire: async () => 1,
      ttl: async () => 60,
      del: async (key: string) => {
        counters.delete(key);
        return 1;
      },
    } as never);
    instance.setErrorHandler((error, _request, reply) => {
      const err = error as { httpStatus?: number; code?: string; message?: string };
      return reply.code(err.httpStatus ?? 500).send({ code: err.code ?? 'internal', message: err.message });
    });
    await registerPushInstallationRoutes(instance);
    return instance;
  };

  const http = (
    instance: FastifyInstance,
    method: 'PUT' | 'DELETE',
    id = INSTALLATION_ID,
    sessionId?: string,
    payload?: unknown,
  ): Promise<{ statusCode: number }> => instance.inject({
    method,
    url: `/api/v1/push/installations/${id}`,
    headers: sessionId ? { cookie: `${MFA_SESSION_COOKIE_NAME}=${sessionId}` } : {},
    ...(payload === undefined ? {} : { payload }),
  } as never) as unknown as Promise<{ statusCode: number }>;

  const putBody = (token: string, platform = 'android') => ({ provider: 'fcm', token, platform });

  beforeAll(async () => {
    if (!DATABASE_URL || !DISPOSABLE_ACKNOWLEDGED) return;
    adminPool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    schema = `push_it_${randomUUID().replace(/-/g, '')}`;
    await adminPool.query(`CREATE SCHEMA "${schema}"`);
    pool = new Pool({ connectionString: DATABASE_URL, max: 6, options: `-c search_path=${schema}` });
    const migrationResult = await migrate({ pool, dir: MIGRATIONS_DIR });
    expect(migrationResult.applied).toContain('0031_push_installations.sql');
    app = await registerApp('test');
    qaApp = await registerApp('qa');
  });

  beforeEach(async () => {
    if (!ENABLED) return;
    await pool.query('TRUNCATE push_installations CASCADE');
    await pool.query('DELETE FROM sessions');
    await pool.query('DELETE FROM dispositivos');
    await pool.query('DELETE FROM students_cache');
    await pool.query(
      `INSERT INTO students_cache (canvas_user_id, full_name, email, is_active)
       VALUES (777001, 'Push Test Student', 'push-test@example.invalid', TRUE),
              (777002, 'Other Push Student', 'other-push-test@example.invalid', TRUE)`,
    );
    const device = await pool.query<{ id: number }>(
      `INSERT INTO dispositivos (serial_number, status, created_by)
       VALUES ('PUSH-TEST-DEVICE', 'active', 'integration-test') RETURNING id`,
    );
    deviceId = device.rows[0]!.id;
    await pool.query(
      `INSERT INTO sessions (id, user_id, kind, canvas_user_id, device_id, expires_at)
       VALUES ($1, NULL, 'student', 777001, $3, now() + interval '1 hour'),
              ($2, NULL, 'student', 777001, $3, now() + interval '1 hour'),
              ($4, NULL, 'student', 777002, $3, now() + interval '1 hour'),
              ('legacy_push_session_without_device', NULL, 'student', 777001, NULL, now() + interval '1 hour')`,
      [SESSION_A, SESSION_B, deviceId, SESSION_C],
    );
  });

  afterAll(async () => {
    if (app) await app.close();
    if (qaApp) await qaApp.close();
    if (pool) await pool.end();
    if (adminPool && schema) {
      await adminPool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await adminPool.end();
    }
  });

  it('runs migration 0031 and persists idempotent registration and token rotation through HTTP', async () => {
    expect((await http(app, 'PUT', INSTALLATION_ID, SESSION_A, putBody('dummy-fcm-one'))).statusCode).toBe(204);
    expect((await http(app, 'PUT', INSTALLATION_ID, SESSION_A, putBody('dummy-fcm-one'))).statusCode).toBe(204);
    expect((await pool.query('SELECT * FROM push_installations')).rowCount).toBe(1);
    expect((await http(app, 'PUT', INSTALLATION_ID, SESSION_A, putBody('dummy-fcm-two', 'ios'))).statusCode).toBe(204);
    const rows = await pool.query<{ fcm_token: string; platform: string }>('SELECT fcm_token, platform FROM push_installations');
    expect(rows.rows).toEqual([{ fcm_token: 'dummy-fcm-two', platform: 'ios' }]);
  });

  it('replaces the session binding; late DELETE by the previous session does not revoke it', async () => {
    expect((await http(app, 'PUT', INSTALLATION_ID, SESSION_A, putBody('dummy-fcm-one'))).statusCode).toBe(204);
    expect((await http(app, 'PUT', INSTALLATION_ID, SESSION_B, putBody('dummy-fcm-two'))).statusCode).toBe(204);
    expect((await http(app, 'DELETE', INSTALLATION_ID, SESSION_A)).statusCode).toBe(204);
    const row = await pool.query<{ session_id: string; fcm_token: string }>(
      'SELECT session_id, fcm_token FROM push_installations',
    );
    expect(row.rows).toEqual([{ session_id: SESSION_B, fcm_token: 'dummy-fcm-two' }]);
    expect((await http(app, 'DELETE', INSTALLATION_ID, SESSION_B)).statusCode).toBe(204);
    expect((await pool.query('SELECT * FROM push_installations')).rowCount).toBe(0);
  });

  it('returns the contract 400, 401, and 403 statuses without writing rejected requests', async () => {
    expect((await http(app, 'PUT', 'bad-id', SESSION_A, putBody('dummy'))).statusCode).toBe(400);
    expect((await http(app, 'PUT', INSTALLATION_ID, SESSION_A, { provider: 'other', token: 'dummy', platform: 'android' })).statusCode).toBe(400);
    expect((await http(app, 'PUT', INSTALLATION_ID)).statusCode).toBe(401);
    expect((await http(app, 'PUT', INSTALLATION_ID, 'unknown_push_session')).statusCode).toBe(401);
    expect((await http(app, 'PUT', INSTALLATION_ID, 'legacy_push_session_without_device', putBody('dummy'))).statusCode).toBe(403);
    expect((await pool.query('SELECT * FROM push_installations')).rowCount).toBe(0);
  });

  it('moves a same-student token to a new installation and leaves exactly one active link', async () => {
    expect((await http(app, 'PUT', INSTALLATION_ID, SESSION_A, putBody('dummy-fcm-reinstall'))).statusCode).toBe(204);
    expect((await http(app, 'PUT', INSTALLATION_ID_OTHER, SESSION_B, putBody('dummy-fcm-reinstall'))).statusCode).toBe(204);
    const rows = await pool.query<{ installation_id: string; canvas_user_id: number; fcm_token: string }>(
      'SELECT installation_id, canvas_user_id, fcm_token FROM push_installations WHERE fcm_token = $1', ['dummy-fcm-reinstall'],
    );
    expect(rows.rows).toEqual([{ installation_id: INSTALLATION_ID_OTHER, canvas_user_id: '777001', fcm_token: 'dummy-fcm-reinstall' }]);
    expect((await pool.query('SELECT * FROM push_installations WHERE installation_id = $1', [INSTALLATION_ID])).rowCount).toBe(0);
  });

  it('keeps token ownership unique project-wide and rejects a different student without mutating the owner row', async () => {
    expect((await http(app, 'PUT', INSTALLATION_ID, SESSION_A, putBody('dummy-fcm-shared'))).statusCode).toBe(204);
    const before = await pool.query('SELECT * FROM push_installations');
    const conflict = await http(qaApp, 'PUT', INSTALLATION_ID_OTHER, SESSION_C, putBody('dummy-fcm-shared'));
    expect(conflict.statusCode).toBe(409);
    expect(await pool.query('SELECT * FROM push_installations')).toEqual(before);
  });

  it('rejects another student presenting an installation id owned by somebody else with a different token', async () => {
    expect((await http(app, 'PUT', INSTALLATION_ID, SESSION_A, putBody('dummy-fcm-owner'))).statusCode).toBe(204);
    const before = await pool.query('SELECT * FROM push_installations ORDER BY installation_id');
    // A different student, a different token, but the installation id that belongs to
    // the first student: this must be a domain conflict, never a unique violation.
    const conflict = await http(qaApp, 'PUT', INSTALLATION_ID, SESSION_C, putBody('dummy-fcm-intruder'));
    expect(conflict.statusCode).toBe(409);
    expect(await pool.query('SELECT * FROM push_installations ORDER BY installation_id')).toEqual(before);
  });

  it('serializes concurrent PUTs and rechecks device revocation under transaction locks', async () => {
    const concurrent = await Promise.all([
      http(app, 'PUT', INSTALLATION_ID, SESSION_A, putBody('dummy-fcm-concurrent-a')),
      http(app, 'PUT', INSTALLATION_ID, SESSION_A, putBody('dummy-fcm-concurrent-b')),
    ]);
    expect(concurrent.map((response) => response.statusCode)).toEqual([204, 204]);
    expect((await pool.query('SELECT * FROM push_installations')).rowCount).toBe(1);

    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query("UPDATE dispositivos SET status = 'revoked', revoked_at = now() WHERE id = $1", [deviceId]);
      const pendingPut = http(app, 'PUT', INSTALLATION_ID, SESSION_A, putBody('dummy-fcm-after-revoke'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      await blocker.query('COMMIT');
      expect((await pendingPut).statusCode).toBe(403);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
    const retained = await pool.query<{ session_id: string; fcm_token: string }>(
      'SELECT session_id, fcm_token FROM push_installations',
    );
    // A rejected PUT must not mutate the prior binding. The contract requires
    // revoked links to be excluded by a future sender, not physically deleted
    // when DELETE is never received; no sender exists in this task to verify that.
    expect(retained.rows).toHaveLength(1);
    expect(retained.rows[0]?.session_id).toBe(SESSION_A);
    expect(['dummy-fcm-concurrent-a', 'dummy-fcm-concurrent-b']).toContain(retained.rows[0]?.fcm_token);
  });
});
