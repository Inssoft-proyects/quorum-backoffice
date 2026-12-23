import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { registerAuthRoutes } from '../../src/routes/auth';
import { registerMfaRoutes } from '../../src/routes/mfa';
import swaggerPlugin from '../../src/plugins/swagger';
import type { AuthService } from '../../src/services/auth-service';
import type { MfaAuthenticateService } from '../../src/services/mfa-authenticate-service';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate('config', {
    NODE_ENV: 'test',
    SESSION_TTL_SECONDS: 3600,
    MFA_SESSION_TTL_SECONDS: 90000,
    AUTH_COOKIE_NAME: 'sid',
    AUTH_COOKIE_SECURE: true,
  } as never);
  await app.register(swaggerPlugin);
  await app.register(cookie);

  const mfaService = {
    authenticate: jest.fn(async () => ({
      sessionToken: 'mfa-session-token-1234567890',
      canvasUserId: 42,
      studentName: 'Student',
      studentEmail: 'student@example.test',
      matricula: null,
      sessionId: 'mfa-session-token-1234567890',
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    })),
  } as unknown as MfaAuthenticateService;

  const authService = {
    loginWithOtp: jest.fn(async () => ({
      sessionToken: 'operator-session-token-1234567890',
      user: { username: 'operador', displayName: 'Operador', role: 'admin' },
    })),
  } as unknown as AuthService;

  await registerMfaRoutes(app, { service: mfaService });
  await registerAuthRoutes(app, { authService });
  return app;
}

describe('student MFA session TTL', () => {
  it('issues the student MFA cookie with MFA_SESSION_TTL_SECONDS', async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/mfa/authenticate',
      payload: { marbete_code: '12345678', serial_number: 'SN-001', otp: 'ABC123' },
    });

    expect(response.statusCode).toBe(201);
    expect(response.headers['set-cookie']).toContain('__Host-mfa_sid=');
    expect(response.headers['set-cookie']).toContain('Max-Age=90000');
    expect(response.headers['set-cookie']).not.toContain('Max-Age=3600');
    await app.close();
  });

  it('keeps the operator session on SESSION_TTL_SECONDS', async () => {
    const app = await buildApp();

    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'operador', otp: '123456' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['set-cookie']).toContain('sid=');
    expect(response.headers['set-cookie']).toContain('Max-Age=3600');
    expect(response.headers['set-cookie']).not.toContain('Max-Age=90000');
    await app.close();
  });
});
