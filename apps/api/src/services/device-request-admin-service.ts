/**
 * Device-request administration service — the operator-facing half of the flow.
 *
 * Contract: `odd/tasks/mfa-device-requests-push.md` (S8–S11).
 *
 *   GET  /api/v1/mfa/device-requests            — the queue (filters + paging)
 *   POST /api/v1/mfa/device-requests/{id}/approve
 *   POST /api/v1/mfa/device-requests/{id}/reject
 *
 * Approval is ONE transaction (S11.8):
 *
 *   1. the device enters the approved-device allowlist (created, or reactivated
 *      when the serial exists in the `revoked` state);
 *   2. it is bound to the student through the marbete that asked for it, as the
 *      current `device_assignments` delivery. When the marbete is still
 *      delivered to another device (a revoked device whose delivery was never
 *      returned), that current delivery is returned as `devuelto` + motivo
 *      `replaced` and the new device takes the marbete in the same transaction
 *      (S4/S5 reassignment semantics);
 *   3. the request flips to `approved` with `decided_by` / `decided_at`;
 *   4. the transition lands in `device_request_events` and in the audit log.
 *
 * If any step fails the whole decision rolls back: an allowlist row without its
 * request decision (or the reverse) would be an unrecoverable inconsistency and
 * MFA would answer `deny.device_not_bound_to_student`.
 *
 * Idempotency: deciding again in the SAME direction answers 200 with the final
 * state (the acceptance case "two simultaneous approvals: one wins, the other
 * receives the final state"). Deciding in the opposite direction, or deciding a
 * request that expired while the operator was looking at it, answers
 * `409 deny.request_already_decided` with the current status in `details`.
 */
import type pg from 'pg';
import { DEVICE_REQUEST_DECISION_OTP_SCOPE } from '@quorum-backoffice/shared';
import { AppError } from '../lib/errors';
import { AuditService } from '../services/audit-service';
import { OtpClient } from './otp-client';
import {
  PgDeviceRequestRepo,
  type DeviceRequestAdminRow,
  type DeviceRequestRow,
  type EffectiveDeviceRequestStatus,
  type ListDeviceRequestsRepoFilter,
} from '../repositories/pg-device-requests';
import { PgDispositivoRepo, type DispositivoRow } from '../repositories/pg-dispositivos';
import { DEVICE_REQUEST_MESSAGES, type DeviceRequestLogger } from './mfa-device-request-service';
import {
  DeviceRevokedPushService,
  type DeviceRevokedPushLike,
} from './device-revoked-push-service';

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** The narrow write surface the approve path needs on `dispositivos`. */
export interface DispositivoWriteRepoLike {
  findBySerialNumber(serialNumber: string): Promise<DispositivoRow | null>;
  insert(args: {
    serialNumber: string;
    brand: string | null;
    model: string | null;
    createdBy: string;
  }): Promise<DispositivoRow>;
  reactivate(
    id: number,
    args: { brand?: string | null; model?: string | null },
  ): Promise<DispositivoRow | null>;
  findById?(id: number): Promise<DispositivoRow | null>;
  softRevoke?(id: number, reason: string): Promise<DispositivoRow | null>;
  toResponse?(row: DispositivoRow): unknown;
}

