/**
 * Marbetes service: orchestrates repository calls, hashing, masking, OTP
 * verification (via OtpClient), and audit writes (via AuditService).
 *
 * WU3b wires the real OTP guard and audit emission. The Canvas client
 * is consumed by the canvas-hydration preHandler (separate concern).
 */
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { AppError } from '../lib/errors';
import { maskCode, sha256Hex } from '../lib/marbete-id';
import { PgMarbeteRepo } from '../repositories/pg-marbetes';
import { PgDeviceEnrollmentRepo } from '../repositories/pg-device-enrollments';
import { PgDispositivoRepo } from '../repositories/pg-dispositivos';
import { PgStudentRepo } from '../repositories/pg-students';
import { OtpClient } from './otp-client';
import { AuditService } from './audit-service';
import { OtpGrantService } from './otp-grant-service';
import {
  DeviceRevokedPushService,
  type DeviceRevokedPushLike,
} from './device-revoked-push-service';
import { verifyOtpWithGrant } from '../lib/otp-grant-verify';
import type {
  CreateMarbeteRequest,
  DeleteMarbeteRequest,
  ListMarbetesFilter,
  ListMarbetesResponse,
  MarbeteCountersResponse,
  MarbeteDetailResponse,
  MarbeteStatus,
  RevealMarbeteRequest,
  RevealMarbeteResponse,
  UpdateMarbeteRequest,
  AuditAction,
  BulkCreateMarbetesRequest,
  BulkCreateMarbetesResponse,
  BulkCreateMarbeteSuccess,
  BulkCreateMarbeteFailure,
  BulkFailureCategory,
} from '@quorum-backoffice/shared';

interface RequestMeta {
  ip?: string | null;
  userAgent?: string | null;
}

interface ServiceDeps {
  pool: pg.Pool;
  log: FastifyBaseLogger;
  otp: OtpClient;
  /**
   * Optional OTP grant service. When present (the production wiring),
   * grant-eligible actions consult `(actor, 'marbete')` first and skip
   * the per-op OTP verify while a row is still in the future.
   * `marbete.reveal` is intentionally NOT grant-eligible and never
   * consults the grant. The service remains constructable without a
   * grant (e.g. unit tests) so existing call sites that omit it keep
   * the strict per-op OTP behaviour.
   */
  grant?: OtpGrantService;
  /** Immediate push on devices revoked by a marbete reassignment. */
  deviceRevokedPush?: DeviceRevokedPushLike | null;
}

/** Single OTP scope for every destructive marbete operation. The scope
 *  catalog is intentionally small: `login`, `marbete`, `bitacoras`. */
const OTP_SCOPE = 'marbete';

/** Scope family for the grant cache (same value as OTP_SCOPE). */
const GRANT_SCOPE = 'marbete';

/**
 * Map a per-row failure reason (produced by bulkCreate itself) to a
 * stable `BulkFailureCategory`. Anything we did not explicitly
 * recognise lands in 'other' — the route layer may still overwrite the
 * category based on its own pre-validation (the .xlsx endpoint does
 * this for length / invalid_chars / duplicate_in_file).
 */
function reasonToCategory(reason: string): BulkFailureCategory {
  if (reason === 'duplicate in batch') return 'duplicate_in_file';
  if (reason === 'code already exists') return 'already_exists';
  return 'other';
}

export class MarbetesService {
  private readonly repo: PgMarbeteRepo;
  private readonly otp: OtpClient;
  private readonly log: FastifyBaseLogger;
  private readonly grant: OtpGrantService | null;
  private readonly deviceRevokedPush: DeviceRevokedPushLike | null;

  constructor(private readonly deps: ServiceDeps) {
    this.repo = new PgMarbeteRepo(deps.pool);
    this.otp = deps.otp;
    this.log = deps.log;
    this.grant = deps.grant ?? null;
    this.deviceRevokedPush =
      deps.deviceRevokedPush === undefined
        ? new DeviceRevokedPushService({ db: deps.pool, log: deps.log })
        : deps.deviceRevokedPush;
  }

