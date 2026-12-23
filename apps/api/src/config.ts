import { z } from 'zod';

const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  API_PORT: z.coerce.number().int().positive().default(3100),
  API_HOST: z.string().default('127.0.0.1'),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),

  OTP_SERVICE_URL: z.string().url(),
  /** Shared HMAC secret used to sign every request to the OTP service. */
  OTP_SERVICE_TOKEN: z.string().min(8),
  /**
   * Service identity asserted on the `Authorization: HMAC <service-name> ...`
   * header sent to the quorum-otp service. Defaults to `quorum-backoffice`
   * so existing HMAC keys provisioned under that name continue to work
   * out-of-the-box; operators can override it when the BackOffice
   * instance is registered under a different service identity in
   * quorum-otp (e.g. multiple BackOffice replicas / environments).
   */
  OTP_SERVICE_NAME: z.string().min(1).max(64).default('quorum-backoffice'),

  CANVAS_PORTAL_API_URL: z.string().url(),
  CANVAS_PORTAL_API_TOKEN: z.string().min(8),

  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 chars'),
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  // Governs only the student MFA session (`__Host-mfa_sid`); operator sessions keep SESSION_TTL_SECONDS.
  MFA_SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(3600),

  // Firebase Cloud Messaging (push notifications for the student app).
  //
  // The project id identifies the Firebase project that issued the FCM
  // token; the environment distinguishes deployments (for example
  // "production" and "qa") that share one project. Both are resolved
  // server-side from the deployment, never from the client request.
  // When either value is absent the push surface fails closed: no
  // installation is registered and no notice is sent.
  FCM_PROJECT_ID: z.string().trim().min(1).optional(),
  FCM_ENVIRONMENT: z.string().trim().min(1).optional(),
  FCM_OAUTH_URL: z.string().url().default('https://oauth2.googleapis.com'),
  FCM_SEND_URL: z.string().url().default('https://fcm.googleapis.com'),
  PUSH_SCHEDULER_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  PUSH_SCHEDULER_POLL_INTERVAL_SECONDS: z.coerce.number().int().positive().default(60),
  PUSH_SCHEDULER_LOOKAHEAD_DAYS: z.coerce.number().int().positive().default(31),
  PUSH_SCHEDULER_RECONCILE_PAST_DAYS: z.coerce.number().int().nonnegative().default(1),
  PUSH_SCHEDULER_RECONCILE_FUTURE_DAYS: z.coerce.number().int().positive().default(31),
  // Maximum number of FCM sends in flight at the same time per notice.
  // The peak scenario is one or more concurrent classes of 12,500 students
  // each, so a small pool turns a single class into hundreds of sequential
  // rounds; with the measured ~40-60 ms per FCM call, 128 keeps one class
  // within a few seconds. FCM accepts multiplexed HTTP/2 connections, so
  // this is bounded by quota, not by the pool itself.
  PUSH_SENDER_CONCURRENCY: z.coerce.number().int().min(1).max(1024).default(128),

  AUTH_COOKIE_NAME: z.string().default('sid'),
  AUTH_COOKIE_SECURE: z.coerce.boolean().default(true),
  // Opt-in for the `x-test-actor` authentication bypass used by the
  // integration suites. It grants the `admin` role to whoever sends the
  // header, so it stays OFF unless a deployment explicitly enables it
  // (the plugin also keeps it off whenever NODE_ENV is not `test`-like,
  // i.e. never in production).
  AUTH_TEST_ACTOR_ENABLED: z.coerce.boolean().default(false),
  AUTH_LOGIN_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  AUTH_LOGIN_WINDOW_SECONDS: z.coerce.number().int().positive().default(900),

  // Login OTP tuning. The OTP itself is owned by the quorum-otp
  // service (HMAC-signed), so the BackOffice only exposes the
  // session/attempt knobs the API itself enforces.
  LOGIN_OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  LOGIN_OTP_REQUEST_WINDOW_SECONDS: z.coerce.number().int().positive().default(900),

  /**
   * 20-minute OTP grant window for destructive marbete operations.
   *
   * When an admin verifies a fresh single-use 6-digit OTP against
   * quorum-otp for a grant-eligible scope (today: `marbete.create`,
   * `marbete.update`, `marbete.delete`, `marbete.bulk_create`), the
   * BackOffice records a grant row that lets the actor skip the
   * per-op OTP verify for this many minutes. `marbete.reveal` is
   * intentionally NOT grant-eligible.
   *
   * Stored as minutes for readability; converted to milliseconds at
   * use site (see OtpGrantService). Operators set this per
   * environment — production may want a longer or shorter window
   * depending on operational risk tolerance.
   */
  OTP_GRANT_TTL_MINUTES: z.coerce.number().int().positive().default(20),

  ALLOWED_ORIGIN: z.string().url().optional(),

  BOOTSTRAP_ADMIN_EMAIL: z.string().email().optional(),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().min(8).optional(),

  // Service-auth (B3.1): inbound HMAC-authenticated callers
  // (e.g. the Canvas pipeline, the Jitsi join coordinator) are
  // registered here as `name:secret,name:secret`. The plugin
  // `requireServiceAuth()` parses this and rejects every call
  // when the parsed registry is empty, so an unset / empty
  // env var fails closed at the request boundary. We keep the
  // field optional in the schema so pre-existing test fixtures
  // (rbac.test.ts, dispositivos.test.ts, ...) that don't set it
  // continue to boot; production deployments MUST set it
  // before the `/api/v1/access/decision` route goes live (B3.2).
  BACKOFFICE_SERVICE_TOKENS: z.string().default(''),
  BACKOFFICE_SERVICE_HMAC_SKEW_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(60),

  // M3 / MFA SSO redirect: comma-separated allowlist of Canvas
  // origins (protocol + host + port) that the MFA web page may
  // redirect the student to. The MFA web page calls
  // POST /api/v1/mfa/redirect-token with the `next_url`; the
  // route parses the URL, extracts the origin, and compares it
  // against this allowlist using constant-time string compare.
  // The SAME allowlist is consulted on the consume path so a
  // token issued for an allowlisted origin cannot be replayed
  // against a different origin. Empty / missing → every
  // `next_url` is rejected with 403 mfa_redirect_origin_not_allowed
  // (fail-closed).
  MFA_ALLOWED_REDIRECT_ORIGINS: z.string().default(''),

  // MFA device requests (student-facing self-registration queue).
  //
  // Two independent budgets are charged per request, per the approved
  // contract (S12):
  //
  //   - one per DEVICE SERIAL (5 per minute) — the tight budget, so a
  //     single device cannot flood the administrator queue;
  //   - one per client IP (20 per minute) — wider, because a classroom
  //     behind one NAT address shares it.
  //
  // The read budget (60 per minute per IP) covers the polling of
  // `GET /api/v1/mfa/device-requests/{request_id}`.
  DEVICE_REQUEST_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(5),
  DEVICE_REQUEST_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),
  DEVICE_REQUEST_RATE_LIMIT_IP_MAX: z.coerce.number().int().positive().default(20),
  DEVICE_REQUEST_STATE_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),

  // Immediate push notices (`POST /api/v1/push/notices`, odd/tasks/avisos-push-bearer.md).
  // Shared bearer secret a trusted caller presents as `Authorization: Bearer`
  // to send a notice to an installation or a raw FCM token (signed or unsigned
  // users). Optional: when absent (or shorter than 16 chars) the bearer path
  // fails closed and only the MFA session cookie can dispatch. Never log it.
  TOKEN_BEARER_PUSH: z.string().trim().min(16, 'TOKEN_BEARER_PUSH must be at least 16 chars').optional(),

  // Push installation registration (`PUT/DELETE /api/v1/push/installations`).
  // One budget per MFA session (S12: 30 per minute).
  PUSH_INSTALLATION_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
  PUSH_INSTALLATION_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),

  // -------------------------------------------------------------------------
  // Device enrollment (registration plane, NOT the access plane)
  // -------------------------------------------------------------------------
  //
  // Optional dedicated secret for the per-window enrollment chain. When it is
  // absent the service derives a SEPARATE sub-key from SESSION_SECRET with a
  // fixed label, so the chain key is never the session key itself and no
  // existing deployment has to add an environment variable to boot. Setting it
  // explicitly is recommended for production.
  DEVICE_ENROLLMENT_CHAIN_SECRET: z.string().min(16).optional(),
  /** Default life of a registro when the operator does not choose one (D2). */
  DEVICE_ENROLLMENT_DEFAULT_TTL_MINUTES: z.coerce.number().int().min(5).max(480).default(30),
  /** Hard ceiling for a registro, mirrored by the DB CHECK on expires_at. */
  DEVICE_ENROLLMENT_MAX_TTL_MINUTES: z.coerce.number().int().min(5).max(480).default(480),
  /** Default quota of devices per registro (D3). */
  DEVICE_ENROLLMENT_DEFAULT_MAX_EQUIPOS: z.coerce.number().int().min(1).max(50).default(10),
  /**
   * Anti-abuse ceiling per IP for the two no-session redemptions. Deliberately
   * wide: the real budget is per registro (D3). A classroom behind one NAT
   * must never be throttled by this net.
   */
  DEVICE_ENROLLMENT_IP_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(500),
  DEVICE_ENROLLMENT_IP_RATE_LIMIT_WINDOW_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .default(300),
});

export type Config = z.infer<typeof ConfigSchema>;

let cached: Config | null = null;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (cached) return cached;
  const result = ConfigSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  cached = result.data;
  return cached;
}

export function resetConfigForTests(): void {
  cached = null;
}
