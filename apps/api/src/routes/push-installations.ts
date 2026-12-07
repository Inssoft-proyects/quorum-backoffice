import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MFA_SESSION_COOKIE_NAME } from '@quorum-backoffice/shared';
import { AppError } from '../lib/errors';
import { isValidSessionToken } from '../lib/session-token';
import { PgPushInstallationsRepo } from '../repositories/pg-push-installations';
import { PushInstallationsService } from '../services/push-installations-service';

const InstallationId = /^[A-Za-z0-9_-]{32}$/;
const PutBody = z.object({
  provider: z.literal('fcm'),
  token: z.string().min(1).max(4096),
  platform: z.enum(['android', 'ios']),
}).strict();

export async function registerPushInstallationRoutes(app: FastifyInstance): Promise<void> {
  const service = new PushInstallationsService(
    new PgPushInstallationsRepo(app.pg as unknown as import('pg').Pool),
    app.config.FCM_PROJECT_ID,
    app.config.FCM_ENVIRONMENT,
  );

  const authenticatedSessionId = async (req: FastifyRequest): Promise<string> => {
    const token = req.cookies[MFA_SESSION_COOKIE_NAME];
    if (!token || !isValidSessionToken(token)) {
      throw AppError.unauthorized('no active MFA session');
    }
    // `sessions.id` is the opaque cookie token itself (migration 0005).
    await service.authorize(token);
    return token;
  };

  app.put('/api/v1/push/installations/:installation_id', async (req, reply) => {
    const sessionId = await authenticatedSessionId(req);
    const params = z.object({ installation_id: z.string().regex(InstallationId) }).safeParse(req.params);
    if (!params.success) throw AppError.badRequest('invalid installation_id');
    const body = PutBody.safeParse(req.body);
    if (!body.success) throw AppError.badRequest('invalid push installation payload');
    await service.put({
      installationId: params.data.installation_id,
      token: body.data.token,
      platform: body.data.platform,
      sessionId,
    });
    return reply.code(204).send();
  });

  app.delete('/api/v1/push/installations/:installation_id', async (req, reply) => {
    const sessionId = await authenticatedSessionId(req);
    const params = z.object({ installation_id: z.string().regex(InstallationId) }).safeParse(req.params);
    if (!params.success) throw AppError.badRequest('invalid installation_id');
    await service.delete(params.data.installation_id, sessionId);
    return reply.code(204).send();
  });
}
