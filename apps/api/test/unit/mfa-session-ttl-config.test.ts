import { loadConfig, resetConfigForTests } from '../../src/config';

const baseEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/test',
  REDIS_URL: 'redis://localhost:6379',
  OTP_SERVICE_URL: 'http://localhost:3000',
  OTP_SERVICE_TOKEN: 'test-token-123456',
  CANVAS_PORTAL_API_URL: 'http://localhost:3001',
  CANVAS_PORTAL_API_TOKEN: 'test-token-123456',
  SESSION_SECRET: 'a'.repeat(32),
};

describe('MFA_SESSION_TTL_SECONDS configuration', () => {
  beforeEach(() => resetConfigForTests());
  afterEach(() => resetConfigForTests());

  it('defaults to 3600 seconds when unset', () => {
    expect(loadConfig({ ...baseEnv }).MFA_SESSION_TTL_SECONDS).toBe(3600);
  });

  it('accepts 90000 seconds', () => {
    expect(
      loadConfig({ ...baseEnv, MFA_SESSION_TTL_SECONDS: '90000' }).MFA_SESSION_TTL_SECONDS,
    ).toBe(90000);
  });
});
