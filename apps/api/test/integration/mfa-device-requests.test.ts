import { Pool } from 'pg';
import Redis from 'ioredis';
import path from 'node:path';
import { buildApp } from '../../src/app';
import { migrate } from '../../src/migrations';
import { hashMarbeteCode } from '../../src/lib/marbete-code';
import type { OtpClient } from '../../src/services/otp-client';

const TEST_DATABASE_URL = process.env['DATABASE_URL_TEST'] ?? 'postgresql://websop:quorum_backoffice_dev@127.0.0.1:5432/quorum_backoffice_test';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const LIMIT = 30;
const TEST_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test', LOG_LEVEL: 'error', API_PORT: '3099', API_HOST: '127.0.0.1',
  DATABASE_URL: TEST_DATABASE_URL, REDIS_URL, OTP_SERVICE_URL: 'http://127.0.0.1:65535',
  OTP_SERVICE_TOKEN: 'test-otp-token-1234567890', OTP_SERVICE_NAME: 'quorum-backoffice',
  CANVAS_PORTAL_API_URL: 'http://127.0.0.1:65535',
  CANVAS_PORTAL_API_TOKEN: 'test-canvas-token-1234567890',
  SESSION_SECRET: 'a'.repeat(64), SESSION_TTL_SECONDS: '3600', AUTH_COOKIE_NAME: 'sid',
  AUTH_COOKIE_SECURE: 'false', DEVICE_REQUEST_RATE_LIMIT_MAX: String(LIMIT),
  DEVICE_REQUEST_RATE_LIMIT_WINDOW_SECONDS: '3600',
  // The per-IP budget is deliberately wide (a classroom shares one NAT);
  // the per-marbete budget above is the one the 429 case exhausts.
  DEVICE_REQUEST_RATE_LIMIT_IP_MAX: '500',
};
const CODE = 'DEVICE-REQUEST-VALID-CODE-001';
const SERIAL = 'SN-DEVICE-REQUEST-VALID';
const INACTIVE_CODE = 'DEVICE-REQUEST-INACTIVE-CODE';
const OTP_ID = 'device-request-test-otp';

async function seedStudent(pool: Pool, active: boolean): Promise<number> {
  const r = await pool.query<{ id: number }>(`INSERT INTO students_cache (canvas_user_id, full_name, email, is_active)
    VALUES ($1, 'Device Request Student', $2, $3) RETURNING id`, [900001 + Number(active), `device-request-${active}@example.test`, active]);
  return r.rows[0]!.id;
}
async function seedMarbete(pool: Pool, code: string, studentId: number): Promise<void> {
  await pool.query(`INSERT INTO marbetes (public_uid, code_hash, status, assigned_student_id, created_by, deleted_at, assigned_at)
    VALUES ($1, $2, 'active', $3, 'tester', NULL, now())`, [`m-${hashMarbeteCode(code).slice(0, 20)}`, hashMarbeteCode(code), studentId]);
}

