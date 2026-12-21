import { Pool } from 'pg';
import Redis from 'ioredis';
import path from 'node:path';
import { buildApp } from '../../src/app';
import { migrate } from '../../src/migrations';
import { hashMarbeteCode } from '../../src/lib/marbete-code';
import type { OtpClient } from '../../src/services/otp-client';
import { DispositivosService } from '../../src/services/dispositivos-service';
import { PgDeviceRequestRepo } from '../../src/repositories/pg-device-requests';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL_TEST'] ??
  'postgresql://websop:quorum_backoffice_dev@127.0.0.1:5432/quorum_backoffice_test';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
/** S12: 5 requests per minute per device serial. */
const SERIAL_LIMIT = 5;
const TEST_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  API_PORT: '3099',
  API_HOST: '127.0.0.1',
  DATABASE_URL: TEST_DATABASE_URL,
  REDIS_URL,
  OTP_SERVICE_URL: 'http://127.0.0.1:65535',
  OTP_SERVICE_TOKEN: 'test-otp-token-1234567890',
  OTP_SERVICE_NAME: 'quorum-backoffice',
  CANVAS_PORTAL_API_URL: 'http://127.0.0.1:65535',
  CANVAS_PORTAL_API_TOKEN: 'test-canvas-token-1234567890',
  SESSION_SECRET: 'a'.repeat(64),
  SESSION_TTL_SECONDS: '3600',
  AUTH_COOKIE_NAME: 'sid',
  AUTH_COOKIE_SECURE: 'false',
  DEVICE_REQUEST_RATE_LIMIT_MAX: String(SERIAL_LIMIT),
  DEVICE_REQUEST_RATE_LIMIT_WINDOW_SECONDS: '60',
  // The per-IP budget is deliberately wide (a classroom shares one NAT); the
  // per-serial budget above is the one the 429 case exhausts.
  DEVICE_REQUEST_RATE_LIMIT_IP_MAX: '500',
  DEVICE_REQUEST_STATE_RATE_LIMIT_MAX: '500',
};

const CODE = 'DEVICE-REQUEST-VALID-CODE-001';
const OTHER_CODE = 'DEVICE-REQUEST-OTHER-CODE-002';
const SERIAL = 'SN-DEVICE-REQUEST-VALID';
const INACTIVE_CODE = 'DEVICE-REQUEST-INACTIVE-CODE';
const OTP_ID = 'device-request-test-otp';

function makeOtpFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/v1/otps/verify')) {
      return new Response(JSON.stringify({ id: OTP_ID, valid: true }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
}

async function seedStudent(pool: Pool, active: boolean, suffix = ''): Promise<number> {
  const canvasUserId = 900001 + Number(active) + (suffix === '' ? 0 : 10);
  const r = await pool.query<{ id: number; canvas_user_id: number }>(
    `INSERT INTO students_cache (canvas_user_id, full_name, email, is_active, sis_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, canvas_user_id`,
    [
      canvasUserId,
      `Device Request Student${suffix}`,
      `device-request-${canvasUserId}@example.test`,
      active,
      `SIS${canvasUserId}`,
    ],
  );
  return r.rows[0]!.id;
}

async function seedMarbete(pool: Pool, code: string, studentId: number): Promise<void> {
  await pool.query(
    `INSERT INTO marbetes (public_uid, code_hash, status, assigned_student_id, created_by, deleted_at, assigned_at)
     VALUES ($1, $2, 'active', $3, 'tester', NULL, now())`,
    [`m-${hashMarbeteCode(code).slice(0, 20)}`, hashMarbeteCode(code), studentId],
  );
}

describe('MFA device requests integration (real PostgreSQL + Redis)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let pool: Pool;
  let redis: Redis;
  const requestIds: string[] = [];

  async function clearRateKeys(): Promise<void> {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'mfa_device_request*', 'COUNT', 500);
      cursor = next;
      if (keys.length) await redis.del(...keys);
    } while (cursor !== '0');
  }

  const post = (code = CODE, serial = SERIAL, fcmToken?: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/mfa/device-requests',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.41' },
      payload: JSON.stringify({
        marbete_code: code,
        serial_number: serial,
        brand: 'Samsung',
        model: 'SM-X200',
        os_version: '14',
        app_version: '0.4.0',
        ...(fcmToken === undefined ? {} : { fcm_token: fcmToken }),
      }),
    });

  const get = (id: string, serial = SERIAL) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/mfa/device-requests/${id}?serial_number=${encodeURIComponent(serial)}`,
    });

  const decide = (
    id: string,
    action: 'approve' | 'reject',
    payload: Record<string, unknown> = {},
  ) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/mfa/device-requests/${id}/${action}`,
      headers: {
        'x-test-actor': 'device-admin',
        'x-otp-code': '123456',
        'content-type': 'application/json',
      },
      payload: JSON.stringify(payload),
    });

  const purge = (serial: string, headers: Record<string, string> = {
    'x-test-actor': 'purge-admin',
    'x-otp-code': '123456',
    'content-type': 'application/json',
  }) => app.inject({
    method: 'POST',
    url: '/api/v1/dispositivos/purge',
    headers,
    payload: JSON.stringify({ serial_number: serial }),
  });

  const decideWith = (id: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/mfa/device-requests/${id}/approve`,
      headers: { 'x-test-actor': 'device-admin', 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 4 });
    redis = new Redis(REDIS_URL);
    await pool.query(`DROP TABLE IF EXISTS sessions CASCADE; DROP TABLE IF EXISTS users CASCADE;
      DROP TABLE IF EXISTS audit_log_archive CASCADE; DROP TABLE IF EXISTS device_request_events CASCADE;
      DROP TABLE IF EXISTS device_requests CASCADE;
      DROP TABLE IF EXISTS audit_log CASCADE; DROP TABLE IF EXISTS device_assignments CASCADE;
      DROP TABLE IF EXISTS dispositivos CASCADE;
      DROP TABLE IF EXISTS marbetes CASCADE; DROP TABLE IF EXISTS students_cache CASCADE;
      DROP TYPE IF EXISTS user_role CASCADE; DROP TYPE IF EXISTS device_request_status CASCADE;
      DROP TYPE IF EXISTS audit_action CASCADE; DROP TYPE IF EXISTS dispositivo_status CASCADE;
      DROP TYPE IF EXISTS marbete_status CASCADE; DROP TYPE IF EXISTS device_assignment_status CASCADE;
      DROP TABLE IF EXISTS _migrations CASCADE;`);
    await migrate({ pool, dir: path.resolve(__dirname, '..', '..', 'migrations') });
    app = await buildApp({ config: TEST_ENV });
    (globalThis as { fetch: typeof fetch }).fetch = makeOtpFetch();
    const otp = { verify: async () => ({ ok: true as const, otpId: OTP_ID }) };
    (app as unknown as { otpClient: OtpClient }).otpClient = otp as unknown as OtpClient;

    const active = await seedStudent(pool, true);
    const inactive = await seedStudent(pool, false);
    const other = await seedStudent(pool, true, 'B');
    await seedMarbete(pool, CODE, active);
    await seedMarbete(pool, OTHER_CODE, other);
    await seedMarbete(pool, INACTIVE_CODE, inactive);
  });

  beforeEach(async () => {
    await clearRateKeys();
    await pool.query(
      'TRUNCATE device_requests, device_request_events, audit_log, device_assignments, device_enrollment_devices, push_installations, dispositivos RESTART IDENTITY CASCADE',
    );
    await pool.query('UPDATE sessions SET device_id = NULL WHERE device_id IS NOT NULL');
  });

  afterAll(async () => {
    await clearRateKeys();
    await app?.close();
    await redis.quit();
    await pool.end();
  });

  it('purges every request state and event, reports counts, audits ids, and frees the serial', async () => {
    const serial = 'SN-PURGE-ALL-STATUSES';
    const device = await pool.query<{ id: number }>(
      `INSERT INTO dispositivos (serial_number, created_by) VALUES ($1, 'seed') RETURNING id`,
      [serial],
    );
    const marbete = await pool.query<{ id: number }>(
      'SELECT id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(CODE)],
    );
    const requestIds: string[] = [];
    for (const status of ['pending', 'approved', 'rejected', 'expired'] as const) {
      const inserted = await pool.query<{ request_id: string }>(
        `INSERT INTO device_requests (marbete_id, serial_number, status)
         VALUES ($1, $2, $3::device_request_status) RETURNING request_id`,
        [marbete.rows[0]!.id, status === 'approved' ? serial.toLowerCase() : serial, status],
      );
      const id = inserted.rows[0]!.request_id;
      requestIds.push(id);
      await pool.query(
        `INSERT INTO device_request_events (request_id, from_status, to_status)
         VALUES ($1, NULL, $2::device_request_status)`, [id, status],
      );
    }

    const result = await purge(`  ${serial.toLowerCase()} `);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({
      devices_deleted: 1,
      requests_deleted: 4,
      events_deleted: 4,
      assignments_deleted: 0,
      enrollment_devices_deleted: 0,
      push_installations_deleted: 0,
      sessions_device_id_unbound: 0,
      requests_device_id_unbound: 0,
    });
    expect((await pool.query('SELECT id FROM dispositivos WHERE id = $1', [device.rows[0]!.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT request_id FROM device_requests WHERE request_id = ANY($1::uuid[])', [requestIds])).rowCount).toBe(0);
    expect((await pool.query('SELECT id FROM device_request_events WHERE request_id = ANY($1::uuid[])', [requestIds])).rowCount).toBe(0);
    const audit = await pool.query<{ action: string; after_jsonb: { devices_deleted: number; requests_deleted: number; events_deleted: number; device_ids: number[]; request_ids: string[] } }>(
      `SELECT action, after_jsonb FROM audit_log WHERE action = 'dispositivo.purge' AND entity_id = $1`,
      [String(device.rows[0]!.id)],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.after_jsonb).toMatchObject({
      devices_deleted: 1, requests_deleted: 4, events_deleted: 4, device_ids: [device.rows[0]!.id],
    });
    expect(audit.rows[0]!.after_jsonb.request_ids).toEqual(expect.arrayContaining(requestIds));

    const created = await post(CODE, serial);
    expect(created.statusCode).toBe(201);
    expect((created.json() as { status: string }).status).toBe('pending');
  });

  it('purges case and whitespace variants but preserves an unrelated device', async () => {
    const serial = 'SN-PURGE-CASE';
    const inserted = await pool.query<{ id: number; serial_number: string }>(
      `INSERT INTO dispositivos (serial_number, created_by) VALUES
         ($1, 'seed'), ($2, 'seed'), ('SN-PURGE-UNRELATED', 'seed') RETURNING id, serial_number`,
      [serial, `  ${serial.toLowerCase()}  `],
    );
    const deviceIds = inserted.rows.filter((row) => row.serial_number !== 'SN-PURGE-UNRELATED').map((row) => row.id);
    const result = await purge(serial);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ devices_deleted: 2 });
    const remaining = await pool.query<{ serial_number: string }>(
      'SELECT serial_number FROM dispositivos ORDER BY serial_number',
    );
    expect(remaining.rows).toEqual([{ serial_number: 'SN-PURGE-UNRELATED' }]);
    const audit = await pool.query<{ after_jsonb: { device_ids: number[] } }>(
      `SELECT after_jsonb FROM audit_log WHERE action = 'dispositivo.purge' AND after_jsonb->>'serial_number' = $1`,
      [serial],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.after_jsonb.device_ids).toEqual(expect.arrayContaining(deviceIds));
  });

  it('counts cascaded rows and device-id unbindings in the purge response and audit', async () => {
    const serial = 'SN-PURGE-CASCADE-COUNTS';
    const device = await pool.query<{ id: number }>(
      `INSERT INTO dispositivos (serial_number, created_by) VALUES ($1, 'seed') RETURNING id`, [serial],
    );
    const id = device.rows[0]!.id;
    const marbete = await pool.query<{ id: number; assigned_student_id: number }>(
      'SELECT id, assigned_student_id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(CODE)],
    );
    const user = await pool.query<{ id: number }>(
      `INSERT INTO users (email, password_hash, role) VALUES ($1, 'unused', 'admin') RETURNING id`,
      [`purge-cascade-${Date.now()}@example.test`],
    );
    const sessionId = `purge-cascade-session-${Date.now()}`;
    await pool.query(
      `INSERT INTO sessions (id, user_id, expires_at, device_id)
       VALUES ($1, $2, now() + interval '1 hour', $3)`, [sessionId, user.rows[0]!.id, id],
    );
    const enrollment = await pool.query<{ id: number }>(
      `INSERT INTO device_enrollments (actor_id, role_at_issue, nonce, expires_at)
       VALUES ('seed', 'admin', 'nonce', now() + interval '1 hour') RETURNING id`,
    );
    await pool.query(
      `INSERT INTO device_assignments (dispositivo_id, marbete_id, student_id, entregado_por, estado)
       VALUES ($1, $2, $3, 'seed', 'entregado')`,
      [id, marbete.rows[0]!.id, marbete.rows[0]!.assigned_student_id],
    );
    await pool.query(
      `INSERT INTO device_enrollment_devices (enrollment_id, dispositivo_id, serial_number)
       VALUES ($1, $2, $3)`, [enrollment.rows[0]!.id, id, serial],
    );
    await pool.query(
      `INSERT INTO push_installations
         (installation_id, project_id, environment, fcm_token, platform, canvas_user_id, device_id, session_id, expires_at)
       VALUES ($1, 'purge-test-project', 'test', 'purge-test-fcm-token', 'android', 900002, $2, $3, now() + interval '1 hour')`,
      ['P'.repeat(32), id, sessionId],
    );

    const result = await purge(serial);
    expect(result.statusCode).toBe(200);
    const counts = {
      devices_deleted: 1,
      requests_deleted: 0,
      events_deleted: 0,
      assignments_deleted: 1,
      enrollment_devices_deleted: 1,
      push_installations_deleted: 1,
      sessions_device_id_unbound: 1,
      requests_device_id_unbound: 0,
    };
    expect(result.json()).toEqual(counts);
    expect((await pool.query('SELECT id FROM device_assignments WHERE dispositivo_id = $1', [id])).rowCount).toBe(0);
    expect((await pool.query('SELECT id FROM device_enrollment_devices WHERE dispositivo_id = $1', [id])).rowCount).toBe(0);
    expect((await pool.query('SELECT installation_id FROM push_installations WHERE device_id = $1', [id])).rowCount).toBe(0);
    expect((await pool.query('SELECT device_id FROM sessions WHERE id = $1', [sessionId])).rows).toEqual([{ device_id: null }]);
    const audit = await pool.query<{ after_jsonb: Record<string, unknown> }>(
      `SELECT after_jsonb FROM audit_log WHERE action = 'dispositivo.purge' AND entity_id = $1`, [String(id)],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.after_jsonb).toMatchObject(counts);
    expect(audit.rows[0]!.after_jsonb['device_ids']).toEqual([id]);
  });

  it('serializes purge with ordinary device creation for the same serial', async () => {
    const serial = 'SN-PURGE-CREATE-RACE';
    const service = new DispositivosService({
      pool: app.pg as unknown as import('pg').Pool,
      log: app.log,
      tx: app.pg.tx,
      otp: { verify: async () => ({ ok: true as const, otpId: OTP_ID }) } as unknown as OtpClient,
    });
    const outcomes = await Promise.allSettled([
      purge(serial),
      service.create('race-admin', { serialNumber: serial }, '123456'),
    ]);
    expect(outcomes.every((outcome) => outcome.status === 'fulfilled')).toBe(true);
    const finalRows = await pool.query<{ id: number }>(
      'SELECT id FROM dispositivos WHERE serial_number = $1', [serial],
    );
    expect(finalRows.rowCount).toBeLessThanOrEqual(1);
    const dangling = await pool.query(
      `SELECT dr.request_id FROM device_requests dr
        LEFT JOIN dispositivos d ON d.id = dr.device_id
       WHERE dr.serial_number = $1 AND dr.device_id IS NOT NULL AND d.id IS NULL`, [serial],
    );
    expect(dangling.rowCount).toBe(0);
    // The lock allows either ordering: purge then one created device, or
    // creation then purge and no device; both must complete without dangling refs.
  });

  it('does not overwrite a student changed between assignment read and compare-and-set', async () => {
    const device = await pool.query<{ id: number }>(
      `INSERT INTO dispositivos (serial_number, created_by) VALUES ('SN-ASSIGNMENT-CAS', 'seed') RETURNING id`,
    );
    const marbete = await pool.query<{ id: number; assigned_student_id: number }>(
      'SELECT id, assigned_student_id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(CODE)],
    );
    const other = await pool.query<{ assigned_student_id: number }>(
      'SELECT assigned_student_id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(OTHER_CODE)],
    );
    const assignment = await pool.query<{ id: number }>(
      `INSERT INTO device_assignments (dispositivo_id, marbete_id, student_id, entregado_por, estado)
       VALUES ($1, $2, $3, 'seed', 'entregado') RETURNING id`,
      [device.rows[0]!.id, marbete.rows[0]!.id, other.rows[0]!.assigned_student_id],
    );
    const client = await pool.connect();
    try {
      const wrapped = {
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes('UPDATE device_assignments')) {
            await pool.query(
              `UPDATE device_assignments SET student_id = NULL, entregado_por = 'concurrent-operator' WHERE id = $1`,
              [assignment.rows[0]!.id],
            );
          }
          return client.query(sql, params);
        },
      };
      const repo = new PgDeviceRequestRepo(wrapped as unknown as import('pg').PoolClient);
      const result = await repo.assignDevice({
        dispositivoId: device.rows[0]!.id,
        marbeteId: marbete.rows[0]!.id,
        studentId: marbete.rows[0]!.assigned_student_id,
        actor: 'request-operator',
      });
      const actual = await pool.query<{ student_id: number | null; entregado_por: string }>(
        'SELECT student_id, entregado_por FROM device_assignments WHERE id = $1', [assignment.rows[0]!.id],
      );
      expect(actual.rows).toEqual([{
        student_id: null,
        entregado_por: 'concurrent-operator',
      }]);
      expect(result).toMatchObject({ student_id: null });
    } finally {
      client.release();
    }
  });

  it('returns 404 for an unknown purge serial and enforces role and OTP', async () => {
    const missing = await purge('SN-PURGE-UNKNOWN');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'not_found' });

    const noOtp = await purge('SN-PURGE-NO-OTP', {
      'x-test-actor': 'purge-admin', 'content-type': 'application/json',
    });
    expect(noOtp.statusCode).toBe(401);
    expect(noOtp.json()).toMatchObject({ code: 'otp_required' });

    const operator = await pool.query<{ id: number }>(
      `INSERT INTO users (email, username, password_hash, role)
       VALUES ('purge-operator@example.test', 'purge-operator', 'unused', 'operator') RETURNING id`,
    );
    const token = 'operator-session-token-for-purge';
    await pool.query(
      'INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, now() + interval \'1 hour\')',
      [token, operator.rows[0]!.id],
    );
    const forbidden = await purge('SN-PURGE-FORBIDDEN', {
      cookie: `sid=${token}`, 'x-otp-code': '123456', 'content-type': 'application/json',
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toMatchObject({ code: 'forbidden' });
  });

  it('keeps a casing-different active device approval for its owner and denies another student', async () => {
    const serial = 'SN-CASE-ACTIVE-APPROVAL';
    const owner = await pool.query<{ id: number; assigned_student_id: number }>(
      'SELECT id, assigned_student_id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(CODE)],
    );
    const device = await pool.query<{ id: number }>(
      `INSERT INTO dispositivos (serial_number, created_by) VALUES ($1, 'seed') RETURNING id`, [serial],
    );
    await pool.query(
      `INSERT INTO device_assignments (dispositivo_id, marbete_id, student_id, entregado_por, estado)
       VALUES ($1, $2, $3, 'seed', 'entregado')`, [device.rows[0]!.id, owner.rows[0]!.id, owner.rows[0]!.assigned_student_id],
    );
    const approval = await pool.query<{ request_id: string }>(
      `INSERT INTO device_requests (marbete_id, student_id, serial_number, status, decided_by, decided_at)
       VALUES ($1, $2, $3, 'approved', 'admin', now()) RETURNING request_id`,
      [owner.rows[0]!.id, owner.rows[0]!.assigned_student_id, serial],
    );
    const own = await post(CODE, ` ${serial.toLowerCase()} `);
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ status: 'approved', request_id: approval.rows[0]!.request_id });
    const stolen = await post(OTHER_CODE, ` ${serial.toLowerCase()} `);
    expect(stolen.statusCode).toBe(409);
    expect(stolen.json()).toMatchObject({ code: 'deny.device_already_bound' });
    expect((await pool.query(`SELECT status FROM device_requests WHERE request_id=$1`, [approval.rows[0]!.request_id])).rows)
      .toEqual([{ status: 'approved' }]);
  });

  it('expires an approved request for an absent normalized serial before creating pending', async () => {
    const serial = 'SERIAL-Y';
    const marbete = await pool.query<{ id: number; assigned_student_id: number }>(
      'SELECT id, assigned_student_id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(OTHER_CODE)],
    );
    const originalDecision = new Date('2025-12-01T12:34:56.000Z');
    const approved = await pool.query<{ request_id: string }>(
      `INSERT INTO device_requests (marbete_id, student_id, serial_number, status, decided_by, decided_at)
       VALUES ($1, $2, $3, 'approved', 'original-admin', $4) RETURNING request_id`,
      [marbete.rows[0]!.id, marbete.rows[0]!.assigned_student_id, serial, originalDecision],
    );
    const oldId = approved.rows[0]!.request_id;

    const response = await post(CODE, 'serial-y');
    expect(response.statusCode).toBe(201);
    const freshId = (response.json() as { request_id: string; status: string }).request_id;
    expect(response.json()).toMatchObject({ status: 'pending' });
    expect((await pool.query('SELECT id FROM dispositivos WHERE lower(btrim(serial_number)) = lower($1)', [serial])).rowCount).toBe(0);
    expect((await pool.query<{ status: string; decided_at: Date; decided_by: string }>(
      'SELECT status, decided_at, decided_by FROM device_requests WHERE request_id = $1', [oldId],
    )).rows).toEqual([{ status: 'expired', decided_at: originalDecision, decided_by: 'original-admin' }]);
    expect((await pool.query<{ from_status: string; to_status: string }>(
      `SELECT from_status, to_status FROM device_request_events WHERE request_id = $1 AND to_status = 'expired'`, [oldId],
    )).rows).toEqual([{ from_status: 'approved', to_status: 'expired' }]);
    expect((await pool.query(
      `SELECT entity_id FROM audit_log WHERE action = 'device_request.expire' AND entity_id = $1`, [oldId],
    )).rows).toEqual([{ entity_id: oldId }]);
    expect((await pool.query('SELECT status FROM device_requests WHERE request_id = $1', [freshId])).rows)
      .toEqual([{ status: 'pending' }]);
  });

  it('creates a new owner approval after reassignment and trails every expired approval', async () => {
    const serial = 'SN-REASSIGNED-APPROVAL';
    const first = await pool.query<{ id: number; assigned_student_id: number }>('SELECT id, assigned_student_id FROM marbetes WHERE code_hash=$1', [hashMarbeteCode(CODE)]);
    const next = await pool.query<{ id: number; assigned_student_id: number }>('SELECT id, assigned_student_id FROM marbetes WHERE code_hash=$1', [hashMarbeteCode(OTHER_CODE)]);
    const device = await pool.query<{ id: number }>(`INSERT INTO dispositivos (serial_number, created_by) VALUES ($1,'seed') RETURNING id`, [serial]);
    await pool.query(`INSERT INTO device_assignments (dispositivo_id,marbete_id,student_id,entregado_por,estado) VALUES ($1,$2,$3,'seed','entregado')`, [device.rows[0]!.id,next.rows[0]!.id,next.rows[0]!.assigned_student_id]);
    const originalDecision = new Date('2025-12-02T12:34:56.000Z');
    const secondDecision = new Date('2025-12-03T12:34:56.000Z');
    const old = await pool.query<{ request_id: string }>(`INSERT INTO device_requests (marbete_id,student_id,serial_number,status,decided_by,decided_at) VALUES ($1,$2,$3,'approved','original-admin',$4) RETURNING request_id`, [first.rows[0]!.id, first.rows[0]!.assigned_student_id, serial, originalDecision]);
    const secondOld = await pool.query<{ request_id: string }>(`INSERT INTO device_requests (marbete_id,student_id,serial_number,status,decided_by,decided_at) VALUES ($1,$2,$3,'approved','second-admin',$4) RETURNING request_id`, [first.rows[0]!.id, first.rows[0]!.assigned_student_id, ` ${serial.toLowerCase()} `, secondDecision]);
    const response = await post(OTHER_CODE, serial);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'approved' });
    const requests = await pool.query<{ request_id: string; status: string; decided_by: string; decided_at: Date }>(`SELECT request_id,status,decided_by,decided_at FROM device_requests WHERE lower(btrim(serial_number))=lower($1) ORDER BY id`, [serial]);
    expect(requests.rows).toHaveLength(3);
    expect(requests.rows.slice(0, 2).map((row) => [row.status, row.decided_by, row.decided_at])).toEqual([
      ['expired', 'original-admin', originalDecision], ['expired', 'second-admin', secondDecision],
    ]);
    const ids = [old.rows[0]!.request_id, secondOld.rows[0]!.request_id];
    const trail = await pool.query<{ request_id: string; from_status: string; to_status: string }>(`SELECT request_id,from_status,to_status FROM device_request_events WHERE request_id=ANY($1::uuid[])`, [ids]);
    const audits = await pool.query(`SELECT entity_id FROM audit_log WHERE action='device_request.expire' AND entity_id=ANY($1::text[])`, [ids]);
    expect(trail.rows).toHaveLength(2);
    expect(trail.rows.every((row) => row.from_status === 'approved' && row.to_status === 'expired')).toBe(true);
    expect(audits.rowCount).toBe(2);
  });

  it('creates a pending request with its expiry, and reuses it on a second POST', async () => {
    const created = await post();
    expect(created.statusCode).toBe(201);
    const body = created.json() as {
      request_id: string;
      status: string;
      requested_at: string;
      expires_at: string;
      queue_ahead: null;
      queue_total: null;
    };
    expect(body).toMatchObject({ status: 'pending', queue_ahead: null, queue_total: null });
    expect(new Date(body.requested_at).toISOString()).toBe(body.requested_at);
    expect(new Date(body.expires_at).toISOString()).toBe(body.expires_at);
    const ttlDays = (Date.parse(body.expires_at) - Date.parse(body.requested_at)) / 86_400_000;
    expect(Math.round(ttlDays)).toBe(30);
    requestIds.push(body.request_id);

    const stored = await pool.query('SELECT request_id FROM device_requests WHERE request_id = $1', [
      body.request_id,
    ]);
    expect(stored.rowCount).toBe(1);

    const repeated = await post();
    expect(repeated.statusCode).toBe(200);
    expect((repeated.json() as typeof body).request_id).toBe(body.request_id);

    const state = await get(body.request_id);
    expect(state.statusCode).toBe(200);
    expect(state.json()).toMatchObject({
      request_id: body.request_id,
      status: 'pending',
      decided_at: null,
      expires_at: body.expires_at,
      queue_ahead: null,
      queue_total: null,
      reject_reason: null,
      reject_comment: null,
    });

    // The create transition is audited in its own table.
    const events = await pool.query<{ to_status: string }>(
      'SELECT to_status FROM device_request_events WHERE request_id = $1',
      [body.request_id],
    );
    expect(events.rows.map((r) => r.to_status)).toEqual(['pending']);
  });

  it('stores an optional trimmed FCM token, replaces it on idempotent create, and never returns it', async () => {
    const serial = 'SN-DEVICE-REQUEST-FCM-TOKEN';
    const token = 'private-fcm-token';
    const created = await post(CODE, serial, `  ${token}  `);
    expect(created.statusCode).toBe(201);
    const body = created.json() as Record<string, unknown>;
    const id = body['request_id'] as string;
    requestIds.push(id);
    expect(JSON.stringify(body)).not.toContain(token);
    const stored = await pool.query<{ fcm_token: string | null }>(
      'SELECT fcm_token FROM device_requests WHERE request_id = $1', [id],
    );
    expect(stored.rows).toEqual([{ fcm_token: token }]);

    const updated = await post(CODE, serial, 'replacement-private-token');
    expect(updated.statusCode).toBe(200);
    expect(JSON.stringify(updated.json())).not.toContain('replacement-private-token');
    const current = await pool.query<{ fcm_token: string | null }>(
      'SELECT fcm_token FROM device_requests WHERE request_id = $1', [id],
    );
    expect(current.rows).toEqual([{ fcm_token: 'replacement-private-token' }]);

    const invalid = await post(CODE, 'SN-DEVICE-REQUEST-FCM-INVALID', '   ');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: 'validation_error' });
  });

  it('answers the documented deny codes: unknown request, unknown marbete and inactive student', async () => {
    const missing = await get('00000000-0000-4000-8000-000000000099');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({
      code: 'deny.request_unknown',
      message: 'La solicitud no existe o no corresponde al dispositivo.',
    });

    const created = await post(CODE, 'SN-DEVICE-REQUEST-MISMATCH');
    const id = (created.json() as { request_id: string }).request_id;
    requestIds.push(id);
    const wrong = await get(id, 'SN-DEVICE-REQUEST-DIFFERENT');
    expect(wrong.statusCode).toBe(404);
    expect(wrong.json()).toMatchObject({ code: 'deny.request_unknown' });

    const unknown = await post('DEVICE-REQUEST-NOT-FOUND-CODE', 'SN-DEVICE-REQUEST-UNKNOWN');
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toMatchObject({
      code: 'deny.marbete_unknown',
      message: 'El marbete no está registrado.',
    });

    const inactive = await post(INACTIVE_CODE, 'SN-DEVICE-REQUEST-INACTIVE');
    expect(inactive.statusCode).toBe(403);
    expect(inactive.json()).toMatchObject({
      code: 'deny.student_inactive',
      message: 'El estudiante no está activo.',
    });

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/mfa/device-requests',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.41' },
      payload: JSON.stringify({ serial_number: SERIAL, brand: 'Samsung', model: 'X' }),
    });
    expect(invalid.statusCode).toBe(400);
    const invalidBody = invalid.json() as {
      code: string;
      message: string;
      details: { field: string; error: string }[];
    };
    expect(invalidBody.code).toBe('validation_error');
    expect(invalidBody.message).toBe('El campo marbete_code es obligatorio.');
    expect(invalidBody.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'marbete_code', error: 'invalid_type' }),
      ]),
    );
  });

  it('rejects a serial already pending for another marbete with deny.serial_in_use', async () => {
    const serial = 'SN-DEVICE-REQUEST-CONTESTED';
    const first = await post(CODE, serial);
    expect(first.statusCode).toBe(201);

    const contested = await post(OTHER_CODE, serial);
    expect(contested.statusCode).toBe(409);
    expect(contested.json()).toMatchObject({
      code: 'deny.serial_in_use',
      message: 'El dispositivo ya tiene una solicitud en curso para otro estudiante.',
    });
  });

  it('approves transactionally, binds device to student and is idempotent on a second approval', async () => {
    const serial = 'SN-DEVICE-REQUEST-APPROVE';
    const created = await post(CODE, serial);
    const id = (created.json() as { request_id: string }).request_id;
    requestIds.push(id);

    const approved = await decide(id, 'approve', { comment: 'Dispositivo verificado en mostrador.' });
    expect(approved.statusCode).toBe(200);
    const approvedBody = approved.json() as {
      status: string;
      decided_at: string;
      decided_by: string;
      expires_at: null;
      reject_reason: null;
      reject_comment: null;
      dispositivo_id: number;
    };
    expect(approvedBody).toMatchObject({
      status: 'approved',
      expires_at: null,
      reject_reason: null,
      reject_comment: null,
    });
    expect(approvedBody.decided_by).toBeTruthy();
    expect(new Date(approvedBody.decided_at).toISOString()).toBe(approvedBody.decided_at);

    const device = await pool.query<{ id: number; status: string; revoked_at: Date | null }>(
      'SELECT id, status, revoked_at FROM dispositivos WHERE serial_number = $1',
      [serial],
    );
    expect(device.rowCount).toBe(1);
    expect(device.rows[0]!.status).toBe('active');
    expect(device.rows[0]!.revoked_at).toBeNull();

    // The device is bound to the student through the marbete.
    const assignment = await pool.query<{ student_id: number; marbete_id: number; estado: string }>(
      'SELECT student_id, marbete_id, estado FROM device_assignments WHERE dispositivo_id = $1',
      [device.rows[0]!.id],
    );
    expect(assignment.rowCount).toBe(1);
    expect(assignment.rows[0]!.estado).toBe('entregado');
    expect(assignment.rows[0]!.student_id).not.toBeNull();

    const state = await get(id, serial);
    expect(state.json()).toMatchObject({
      status: 'approved',
      expires_at: null,
      decided_at: approvedBody.decided_at,
    });

    // A second approval answers the final state instead of an error.
    const again = await decide(id, 'approve');
    expect(again.statusCode).toBe(200);
    expect((again.json() as { status: string }).status).toBe('approved');

    // The decided request no longer blocks a fresh POST for the same serial:
    // the device is authorized, so the answer is 200 approved.
    const repeat = await post(CODE, serial);
    expect(repeat.statusCode).toBe(200);
    expect((repeat.json() as { status: string }).status).toBe('approved');

    const events = await pool.query<{ to_status: string }>(
      'SELECT to_status FROM device_request_events WHERE request_id = $1 ORDER BY id',
      [id],
    );
    expect(events.rows.map((r) => r.to_status)).toEqual(['pending', 'approved']);

    const audits = await pool.query<{ action: string }>(
      'SELECT action FROM audit_log WHERE entity_id = ANY($1::text[])',
      [requestIds],
    );
    expect(audits.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['device_request.create', 'device_request.approve']),
    );
  });

  it('replaces the student on an existing delivery for the same marbete when approving', async () => {
    const serial = 'SN-DEVICE-REQUEST-REPLACE-STUDENT';
    const created = await post(CODE, serial);
    expect(created.statusCode).toBe(201);
    const requestId = (created.json() as { request_id: string }).request_id;
    const asking = await pool.query<{ id: number; assigned_student_id: number }>(
      'SELECT id, assigned_student_id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(CODE)],
    );
    const previous = await pool.query<{ assigned_student_id: number }>(
      'SELECT assigned_student_id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(OTHER_CODE)],
    );
    const device = await pool.query<{ id: number }>(
      `INSERT INTO dispositivos (serial_number, created_by) VALUES ($1, 'seed') RETURNING id`, [serial],
    );
    const assignment = await pool.query<{ id: number }>(
      `INSERT INTO device_assignments (dispositivo_id, marbete_id, student_id, entregado_por, estado)
       VALUES ($1, $2, $3, 'previous-operator', 'entregado') RETURNING id`,
      [device.rows[0]!.id, asking.rows[0]!.id, previous.rows[0]!.assigned_student_id],
    );

    const approved = await decide(requestId, 'approve');
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'approved' });
    const actual = await pool.query<{ student_id: number; entregado_por: string; marbete_id: number }>(
      'SELECT student_id, entregado_por, marbete_id FROM device_assignments WHERE id = $1',
      [assignment.rows[0]!.id],
    );
    expect(actual.rows).toEqual([{
      student_id: asking.rows[0]!.assigned_student_id,
      entregado_por: 'device-admin',
      marbete_id: asking.rows[0]!.id,
    }]);
    const state = await pool.query<{ status: string }>(
      'SELECT status FROM device_requests WHERE request_id = $1', [requestId],
    );
    expect(state.rows).toEqual([{ status: 'approved' }]);
  });

  it('keeps a different-marbete delivered assignment unchanged and request pending on conflict', async () => {
    const serial = 'SN-DEVICE-REQUEST-REPLACE-CONFLICT';
    const created = await post(CODE, serial);
    expect(created.statusCode).toBe(201);
    const requestId = (created.json() as { request_id: string }).request_id;
    const device = await pool.query<{ id: number }>(
      `INSERT INTO dispositivos (serial_number, created_by) VALUES ($1, 'seed') RETURNING id`, [serial],
    );
    const other = await pool.query<{ id: number; assigned_student_id: number }>(
      'SELECT id, assigned_student_id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(OTHER_CODE)],
    );
    const assignment = await pool.query<{ id: number }>(
      `INSERT INTO device_assignments (dispositivo_id, marbete_id, student_id, entregado_por, estado)
       VALUES ($1, $2, $3, 'previous-operator', 'entregado') RETURNING id`,
      [device.rows[0]!.id, other.rows[0]!.id, other.rows[0]!.assigned_student_id],
    );
    const result = await decide(requestId, 'approve');
    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ code: 'deny.device_already_bound' });
    const actual = await pool.query<{ student_id: number; entregado_por: string; marbete_id: number }>(
      'SELECT student_id, entregado_por, marbete_id FROM device_assignments WHERE id = $1',
      [assignment.rows[0]!.id],
    );
    expect(actual.rows).toEqual([{
      student_id: other.rows[0]!.assigned_student_id,
      entregado_por: 'previous-operator',
      marbete_id: other.rows[0]!.id,
    }]);
    const state = await pool.query<{ status: string }>(
      'SELECT status FROM device_requests WHERE request_id = $1', [requestId],
    );
    expect(state.rows).toEqual([{ status: 'pending' }]);
    const events = await pool.query<{ to_status: string }>(
      `SELECT to_status FROM device_request_events WHERE request_id = $1 ORDER BY id`, [requestId],
    );
    expect(events.rows).toEqual([{ to_status: 'pending' }]);
  });

  it('reactivates a revoked device and supersedes the marbete current delivery on approval', async () => {
    const serial = 'SN-DEVICE-REQUEST-REVOKED-SUPERSEDE';
    const created = await post(CODE, serial);
    expect(created.statusCode).toBe(201);
    const requestId = (created.json() as { request_id: string }).request_id;
    const marbete = await pool.query<{ id: number; assigned_student_id: number }>(
      'SELECT id, assigned_student_id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(CODE)],
    );
    const revoked = await pool.query<{ id: number }>(
      `INSERT INTO dispositivos (serial_number, created_by, status, revoked_at, revoked_reason)
       VALUES ($1, 'seed', 'revoked', now(), 'Prueba') RETURNING id`, [serial],
    );
    const previousDevice = await pool.query<{ id: number }>(
      `INSERT INTO dispositivos (serial_number, created_by) VALUES ($1, 'seed') RETURNING id`,
      ['SN-PREVIOUS-DEVICE-ON-MARBETE'],
    );
    const previous = await pool.query<{ id: number }>(
      `INSERT INTO device_assignments (dispositivo_id, marbete_id, student_id, entregado_por, estado)
       VALUES ($1, $2, $3, 'previous-operator', 'entregado') RETURNING id`,
      [previousDevice.rows[0]!.id, marbete.rows[0]!.id, marbete.rows[0]!.assigned_student_id],
    );

    const approved = await decide(requestId, 'approve');
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'approved', dispositivo_id: revoked.rows[0]!.id });

    const device = await pool.query<{ status: string }>(
      'SELECT status FROM dispositivos WHERE id = $1', [revoked.rows[0]!.id],
    );
    expect(device.rows).toEqual([{ status: 'active' }]);

    const old = await pool.query<{ estado: string; motivo_devolucion: string | null; devuelto_por: string | null; devuelto_en: Date | null }>(
      'SELECT estado, motivo_devolucion, devuelto_por, devuelto_en FROM device_assignments WHERE id = $1',
      [previous.rows[0]!.id],
    );
    expect(old.rows).toMatchObject([{ estado: 'devuelto', motivo_devolucion: 'replaced', devuelto_por: 'device-admin' }]);
    expect(old.rows[0]!.devuelto_en).not.toBeNull();

    const current = await pool.query<{ dispositivo_id: number; marbete_id: number; student_id: number; estado: string }>(
      `SELECT dispositivo_id, marbete_id, student_id, estado FROM device_assignments
        WHERE estado = 'entregado' AND marbete_id = $1`, [marbete.rows[0]!.id],
    );
    expect(current.rows).toEqual([{
      dispositivo_id: revoked.rows[0]!.id,
      marbete_id: marbete.rows[0]!.id,
      student_id: marbete.rows[0]!.assigned_student_id,
      estado: 'entregado',
    }]);

    const state = await pool.query<{ status: string }>(
      'SELECT status FROM device_requests WHERE request_id = $1', [requestId],
    );
    expect(state.rows).toEqual([{ status: 'approved' }]);

    const audits = await pool.query<{ action: string }>(
      `SELECT action FROM audit_log WHERE action IN ('dispositivo.devuelto', 'dispositivo.entrega_reemplazada', 'device_request.approve')`,
    );
    expect(audits.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['dispositivo.devuelto', 'dispositivo.entrega_reemplazada', 'device_request.approve']),
    );
  });

  it('rejects a device serial authorized for another student with deny.device_already_bound', async () => {
    const serial = 'SN-DEVICE-REQUEST-BOUND';
    const created = await post(CODE, serial);
    const id = (created.json() as { request_id: string }).request_id;
    expect((await decide(id, 'approve')).statusCode).toBe(200);

    const stolen = await post(OTHER_CODE, serial);
    expect(stolen.statusCode).toBe(409);
    expect(stolen.json()).toMatchObject({
      code: 'deny.device_already_bound',
      message: 'El dispositivo ya está autorizado para otro estudiante.',
    });
  });

  it('rejects with the closed catalogue and returns the operator text verbatim', async () => {
    const serial = 'SN-DEVICE-REQUEST-REJECT';
    const created = await post(CODE, serial);
    const id = (created.json() as { request_id: string }).request_id;
    requestIds.push(id);

    const invalid = await decide(id, 'reject', { reject_reason: 'motivo_inventado' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: 'validation_error' });

    const rejected = await decide(id, 'reject', {
      reject_reason: 'dispositivo_no_corresponde',
      reject_comment: 'El modelo no coincide con el registrado en el marbete.',
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json()).toMatchObject({
      status: 'rejected',
      reject_reason: 'dispositivo_no_corresponde',
      reject_comment: 'El modelo no coincide con el registrado en el marbete.',
      expires_at: null,
    });

    expect((await get(id, serial)).json()).toMatchObject({
      status: 'rejected',
      reject_reason: 'dispositivo_no_corresponde',
      reject_comment: 'El modelo no coincide con el registrado en el marbete.',
    });

    // A rejected request does not block a fresh one for the same serial.
    const second = await post(CODE, serial);
    expect(second.statusCode).toBe(201);
    const secondId = (second.json() as { request_id: string }).request_id;
    expect(secondId).not.toBe(id);
    requestIds.push(secondId);

    // The first request keeps its terminal state.
    expect((await get(id, serial)).json()).toMatchObject({ status: 'rejected' });
  });

  it('expires a pending request past 30 days and allows a fresh one', async () => {
    const serial = 'SN-DEVICE-REQUEST-EXPIRED';
    const created = await post(CODE, serial);
    const id = (created.json() as { request_id: string }).request_id;
    requestIds.push(id);

    await pool.query(
      "UPDATE device_requests SET expires_at = now() - interval '1 second' WHERE request_id = $1",
      [id],
    );

    const state = await get(id, serial);
    expect(state.statusCode).toBe(200);
    expect(state.json()).toMatchObject({ status: 'expired' });
    expect((state.json() as { expires_at: string }).expires_at).toBeTruthy();

    // The expired row cannot be decided.
    const late = await decide(id, 'approve');
    expect(late.statusCode).toBe(409);
    expect(late.json()).toMatchObject({ code: 'deny.request_already_decided' });

    // ...and it does not block a new request for the same serial.
    const fresh = await post(CODE, serial);
    expect(fresh.statusCode).toBe(201);
    requestIds.push((fresh.json() as { request_id: string }).request_id);

    const expiredEvent = await pool.query<{ to_status: string }>(
      'SELECT to_status FROM device_request_events WHERE request_id = $1 ORDER BY id DESC LIMIT 1',
      [id],
    );
    expect(expiredEvent.rows[0]!.to_status).toBe('expired');
  });

  it('answers rate_limited with Retry-After after the per-serial budget', async () => {
    // The budget is per device serial: five attempts pass, the sixth is
    // rejected even though the earlier ones were answered idempotently.
    const serial = 'SN-DEVICE-REQUEST-LIMIT';
    for (let i = 0; i < SERIAL_LIMIT; i += 1) {
      const result = await post(CODE, serial);
      expect([200, 201]).toContain(result.statusCode);
      requestIds.push((result.json() as { request_id: string }).request_id);
    }
    const limited = await post(CODE, serial);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({
      code: 'rate_limited',
      message: 'Demasiados intentos. Intenta de nuevo en unos segundos.',
    });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('lets only one of two concurrent approvals win, the other reads the final state', async () => {
    const serial = 'SN-DEVICE-REQUEST-RACE';
    const created = await post(CODE, serial);
    const id = (created.json() as { request_id: string }).request_id;
    requestIds.push(id);

    const [a, b] = await Promise.all([decide(id, 'approve'), decide(id, 'approve')]);
    const statuses = [a.statusCode, b.statusCode].sort();
    expect(statuses).toEqual([200, 200]);
    expect([a.json(), b.json()].map((body) => (body as { status: string }).status)).toEqual([
      'approved',
      'approved',
    ]);

    const devices = await pool.query('SELECT id FROM dispositivos WHERE serial_number = $1', [serial]);
    expect(devices.rowCount).toBe(1);
    const assignments = await pool.query('SELECT id FROM device_assignments');
    expect(assignments.rowCount).toBe(1);
  });

  it('expires another student’s approval and creates pending for a revoked device', async () => {
    const serial = 'SN-DEVICE-REQUEST-REVOKED-APPROVED';
    const otherMarbete = await pool.query<{ id: number }>(
      'SELECT id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(OTHER_CODE)],
    );
    const previous = await pool.query<{ request_id: string }>(
      `INSERT INTO device_requests (marbete_id, student_id, serial_number, status, decided_by, decided_at)
       SELECT m.id, m.assigned_student_id, $2, 'approved', 'device-admin', now()
         FROM marbetes m WHERE m.id = $1 RETURNING request_id`,
      [otherMarbete.rows[0]!.id, serial],
    );
    const oldId = previous.rows[0]!.request_id;
    await pool.query(
      `INSERT INTO device_request_events (request_id, from_status, to_status, actor_id)
       VALUES ($1, NULL, 'approved', 'device-admin')`, [oldId],
    );
    await pool.query(
      `INSERT INTO dispositivos (serial_number, status, revoked_at, revoked_reason, created_by)
       VALUES ($1, 'revoked', now(), 'test', 'seed')`, [serial],
    );

    const result = await post(CODE, serial);
    expect(result.statusCode).toBe(201);
    const freshId = (result.json() as { request_id: string; status: string }).request_id;
    expect(result.json()).toMatchObject({ status: 'pending' });
    const previousState = await pool.query<{ status: string }>(
      'SELECT status FROM device_requests WHERE request_id = $1', [oldId],
    );
    expect(previousState.rows).toEqual([{ status: 'expired' }]);
    const event = await pool.query<{ from_status: string; to_status: string; actor_id: string }>(
      `SELECT from_status, to_status, actor_id FROM device_request_events
        WHERE request_id = $1 AND to_status = 'expired'`, [oldId],
    );
    expect(event.rows).toEqual([{
      from_status: 'approved', to_status: 'expired', actor_id: 'marbete:m-' + hashMarbeteCode(CODE).slice(0, 20),
    }]);
    const audit = await pool.query<{ action: string; actor_id: string }>(
      `SELECT action, actor_id FROM audit_log WHERE action = 'device_request.expire' AND entity_id = $1`, [oldId],
    );
    expect(audit.rows).toEqual([{
      action: 'device_request.expire', actor_id: 'marbete:m-' + hashMarbeteCode(CODE).slice(0, 20),
    }]);
    const fresh = await pool.query<{ status: string }>(
      'SELECT status FROM device_requests WHERE request_id = $1', [freshId],
    );
    expect(fresh.rows).toEqual([{ status: 'pending' }]);
  });

  it('creates pending for a revoked serial without a live approval', async () => {
    const serial = 'SN-DEVICE-REQUEST-REVOKED-NO-APPROVAL';
    await pool.query(
      `INSERT INTO dispositivos (serial_number, status, revoked_at, revoked_reason, created_by)
       VALUES ($1, 'revoked', now(), 'test', 'seed')`, [serial],
    );
    const result = await post(CODE, serial);
    expect(result.statusCode).toBe(201);
    expect(result.json()).toMatchObject({ status: 'pending' });
  });

  it('reactivates a revoked device when the request is approved', async () => {
    const serial = 'SN-DEVICE-REQUEST-REVOKED';
    await pool.query(
      `INSERT INTO dispositivos (serial_number, brand, model, status, created_by, revoked_at, revoked_reason)
       VALUES ($1, 'legacy', 'X1', 'revoked', 'seed', now(), 'seeded revoked')`,
      [serial],
    );

    const created = await post(CODE, serial);
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { request_id: string }).request_id;
    requestIds.push(id);

    expect((await decide(id, 'approve')).statusCode).toBe(200);

    const device = await pool.query<{ id: number; status: string; revoked_at: Date | null }>(
      'SELECT id, status, revoked_at FROM dispositivos WHERE serial_number = $1',
      [serial],
    );
    expect(device.rowCount).toBe(1);
    expect(device.rows[0]!.status).toBe('active');
    expect(device.rows[0]!.revoked_at).toBeNull();
  });

  it('answers the live pending request for a registered device that belongs to no student', async () => {
    const serial = 'SN-DEVICE-REQUEST-ENROLLED';

    // Production order: the student asked first (pending), and the device only
    // became `active` afterwards — the enrollment/registro flow registers it
    // without an owner (no `entregado` assignment, no approved request).
    const first = await post(CODE, serial);
    expect(first.statusCode).toBe(201);
    const id = (first.json() as { request_id: string }).request_id;
    requestIds.push(id);

    await pool.query(
      `INSERT INTO dispositivos (serial_number, brand, model, status, created_by, revoked_at)
       VALUES ($1, 'lge', 'LM-Q720', 'active', 'seed', NULL)`,
      [serial],
    );

    // Regression: this POST used to answer `500 internal_error` because the
    // `approved` insert collided with the live `pending` row through the partial
    // unique index and the follow-up lookup only searched for approved.
    const second = await post(CODE, serial);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ request_id: id, status: 'pending' });

    // No second live row was created, and nothing got auto-approved: the device
    // belongs to no student, so an administrator still has to decide it.
    const rows = await pool.query<{ status: string }>(
      'SELECT status FROM device_requests WHERE serial_number = $1',
      [serial],
    );
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0]!.status).toBe('pending');
  });

  it('does not auto-approve a registered device that belongs to no student', async () => {
    const serial = 'SN-DEVICE-REQUEST-UNOWNED';
    // Enrollment/registro registers the device as `active` without an owner. A
    // POST used to answer 200 `approved`, marking the device as authorized for
    // whichever student submitted the serial.
    await pool.query(
      `INSERT INTO dispositivos (serial_number, brand, model, status, created_by, revoked_at)
       VALUES ($1, 'lge', 'LM-Q720', 'active', 'seed', NULL)`,
      [serial],
    );

    const created = await post(CODE, serial);
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ status: 'pending' });
    requestIds.push((created.json() as { request_id: string }).request_id);
  });

  it('keeps a single live request when two differently-cased creates race', async () => {
    const serial = 'SN-DEVICE-REQUEST-RACE-CASE';

    // The reads compare normalized serials while the unique index is
    // case-sensitive; the per-serial transaction lock has to serialize these so
    // one physical device cannot end up with two live requests.
    const [a, b] = await Promise.all([post(CODE, serial), post(CODE, `  ${serial.toLowerCase()} `)]);
    const bodies = [a.json(), b.json()] as { request_id: string }[];
    expect(bodies[0]!.request_id).toBe(bodies[1]!.request_id);
    requestIds.push(bodies[0]!.request_id);

    const rows = await pool.query(
      'SELECT 1 FROM device_requests WHERE lower(btrim(serial_number)) = lower($1)',
      [serial],
    );
    expect(rows.rowCount).toBe(1);
  });

  it('requires the operator OTP to decide', async () => {
    const created = await post(CODE, 'SN-DEVICE-REQUEST-NO-OTP');
    const id = (created.json() as { request_id: string }).request_id;
    requestIds.push(id);

    const withoutOtp = await decideWith(id, {});
    expect(withoutOtp.statusCode).toBe(401);
    expect(withoutOtp.json()).toMatchObject({ code: 'otp_required' });

    expect((await decide(id, 'approve')).statusCode).toBe(200);
  });

  it('answers the same live request when the serial casing and padding differ', async () => {
    const serial = 'SN-DEVICE-REQUEST-CASE';
    const first = await post(CODE, serial);
    expect(first.statusCode).toBe(201);
    const id = (first.json() as { request_id: string }).request_id;
    requestIds.push(id);

    // Serials are persisted exactly as received and nothing normalizes them on
    // write, so the create and state reads compare normalized forms instead of
    // creating a second live row for the same physical device.
    const second = await post(CODE, `  ${serial.toLowerCase()} `);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ request_id: id, status: 'pending' });

    expect((await get(id, serial.toLowerCase())).statusCode).toBe(200);

    const rows = await pool.query(
      'SELECT 1 FROM device_requests WHERE lower(btrim(serial_number)) = lower($1)',
      [serial],
    );
    expect(rows.rowCount).toBe(1);
  });

  it('completes the alta of a registered device with no owner once an admin approves', async () => {
    const serial = 'SN-DEVICE-REQUEST-ALTA';
    // Enrollment/registro registers the device as `active` and writes no owner.
    await pool.query(
      `INSERT INTO dispositivos (serial_number, brand, model, status, created_by, revoked_at)
       VALUES ($1, 'lge', 'LM-Q720', 'active', 'seed', NULL)`,
      [serial],
    );

    const created = await post(CODE, serial);
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { request_id: string }).request_id;
    requestIds.push(id);
    expect((await get(id, serial)).json()).toMatchObject({ status: 'pending' });

    const approved = await decide(id, 'approve');
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'approved' });

    // The student's own read reports the decision, and the registered device is
    // now bound to the student through the marbete.
    expect((await get(id, serial)).json()).toMatchObject({ status: 'approved' });
    const assignment = await pool.query<{ student_id: number | null }>(
      `SELECT a.student_id FROM device_assignments a
         JOIN dispositivos d ON d.id = a.dispositivo_id
        WHERE d.serial_number = $1 AND a.estado = 'entregado'`,
      [serial],
    );
    expect(assignment.rowCount).toBe(1);
    expect(assignment.rows[0]!.student_id).not.toBeNull();
  });
});
