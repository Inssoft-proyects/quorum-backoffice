/**
 * Zod DTOs for the audit log surface.
 *
 * Audit entries are appended (never updated) by the backoffice services.
 * The OTP middleware relies on `otp_id` being captured for every destructive
 * operation.
 */
import { z } from 'zod';

export const AuditAction = z.enum([
  'marbete.create',
  'marbete.update',
  'marbete.delete',
  'marbete.assign',
  // WU v3 / Asignación de marbetes: bulk + unassign actions.
  // SQL enum values added in migration 0013_matriculas.sql.
  'marbete.assign_bulk',
  'marbete.unassign',
  'marbete.reveal',
  'marbete.bulk_create',
  'dispositivo.create',
  'dispositivo.update',
  'dispositivo.revoke',
  'dispositivo.purge',
  // B2a: device assignment emits granular bind/release events;
  // the SQL labels must match the 0016 migration byte-for-byte.
  'dispositivo.assign',
  'dispositivo.unassign',
  // Logical-delete model: reactivation (un-revoke / re-register over the
  // same row) emits this granular event; SQL label added in 0021.
  'dispositivo.reactivate',
  'auth.login',
  'auth.logout',
  'auth.failed',
  // Polish WU v6: email + OTP login flow emits more granular auth events.
  'auth.login.requested',
  'auth.login.otp_verified',
  'auth.login.failed',
  // S2S identity verification for Quorum QR (POST /api/v1/internal/auth/verify-otp).
  // Records the calling service in entity_id; SQL label added in migration 0023.
  'auth.verify_service',
  // M1 / MFA authentication: every MFA attempt (allow OR deny)
  // emits a single 'student.mfa_authenticate' row so the operator
  // can reconcile the allow/deny distribution without joining on
  // any other table. The allow/deny discriminator is folded into
  // the after_jsonb `outcome` field (see mfa-authenticate-service).
  'student.mfa_authenticate',
  // M3 / MFA redirect-token consume: every successful S2S call
  // from Canvas to /api/v1/mfa/consume emits a single
  // 'student.mfa_consume' row so the operator can reconcile
  // token usage by canvas_user_id without joining on any other
  // table. The outcome (ok | mfa_token_invalid) is folded into
  // the after_jsonb `outcome` field. Migrations 0018 (auth)
  // and 0019 (consume) must be applied before the corresponding
  // service starts writing rows.
  'student.mfa_consume',
  // MFA device requests: the student-initiated device registration
  // queue. 'device_request.create' is written by the student-facing
  // service; 'device_request.approve' / 'device_request.reject' are
  // written by the administrator decision endpoint.
  // 'device_request.expire' is written by the student-facing service
  // when it supersedes a live approval of a revoked or absent device
  // before opening a fresh pending request. SQL labels added in
  // migrations 0025 and 0039.
  'device_request.create',
  'device_request.approve',
  'device_request.reject',
  'device_request.expire',
  // Device enrollment (registration plane). These describe the administrator-
  // driven flow: open a registro, register a device, deliver it against a
  // marbete, return it, replace a delivery. They are NOT the deprecated
  // 'dispositivo.assign' / 'dispositivo.unassign' pair, which meant an ACCESS
  // binding and was retired in 0022. SQL labels added in migration 0028.
  'dispositivo.registro_emitido',
  'dispositivo.registrado',
  'dispositivo.entregado',
  'dispositivo.devuelto',
  'dispositivo.entrega_reemplazada',
]);
export type AuditAction = z.infer<typeof AuditAction>;

export interface AuditEntry {
  id: number;
  occurredAt: string;
  actorId: string;
  actorEmail: string | null;
  action: AuditAction;
  entityType: string | null;
  entityId: string | null;
  beforeJson: unknown | null;
  afterJson: unknown | null;
  otpId: string | null;
  ip: string | null;
  userAgent: string | null;
}

export const ListAuditFilter = z.object({
  entityType: z.enum(['marbete', 'dispositivo', 'session']).optional(),
  entityId: z.string().min(1).max(64).optional(),
  actorId: z.string().min(1).max(64).optional(),
  action: AuditAction.optional(),
  since: z.string().datetime().optional(),
  until: z.string().datetime().optional(),
  search: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ListAuditFilter = z.infer<typeof ListAuditFilter>;

export interface ListAuditResponse {
  total: number;
  limit: number;
  offset: number;
  items: AuditEntry[];
}
