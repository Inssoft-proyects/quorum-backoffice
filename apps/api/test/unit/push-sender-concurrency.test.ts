import { loadConfig, resetConfigForTests } from '../../src/config';

const baseEnv: NodeJS.ProcessEnv = {
  DATABASE_URL: 'postgresql://postgres@127.0.0.1:5432/quorum',
  REDIS_URL: 'redis://127.0.0.1:6379',
  OTP_SERVICE_URL: 'http://127.0.0.1:5999',
  OTP_SERVICE_TOKEN: 'test-service-token',
  SESSION_SECRET: 'a'.repeat(32),
  CANVAS_PORTAL_API_URL: 'http://127.0.0.1:5998',
  CANVAS_PORTAL_API_TOKEN: 'test-canvas-token',
};

describe('push sender concurrency configuration', () => {
  afterEach(() => resetConfigForTests());

  it('defaults to the pool size the peak class of 12,500 students needs', () => {
    const config = loadConfig({ ...baseEnv });
    expect(config.PUSH_SENDER_CONCURRENCY).toBe(128);
  });

  it('lets a deployment lower or raise the pool explicitly', () => {
    resetConfigForTests();
    expect(loadConfig({ ...baseEnv, PUSH_SENDER_CONCURRENCY: '32' }).PUSH_SENDER_CONCURRENCY).toBe(32);
    resetConfigForTests();
    expect(loadConfig({ ...baseEnv, PUSH_SENDER_CONCURRENCY: '512' }).PUSH_SENDER_CONCURRENCY).toBe(512);
  });

  it('refuses a pool size that is not a sane positive integer', () => {
    expect(() => loadConfig({ ...baseEnv, PUSH_SENDER_CONCURRENCY: '0' })).toThrow();
    expect(() => loadConfig({ ...baseEnv, PUSH_SENDER_CONCURRENCY: '-8' })).toThrow();
    expect(() => loadConfig({ ...baseEnv, PUSH_SENDER_CONCURRENCY: 'many' })).toThrow();
    expect(() => loadConfig({ ...baseEnv, PUSH_SENDER_CONCURRENCY: '2048' })).toThrow();
  });
});