  /**
   * Resolve a Canvas user identifier to the internal students_cache row.
   * Throws AppError(422, 'student_not_found') when the student is not in
   * cache, and AppError(422, 'student_not_active') when the row exists but
   * is marked inactive.
   *
   * Returns the resolved internal id (students_cache.id) so the repo can
   * persist the foreign key without further validation.
   */
  private async resolveCanvasStudent(canvasUserId: number): Promise<number> {
    const studentRepo = new PgStudentRepo(this.deps.pool);
    const row = await studentRepo.findByCanvasId(canvasUserId);
    if (!row) {
      throw new AppError(
        'student_not_found',
        'student not found in cache; sync from Canvas first',
        422,
        { canvasUserId },
      );
    }
    if (!row.is_active) {
      throw new AppError(
        'student_not_active',
        'student is not active in Canvas',
        422,
        { canvasUserId },
      );
    }
    return row.id;
  }

  /**
   * Verify the actor is authorized to perform a destructive marbete op.
   *
   * Every destructive op shares the single OTP scope `marbete`; the caller
   * only chooses whether the op is grant-eligible. Behaviour (delegated to
   * `verifyOtpWithGrant` in `lib/otp-grant-verify.ts`):
   *
   *  - `grantEligible = false` (reveal):
   *      ALWAYS per-op OTP. The grant cache is bypassed entirely; the
   *      provider is consulted on every call. This is a deliberate
   *      security guarantee — reveal returns the unmasked publicUid,
   *      which is the only read-type we surface to the world, so it
   *      must not inherit the same window as the other destructive
   *      ops. Implemented by passing `grantEligible: false` to the
   *      helper.
   *  - Grant-eligible action (create / update / delete / bulk_create)
   *    with an active grant for `(actor, GRANT_SCOPE)`:
   *      return the grant's otp_id without calling the provider. The
   *      caller (route) should also have skipped the X-OTP-Code
   *      header on the wire; the grant lookup is independent.
   *  - Grant-eligible action with NO active grant:
   *      require otpCode, verify via OtpClient, and on success write
   *      a fresh grant so subsequent ops within the window skip the
   *      provider. The grant write is best-effort: a failure to
   *      insert the grant row is logged but does NOT undo the
   *      already-verified destructive op.
   *
   * Throws AppError on failure. The returned `otpId` is what callers
   * forward into `AuditService.write({ otpId, ... })` so audit rows
   * stay attributable to the original OTP even when written under a
   * subsequent grant (we reuse the grant's otp_id).
   */
  private async verifyOtp(
    actor: string,
    otpCode: string | undefined,
    grantEligible: boolean,
  ): Promise<{ otpId: string }> {
    return verifyOtpWithGrant(
      { otp: this.otp, grant: this.grant, log: this.log },
      {
        actor,
        action: OTP_SCOPE,
        otpCode,
        grantEligible,
        grantScope: GRANT_SCOPE,
      },
    );
  }

  async list(filter: ListMarbetesFilter): Promise<ListMarbetesResponse> {
    const { rows, total } = await this.repo.list(filter);
    const items = await Promise.all(rows.map((r) => this.toDetail(r)));
    return { total, limit: filter.limit, offset: filter.offset, items };
  }

  async counters(): Promise<MarbeteCountersResponse> {
    return this.repo.counters();
  }

  async detail(id: number): Promise<MarbeteDetailResponse> {
    const row = await this.repo.findById(id);
    if (!row) throw AppError.notFound(`marbete ${id} not found`);
    return this.toDetail(row);
  }

