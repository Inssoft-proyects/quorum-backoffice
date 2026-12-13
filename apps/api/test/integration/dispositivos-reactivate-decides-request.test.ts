/**
 * Reactivating a device in the backoffice must answer the student's request.
 *
 * Reported defect: an operator revoked a device, the student asked for it again
 * (`POST /mfa/device-requests` -> 201 pending), the operator "reactivated" it in
 * `/dispositivos`, and the app kept reading `pending` because the two surfaces
 * never talked to each other.
 *
 * Agreed rule (operator decision, 2026-12-12): the reactivation is the decision.
 * In one transaction it puts the device back in the allowlist, binds it to the
 * marbete that asked for it, flips the request to `approved` and records the
 * event and the audit. A conflict rolls everything back, so a reactivated
 * device never coexists with a silently pending request.
 *
 * Everything here is asserted through the public HTTP surface.
 */
import { Pool } from 'pg';
import Redis from 'ioredis';
import path from 'node:path';
import { buildApp } from '../../src/app';
import { migrate } from '../../src/migrations';
import { hashMarbeteCode } from '../../src/lib/marbete-code';
import { DispositivosService } from '../../src/services/dispositivos-service';
import type { OtpClient } from '../../src/services/otp-client';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL_TEST'] ??
  'postgresql://websop:quorum_backoffice_dev@127.0.0.1:5432/quorum_backoffice_test';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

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
  DEVICE_REQUEST_RATE_LIMIT_MAX: '100',
  DEVICE_REQUEST_RATE_LIMIT_WINDOW_SECONDS: '60',
  DEVICE_REQUEST_RATE_LIMIT_IP_MAX: '500',
  DEVICE_REQUEST_STATE_RATE_LIMIT_MAX: '500',
};

const CODE = 'REACTIVATE-DECIDES-CODE-001';
const OTHER_CODE = 'REACTIVATE-DECIDES-CODE-002';
const SERIAL = 'SN-REACTIVATE-DECIDES';
const SERIAL_CONFLICT = 'SN-REACTIVATE-CONFLICT';
const SERIAL_NO_REQUEST = 'SN-REACTIVATE-NO-REQUEST';
const SERIAL_EXPIRED = 'SN-REACTIVATE-EXPIRED';
const SERIAL_LATE_FAILURE = 'SN-REACTIVATE-LATE-FAILURE';
const OTP_ID = 'reactivate-decides-otp';
const VALID_OTP = '123456';

type Json = Record<string, unknown>;

/**
 * The dispositivos routes build their own OtpClient, so the transport is what
 * gets stubbed here (mirrors dispositivos-reactivate.test.ts).
 */
function makeOtpFetch(): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/v1/otps/verify')) {
      const raw = init?.body ? String(init.body) : '{}';
      const parsed = JSON.parse(raw) as { token?: string; code?: string };
      const code = parsed.token ?? parsed.code;
      if (code === VALID_OTP) {
        return new Response(JSON.stringify({ id: OTP_ID, valid: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'verify_rejected' }), { status: 409 });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;
}

