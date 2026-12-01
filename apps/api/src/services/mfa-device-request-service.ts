/**
 * MFA device-request service — the student-facing half of the flow.
 *
 * The mobile app asks the backend to register the device it is running
 * on:
 *
 *   POST /api/v1/mfa/device-requests   → create (or resolve) a request
 *   GET  /api/v1/mfa/device-requests/:request_id?serial_number=…
 *                                      → read the state of a request
 *
 * Policy order of the create path (mirrors the MFA authenticate flow,
 * `mfa-authenticate-service.ts`, so the deny taxonomy is identical):
 *
 *   1. Rate limit. Two independent budgets are charged: one per
 *      marbete (keyed by the sha256 of the code — the raw code never
 *      reaches a Redis key) and one per client IP. Exceeding either
 *      budget answers 429 `rate_limited`.
 *   2. Resolve the marbete by `sha256(marbete_code)`. Unknown,
 *      soft-deleted or non-active → `deny.marbete_unknown` (401).
 *   3. The marbete must be bound to a student, and that student must
 *      be active → `deny.student_inactive` (401).
 *   4. If the device is ALREADY authorized (`dispositivos.status =
 *      'active' AND revoked_at IS NULL`) the request is answered 200
 *      with `status: 'approved'` and no queue row is created (the
 *      existing approved request is reused when there is one).
 *   5. If a `pending` request already exists for the serial, the
 *      request is answered 200 with that row (idempotent). A pending
 *      request owned by ANOTHER marbete is a 409 conflict: the serial
 *      identifies the device, and two students must not share one
 *      queue entry.
 *   6. Otherwise a new `pending` request is created → 201.
 *
 * Security notes:
 *
 *   - The raw marbete code is NEVER stored, logged or echoed. The
 *     request row keeps the marbete FK, and the audit row keeps the
 *     marbete PUBLIC uid.
 *   - The raw serial is never logged either (same rule as the MFA
 *     service); the administrator queue reads it from the request row.
 *   - Creating a request grants NOTHING: the device only enters the
 *     approved-device allowlist when an administrator approves it (see
 *     `device-request-admin-service.ts`).
 */
import type pg from 'pg';
import { AppError } from '../lib/errors';
import { hashMarbeteCode } from '../lib/marbete-code';
import { deviceRequestRateLimitKeys, type RateLimitDecision } from '../lib/rate-limit';
import { AuditService } from '../services/audit-service';
import {
  PgDeviceRequestRepo,
  type DeviceRequestInsertArgs,
  type DeviceRequestRow,
} from '../repositories/pg-device-requests';
import {
  PgMfaRepo,
  type MfaDeviceRow,
  type MfaMarbeteRow,
  type MfaStudentRow,
} from '../repositories/pg-mfa-repo';

// ---------------------------------------------------------------------------
// Ports (the narrow surfaces the service needs)
// ---------------------------------------------------------------------------

/**
 * The narrow write/read surface this service needs. Kept separate from
 * the concrete repository so the unit test can fake it without a
 * database. `PgDeviceRequestRepo` satisfies it structurally.
 */
export interface DeviceRequestRepoLike {
  findPendingBySerial(serialNumber: string): Promise<DeviceRequestRow | null>;
  findLatestApprovedBySerial(
    serialNumber: string,
    marbeteId: number,
  ): Promise<DeviceRequestRow | null>;
  insert(args: DeviceRequestInsertArgs): Promise<DeviceRequestRow | null>;
  findByRequestId(requestId: string): Promise<DeviceRequestRow | null>;
  countPending(): Promise<number>;
  countPendingAhead(requestedAt: Date, id: number): Promise<number>;
}

/**
 * The read surface used to resolve the marbete → student chain and to
 * check whether the device is already authorized. `PgMfaRepo` satisfies
 * it structurally (same lookups the MFA authenticate flow uses).
 */
export interface MfaLookupRepoLike {
  findMarbeteByCodeHash(codeHash: string): Promise<MfaMarbeteRow | null>;
  findStudentById(id: number): Promise<MfaStudentRow | null>;
  findDeviceBySerialNumber(serialNumber: string): Promise<MfaDeviceRow | null>;
}

/**
 * The limiter surface. One `hit` per key with the maximum that applies
 * to that key's scope; the service charges both the marbete budget and
 * the IP budget.
 */
export interface DeviceRequestRateLimiterLike {
  hit(key: string, max: number): Promise<RateLimitDecision>;
}

/**
 * The two budgets of the surface. They are separate on purpose: the
 * per-marbete budget is tight (one student), the per-IP budget is wide
 * (a whole classroom behind one NAT address).
 */
export interface DeviceRequestRateLimitPolicy {
  marbeteMax: number;
  ipMax: number;
}

/** Narrow logger port — `FastifyBaseLogger` satisfies it. */
export interface DeviceRequestLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface DeviceRequestCreateInput {
  marbeteCode: string;
  serialNumber: string;
  brand?: string;
  model?: string;
  osVersion?: string;
  appVersion?: string;
}