  async create(
    actor: string,
    req: CreateMarbeteRequest,
    otpCode: string | undefined,
    meta: RequestMeta = {},
  ): Promise<MarbeteDetailResponse> {
    const otpResult = await this.verifyOtp(actor, otpCode, true);

    let assignedInternalId: number | null = null;
    if (req.canvasUserId !== undefined) {
      assignedInternalId = await this.resolveCanvasStudent(req.canvasUserId);
    }

    // Store the operator-supplied code as the marbete number (public_uid)
    // so the catalog can mask it for display. The sha256 hash is kept as an
    // internal index for the MFA `code_hash` lookup.
    //
    // D4: the printed number is the SIS and is not a secret, so an optional
    // lenticular `secret_code` may carry the actual secret. When it is absent
    // both layers collapse to the same value, exactly as before this feature.
    const publicUid = req.code;
    const codeHash = sha256Hex(req.secret_code ?? req.code);
    let row: import('../repositories/pg-marbetes').MarbeteRow | null = null;
    try {
      row = await this.repo.insert({
        publicUid,
        codeHash,
        createdBy: actor,
        assignedStudentId: assignedInternalId,
      });
    } catch (err) {
      const e = err as { code?: string; constraint?: string };
      if (e.code === '23505' && e.constraint?.includes('public_uid')) {
        throw AppError.conflict('marbete code already exists');
      }
      throw err;
    }
    if (!row) throw AppError.internal('failed to insert marbete');

    const audit = new AuditService(this.deps.pool);
    await audit.write({
      actorId: actor,
      action: 'marbete.create',
      entityType: 'marbete',
      entityId: row.public_uid,
      afterJson: this.repo.toResponse(row),
      otpId: otpResult.otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.toDetail(row);
  }

  async update(
    actor: string,
    id: number,
    req: UpdateMarbeteRequest,
    otpCode: string | undefined,
    meta: RequestMeta = {},
  ): Promise<MarbeteDetailResponse> {
    const otpResult = await this.verifyOtp(actor, otpCode, true);

    const existing = await this.repo.findById(id);
    if (!existing) throw AppError.notFound(`marbete ${id} not found`);
    if (existing.deleted_at) throw AppError.conflict('cannot update a soft-deleted marbete');

    const before = this.repo.toResponse(existing);
    let updated: import('../repositories/pg-marbetes').MarbeteRow;

    if (req.canvasUserId !== undefined) {
      let nextAssignedStudentId: number | null;
      if (req.canvasUserId === null) {
        nextAssignedStudentId = null;
      } else {
        nextAssignedStudentId = await this.resolveCanvasStudent(req.canvasUserId);
      }
      const reassigningStudent =
        existing.assigned_student_id !== null &&
        existing.assigned_student_id !== nextAssignedStudentId;
      if (reassigningStudent) {
        updated = await this.reassignMarbeteWithCleanup(
          actor,
          id,
          nextAssignedStudentId,
          before,
          otpResult.otpId,
          meta,
        );
        return this.toDetail(updated);
      }
      const set = await this.repo.assign(id, nextAssignedStudentId);
      if (!set) throw AppError.notFound(`marbete ${id} not found`);
      const refreshed = await this.repo.findById(id);
      if (!refreshed) throw AppError.notFound(`marbete ${id} not found`);
      updated = refreshed;
    } else if (req.status) {
      const set = await this.repo.setStatus(id, req.status as MarbeteStatus);
      if (!set) throw AppError.notFound(`marbete ${id} not found`);
      updated = set;
    } else {
      updated = existing;
    }

    const audit = new AuditService(this.deps.pool);
    const action =
      req.canvasUserId !== undefined ? 'marbete.assign' : 'marbete.update';
    await audit.write({
      actorId: actor,
      action,
      entityType: 'marbete',
      entityId: updated.public_uid,
      beforeJson: before,
      afterJson: this.repo.toResponse(updated),
      otpId: otpResult.otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.toDetail(updated);
  }

  /**
   * S1: reassigning a marbete to another student (or unassigning it) must not
   * leave the previously bound device authorized for that marbete. In one
   * transaction the current delivery is returned, the previously bound device
   * is soft-revoked, and the marbete's student is updated with its audit rows.
   */
  private async reassignMarbeteWithCleanup(
    actor: string,
    id: number,
    nextAssignedStudentId: number | null,
    before: ReturnType<PgMarbeteRepo['toResponse']>,
    otpId: string,
    meta: RequestMeta,
  ): Promise<import('../repositories/pg-marbetes').MarbeteRow> {
    const txPool = this.deps.pool as unknown as {
      tx<T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T>;
    };
    const revokedDeviceIds: number[] = [];
    const updated = await txPool.tx(async (client) => {
      const audit = new AuditService(client);
      const assignments = new PgDeviceEnrollmentRepo(client);
      const current = await assignments.findCurrentAssignmentByMarbeteForUpdate(id);
      if (current) {
        const returned = await assignments.returnAssignment({
          assignmentId: current.id,
          devueltoPor: actor,
          motivo: 'replaced',
        });
        if (returned) {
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
          const dispositivos = new PgDispositivoRepo(client);
          const previousDevice = await dispositivos.findById(returned.dispositivo_id);
          if (previousDevice?.status === 'active') {
            const revoked = await dispositivos.softRevoke(
              previousDevice.id,
              'marbete_reasignado',
            );
            if (revoked) {
              revokedDeviceIds.push(revoked.id);
              await audit.write({
                actorId: actor,
                action: 'dispositivo.revoke',
                entityType: 'dispositivo',
                entityId: String(revoked.id),
                beforeJson: dispositivos.toResponse(previousDevice),
                afterJson: dispositivos.toResponse(revoked),
                otpId,
                ip: meta.ip ?? null,
                userAgent: meta.userAgent ?? null,
              });
            }
          }
        }
      }
      const repo = new PgMarbeteRepo(client);
      const set = await repo.assign(id, nextAssignedStudentId);
      if (!set) throw AppError.notFound(`marbete ${id} not found`);
      const refreshed = await repo.findById(id);
      const after = refreshed ?? set;
      await audit.write({
        actorId: actor,
        action: 'marbete.assign',
        entityType: 'marbete',
        entityId: after.public_uid,
        beforeJson: before,
        afterJson: repo.toResponse(after),
        otpId,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      });
      return after;
    });
    if (revokedDeviceIds.length > 0) {
      await this.deviceRevokedPush?.notify(revokedDeviceIds);
    }
    return updated;
  }

  async delete(
    actor: string,
    id: number,
    req: DeleteMarbeteRequest,
    otpCode: string | undefined,
    meta: RequestMeta = {},
  ): Promise<MarbeteDetailResponse> {
    const otpResult = await this.verifyOtp(actor, otpCode, true);

    const existing = await this.repo.findById(id);
    if (!existing) throw AppError.notFound(`marbete ${id} not found`);
    if (existing.deleted_at) throw AppError.conflict('marbete already deleted');

    const before = this.repo.toResponse(existing);
    const row = await this.repo.softDelete(id, req.reason);
    if (!row) throw AppError.notFound(`marbete ${id} not found`);

    const audit = new AuditService(this.deps.pool);
    await audit.write({
      actorId: actor,
      action: 'marbete.delete',
      entityType: 'marbete',
      entityId: row.public_uid,
      beforeJson: before,
      afterJson: this.repo.toResponse(row),
      otpId: otpResult.otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });
    return this.toDetail(row);
  }

  /**
   * WU #3 / Polish WU v4: bulk create up to 200 marbetes in one atomic
   * transaction. The full insert is gated by an OTP for scope `marbete`. Duplicates — both intra-batch and
   * against existing rows — are reported as per-row failures without
   * aborting the rest of the batch; a single audit_log row is written
   * in the same transaction so a rollback also rolls back the audit.
   *
   * The audit `metadata` payload carries `{ count, source, fileName,
   * publicUids }` so a downstream auditor can reconcile the operation
   * without joining on the marbetes table.
   */
  async bulkCreate(
    actor: string,
    req: BulkCreateMarbetesRequest,
    source: 'json' | 'csv' | 'xlsx',
    fileName: string | null,
    otpCode: string | undefined,
    meta: RequestMeta = {},
  ): Promise<BulkCreateMarbetesResponse> {
    const otpResult = await this.verifyOtp(actor, otpCode, true);

    const failures: BulkCreateMarbeteFailure[] = [];
    const successes: BulkCreateMarbeteSuccess[] = [];

    // ---- Intra-batch duplicate detection (Map preserves insertion order) ----
    const seen = new Map<string, number>(); // code -> first-seen index
    const survivors: { index: number; code: string }[] = [];
    req.items.forEach((item, index) => {
      const firstIdx = seen.get(item.code);
      if (firstIdx === undefined) {
        seen.set(item.code, index);
        survivors.push({ index, code: item.code });
      } else {
        const reason = 'duplicate in batch';
        failures.push({
          index,
          line: null,
          code: item.code,
          reason,
          category: reasonToCategory(reason),
        });
      }
    });

    // ---- DB duplicate pre-check ----
    const codeHashes = survivors.map((s) => sha256Hex(s.code));
    const existingHashes = await this.repo.findExistingCodeHashes(codeHashes);
    const existingSet = new Set(existingHashes);

    const ready: { index: number; code: string; codeHash: string; publicUid: string }[] = [];
    for (const survivor of survivors) {
      const codeHash = sha256Hex(survivor.code);
      if (existingSet.has(codeHash)) {
        const reason = 'code already exists';
        failures.push({
          index: survivor.index,
          line: null,
          code: survivor.code,
          reason,
          category: reasonToCategory(reason),
        });
        continue;
      }
      ready.push({
        index: survivor.index,
        code: survivor.code,
        codeHash,
        publicUid: survivor.code,
      });
    }

    let auditId: number | null = null;

    if (ready.length > 0) {
      // The Fastify pg plugin exposes `tx<T>(fn)` which manages the
      // BEGIN/COMMIT/ROLLBACK lifecycle and the client release for us.
      // All inserts and the audit_log row happen inside the same
      // transaction so a rollback also rolls back the audit.
      //
      // Audit policy: a `marbete.bulk_create` row is emitted only when
      // the batch had zero failures (i.e. every submitted item was
      // inserted). When any item was rejected as a duplicate, the
      // operator gets the per-row detail in the response body and
      // `auditId` stays null so the response shape distinguishes a
      // clean batch from a partially-rejected one.
      const txPool = this.deps.pool as unknown as {
        tx<T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T>;
      };
      auditId = await txPool.tx(async (client) => {
        try {
          const inserted = await this.repo.bulkInsert(
            client,
            ready.map((r) => ({
              publicUid: r.publicUid,
              codeHash: r.codeHash,
              createdBy: actor,
            })),
          );

          // Map the inserted rows back to the original indexes for the
          // successes list (preserves input order).
          const byUid = new Map(inserted.map((row) => [row.public_uid, row]));
          for (const r of ready) {
            const row = byUid.get(r.publicUid);
            if (!row) throw AppError.internal('bulk_insert_returned_incomplete');
            successes.push({
              id: row.id,
              publicUid: row.public_uid,
              status: row.status,
            });
          }

          if (failures.length > 0) {
            // Partial-success batch: skip the audit row. The caller can
            // re-submit the failed codes separately if needed.
            return null;
          }

          const auditRow = await client.query<{ id: number }>(
            `INSERT INTO audit_log
               (actor_id, actor_email, action, entity_type, entity_id,
                after_jsonb, otp_id, ip, user_agent)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::inet, $9)
             RETURNING id`,
            [
              actor,
              null,
              'marbete.bulk_create',
              'marbete',
              fileName ?? 'inline-json',
              JSON.stringify({
                count: req.items.length,
                created: successes.length,
                source,
                fileName,
                publicUids: successes.map((s) => s.publicUid),
                reason: req.reason ?? null,
              }),
              otpResult.otpId,
              meta.ip ?? null,
              meta.userAgent ?? null,
            ],
          );
          return auditRow.rows[0]?.id ?? null;
        } catch (err) {
          // Map pg 23505 to a proper AppError so the global error
          // handler can render a structured 409 envelope instead of
          // dropping the raw pg error into the "Unknown" branch
          // (which historically caused the bulk-xlsx route to log
          // both the raw pg error AND FST_ERR_REP_ALREADY_SENT
          // because the response was effectively double-sent).
          //
          // The realistic race is on `marbetes_public_uid_key` or
          // `marbetes_pkey` after `findExistingCodeHashes` cleared
          // the path a millisecond earlier; we don't try to
          // distinguish — any 23505 from this transactional path is
          // a conflict the client can retry.
          const pgErr = err as { code?: string; constraint?: string };
          if (pgErr.code === '23505') {
            throw new AppError(
              'marbete_bulk_conflict',
              `bulk insert collided with an existing marbete (constraint: ${pgErr.constraint ?? 'unknown'})`,
              409,
              { constraint: pgErr.constraint ?? null },
            );
          }
          // Re-throw everything else (connection errors, AppError.internal
          // raised by the success-mapping loop, audit_log unique violations,
          // etc.) unchanged so the caller can keep its existing contract.
          throw err;
        }
      });
    }
    // When `ready.length === 0` (the whole batch was duplicates) we
    // deliberately do NOT write an audit row: nothing was inserted, so
    // there's nothing to reconcile. `auditId` stays null per the contract.

    // Failures already carry their original input index, so a single
    // sort puts them in submission order for the operator. Successes
    // are appended in `ready` order (which itself preserves input
    // order thanks to the dup-detection map), so they don't need a
    // second pass.
    failures.sort((a, b) => a.index - b.index);

    return {
      total: req.items.length,
      created: successes.length,
      failed: failures.length,
      successes,
      failures,
      auditId,
    };
  }

  /**
   * WU #1: audit-only read that returns the unmasked publicUid.
   *
   * The marbete is NOT mutated. The original scanned code is never recoverable
   * (only code_hash is stored), so "reveal" simply lifts the mask so an
   * admin can read out the full identifier to a student or auditor.
   *
   * Side effects: a single audit_log entry with the supplied motivo +
   * comentario folded into `after_jsonb`. The OTP scope `marbete.reveal`
   * is forwarded to OtpClient.verify when AUTH_OTP_REQUIRED is enabled.
   *
   * Audit action is 'marbete.reveal' (enum value added in migration 0008).
   */
  async reveal(
    actor: string,
    id: number,
    req: RevealMarbeteRequest,
    otpCode: string | undefined,
    meta: RequestMeta = {},
  ): Promise<RevealMarbeteResponse> {
    const otpResult = await this.verifyOtp(actor, otpCode, false);

    const row = await this.repo.findById(id);
    if (!row) throw AppError.notFound(`marbete ${id} not found`);
    if (row.deleted_at) throw AppError.conflict('marbete already deleted');

    const audit = new AuditService(this.deps.pool);
    await audit.write({
      actorId: actor,
      // 'marbete.reveal' is added to the audit_action SQL enum by
      // migration 0008_audit_action_reveal.sql. The shared AuditAction
      // Zod enum intentionally stays in sync with the SQL enum on a
      // per-PR basis; cast here until the next shared-package bump.
      action: 'marbete.reveal' as AuditAction,
      entityType: 'marbete',
      entityId: row.public_uid,
      metadata: { motivo: req.motivo, comentario: req.comentario ?? null },
      otpId: otpResult.otpId,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent ?? null,
    });

    return {
      code: row.public_uid,
      revealedAt: new Date().toISOString(),
    };
  }

  private async toDetail(
    row: import('../repositories/pg-marbetes').MarbeteRow,
  ): Promise<MarbeteDetailResponse> {
    const base = this.repo.toResponse(row);
    let student: MarbeteDetailResponse['student'] = null;
    if (row.assigned_student_id !== null) {
      const s = await this.repo.studentOf(row.assigned_student_id);
      if (s) {
        student = {
          id: s.id,
          canvasUserId: s.canvas_user_id,
          sisId: s.sis_id,
          fullName: s.full_name,
          email: s.email,
        };
      }
    }
    return { ...base, maskedCode: maskCode(row.public_uid), student };
  }

  /**
   * Read the actor's current grant status. When a grant service is
   * wired (production), the response reflects the active window;
   * otherwise the actor has no grant and the route returns the
   * "no grant" shape so the UI can degrade gracefully.
   *
   * Only grant-eligible actions share this cache (`marbete.reveal`
   * remains per-op OTP), but the route surfaces one composite
   * `OtpGrantStatusResponse` because the UI asks once on dialog open
   * and toggles the OTP field off for all destructive flows.
   */
  async getGrantStatus(actor: string): Promise<{
    active: boolean;
    expiresAt: string | null;
  }> {
    if (!this.grant) {
      return { active: false, expiresAt: null };
    }
    const existing = await this.grant.findActive(actor, GRANT_SCOPE);
    if (!existing) {
      return { active: false, expiresAt: null };
    }
    return {
      active: true,
      expiresAt: existing.expires_at.toISOString(),
    };
  }
}
