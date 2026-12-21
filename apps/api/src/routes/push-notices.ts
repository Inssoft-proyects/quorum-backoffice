/**
 * Immediate push notice dispatch (odd/tasks/avisos-push-bearer.md).
 *
 *   POST /api/v1/push/notices   → 200 | 400 | 401 | 403 | 404 | 502 | 503
 *
 * Two credential alternatives coexist:
 *   - `Authorization: Bearer <TOKEN_BEARER_PUSH>` — trusted caller; the body
 *     names exactly one recipient, an `installation_id` or a raw `fcm_token`
 *     (the token path needs no row or session, which covers unsigned users).
 *   - MFA session cookie `__Host-mfa_sid` — signed user; the session determines
 *     the recipient and the body may not name another installation or token.
 *
 * When an `Authorization` header is present only the bearer path applies, so a
 * wrong bearer is 401 even with a valid cookie. An absent `TOKEN_BEARER_PUSH`
 * rejects every bearer request (fail closed). Neither credential nor the FCM
 * token is ever logged.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { MFA_SESSION_COOKIE_NAME } from '@quorum-backoffice/shared';
import { AppError } from '../lib/errors';
import { FcmClient } from '../lib/fcm-client';
import { isValidSessionToken } from '../lib/session-token';
import { ErrorEnvelope } from '../plugins/swagger';
import { PgPushInstallationsRepo } from '../repositories/pg-push-installations';
import { PushInstallationsService } from '../services/push-installations-service';
import { PushNoticeService, type PushNoticeLogger, type PushNoticeTarget } from '../services/push-notice-service';

const InstallationId = /^[A-Za-z0-9_-]{32}$/;
const DataKey = /^[a-z0-9_]{1,40}$/;
const RESERVED_DATA_KEYS = new Set(['schema', 'type', 'valid_until']);
const MAX_DATA_ENTRIES = 10;

const NoticeBody = z
  .object({
    title: z.string().trim().min(1, 'El título es obligatorio.').max(200, 'El título no es válido.'),
    body: z.string().trim().min(1, 'El mensaje es obligatorio.').max(500, 'El mensaje no es válido.'),
    data: z.record(z.string(), z.string().min(1).max(512)).optional(),
    installation_id: z
      .string()
      .regex(InstallationId, 'El installation_id debe tener 32 caracteres Base64 URL-safe.')
      .optional(),
    fcm_token: z.string().trim().min(1, 'El token FCM no es válido.').max(4096, 'El token FCM no es válido.').optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.data) return;
    const entries = Object.entries(value.data);
    if (entries.length > MAX_DATA_ENTRIES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['data'],
        message: `data admite como máximo ${MAX_DATA_ENTRIES} entradas.`,
      });
    }
    for (const [key] of entries) {
      if (!DataKey.test(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['data', key],
          message: 'Las claves de data deben ser minúsculas alfanuméricas con guion bajo.',
        });
      } else if (RESERVED_DATA_KEYS.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['data', key],
          message: `La clave ${key} está reservada.`,
        });
      }
    }
  });

type PushNoticeAuth = { kind: 'bearer' } | { kind: 'session'; sessionId: string };

/**
 * Documentation schemas for the OpenAPI surface (`/push/` Swagger UI and
 * `/docs`). Runtime validation stays on `NoticeBody` (which also carries the
 * `data` key rules); these mirror the same field bounds for the generated spec.
 */
const NoticeRequestSchema = z
  .object({
    title: z.string().min(1).max(200).describe('Título de la notificación (1–200 caracteres).'),
    body: z.string().min(1).max(500).describe('Texto de la notificación (1–500 caracteres).'),
    data: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Datos extra string→string (máximo 10 entradas; claves ^[a-z0-9_]{1,40}$; schema, type y valid_until están reservadas).',
      ),
    installation_id: z
      .string()
      .regex(InstallationId)
      .optional()
      .describe(
        'Solo bearer: destinatario por instalación registrada (32 caracteres Base64 URL-safe).',
      ),
    fcm_token: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe('Solo bearer: destinatario por token FCM directo (usuarios no firmados).'),
  })
  .strict();

const NoticeAcceptedSchema = z
  .object({
    status: z.enum(['sent', 'partial']),
    recipients: z.number().int(),
    sent: z.number().int(),
    failed: z.number().int(),
    invalidated: z.number().int(),
  })
  .describe('Aviso despachado; status partial cuando algún destinatario falló.');

export interface PushNoticeRouteDeps {
  fcm?: Pick<FcmClient, 'send'>;
  now?: () => Date;
  log?: PushNoticeLogger;
}

function constantTimeEquals(provided: string, expected: string): boolean {
  const left = createHash('sha256').update(provided, 'utf8').digest();
  const right = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(left, right);
}

