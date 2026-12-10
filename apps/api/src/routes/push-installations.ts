/**
 * Push installation registration surface (contract S14/S15).
 *
 *   PUT    /api/v1/push/installations/{installation_id}   → 204
 *   DELETE /api/v1/push/installations/{installation_id}   → 204
 *
 * Both require the MFA session cookie (`__Host-mfa_sid`) and an authorized
 * device on that session. The session proves WHO, the device proves WHICH
 * student; neither comes from the body (a client must not be able to claim an
 * installation on behalf of another student).
 *
 * Errors:
 *   400 `validation_error` — invalid installation id, provider, token or
 *       platform. The message is user-facing Spanish.
 *   401 `unauthorized`     — missing, invalid or expired session.
 *   403 `forbidden`        — session recognized, device not authorized.
 *   429 `rate_limited`     — 30 requests per minute per session, + `Retry-After`.
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MFA_SESSION_COOKIE_NAME } from '@quorum-backoffice/shared';
import { AppError } from '../lib/errors';
import { hitRateLimit, type RedisLike } from '../lib/rate-limit';
import { isValidSessionToken } from '../lib/session-token';
import { PgPushInstallationsRepo } from '../repositories/pg-push-installations';
import { PushInstallationsService } from '../services/push-installations-service';

const InstallationId = /^[A-Za-z0-9_-]{32}$/;

const InstallationIdParams = z.object({ installation_id: z.string().regex(InstallationId) });

const PutBody = z
  .object({
    provider: z.literal('fcm'),
    token: z.string().trim().min(1, 'El token FCM es obligatorio.').max(4096, 'El token FCM no es válido.'),
    platform: z.enum(['android', 'ios']),
  })
  .strict();

/**
 * The rate-limit key never carries the raw session token: the cookie is a
 * credential and Redis keys are visible to `KEYS`/`MONITOR` and to slow-log
 * lines. Hashing it keeps the budget per session without exposing the secret.
 */
function sessionRateLimitKey(sessionId: string): string {
  return `push_installation:session:${createHash('sha256').update(sessionId).digest('hex')}`;
}

export async function registerPushInstallationRoutes(app: FastifyInstance): Promise<void> {
  const service = new PushInstallationsService(
    new PgPushInstallationsRepo(app.pg as unknown as import('pg').Pool),
    app.config.FCM_PROJECT_ID,
    app.config.FCM_ENVIRONMENT,
  );

  const chargeSessionBudget = async (sessionId: string): Promise<void> => {
    const redis = app.redis as unknown as RedisLike;
    const decision = await hitRateLimit(
      redis,
      sessionRateLimitKey(sessionId),
      app.config.PUSH_INSTALLATION_RATE_LIMIT_MAX,
      app.config.PUSH_INSTALLATION_RATE_LIMIT_WINDOW_SECONDS,
    );
    if (decision.ok) return;
    const retryAfter = Math.max(1, Math.ceil(decision.retryAfterSeconds));
    app.log.warn({ retry_after_seconds: retryAfter }, 'push_installation_rate_limited');
    throw new AppError(
      'rate_limited',
      'Demasiados intentos. Intenta de nuevo en unos segundos.',
      429,
      { retry_after_seconds: retryAfter },
    );
  };

  const authenticatedSessionId = async (req: FastifyRequest): Promise<string> => {
    const token = req.cookies[MFA_SESSION_COOKIE_NAME];
    if (!token || !isValidSessionToken(token)) {
      throw new AppError('unauthorized', 'La sesión no es válida o caducó.', 401);
    }
    // `sessions.id` is the opaque cookie token itself (migration 0005).
    await service.authorize(token);
    return token;
  };

  const requireInstallationId = (params: unknown): string => {
    const parsed = InstallationIdParams.safeParse(params);
    if (!parsed.success) {
      throw new AppError(
        'validation_error',
        'El installation_id debe tener 32 caracteres Base64 URL-safe.',
        400,
        {
          details: parsed.error.issues.map((issue) => ({
            field: 'installation_id',
            error: issue.code,
            path: issue.path,
            message: issue.message,
          })),
        },
      );
    }
    return parsed.data.installation_id;
  };

  app.put('/api/v1/push/installations/:installation_id', async (req, reply) => {
    const sessionId = await authenticatedSessionId(req);
    await chargeSessionBudget(sessionId);
    const installationId = requireInstallationId(req.params);

    const body = PutBody.safeParse(req.body);
    if (!body.success) {
      throw new AppError('validation_error', 'El token FCM no es válido.', 400, {
        details: body.error.issues.map((issue) => ({
          field: issue.path.join('.'),
          error: issue.code,
          path: issue.path,
          message: issue.message,
        })),
      });
    }

    await service.put({
      installationId,
      token: body.data.token,
      platform: body.data.platform,
      sessionId,
    });
    return reply.code(204).send();
  });

  app.delete('/api/v1/push/installations/:installation_id', async (req, reply) => {
    const sessionId = await authenticatedSessionId(req);
    await chargeSessionBudget(sessionId);
    const installationId = requireInstallationId(req.params);

    await service.delete(installationId, sessionId);
    return reply.code(204).send();
  });
}