export interface DeviceRequestMeta {
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * The outcome of the create path.
 *
 *   - `created: true`  → the request was created (HTTP 201).
 *   - `created: false` → an equivalent request already existed or the
 *     device was already authorized (HTTP 200).
 */
export interface DeviceRequestCreateResult {
  requestId: string;
  status: 'pending' | 'approved';
  requestedAt: Date;
  queueAhead?: number;
  queueTotal?: number;
  created: boolean;
}

/** The state read path result (the wire shape minus the serialization). */
export interface DeviceRequestStateResult {
  requestId: string;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: Date;
  decidedAt: Date | null;
  queueAhead?: number;
  queueTotal?: number;
  rejectReason: string | null;
  rejectComment: string | null;
}

export interface MfaDeviceRequestDeps {
  pool: pg.Pool;
  log: DeviceRequestLogger;
  rateLimiter: DeviceRequestRateLimiterLike;
  /** The maximum charged on each scope (per marbete / per client IP). */
  rateLimitPolicy: DeviceRequestRateLimitPolicy;
  /** Injectable repository factory — defaults to `PgDeviceRequestRepo`. */
  repoFactory?: (client: pg.Pool | pg.PoolClient) => DeviceRequestRepoLike;
  /** Injectable lookup factory — defaults to `PgMfaRepo`. */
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
  private readonly repoFactory: (client: pg.Pool | pg.PoolClient) => DeviceRequestRepoLike;
  private readonly lookupFactory: (client: pg.Pool | pg.PoolClient) => MfaLookupRepoLike;

  constructor(deps: MfaDeviceRequestDeps) {
    this.pool = deps.pool;
    this.log = deps.log;
    this.rateLimiter = deps.rateLimiter;
    this.rateLimitPolicy = deps.rateLimitPolicy;
    this.repoFactory = deps.repoFactory ?? ((client) => new PgDeviceRequestRepo(client));
    this.lookupFactory = deps.lookupFactory ?? ((client) => new PgMfaRepo(client));
  }

  /**
   * Create (or resolve) a device request.
   *
   * Throws `AppError` with the documented codes:
   *   - `rate_limited` (429)
   *   - `deny.marbete_unknown` (401)
   *   - `deny.student_inactive` (401)
   *   - `conflict` (409) when another marbete already holds the pending
   *     request for that serial.
   */
  async create(
    input: DeviceRequestCreateInput,
    meta: DeviceRequestMeta = {},
  ): Promise<DeviceRequestCreateResult> {
    const codeHash = hashMarbeteCode(input.marbeteCode);

    // (1) Rate limit. The IP budget is charged first: a client that is
    // already over its budget must not consume the marbete budget too.
    await this.enforceRateLimit(codeHash, meta);

    const repo = this.repoFactory(this.pool);
    const lookup = this.lookupFactory(this.pool);

    // (2) Resolve the marbete.
    const marbete = await lookup.findMarbeteByCodeHash(codeHash);
    if (!marbete || marbete.status !== 'active' || marbete.deleted_at !== null) {
      throw new AppError('deny.marbete_unknown', 'marbete is unknown or revoked', 401);
    }

    // (3) The marbete must be bound to an active student.
    if (marbete.assigned_student_id === null) {
      throw new AppError('deny.student_inactive', 'marbete is not bound to an active student', 401);
    }
    const student = await lookup.findStudentById(marbete.assigned_student_id);
    if (!student || student.is_active === false) {
      throw new AppError('deny.student_inactive', 'marbete is not bound to an active student', 401);
    }

    // (4) The device may already be authorized.
    const device = await lookup.findDeviceBySerialNumber(input.serialNumber);
    if (device && device.status === 'active' && device.revoked_at === null) {
      const existingApproved = await repo.findLatestApprovedBySerial(
        input.serialNumber,
        marbete.id,
      );
      const row =
        existingApproved ??
        (await repo.insert({
          marbeteId: marbete.id,
          studentId: student.id,
          serialNumber: input.serialNumber,
          brand: input.brand ?? null,
          model: input.model ?? null,
          osVersion: input.osVersion ?? null,
          appVersion: input.appVersion ?? null,
          status: 'approved',
          decidedBy: 'system:device-already-authorized',
        }));
      if (!row) {
        throw AppError.internal('device request could not be resolved');
      }
      await this.auditCreate(row, 'already_authorized', meta, marbete.public_uid);
      return {
        requestId: row.request_id,
        status: 'approved',
        requestedAt: row.requested_at,
        created: false,
      };
    }

    // (5) Idempotency: an existing pending request for this serial is
    // returned instead of creating a second one.
    const pending = await repo.findPendingBySerial(input.serialNumber);
    if (pending) {
      if (pending.marbete_id !== marbete.id) {
        throw AppError.conflict(
          'a device request for this serial is already pending for another marbete',
        );
      }
      const queue = await this.queuePosition(repo, pending);
      await this.auditCreate(pending, 'idempotent', meta, marbete.public_uid);
      return {
        requestId: pending.request_id,
        status: 'pending',
        requestedAt: pending.requested_at,
        queueAhead: queue.ahead,
        queueTotal: queue.total,
        created: false,
      };
    }

    // (6) Create the request.
    const row = await repo.insert({
      marbeteId: marbete.id,
      studentId: student.id,
      serialNumber: input.serialNumber,
      brand: input.brand ?? null,
      model: input.model ?? null,
      osVersion: input.osVersion ?? null,
      appVersion: input.appVersion ?? null,
      status: 'pending',
      decidedBy: null,
    });
    if (!row) {
      // Lost the race against a concurrent create: re-read the winner
      // and answer idempotently.
      const winner = await repo.findPendingBySerial(input.serialNumber);
      if (!winner) throw AppError.internal('device request could not be created');
      // The winner may belong to a DIFFERENT marbete that raced us for the
      // same serial. Answering its request_id would hand this student another
      // student's request (cross-marbete hijack + data exposure), so the same
      // guard as the step-5 idempotency lookup applies here too.
      if (winner.marbete_id !== marbete.id) {
        throw AppError.conflict(
          'a device request for this serial is already pending for another marbete',
        );
      }
      const queue = await this.queuePosition(repo, winner);
      await this.auditCreate(winner, 'idempotent', meta, marbete.public_uid);
      return {
        requestId: winner.request_id,
        status: 'pending',
        requestedAt: winner.requested_at,
        queueAhead: queue.ahead,
        queueTotal: queue.total,
        created: false,
      };
    }

    const queue = await this.queuePosition(repo, row);
    await this.auditCreate(row, 'created', meta, marbete.public_uid);
    return {
      requestId: row.request_id,
      status: 'pending',
      requestedAt: row.requested_at,
      queueAhead: queue.ahead,
      queueTotal: queue.total,
      created: true,
    };
  }