/** The narrow read/write surface the queue and the decisions need. */
export interface DeviceRequestAdminRepoLike {
  findByRequestId(requestId: string): Promise<DeviceRequestRow | null>;
  list(filter: ListDeviceRequestsRepoFilter): Promise<{
    rows: DeviceRequestAdminRow[];
    total: number;
  }>;
  decide(args: {
    requestId: string;
    decision: 'approve' | 'reject';
    decidedBy: string;
    rejectReason: string | null;
    rejectComment: string | null;
    dispositivoId: number | null;
  }): Promise<DeviceRequestRow | null>;
  assignDevice(args: {
    dispositivoId: number;
    marbeteId: number;
    studentId: number | null;
    actor: string;
  }): Promise<{ id: number; marbete_id: number; student_id: number | null } | null>;
  findCurrentAssignment?(
    dispositivoId: number,
  ): Promise<{ id: number; marbete_id: number; student_id: number | null } | null>;
  findCurrentAssignmentByMarbete?(
    marbeteId: number,
  ): Promise<{ id: number; dispositivo_id: number; student_id: number | null } | null>;
  returnAssignment?(args: {
    assignmentId: number;
    devueltoPor: string;
    motivo: string;
  }): Promise<{
    id: number;
    dispositivo_id: number;
    marbete_id: number;
    student_id: number | null;
  } | null>;
  findApprovedByMarbeteExcludingSerial?(args: {
    marbeteId: number;
    serialNumber: string;
  }): Promise<DeviceRequestRow[]>;
  expireApprovedRequest?(requestId: string): Promise<DeviceRequestRow | null>;
  lockSerial?(serialNumber: string): Promise<void>;
  insertEvent(args: {
    requestId: string;
    fromStatus: EffectiveDeviceRequestStatus | null;
    toStatus: EffectiveDeviceRequestStatus;
    actorId: string | null;
    comment: string | null;
  }): Promise<void>;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface DeviceRequestAdminListFilter {
  status?: EffectiveDeviceRequestStatus | undefined;
  marbeteCodeHash?: string | undefined;
  serialNumber?: string | undefined;
  studentId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  page: number;
  pageSize: number;
}

export interface DeviceRequestAdminListItem {
  request_id: string;
  status: EffectiveDeviceRequestStatus;
  requested_at: string;
  decided_at: string | null;
  expires_at: string | null;
  decided_by: string | null;
  reject_reason: string | null;
  reject_comment: string | null;
  marbete_public_uid: string | null;
  student: { student_id: string; name: string | null; matricula: string | null } | null;
  device: {
    serial_number: string;
    brand: string | null;
    model: string | null;
    os_version: string | null;
    app_version: string | null;
  };
}

export interface DeviceRequestAdminListResult {
  items: DeviceRequestAdminListItem[];
  page: number;
  page_size: number;
  total: number;
}

export interface DeviceRequestDecisionInput {
  rejectReason: string | null;
  rejectComment: string | null;
  comment: string | null;
  otpCode: string | undefined;
}

export interface DeviceRequestAdminMeta {
  ip?: string | null;
  userAgent?: string | null;
}

export interface DeviceRequestDecisionResult {
  requestId: string;
  status: 'approved' | 'rejected';
  requestedAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
  expiresAt: null;
  rejectReason: string | null;
  rejectComment: string | null;
  dispositivoId: number | null;
}

export interface DeviceRequestAdminDeps {
  pool: pg.Pool;
  tx: <T>(fn: (client: pg.PoolClient) => Promise<T>) => Promise<T>;
  log: DeviceRequestLogger;
  otp: OtpClient;
  repoFactory?: (client: pg.Pool | pg.PoolClient) => DeviceRequestAdminRepoLike;
  dispositivoRepoFactory?: (client: pg.Pool | pg.PoolClient) => DispositivoWriteRepoLike;
  /** Immediate push on devices revoked by a marbete reassignment. */
  deviceRevokedPush?: DeviceRevokedPushLike | null;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class DeviceRequestAdminService {
  private readonly pool: pg.Pool;
  private readonly tx: <T>(fn: (client: pg.PoolClient) => Promise<T>) => Promise<T>;
  private readonly log: DeviceRequestLogger;
  private readonly otp: OtpClient;
  private readonly repoFactory: (client: pg.Pool | pg.PoolClient) => DeviceRequestAdminRepoLike;
  private readonly dispositivoRepoFactory: (
    client: pg.Pool | pg.PoolClient,
  ) => DispositivoWriteRepoLike;
  private readonly deviceRevokedPush: DeviceRevokedPushLike | null;

  constructor(deps: DeviceRequestAdminDeps) {
    this.pool = deps.pool;
    this.tx = deps.tx;
    this.log = deps.log;
    this.otp = deps.otp;
    this.repoFactory = deps.repoFactory ?? ((client) => new PgDeviceRequestRepo(client));
    this.dispositivoRepoFactory =
      deps.dispositivoRepoFactory ?? ((client) => new PgDispositivoRepo(client));
    this.deviceRevokedPush =
      deps.deviceRevokedPush === undefined
        ? new DeviceRevokedPushService({ db: deps.pool, log: deps.log })
        : deps.deviceRevokedPush;
  }

  /** The administrator queue, newest first (S8). */
  async list(filter: DeviceRequestAdminListFilter): Promise<DeviceRequestAdminListResult> {
    const repo = this.repoFactory(this.pool);
    const { rows, total } = await repo.list({
      status: filter.status,
      marbeteCodeHash: filter.marbeteCodeHash,
      serialNumber: filter.serialNumber,
      studentId: filter.studentId,
      from: filter.from,
      to: filter.to,
      limit: filter.pageSize,
      offset: (filter.page - 1) * filter.pageSize,
    });

    return {
      items: rows.map((row) => this.toListItem(row)),
      page: filter.page,
      page_size: filter.pageSize,
      total,
    };
  }

  /** Approve a pending (or already approved) request. */
  async approve(
    requestId: string,
    input: { comment: string | null; otpCode: string | undefined },
    actor: string,
    meta: DeviceRequestAdminMeta = {},
  ): Promise<DeviceRequestDecisionResult> {
    return this.decide(
      'approve',
      requestId,
      {
        rejectReason: null,
        rejectComment: null,
        comment: input.comment ?? null,
        otpCode: input.otpCode,
      },
      actor,
      meta,
    );
  }

  /** Reject a pending (or already rejected) request. */
  async reject(
    requestId: string,
    input: { rejectReason: string; rejectComment: string | null; otpCode: string | undefined },
    actor: string,
    meta: DeviceRequestAdminMeta = {},
  ): Promise<DeviceRequestDecisionResult> {
    return this.decide(
      'reject',
      requestId,
      {
        rejectReason: input.rejectReason,
        rejectComment: input.rejectComment ?? null,
        comment: input.rejectComment ?? null,
        otpCode: input.otpCode,
      },
      actor,
      meta,
    );
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async decide(
    decision: 'approve' | 'reject',
    requestId: string,
    input: DeviceRequestDecisionInput,
    actor: string,
    meta: DeviceRequestAdminMeta,
  ): Promise<DeviceRequestDecisionResult> {
    const repo = this.repoFactory(this.pool);
    const existing = await repo.findByRequestId(requestId);
    if (!existing) {
      throw new AppError('deny.request_unknown', DEVICE_REQUEST_MESSAGES.requestUnknown, 404);
    }

    const wanted: 'approved' | 'rejected' = decision === 'approve' ? 'approved' : 'rejected';
    if (existing.status === wanted) {
      // Same-direction decision: idempotent, answer the final state.
      return this.toDecisionResult(existing, existing.device_id);
    }
    if (existing.status !== 'pending') {
      throw new AppError('deny.request_already_decided', 'La solicitud ya fue decidida.', 409, {
        status: existing.status,
      });
    }

    // The operator OTP is verified BEFORE the transaction opens: it is a
    // network call to quorum-otp and must not hold a database transaction.
    const otpId = await this.verifyOtp(actor, input.otpCode);

    const revokedDeviceIds: number[] = [];
    try {
      const result = await this.tx((client) =>
        this.applyDecisionInTx(
          client,
          decision,
          existing,
          input,
          actor,
          otpId,
          meta,
          revokedDeviceIds,
        ),
      );
      try {
        if (revokedDeviceIds.length > 0) {
          await this.deviceRevokedPush?.notify(revokedDeviceIds);
        }
        if (decision === 'approve' && result.dispositivoId !== null) {
          if (existing.fcm_token) {
            await this.deviceRevokedPush?.notifyApproved?.(
              [result.dispositivoId], result.requestId, existing.fcm_token,
            );
          } else {
            await this.deviceRevokedPush?.notifyApproved?.([result.dispositivoId], result.requestId);
          }
        } else if (decision === 'reject') {
          await this.deviceRevokedPush?.notifyRejected?.(existing.fcm_token, result.requestId);
        }
      } catch (pushError) {
        this.log.warn({ err: (pushError as Error)?.message }, 'device_request_push_failed');
      }
      return result;
    } catch (error) {
      // A concurrent delivery can still claim the marbete between the read and
      // the insert: that is a known business conflict (409), never a 500.
      if (isMarbeteAssignedConflict(error)) {
        throw new AppError(
          'deny.marbete_ya_asignado',
          DEVICE_REQUEST_MESSAGES.marbeteAlreadyAssigned,
          409,
        );
      }
      throw error;
    }
  }

  /**
   * The transactional half of a decision, without re-verifying the OTP.
   *
   * `DispositivosService.reactivate` uses it: reactivating a device in the
   * backoffice IS the operator decision for the pending request of that serial,
   * so both surfaces write the same rows (allowlist, binding, request, event
   * and audit) instead of one of them silently leaving the request pending.
   */
  async approvePendingInTx(args: {
    client: pg.PoolClient;
    request: DeviceRequestRow;
    actor: string;
    otpId: string;
    comment: string | null;
    meta: DeviceRequestAdminMeta;
    revokedDeviceIds?: number[];
  }): Promise<DeviceRequestDecisionResult> {
    if (args.request.status !== 'pending') {
      throw new AppError('deny.request_already_decided', 'La solicitud ya fue decidida.', 409, {
        status: args.request.status,
      });
    }
    return this.applyDecisionInTx(
      args.client,
      'approve',
      args.request,
      { rejectReason: null, rejectComment: null, comment: args.comment, otpCode: undefined },
      args.actor,
      args.otpId,
      args.meta,
      args.revokedDeviceIds ?? [],
    );
  }

  private async applyDecisionInTx(
    client: pg.PoolClient,
    decision: 'approve' | 'reject',
    existing: DeviceRequestRow,
    input: DeviceRequestDecisionInput,
    actor: string,
    otpId: string,
    meta: DeviceRequestAdminMeta,
    revokedDeviceIds: number[] = [],
  ): Promise<DeviceRequestDecisionResult> {
    const requestId = existing.request_id;
    const wanted: 'approved' | 'rejected' = decision === 'approve' ? 'approved' : 'rejected';
    const txRepo = this.repoFactory(client);
    await txRepo.lockSerial?.(existing.serial_number);
    let dispositivoId: number | null = null;

    if (decision === 'approve') {
      // Serialize against the delivery flow so two approvals (or an approval
      // racing a backoffice reassignment) cannot both claim the marbete.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `device-assignment-marbete:${existing.marbete_id}`,
      ]);
      dispositivoId = await this.promoteDevice(client, existing, actor);
      const superseded = await this.supersedeCurrentDeliveryOfMarbete(
        client,
        txRepo,
        existing,
        dispositivoId,
        actor,
        otpId,
        meta,
        revokedDeviceIds,
      );
      const assignment = await txRepo.assignDevice({
        dispositivoId,
        marbeteId: existing.marbete_id,
        studentId: existing.student_id,
        actor,
      });
      if (!assignment || assignment.marbete_id !== existing.marbete_id) {
        throw new AppError(
          'deny.device_already_bound',
          DEVICE_REQUEST_MESSAGES.deviceAlreadyBound,
          409,
        );
      }
      if (superseded) {
        const audit = new AuditService(client as unknown as pg.Pool);
        await audit.write({
          actorId: actor,
          action: 'dispositivo.entrega_reemplazada',
          entityType: 'device_assignment',
          entityId: String(assignment.id),
          metadata: {
            assignment_id: assignment.id,
            dispositivo_id: dispositivoId,
            marbete_id: existing.marbete_id,
          },
          otpId,
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        });
      }
      await this.supersedePriorDeviceApprovals(
        client,
        txRepo,
        existing,
        dispositivoId,
        actor,
        otpId,
        meta,
        revokedDeviceIds,
      );
    }

    const decided = await txRepo.decide({
      requestId,
      decision,
      decidedBy: actor,
      rejectReason: decision === 'reject' ? input.rejectReason : null,
      rejectComment: decision === 'reject' ? input.rejectComment : null,
      dispositivoId,
    });
    if (!decided) {
      // Lost the compare-and-set: another operator decided first, or the
      // request expired while this one was open. Re-read to report the real
      // state instead of guessing.
      const current = await txRepo.findByRequestId(requestId);
      if (current && current.status === wanted) {
        return this.toDecisionResult(current, current.device_id);
      }
      throw new AppError('deny.request_already_decided', 'La solicitud ya fue decidida.', 409, {
        status: current?.status ?? 'expired',
      });
    }

    await txRepo.insertEvent({
      requestId: decided.request_id,
      fromStatus: 'pending',
      toStatus: wanted,
      actorId: actor,
      comment: input.comment,
    });

    const audit = new AuditService(client as unknown as pg.Pool);
    await audit.write({
      actorId: actor,
      action: decision === 'approve' ? 'device_request.approve' : 'device_request.reject',
      entityType: 'device_request',
      entityId: decided.request_id,
      afterJson: {
        status: decided.status,
        dispositivo_id: dispositivoId,
        reject_reason: decided.reject_reason,
      },
      otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });

    return this.toDecisionResult(decided, dispositivoId);
  }