function validationError(issues: Array<{ field: string; error: string; message: string }>): AppError {
  return new AppError('validation_error', 'El aviso push no es válido.', 400, { details: issues });
}

export async function registerPushNoticeRoutes(
  app: FastifyInstance,
  deps: PushNoticeRouteDeps = {},
): Promise<void> {
  const installations = new PgPushInstallationsRepo(app.pg as unknown as import('pg').Pool);
  const installationAuth = new PushInstallationsService(
    installations,
    app.config.FCM_PROJECT_ID,
    app.config.FCM_ENVIRONMENT,
  );
  const service = new PushNoticeService({
    installations,
    fcm: deps.fcm ?? new FcmClient(),
    ...(app.config.FCM_PROJECT_ID ? { projectId: app.config.FCM_PROJECT_ID } : {}),
    ...(app.config.FCM_ENVIRONMENT ? { environment: app.config.FCM_ENVIRONMENT } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    log: deps.log ?? (app.log as unknown as PushNoticeLogger),
  });

  const resolveAuth = async (req: FastifyRequest): Promise<PushNoticeAuth> => {
    const authorization = req.headers.authorization;
    if (authorization !== undefined) {
      const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
      const expected = app.config.TOKEN_BEARER_PUSH;
      if (!match) {
        throw new AppError('unauthorized', 'El token de servicio push no es válido.', 401);
      }
      if (!expected) {
        app.log.warn('push_notice_bearer_unconfigured');
        throw new AppError('unauthorized', 'El token de servicio push no es válido.', 401);
      }
      if (!constantTimeEquals(match[1]!, expected)) {
        throw new AppError('unauthorized', 'El token de servicio push no es válido.', 401);
      }
      return { kind: 'bearer' };
    }

    const sessionToken = req.cookies[MFA_SESSION_COOKIE_NAME];
    if (!sessionToken || !isValidSessionToken(sessionToken)) {
      throw new AppError('unauthorized', 'La sesión no es válida o caducó.', 401);
    }
    await installationAuth.authorize(sessionToken);
    return { kind: 'session', sessionId: sessionToken };
  };

  const zApp = app.withTypeProvider<ZodTypeProvider>();
  zApp.post(
    '/api/v1/push/notices',
    {
      schema: {
        tags: ['push'],
        summary: 'Envía un aviso push inmediato',
        description:
          'Despacha una notificación push (FCM) inmediata. Acepta dos credenciales alternativas: ' +
          'Authorization: Bearer <TOKEN_BEARER_PUSH> (caller de servicio; el body indica exactamente ' +
          'installation_id o fcm_token, cubriendo usuarios firmados y no firmados) o la cookie de ' +
          'sesión MFA __Host-mfa_sid (usuario firmado; el destinatario son sus instalaciones activas ' +
          'y no se admiten installation_id ni fcm_token en el body). Si hay cabecera Authorization ' +
          'solo aplica el bearer. No registra token, cookie ni FCM token en logs.',
        security: [{ pushBearer: [] }, { mfaCookie: [] }],
        body: NoticeRequestSchema,
        response: {
          200: NoticeAcceptedSchema,
          400: ErrorEnvelope,
          401: ErrorEnvelope,
          403: ErrorEnvelope,
          404: ErrorEnvelope,
          502: ErrorEnvelope,
          503: ErrorEnvelope,
        },
      },
    },
    async (req, reply) => {
      const auth = await resolveAuth(req);

      const parsed = NoticeBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw validationError(
          parsed.error.issues.map((issue) => ({
            field: issue.path.join('.'),
            error: issue.code,
            message: issue.message,
          })),
        );
      }

      const { title, body, data, installation_id: installationId, fcm_token: fcmToken } = parsed.data;
      let target: PushNoticeTarget;
      if (auth.kind === 'bearer') {
        if ((installationId === undefined) === (fcmToken === undefined)) {
          throw validationError([
            {
              field: 'installation_id',
              error: 'custom',
              message: 'Indica installation_id o fcm_token, pero no ambos.',
            },
          ]);
        }
        target =
          installationId !== undefined
            ? { kind: 'installation', installationId }
            : { kind: 'token', token: fcmToken! };
      } else {
        if (installationId !== undefined || fcmToken !== undefined) {
          throw validationError([
            {
              field: 'installation_id',
              error: 'custom',
              message: 'La sesión determina el destinatario; no envíes installation_id ni fcm_token.',
            },
          ]);
        }
        target = { kind: 'session', sessionId: auth.sessionId };
      }

      const outcome = await service.send({
        target,
        title,
        body,
        ...(data ? { data } : {}),
      });

      if (outcome.sent === 0) {
        throw new AppError('push_send_failed', 'No se pudo enviar el aviso push.', 502, outcome);
      }
      return reply.code(200).send({
        status: outcome.failed === 0 ? 'sent' : 'partial',
        ...outcome,
      });
    },
  );
}
