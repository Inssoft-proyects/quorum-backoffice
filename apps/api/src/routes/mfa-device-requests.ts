/**
 * MFA device-request routes.
 *
 * Contract: `odd/tasks/mfa-device-requests-push.md` (S1–S12).
 *
 * Two surfaces live in this module:
 *
 *   1. STUDENT-FACING (`registerMfaDeviceRequestRoutes`)
 *
 *      POST /api/v1/mfa/device-requests
 *        Body: `{ marbete_code, serial_number, brand, model, os_version?,
 *        app_version? }`.
 *        201 → a new `pending` request was created.
 *        200 → an equivalent request already existed (idempotent), or the device
 *              is already authorized (`status: 'approved'`).
 *        400 → `validation_error` (body failed the Zod schema).
 *        401 → `deny.marbete_unknown`.
 *        403 → `deny.student_inactive`.
 *        409 → `deny.device_already_bound` / `deny.serial_in_use`.
 *        429 → `rate_limited` + `Retry-After`.
 *
 *      GET /api/v1/mfa/device-requests/{request_id}?serial_number=…
 *        200 → the state of the request (`expired` included).
 *        404 → `deny.request_unknown` (unknown request, or another serial's).
 *        429 → `rate_limited` + `Retry-After` (60 reads/min per IP).
 *
 *      Neither route has an auth preHandler: this is the backoffice ORIGIN
 *      surface and, exactly like `POST /api/v1/mfa/authenticate`, the request
 *      itself is the proof — the marbete code is the student's secret and the
 *      limiter is the abuse control. The HMAC plane stays reserved for the S2S
 *      endpoints.
 *
 *   2. ADMINISTRATOR-FACING (`registerDeviceRequestAdminRoutes`)
 *
 *      GET  /api/v1/mfa/device-requests
 *        The queue: session cookie + `auditor` role, filters and paging (S8).
 *      POST /api/v1/mfa/device-requests/{request_id}/approve
 *      POST /api/v1/mfa/device-requests/{request_id}/reject
 *        The decision: session cookie + the `dispositivo.solicitud.decidir`
 *        CAPABILITY (admin + prefectura) + the operator OTP (`X-OTP-Code`
 *        header or `otp_code` body field).
 *
 * The two surfaces are separated by the capability gate, so the student routes
 * keep working without a session while the queue and the decisions stay behind
 * the operator session.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  CreateDeviceRequestBody,
  DeviceRequestAdminListResponse,
  DeviceRequestApproveBody,
  DeviceRequestDecisionResponse,
  DeviceRequestOtpHeader,
  DeviceRequestRejectBody,
  DeviceRequestStateQuery,
  DeviceRequestStateResponse,
  ListDeviceRequestsFilter,
} from '@quorum-backoffice/shared';
import { AppError } from '../lib/errors';
import { deviceRequestErrorHandler } from '../lib/contract-error-handler';
import { hashMarbeteCode } from '../lib/marbete-code';
import { hitRateLimit, type RedisLike } from '../lib/rate-limit';
import {
  AppErrorEnvelope,
  DenyEnvelope,
  ErrorEnvelope,
  RateLimitEnvelope,
} from '../plugins/swagger';
import { requireCapability, requireRole } from '../plugins/rbac';
import {
  MfaDeviceRequestService,
  type DeviceRequestRateLimiterLike,
} from '../services/mfa-device-request-service';
import { DeviceRequestAdminService } from '../services/device-request-admin-service';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function metaFromRequest(req: FastifyRequest): {
  ip: string | null;
  userAgent: string | null;
  traceId: string | null;
} {
  return {
    ip: req.ip ?? null,
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    traceId: req.id ?? null,
  };
}

/**
 * Build the limiter the student-facing service charges its budgets against.
 * Every scope shares the Redis counter helper; the keys are namespaced by the
 * helper and each scope carries its own maximum.
 */
function buildRateLimiter(app: FastifyInstance): DeviceRequestRateLimiterLike {
  const windowSeconds = app.config.DEVICE_REQUEST_RATE_LIMIT_WINDOW_SECONDS;
  const redis = app.redis as unknown as RedisLike;
  return {
    hit: (key: string, max: number) => hitRateLimit(redis, key, max, windowSeconds),
  };
}

function getStudentService(app: FastifyInstance): MfaDeviceRequestService {
  return new MfaDeviceRequestService({
    pool: app.pg as unknown as import('pg').Pool,
    tx: app.pg.tx,
    log: app.log,
    rateLimiter: buildRateLimiter(app),
    rateLimitPolicy: {
      serialMax: app.config.DEVICE_REQUEST_RATE_LIMIT_MAX,
      ipMax: app.config.DEVICE_REQUEST_RATE_LIMIT_IP_MAX,
      stateIpMax: app.config.DEVICE_REQUEST_STATE_RATE_LIMIT_MAX,
    },
  });
}

