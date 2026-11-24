/**
 * MFA device-request routes.
 *
 * Two surfaces live in this module:
 *
 *   1. STUDENT-FACING (`registerMfaDeviceRequestRoutes`)
 *
 *      POST /api/v1/mfa/device-requests
 *        Body: `{ marbete_code, serial_number, brand?, model?, os_version?,
 *        app_version? }`.
 *        201 → a new `pending` request was created.
 *        200 → an equivalent request already existed (idempotent), or
 *              the device is already authorized (`status: 'approved'`).
 *        400 → `validation_error` (body failed the Zod schema).
 *        401 → `deny.marbete_unknown` / `deny.student_inactive`.
 *        409 → another marbete already holds the pending request for
 *              that serial.
 *        429 → `rate_limited` (per-marbete and per-IP budgets).
 *
 *      GET /api/v1/mfa/device-requests/:request_id?serial_number=…
 *        200 → the state of the request.
 *        400 → `validation_error` (missing serial).
 *        404 → `deny.request_unknown` (unknown request, or the request
 *              belongs to a different serial). The app clears its
 *              local state on this answer.
 *
 *      Neither route has an auth preHandler: this is the backoffice
 *      ORIGIN surface (the `mfaOrigin` of the contract) and, exactly
 *      like `POST /api/v1/mfa/authenticate`, the request itself is the
 *      proof — the marbete code is the student's secret and the
 *      limiter is the abuse control. No HMAC service token is used on
 *      this surface (the HMAC plane stays reserved for the S2S
 *      endpoints: `mfa/consume`, `mfa/get-subject`, `access-decisions`).
 *
 *   2. ADMINISTRATOR-FACING (`registerDeviceRequestAdminRoutes`)
 *
 *      GET  /api/v1/mfa/device-requests
 *        The queue. Session cookie + `auditor` role.
 *      POST /api/v1/mfa/device-requests/:request_id/decision
 *        Approve / reject a pending request. Session cookie + `admin`
 *        role + the operator OTP (`X-OTP-Code` header or `otp_code`
 *        body field).
 *
 * The two surfaces are separated by the role gate, so the student
 * routes keep working without a session while the queue and the
 * decision stay behind the operator session.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import {
  CreateDeviceRequestBody,
  DeviceRequestDecisionBody,
  DeviceRequestStateQuery,
  DeviceRequestStateResponse,
  ListDeviceRequestsFilter,
} from '@quorum-backoffice/shared';
import { AppError } from '../lib/errors';
import { hitRateLimit, type RedisLike } from '../lib/rate-limit';
import {
  AppErrorEnvelope,
  DenyEnvelope,
  ErrorEnvelope,
  RateLimitEnvelope,
} from '../plugins/swagger';
import { requireRole } from '../plugins/rbac';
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
} {
  return {
    ip: req.ip ?? null,
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
  };
}

/**
 * Build the limiter the student-facing service charges its budgets
 * against. The two budgets (per marbete, per IP) share the Redis
 * counter helper; the keys are namespaced by the helper.
 */
function buildRateLimiter(app: FastifyInstance): DeviceRequestRateLimiterLike {
  const max = app.config.DEVICE_REQUEST_RATE_LIMIT_MAX;
  const windowSeconds = app.config.DEVICE_REQUEST_RATE_LIMIT_WINDOW_SECONDS;
  const redis = app.redis as unknown as RedisLike;
  return {
    hit: (key: string) => hitRateLimit(redis, key, max, windowSeconds),
  };
}

/**
 * The student-facing service instance. The rate limiter is built per
 * request so the configuration is read from the live app instance.
 */
function getStudentService(app: FastifyInstance): MfaDeviceRequestService {
  return new MfaDeviceRequestService({
    pool: app.pg as unknown as import('pg').Pool,
    log: app.log,
    rateLimiter: buildRateLimiter(app),
  });
}

/** The administrator service instance. */
function getAdminService(app: FastifyInstance): DeviceRequestAdminService {
  return new DeviceRequestAdminService({
    pool: app.pg as unknown as import('pg').Pool,
    log: app.log,
    otp: app.otpClient,
  });
}

/**
 * The operator OTP is read from the `X-OTP-Code` header (the header
 * used by every other destructive surface) and falls back to the
 * `otp_code` body field for clients that cannot set headers.
 */
