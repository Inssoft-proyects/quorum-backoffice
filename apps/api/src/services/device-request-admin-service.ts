/**
 * Device-request administration service — the operator-facing half of
 * the flow.
 *
 * The student app can only OPEN a request; it can never decide it.
 * This service owns the two operator surfaces:
 *
 *   - `GET  /api/v1/mfa/device-requests` — the queue (optional status
 *     filter, paginated). The list carries the marbete PUBLIC uid, the
 *     device serial and the device metadata the student sent, so the
 *     operator can recognise both the student and the device. The
 *     marbete CODE is never part of the read model.
 *   - `POST /api/v1/mfa/device-requests/:request_id/decision` — approve
 *     or reject a `pending` request.
 *
 * Decision semantics:
 *
 *   - approve → the device enters the approved-device allowlist: the
 *     `dispositivos` row is created (or reactivated when the serial
 *     already exists in the `revoked` state, reusing the logical-delete
 *     model of `dispositivos-service.ts`) and the request flips to
 *     `approved`.
 *   - reject  → the request flips to `rejected` and the operator's
 *     reason (mandatory) and comment (optional) are stored verbatim.
 *     They are already redacted by the operator: the service never
 *     rewrites them.
 *
 * Both the allowlist row and the request decision are written in ONE
 * transaction: a device that entered the allowlist without a matching
 * `approved` request (or the other way round) would be an
 * unrecoverable inconsistency.
 *
 * The decision is a privileged action and therefore requires the
 * operator's single-use OTP (scope `device_request.decide`), exactly
 * like the destructive device/marbete surfaces.
 */
import type pg from 'pg';
import { AppError } from '../lib/errors';
import { AuditService } from '../services/audit-service';
import { OtpClient } from './otp-client';
import {
  PgDeviceRequestRepo,
  type DeviceRequestAdminRow,
  type DeviceRequestRow,
} from '../repositories/pg-device-requests';
import { PgDispositivoRepo, type DispositivoRow } from '../repositories/pg-dispositivos';
import { DEVICE_REQUEST_DECISION_OTP_SCOPE } from '@quorum-backoffice/shared';
import type { DeviceRequestLogger } from './mfa-device-request-service';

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
}

/** The narrow read/write surface the queue needs on `device_requests`. */
export interface DeviceRequestAdminRepoLike {
  findByRequestId(requestId: string): Promise<DeviceRequestRow | null>;
  list(filter: {
    status: 'pending' | 'approved' | 'rejected' | undefined;
    limit: number;
    offset: number;
  }): Promise<{ rows: DeviceRequestAdminRow[]; total: number }>;
  decide(args: {
    requestId: string;
    decision: 'approve' | 'reject';
    decidedBy: string;
    rejectReason: string | null;
    rejectComment: string | null;
  }): Promise<DeviceRequestRow | null>;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface DeviceRequestDecisionInput {
  decision: 'approve' | 'reject';
  rejectReason: string | null;
  rejectComment: string | null;
  otpCode: string | undefined;
}

export interface DeviceRequestAdminMeta {
  ip?: string | null;
  userAgent?: string | null;
}

export interface DeviceRequestDecisionResult {
  requestId: string;
  status: 'approved' | 'rejected';
  decidedAt: Date | null;
  dispositivoId: number | null;
}

export interface DeviceRequestAdminDeps {
  /**
   * The pool-like client used for the reads that happen OUTSIDE the
   * transaction (the request lookup). The API decorates the instance
   * with `app.pg`, whose `query` signature matches `pg.Pool`.
   */
  pool: pg.Pool;
  /**
   * Transaction runner. The API exposes `app.pg.tx(fn)`, which opens a
   * client, runs the callback inside BEGIN/COMMIT and releases it. The
   * device-row write and the request decision MUST land together, so
   * the whole decision runs inside this callback.
   */
  tx: <T>(fn: (client: pg.PoolClient) => Promise<T>) => Promise<T>;
  log: DeviceRequestLogger;
  otp: OtpClient;
  repoFactory?: (client: pg.Pool | pg.PoolClient) => DeviceRequestAdminRepoLike;
  dispositivoRepoFactory?: (client: pg.Pool | pg.PoolClient) => DispositivoWriteRepoLike;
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