  /**
   * Read the state of a request. The read is bound to the serial: a
   * `request_id` presented with a different serial is unknown to the
   * caller, so the app cannot read (or probe) another device's request.
   *
   * Throws `AppError('deny.request_unknown', …, 404)`.
   */
  async getState(requestId: string, serialNumber: string): Promise<DeviceRequestStateResult> {
    const repo = this.repoFactory(this.pool);
    const row = await repo.findByRequestId(requestId);
    if (!row || row.serial_number !== serialNumber) {
      throw new AppError('deny.request_unknown', 'device request unknown', 404);
    }

    if (row.status !== 'pending') {
      return {
        requestId: row.request_id,
        status: row.status,
        requestedAt: row.requested_at,
        decidedAt: row.decided_at,
        rejectReason: row.reject_reason,
        rejectComment: row.reject_comment,
      };
    }

    const queue = await this.queuePosition(repo, row);
    return {
      requestId: row.request_id,
      status: 'pending',
      requestedAt: row.requested_at,
      decidedAt: row.decided_at,
      queueAhead: queue.ahead,
      queueTotal: queue.total,
      rejectReason: row.reject_reason,
      rejectComment: row.reject_comment,
    };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Charge both limiter budgets. Every key is charged BEFORE the
   * decision is taken, so a rejected request never leaves one of the
   * budgets untouched (an order-dependent limiter would let a caller
   * with a hot marbete keep its IP budget intact for free).
   *
   * Each scope carries its OWN maximum: the per-marbete budget is tight
   * (one student), the per-IP budget is wide (a classroom behind a
   * single NAT address must not exhaust it).
   *
   * The first rejection wins; the caller sees 429 `rate_limited` with
   * the remaining window in `details`.
   */
  private async enforceRateLimit(
    codeHash: string,
    meta: DeviceRequestMeta,
  ): Promise<void> {
    const entries = deviceRequestRateLimitKeys({ marbeteCodeHash: codeHash, ip: meta.ip ?? null });
    const decisions = await Promise.all(
      entries.map((entry) =>
        this.rateLimiter.hit(
          entry.key,
          entry.scope === 'marbete' ? this.rateLimitPolicy.marbeteMax : this.rateLimitPolicy.ipMax,
        ),
      ),
    );
    const rejectedIndex = decisions.findIndex((decision) => !decision.ok);
    if (rejectedIndex >= 0) {
      this.log.warn(
        { key_scope: entries[rejectedIndex]?.scope },
        'device_request_rate_limited',
      );
      throw new AppError(
        'rate_limited',
        'too many device requests; retry later',
        429,
        { retry_after_seconds: decisions[rejectedIndex]?.retryAfterSeconds },
      );
    }
  }

  private async queuePosition(
    repo: DeviceRequestRepoLike,
    row: DeviceRequestRow,
  ): Promise<{ ahead: number; total: number }> {
    const [ahead, total] = await Promise.all([
      repo.countPendingAhead(row.requested_at, row.id),
      repo.countPending(),
    ]);
    return { ahead, total };
  }

  /**
   * Append the `device_request.create` audit row. The actor is the
   * marbete PUBLIC uid (never the code, never the internal id) and the
   * payload carries the outcome discriminator only — no serial, no code.
   */
  private async auditCreate(
    row: DeviceRequestRow,
    outcome: 'created' | 'idempotent' | 'already_authorized',
    meta: DeviceRequestMeta,
    marbetePublicUid: string,
  ): Promise<void> {
    const audit = new AuditService(this.pool);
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
