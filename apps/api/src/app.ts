/**
 * Build a Fastify instance for the backoffice admin API.
 *
 * Wires:
 *   - helmet + cors + global rate limit
 *   - zod-validated config (via config.ts)
 *   - pino logger (via lib/logger.ts)
 *   - pg + redis plugins
 *   - prom-client metrics plugin
 *   - centralized error handler (lib/errors.ts)
 *   - health routes (/healthz, /readyz, /metrics)
 *
 * Domain routes (auth, marbetes, dispositivos, audit) are added by
 * subsequent WUs (WU3–WU6). Not registering them here keeps WU0 lean.
 */
import Fastify from 'fastify';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import cookie from '@fastify/cookie';
import pg from 'pg';

import { loadConfig, type Config } from './config';
import { createLogger } from './lib/logger';
import { httpErrorHandler } from './lib/errors';
import pgPlugin from './plugins/pg';
import redisPlugin from './plugins/redis';
import metricsPlugin from './plugins/metrics';
import sessionPlugin from './plugins/session';
import swaggerPlugin from './plugins/swagger';
import { registerHealthRoutes } from './routes/health';
import { registerMarbetesRoutes } from './routes/marbetes';
import { registerDispositivosRoutes } from './routes/dispositivos';
import { registerDeviceEnrollmentRoutes } from './routes/device-enrollments';
import { registerAuditRoutes } from './routes/audit';
import { registerAuthRoutes } from './routes/auth';
import { registerStudentsRoutes } from './routes/students';
import { registerMatriculasRoutes } from './routes/matriculas';
import { registerAccessDecisionsRoutes } from './routes/access-decisions';
import { registerInternalAuthRoutes } from './routes/internal-auth';
import { registerMfaRoutes } from './routes/mfa';
import { registerPushInstallationRoutes } from './routes/push-installations';
import { registerPushNoticeRoutes } from './routes/push-notices';
import { registerPushNoticesAdminRoutes } from './routes/push-notices-admin';
import { registerMfaTokenRoutes } from './routes/mfa-tokens';
import { registerMfaGetSubjectRoutes } from './routes/mfa-get-subject';
import {
  registerDeviceRequestAdminRoutes,
  registerMfaDeviceRequestRoutes,
} from './routes/mfa-device-requests';
import authDepsPlugin from './plugins/auth-deps';
import { PgPushInstallationsRepo } from './repositories/pg-push-installations';
import { PgPushOccurrencesRepo } from './repositories/pg-push-occurrences';
import { PgPushDeliveriesRepo } from './repositories/pg-push-deliveries';
import { PortalPushSource } from './services/portal-push-source';
import { PushSchedulerService } from './services/push-scheduler-service';
import { createPushDispatchService } from './services/push-dispatch-service';
import { isCancellationNotice } from './lib/push-notice-types';
import type { PushNotice, PushRecipient } from './services/push-notice-sink';

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
  }
}

// Hoist the BIGINT-to-number parser to module load. The pg plugin also sets
// it inside its plugin function, but tests build their own Pool instances
// before buildApp() runs, so we need the parser registered up-front so those
// standalone pools also return numeric ids (matching the DTO contract).
pg.types.setTypeParser(20, (val) => (val === null ? null : parseInt(val, 10)));

