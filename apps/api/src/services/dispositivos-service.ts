/**
 * Dispositivos service: orchestrates repository calls, OTP verification
 * (via OtpClient), and audit writes (via AuditService).
 *
 * Mirrors marbetes-service.ts exactly, adapted to the dispositivos table
 * (which has no code hashing or student hydration — purely CRUD + audit).
 */
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '../lib/errors';
import { PgDispositivoRepo } from '../repositories/pg-dispositivos';
import { OtpClient } from './otp-client';
import { AuditService } from './audit-service';
import type {
  CreateDispositivoRequest,
  DeleteDispositivoRequest,
  ListDispositivosFilter,
  ListDispositivosResponse,
  DispositivoDetailResponse,
  UpdateDispositivoRequest,
} from '@quorum-backoffice/shared';

interface RequestMeta {
  ip?: string | null;
  userAgent?: string | null;
}

interface ServiceDeps {
  pool: pg.Pool;
  log: FastifyBaseLogger;
  otp: OtpClient;
}

const DESTRUCTIVE_ACTIONS = new Set([
  'dispositivo.create',
  'dispositivo.update',
  'dispositivo.revoke',
  'dispositivo.reactivate',
]);

export class DispositivosService {
  private readonly repo: PgDispositivoRepo;
  private readonly otp: OtpClient;
  private readonly log: FastifyBaseLogger;

  constructor(private readonly deps: ServiceDeps) {
    this.repo = new PgDispositivoRepo(deps.pool);
    this.otp = deps.otp;
    this.log = deps.log;
  }

  /**
   * Verify OTP against quorum-otp. Throws AppError on failure.
   * For non-destructive operations (list, detail) this is a no-op.
   */
  private async verifyOtp(
    actor: string,
    action: string,
    otpCode: string | undefined,
  ): Promise<{ otpId: string }> {
    if (!DESTRUCTIVE_ACTIONS.has(action)) return { otpId: 'noop' };
    if (!otpCode) {
      throw new AppError(
        'otp_required',
        'X-OTP-Code header missing; destructive operations require a single-use 6-char OTP.',
        401,
        { action },
      );
    }
    const r = await this.otp.verify({ subject: actor, scope: action, code: otpCode });
    if (!r.ok) {
      this.log.warn({ actor, action, reason: r.reason }, 'otp_verify_failed');
      throw new AppError('otp_invalid', `otp verify rejected: ${r.reason}`, 401, {
        action,
        reason: r.reason,
      });
    }
    return { otpId: r.otpId };
  }

  async list(filter: ListDispositivosFilter): Promise<ListDispositivosResponse> {
    const { rows, total } = await this.repo.list(filter);
    const items = rows.map((r) => this.toDetail(r));
    return { total, limit: filter.limit, offset: filter.offset, items };
  }

  async detail(id: number): Promise<DispositivoDetailResponse> {
    const row = await this.repo.findById(id);
    if (!row) throw AppError.notFound(`dispositivo ${id} not found`);
    return this.toDetail(row);
  }

  /**
   * Create a device, or reactivate it when the serial already exists in
   * `revoked` state (logical-delete model). A serial that exists in `active`
   * state is still a conflict, so the UNIQUE constraint keeps its meaning.
   *
   * Re-registration reuses the same row (stable id) and only refreshes
   * `status`/`revoked_at`/`revoked_reason` and the optional brand/model;
   * `created_at`/`created_by` are left untouched.
   */
  async create(
    actor: string,
    req: CreateDispositivoRequest,
    otpCode: string | undefined,
    meta: RequestMeta = {},
  ): Promise<DispositivoDetailResponse> {
    const otpResult = await this.verifyOtp(actor, 'dispositivo.create', otpCode);

    const existing = await this.repo.findBySerialNumber(req.serialNumber);
    if (existing) {
      if (existing.status === 'active') {
        throw AppError.conflict(`serial_number '${req.serialNumber}' already exists`);
      }
      const before = this.repo.toResponse(existing);
      const row = await this.repo.reactivate(existing.id, {
        brand: req.brand ?? null,
        model: req.model ?? null,
      });
      if (!row) throw AppError.conflict('dispositivo cannot be reactivated');

      const audit = new AuditService(this.deps.pool);
      await audit.write({
        actorId: actor,
        action: 'dispositivo.reactivate',
        entityType: 'dispositivo',
        entityId: String(row.id),
        beforeJson: before,
        afterJson: this.repo.toResponse(row),
        otpId: otpResult.otpId,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      });
      return this.toDetail(row);
    }

    let row;
    try {
      row = await this.repo.insert({
        serialNumber: req.serialNumber,
        brand: req.brand ?? null,
        model: req.model ?? null,
        createdBy: actor,
      });
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === '23505') {
        throw AppError.conflict(`serial_number '${req.serialNumber}' already exists`);
      }
      throw err;
    }

