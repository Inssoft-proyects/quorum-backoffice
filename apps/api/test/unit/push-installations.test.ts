import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { MFA_SESSION_COOKIE_NAME } from '@quorum-backoffice/shared';
import { registerPushInstallationRoutes } from '../../src/routes/push-installations';
import { createLogger } from '../../src/lib/logger';
import type { Config } from '../../src/config';
import { Writable } from 'node:stream';

const ID = '12345678901234567890123456789012';
const ID_OTHER = 'abcdefghijklmnopqrstuvABCDEFGHIJ';
const TOKEN_A = 'session_token_AAAAAAAA';
const TOKEN_B = 'session_token_BBBBBBBB';
const INSTALL_TOKEN_A = 'dummy-fcm-token-A';
const INSTALL_TOKEN_B = 'dummy-fcm-token-B';

type Session = { id: string; canvas_user_id: number; device_id: number | null; expires_at: Date };
type Binding = { installation_id: string; project_id: string; environment: string; fcm_token: string; platform: string; canvas_user_id: number; device_id: number; session_id: string; expires_at: Date };

/** SQL-shaped fake keeps these tests at the HTTP boundary while asserting persisted effects. */
class FakePool {
  sessions = new Map<string, Session>();
  bindings: Binding[] = [];
  statements: Array<{ sql: string; values?: unknown[] }> = [];
  revokeAtWrite = false;