/** The administrator service instance. */
function getAdminService(app: FastifyInstance): DeviceRequestAdminService {
  return new DeviceRequestAdminService({
    pool: app.pg as unknown as import('pg').Pool,
    tx: app.pg.tx,
    log: app.log,
    otp: app.otpClient,
  });
}

/**
 * The operator OTP is read from the `X-OTP-Code` header (the header used by
 * every other destructive surface) and falls back to the `otp_code` body field
 * for clients that cannot set headers.
 */
function otpFromRequest(req: FastifyRequest, bodyOtp: string | undefined): string | undefined {
  const header = req.headers['x-otp-code'];
  if (typeof header === 'string' && header.length > 0) return header;
  return bodyOtp;
}

/**
 * `429 rate_limited` carries `Retry-After` in seconds (S12). The error handler
 * cannot set headers, so the route decorates the rejection before rethrowing.
 */
function withRetryAfter(error: unknown, reply: FastifyReply): never {
  if (error instanceof AppError && error.code === 'rate_limited') {
    const details = error.details as { retry_after_seconds?: number } | undefined;
    const seconds = Math.max(1, Math.ceil(details?.retry_after_seconds ?? 60));
    reply.header('Retry-After', String(seconds));
  }
  throw error;
}

const RequestIdParams = z.object({ request_id: z.string().uuid('El request_id debe ser un UUID.') });

// ---------------------------------------------------------------------------
// Student-facing routes
// ---------------------------------------------------------------------------

