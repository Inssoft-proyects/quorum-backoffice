/**
 * MFA device-request service — the student-facing half of the flow.
 *
 * Contract: `odd/tasks/mfa-device-requests-push.md` (S3–S7, S11, S12).
 *
 *   POST /api/v1/mfa/device-requests   → create (or resolve) a request
 *   GET  /api/v1/mfa/device-requests/:request_id?serial_number=…
 *                                      → read the state of a request
 *
 * Policy order of the create path (mirrors `mfa-authenticate-service.ts` so the
 * deny taxonomy is identical):
 *
 *   1. Rate limit. Two independent budgets are charged: one per DEVICE SERIAL
 *      (5/min) and one per client IP (20/min). Exceeding either answers 429
 *      `rate_limited` with `Retry-After`.
 *   2. Resolve the marbete by `sha256(marbete_code)`. Unknown, soft-deleted or
 *      non-active → `deny.marbete_unknown` (401).
 *   3. The marbete must be bound to an active student → `deny.student_inactive`
 *      (403).
 *   4. A stale `pending` row for the serial is turned into `expired` inside the
 *      same transaction, so it can neither be answered as pending nor block a
 *      fresh request through the unique index (S11.6/S11.7).
 *   5. If the device is ALREADY authorized: 200 `approved` when it belongs to
 *      this student, `deny.device_already_bound` (409) when it belongs to
 *      another one (S11.4/S11.5).
 *   6. A live `pending` row for the same serial + marbete answers 200 with the
 *      same `request_id`; a different marbete answers `deny.serial_in_use`
 *      (409), which is what stops one student from harvesting another student's
 *      `request_id` (and its rejection comment) by guessing a serial.
 *   7. Otherwise a new `pending` request is created → 201.
 *
 * Security notes:
 *
 *   - The raw marbete code is NEVER stored, logged or echoed.
 *   - The raw serial is never logged; the administrator queue reads it from the
 *     request row.
 *   - Creating a request grants NOTHING: the device enters the allowlist only
 *     when an administrator approves it (`device-request-admin-service.ts`).
 */
import type pg from 'pg';
import { AppError } from '../lib/errors';
import { hashMarbeteCode } from '../lib/marbete-code';
import {
  deviceRequestRateLimitKeys,
  deviceRequestStateRateLimitKey,
  type RateLimitDecision,
} from '../lib/rate-limit';
import { AuditService } from '../services/audit-service';
import {
  PgDeviceRequestRepo,
  type DeviceRequestDecisionArgs,
  type DeviceRequestInsertArgs,
  type DeviceRequestRow,
  type EffectiveDeviceRequestStatus,
} from '../repositories/pg-device-requests';
import {
  PgMfaRepo,
  type MfaDeviceRow,
  type MfaMarbeteRow,
  type MfaStudentRow,
} from '../repositories/pg-mfa-repo';

// ---------------------------------------------------------------------------
// Contract messages (S5) — shown verbatim to the app
// ---------------------------------------------------------------------------
export const DEVICE_REQUEST_MESSAGES = {
  marbeteUnknown: 'El marbete no está registrado.',
  studentInactive: 'El estudiante no está activo.',
  deviceAlreadyBound: 'El dispositivo ya está autorizado para otro estudiante.',
  marbeteAlreadyAssigned: 'El marbete ya está asignado a otro dispositivo.',
  serialInUse: 'El dispositivo ya tiene una solicitud en curso para otro estudiante.',
  requestUnknown: 'La solicitud no existe o no corresponde al dispositivo.',
  rateLimited: 'Demasiados intentos. Intenta de nuevo en unos segundos.',
  internal: 'No se pudo procesar la solicitud.',
} as const;

/** How long an undecided request stays alive (S7). */
export const DEVICE_REQUEST_TTL_DAYS = 30;

/**
 * Actor recorded when the request is decided because the device was already
 * bound to the student that submitted it: no administrator took part.
 */
const ALREADY_AUTHORIZED_ACTOR = 'system:device-already-authorized';

/**
 * Serials are stored exactly as each flow received them — `dispositivos`,
 * `device_enrollment_devices` and `device_requests` never normalize on write —
 * so reads compare normalized forms instead of failing on casing or padding.
 */