describe('MFA device requests integration (real PostgreSQL + Redis)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let pool: Pool;
  let redis: Redis;
  let marbeteId: number;
  const requestIds: string[] = [];
  async function clearRateKeys(): Promise<void> {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'mfa_device_request:*', 'COUNT', 500);
      cursor = next;
      if (keys.length) await redis.del(...keys);
    } while (cursor !== '0');
  }
  const post = (code = CODE, serial = SERIAL) => app.inject({ method: 'POST', url: '/api/v1/mfa/device-requests',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.41' },
    payload: JSON.stringify({ marbete_code: code, serial_number: serial, brand: 'Samsung', model: 'SM-X200', os_version: '14', app_version: '0.4.0' }) });
  const get = (id: string, serial = SERIAL) => app.inject({ method: 'GET', url: `/api/v1/mfa/device-requests/${id}?serial_number=${encodeURIComponent(serial)}` });

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 4 });
    redis = new Redis(REDIS_URL);
    await pool.query(`DROP TABLE IF EXISTS sessions CASCADE; DROP TABLE IF EXISTS users CASCADE;
      DROP TABLE IF EXISTS audit_log_archive CASCADE; DROP TABLE IF EXISTS device_requests CASCADE;
      DROP TABLE IF EXISTS audit_log CASCADE; DROP TABLE IF EXISTS dispositivos CASCADE;
      DROP TABLE IF EXISTS marbetes CASCADE; DROP TABLE IF EXISTS students_cache CASCADE;
      DROP TYPE IF EXISTS user_role CASCADE; DROP TYPE IF EXISTS device_request_status CASCADE;
      DROP TYPE IF EXISTS audit_action CASCADE; DROP TYPE IF EXISTS dispositivo_status CASCADE;
      DROP TYPE IF EXISTS marbete_status CASCADE; DROP TABLE IF EXISTS _migrations CASCADE;`);
    await migrate({ pool, dir: path.resolve(__dirname, '..', '..', 'migrations') });
    app = await buildApp({ config: TEST_ENV });
    const otp = { verify: async () => ({ ok: true as const, otpId: OTP_ID }) };
    (app as unknown as { otpClient: OtpClient }).otpClient = otp as unknown as OtpClient;
    const active = await seedStudent(pool, true);
    const inactive = await seedStudent(pool, false);
    await seedMarbete(pool, CODE, active);
    await seedMarbete(pool, INACTIVE_CODE, inactive);
    const found = await pool.query<{ id: number }>('SELECT id FROM marbetes WHERE code_hash = $1', [hashMarbeteCode(CODE)]);
    marbeteId = found.rows[0]!.id;
  });
  beforeEach(async () => {
    await clearRateKeys();
    await pool.query('TRUNCATE device_requests, audit_log, dispositivos RESTART IDENTITY CASCADE');
  });
  afterAll(async () => {
    await clearRateKeys();
    await app?.close();
    await redis.quit();
    await pool.end();
  });

  it('creates, idempotently reuses, and reads a pending request', async () => {
    const created = await post();
    expect(created.statusCode).toBe(201);
    const body = created.json() as { request_id: string; status: string; requested_at: string; queue_ahead: number; queue_total: number };
    expect(body).toMatchObject({ status: 'pending', queue_ahead: 0, queue_total: 1 });
    expect(new Date(body.requested_at).toISOString()).toBe(body.requested_at);
    requestIds.push(body.request_id);
    const stored = await pool.query('SELECT request_id FROM device_requests WHERE request_id = $1', [body.request_id]);
    expect(stored.rowCount).toBe(1);
    const repeated = await post();
    expect(repeated.statusCode).toBe(200);
    expect((repeated.json() as typeof body).request_id).toBe(body.request_id);
    const state = await get(body.request_id);
    expect(state.statusCode).toBe(200);
    expect(state.json()).toMatchObject({ request_id: body.request_id, status: 'pending', queue_ahead: 0, queue_total: 1 });
  });
  it('hides unknown and mismatched requests and returns the documented deny codes', async () => {
    const missing = await get('00000000-0000-4000-8000-000000000099');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: 'deny.request_unknown' });
    const created = await post('DEVICE-REQUEST-VALID-CODE-001', 'SN-DEVICE-REQUEST-MISMATCH');
    const id = (created.json() as { request_id: string }).request_id;
    requestIds.push(id);
    const wrong = await get(id, 'SN-DEVICE-REQUEST-DIFFERENT');
    expect(wrong.statusCode).toBe(404);
    expect(wrong.json()).toMatchObject({ code: 'deny.request_unknown' });
    const unknown = await post('DEVICE-REQUEST-NOT-FOUND-CODE', 'SN-DEVICE-REQUEST-UNKNOWN');
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toMatchObject({ code: 'deny.marbete_unknown' });
    const inactive = await post(INACTIVE_CODE, 'SN-DEVICE-REQUEST-INACTIVE');
    expect(inactive.statusCode).toBe(401);
    expect(inactive.json()).toMatchObject({ code: 'deny.student_inactive' });
  });
  it('admin approves and rejects with authenticated role, OTP, allowlist and exact rejection fields', async () => {
    const approval = await post(CODE, 'SN-DEVICE-REQUEST-APPROVE');
    const approveId = (approval.json() as { request_id: string }).request_id;
    requestIds.push(approveId);
    const approved = await app.inject({ method: 'POST', url: `/api/v1/mfa/device-requests/${approveId}/decision`,
      headers: { 'x-test-actor': 'device-admin', 'x-otp-code': '123456', 'content-type': 'application/json' }, payload: JSON.stringify({ decision: 'approve' }) });
    expect(approved.statusCode).toBe(200);
    expect(await pool.query("SELECT id FROM dispositivos WHERE serial_number = 'SN-DEVICE-REQUEST-APPROVE' AND status = 'active' AND revoked_at IS NULL").then((r) => r.rowCount)).toBe(1);
    const approvedState = await get(approveId, 'SN-DEVICE-REQUEST-APPROVE');
    expect(approvedState.statusCode).toBe(200);
    expect(approvedState.json()).toMatchObject({ status: 'approved' });
    expect(approvedState.json()).not.toHaveProperty('queue_ahead');
    expect(approvedState.json()).not.toHaveProperty('queue_total');

    const rejection = await post(CODE, 'SN-DEVICE-REQUEST-REJECT');
    const rejectId = (rejection.json() as { request_id: string }).request_id;
    requestIds.push(rejectId);
    const rejected = await app.inject({ method: 'POST', url: `/api/v1/mfa/device-requests/${rejectId}/decision`,
      headers: { 'x-test-actor': 'device-admin', 'x-otp-code': '123456', 'content-type': 'application/json' },
      payload: JSON.stringify({ decision: 'reject', reject_reason: 'redacted reason', reject_comment: 'redacted comment' }) });
    expect(rejected.statusCode).toBe(200);
    expect(await get(rejectId, 'SN-DEVICE-REQUEST-REJECT').then((r) => r.json())).toMatchObject({ status: 'rejected', reject_reason: 'redacted reason', reject_comment: 'redacted comment' });
    const audits = await pool.query<{ action: string }>(`SELECT action FROM audit_log WHERE entity_id = ANY($1::text[])`, [requestIds]);
    expect(audits.rows.map((r) => r.action)).toEqual(expect.arrayContaining(['device_request.create', 'device_request.approve', 'device_request.reject']));
  });
  it('returns rate_limited after the per-marbete budget is exceeded', async () => {
    for (let i = 0; i < LIMIT; i += 1) {
      const result = await post(CODE, `SN-DEVICE-REQUEST-LIMIT-${i}`);
      expect(result.statusCode).toBe(201);
      requestIds.push((result.json() as { request_id: string }).request_id);
    }
    const limited = await post(CODE, 'SN-DEVICE-REQUEST-LIMIT-OVER');
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: 'rate_limited' });
    // The standard error envelope: { code, message, traceId }.
    const limitedBody = limited.json() as { code: string; message: string; traceId?: string };
    expect(limitedBody.code).toBe('rate_limited');
    expect(typeof limitedBody.message).toBe('string');
    expect(typeof limitedBody.traceId).toBe('string');
  });

  it('opens a NEW request after the previous one was rejected', async () => {
    // S6: "Si la anterior fue rechazada, crea una nueva."
    const serial = 'SN-DEVICE-REQUEST-AFTER-REJECT';
    const first = await post(CODE, serial);
    expect(first.statusCode).toBe(201);
    const firstId = (first.json() as { request_id: string }).request_id;
    requestIds.push(firstId);

    const rejected = await app.inject({ method: 'POST', url: `/api/v1/mfa/device-requests/${firstId}/decision`,
      headers: { 'x-test-actor': 'device-admin', 'x-otp-code': '123456', 'content-type': 'application/json' },
      payload: JSON.stringify({ decision: 'reject', reject_reason: 'not a classroom device', reject_comment: 'ask for another one' }) });
    expect(rejected.statusCode).toBe(200);
    expect((rejected.json() as { status: string }).status).toBe('rejected');

    // The rejected request does NOT block a new one for the same serial.
    const second = await post(CODE, serial);
    expect(second.statusCode).toBe(201);
    const secondId = (second.json() as { request_id: string }).request_id;
    requestIds.push(secondId);
    expect(secondId).not.toBe(firstId);
    expect(second.json()).toMatchObject({ status: 'pending' });

    const state = await get(secondId, serial);
    expect(state.statusCode).toBe(200);
    expect(state.json()).toMatchObject({ request_id: secondId, status: 'pending' });

    // The first request keeps its own terminal state and its reason.
    const firstState = await get(firstId, serial);
    expect(firstState.json()).toMatchObject({ status: 'rejected', reject_reason: 'not a classroom device', reject_comment: 'ask for another one' });
  });

  it('reactivates a revoked device when the request is approved', async () => {
    // D4: approving promotes the device into the allowlist; a serial that
    // already exists in the `revoked` state is reactivated (same row).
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

    const approved = await app.inject({ method: 'POST', url: `/api/v1/mfa/device-requests/${id}/decision`,
      headers: { 'x-test-actor': 'device-admin', 'x-otp-code': '123456', 'content-type': 'application/json' },
      payload: JSON.stringify({ decision: 'approve' }) });
    expect(approved.statusCode).toBe(200);

    const device = await pool.query<{ id: number; status: string; revoked_at: Date | null }>(
      'SELECT id, status, revoked_at FROM dispositivos WHERE serial_number = $1',
      [serial],
    );
    expect(device.rowCount).toBe(1);
    expect(device.rows[0]!.status).toBe('active');
    expect(device.rows[0]!.revoked_at).toBeNull();
  });
});