function otpFromRequest(
  req: FastifyRequest,
  bodyOtp: string | undefined,
): string | undefined {
  const header = req.headers['x-otp-code'];
  if (typeof header === 'string' && header.length > 0) return header;
  return bodyOtp;
}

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
      schema: {
        body: CreateDeviceRequestBody,
        response: {
          200: DeviceRequestStateResponse,
          201: DeviceRequestStateResponse,
          400: ErrorEnvelope,
          401: DenyEnvelope,
          409: AppErrorEnvelope,
          429: RateLimitEnvelope,
        },
        tags: ['mfa'],
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const body = CreateDeviceRequestBody.parse(req.body);

      const svc = getStudentService(app);
      const result = await svc.create(
        {
          marbeteCode: body.marbete_code,
          serialNumber: body.serial_number,
          brand: body.brand,
          model: body.model,
          osVersion: body.os_version,
          appVersion: body.app_version,
        },
        metaFromRequest(req),
      );

      const response = DeviceRequestStateResponse.parse({
        request_id: result.requestId,
        status: result.status,
        requested_at: result.requestedAt.toISOString(),
        // The queue position only exists while the request is pending:
        // a decided request reports no position (the app hides the
        // progress bar when the fields are absent).
        ...(result.status === 'pending'
          ? {
              queue_ahead: result.queueAhead ?? 0,
              queue_total: result.queueTotal ?? 0,
            }
          : {}),
      });

      reply.status(result.created ? 201 : 200);
      return response;
    },
  );

  /**
   * `GET /api/v1/mfa/device-requests/:request_id?serial_number=…` — read
   * the state of a request. The read is bound to the device serial.
   */
  zApp.get(
    '/api/v1/mfa/device-requests/:request_id',
    {
      schema: {
        querystring: DeviceRequestStateQuery,
        response: {
          200: DeviceRequestStateResponse,
          400: ErrorEnvelope,
          404: DenyEnvelope,
        },
        tags: ['mfa'],
      },
    },
    async (req: FastifyRequest) => {
      const query = DeviceRequestStateQuery.parse(req.query);

      const svc = getStudentService(app);
      const result = await svc.getState(
        (req.params as { request_id: string }).request_id,
        query.serial_number,
      );

      return DeviceRequestStateResponse.parse({
        request_id: result.requestId,
        status: result.status,
        requested_at: result.requestedAt.toISOString(),
        ...(result.decidedAt ? { decided_at: result.decidedAt.toISOString() } : {}),
        ...(result.status === 'pending'
          ? {
              queue_ahead: result.queueAhead ?? 0,
              queue_total: result.queueTotal ?? 0,
            }
          : {}),
        ...(result.rejectReason !== null ? { reject_reason: result.rejectReason } : {}),
        ...(result.rejectComment !== null ? { reject_comment: result.rejectComment } : {}),
      });
    },
  );
}

// ---------------------------------------------------------------------------
// Administrator routes
// ---------------------------------------------------------------------------

export async function registerDeviceRequestAdminRoutes(app: FastifyInstance): Promise<void> {
  const zApp = app.withTypeProvider<ZodTypeProvider>();

  /**
   * `GET /api/v1/mfa/device-requests` — the operator queue.
   */
  zApp.get(
    '/api/v1/mfa/device-requests',
    {
      preHandler: requireRole('auditor'),
      schema: {
        querystring: ListDeviceRequestsFilter,
        response: {
          200: {
            type: 'object',
            properties: {
              total: { type: 'number' },
              limit: { type: 'number' },
              offset: { type: 'number' },
              items: { type: 'array', items: { type: 'object' } },
            },
          },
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
        limit: filter.limit,
        offset: filter.offset,
      });
    },
  );

  /**
   * `POST /api/v1/mfa/device-requests/:request_id/decision` — approve or
   * reject a pending request.
   */
  zApp.post(
    '/api/v1/mfa/device-requests/:request_id/decision',
    {
      preHandler: requireRole('admin'),
      schema: {
        body: DeviceRequestDecisionBody,
        response: {
          200: {
            type: 'object',
            properties: {
              request_id: { type: 'string' },
              status: { type: 'string' },
              decided_at: { type: 'string' },
              dispositivo_id: { type: 'number' },
            },
          },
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
      const body = DeviceRequestDecisionBody.parse(req.body);
      const requestId = (req.params as { request_id: string }).request_id;

      const svc = getAdminService(app);
      const result = await svc.decide(
        requestId,
        {
          decision: body.decision,
          rejectReason: body.reject_reason ?? null,
          rejectComment: body.reject_comment ?? null,
          otpCode: otpFromRequest(req, body.otp_code),
        },
        actorFromRequest(req),
        metaFromRequest(req),
      );

      return {
        request_id: result.requestId,
        status: result.status,
        decided_at: result.decidedAt ? result.decidedAt.toISOString() : null,
        dispositivo_id: result.dispositivoId,
      };
    },
  );
}

/**
 * The operator identity behind the decision. Mirrors the actor helper
 * of the device routes (session user, with the username preferred over
 * the email).
 */
function actorFromRequest(req: FastifyRequest): string {
  const u = req.session?.user;
  if (!u) return 'dev-user';
  const username = u.username?.trim().toLowerCase();
  if (username && username.length > 0) return username;
  return u.email;
}
