import type {
  AssignmentHistoryResponse,
  AssignDeviceFromEnrollmentRequest,
  AssignDeviceFromEnrollmentResponse,
  AssignDeviceRequest,
  ReturnAssignmentRequest,
  ReturnAssignmentResponse,
} from '@quorum-backoffice/shared';
import { DEVICE_DELIVER_OTP_SCOPE, DEVICE_RETURN_OTP_SCOPE } from '@quorum-backoffice/shared';
import { AppError } from '../lib/errors';
import {
  AssignmentConflictError,
  PgDeviceEnrollmentRepo,
  type AssignmentRow,
  type EnrollmentRow,
} from '../repositories/pg-device-enrollments';
import { AuditService } from './audit-service';
import { DeviceMarbeteResolutionService, type ResolvedMarbete } from './device-enrollment-marbete';
import type { OtpClient } from './otp-client';
import type pg from 'pg';

type Actor = { id: number | string; email: string; role?: string };
type Meta = { ip?: string | null; userAgent?: string | null };
type Repo = Pick<PgDeviceEnrollmentRepo,
  'findRegisteredDevice' | 'findCurrentAssignmentByDispositivo' | 'findCurrentAssignmentByDispositivoForUpdate' | 'findCurrentAssignmentByMarbete' | 'findCurrentAssignmentByMarbeteForUpdate' |
  'insertAssignment' | 'returnAssignment' | 'listAssignmentsByDispositivo'>;
type Resolver = Pick<DeviceMarbeteResolutionService, 'resolve'>;
type Audit = Pick<AuditService, 'write'>;
type EnrollmentResolver = { requireChain(registroId: string, chain: string): Promise<EnrollmentRow> };

export interface DeviceAssignmentServiceOptions {
  repo?: Repo;
  marbeteResolution?: Resolver;
  otp?: OtpClient;
  audit?: Audit;
  /** Delegates chain checks to DeviceEnrollmentService; this service never reimplements them. */
  enrollmentResolver?: EnrollmentResolver;
  transaction?: <T>(fn: (client: pg.Pool | pg.PoolClient) => Promise<T>) => Promise<T>;
}

/** Delivery recording is separate from, and never participates in, access decisions. */
export class DeviceAssignmentService {
  private readonly repo: Repo;
  private readonly marbetes: Resolver;
  private readonly otp: OtpClient;
  private readonly audit: Audit;
  private readonly enrollmentResolver?: EnrollmentResolver;
  private readonly transaction?: DeviceAssignmentServiceOptions['transaction'];

  constructor(options: DeviceAssignmentServiceOptions & { client?: pg.Pool | pg.PoolClient }) {
    if (options.repo && options.marbeteResolution && options.otp && options.audit) {
      this.repo = options.repo;
      this.marbetes = options.marbeteResolution;
      this.otp = options.otp;
      this.audit = options.audit;
    } else if (options.client) {
      this.repo = options.repo ?? new PgDeviceEnrollmentRepo(options.client);
      this.marbetes = options.marbeteResolution ?? new DeviceMarbeteResolutionService({ client: options.client });
      if (!options.otp) throw new Error('otp_required');
      this.otp = options.otp;
      this.audit = options.audit ?? new AuditService(options.client);
    } else {
      throw new Error('assignment_dependencies_required');
    }
    this.enrollmentResolver = options.enrollmentResolver;
    this.transaction = options.transaction;
  }

  async deliverFromEnrollment(
    registroId: string,
    req: AssignDeviceFromEnrollmentRequest,
    meta: Meta,
    actor?: Actor,
  ): Promise<{ status: 200 | 201; body: AssignDeviceFromEnrollmentResponse }> {
    if (!this.enrollmentResolver) throw AppError.internal();
    const enrollment = await this.enrollmentResolver.requireChain(registroId, req.chain);
    const registered = await this.repo.findRegisteredDevice(enrollment.id, req.serial_number);
    if (!registered) throw this.deny('deny.serial_fuera_del_registro', 'serial is not registered in this registro', 403);
    let resolved: ResolvedMarbete;
    try {
      resolved = await this.marbetes.resolve(req.marbete_code, actor ?? { id: enrollment.actor_id, email: '' }, meta);
    } catch {
      throw this.deny('deny.marbete_unknown', 'unknown marbete', 401);
    }
    const input = {
      dispositivoId: registered.dispositivo_id, marbete: resolved,
      enrollmentId: enrollment.id, entregadoPor: String(actor?.id ?? enrollment.actor_id),
      actor: actor ?? { id: enrollment.actor_id, email: '' }, meta,
      serial: req.serial_number,
    };
    const current = await this.repo.findCurrentAssignmentByDispositivo(registered.dispositivo_id);
    if (current && current.marbete_id !== resolved.marbete.id) {
      throw this.deny('deny.equipo_ya_asignado', 'device already assigned', 409);
    }
    return this.deliver(input);
  }