  /**
   * Approving a revoked device whose marbete is still delivered to another
   * device (typically a revoked device whose delivery was never returned) is a
   * reassignment (S4/S5): the previous delivery stays as history with
   * `devuelto` + motivo `replaced`, and the newly approved device takes the
   * marbete in the same transaction.
   *
   * The device already delivered to a different marbete is left untouched so
   * `assignDevice` still answers `deny.device_already_bound`.
   */
  private async supersedeCurrentDeliveryOfMarbete(
    client: pg.PoolClient,
    txRepo: DeviceRequestAdminRepoLike,
    request: DeviceRequestRow,
    dispositivoId: number,
    actor: string,
    otpId: string,
    meta: DeviceRequestAdminMeta,
    revokedDeviceIds: number[] = [],
  ): Promise<boolean> {
    const currentForDevice = txRepo.findCurrentAssignment
      ? await txRepo.findCurrentAssignment(dispositivoId)
      : null;
    if (currentForDevice) return false;
    const occupied = txRepo.findCurrentAssignmentByMarbete
      ? await txRepo.findCurrentAssignmentByMarbete(request.marbete_id)
      : null;
    if (!occupied || occupied.dispositivo_id === dispositivoId) return false;
    const returned = txRepo.returnAssignment
      ? await txRepo.returnAssignment({
          assignmentId: occupied.id,
          devueltoPor: actor,
          motivo: 'replaced',
        })
      : null;
    if (!returned) {
      throw new AppError(
        'deny.marbete_ya_asignado',
        DEVICE_REQUEST_MESSAGES.marbeteAlreadyAssigned,
        409,
      );
    }
    const audit = new AuditService(client as unknown as pg.Pool);
    await audit.write({
      actorId: actor,
      action: 'dispositivo.devuelto',
      entityType: 'device_assignment',
      entityId: String(returned.id),
      metadata: {
        assignment_id: returned.id,
        dispositivo_id: returned.dispositivo_id,
        marbete_id: returned.marbete_id,
      },
      otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    const dispositivos = this.dispositivoRepoFactory(client);
    const previous = await dispositivos.findById?.(returned.dispositivo_id);
    if (previous?.status === 'active' && dispositivos.softRevoke) {
      const revoked = await dispositivos.softRevoke(previous.id, 'marbete_reasignado');
      if (revoked) {
        revokedDeviceIds.push(revoked.id);
        await audit.write({
          actorId: actor,
          action: 'dispositivo.revoke',
          entityType: 'dispositivo',
          entityId: String(revoked.id),
          beforeJson: dispositivos.toResponse?.(previous),
          afterJson: dispositivos.toResponse?.(revoked),
          otpId,
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        });
      }
    }
    return true;
  }

  /**
   * A marbete must keep a single approved device. When a request is approved,
   * any other approved request for the same marbete is expired and its device
   * revoked if it is still active and not in use with another marbete.
   */
  private async supersedePriorDeviceApprovals(
    client: pg.PoolClient,
    txRepo: DeviceRequestAdminRepoLike,
    request: DeviceRequestRow,
    dispositivoId: number,
    actor: string,
    otpId: string,
    meta: DeviceRequestAdminMeta,
    revokedDeviceIds: number[] = [],
  ): Promise<void> {
    if (!txRepo.findApprovedByMarbeteExcludingSerial || !txRepo.expireApprovedRequest) return;
    const others = await txRepo.findApprovedByMarbeteExcludingSerial({
      marbeteId: request.marbete_id,
      serialNumber: request.serial_number,
    });
    const dispositivos = this.dispositivoRepoFactory(client);
    const audit = new AuditService(client as unknown as pg.Pool);
    for (const other of others) {
      const expired = await txRepo.expireApprovedRequest(other.request_id);
      if (!expired) continue;
      await txRepo.insertEvent({
        requestId: expired.request_id,
        fromStatus: 'approved',
        toStatus: 'expired',
        actorId: actor,
        comment: null,
      });
      await audit.write({
        actorId: actor,
        action: 'device_request.expire',
        entityType: 'device_request',
        entityId: expired.request_id,
        metadata: {
          from_status: 'approved',
          to_status: 'expired',
          superseded_by: request.request_id,
        },
        otpId,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      });
      const otherDevice =
        other.device_id !== null && dispositivos.findById
          ? await dispositivos.findById(other.device_id)
          : await dispositivos.findBySerialNumber(other.serial_number);
      if (!otherDevice || otherDevice.id === dispositivoId) continue;
      const current = txRepo.findCurrentAssignment
        ? await txRepo.findCurrentAssignment(otherDevice.id)
        : null;
      if (current) {
        if (current.marbete_id !== request.marbete_id || !txRepo.returnAssignment) continue;
        const returned = await txRepo.returnAssignment({
          assignmentId: current.id,
          devueltoPor: actor,
          motivo: 'replaced',
        });
        if (!returned) continue;
        await audit.write({
          actorId: actor,
          action: 'dispositivo.devuelto',
          entityType: 'device_assignment',
          entityId: String(returned.id),
          metadata: {
            assignment_id: returned.id,
            dispositivo_id: returned.dispositivo_id,
            marbete_id: returned.marbete_id,
          },
          otpId,
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        });
      }
      if (otherDevice.status !== 'active' || !dispositivos.softRevoke) continue;
      const revoked = await dispositivos.softRevoke(otherDevice.id, 'marbete_reasignado');
      if (!revoked) continue;
      revokedDeviceIds.push(revoked.id);
      await audit.write({
        actorId: actor,
        action: 'dispositivo.revoke',
        entityType: 'dispositivo',
        entityId: String(revoked.id),
        beforeJson: dispositivos.toResponse?.(otherDevice),
        afterJson: dispositivos.toResponse?.(revoked),
        otpId,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      });
    }
  }

  private toDecisionResult(
    row: DeviceRequestRow,
    dispositivoId: number | null,
  ): DeviceRequestDecisionResult {
    const status: 'approved' | 'rejected' = row.status === 'approved' ? 'approved' : 'rejected';
    return {
      requestId: row.request_id,
      status,
      requestedAt: row.requested_at,
      decidedAt: row.decided_at,
      decidedBy: row.decided_by,
      expiresAt: null,
      rejectReason: status === 'rejected' ? row.reject_reason : null,
      rejectComment: status === 'rejected' ? row.reject_comment : null,
      dispositivoId: dispositivoId ?? row.device_id,
    };
  }

  private toListItem(row: DeviceRequestAdminRow): DeviceRequestAdminListItem {
    const studentId = row.student_sis_id ?? row.student_canvas_user_id ?? null;
    const decided = row.status === 'approved' || row.status === 'rejected';
    return {
      request_id: row.request_id,
      status: row.status,
      requested_at: row.requested_at.toISOString(),
      decided_at: row.decided_at ? row.decided_at.toISOString() : null,
      expires_at: decided ? null : row.expires_at.toISOString(),
      decided_by: row.decided_by,
      reject_reason: row.reject_reason,
      reject_comment: row.reject_comment,
      marbete_public_uid: row.marbete_public_uid,
      student:
        studentId === null
          ? null
          : {
              student_id: studentId,
              name: row.student_full_name,
              matricula: row.student_sis_id,
            },
      device: {
        serial_number: row.serial_number,
        brand: row.brand,
        model: row.model,
        os_version: row.os_version,
        app_version: row.app_version,
      },
    };
  }

  /**
   * Put the requested device into the approved-device allowlist and return its
   * id. A serial that already exists in the `revoked` state is reactivated (the
   * logical-delete model of `dispositivos-service.ts`); an already `active` row
   * is reused unchanged.
   */
  private async promoteDevice(
    client: pg.PoolClient,
    request: DeviceRequestRow,
    actor: string,
  ): Promise<number> {
    const dispositivos = this.dispositivoRepoFactory(client);

    const existing = await dispositivos.findBySerialNumber(request.serial_number);
    if (existing && existing.status === 'active') {
      return existing.id;
    }
    if (existing) {
      const reactivated = await dispositivos.reactivate(existing.id, {
        brand: request.brand,
        model: request.model,
      });
      if (!reactivated) {
        throw AppError.conflict('device could not be reactivated');
      }
      return reactivated.id;
    }

    try {
      const inserted = await dispositivos.insert({
        serialNumber: request.serial_number,
        brand: request.brand,
        model: request.model,
        createdBy: actor,
      });
      return inserted.id;
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === '23505') {
        throw new AppError(
          'deny.device_already_bound',
          DEVICE_REQUEST_MESSAGES.deviceAlreadyBound,
          409,
        );
      }
      throw err;
    }
  }

  /**
   * Verify the operator OTP against quorum-otp. Mirrors the destructive
   * surfaces: a missing code is `otp_required`, a rejected one is
   * `otp_invalid`. The transport detail never leaks.
   */
  private async verifyOtp(actor: string, otpCode: string | undefined): Promise<string> {
    if (!otpCode) {
      throw new AppError(
        'otp_required',
        'X-OTP-Code header missing; deciding a device request requires a single-use 6-char OTP.',
        401,
        { action: DEVICE_REQUEST_DECISION_OTP_SCOPE },
      );
    }
    const r = await this.otp.verify({
      subject: actor,
      scope: DEVICE_REQUEST_DECISION_OTP_SCOPE,
      code: otpCode,
    });
    if (!r.ok) {
      this.log.warn({ actor, reason: r.reason }, 'device_request_otp_verify_failed');
      throw new AppError('otp_invalid', `otp verify rejected: ${r.reason}`, 401, {
        action: DEVICE_REQUEST_DECISION_OTP_SCOPE,
        reason: r.reason,
      });
    }
    return r.otpId;
  }
}

/** The only unique/deadlock outcomes a concurrent delivery can raise here. */
function isMarbeteAssignedConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { code?: string; constraint?: string };
  if (e.code === '40P01') return true;
  return e.code === '23505' && e.constraint === 'uq_device_assignments_current_marbete';
}
