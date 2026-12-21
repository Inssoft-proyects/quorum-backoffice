/**
 * HTTP-boundary tests for `POST /api/v1/push/notices` (odd/tasks/avisos-push-bearer.md, S3–S6).
 *
 * The pool is a SQL-shaped fake so the assertions stay on the public HTTP
 * interface while still proving the persisted effects (installation lookup and
 * invalid-token deactivation). The FCM transport is a recording fake: no test
 * ever contacts Firebase.
 */
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { MFA_SESSION_COOKIE_NAME } from '@quorum-backoffice/shared';
import { registerPushNoticeRoutes } from '../../src/routes/push-notices';
import { registerPushInstallationRoutes } from '../../src/routes/push-installations';
import type { FcmSendInput } from '../../src/lib/fcm-client';

const ID = '12345678901234567890123456789012';
const ID_OTHER = 'abcdefghijklmnopqrstuvABCDEFGHIJ';
const TOKEN_A = 'session_token_AAAAAAAA';
const TOKEN_B = 'session_token_BBBBBBBB';
const BEARER = 'bearer-secret-token-1234567890';
const WRONG_BEARER = 'not-the-configured-bearer-token';
const INSTALL_TOKEN_A = 'dummy-fcm-token-A';
const INSTALL_TOKEN_B = 'dummy-fcm-token-B';
const UNSIGNED_TOKEN = 'dummy-fcm-token-unsigned';

type Session = { id: string; canvas_user_id: number; device_id: number | null; expires_at: Date };
type Binding = {
  installation_id: string;
  project_id: string;
  environment: string;
  fcm_token: string;
  platform: string;
  canvas_user_id: number;
  device_id: number;
  session_id: string;
  expires_at: Date;
};

class FakePool {
  sessions = new Map<string, Session>();
  bindings: Binding[] = [];