export async function registerMfaDeviceRequestRoutes(app: FastifyInstance): Promise<void> {
  const zApp = app.withTypeProvider<ZodTypeProvider>();

  /**
   * `POST /api/v1/mfa/device-requests` — open (or resolve) a device
   * registration request.
   */
  zApp.post(
    '/api/v1/mfa/device-requests',
    {
      errorHandler: deviceRequestErrorHandler,
      schema: {
        body: CreateDeviceRequestBody,
        response: {
          200: DeviceRequestStateResponse,
          201: DeviceRequestStateResponse,
          400: ErrorEnvelope,
          401: DenyEnvelope,
          403: DenyEnvelope,
          409: AppErrorEnvelope,
          429: RateLimitEnvelope,
          500: AppErrorEnvelope,
        },
        tags: ['mfa'],
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const body = CreateDeviceRequestBody.parse(req.body);

      const svc = getStudentService(app);
      try {
        const result = await svc.create(
          {
            marbeteCode: body.marbete_code,
            serialNumber: body.serial_number,
            brand: body.brand,
            model: body.model,
            osVersion: body.os_version,
            appVersion: body.app_version,
            fcmToken: body.fcm_token,
          },
          metaFromRequest(req),
        );

        reply.status(result.created ? 201 : 200);
        return DeviceRequestStateResponse.parse({
          request_id: result.requestId,
          status: result.status,
          requested_at: result.requestedAt.toISOString(),
          ...(result.decidedAt ? { decided_at: result.decidedAt.toISOString() } : {}),
          expires_at: result.expiresAt ? result.expiresAt.toISOString() : null,
          // v1 has no queue: the app hides the progress bar on nulls (S6).
          queue_ahead: null,
          queue_total: null,
        });
      } catch (error) {
        return withRetryAfter(error, reply);
      }
    },
  );

  /**
   * `GET /api/v1/mfa/device-requests/:request_id?serial_number=…` — read the
   * state of a request. The read is bound to the device serial.
   */
  zApp.get(
    '/api/v1/mfa/device-requests/:request_id',
    {
      errorHandler: deviceRequestErrorHandler,
      schema: {
        params: RequestIdParams,
        querystring: DeviceRequestStateQuery,
        response: {
          200: DeviceRequestStateResponse,
          400: ErrorEnvelope,
          404: DenyEnvelope,
          429: RateLimitEnvelope,
        },
        tags: ['mfa'],
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const query = DeviceRequestStateQuery.parse(req.query);

      const svc = getStudentService(app);
      try {
        const result = await svc.getState(
          (req.params as { request_id: string }).request_id,
          query.serial_number,
          metaFromRequest(req),
        );

        return DeviceRequestStateResponse.parse({
          request_id: result.requestId,
          status: result.status,
          requested_at: result.requestedAt.toISOString(),
          decided_at: result.decidedAt ? result.decidedAt.toISOString() : null,
          expires_at: result.expiresAt ? result.expiresAt.toISOString() : null,
          queue_ahead: null,
          queue_total: null,
          reject_reason: result.rejectReason,
          reject_comment: result.rejectComment,
        });
      } catch (error) {
        return withRetryAfter(error, reply);
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Administrator routes
// ---------------------------------------------------------------------------

export async function registerDeviceRequestAdminRoutes(app: FastifyInstance): Promise<void> {
  const zApp = app.withTypeProvider<ZodTypeProvider>();

  /**
   * `GET /api/v1/mfa/device-requests` — the operator queue (S8).
   */
  zApp.get(
    '/api/v1/mfa/device-requests',
    {
      preHandler: requireRole('auditor'),
      schema: {
        querystring: ListDeviceRequestsFilter,
        response: {
          200: DeviceRequestAdminListResponse,
          401: AppErrorEnvelope,
          403: AppErrorEnvelope,
        },
        tags: ['mfa'],
      },
    },
    async (req: FastifyRequest) => {
      const filter = ListDeviceRequestsFilter.parse(req.query);
      const svc = getAdminService(app);
      return svc.list({
        status: filter.status,
        // The marbete filter is an exact match on the hashed code: the raw code
        // never leaves the request that presented it.
        marbeteCodeHash: filter.marbete_code ? hashMarbeteCode(filter.marbete_code) : undefined,
        serialNumber: filter.serial_number,
        studentId: filter.student_id,
        from: filter.from ? new Date(filter.from) : undefined,
        to: filter.to ? new Date(filter.to) : undefined,
        page: filter.page,
        pageSize: filter.page_size,
      });
    },
  );

  /**
   * `POST /api/v1/mfa/device-requests/:request_id/approve` (S9).
   */
  zApp.post(
    '/api/v1/mfa/device-requests/:request_id/approve',
    {
      preHandler: requireCapability('dispositivo.solicitud.decidir'),
      errorHandler: deviceRequestErrorHandler,
      schema: {
        params: RequestIdParams,
        body: DeviceRequestApproveBody,
        headers: DeviceRequestOtpHeader,
        response: {
          200: DeviceRequestDecisionResponse,
          400: AppErrorEnvelope,
          401: AppErrorEnvelope,
          403: AppErrorEnvelope,
          404: AppErrorEnvelope,
          409: AppErrorEnvelope,
        },
        tags: ['mfa'],
      },
    },
    async (req: FastifyRequest) => {
      const body = DeviceRequestApproveBody.parse(req.body ?? {});
      const requestId = (req.params as { request_id: string }).request_id;

      const svc = getAdminService(app);
      const result = await svc.approve(
        requestId,
        { comment: body.comment ?? null, otpCode: otpFromRequest(req, body.otp_code) },
        actorFromRequest(req),
        metaFromRequest(req),
      );

      return serializeDecision(result);
    },
  );

  /**
   * `POST /api/v1/mfa/device-requests/:request_id/reject` (S10).
   */
  zApp.post(
    '/api/v1/mfa/device-requests/:request_id/reject',
    {
      preHandler: requireCapability('dispositivo.solicitud.decidir'),
      errorHandler: deviceRequestErrorHandler,
      schema: {
        params: RequestIdParams,
        body: DeviceRequestRejectBody,
        headers: DeviceRequestOtpHeader,
        response: {
          200: DeviceRequestDecisionResponse,
          400: AppErrorEnvelope,
          401: AppErrorEnvelope,
          403: AppErrorEnvelope,
          404: AppErrorEnvelope,
          409: AppErrorEnvelope,
        },
        tags: ['mfa'],
      },
    },
    async (req: FastifyRequest) => {
      const body = DeviceRequestRejectBody.parse(req.body);
      const requestId = (req.params as { request_id: string }).request_id;

      const svc = getAdminService(app);
      const result = await svc.reject(
        requestId,
        {
          rejectReason: body.reject_reason,
          rejectComment: body.reject_comment ?? null,
          otpCode: otpFromRequest(req, body.otp_code),
        },
        actorFromRequest(req),
        metaFromRequest(req),
      );

      return serializeDecision(result);
    },
  );
}

function serializeDecision(result: {
  requestId: string;
  status: 'approved' | 'rejected';
  requestedAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
  expiresAt: null;
  rejectReason: string | null;
  rejectComment: string | null;
  dispositivoId: number | null;
}) {
  return DeviceRequestDecisionResponse.parse({
    request_id: result.requestId,
    status: result.status,
    requested_at: result.requestedAt.toISOString(),
    decided_at: result.decidedAt ? result.decidedAt.toISOString() : null,
    decided_by: result.decidedBy,
    expires_at: null,
    reject_reason: result.rejectReason,
    reject_comment: result.rejectComment,
    dispositivo_id: result.dispositivoId,
  });
}

/**
 * The operator identity behind the decision. Mirrors the actor helper of the
 * device routes (session user, with the username preferred over the email).
 */
function actorFromRequest(req: FastifyRequest): string {
  const u = req.session?.user;
  if (!u) return 'dev-user';
  const username = u.username?.trim().toLowerCase();
  if (username && username.length > 0) return username;
  return u.email;
}