  async query(sql: string, values: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    this.statements.push({ sql, values });
    if (sql.includes('FROM sessions s') && sql.includes('JOIN dispositivos')) {
      const session = this.sessions.get(String(values[0]));
      return { rows: session ? [{ ...session, device_authorized: session.device_id !== null }] : [], rowCount: session ? 1 : 0 };
    }
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.includes('pg_advisory_xact_lock')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('FOR UPDATE OF s')) {
      const session = this.sessions.get(String(values[0]));
      if (this.revokeAtWrite && session) this.sessions.set(session.id, { ...session, device_id: null });
      const current = this.sessions.get(String(values[0]));
      return { rows: current ? [current] : [], rowCount: current ? 1 : 0 };
    }
    if (sql.includes('FROM dispositivos') && sql.includes('FOR UPDATE')) {
      const active = [...this.sessions.values()].some((session) => session.device_id === Number(values[0]));
      return { rows: active ? [{ id: Number(values[0]) }] : [], rowCount: active ? 1 : 0 };
    }
    if (sql.includes('SELECT installation_id') && sql.includes('fcm_token')) {
      const row = this.bindings.find((binding) => binding.project_id === values[0] && binding.fcm_token === values[1]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('FROM push_installations') && sql.includes('installation_id = $2') && !sql.includes('fcm_token')) {
      const row = this.bindings.find((binding) => binding.project_id === values[0] && binding.installation_id === values[1]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('DELETE FROM push_installations') && sql.includes('session_id = $4')) {
      const [installationId, project, environment, sessionId] = values as string[];
      const before = this.bindings.length;
      this.bindings = this.bindings.filter((row) => !(row.installation_id === installationId && row.project_id === project && row.environment === environment && row.session_id === sessionId));
      return { rows: [], rowCount: before - this.bindings.length };
    }
    if (sql.includes('DELETE FROM push_installations')) {
      const [project, installationId, fcmToken, canvasUserId] = values as [string, string, string, number];
      const before = this.bindings.length;
      this.bindings = this.bindings.filter((row) => !(row.project_id === project && row.canvas_user_id === canvasUserId && (row.installation_id === installationId || row.fcm_token === fcmToken)));
      return { rows: [], rowCount: before - this.bindings.length };
    }
    if (sql.includes('INSERT INTO push_installations')) {
      const [installation_id, project_id, environment, fcm_token, platform, canvas_user_id, device_id, session_id, expires_at] = values as [string, string, string, string, string, number, number, string, Date];
      this.bindings.push({ installation_id, project_id, environment, fcm_token, platform, canvas_user_id, device_id, session_id, expires_at });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM push_installations')) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 0 };
  }

  async connect(): Promise<{ query: FakePool['query']; release: () => void }> {
    return { query: this.query.bind(this), release: () => undefined };
  }
}

function installPayload(token = INSTALL_TOKEN_A, platform = 'android') {
  return { provider: 'fcm', token, platform };
}

async function createHarness(options: { configured?: boolean; environment?: string; pool?: FakePool } = {}) {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  const pool = options.pool ?? new FakePool();
  const now = Date.now();
  pool.sessions.set(TOKEN_A, { id: TOKEN_A, canvas_user_id: 41, device_id: 7, expires_at: new Date(now + 60_000) });
  pool.sessions.set(TOKEN_B, { id: TOKEN_B, canvas_user_id: 41, device_id: 7, expires_at: new Date(now + 60_000) });
  app.decorate('config', {
    FCM_PROJECT_ID: options.configured === false ? undefined : 'project-test',
    FCM_ENVIRONMENT:
      options.configured === false ? undefined : (options.environment ?? 'test'),
    // S12: 30 requests per minute per MFA session.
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
    const err = error as { httpStatus?: number; code?: string; message?: string };
    return reply.code(err.httpStatus ?? 500).send({ code: err.code ?? 'internal', message: err.message });
  });
  await registerPushInstallationRoutes(app);
  const request = (
    method: 'PUT' | 'DELETE', id = ID, token?: string, payload?: unknown,
  ): Promise<{ statusCode: number; body: { code?: string; message?: string } }> => app.inject({
    method,
    url: `/api/v1/push/installations/${id}`,
    headers: token ? { cookie: `${MFA_SESSION_COOKIE_NAME}=${token}` } : {},
    ...(payload === undefined ? {} : { payload }),
  } as never).then((response) => ({
    statusCode: response.statusCode,
    body: (response.payload ? response.json() : {}) as { code?: string; message?: string },
  }));
  return { app, pool, request };
}

describe('push installation HTTP routes', () => {
  it('requires a well-formed MFA cookie; rejects unknown and expired sessions', async () => {
    const { app, pool, request } = await createHarness();
    try {
      expect((await request('PUT')).statusCode).toBe(401);
      expect((await request('PUT', ID, 'malformed')).statusCode).toBe(401);
      expect((await request('PUT', ID, 'missing_session_token')).statusCode).toBe(401);
      pool.sessions.set(TOKEN_A, { ...pool.sessions.get(TOKEN_A)!, expires_at: new Date(0) });
      expect((await request('PUT', ID, TOKEN_A)).statusCode).toBe(401);
      expect(pool.bindings).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('fails closed for legacy sessions without a bound device', async () => {
    const { app, pool, request } = await createHarness();
    try {
      pool.sessions.set(TOKEN_A, { ...pool.sessions.get(TOKEN_A)!, device_id: null });
      expect((await request('PUT', ID, TOKEN_A, installPayload())).statusCode).toBe(403);
      expect(pool.bindings).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('validates the opaque installation identifier, FCM provider, token and platform', async () => {
    const { app, pool, request } = await createHarness();
    try {
      expect((await request('PUT', 'bad', TOKEN_A, installPayload())).statusCode).toBe(400);
      expect((await request('PUT', ID, TOKEN_A, { ...installPayload(), provider: 'other' })).statusCode).toBe(400);
      expect((await request('PUT', ID, TOKEN_A, installPayload(''))).statusCode).toBe(400);
      expect((await request('PUT', ID, TOKEN_A, installPayload(INSTALL_TOKEN_A, 'web'))).statusCode).toBe(400);
      expect((await request('DELETE', 'bad', TOKEN_A)).statusCode).toBe(400);
      expect(pool.bindings).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('persists a binding, makes repeated PUT idempotent, and atomically rotates its token', async () => {
    const { app, pool, request } = await createHarness();
    try {
      expect((await request('PUT', ID, TOKEN_A, installPayload())).statusCode).toBe(204);
      expect((await request('PUT', ID, TOKEN_A, installPayload())).statusCode).toBe(204);
      expect(pool.bindings).toHaveLength(1);
      expect((await request('PUT', ID, TOKEN_A, installPayload(INSTALL_TOKEN_B, 'ios'))).statusCode).toBe(204);
      expect(pool.bindings).toHaveLength(1);
      expect(pool.bindings[0]).toMatchObject({ installation_id: ID, fcm_token: INSTALL_TOKEN_B, platform: 'ios', session_id: TOKEN_A });
    } finally {
      await app.close();
    }
  });

  it('replaces a binding on session change and a late DELETE from the old session leaves it intact', async () => {
    const { app, pool, request } = await createHarness();
    try {
      expect((await request('PUT', ID, TOKEN_A, installPayload())).statusCode).toBe(204);
      expect((await request('PUT', ID, TOKEN_B, installPayload(INSTALL_TOKEN_B))).statusCode).toBe(204);
      expect((await request('DELETE', ID, TOKEN_A)).statusCode).toBe(204);
      expect(pool.bindings).toHaveLength(1);
      expect(pool.bindings[0]).toMatchObject({ fcm_token: INSTALL_TOKEN_B, session_id: TOKEN_B });
      expect((await request('DELETE', ID, TOKEN_B)).statusCode).toBe(204);
      expect(pool.bindings).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('returns 204 for an already absent binding and disables calls without project configuration', async () => {
    const configured = await createHarness();
    const unconfigured = await createHarness({ configured: false });
    try {
      expect((await configured.request('DELETE', ID, TOKEN_A)).statusCode).toBe(204);
      expect((await unconfigured.request('PUT', ID, TOKEN_A, installPayload())).statusCode).toBe(503);
      expect((await unconfigured.request('DELETE', ID, TOKEN_A)).statusCode).toBe(503);
    } finally {
      await configured.app.close();
      await unconfigured.app.close();
    }
  });

  it('allows same-student reinstall but rejects another student without mutating the token owner', async () => {
    const { app, pool, request } = await createHarness();
    try {
      expect((await request('PUT', ID, TOKEN_A, installPayload())).statusCode).toBe(204);
      expect((await request('PUT', ID, TOKEN_A, installPayload())).statusCode).toBe(204);
      expect(pool.bindings).toHaveLength(1);
      expect((await request('PUT', ID_OTHER, TOKEN_B, installPayload())).statusCode).toBe(204);
      expect(pool.bindings).toHaveLength(1);
      expect(pool.bindings[0]).toMatchObject({ installation_id: ID_OTHER, canvas_user_id: 41 });

      const qa = await createHarness({ environment: 'qa', pool });
      try {
        qa.pool.sessions.set(TOKEN_B, { ...qa.pool.sessions.get(TOKEN_B)!, canvas_user_id: 99 });
        const ownerBefore = { ...pool.bindings[0]! };
        const conflict = await qa.request('PUT', ID, TOKEN_B, installPayload());
        expect(conflict.statusCode).toBe(409);
        expect(pool.bindings).toEqual([ownerBefore]);
      } finally {
        await qa.app.close();
      }
    } finally {
      await app.close();
    }
  });

  it('maps a concurrent unique violation to a domain conflict instead of a generic failure', async () => {
    const { app, pool, request } = await createHarness();
    try {
      expect((await request('PUT', ID, TOKEN_A, installPayload())).statusCode).toBe(204);
      const original = pool.query.bind(pool);
      pool.query = (async (sql: string, values?: unknown[]) => {
        if (sql.includes('INSERT INTO push_installations')) {
          const error = Object.assign(new Error('duplicate key value violates unique constraint "push_installations_pkey"'), { code: '23505' });
          throw error;
        }
        return original(sql, values);
      }) as typeof pool.query;
      const conflict = await request('PUT', ID_OTHER, TOKEN_A, installPayload());
      expect(conflict.statusCode).toBe(409);
      expect(conflict.body.code).toBe('conflict');
      // The fake pool does not model transactional rollback, so only the domain
      // mapping is asserted here: the unique violation must never reach the client
      // as a generic failure.
    } finally {
      await app.close();
    }
  });

  it('rejects another student presenting this installation id with a different token', async () => {
    const { app, pool, request } = await createHarness();
    try {
      expect((await request('PUT', ID, TOKEN_A, installPayload())).statusCode).toBe(204);
      const ownerBefore = { ...pool.bindings[0]! };

      const other = await createHarness({ environment: 'qa', pool });
      try {
        other.pool.sessions.set(TOKEN_B, { ...other.pool.sessions.get(TOKEN_B)!, canvas_user_id: 99 });
        const conflict = await other.request('PUT', ID, TOKEN_B, installPayload(INSTALL_TOKEN_B));
        expect(conflict.statusCode).toBe(409);
        // The other student's link must be untouched, not deleted by the failed attempt.
        expect(pool.bindings).toEqual([ownerBefore]);
      } finally {
        await other.app.close();
      }
    } finally {
      await app.close();
    }
  });

  it('serializes concurrent PUTs and rechecks device authorization within the persistence transaction', async () => {
    const { app, pool, request } = await createHarness();
    try {
      const responses = await Promise.all([
        request('PUT', ID, TOKEN_A, installPayload(INSTALL_TOKEN_A)),
        request('PUT', ID, TOKEN_A, installPayload(INSTALL_TOKEN_B)),
      ]);
      expect(responses.map((response) => response.statusCode)).toEqual([204, 204]);
      expect(pool.bindings).toHaveLength(1);
      expect(pool.statements.some((entry) => entry.sql.includes('pg_advisory_xact_lock'))).toBe(true);

      pool.bindings = [];
      pool.revokeAtWrite = true;
      const denied = await request('PUT', ID, TOKEN_A, installPayload());
      expect(denied.statusCode).toBe(403);
      expect(pool.bindings).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('uses the cookie token (sessions.id is the opaque token) for each authorization lookup', async () => {
    const { app, pool, request } = await createHarness();
    try {
      expect((await request('PUT', ID, TOKEN_A, installPayload())).statusCode).toBe(204);
      const sessionQueries = pool.statements.filter((entry) => entry.sql.includes('SELECT s.id') && entry.sql.includes('WHERE s.id = $1'));
      expect(sessionQueries.length).toBeGreaterThan(0);
      expect(sessionQueries.every((entry) => entry.values?.[0] === TOKEN_A)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('redacts dummy MFA cookie and FCM token fields from logger output', async () => {
    let output = '';
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        output += String(chunk);
        callback();
      },
    });
    const logger = createLogger({ NODE_ENV: 'test', LOG_LEVEL: 'info' } as Config, destination);
    try {
      logger.info({ req: { headers: { cookie: `${MFA_SESSION_COOKIE_NAME}=${TOKEN_A}` } }, body: { token: INSTALL_TOKEN_A, fcm_token: INSTALL_TOKEN_B, session_id: TOKEN_B, sessionId: TOKEN_A } }, 'dummy redaction check');
      await new Promise<void>((resolve) => logger.flush(() => resolve()));
      expect(output).not.toContain(TOKEN_A);
      expect(output).not.toContain(INSTALL_TOKEN_A);
      expect(output).not.toContain(INSTALL_TOKEN_B);
      expect(output).not.toContain(TOKEN_B);
    } finally {
      logger.flush();
      destination.destroy();
    }
  });
});