  async deliverFromBackoffice(
    dispositivoId: number, req: AssignDeviceRequest, actor: Actor, otpCode: string | undefined, meta: Meta,
  ): Promise<{ status: 200 | 201; body: AssignDeviceFromEnrollmentResponse }> {
    const otpIdForAudit = await this.requireAdminOtp(actor, DEVICE_DELIVER_OTP_SCOPE, otpCode);
    let resolved: ResolvedMarbete;
    try { resolved = await this.marbetes.resolve(req.marbete_code, actor, meta); }
    catch { throw this.deny('deny.marbete_unknown', 'unknown marbete', 401); }
    const input = { dispositivoId, marbete: resolved, enrollmentId: null,
      entregadoPor: String(actor.id), actor, meta };
    const current = await this.repo.findCurrentAssignmentByDispositivo(dispositivoId);
    if (!current || current.marbete_id === resolved.marbete.id) return this.deliver(input);
    return this.reassignInTransaction(input, otpIdForAudit);
  }

  async returnCurrent(
    dispositivoId: number, req: ReturnAssignmentRequest, actor: Actor, otpCode: string | undefined, meta: Meta,
  ): Promise<ReturnAssignmentResponse> {
    const otpId = await this.requireAdminOtp(actor, DEVICE_RETURN_OTP_SCOPE, otpCode);
    const current = await this.repo.findCurrentAssignmentByDispositivo(dispositivoId);
    if (!current) throw AppError.notFound('no current delivery');
    const returned = await this.repo.returnAssignment({ assignmentId: current.id, devueltoPor: String(actor.id), motivo: req.reason });
    if (!returned) throw AppError.notFound('no current delivery');
    await this.writeAudit(actor, 'dispositivo.devuelto', returned, meta, otpId);
    return { asignacion: { id: returned.id, estado: 'devuelto', devuelto_en: returned.devuelto_en!.toISOString() } };
  }

