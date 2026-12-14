/**
 * Dispositivos REST routes (prefix /api/v1/dispositivos).
 *
 * Mirrors routes/marbetes.ts:
 *   - OTP enforced on POST/PATCH/DELETE via X-OTP-Code header
 *   - Every destructive op emits an audit_log entry (via AuditService)
 *   - DELETE = soft-revoke (sets status='revoked', revoked_at=now(), reason)
 *
 * Auth (WU6) replaces `x-test-actor` with `req.session.user.id`.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppErrorEnvelope, ErrorEnvelope } from '../plugins/swagger';
import {
  CreateDispositivoRequest,
  DeleteDispositivoRequest,
  DispositivoIdParam,
  ListDispositivosFilter,
  UpdateDispositivoRequest,
} from '@quorum-backoffice/shared';
import { DispositivosService } from '../services/dispositivos-service';
import { OtpClient } from '../services/otp-client';
import { requireSession, requireRole } from '../plugins/rbac';

function actorFromRequest(req: FastifyRequest): string {
  const u = req.session?.user;
  if (!u) return 'dev-user';
  const username = u.username?.trim().toLowerCase();
  return username && username.length > 0 ? username : u.email;
}

function otpFromRequest(req: FastifyRequest): string | undefined {
  const otpHeader = req.headers['x-otp-code'];
  return typeof otpHeader === 'string' && otpHeader.length > 0 ? otpHeader : undefined;
}

function metaFromRequest(req: FastifyRequest): { ip: string | null; userAgent: string | null } {
  return {
    ip: req.ip ?? null,
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
  };
}

const PurgeDispositivoRequest = z.object({ serial_number: z.string().min(3).max(128) });
const PurgeDispositivoResponse = z.object({
  devices_deleted: z.number().int(),
  requests_deleted: z.number().int(),
  events_deleted: z.number().int(),
  assignments_deleted: z.number().int(),
  enrollment_devices_deleted: z.number().int(),
  push_installations_deleted: z.number().int(),
  sessions_device_id_unbound: z.number().int(),
  requests_device_id_unbound: z.number().int(),
});
const PURGE_ERROR_RESPONSES = {
  400: ErrorEnvelope,
  401: AppErrorEnvelope,
  403: AppErrorEnvelope,
  404: AppErrorEnvelope,
};

export async function registerDispositivosRoutes(app: FastifyInstance): Promise<void> {
  // B7a (P5.1): the HMAC service identity MUST be the operator-configured
  // OTP_SERVICE_NAME (default 'quorum-backoffice'). Before this fix the
  // inline OtpClient fell back to the constructor default and signed every
  // destructive dispositivos operation as 'quorum-backoffice' even when
  // the operator registered a different name on the quorum-otp side.
  const otp = new OtpClient({
    baseUrl: app.config.OTP_SERVICE_URL,
    serviceToken: app.config.OTP_SERVICE_TOKEN,
    serviceName: app.config.OTP_SERVICE_NAME,
  });

  const getService = (): DispositivosService =>
    new DispositivosService({
      pool: app.pg as unknown as import('pg').Pool,
      log: app.log,
      otp,
      // Reactivating a device may decide the pending request of its serial, so
      // it must run inside one transaction like any other decision.
      tx: app.pg.tx,
    });

  app.get('/api/v1/dispositivos', { preHandler: requireSession() }, async (req) => {
    const filter = ListDispositivosFilter.parse(req.query);
    const svc = getService();
    return svc.list(filter);
  });

  app.get<{ Params: { id: string } }>(
    '/api/v1/dispositivos/:id',
    { preHandler: requireSession() },
    async (req, reply) => {
      const { id } = DispositivoIdParam.parse(req.params);
      const svc = getService();
      const detail = await svc.detail(id);
      reply.header('cache-control', 'no-store');
      return detail;
    },
  );

  app.post('/api/v1/dispositivos', { preHandler: requireRole('admin') }, async (req, reply) => {
    const body = CreateDispositivoRequest.parse(req.body);
    const actor = actorFromRequest(req);
    const otpCode = otpFromRequest(req);
    const meta = metaFromRequest(req);
    const svc = getService();
    const created = await svc.create(actor, body, otpCode, meta);
    reply.status(201);
    reply.header('location', `/api/v1/dispositivos/${created.id}`);
    return created;
  });

  app.patch<{ Params: { id: string } }>(
    '/api/v1/dispositivos/:id',
    { preHandler: requireRole('admin') },
    async (req) => {
      const { id } = DispositivoIdParam.parse(req.params);
      const body = UpdateDispositivoRequest.parse(req.body);
      const actor = actorFromRequest(req);
      const otpCode = otpFromRequest(req);
      const meta = metaFromRequest(req);
      const svc = getService();
      return svc.update(actor, id, body, otpCode, meta);
    },
  );

  app.post(
    '/api/v1/dispositivos/purge',
    {
      preHandler: requireRole('admin'),
      schema: {
        body: PurgeDispositivoRequest,
        response: { 200: PurgeDispositivoResponse, ...PURGE_ERROR_RESPONSES },
      },
    },
    async (req) => {
      const body = PurgeDispositivoRequest.parse(req.body);
      const svc = getService();
      return svc.purge(
        actorFromRequest(req),
        body.serial_number,
        otpFromRequest(req),
        metaFromRequest(req),
      );
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/v1/dispositivos/:id',
    { preHandler: requireRole('admin') },
    async (req) => {
      const { id } = DispositivoIdParam.parse(req.params);
      const body = DeleteDispositivoRequest.parse(req.body ?? {});
      const actor = actorFromRequest(req);
      const otpCode = otpFromRequest(req);
      const meta = metaFromRequest(req);
      const svc = getService();
      return svc.revoke(actor, id, body, otpCode, meta);
    },
  );

  // Logical-delete model / Admin-only, OTP-gated un-revoke. Bodyless:
  // the device id alone identifies the row. 404 unknown, 409 already
  // active. Reuses DispositivosService.reactivate.
  app.post<{ Params: { id: string } }>(
    '/api/v1/dispositivos/:id/reactivate',
    { preHandler: requireRole('admin') },
    async (req) => {
      const { id } = DispositivoIdParam.parse(req.params);
      const actor = actorFromRequest(req);
      const otpCode = otpFromRequest(req);
      const meta = metaFromRequest(req);
      const svc = getService();
      return svc.reactivate(actor, id, otpCode, meta);
    },
  );
}