    const audit = new AuditService(this.deps.pool);
    await audit.write({
      actorId: actor,
      action: 'dispositivo.create',
      entityType: 'dispositivo',
      entityId: String(row.id),
      afterJson: this.repo.toResponse(row),
      otpId: otpResult.otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.toDetail(row);
  }

  /**
   * Registers (or reactivates) a device after the enrollment chain has ALREADY
   * authorized the caller.
   *
   * No operator OTP is verified here: the caller proved its authority with the
   * chain, and this method is only reachable from the enrollment service. The
   * audit row is written by that caller (`dispositivo.registrado`), not here, so
   * one human action produces exactly one audit entry.
   *
   * Idempotent by serial: an active row is returned untouched, a revoked row is
   * reactivated exactly like `create` does, and only a genuinely unknown serial
   * is inserted. No failure path ever puts the serial in the message (D9).
   */
  async registerFromEnrollment(
    input: { serialNumber: string; brand?: string; model?: string },
    actorId: string,
    _meta: RequestMeta = {},
  ): Promise<DispositivoDetailResponse> {
    const existing = await this.repo.findBySerialNumber(input.serialNumber);
    if (existing?.status === 'active') return this.toDetail(existing);
    if (existing) {
      const row = await this.repo.reactivate(existing.id, {
        brand: input.brand ?? null,
        model: input.model ?? null,
      });
      if (!row) throw AppError.conflict('dispositivo cannot be reactivated');
      return this.toDetail(row);
    }
    try {
      const row = await this.repo.insert({
        serialNumber: input.serialNumber,
        brand: input.brand ?? null,
        model: input.model ?? null,
        createdBy: actorId,
      });
      return this.toDetail(row);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        // Deliberately generic: the serial must never reach an error envelope.
        throw AppError.conflict('dispositivo registration conflict');
      }
      throw err;
    }
  }

  async update(
    actor: string,
    id: number,
    req: UpdateDispositivoRequest,
    otpCode: string | undefined,
    meta: RequestMeta = {},
  ): Promise<DispositivoDetailResponse> {
    const otpResult = await this.verifyOtp(actor, 'dispositivo.update', otpCode);

    const existing = await this.repo.findById(id);
    if (!existing) throw AppError.notFound(`dispositivo ${id} not found`);
    if (existing.status === 'revoked') throw AppError.conflict('cannot update a revoked dispositivo');

    const before = this.repo.toResponse(existing);
    const updated = await this.repo.update(id, { brand: req.brand, model: req.model });
    if (!updated) throw AppError.notFound(`dispositivo ${id} not found`);

    const audit = new AuditService(this.deps.pool);
    await audit.write({
      actorId: actor,
      action: 'dispositivo.update',
      entityType: 'dispositivo',
      entityId: String(updated.id),
      beforeJson: before,
      afterJson: this.repo.toResponse(updated),
      otpId: otpResult.otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.toDetail(updated);
  }

  async revoke(
    actor: string,
    id: number,
    req: DeleteDispositivoRequest,
    otpCode: string | undefined,
    meta: RequestMeta = {},
  ): Promise<DispositivoDetailResponse> {
    const otpResult = await this.verifyOtp(actor, 'dispositivo.revoke', otpCode);

    const existing = await this.repo.findById(id);
    if (!existing) throw AppError.notFound(`dispositivo ${id} not found`);
    if (existing.status === 'revoked') throw AppError.conflict('dispositivo already revoked');

    const before = this.repo.toResponse(existing);
    const row = await this.repo.softRevoke(id, req.reason);
    if (!row) throw AppError.conflict('dispositivo cannot be revoked (already revoked)');

    const audit = new AuditService(this.deps.pool);
    await audit.write({
      actorId: actor,
      action: 'dispositivo.revoke',
      entityType: 'dispositivo',
      entityId: String(row.id),
      beforeJson: before,
      afterJson: this.repo.toResponse(row),
      otpId: otpResult.otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.toDetail(row);
  }

  /**
   * Logical-delete model: un-revoke a revoked device back to `active`.
   * Bodyless (mirrors `unassign`): the device id alone identifies the row.
   * Rejects a no-op with 409 so admins cannot burn an OTP without a state
   * change. Only `status`/`revoked_at`/`revoked_reason` are flipped.
   */
  async reactivate(
    actor: string,
    id: number,
    otpCode: string | undefined,
    meta: RequestMeta = {},
  ): Promise<DispositivoDetailResponse> {
    const otpResult = await this.verifyOtp(actor, 'dispositivo.reactivate', otpCode);

    const existing = await this.repo.findById(id);
    if (!existing) throw AppError.notFound(`dispositivo ${id} not found`);
    if (existing.status === 'active') throw AppError.conflict('dispositivo is already active');

    const before = this.repo.toResponse(existing);
    const row = await this.repo.reactivate(id, {});
    if (!row) throw AppError.conflict('dispositivo cannot be reactivated');

    const audit = new AuditService(this.deps.pool);
    await audit.write({
      actorId: actor,
      action: 'dispositivo.reactivate',
      entityType: 'dispositivo',
      entityId: String(row.id),
      beforeJson: before,
      afterJson: this.repo.toResponse(row),
      otpId: otpResult.otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.toDetail(row);
  }

  private toDetail(
    row: import('../repositories/pg-dispositivos').DispositivoRow,
  ): DispositivoDetailResponse {
    return this.repo.toResponse(row);
  }
}