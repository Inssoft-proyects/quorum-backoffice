/**
 * Device enrollment routes (the administrator-driven registration plane).
 *
 * Two authorization planes live in this file, on purpose (D1):
 *
 *   - The administrator endpoints require a session, the `admin` role and (for
 *     issuance) an operator OTP.
 *   - The two redemption endpoints require NO session: they run on the mobile
 *     app of the device being registered, and the per-window chain read from the
 *     QR is their only authority. They are rate limited per IP as an anti-abuse
 *     net only; the real budget is the per-registro quota (D3).
 *
 * Nothing here touches the access plane: `/api/v1/mfa/*`,
 * `/api/v1/access-decisions` and the `device_requests` queue are untouched, and
 * a delivery recorded here takes no part in any access decision.
 *
 * Success bodies are documented by the curated OpenAPI document
 * (`apps/api/docs/openapi/device-enrollments.openapi.yaml`), which is the
 * contract of record for the mobile team. This file declares the request
 * schemas and the error envelopes the generated document needs.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AssignDeviceFromEnrollmentRequest,
  AssignDeviceRequest,
  CreateEnrollmentRequest,
  DispositivoIdParam,
  EnrollmentIdParam,
  RegisterDeviceRequest,
  ReturnAssignmentRequest,
} from '@quorum-backoffice/shared';
import { AppError } from '../lib/errors';
import type { FastifyBaseLogger } from 'fastify';
import { AppErrorEnvelope, DenyEnvelope, ErrorEnvelope } from '../plugins/swagger';
import { requireRole } from '../plugins/rbac';
import { DeviceAssignmentService } from '../services/device-assignment-service';
import { EnrollmentQrService } from '../services/enrollment-qr-service';
import {
  DeviceEnrollmentService,
  type EnrollmentActor,
  type EnrollmentMeta,
} from '../services/device-enrollment-service';
import { OtpClient } from '../services/otp-client';

/** Builds the actor from the session; `requireRole` already guaranteed it. */
function actorFromRequest(req: FastifyRequest): EnrollmentActor {
  const user = req.session?.user;
  if (!user) throw AppError.unauthorized('authentication required');
  return { id: user.id, email: user.email, role: user.role };
}

function otpFromRequest(req: FastifyRequest): string | undefined {
  const header = req.headers['x-otp-code'];
  return typeof header === 'string' && header.length > 0 ? header : undefined;
}

function metaFromRequest(req: FastifyRequest): EnrollmentMeta {
  return {
    ip: req.ip ?? null,
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
  };
}

const ERROR_RESPONSES = {
  400: ErrorEnvelope,
  401: DenyEnvelope,
  403: AppErrorEnvelope,
} as const;