async function seedStudent(pool: Pool, canvasUserId: number, suffix: string): Promise<number> {
  const r = await pool.query<{ id: number }>(
    `INSERT INTO students_cache (canvas_user_id, full_name, email, is_active, sis_id)
     VALUES ($1, $2, $3, TRUE, $4) RETURNING id`,
    [
      canvasUserId,
      `Reactivate Student ${suffix}`,
      `reactivate-${canvasUserId}@example.test`,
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

describe('dispositivos reactivate decides the pending request (real PG + Redis)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let pool: Pool;
  let redis: Redis;

  async function clearRateKeys(): Promise<void> {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'mfa_device_request*', 'COUNT', 500);
      cursor = next;
      if (keys.length) await redis.del(...keys);
    } while (cursor !== '0');
  }

  /** A revoked device row, exactly the state the backoffice leaves behind. */
  async function seedRevokedDevice(serial: string): Promise<number> {
    const r = await pool.query<{ id: number }>(
      `INSERT INTO dispositivos (serial_number, brand, model, status, created_by, revoked_at, revoked_reason)
       VALUES ($1, 'samsung', 'SM-X200', 'revoked', 'seed', now(), 'seeded revoked')
       RETURNING id`,
      [serial],
    );
    return r.rows[0]!.id;
  }

  const postRequest = (code: string, serial: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/mfa/device-requests',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.77' },
      payload: JSON.stringify({
        marbete_code: code,
        serial_number: serial,
        brand: 'samsung',
        model: 'SM-X200',
        os_version: '14',
        app_version: '0.4.0',
      }),
    });

  const readStatus = (requestId: string, serial: string) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/mfa/device-requests/${requestId}?serial_number=${encodeURIComponent(serial)}`,
    });

  const reactivate = (id: number) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/dispositivos/${id}/reactivate`,
      headers: {
        'x-test-actor': 'reactivate-admin',
        'x-otp-code': VALID_OTP,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({}),
    });

  const readDevice = (id: number) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/dispositivos/${id}`,
      headers: { 'x-test-actor': 'reactivate-admin' },
    });

  /** The marbete the request came from; the binding must be exactly this one. */
  async function marbeteId(code: string): Promise<number> {
    const r = await pool.query<{ id: number }>('SELECT id FROM marbetes WHERE code_hash = $1', [
      hashMarbeteCode(code),
    ]);
    return r.rows[0]!.id;
  }

  async function auditRows(
    action: string,
    entityId: string,
  ): Promise<{ otp_id: string; actor_id: string }[]> {
    const r = await pool.query<{ otp_id: string; actor_id: string }>(
      'SELECT otp_id, actor_id FROM audit_log WHERE action = $1 AND entity_id = $2',
      [action, entityId],
    );
    return r.rows;
  }

  /**
   * Only the decision transitions. The request's own creation writes a
   * `null -> pending` event, so counting every event would be wrong.
   */
  async function decisionEvents(
    requestId: string,
  ): Promise<
    {
      from_status: string | null;
      to_status: string;
      actor_id: string | null;
      comment: string | null;
    }[]
  > {
    const r = await pool.query<{
      from_status: string | null;
      to_status: string;
      actor_id: string | null;
      comment: string | null;
    }>(
      `SELECT from_status, to_status, actor_id, comment
         FROM device_request_events
        WHERE request_id = $1 AND to_status IN ('approved', 'rejected')
        ORDER BY id`,
      [requestId],
    );
    return r.rows;
  }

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
    // The operator OTP is a network call to quorum-otp; the transport is not
    // what these tests are about.
    (globalThis as { fetch: typeof fetch }).fetch = makeOtpFetch();
    const otp = { verify: async () => ({ ok: true as const, otpId: OTP_ID }) };
    (app as unknown as { otpClient: OtpClient }).otpClient = otp as unknown as OtpClient;

    const asking = await seedStudent(pool, 910001, 'A');
    const other = await seedStudent(pool, 910002, 'B');
    await seedMarbete(pool, CODE, asking);
    await seedMarbete(pool, OTHER_CODE, other);
  });

  beforeEach(async () => {
    await clearRateKeys();
    await pool.query(
      'TRUNCATE device_requests, device_request_events, audit_log, device_assignments, dispositivos RESTART IDENTITY CASCADE',
    );
  });

  afterAll(async () => {
    await clearRateKeys();
    await app?.close();
    await redis.quit();
    await pool.end();
  });

  it('approves the pending request of the serial it reactivates', async () => {
    const dispositivoId = await seedRevokedDevice(SERIAL);

    const created = await postRequest(CODE, SERIAL);
    expect(created.statusCode).toBe(201);
    const pending = created.json() as Json;
    expect(pending['status']).toBe('pending');
    const requestId = String(pending['request_id']);

    const reactivated = await reactivate(dispositivoId);
    expect(reactivated.statusCode).toBe(200);
    const device = reactivated.json() as Json;
    expect(device['id']).toBe(dispositivoId);
    expect(device['status']).toBe('active');
    expect(device['revokedAt']).toBeNull();

    const state = await readStatus(requestId, SERIAL);
    expect(state.statusCode).toBe(200);
    const decided = state.json() as Json;
    expect(decided['status']).toBe('approved');
    expect(typeof decided['decided_at']).toBe('string');
    expect(decided['expires_at']).toBeNull();
    expect(decided['reject_reason']).toBeNull();
    expect(decided['reject_comment']).toBeNull();

    // The binding is the delivery the approve contract requires (S11.8); it has
    // no public read, so it is checked against the rows it must create.
    const askingMarbete = await marbeteId(CODE);
    const assignment = await pool.query<{ marbete_id: number }>(
      `SELECT a.marbete_id
         FROM device_assignments a
        WHERE a.dispositivo_id = $1 AND a.estado = 'entregado'`,
      [dispositivoId],
    );
    expect(assignment.rowCount).toBe(1);
    expect(assignment.rows[0]!.marbete_id).toBe(askingMarbete);

    // The trail must say the request was approved, by whom and under which OTP.
    const decisionLog = await decisionEvents(requestId);
    expect(decisionLog).toHaveLength(1);
    expect(decisionLog[0]).toMatchObject({
      from_status: 'pending',
      to_status: 'approved',
      actor_id: 'reactivate-admin',
      comment: 'Approved while reactivating the device in the backoffice.',
    });

    const decisionAudits = await auditRows('device_request.approve', requestId);
    expect(decisionAudits).toHaveLength(1);
    const reactivateAudits = await auditRows('dispositivo.reactivate', String(dispositivoId));
    expect(reactivateAudits).toHaveLength(1);
    // One operator action, one OTP: both audits carry the same id.
    expect(decisionAudits[0]!.otp_id).toBe(OTP_ID);
    expect(reactivateAudits[0]!.otp_id).toBe(OTP_ID);
    expect(decisionAudits[0]!.actor_id).toBe('reactivate-admin');

    const storedDecision = await pool.query<{ decided_by: string | null }>(
      'SELECT decided_by FROM device_requests WHERE request_id = $1',
      [requestId],
    );
    expect(storedDecision.rows[0]!.decided_by).toBe('reactivate-admin');
  });

  it('keeps the plain reactivation behaviour when the serial has no pending request', async () => {
    const dispositivoId = await seedRevokedDevice(SERIAL_NO_REQUEST);

    const reactivated = await reactivate(dispositivoId);
    expect(reactivated.statusCode).toBe(200);
    expect((reactivated.json() as Json)['status']).toBe('active');

    const requests = await pool.query('SELECT 1 FROM device_requests WHERE serial_number = $1', [
      SERIAL_NO_REQUEST,
    ]);
    expect(requests.rowCount).toBe(0);
  });

  it('rolls back and keeps the request pending when the device is delivered with another marbete', async () => {
    const dispositivoId = await seedRevokedDevice(SERIAL_CONFLICT);
    const otherMarbete = await pool.query<{ id: number }>(
      'SELECT id FROM marbetes WHERE code_hash = $1',
      [hashMarbeteCode(OTHER_CODE)],
    );
    await pool.query(
      `INSERT INTO device_assignments (dispositivo_id, marbete_id, student_id, entregado_por, estado)
       VALUES ($1, $2, NULL, 'seed', 'entregado')`,
      [dispositivoId, otherMarbete.rows[0]!.id],
    );

    const created = await postRequest(CODE, SERIAL_CONFLICT);
    expect(created.statusCode).toBe(201);
    const requestId = String((created.json() as Json)['request_id']);

    const reactivated = await reactivate(dispositivoId);
    expect(reactivated.statusCode).toBe(409);
    expect((reactivated.json() as Json)['code']).toBe('deny.device_already_bound');

    // Nothing half-done: the device is still revoked, the request still pending
    // and no decision row was written anywhere.
    const device = await readDevice(dispositivoId);
    expect((device.json() as Json)['status']).toBe('revoked');
    const state = await readStatus(requestId, SERIAL_CONFLICT);
    expect((state.json() as Json)['status']).toBe('pending');

    const assignments = await pool.query(
      'SELECT 1 FROM device_assignments WHERE dispositivo_id = $1',
      [dispositivoId],
    );
    expect(assignments.rowCount).toBe(1);
    expect(await decisionEvents(requestId)).toHaveLength(0);
    expect(await auditRows('device_request.approve', requestId)).toHaveLength(0);
    expect(await auditRows('dispositivo.reactivate', String(dispositivoId))).toHaveLength(0);
  });

  it('does not approve a request that is already past its deadline', async () => {
    const dispositivoId = await seedRevokedDevice(SERIAL_EXPIRED);
    const askingMarbete = await marbeteId(CODE);
    // A row still marked `pending` but past `expires_at`: the read path is what
    // turns it into `expired`, so the reactivation must not approve it (S7).
    const inserted = await pool.query<{ request_id: string }>(
      `INSERT INTO device_requests
         (marbete_id, student_id, serial_number, status, requested_at, expires_at)
       VALUES ($1, NULL, $2, 'pending', now() - interval '31 days', now() - interval '1 day')
       RETURNING request_id`,
      [askingMarbete, SERIAL_EXPIRED],
    );
    const requestId = inserted.rows[0]!.request_id;

    const reactivated = await reactivate(dispositivoId);
    expect(reactivated.statusCode).toBe(200);
    expect((reactivated.json() as Json)['status']).toBe('active');

    const state = await readStatus(requestId, SERIAL_EXPIRED);
    expect(state.statusCode).toBe(200);
    expect((state.json() as Json)['status']).toBe('expired');
    const stored = await pool.query<{ status: string }>(
      'SELECT status FROM device_requests WHERE request_id = $1',
      [requestId],
    );
    expect(stored.rows[0]!.status).toBe('pending');
    expect(await auditRows('device_request.approve', requestId)).toHaveLength(0);
  });

  it('rolls back every write when the decision throws after its writes', async () => {
    const dispositivoId = await seedRevokedDevice(SERIAL_LATE_FAILURE);
    const created = await postRequest(CODE, SERIAL_LATE_FAILURE);
    expect(created.statusCode).toBe(201);
    const requestId = String((created.json() as Json)['request_id']);

    // The collaborator applies its writes through the caller's transaction and
    // then fails: only a real single transaction can undo them.
    const failingDecider = {
      async approvePendingInTx(args: {
        client: { query: (sql: string, params?: unknown[]) => Promise<unknown> };
        request: { request_id: string };
        actor: string;
      }): Promise<{ requestId: string; dispositivoId: number | null }> {
        await args.client.query(
          `UPDATE dispositivos SET status = 'active', revoked_at = NULL, revoked_reason = NULL
            WHERE id = $1`,
          [dispositivoId],
        );
        await args.client.query(
          `UPDATE device_requests SET status = 'approved', decided_at = now(),
                  decided_by = $2, device_id = $3
            WHERE request_id = $1`,
          [args.request.request_id, args.actor, dispositivoId],
        );
        throw new Error('injected failure after the decision');
      },
    };

    const service = new DispositivosService({
      pool: app.pg as unknown as import('pg').Pool,
      log: app.log,
      tx: app.pg.tx,
      otp: { verify: async () => ({ ok: true as const, otpId: OTP_ID }) } as unknown as OtpClient,
      pendingRequestDecider: failingDecider,
    });

    await expect(service.reactivate('reactivate-admin', dispositivoId, VALID_OTP)).rejects.toThrow(
      'injected failure after the decision',
    );

    const device = await readDevice(dispositivoId);
    expect((device.json() as Json)['status']).toBe('revoked');
    const state = await readStatus(requestId, SERIAL_LATE_FAILURE);
    expect((state.json() as Json)['status']).toBe('pending');
    const assignments = await pool.query(
      'SELECT 1 FROM device_assignments WHERE dispositivo_id = $1',
      [dispositivoId],
    );
    expect(assignments.rowCount).toBe(0);
    expect(await decisionEvents(requestId)).toHaveLength(0);
    expect(await auditRows('dispositivo.reactivate', String(dispositivoId))).toHaveLength(0);
  });
});