function normalizeSerial(serialNumber: string): string {
  return serialNumber.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// Ports (the narrow surfaces the service needs)
// ---------------------------------------------------------------------------

/**
 * The narrow write/read surface this service needs. Kept separate from the
 * concrete repository so the unit test can fake it without a database.
 * `PgDeviceRequestRepo` satisfies it structurally.
 */
export interface DeviceRequestRepoLike {
  findPendingBySerial(serialNumber: string): Promise<DeviceRequestRow | null>;
  expireStalePending(serialNumber: string): Promise<DeviceRequestRow[]>;
  insert(args: DeviceRequestInsertArgs): Promise<DeviceRequestRow | null>;
  updatePendingFcmToken?(requestId: string, marbeteId: number, token: string): Promise<void>;
  decide(args: DeviceRequestDecisionArgs): Promise<DeviceRequestRow | null>;
  lockSerial(serialNumber: string): Promise<void>;
  findByRequestId(requestId: string): Promise<DeviceRequestRow | null>;
  findApprovedBySerial(serialNumber: string): Promise<DeviceRequestRow | null>;
  expireApprovedBySerial(
    serialNumber: string,
    excludingStudentId?: number,
  ): Promise<DeviceRequestRow[]>;
  findLatestApprovedBySerial(
    serialNumber: string,
    marbeteId: number,
  ): Promise<DeviceRequestRow | null>;
  findCurrentAssignment(dispositivoId: number): Promise<{
    id: number;
    marbete_id: number;
    student_id: number | null;
  } | null>;
  insertEvent(args: {
    requestId: string;
    fromStatus: EffectiveDeviceRequestStatus | null;
    toStatus: EffectiveDeviceRequestStatus;
    actorId: string | null;
    comment: string | null;
  }): Promise<void>;
}

/**
 * The read surface used to resolve the marbete → student chain and to check
 * whether the device is already authorized. `PgMfaRepo` satisfies it
 * structurally.
 */
export interface MfaLookupRepoLike {
  findMarbeteByCodeHash(codeHash: string): Promise<MfaMarbeteRow | null>;
  findStudentById(id: number): Promise<MfaStudentRow | null>;
  findDeviceBySerialNumber(serialNumber: string): Promise<MfaDeviceRow | null>;
  findActiveDeviceByNormalizedSerial(serialNumber: string): Promise<MfaDeviceRow | null>;
}

/** The limiter surface: one `hit` per key with the maximum of that scope. */
export interface DeviceRequestRateLimiterLike {
  hit(key: string, max: number): Promise<RateLimitDecision>;
}

/** The budgets of the surface (S12). */
export interface DeviceRequestRateLimitPolicy {
  /** Requests per minute per device serial. */
  serialMax: number;
  /** Requests per minute per client IP. */
  ipMax: number;
  /** Reads per minute per client IP. */
  stateIpMax: number;
}

/** Narrow logger port — `FastifyBaseLogger` satisfies it. */
export interface DeviceRequestLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export type TxRunner = <T>(fn: (client: pg.Pool | pg.PoolClient) => Promise<T>) => Promise<T>;

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface DeviceRequestCreateInput {
  marbeteCode: string;
  serialNumber: string;
  brand: string;
  model: string;
  osVersion?: string;
  appVersion?: string;
  fcmToken?: string;
}

export interface DeviceRequestMeta {
  ip?: string | null;
  userAgent?: string | null;
  traceId?: string | null;
}

export interface DeviceRequestCreateResult {
  requestId: string;
  status: 'pending' | 'approved';
  requestedAt: Date;
  expiresAt: Date | null;
  /** Present on the `approved` answer (S4 second example). */
  decidedAt: Date | null;
  /** `true` when the request was created (HTTP 201), `false` for 200. */
  created: boolean;
}

/** The state read path result (the wire shape minus serialization). */
export interface DeviceRequestStateResult {
  requestId: string;
  status: EffectiveDeviceRequestStatus;
  requestedAt: Date;
  expiresAt: Date | null;
  decidedAt: Date | null;
  rejectReason: string | null;
  rejectComment: string | null;
}

export interface MfaDeviceRequestDeps {
  pool: pg.Pool;
  log: DeviceRequestLogger;
  rateLimiter: DeviceRequestRateLimiterLike;
  rateLimitPolicy: DeviceRequestRateLimitPolicy;
  /** Transaction runner; defaults to BEGIN/COMMIT over `pool`. */
  tx?: TxRunner;
  repoFactory?: (client: pg.Pool | pg.PoolClient) => DeviceRequestRepoLike;
  lookupFactory?: (client: pg.Pool | pg.PoolClient) => MfaLookupRepoLike;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class MfaDeviceRequestService {
  private readonly pool: pg.Pool;
  private readonly log: DeviceRequestLogger;
  private readonly rateLimiter: DeviceRequestRateLimiterLike;
  private readonly rateLimitPolicy: DeviceRequestRateLimitPolicy;
  private readonly injectedTx: TxRunner | undefined;
  private readonly repoFactory: (client: pg.Pool | pg.PoolClient) => DeviceRequestRepoLike;
  private readonly lookupFactory: (client: pg.Pool | pg.PoolClient) => MfaLookupRepoLike;

  constructor(deps: MfaDeviceRequestDeps) {
    this.pool = deps.pool;
    this.log = deps.log;
    this.rateLimiter = deps.rateLimiter;
    this.rateLimitPolicy = deps.rateLimitPolicy;
    this.injectedTx = deps.tx;
    this.repoFactory = deps.repoFactory ?? ((client) => new PgDeviceRequestRepo(client));
    this.lookupFactory = deps.lookupFactory ?? ((client) => new PgMfaRepo(client));
  }

  /**
   * Create (or resolve) a device request.
   *
   * Throws `AppError` with the documented codes: `rate_limited` (429),
   * `deny.marbete_unknown` (401), `deny.student_inactive` (403),
   * `deny.device_already_bound` (409), `deny.serial_in_use` (409).
   */
  async create(
    input: DeviceRequestCreateInput,
    meta: DeviceRequestMeta = {},
  ): Promise<DeviceRequestCreateResult> {
    const codeHash = hashMarbeteCode(input.marbeteCode);

    // (1) Rate limit. Charged before any database work: an abusive caller must
    // not cost a query.
    await this.enforceRateLimit(input.serialNumber, meta);

    return this.runTx(async (client) => {
      const repo = this.repoFactory(client);
      const lookup = this.lookupFactory(client);

      // One physical device, one create at a time: the reads compare normalized
      // serials while the unique index is case-sensitive, so without this lock
      // two concurrent callers could each insert a live row.
      await repo.lockSerial(input.serialNumber);

      // (2) Resolve the marbete.
      const marbete = await lookup.findMarbeteByCodeHash(codeHash);
      if (!marbete || marbete.status !== 'active' || marbete.deleted_at !== null) {
        throw new AppError('deny.marbete_unknown', DEVICE_REQUEST_MESSAGES.marbeteUnknown, 401);
      }

      // (3) The marbete must be bound to an active student.
      if (marbete.assigned_student_id === null) {
        throw new AppError('deny.student_inactive', DEVICE_REQUEST_MESSAGES.studentInactive, 403);
      }
      const student = await lookup.findStudentById(marbete.assigned_student_id);
      if (!student || student.is_active === false) {
        throw new AppError('deny.student_inactive', DEVICE_REQUEST_MESSAGES.studentInactive, 403);
      }

      // (4) A stale pending row must not answer as pending nor block the insert.
      const expiredRows = await repo.expireStalePending(input.serialNumber);
      for (const expiredRow of expiredRows) {
        await repo.insertEvent({
          requestId: expiredRow.request_id,
          fromStatus: 'pending',
          toStatus: 'expired',
          actorId: 'system:expiry',
          comment: null,
        });
      }

      // (5) The device may already be authorized FOR THIS STUDENT.
      //
      // "Registered" is not "authorized": the enrollment/registro flow writes
      // the device into `dispositivos` without an owner, and only a delivery
      // creates the `entregado` assignment that binds it to a student. So the
      // owner is resolved from the current assignment first and from an approved
      // request second; `null` means the device is bound to NOBODY.
      //
      // `device_requests` holds at most one live row per serial (the partial
      // unique index covers `pending` AND `approved`), so inserting an `approved`
      // row over a live `pending` yields no row at all — which surfaced as an
      // `internal_error` 500. When the device really belongs to this student the
      // live `pending` row is DECIDED instead of duplicated.
      // The exact lookup keeps its previous behaviour for every other caller. A
      // device whose stored serial differs only in case or padding is found by
      // the normalized active lookup, and an exact row that is revoked or
      // inactive must not hide a newer active row with a differently cased
      // serial: otherwise an active authorized device would be treated as
      // absent and its live approval expired (JD-B-001).
      let device = await lookup.findDeviceBySerialNumber(input.serialNumber);
      if (!device || device.status !== 'active' || device.revoked_at !== null) {
        device = (await lookup.findActiveDeviceByNormalizedSerial(input.serialNumber)) ?? device;
      }
      if (device && device.status === 'active' && device.revoked_at === null) {
        const assignment = await repo.findCurrentAssignment(device.id);
        let approved = await repo.findApprovedBySerial(input.serialNumber);
        const ownerStudentId = assignment?.student_id ?? approved?.student_id ?? null;
        if (ownerStudentId !== null && ownerStudentId !== student.id) {
          throw new AppError(
            'deny.device_already_bound',
            DEVICE_REQUEST_MESSAGES.deviceAlreadyBound,
            409,
          );
        }

        if (ownerStudentId === student.id) {
          if (assignment && approved && approved.student_id !== student.id) {
            const actorId = `marbete:${marbete.public_uid}`;
            const expiredRows = await repo.expireApprovedBySerial(input.serialNumber, student.id);
            for (const expired of expiredRows) {
              await this.recordApprovalExpiry(client, repo, expired, actorId, meta);
            }
            approved = null;
          }
          const existingApproved = await repo.findLatestApprovedBySerial(
            input.serialNumber,
            marbete.id,
          );
          if (existingApproved) {
            await this.auditCreate(
              client,
              existingApproved,
              'already_authorized',
              meta,
              marbete.public_uid,
            );
            return this.approvedResult(existingApproved);
          }

          const livePending = await repo.findPendingBySerial(input.serialNumber);
          if (livePending && livePending.marbete_id !== marbete.id) {
            throw new AppError('deny.serial_in_use', DEVICE_REQUEST_MESSAGES.serialInUse, 409);
          }

          if (livePending && input.fcmToken !== undefined) {
            await repo.updatePendingFcmToken?.(livePending.request_id, marbete.id, input.fcmToken);
          }
          const row =
            livePending === null
              ? await repo.insert(this.insertArgs(input, marbete.id, student.id, 'approved', meta))
              : await repo.decide({
                  requestId: livePending.request_id,
                  decision: 'approve',
                  decidedBy: ALREADY_AUTHORIZED_ACTOR,
                  rejectReason: null,
                  rejectComment: null,
                  dispositivoId: device.id,
                });
          if (row !== null) {
            if (livePending) {
              await repo.insertEvent({
                requestId: row.request_id,
                fromStatus: 'pending',
                toStatus: 'approved',
                actorId: ALREADY_AUTHORIZED_ACTOR,
                comment: null,
              });
            }
            await this.auditCreate(client, row, 'already_authorized', meta, marbete.public_uid);
            return this.approvedResult(row);
          }

          // Concurrency: nothing was written because another caller got there
          // first (the `decide` compare-and-set lost, or a concurrent insert held
          // the serial). Answer the winner only when it was an approval FOR THIS
          // MARBETE — reading any approved row of the serial could hand this
          // student another student's request. Otherwise fall through so the
          // ordinary pending path answers: a rejected or expired request entitles
          // this student to a fresh one (S11.6). This used to be a 500.
          const raced = await repo.findLatestApprovedBySerial(input.serialNumber, marbete.id);
          if (raced) {
            await this.auditCreate(client, raced, 'already_authorized', meta, marbete.public_uid);
            return this.approvedResult(raced);
          }
        }

        // Registered but bound to no student: the device is authorized for
        // nobody, so claiming `approved` here would hand this student an MFA
        // device it never received. Fall through: the request is created (or the
        // live one answered) and an administrator decides it.
      }

      // A revoked/absent device cannot exercise an old authorization. Close its
      // live approval atomically before opening a fresh pending request.
      const approved = await repo.findApprovedBySerial(input.serialNumber);
      if (!device || device.status !== 'active' || device.revoked_at !== null) {
        if (approved) {
          const expiredRows = await repo.expireApprovedBySerial(input.serialNumber);
          for (const expired of expiredRows) {
            await this.recordApprovalExpiry(
              client, repo, expired, `marbete:${marbete.public_uid}`, meta,
            );
          }
        }
      }

      // (6) Idempotency: a live pending request for this serial.
      const pending = await repo.findPendingBySerial(input.serialNumber);
      if (pending) {
        if (pending.marbete_id !== marbete.id) {
          throw new AppError('deny.serial_in_use', DEVICE_REQUEST_MESSAGES.serialInUse, 409);
        }
        if (input.fcmToken !== undefined) {
          await repo.updatePendingFcmToken?.(pending.request_id, marbete.id, input.fcmToken);
        }
        await this.auditCreate(client, pending, 'idempotent', meta, marbete.public_uid);
        return this.pendingResult(pending, false);
      }

      // (7) Create the request.
      const row = await repo.insert(this.insertArgs(input, marbete.id, student.id, 'pending', meta));
      if (!row) {
        // Lost the race against a concurrent create: re-read the winner.
        const winner = await repo.findPendingBySerial(input.serialNumber);
        if (!winner) {
          throw new AppError('internal_error', DEVICE_REQUEST_MESSAGES.internal, 500);
        }
        // The winner may belong to a DIFFERENT marbete that raced us for the
        // same serial. Answering its request_id would hand this student another
        // student's request, so the same guard as step 6 applies.
        if (winner.marbete_id !== marbete.id) {
          throw new AppError('deny.serial_in_use', DEVICE_REQUEST_MESSAGES.serialInUse, 409);
        }
        if (input.fcmToken !== undefined) {
          await repo.updatePendingFcmToken?.(winner.request_id, marbete.id, input.fcmToken);
        }
        await this.auditCreate(client, winner, 'idempotent', meta, marbete.public_uid);
        return this.pendingResult(winner, false);
      }

      await repo.insertEvent({
        requestId: row.request_id,
        fromStatus: null,
        toStatus: 'pending',
        actorId: `marbete:${marbete.public_uid}`,
        comment: null,
      });
      await this.auditCreate(client, row, 'created', meta, marbete.public_uid);
      return this.pendingResult(row, true);
    });
  }

  /**
   * Read the state of a request. The read is bound to the serial: a
   * `request_id` presented with a different serial is unknown to the caller,
   * so the app cannot read (or probe) another device's request.
   *
   * Throws `AppError('deny.request_unknown', …, 404)`.
   */
  async getState(
    requestId: string,
    serialNumber: string,
    meta: DeviceRequestMeta = {},
  ): Promise<DeviceRequestStateResult> {
    await this.enforceStateRateLimit(meta);

    const repo = this.repoFactory(this.pool);
    const row = await repo.findByRequestId(requestId);
    if (!row || normalizeSerial(row.serial_number) !== normalizeSerial(serialNumber)) {
      throw new AppError('deny.request_unknown', DEVICE_REQUEST_MESSAGES.requestUnknown, 404);
    }

    const decided = row.status === 'approved' || row.status === 'rejected';
    return {
      requestId: row.request_id,
      status: row.status,
      requestedAt: row.requested_at,
      expiresAt: decided ? null : row.expires_at,
      decidedAt: row.decided_at,
      rejectReason: row.status === 'rejected' ? row.reject_reason : null,
      rejectComment: row.status === 'rejected' ? row.reject_comment : null,
    };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private insertArgs(
    input: DeviceRequestCreateInput,
    marbeteId: number,
    studentId: number | null,
    status: 'pending' | 'approved',
    meta: DeviceRequestMeta,
  ): DeviceRequestInsertArgs {
    return {
      marbeteId,
      studentId,
      serialNumber: input.serialNumber,
      brand: input.brand,
      model: input.model,
      osVersion: input.osVersion ?? null,
      appVersion: input.appVersion ?? null,
      status,
      decidedBy: status === 'approved' ? ALREADY_AUTHORIZED_ACTOR : null,
      createdIp: meta.ip ?? null,
      traceId: meta.traceId ?? null,
      fcmToken: input.fcmToken ?? null,
    };
  }

  private pendingResult(row: DeviceRequestRow, created: boolean): DeviceRequestCreateResult {
    return {
      requestId: row.request_id,
      status: 'pending',
      requestedAt: row.requested_at,
      expiresAt: row.expires_at,
      decidedAt: null,
      created,
    };
  }

  private approvedResult(row: DeviceRequestRow): DeviceRequestCreateResult {
    return {
      requestId: row.request_id,
      status: 'approved',
      requestedAt: row.requested_at,
      expiresAt: null,
      decidedAt: row.decided_at,
      created: false,
    };
  }

  private async runTx<T>(fn: (client: pg.Pool | pg.PoolClient) => Promise<T>): Promise<T> {
    if (this.injectedTx) return this.injectedTx(fn);
    const pool = this.pool as pg.Pool;
    if (typeof (pool as { connect?: unknown }).connect !== 'function') {
      return fn(pool);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Charge both create budgets. Every key is charged BEFORE the decision is
   * taken, so a rejected request never leaves one budget untouched.
   */
  private async enforceRateLimit(serialNumber: string, meta: DeviceRequestMeta): Promise<void> {
    const entries = deviceRequestRateLimitKeys({ serialNumber, ip: meta.ip ?? null });
    const decisions = await Promise.all(
      entries.map((entry) =>
        this.rateLimiter.hit(
          entry.key,
          entry.scope === 'serial' ? this.rateLimitPolicy.serialMax : this.rateLimitPolicy.ipMax,
        ),
      ),
    );
    this.rejectOnLimit(entries, decisions);
  }

  private async enforceStateRateLimit(meta: DeviceRequestMeta): Promise<void> {
    const key = deviceRequestStateRateLimitKey(meta.ip ?? null);
    const decision = await this.rateLimiter.hit(key, this.rateLimitPolicy.stateIpMax);
    this.rejectOnLimit([{ key, scope: 'ip' }], [decision]);
  }

  private rejectOnLimit(
    entries: { key: string; scope: string }[],
    decisions: RateLimitDecision[],
  ): void {
    const rejectedIndex = decisions.findIndex((decision) => !decision.ok);
    if (rejectedIndex < 0) return;
    const retryAfterSeconds = decisions[rejectedIndex]?.retryAfterSeconds ?? 60;
    this.log.warn(
      { key_scope: entries[rejectedIndex]?.scope, retry_after_seconds: retryAfterSeconds },
      'device_request_rate_limited',
    );
    throw new AppError('rate_limited', DEVICE_REQUEST_MESSAGES.rateLimited, 429, {
      retry_after_seconds: retryAfterSeconds,
    });
  }

  /**
   * Append the `device_request.create` audit row. The actor is the marbete
   * PUBLIC uid (never the code, never the internal id) and the payload carries
   * the outcome discriminator only — no serial, no code.
   */
  private async recordApprovalExpiry(
    client: pg.Pool | pg.PoolClient,
    repo: DeviceRequestRepoLike,
    expired: DeviceRequestRow,
    actorId: string,
    meta: DeviceRequestMeta,
  ): Promise<void> {
    await repo.insertEvent({
      requestId: expired.request_id,
      fromStatus: 'approved',
      toStatus: 'expired',
      actorId,
      comment: null,
    });
    const audit = new AuditService(client as pg.Pool);
    await audit.write({
      actorId,
      action: 'device_request.expire',
      entityType: 'device_request',
      entityId: expired.request_id,
      metadata: { from_status: 'approved', to_status: 'expired' },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  private async auditCreate(
    client: pg.Pool | pg.PoolClient,
    row: DeviceRequestRow,
    outcome: 'created' | 'idempotent' | 'already_authorized',
    meta: DeviceRequestMeta,
    marbetePublicUid: string,
  ): Promise<void> {
    const audit = new AuditService(client as pg.Pool);
    await audit.write({
      actorId: `marbete:${marbetePublicUid}`,
      action: 'device_request.create',
      entityType: 'device_request',
      entityId: row.request_id,
      metadata: { outcome, status: row.status },
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }
}