export async function registerDeviceEnrollmentRoutes(app: FastifyInstance): Promise<void> {
  const otp = new OtpClient({
    baseUrl: app.config.OTP_SERVICE_URL,
    serviceToken: app.config.OTP_SERVICE_TOKEN,
    serviceName: app.config.OTP_SERVICE_NAME,
  });

  const enrollmentService = (): DeviceEnrollmentService =>
    new DeviceEnrollmentService({
      pool: app.pg as unknown as import('pg').Pool,
      log: app.log as unknown as FastifyBaseLogger,
      otp,
      config: app.config,
    });

  const qrService = new EnrollmentQrService();

  /**
   * The assignment service delegates chain verification back to the enrollment
   * service through `validateChainForRedemption`, so the 5-minute window rules
   * live in exactly one place.
   */
  const assignmentService = (): DeviceAssignmentService => {
    const enrollment = enrollmentService();
    return new DeviceAssignmentService({
      client: app.pg as unknown as import('pg').Pool,
      transaction: app.pg.tx.bind(app.pg),
      otp,
      enrollmentResolver: {
        requireChain: (registroId, chain) => enrollment.validateChainForRedemption(registroId, chain),
      },
    });
  };

  // ---- E1: open a registro ------------------------------------------------
  app.post(
    '/api/v1/dispositivos/registros',
    {
      preHandler: [requireRole('admin')],
      schema: { body: CreateEnrollmentRequest, response: ERROR_RESPONSES },
    },
    async (req, reply: FastifyReply) => {
      const body = CreateEnrollmentRequest.parse(req.body);
      const issued = await enrollmentService().issue(
        actorFromRequest(req),
        body,
        otpFromRequest(req),
        metaFromRequest(req),
      );
      return reply.code(201).send(issued);
    },
  );

  // ---- List registros (auditor+) -----------------------------------------
  app.get(
    '/api/v1/dispositivos/registros',
    { preHandler: [requireRole('auditor')], schema: { response: ERROR_RESPONSES } },
    async (req) => {
      const query = req.query as { limit?: string; offset?: string; status?: string };
      const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 200);
      const offset = Math.max(Number(query.offset ?? 0) || 0, 0);
      const status =
        query.status === 'open' || query.status === 'closed' || query.status === 'revoked'
          ? query.status
          : undefined;
      return enrollmentService().list({ limit, offset, status });
    },
  );

  // ---- E1b: the QR of the current window ---------------------------------
  app.get(
    '/api/v1/dispositivos/registros/:id/qr.svg',
    {
      preHandler: [requireRole('admin')],
      schema: { params: EnrollmentIdParam, response: { ...ERROR_RESPONSES, 410: DenyEnvelope } },
    },
    async (req, reply: FastifyReply) => {
      const { id } = EnrollmentIdParam.parse(req.params);
      const { chain } = await enrollmentService().chainFor(id, actorFromRequest(req));
      const svg = await qrService.renderSvg(chain);

      // The QR rotates every window: never let a proxy or the browser reuse it.
      reply.header('cache-control', 'no-store');
      reply.header('content-type', 'image/svg+xml; charset=utf-8');
      return reply.code(200).send(svg);
    },
  );

  // ---- E1b': the chain itself (the app can also accept it typed/pasted) --
  app.get(
    '/api/v1/dispositivos/registros/:id/cadena',
    {
      preHandler: [requireRole('admin')],
      schema: { params: EnrollmentIdParam, response: { ...ERROR_RESPONSES, 410: DenyEnvelope } },
    },
    async (req) => {
      const { id } = EnrollmentIdParam.parse(req.params);
      return enrollmentService().chainFor(id, actorFromRequest(req));
    },
  );

  // ---- E1c: close the registro (kills live chains) -----------------------
  app.post(
    '/api/v1/dispositivos/registros/:id/cerrar',
    {
      preHandler: [requireRole('admin')],
      schema: { params: EnrollmentIdParam, response: { ...ERROR_RESPONSES, 410: DenyEnvelope } },
    },
    async (req) => {
      const { id } = EnrollmentIdParam.parse(req.params);
      return enrollmentService().close(id, actorFromRequest(req), metaFromRequest(req));
    },
  );

  // ---- D2: one-click revocation -----------------------------------------
  //
  // Not enumerated in the feature document's API block, but D2 requires the
  // registro to be revocable in one click, and closing alone leaves the
  // "revoked" terminal state unreachable. Revocation wins over close: it records
  // who killed the registro, which is what an incident review needs.
  app.delete(
    '/api/v1/dispositivos/registros/:id',
    {
      preHandler: [requireRole('admin')],
      schema: { params: EnrollmentIdParam, response: { ...ERROR_RESPONSES, 410: DenyEnvelope } },
    },
    async (req) => {
      const { id } = EnrollmentIdParam.parse(req.params);
      return enrollmentService().revoke(id, actorFromRequest(req), metaFromRequest(req));
    },
  );

  // ---- E2: the app registers its own device (no session) -----------------
  app.post(
    '/api/v1/dispositivos/registros/:id/equipo',
    {
      schema: { params: EnrollmentIdParam, body: RegisterDeviceRequest, response: ERROR_RESPONSES },
    },
    async (req, reply: FastifyReply) => {
      const { id } = EnrollmentIdParam.parse(req.params);
      const body = RegisterDeviceRequest.parse(req.body);
      const result = await enrollmentService().redeemDevice(
        id,
        body,
        metaFromRequest(req),
      );
      return reply.code(result.status).send(result.body);
    },
  );

  // ---- E3: the app records the delivery (no session) --------------------
  app.post(
    '/api/v1/dispositivos/registros/:id/asignacion',
    {
      schema: {
        params: EnrollmentIdParam,
        body: AssignDeviceFromEnrollmentRequest,
        response: ERROR_RESPONSES,
      },
    },
    async (req, reply: FastifyReply) => {
      const { id } = EnrollmentIdParam.parse(req.params);
      const body = AssignDeviceFromEnrollmentRequest.parse(req.body);
      const result = await assignmentService().deliverFromEnrollment(
        id,
        body,
        metaFromRequest(req),
      );
      return reply.code(result.status).send(result.body);
    },
  );

  // ---- E3': the backoffice records the delivery -------------------------
  app.post(
    '/api/v1/dispositivos/:id/asignaciones',
    {
      preHandler: [requireRole('admin')],
      schema: { params: DispositivoIdParam, body: AssignDeviceRequest, response: ERROR_RESPONSES },
    },
    async (req, reply: FastifyReply) => {
      const { id } = DispositivoIdParam.parse(req.params);
      const body = AssignDeviceRequest.parse(req.body);
      const result = await assignmentService().deliverFromBackoffice(
        id,
        body,
        actorFromRequest(req),
        otpFromRequest(req),
        metaFromRequest(req),
      );
      return reply.code(result.status).send(result.body);
    },
  );

  // ---- E4: return the current delivery ---------------------------------
  app.delete(
    '/api/v1/dispositivos/:id/asignaciones/actual',
    {
      preHandler: [requireRole('admin')],
      schema: { params: DispositivoIdParam, body: ReturnAssignmentRequest, response: ERROR_RESPONSES },
    },
    async (req) => {
      const { id } = DispositivoIdParam.parse(req.params);
      const body = ReturnAssignmentRequest.parse(req.body);
      return assignmentService().returnCurrent(
        id,
        body,
        actorFromRequest(req),
        otpFromRequest(req),
        metaFromRequest(req),
      );
    },
  );

  // ---- Delivery history of one device (auditor+) -----------------------
  app.get(
    '/api/v1/dispositivos/:id/asignaciones',
    { preHandler: [requireRole('auditor')], schema: { params: DispositivoIdParam, response: ERROR_RESPONSES } },
    async (req) => {
      const { id } = DispositivoIdParam.parse(req.params);
      const query = req.query as { limit?: string; offset?: string };
      const limit = Math.min(Math.max(Number(query.limit ?? 50) || 50, 1), 200);
      const offset = Math.max(Number(query.offset ?? 0) || 0, 0);
      return assignmentService().listByDispositivo(id, { limit, offset });
    },
  );
}
