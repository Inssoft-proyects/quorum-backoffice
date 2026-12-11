/**
 * The `x-test-actor` shim is an AUTHENTICATION BYPASS: it authenticates
 * whoever sends the header as an `admin`. The integration suites rely on it,
 * so it must keep working there — and it must be unreachable from a
 * production deployment, where anyone on the internet could otherwise
 * authenticate as an administrator with a single header.
 *
 * These tests pin both halves of that rule.
 */
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import sessionPlugin from '../../src/plugins/session';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL_TEST'] ??
  'postgresql://websop:quorum_backoffice_dev@127.0.0.1:5432/quorum_backoffice_test';

interface Harness {
  app: FastifyInstance;
  pool: Pool;
}

async function build(nodeEnv: string, flag?: string): Promise<Harness> {
  const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 2 });
  const app = Fastify({ logger: false });
  app.decorate('config', {
    NODE_ENV: nodeEnv,
    AUTH_COOKIE_NAME: 'sid',
    AUTH_TEST_ACTOR_ENABLED: flag,
  } as never);
  app.decorate('pg', pool as never);
  await app.register(sessionPlugin);
  app.get('/api/v1/whoami', async (req) => ({
    role: req.session?.user?.role ?? null,
    source: req.session?.source ?? 'none',
  }));
  await app.ready();
  return { app, pool };
}

async function whoami(harness: Harness, headers: Record<string, string>): Promise<{
  status: number;
  body: { role: string | null; source: string };
}> {
  const response = await harness.app.inject({
    method: 'GET',
    url: '/api/v1/whoami',
    headers,
  });
  return {
    status: response.statusCode,
    body: response.json() as { role: string | null; source: string },
  };
}

describe('x-test-actor shim', () => {
  let harness: Harness;

  afterAll(async () => {
    await harness?.app.close();
    await harness?.pool.end();
  });

  it('authenticates the header as admin when the process is not production', async () => {
    harness = await build('test');
    const result = await whoami(harness, { 'x-test-actor': 'suite@example.test' });

    expect(result.status).toBe(200);
    expect(result.body.role).toBe('admin');
    expect(result.body.source).toBe('test-actor');
  });

  it('ignores the header in production', async () => {
    harness = await build('production');
    const result = await whoami(harness, { 'x-test-actor': 'attacker@example.invalid' });

    expect(result.status).toBe(200);
    expect(result.body.role).toBeNull();
    expect(result.body.source).toBe('none');
  });

  it('ignores the header in production even when the opt-in flag is set to a false value', async () => {
    harness = await build('production', 'false');
    const result = await whoami(harness, { 'x-test-actor': 'attacker@example.invalid' });

    expect(result.body.role).toBeNull();
    expect(result.body.source).toBe('none');
  });

  it('honours an explicit opt-in outside production', async () => {
    harness = await build('development', 'true');
    const result = await whoami(harness, { 'x-test-actor': 'suite@example.test' });

    expect(result.body.role).toBe('admin');
    expect(result.body.source).toBe('test-actor');
  });

  it('answers no session when the header is absent', async () => {
    harness = await build('test');
    const result = await whoami(harness, {});

    expect(result.body.role).toBeNull();
    expect(result.body.source).toBe('none');
  });
});
