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
import { PgDeviceRequestRepo, type DeviceRequestRow } from '../repositories/pg-device-requests';
import { OtpClient } from './otp-client';
import { AuditService } from './audit-service';
import {
  DeviceRequestAdminService,
  type DeviceRequestAdminMeta,
} from './device-request-admin-service';
import {
  DeviceRevokedPushService,
  type DeviceRevokedPushLike,
} from './device-revoked-push-service';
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
  /** Transaction runner. Defaults to a local BEGIN/COMMIT on the pool. */
  tx?: <T>(fn: (client: pg.PoolClient) => Promise<T>) => Promise<T>;
  /** Decision collaborator. Defaults to the real admin service. */
  pendingRequestDecider?: PendingRequestDecider;
  /** Immediate push on devices revoked by a marbete reassignment. */
  deviceRevokedPush?: DeviceRevokedPushLike | null;
}

/**
 * The narrow decision surface `reactivate` needs. `DeviceRequestAdminService`
 * satisfies it; tests can substitute it.
 */
interface PendingRequestDecider {
  approvePendingInTx(args: {
    client: pg.PoolClient;
    request: DeviceRequestRow;
    actor: string;
    otpId: string;
    comment: string | null;
    meta: DeviceRequestAdminMeta;
    revokedDeviceIds?: number[];
  }): Promise<{ requestId: string; dispositivoId: number | null }>;
}

/**
 * Recorded in `device_request_events` when the approval came from reactivating
 * the device instead of from the request queue, so the trail says how it was
 * decided and not only who decided it.
 */
const REACTIVATION_APPROVAL_COMMENT = 'Approved while reactivating the device in the backoffice.';

const DESTRUCTIVE_ACTIONS = new Set([
  'dispositivo.create',
  'dispositivo.update',
  'dispositivo.revoke',
  'dispositivo.reactivate',
  'dispositivo.purge',
]);

export class DispositivosService {
  private readonly repo: PgDispositivoRepo;
  private readonly otp: OtpClient;
  private readonly log: FastifyBaseLogger;
  private readonly tx: <T>(fn: (client: pg.PoolClient) => Promise<T>) => Promise<T>;
  private readonly decider: PendingRequestDecider;
  private readonly deviceRevokedPush: DeviceRevokedPushLike | null;

  constructor(private readonly deps: ServiceDeps) {
    this.repo = new PgDispositivoRepo(deps.pool);
    this.otp = deps.otp;
    this.log = deps.log;
    const poolTx = (deps.pool as unknown as {
      tx?: <T>(fn: (client: pg.PoolClient) => Promise<T>) => Promise<T>;
    }).tx;
    this.tx = deps.tx ?? poolTx ?? ((fn) => this.runLocalTx(fn));
    this.decider =
      deps.pendingRequestDecider ??
      new DeviceRequestAdminService({
        pool: deps.pool,
        tx: this.tx,
        log: deps.log,
        otp: deps.otp,
        ...(deps.deviceRevokedPush !== undefined
          ? { deviceRevokedPush: deps.deviceRevokedPush }
          : {}),
      });
    this.deviceRevokedPush =
      deps.deviceRevokedPush === undefined
        ? new DeviceRevokedPushService({ db: deps.pool, log: deps.log })
        : deps.deviceRevokedPush;
  }