  constructor(deps: DeviceRequestAdminDeps) {
    this.pool = deps.pool;
    this.tx = deps.tx;
    this.log = deps.log;
    this.otp = deps.otp;
    this.repoFactory = deps.repoFactory ?? ((client) => new PgDeviceRequestRepo(client));
    this.dispositivoRepoFactory =
      deps.dispositivoRepoFactory ?? ((client) => new PgDispositivoRepo(client));
  }

  /**
   * The administrator queue, newest first.
   */
  async list(filter: {
    status: 'pending' | 'approved' | 'rejected' | undefined;
    limit: number;
    offset: number;
  }): Promise<{
    total: number;
    limit: number;
    offset: number;
    items: {
      request_id: string;
      serial_number: string;
      brand: string | null;
      model: string | null;
      os_version: string | null;
      app_version: string | null;
      status: 'pending' | 'approved' | 'rejected';
      requested_at: string;
      decided_at: string | null;
      decided_by: string | null;
      reject_reason: string | null;
      reject_comment: string | null;
      marbete_public_uid: string;
    }[];
  }> {
    const repo = this.repoFactory(this.pool);
    const { rows, total } = await repo.list(filter);
    return {
      total,
      limit: filter.limit,
      offset: filter.offset,
      items: rows.map((r) => ({
        request_id: r.request_id,
        serial_number: r.serial_number,
        brand: r.brand,
        model: r.model,
        os_version: r.os_version,
        app_version: r.app_version,
        status: r.status,
        requested_at: r.requested_at.toISOString(),
        decided_at: r.decided_at ? r.decided_at.toISOString() : null,
        decided_by: r.decided_by,
        reject_reason: r.reject_reason,
        reject_comment: r.reject_comment,
        marbete_public_uid: r.marbete_public_uid,
      })),
    };
  }

  /**
   * Decide a `pending` request.
   *
   * Throws `AppError`:
   *   - `deny.request_unknown` (404) — unknown request id.
   *   - `conflict` (409) — the request was already decided.
   *   - `otp_required` / `otp_invalid` (401) — operator OTP missing or
   *     rejected by quorum-otp.
   *   - `validation_error` (400) — a rejection without a reason.
   */
  async decide(
    requestId: string,
    input: DeviceRequestDecisionInput,
    actor: string,
    meta: DeviceRequestAdminMeta = {},
  ): Promise<DeviceRequestDecisionResult> {
    const repo = this.repoFactory(this.pool);

    const existing = await repo.findByRequestId(requestId);
    if (!existing) {
      throw new AppError('deny.request_unknown', 'device request unknown', 404);
    }
    if (existing.status !== 'pending') {
      throw AppError.conflict('device request was already decided');
    }
    if (input.decision === 'reject' && !input.rejectReason) {
      throw new AppError(
        'validation_error',
        'reject_reason is required to reject a device request',
        400,
      );
    }

    // The operator OTP is verified BEFORE the transaction opens: it is a
    // network call to quorum-otp and must not hold a DB transaction.
    const otpId = await this.verifyOtp(actor, input.otpCode);

    return this.tx(async (client) => {
      const txRepo = this.repoFactory(client);
      let dispositivoId: number | null = null;

      if (input.decision === 'approve') {
        dispositivoId = await this.promoteDevice(client, existing, actor);
      }

      const decided = await txRepo.decide({
        requestId,
        decision: input.decision,
        decidedBy: actor,
        rejectReason: input.decision === 'reject' ? input.rejectReason : null,
        rejectComment: input.decision === 'reject' ? input.rejectComment : null,
      });
      if (!decided) {
        throw AppError.conflict('device request was already decided');
      }

      const audit = new AuditService(client);
      await audit.write({
        actorId: actor,
        action:
          input.decision === 'approve' ? 'device_request.approve' : 'device_request.reject',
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

      return {
        requestId: decided.request_id,
        status: decided.status === 'approved' ? 'approved' : 'rejected',
        decidedAt: decided.decided_at,
        dispositivoId,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Put the requested device into the approved-device allowlist.
   *
   * The device is an AUTHORIZATION factor, not an identity factor (see
   * `odd/tasks/mfa-shared-device-allowlist.md`): the row is created
   * with the brand/model the student reported, and the marbete → student
   * binding is NOT copied over (it was retired together with
   * `dispositivos.assigned_student_id`).
   *
   * A serial that already exists in the `revoked` state is reactivated
   * (the logical-delete model of `dispositivos-service.ts`); a serial
   * that is already `active` is left untouched.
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
        throw AppError.conflict('device serial already exists');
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