  private async reassignInTransaction(input: {
    dispositivoId: number; marbete: ResolvedMarbete; enrollmentId: number | null;
    entregadoPor: string; actor: Actor; meta: Meta; serial?: string;
  }, otpId?: string): Promise<{ status: 200 | 201; body: AssignDeviceFromEnrollmentResponse }> {
    if (!this.transaction) throw AppError.internal();
    try {
      return await this.transaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`device-assignment-marbete:${input.marbete.marbete.id}`]);
        const txService = new DeviceAssignmentService({ client, otp: this.otp });
        return txService.replaceCurrentDeliveryInTransaction(input, otpId);
      });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && (error.code === '40P01' || error.code === '23505')) {
        throw this.deny('deny.marbete_ya_asignado', 'marbete already assigned', 409);
      }
      throw error;
    }
  }

  private async replaceCurrentDeliveryInTransaction(
    input: { dispositivoId: number; marbete: ResolvedMarbete; enrollmentId: number | null; entregadoPor: string; actor: Actor; meta: Meta; serial?: string },
    otpId?: string,
  ): Promise<{ status: 200 | 201; body: AssignDeviceFromEnrollmentResponse }> {
    let current = await this.repo.findCurrentAssignmentByDispositivoForUpdate(input.dispositivoId);
    if (!current) {
      // The first snapshot may have missed a delivery returned by a concurrent
      // reassignment. A fresh statement gets a fresh READ COMMITTED snapshot.
      current = await this.repo.findCurrentAssignmentByDispositivoForUpdate(input.dispositivoId);
    }
    if (!current) return this.deliver({ ...input, ...(otpId ? { otpId } : {}) });
    if (current.marbete_id === input.marbete.marbete.id) return { status: 200, body: this.response(current, input, true) };
    const byMarbete = await this.repo.findCurrentAssignmentByMarbeteForUpdate(input.marbete.marbete.id);
    if (byMarbete) throw this.deny('deny.marbete_ya_asignado', 'marbete already assigned', 409);
    const returned = await this.repo.returnAssignment({ assignmentId: current.id, devueltoPor: input.entregadoPor, motivo: 'replaced' });
    if (!returned) throw AppError.internal();
    await this.writeAudit(input.actor, 'dispositivo.devuelto', returned, input.meta, otpId);
    return this.deliver({ ...input, ...(otpId ? { otpId } : {}), replacement: true });
  }

  async listByDispositivo(dispositivoId: number, page: { limit: number; offset: number }): Promise<AssignmentHistoryResponse> {
    const result = await this.repo.listAssignmentsByDispositivo(dispositivoId, page);
    return result;
  }

  private async deliver(input: {
    dispositivoId: number; marbete: ResolvedMarbete; enrollmentId: number | null;
    entregadoPor: string; actor: Actor; meta: Meta; serial?: string; otpId?: string; replacement?: boolean;
  }): Promise<{ status: 200 | 201; body: AssignDeviceFromEnrollmentResponse }> {
    const currentDevice = await this.repo.findCurrentAssignmentByDispositivo(input.dispositivoId);
    if (currentDevice && currentDevice.marbete_id === input.marbete.marbete.id) {
      return { status: 200, body: this.response(currentDevice, input, true) };
    }
    const currentMarbete = await this.repo.findCurrentAssignmentByMarbete(input.marbete.marbete.id);
    if (currentMarbete) throw this.deny('deny.marbete_ya_asignado', 'marbete already assigned', 409);
    if (currentDevice) throw this.deny('deny.equipo_ya_asignado', 'device already assigned', 409);
    let assignment: AssignmentRow;
    try {
      assignment = await this.repo.insertAssignment({ dispositivoId: input.dispositivoId,
        marbeteId: input.marbete.marbete.id, studentId: input.marbete.student?.id ?? null,
        enrollmentId: input.enrollmentId, entregadoPor: input.entregadoPor, altaPendiente: input.marbete.altaPendiente });
    } catch (error) {
      if (error instanceof AssignmentConflictError) {
        throw this.deny(error.slot === 'marbete' ? 'deny.marbete_ya_asignado' : 'deny.equipo_ya_asignado',
          error.slot === 'marbete' ? 'marbete already assigned' : 'device already assigned', 409);
      }
      throw error;
    }
    await this.writeAudit(input.actor, input.replacement ? 'dispositivo.entrega_reemplazada' : 'dispositivo.entregado', assignment, input.meta, input.otpId);
    return { status: 201, body: this.response(assignment, input) };
  }

  private response(row: AssignmentRow, input: { marbete: ResolvedMarbete; serial?: string }, already = false): AssignDeviceFromEnrollmentResponse {
    const result: AssignDeviceFromEnrollmentResponse = {
      asignacion: { id: row.id, estado: row.estado, entregado_en: row.entregado_en.toISOString(), devuelto_en: row.devuelto_en?.toISOString() ?? null },
      dispositivo: { id: row.dispositivo_id, serial_number: input.serial ?? '', brand: null, model: null, os_version: null, app_version: null, status: 'active', created_at: row.created_at.toISOString() },
      marbete: { id: input.marbete.marbete.id, public_uid: input.marbete.marbete.public_uid, status: input.marbete.marbete.status === 'active' ? 'active' : 'revoked' },
      alumno: { id: input.marbete.student?.id ?? row.student_id ?? 0, sis_id: input.marbete.student?.sis_id ?? null, canvas_user_id: input.marbete.student?.canvas_user_id ?? null, full_name: input.marbete.student?.full_name ?? null },
      alta_pendiente: input.marbete.altaPendiente,
    };
    if (already) result.already_assigned = true;
    return result;
  }

  private async requireAdminOtp(actor: Actor, scope: string, code: string | undefined): Promise<string> {
    if (actor.role !== undefined && actor.role !== 'admin') throw AppError.forbidden('admin_required');
    if (!code) throw AppError.badRequest('otp_code_required');
    const result = await this.otp.verify({ subject: actor.email, scope, code });
    if (!result.ok) throw AppError.unauthorized('otp_invalid');
    return result.otpId;
  }

  private deny(code: string, message: string, status: number): AppError { return new AppError(code, message, status); }

  private async writeAudit(actor: Actor, action: string, row: AssignmentRow, meta: Meta, otpId?: string): Promise<void> {
    await this.audit.write({ actorId: String(actor.id), actorEmail: actor.email, action: action as never,
      entityType: 'device_assignment', entityId: String(row.id), metadata: {
        assignment_id: row.id, dispositivo_id: row.dispositivo_id, marbete_id: row.marbete_id,
      }, otpId: otpId ?? null, ip: meta.ip ?? null, userAgent: meta.userAgent ?? null });
  }
}