  /**
   * Fallback transaction runner for callers that do not pass the app's own
   * helper (device-enrollment-service builds this service with pool, log and
   * otp only). The reactivation must stay atomic either way.
   */
  private async runLocalTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const pool = this.deps.pool as unknown as { connect?: pg.Pool['connect'] };
    if (typeof pool.connect !== 'function') {
      throw new AppError('internal_error', 'No se pudo procesar la solicitud.', 500, {
        reason: 'transaction_runner_missing',
      });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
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

    return this.tx(async (client) => {
      await new PgDeviceRequestRepo(client).lockSerial(req.serialNumber);
      const repo = new PgDispositivoRepo(client);
      const existing = await repo.findBySerialNumber(req.serialNumber);
      if (existing) {
        if (existing.status === 'active') {
          throw AppError.conflict(`serial_number '${req.serialNumber}' already exists`);
        }
        const before = repo.toResponse(existing);
        const row = await repo.reactivate(existing.id, {
          brand: req.brand ?? null,
          model: req.model ?? null,
        });
        if (!row) throw AppError.conflict('dispositivo cannot be reactivated');

        await new AuditService(client).write({
          actorId: actor,
          action: 'dispositivo.reactivate',
          entityType: 'dispositivo',
          entityId: String(row.id),
          beforeJson: before,
          afterJson: repo.toResponse(row),
          otpId: otpResult.otpId,
          ip: meta.ip ?? null,
          userAgent: meta.userAgent ?? null,
        });
        return this.toDetail(row);
      }

      let row;
      try {
        row = await repo.insert({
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

      await new AuditService(client).write({
        actorId: actor,
        action: 'dispositivo.create',
        entityType: 'dispositivo',
        entityId: String(row.id),
        afterJson: repo.toResponse(row),
        otpId: otpResult.otpId,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      });
      return this.toDetail(row);
    });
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
    return this.tx(async (client) => {
      await new PgDeviceRequestRepo(client).lockSerial(input.serialNumber);
      const repo = new PgDispositivoRepo(client);
      const existing = await repo.findBySerialNumber(input.serialNumber);
      if (existing?.status === 'active') return this.toDetail(existing);
      if (existing) {
        const row = await repo.reactivate(existing.id, {
          brand: input.brand ?? null,
          model: input.model ?? null,
        });
        if (!row) throw AppError.conflict('dispositivo cannot be reactivated');
        return this.toDetail(row);
      }
      try {
        const row = await repo.insert({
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
    });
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
    if (existing.status === 'revoked')
      throw AppError.conflict('cannot update a revoked dispositivo');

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

  async purge(
    actor: string,
    serialNumber: string,
    otpCode: string | undefined,
    meta: RequestMeta = {},
  ): Promise<{
    devices_deleted: number;
    requests_deleted: number;
    events_deleted: number;
    assignments_deleted: number;
    enrollment_devices_deleted: number;
    push_installations_deleted: number;
    sessions_device_id_unbound: number;
    requests_device_id_unbound: number;
  }> {
    const otpResult = await this.verifyOtp(actor, 'dispositivo.purge', otpCode);
    return this.tx(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext(lower(btrim($1))))', [serialNumber]);
      const devices = await client.query<{ id: number }>(
        `SELECT id FROM dispositivos WHERE lower(btrim(serial_number)) = lower(btrim($1)) FOR UPDATE`,
        [serialNumber],
      );
      const requests = await client.query<{ request_id: string }>(
        `SELECT request_id FROM device_requests
          WHERE lower(btrim(serial_number)) = lower(btrim($1)) FOR UPDATE`,
        [serialNumber],
      );
      if (devices.rowCount === 0 && requests.rowCount === 0) {
        throw AppError.notFound(`serial_number '${serialNumber}' not found`);
      }
      const requestIds = requests.rows.map((row) => row.request_id);
      const deviceIds = devices.rows.map((row) => row.id);
      const idsByDeviceIds = async (
        table: string,
        column: string,
        idExpr = 'id::text',
      ): Promise<string[]> => {
        if (deviceIds.length === 0) return [];
        const result = await client.query<{ id: string }>(
          `SELECT ${idExpr} AS id FROM ${table} WHERE ${column} = ANY($1::bigint[]) ORDER BY 1`,
          [deviceIds],
        );
        return result.rows.map((row) => row.id);
      };
      const assignmentIds = await idsByDeviceIds('device_assignments', 'dispositivo_id');
      const enrollmentDeviceIds = await idsByDeviceIds(
        'device_enrollment_devices',
        'dispositivo_id',
      );
      const pushInstallationIds = await idsByDeviceIds(
        'push_installations',
        'device_id',
        "project_id || ':' || installation_id",
      );
      const sessionIdsUnbound = await idsByDeviceIds('sessions', 'device_id');
      const requestIdsUnbound =
        deviceIds.length === 0
          ? []
          : (
              await client.query<{ request_id: string }>(
                `SELECT request_id FROM device_requests
                  WHERE device_id = ANY($1::bigint[])
                    AND NOT (lower(btrim(serial_number)) = lower(btrim($2)))
                  ORDER BY request_id`,
                [deviceIds, serialNumber],
              )
            ).rows.map((row) => row.request_id);
      const assignmentsDeleted = assignmentIds.length;
      const enrollmentDevicesDeleted = enrollmentDeviceIds.length;
      const pushInstallationsDeleted = pushInstallationIds.length;
      const sessionsDeviceIdUnbound = sessionIdsUnbound.length;
      const requestsDeviceIdUnbound = requestIdsUnbound.length;
      let eventsDeleted = 0;
      if (requestIds.length > 0) {
        const events = await client.query(
          'DELETE FROM device_request_events WHERE request_id = ANY($1::uuid[])',
          [requestIds],
        );
        eventsDeleted = events.rowCount ?? 0;
      }
      const deletedRequests = await client.query(
        `DELETE FROM device_requests WHERE lower(btrim(serial_number)) = lower(btrim($1))`,
        [serialNumber],
      );
      if (deviceIds.length > 0) {
        // Explicit child writes are safe even when the deployed schema has the
        // documented FK cascades; they also repair old installations where a
        // CREATE TABLE IF NOT EXISTS migration left a child FK absent.
        await client.query('DELETE FROM device_assignments WHERE dispositivo_id = ANY($1::bigint[])', [deviceIds]);
        await client.query('DELETE FROM device_enrollment_devices WHERE dispositivo_id = ANY($1::bigint[])', [deviceIds]);
        await client.query('DELETE FROM push_installations WHERE device_id = ANY($1::bigint[])', [deviceIds]);
        await client.query('UPDATE sessions SET device_id = NULL WHERE device_id = ANY($1::bigint[])', [deviceIds]);
        await client.query(
          `UPDATE device_requests SET device_id = NULL
            WHERE device_id = ANY($1::bigint[])
              AND NOT (lower(btrim(serial_number)) = lower(btrim($2)))`,
          [deviceIds, serialNumber],
        );
      }
      const deletedDevices = await client.query(
        `DELETE FROM dispositivos WHERE lower(btrim(serial_number)) = lower(btrim($1))`,
        [serialNumber],
      );
      await new AuditService(client as unknown as pg.Pool).write({
        actorId: actor,
        action: 'dispositivo.purge',
        entityType: 'dispositivo',
        entityId: devices.rows.map((row) => String(row.id)).join(','),
        afterJson: {
          serial_number: serialNumber,
          device_ids: deviceIds,
          request_ids: requestIds,
          assignment_ids: assignmentIds,
          enrollment_device_ids: enrollmentDeviceIds,
          push_installation_ids: pushInstallationIds,
          session_ids_unbound: sessionIdsUnbound,
          request_ids_unbound: requestIdsUnbound,
          devices_deleted: deletedDevices.rowCount ?? 0,
          requests_deleted: deletedRequests.rowCount ?? 0,
          events_deleted: eventsDeleted,
          assignments_deleted: assignmentsDeleted,
          enrollment_devices_deleted: enrollmentDevicesDeleted,
          push_installations_deleted: pushInstallationsDeleted,
          sessions_device_id_unbound: sessionsDeviceIdUnbound,
          requests_device_id_unbound: requestsDeviceIdUnbound,
        },
        otpId: otpResult.otpId,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      });
      return {
        devices_deleted: deletedDevices.rowCount ?? 0,
        requests_deleted: deletedRequests.rowCount ?? 0,
        events_deleted: eventsDeleted,
        assignments_deleted: assignmentsDeleted,
        enrollment_devices_deleted: enrollmentDevicesDeleted,
        push_installations_deleted: pushInstallationsDeleted,
        sessions_device_id_unbound: sessionsDeviceIdUnbound,
        requests_device_id_unbound: requestsDeviceIdUnbound,
      };
    });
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
    await this.deviceRevokedPush?.notify([row.id], 'dispositivo_revocado');
    return this.toDetail(row);
  }

  /**
   * Logical-delete model: un-revoke a revoked device back to `active`.
   * Bodyless (mirrors `unassign`): the device id alone identifies the row.
   * Rejects a no-op with 409 so admins cannot burn an OTP without a state
   * change.
   *
   * Reactivating a device IS the operator decision for a live pending request
   * of that serial: the student asked for exactly this, and leaving the request
   * `pending` while the device already authorizes MFA is a state the app can
   * never resolve. The whole action is one transaction — allowlist entry,
   * marbete binding, `approved` request, event and audit — and it rolls back
   * entirely (for example when the device is still delivered with another
   * marbete) so no half-done pair is ever persisted.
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
    const revokedDeviceIds: number[] = [];

    const outcome = await this.tx(async (client) => {
      const repo = new PgDispositivoRepo(client);
      const pending = await new PgDeviceRequestRepo(client).findPendingBySerial(
        existing.serial_number,
      );

      if (pending) {
        const decision = await this.decider.approvePendingInTx({
          client,
          request: pending,
          actor,
          otpId: otpResult.otpId,
          comment: REACTIVATION_APPROVAL_COMMENT,
          meta,
          revokedDeviceIds,
        });
        const row =
          decision.dispositivoId === null ? null : await repo.findById(decision.dispositivoId);
        if (!row) throw AppError.conflict('dispositivo cannot be reactivated');
        await this.writeReactivateAudit(client, actor, otpResult.otpId, before, row, meta);
        return { row, decidedRequestId: decision.requestId, requestToken: pending.fcm_token ?? null };
      }

      const row = await repo.reactivate(id, {});
      if (!row) throw AppError.conflict('dispositivo cannot be reactivated');
      await this.writeReactivateAudit(client, actor, otpResult.otpId, before, row, meta);
      return { row, decidedRequestId: null, requestToken: null };
    });

    if (revokedDeviceIds.length > 0) {
      await this.deviceRevokedPush?.notify(revokedDeviceIds);
    }
    if (outcome.decidedRequestId) {
      try {
        if (outcome.requestToken) {
          await this.deviceRevokedPush?.notifyApproved?.(
            [outcome.row.id], outcome.decidedRequestId, outcome.requestToken,
          );
        } else {
          await this.deviceRevokedPush?.notifyApproved?.([outcome.row.id], outcome.decidedRequestId);
        }
      } catch (pushError) {
        this.log.warn({ err: (pushError as Error)?.message }, 'device_request_push_failed');
      }
      this.log.info(
        { actor, dispositivoId: id, requestId: outcome.decidedRequestId },
        'dispositivo_reactivate_decided_pending_request',
      );
    }
    return this.toDetail(outcome.row);
  }

  private async writeReactivateAudit(
    client: pg.PoolClient,
    actor: string,
    otpId: string,
    before: DispositivoDetailResponse,
    after: import('../repositories/pg-dispositivos').DispositivoRow,
    meta: RequestMeta,
  ): Promise<void> {
    const audit = new AuditService(client as unknown as pg.Pool);
    await audit.write({
      actorId: actor,
      action: 'dispositivo.reactivate',
      entityType: 'dispositivo',
      entityId: String(after.id),
      beforeJson: before,
      afterJson: this.repo.toResponse(after),
      otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
  }

  private toDetail(
    row: import('../repositories/pg-dispositivos').DispositivoRow,
  ): DispositivoDetailResponse {
    return this.repo.toResponse(row);
  }
}