export async function buildApp(overrides?: {
  config?: NodeJS.ProcessEnv;
}): Promise<FastifyInstance> {
  const config = loadConfig(overrides?.config);
  const logger = createLogger(config);

  // loggerInstance widens the type to pino's Logger which is compatible
  // at runtime but differs at the type level; cast through unknown to the
  // base logger shape Fastify expects.
  const app = Fastify({
    loggerInstance: logger as unknown as FastifyBaseLogger,
    trustProxy: true,
    genReqId: () => cryptoRandomUuid(),
  });

  app.decorate('config', config);

  // Security & infra
  await app.register(helmet, { contentSecurityPolicy: false });
  const corsOrigin = app.config.ALLOWED_ORIGIN ?? false;
  await app.register(cors, { origin: corsOrigin, credentials: true });
  await app.register(rateLimit, {
    max: 600,
    timeWindow: '1 minute',
    allowList: ['127.0.0.1'],
  });

  // Domain plugins
  await app.register(metricsPlugin);
  // OpenAPI doc + Swagger UI. Must register BEFORE the route
  // plugins so each route's `schema` is captured by the swagger
  // registry at registration time. The plugin installs no-op
  // validator / serializer compilers so the Zod instances in
  // the route `schema` options are ignored by the request
  // pipeline (the route handlers keep their imperative
  // `ZodSchema.parse()` calls for the documented
  // `validation_error` envelope).
  await app.register(swaggerPlugin);
  await app.register(pgPlugin);
  await app.register(redisPlugin);
  await app.register(cookie, { secret: app.config.SESSION_SECRET });
  // OtpClient (username + pre-issued OTP login). Must register
  // AFTER config and BEFORE any route that calls AuthService, since
  // the auth route resolves `app.otpClient` from the decorator. The
  // BackOffice no longer ships an SMTP mailer at boot: OTPs are
  // issued out-of-band by the broader quorum ecosystem and only
  // verified inside the API.
  await app.register(authDepsPlugin);

  // Session hydration (depends on pg + cookie; runs an onRequest hook
  // that must fire before any domain route reaches its handler).
  await app.register(sessionPlugin);

  // Centralized error handler
  app.setErrorHandler(httpErrorHandler);

  // Health & metrics
  await registerHealthRoutes(app as unknown as FastifyInstance);
  await registerMarbetesRoutes(app as unknown as FastifyInstance);
  await registerDispositivosRoutes(app as unknown as FastifyInstance);
  await registerDeviceEnrollmentRoutes(app as unknown as FastifyInstance);
  await registerAuditRoutes(app as unknown as FastifyInstance);
  await registerAuthRoutes(app as unknown as FastifyInstance);
  await registerStudentsRoutes(app as unknown as FastifyInstance);
  await registerMatriculasRoutes(app as unknown as FastifyInstance);
  // B3.2 / Machine-to-machine access-decision endpoint. Registered
  // alongside the other routes; the route module registers the
  // captureRawBodyPlugin it needs internally and wires its own
  // `requireServiceAuth` preHandler from BACKOFFICE_SERVICE_TOKENS +
  // BACKOFFICE_SERVICE_HMAC_SKEW_SECONDS, failing closed when the
  // registry is empty.
  await registerAccessDecisionsRoutes(app as unknown as FastifyInstance);
  // S2S identity verification for Quorum QR. The route relies on the
  // global raw-body capture plugin registered by
  // registerAccessDecisionsRoutes above and wires its own HMAC preHandler.
  await registerInternalAuthRoutes(app as unknown as FastifyInstance);
  // M1 / MFA authentication endpoint. The MFA flow is itself
  // the auth (marbete code + device serial + OTP), so the route
  // has no preHandler; the route module wires the
  // `__Host-mfa_sid` cookie and the fail-closed MfaAuthenticateService
  // (denial taxonomy in `packages/shared/src/dto/access-decision.ts`).
  await registerMfaRoutes(app as unknown as FastifyInstance);
  await registerPushInstallationRoutes(app as unknown as FastifyInstance);
  await registerPushNoticeRoutes(app as unknown as FastifyInstance);
  await registerPushNoticesAdminRoutes(app as unknown as FastifyInstance);
  // M3 / MFA SSO redirect endpoints:
  //   - POST /api/v1/mfa/redirect-token (student-session cookie)
  //   - POST /api/v1/mfa/consume (HMAC service-auth, BACKOFFICE_SERVICE_TOKENS)
  // The route module registers the captureRawBodyPlugin it needs
  // internally and wires its own `requireServiceAuth` preHandler
  // for the consume endpoint, failing closed when the registry
  // is empty. The allowlist is MFA_ALLOWED_REDIRECT_ORIGINS; the
  // service fails closed (every origin rejected) when the env
  // is empty.
  await registerMfaTokenRoutes(app as unknown as FastifyInstance);
  // S2S identity resolution: POST /api/v1/mfa/get-subject
  // (marbete + device serial → canvas_user_id + matrícula). HMAC
  // service-auth via BACKOFFICE_SERVICE_TOKENS, same plane as
  // /api/v1/mfa/consume and /api/v1/access-decisions. Registered
  // AFTER registerAccessDecisionsRoutes so the globally-registered
  // captureRawBodyPlugin is in place for the HMAC preHandler.
  await registerMfaGetSubjectRoutes(app as unknown as FastifyInstance);
  // MFA device requests:
  //   - POST /api/v1/mfa/device-requests (student-facing; the marbete
  //     code is the proof, no HMAC on this surface)
  //   - GET  /api/v1/mfa/device-requests/:request_id (student-facing;
  //     bound to the device serial)
  //   - GET  /api/v1/mfa/device-requests (operator queue; session +
  //     auditor role)
  //   - POST /api/v1/mfa/device-requests/:request_id/decision (operator
  //     decision; session + admin role + operator OTP)
  await registerMfaDeviceRequestRoutes(app as unknown as FastifyInstance);
  await registerDeviceRequestAdminRoutes(app as unknown as FastifyInstance);

  const pushSource = new PortalPushSource({
    baseUrl: config.CANVAS_PORTAL_API_URL,
    serviceToken: config.CANVAS_PORTAL_API_TOKEN,
  });
  const pushOccurrences = new PgPushOccurrencesRepo(app.pg);
  const pushInstallations = new PgPushInstallationsRepo(app.pg as never);
  const pushSink = createPushDispatchService({
    deliveries: new PgPushDeliveriesRepo(app.pg as never),
    concurrency: config.PUSH_SENDER_CONCURRENCY,
    revalidate: async (notice: PushNotice, recipient: PushRecipient): Promise<boolean> => {
      const expectedOccurrenceStatus = isCancellationNotice(notice.noticeType) ? 'cancelled' : 'confirmed';
      const current = await app.pg.query<{ valid: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM push_occurrences o
           JOIN push_installations p ON p.installation_id=$1 AND p.canvas_user_id=$2 AND p.fcm_token=$3
           JOIN sessions s ON s.id=p.session_id AND s.id=$4 AND s.device_id=p.device_id AND s.expires_at > now() AND s.kind='student'
           JOIN dispositivos d ON d.id=p.device_id AND d.id=s.device_id AND d.status='active' AND d.revoked_at IS NULL
          WHERE o.occurrence_id=$5 AND o.course_id=$6 AND o.version=$7
            AND o.status=$8
            AND p.expires_at > now()
         ) AS valid`,
        [recipient.installationId, recipient.canvasUserId, recipient.fcmToken, recipient.sessionId,
          notice.occurrenceId, notice.courseId, notice.version, expectedOccurrenceStatus],
      );
      if (!current.rows[0]?.valid) return false;
      const audience = await pushSource.getAudiences(notice.courseId, notice.occurrenceId);
      return !audience.unresolved_restriction && audience.restriction !== 'unresolved' &&
        audience.eligible.some((member) => member.canvas_user_id === recipient.canvasUserId && member.enrollment_state === 'active');
    },
  });
  const pushScheduler = new PushSchedulerService(pushSource, pushOccurrences, pushInstallations, pushSink, {
    intervalMs: config.PUSH_SCHEDULER_POLL_INTERVAL_SECONDS * 1000,
    lookAheadMs: config.PUSH_SCHEDULER_LOOKAHEAD_DAYS * 86_400_000,
    reconcilePastMs: config.PUSH_SCHEDULER_RECONCILE_PAST_DAYS * 86_400_000,
    reconcileFutureMs: config.PUSH_SCHEDULER_RECONCILE_FUTURE_DAYS * 86_400_000,
    environment: config.FCM_ENVIRONMENT ?? '',
    projectId: config.FCM_PROJECT_ID ?? '',
  });
  app.addHook('onReady', async () => {
    if (config.PUSH_SCHEDULER_ENABLED && config.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'test' && config.FCM_PROJECT_ID && config.FCM_ENVIRONMENT) {
      pushScheduler.start(() => app.log.error('push_scheduler_run_failed'));
    }
  });
  app.addHook('onClose', async () => {
    await pushScheduler.stop();
  });

  return app;
}

function cryptoRandomUuid(): string {
  // Use Node 22's globalThis.crypto.randomUUID if available, else fallback.
  const c = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}