  async query(sql: string, values: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    const normalized = sql.replace(/\s+/g, ' ').trim();
    if (normalized.includes('FROM sessions s') && normalized.includes('JOIN dispositivos')) {
      const session = this.sessions.get(String(values[0]));
      return {
        rows: session ? [{ ...session, device_authorized: session.device_id !== null }] : [],
        rowCount: session ? 1 : 0,
      };
    }
    if (normalized.includes('UPDATE push_installations') && normalized.includes('expires_at = now()')) {
      const [projectId, environment, token] = values as string[];
      let count = 0;
      for (const row of this.bindings) {
        if (row.project_id === projectId && row.environment === environment && row.fcm_token === token) {
          row.expires_at = new Date(0);
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (normalized.includes('FROM push_installations') && normalized.includes('installation_id = $1')) {
      const [installationId, projectId, environment] = values as string[];
      const row = this.bindings.find(
        (binding) =>
          binding.installation_id === installationId &&
          binding.project_id === projectId &&
          binding.environment === environment &&
          binding.expires_at.getTime() > Date.now(),
      );
      return {
        rows: row ? [{ installationId: row.installation_id, fcmToken: row.fcm_token }] : [],
        rowCount: row ? 1 : 0,
      };
    }
    if (normalized.includes('FROM push_installations') && normalized.includes('session_id = $1')) {
      const [sessionId, projectId, environment] = values as string[];
      const rows = this.bindings
        .filter(
          (binding) =>
            binding.session_id === sessionId &&
            binding.project_id === projectId &&
            binding.environment === environment &&
            binding.expires_at.getTime() > Date.now(),
        )
        .sort((a, b) => a.installation_id.localeCompare(b.installation_id))
        .map((binding) => ({ installationId: binding.installation_id, fcmToken: binding.fcm_token }));
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  }
}

class FakeFcm {
  attempts: FcmSendInput[] = [];
  sent: FcmSendInput[] = [];
  private failures: Array<{ kind: string }> = [];

  failNext(...kinds: string[]): void {
    this.failures.push(...kinds.map((kind) => ({ kind })));
  }

  send = async (input: FcmSendInput): Promise<void> => {
    this.attempts.push(input);
    const failure = this.failures.shift();
    if (failure) throw Object.assign(new Error(`fcm ${failure.kind}`), { kind: failure.kind });
    this.sent.push(input);
  };
}

function recordingLogger() {
  const calls: Array<{ level: string; args: unknown[] }> = [];
  return {
    calls,
    log: {
      info: (obj: unknown, msg?: string) => calls.push({ level: 'info', args: [obj, msg] }),
      warn: (obj: unknown, msg?: string) => calls.push({ level: 'warn', args: [obj, msg] }),
      error: (obj: unknown, msg?: string) => calls.push({ level: 'error', args: [obj, msg] }),
    },
  };
}

type HarnessOptions = {
  configured?: boolean;
  bearer?: string | undefined;
  pool?: FakePool;
};

async function createHarness(options: HarnessOptions = {}) {
  const app = Fastify({ logger: false });
  // Mirror the swagger plugin's no-op compilers so the Zod documentation
  // schemas attached to the route do not drive Fastify's AJV pipeline; the
  // handler keeps validating imperatively with `NoticeBody`.
  app.setValidatorCompiler((() => async () => true) as never);
  app.setSerializerCompiler((() => (data: unknown) => JSON.stringify(data)) as never);
  await app.register(cookie);
  const pool = options.pool ?? new FakePool();
  const now = Date.now();
  pool.sessions.set(TOKEN_A, {
    id: TOKEN_A,
    canvas_user_id: 41,
    device_id: 7,
    expires_at: new Date(now + 60_000),
  });
  pool.sessions.set(TOKEN_B, {
    id: TOKEN_B,
    canvas_user_id: 41,
    device_id: 7,
    expires_at: new Date(now + 60_000),
  });
  const configured = options.configured !== false;
  app.decorate('config', {
    FCM_PROJECT_ID: configured ? 'project-test' : undefined,
    FCM_ENVIRONMENT: configured ? 'test' : undefined,
    TOKEN_BEARER_PUSH: 'bearer' in options ? options.bearer : BEARER,
    PUSH_INSTALLATION_RATE_LIMIT_MAX: 30,
    PUSH_INSTALLATION_RATE_LIMIT_WINDOW_SECONDS: 60,
  } as never);
  app.decorate('pg', pool as never);
  const counters = new Map<string, number>();
  app.decorate('redis', {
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
  app.setErrorHandler((error, _request, reply) => {
    const err = error as { httpStatus?: number; code?: string; message?: string; details?: unknown };
    const body: Record<string, unknown> = { code: err.code ?? 'internal', message: err.message };
    if (err.details !== undefined) body.details = err.details;
    return reply.code(err.httpStatus ?? 500).send(body);
  });
  const fcm = new FakeFcm();
  const logger = recordingLogger();
  const fixedNow = new Date('2026-01-15T10:00:00.000Z');
  await registerPushNoticeRoutes(app, { fcm, now: () => fixedNow, log: logger.log });
  await registerPushInstallationRoutes(app);

  const post = (
    payload: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ statusCode: number; body: Record<string, any> }> =>
    app
      .inject({
        method: 'POST',
        url: '/api/v1/push/notices',
        headers,
        payload: payload as never,
      })
      .then((response) => ({
        statusCode: response.statusCode,
        body: (response.payload ? response.json() : {}) as Record<string, any>,
      }));

  const seedBinding = (overrides: Partial<Binding> = {}): Binding => {
    const row: Binding = {
      installation_id: ID,
      project_id: 'project-test',
      environment: 'test',
      fcm_token: INSTALL_TOKEN_A,
      platform: 'android',
      canvas_user_id: 41,
      device_id: 7,
      session_id: TOKEN_A,
      expires_at: new Date(Date.now() + 60_000),
      ...overrides,
    };
    pool.bindings.push(row);
    return row;
  };

  return { app, pool, fcm, logger, post, seedBinding };
}

describe('POST /api/v1/push/notices', () => {
  it('sends with the bearer token to an installation id and builds the exact FCM message', async () => {
    const { app, fcm, post, seedBinding } = await createHarness();
    seedBinding();
    try {
      const response = await post(
        { title: 'Aviso de dirección', body: 'La clase se moverá al aula 4.', installation_id: ID },
        { authorization: `Bearer ${BEARER}` },
      );
      expect(response.statusCode).toBe(200);
      expect(response.body).toMatchObject({
        status: 'sent',
        recipients: 1,
        sent: 1,
        failed: 0,
        invalidated: 0,
      });
      expect(fcm.sent).toHaveLength(1);
      const sent = fcm.sent[0]!;
      expect(sent.projectId).toBe('project-test');
      expect(sent.token).toBe(INSTALL_TOKEN_A);
      expect(sent.message.notification).toEqual({
        title: 'Aviso de dirección',
        body: 'La clase se moverá al aula 4.',
      });
      expect(sent.message.data).toEqual({
        schema: '1',
        type: 'manual_notice',
        valid_until: '2026-01-16T10:00:00.000Z',
      });
      expect(sent.message.android).toEqual({
        ttl: '86400s',
        priority: 'high',
        notification: { channel_id: 'inec_class_reminders' },
      });
      expect(sent.message.apns).toEqual({
        headers: { 'apns-expiration': String(Math.floor(Date.parse('2026-01-16T10:00:00.000Z') / 1000)) },
        payload: { aps: { sound: 'default' } },
      });
    } finally {
      await app.close();
    }
  });

  it('sends directly to an fcm token for an unsigned recipient without a session or stored row', async () => {
    const { app, pool, fcm, post } = await createHarness();
    try {
      const response = await post(
        { title: 'Aviso', body: 'Contenido del aviso.', fcm_token: UNSIGNED_TOKEN },
        { authorization: `Bearer ${BEARER}` },
      );
      expect(response.statusCode).toBe(200);
      expect(response.body).toMatchObject({ status: 'sent', recipients: 1, sent: 1 });
      expect(fcm.sent.map((item) => item.token)).toEqual([UNSIGNED_TOKEN]);
      expect(pool.bindings).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('merges allowed caller data and keeps every data value a string', async () => {
    const { app, fcm, post } = await createHarness();
    try {
      const response = await post(
        {
          title: 'Aviso',
          body: 'Contenido del aviso.',
          fcm_token: UNSIGNED_TOKEN,
          data: { order_id: 'A-1', area: 'coord' },
        },
        { authorization: `Bearer ${BEARER}` },
      );
      expect(response.statusCode).toBe(200);
      const data = fcm.sent[0]!.message.data;
      expect(data).toEqual({
        schema: '1',
        type: 'manual_notice',
        valid_until: '2026-01-16T10:00:00.000Z',
        order_id: 'A-1',
        area: 'coord',
      });
      expect(Object.values(data).every((value) => typeof value === 'string')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('rejects missing, malformed, wrong or unconfigured bearer credentials and sends nothing', async () => {
    const configured = await createHarness();
    const unconfigured = await createHarness({ bearer: undefined });
    try {
      const payload = { title: 'Aviso', body: 'Contenido.', fcm_token: UNSIGNED_TOKEN };
      expect((await configured.post(payload)).statusCode).toBe(401);
      expect((await configured.post(payload, { authorization: `Bearer ${WRONG_BEARER}` })).statusCode).toBe(401);
      expect((await configured.post(payload, { authorization: 'Basic abc' })).statusCode).toBe(401);
      expect((await configured.post(payload, { authorization: 'Bearer ' })).statusCode).toBe(401);
      // A valid cookie never masks an invalid bearer header.
      expect(
        (
          await configured.post(payload, {
            authorization: `Bearer ${WRONG_BEARER}`,
            cookie: `${MFA_SESSION_COOKIE_NAME}=${TOKEN_A}`,
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await unconfigured.post(payload, { authorization: `Bearer ${BEARER}` })
        ).statusCode,
      ).toBe(401);
      expect(configured.fcm.attempts).toHaveLength(0);
      expect(unconfigured.fcm.attempts).toHaveLength(0);
    } finally {
      await configured.app.close();
      await unconfigured.app.close();
    }
  });

  it('sends to every active installation of the signed session with the MFA cookie', async () => {
    const { app, fcm, post, seedBinding } = await createHarness();
    seedBinding({ installation_id: ID, fcm_token: INSTALL_TOKEN_A, session_id: TOKEN_A });
    seedBinding({
      installation_id: ID_OTHER,
      fcm_token: INSTALL_TOKEN_B,
      session_id: TOKEN_A,
      platform: 'ios',
    });
    seedBinding({
      installation_id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
      fcm_token: 'other-session-token',
      session_id: TOKEN_B,
    });
    try {
      const response = await post(
        { title: 'Aviso', body: 'Contenido del aviso firmado.' },
        { cookie: `${MFA_SESSION_COOKIE_NAME}=${TOKEN_A}` },
      );
      expect(response.statusCode).toBe(200);
      expect(response.body).toMatchObject({ status: 'sent', recipients: 2, sent: 2, failed: 0 });
      expect(fcm.sent.map((item) => item.token).sort()).toEqual([INSTALL_TOKEN_A, INSTALL_TOKEN_B]);
    } finally {
      await app.close();
    }
  });

  it('forbids recipient fields on the cookie path and fails closed without an active installation', async () => {
    const { app, pool, fcm, post, seedBinding } = await createHarness();
    const onlyBinding = seedBinding();
    try {
      const cookieHeader = { cookie: `${MFA_SESSION_COOKIE_NAME}=${TOKEN_A}` };
      expect(
        (
          await post(
            { title: 'Aviso', body: 'Contenido.', installation_id: onlyBinding.installation_id },
            cookieHeader,
          )
        ).statusCode,
      ).toBe(400);
      expect(
        (await post({ title: 'Aviso', body: 'Contenido.', fcm_token: INSTALL_TOKEN_A }, cookieHeader))
          .statusCode,
      ).toBe(400);
      expect(fcm.attempts).toHaveLength(0);

      // A session without an authorized device is forbidden.
      pool.sessions.set(TOKEN_A, { ...pool.sessions.get(TOKEN_A)!, device_id: null });
      expect((await post({ title: 'Aviso', body: 'Contenido.' }, cookieHeader)).statusCode).toBe(403);

      // An expired session is unauthorized.
      pool.sessions.set(TOKEN_A, {
        ...pool.sessions.get(TOKEN_A)!,
        device_id: 7,
        expires_at: new Date(0),
      });
      expect((await post({ title: 'Aviso', body: 'Contenido.' }, cookieHeader)).statusCode).toBe(401);

      // A valid session with no active installation answers not found.
      pool.sessions.set(TOKEN_A, {
        ...pool.sessions.get(TOKEN_A)!,
        device_id: 7,
        expires_at: new Date(Date.now() + 60_000),
      });
      pool.bindings = [];
      const missing = await post({ title: 'Aviso', body: 'Contenido.' }, cookieHeader);
      expect(missing.statusCode).toBe(404);
      expect(missing.body.code).toBe('installation_not_found');
      expect(missing.body.message).toBe('La sesión no tiene una instalación push activa.');
      expect(fcm.attempts).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('validates the body, recipient combination and data rules with 400 and sends nothing', async () => {
    const { app, pool, fcm, post, seedBinding } = await createHarness();
    seedBinding();
    try {
      const bearer = { authorization: `Bearer ${BEARER}` };
      const valid = { title: 'Aviso', body: 'Contenido.' };
      // exactly one recipient on the bearer path
      expect((await post(valid, bearer)).statusCode).toBe(400);
      expect(
        (
          await post(
            { ...valid, installation_id: ID, fcm_token: INSTALL_TOKEN_A },
            bearer,
          )
        ).statusCode,
      ).toBe(400);
      // shapes and bounds
      expect((await post({ body: 'Contenido.', fcm_token: UNSIGNED_TOKEN }, bearer)).statusCode).toBe(400);
      expect(
        (await post({ title: 'x'.repeat(201), body: 'Contenido.', fcm_token: UNSIGNED_TOKEN }, bearer))
          .statusCode,
      ).toBe(400);
      expect((await post({ title: 'Aviso', fcm_token: UNSIGNED_TOKEN }, bearer)).statusCode).toBe(400);
      expect(
        (await post({ title: 'Aviso', body: 'x'.repeat(501), fcm_token: UNSIGNED_TOKEN }, bearer))
          .statusCode,
      ).toBe(400);
      expect(
        (await post({ ...valid, fcm_token: UNSIGNED_TOKEN, extra: 'no' }, bearer)).statusCode,
      ).toBe(400);
      expect(
        (await post({ ...valid, installation_id: 'short' }, bearer)).statusCode,
      ).toBe(400);
      expect(
        (await post({ ...valid, fcm_token: '   ' }, bearer)).statusCode,
      ).toBe(400);
      // data rules
      expect(
        (await post({ ...valid, fcm_token: UNSIGNED_TOKEN, data: { schema: '2' } }, bearer)).statusCode,
      ).toBe(400);
      expect(
        (await post({ ...valid, fcm_token: UNSIGNED_TOKEN, data: { type: 'other' } }, bearer)).statusCode,
      ).toBe(400);
      expect(
        (await post({ ...valid, fcm_token: UNSIGNED_TOKEN, data: { valid_until: 'x' } }, bearer))
          .statusCode,
      ).toBe(400);
      expect(
        (await post({ ...valid, fcm_token: UNSIGNED_TOKEN, data: { 'Bad-Key': 'v' } }, bearer))
          .statusCode,
      ).toBe(400);
      expect(
        (await post({ ...valid, fcm_token: UNSIGNED_TOKEN, data: { order_id: 12 } }, bearer))
          .statusCode,
      ).toBe(400);
      const tooMany = Object.fromEntries(
        Array.from({ length: 11 }, (_, index) => [`k${index}`, 'v']),
      );
      expect(
        (await post({ ...valid, fcm_token: UNSIGNED_TOKEN, data: tooMany }, bearer)).statusCode,
      ).toBe(400);
      // unknown or inactive installation
      const unknown = await post(
        { ...valid, installation_id: 'ffffffffffffffffffffffffffffffff' },
        bearer,
      );
      expect(unknown.statusCode).toBe(404);
      expect(unknown.body.code).toBe('installation_not_found');
      expect(unknown.body.message).toBe('La instalación push no existe o no está activa.');
      pool.bindings = [];
      expect((await post({ ...valid, installation_id: ID }, bearer)).statusCode).toBe(404);
      expect(fcm.attempts).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('deactivates the installation on a definitive invalid token and reports 502 when nothing was sent', async () => {
    const { app, pool, fcm, post, seedBinding } = await createHarness();
    const binding = seedBinding();
    fcm.failNext('invalid_token');
    try {
      const response = await post(
        { title: 'Aviso', body: 'Contenido.', installation_id: ID },
        { authorization: `Bearer ${BEARER}` },
      );
      expect(response.statusCode).toBe(502);
      expect(response.body).toMatchObject({
        code: 'push_send_failed',
        message: 'No se pudo enviar el aviso push.',
        details: { recipients: 1, sent: 0, failed: 1, invalidated: 1 },
      });
      expect(binding.expires_at.getTime()).toBeLessThanOrEqual(Date.now());
      expect(pool.bindings[0]!.fcm_token).toBe(INSTALL_TOKEN_A);
      expect(fcm.attempts).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('reports a partial cookie delivery when one of several installations fails', async () => {
    const { app, fcm, post, seedBinding } = await createHarness();
    seedBinding({ installation_id: ID, fcm_token: INSTALL_TOKEN_A, session_id: TOKEN_A });
    seedBinding({
      installation_id: ID_OTHER,
      fcm_token: INSTALL_TOKEN_B,
      session_id: TOKEN_A,
    });
    // Ordered by installation_id: ID ('123…') is attempted first and fails, ID_OTHER ('abc…') succeeds.
    fcm.failNext('transient');
    try {
      const response = await post(
        { title: 'Aviso', body: 'Contenido.' },
        { cookie: `${MFA_SESSION_COOKIE_NAME}=${TOKEN_A}` },
      );
      expect(response.statusCode).toBe(200);
      expect(response.body).toMatchObject({
        status: 'partial',
        recipients: 2,
        sent: 1,
        failed: 1,
        invalidated: 0,
      });
    } finally {
      await app.close();
    }
  });

  it('maps FCM configuration failures and unconfigured project to 503 and uncertain failures to 502', async () => {
    const configured = await createHarness();
    const unconfigured = await createHarness({ configured: false });
    try {
      const payload = { title: 'Aviso', body: 'Contenido.', fcm_token: UNSIGNED_TOKEN };
      const bearer = { authorization: `Bearer ${BEARER}` };

      configured.fcm.failNext('configuration');
      const configuration = await configured.post(payload, bearer);
      expect(configuration.statusCode).toBe(503);
      expect(configuration.body.code).toBe('service_unavailable');
      expect(configuration.body.message).toBe('El servicio de notificaciones push no está configurado.');

      configured.fcm.failNext('uncertain');
      const uncertain = await configured.post(payload, bearer);
      expect(uncertain.statusCode).toBe(502);
      expect(uncertain.body).toMatchObject({
        code: 'push_send_failed',
        details: { sent: 0, failed: 1, invalidated: 0 },
      });

      const unavailable = await unconfigured.post(payload, bearer);
      expect(unavailable.statusCode).toBe(503);
      expect(unconfigured.fcm.attempts).toHaveLength(0);
    } finally {
      await configured.app.close();
      await unconfigured.app.close();
    }
  });

  it('never logs the bearer token, the session cookie or the FCM token', async () => {
    const { app, logger, post, seedBinding } = await createHarness();
    seedBinding();
    try {
      expect(
        (
          await post(
            { title: 'Aviso', body: 'Contenido.', installation_id: ID },
            { authorization: `Bearer ${BEARER}` },
          )
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await post(
            { title: 'Aviso', body: 'Contenido.' },
            { cookie: `${MFA_SESSION_COOKIE_NAME}=${TOKEN_A}` },
          )
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await post(
            { title: 'Aviso', body: 'Contenido.', fcm_token: UNSIGNED_TOKEN },
            { authorization: `Bearer ${BEARER}` },
          )
        ).statusCode,
      ).toBe(200);
      const serialized = JSON.stringify(logger.calls);
      expect(serialized).not.toContain(BEARER);
      expect(serialized).not.toContain(TOKEN_A);
      expect(serialized).not.toContain(INSTALL_TOKEN_A);
      expect(serialized).not.toContain(UNSIGNED_TOKEN);
      expect(logger.calls.some((call) => call.args[1] === 'push_notice_completed')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('does not open the installation registration endpoint to the push bearer token', async () => {
    const { app, pool } = await createHarness();
    try {
      const response = await app.inject({
        method: 'PUT',
        url: `/api/v1/push/installations/${ID}`,
        headers: { authorization: `Bearer ${BEARER}` },
        payload: { provider: 'fcm', token: INSTALL_TOKEN_A, platform: 'android' },
      });
      expect(response.statusCode).toBe(401);
      expect(pool.bindings).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});
