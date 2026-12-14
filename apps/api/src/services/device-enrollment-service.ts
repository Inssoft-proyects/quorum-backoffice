/**
 * Device enrollment service: the ADMINISTRATOR-driven registration journey.
 *
 * This service owns the registro (the QR the administrator presents) and the
 * two no-session redemptions the mobile app performs with the chain. It never
 * touches the access plane: nothing here writes `device_requests`, decides an
 * access request, or feeds `/api/v1/mfa/*` or `/api/v1/access-decisions`.
 *
 * Two authorization planes, one human moment (D1):
 *
 *   - Opening the registro: session + `admin` role + operator OTP.
 *   - Redeeming the chain: no session at all, because the app performing the
 *     call runs on the device being registered.
 *
 * Security posture:
 *
 *   - The chain is derived per 5-minute window from a server secret plus the
 *     registro nonce. It is never persisted and never echoed in an error.
 *   - The issuer's CURRENT role is re-read on every redemption, so a demoted
 *     administrator cannot keep enrolling (D2).
 *   - Revocation kills live chains because every redemption re-reads
 *     `revoked_at` from the row instead of trusting the chain alone.
 *   - Neither `serial_number` nor `marbete_code` ever reaches a log line, an
 *     error envelope or a denial audit entry (D9).
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type {
  AuditAction,
  CreateEnrollmentRequest,
  EnrollmentChainResponse,
  EnrollmentClosedResponse,
  EnrollmentIssuedResponse,
  EnrollmentListResponse,
  EnrollmentRevokedResponse,
  EnrollmentSummary,
  RegisterDeviceRequest,
  RegisterDeviceResponse,
  UserRole,
} from '@quorum-backoffice/shared';
import { AppError } from '../lib/errors';
import {
  CHAIN_WINDOW_SECONDS,
  currentWindowExp,
  deriveChain,
  verifyChain,
} from '../lib/enrollment-chain';
import { PgDeviceEnrollmentRepo, type EnrollmentRow } from '../repositories/pg-device-enrollments';
import { PgDeviceRequestRepo } from '../repositories/pg-device-requests';
import { PgUserRepo } from '../repositories/pg-users';
import { EnrollmentQuotaExceededError } from '../repositories/pg-device-enrollments';
import { DispositivosService } from './dispositivos-service';
import { AuditService } from './audit-service';
import type { OtpClient } from './otp-client';

/**
 * Structural views of the collaborators, so the unit tests can drive every
 * branch without a database and the service never depends on a concrete
 * implementation beyond the default wiring.
 */
export type EnrollmentRepoLike = Pick<
  PgDeviceEnrollmentRepo,
  | 'insertEnrollment'
  | 'findByRegistroId'
  | 'findById'
  | 'closeEnrollment'
  | 'revokeEnrollment'
  | 'listEnrollments'
  | 'registerDevice'
  | 'findRegisteredDevice'
  | 'listPendingDevices'
  | 'insertAssignment'
  | 'findCurrentAssignmentByDispositivo'
  | 'findCurrentAssignmentByMarbete'
  | 'findAssignmentById'
  | 'returnAssignment'
  | 'listAssignmentsByDispositivo'
>;

export type UserRepoLike = Pick<PgUserRepo, 'findById'>;
export type AuditLike = Pick<AuditService, 'write'>;

/** Administrator acting on the registration plane. */
export interface EnrollmentActor {
  id: number;
  email: string;
  role: UserRole;
}

/** Request metadata captured for the audit trail. */
export interface EnrollmentMeta {
  ip?: string | null;
  userAgent?: string | null;
}

export interface DeviceEnrollmentServiceDeps {
  pool: pg.Pool;
  log: FastifyBaseLogger;
  otp: OtpClient;
  config: {
    SESSION_SECRET: string;
    DEVICE_ENROLLMENT_CHAIN_SECRET?: string | undefined;
    DEVICE_ENROLLMENT_DEFAULT_TTL_MINUTES: number;
    DEVICE_ENROLLMENT_MAX_TTL_MINUTES: number;
    DEVICE_ENROLLMENT_DEFAULT_MAX_EQUIPOS: number;
  };
}

/**
 * Resolves the chain key.
 *
 * A dedicated secret wins. Otherwise a SEPARATE sub-key is derived from
 * SESSION_SECRET with a fixed label, so the chain key is never the session
 * signing key itself and no existing deployment must add an environment
 * variable to boot.
 */
export function resolveChainSecret(config: DeviceEnrollmentServiceDeps['config']): string {
  if (config.DEVICE_ENROLLMENT_CHAIN_SECRET) return config.DEVICE_ENROLLMENT_CHAIN_SECRET;
  return createHash('sha256')
    .update(createHmac('sha256', config.SESSION_SECRET).update('enrollment-chain/v1').digest())
    .digest('hex');
}

/** Denial errors of this plane. They never carry a value, only a category. */
function deny(code: string, message: string, status: number): AppError {
  return new AppError(code, message, status);
}

export class DeviceEnrollmentService {
  private readonly repo: EnrollmentRepoLike;
  private readonly users: UserRepoLike;
  private readonly audit: AuditLike;
  private readonly chainSecret: string;
  private readonly dispositivos: Pick<DispositivosService, 'registerFromEnrollment'>;
  private readonly now: () => number;

  constructor(
    private readonly deps: DeviceEnrollmentServiceDeps,
    options: {
      now?: () => number;
      repo?: EnrollmentRepoLike;
      users?: UserRepoLike;
      audit?: AuditLike;
      dispositivos?: Pick<DispositivosService, 'registerFromEnrollment'>;
    } = {},
  ) {
    this.repo = options.repo ?? new PgDeviceEnrollmentRepo(deps.pool);
    this.users = options.users ?? new PgUserRepo(deps.pool);
    this.audit = options.audit ?? new AuditService(deps.pool);
    this.dispositivos = options.dispositivos ?? new DispositivosService(deps);
    this.chainSecret = resolveChainSecret(deps.config);
    this.now = options.now ?? (() => Date.now());
  }

  // ---- E1: open a registro ----------------------------------------------

  async issue(
    actor: EnrollmentActor,
    req: CreateEnrollmentRequest,
    otpCode: string | undefined,
    meta: EnrollmentMeta = {},
  ): Promise<EnrollmentIssuedResponse> {
    const otp = await this.verifyOtp(actor, 'dispositivo.enroll', otpCode);

    const ttlMinutos = this.clampTtl(req.ttl_minutos);
    const maxEquipos = req.max_equipos ?? this.deps.config.DEVICE_ENROLLMENT_DEFAULT_MAX_EQUIPOS;
    const nonce = randomBytes(32).toString('hex');

    const row = await this.repo.insertEnrollment({
      actorId: String(actor.id),
      roleAtIssue: actor.role,
      nonce,
      lote: req.lote ?? null,
      maxEquipos,
      ttlMinutos,
    });

    await this.writeAudit({
      actor,
      action: 'dispositivo.registro_emitido',
      entityId: row.registro_id,
      metadata: {
        max_equipos: row.max_equipos,
        ttl_minutos: ttlMinutos,
        lote: row.lote,
        role_at_issue: row.role_at_issue,
      },
      otpId: otp.otpId,
      meta,
    });

    return {
      registro_id: row.registro_id,
      expires_at: row.expires_at.toISOString(),
      max_equipos: row.max_equipos,
      autorizado_por: actor.email,
      lote: row.lote,
    };
  }

  // ---- E1b': the chain of the current window ----------------------------

  async chainFor(registroId: string, actor: EnrollmentActor): Promise<EnrollmentChainResponse> {
    const row = await this.requireEnrollment(registroId);
    await this.assertIssuerStillAdmin(actor);
    this.assertIssuable(row, 'read');

    const exp = currentWindowExp(this.now());
    const chain = deriveChain({
      secret: this.chainSecret,
      registroId: row.registro_id,
      nonce: row.nonce,
      exp,
    });

    return {
      chain,
      expira_en: new Date(exp * 1000).toISOString(),
      equipos_registrados: row.equipos_registrados,
      restantes: Math.max(0, row.max_equipos - row.equipos_registrados),
    };
  }

  // ---- E2: redeem a device -----------------------------------------------

  async redeemDevice(
    registroId: string,
    req: RegisterDeviceRequest,
    meta: EnrollmentMeta = {},
  ): Promise<{ status: 201 | 200; body: RegisterDeviceResponse }> {
    const row = await this.requireChain(registroId, req.chain);
    // `requireChain` already proved the issuer exists and is still an admin; the
    // email is the only field the envelope exposes, never an internal id.
    const issuer = await this.users.findById(Number(row.actor_id));
    if (!issuer) throw AppError.internal('enrollment issuer unavailable');
    const existing = await this.repo.findRegisteredDevice(row.id, req.serial_number);
    if (existing) {
      const device = await this.dispositivos.registerFromEnrollment({
        serialNumber: req.serial_number, brand: req.brand, model: req.model,
      }, row.actor_id, meta);
      return { status: 200, body: {
        dispositivo: this.deviceSummary(device, req),
        registro: this.quotaSnapshot(row),
        autorizado_por: issuer.email,
        already_registered: true,
      } };
    }
    if (row.equipos_registrados >= row.max_equipos) {
      throw deny('deny.registro_agotado', 'registro quota exhausted', 409);
    }
    const device = await this.dispositivos.registerFromEnrollment({
      serialNumber: req.serial_number, brand: req.brand, model: req.model,
    }, row.actor_id, meta);
    try {
      const register = (repo: EnrollmentRepoLike) => repo.registerDevice({
        enrollmentId: row.id, dispositivoId: device.id, serialNumber: req.serial_number,
        osVersion: req.os_version, appVersion: req.app_version,
      });
      const result = this.repo instanceof PgDeviceEnrollmentRepo
        ? await this.withSerialLock(req.serial_number, async (client) => {
            const exists = await client.query('SELECT 1 FROM dispositivos WHERE id = $1', [device.id]);
            if (exists.rowCount === 0) {
              throw AppError.conflict('dispositivo registration conflict');
            }
            return register(this.repo);
          })
        : await register(this.repo);
      const snapshot = this.quotaSnapshot(result.enrollment);
      if (result.kind === 'already') {
        return { status: 200, body: {
          dispositivo: this.deviceSummary(device, req), registro: snapshot,
          autorizado_por: issuer.email, already_registered: true,
        } };
      }
      await this.writeAudit({
        actor: { id: issuer.id, email: issuer.email, role: issuer.role },
        action: 'dispositivo.registrado', entityId: String(device.id),
        metadata: { registro_id: row.registro_id, dispositivo_id: device.id }, meta,
      });
      return { status: 201, body: {
        dispositivo: this.deviceSummary(device, req), registro: snapshot,
        autorizado_por: issuer.email,
      } };
    } catch (error) {
      if (error instanceof EnrollmentQuotaExceededError) {
        throw deny('deny.registro_agotado', 'registro quota exhausted', 409);
      }
      throw error;
    }
  }

  private deviceSummary(device: import('@quorum-backoffice/shared').DispositivoDetailResponse, req: RegisterDeviceRequest) {
    return {
      id: device.id, serial_number: device.serialNumber, brand: device.brand, model: device.model,
      os_version: req.os_version ?? null, app_version: req.app_version ?? null,
      status: device.status, created_at: device.createdAt,
    };
  }

  // ---- E1c: close a registro --------------------------------------------

  async close(
    registroId: string,
    actor: EnrollmentActor,
    meta: EnrollmentMeta = {},
  ): Promise<EnrollmentClosedResponse> {
    const row = await this.requireEnrollment(registroId);
    await this.assertIssuerStillAdmin(actor);

    const closed = await this.repo.closeEnrollment(row.registro_id);
    if (!closed) {
      // Already closed or revoked: report the terminal state instead of
      // pretending the call succeeded.
      throw deny('deny.registro_expirado', 'registro is no longer open', 410);
    }

    await this.writeAudit({
      actor,
      action: 'dispositivo.update',
      entityId: closed.registro_id,
      metadata: { transition: 'close', status: closed.status },
      meta,
    });

    return { cerrado_en: (closed.closed_at ?? new Date()).toISOString() };
  }

  /**
   * Revokes the registro. Every live chain dies with it, because redemption
   * re-reads `revoked_at` (D2) instead of trusting the chain alone.
   */
  async revoke(
    registroId: string,
    actor: EnrollmentActor,
    meta: EnrollmentMeta = {},
  ): Promise<EnrollmentRevokedResponse> {
    const row = await this.requireEnrollment(registroId);
    await this.assertIssuerStillAdmin(actor);

    const revoked = await this.repo.revokeEnrollment(row.registro_id, actor.email);
    if (!revoked) throw deny('deny.registro_unknown', 'registro is already revoked', 409);

    await this.writeAudit({
      actor,
      action: 'dispositivo.update',
      entityId: revoked.registro_id,
      metadata: { transition: 'revoke', status: revoked.status },
      meta,
    });

    return { revocado_en: (revoked.revoked_at ?? new Date()).toISOString() };
  }

  // ---- reads -------------------------------------------------------------

  async list(input: {
    limit: number;
    offset: number;
    status?: 'open' | 'closed' | 'revoked';
  }): Promise<EnrollmentListResponse> {
    const { rows, total } = await this.repo.listEnrollments(input);
    return { total, items: rows.map((row) => this.toSummary(row)) };
  }

  private toSummary(row: EnrollmentRow): EnrollmentSummary {
    return {
      registro_id: row.registro_id,
      status: row.status,
      actor_id: row.actor_id,
      role_at_issue: row.role_at_issue,
      lote: row.lote,
      issued_at: row.issued_at.toISOString(),
      expires_at: row.expires_at.toISOString(),
      max_equipos: row.max_equipos,
      equipos_registrados: row.equipos_registrados,
      closed_at: row.closed_at ? row.closed_at.toISOString() : null,
      revoked_at: row.revoked_at ? row.revoked_at.toISOString() : null,
    };
  }

  // ---- shared guards -----------------------------------------------------

  /**
   * Loads a registro or answers `deny.registro_unknown` (401). The caller
   * learns only that the identifier does not exist.
   */
  protected async requireEnrollment(registroId: string): Promise<EnrollmentRow> {
    const row = await this.repo.findByRegistroId(registroId);
    if (!row) throw deny('deny.registro_unknown', 'unknown registro', 401);
    return row;
  }

  /**
   * Re-reads the issuer's CURRENT role (D2). A demoted or deleted
   * administrator loses the registro immediately, whatever the session says.
   */
  protected async assertIssuerStillAdmin(actor: EnrollmentActor): Promise<void> {
    const user = await this.users.findById(actor.id);
    if (!user || user.role !== 'admin') {
      throw AppError.forbidden('issuer_no_longer_authorized');
    }
  }

  /** A registro must be open, unrevoked and unexpired to be used. */
  protected assertIssuable(row: EnrollmentRow, _intent: 'read' | 'redeem'): void {
    if (row.revoked_at) throw deny('deny.registro_expirado', 'registro revoked', 410);
    if (row.status !== 'open') throw deny('deny.registro_expirado', 'registro closed', 410);
    if (row.expires_at.getTime() <= this.now()) {
      throw deny('deny.registro_expirado', 'registro expired', 410);
    }
  }

  /**
   * Public entry point for the assignment service: verifies a redemption chain
   * and returns the registro it authorizes. Kept as a thin delegate so the
   * window rules live in exactly one place.
   */
  async validateChainForRedemption(registroId: string, chain: string): Promise<EnrollmentRow> {
    return this.requireChain(registroId, chain);
  }

  /**
   * Verifies the chain for a redemption and returns the registro it belongs
   * to. Malformed, stale, forged and foreign chains all collapse into
   * `deny.cadena_invalida` so the client can only re-scan.
   */
  protected async requireChain(registroId: string, chain: string): Promise<EnrollmentRow> {
    const row = await this.requireEnrollment(registroId);
    this.assertIssuable(row, 'redeem');

    const verdict = verifyChain({
      chain,
      secret: this.chainSecret,
      registroId: row.registro_id,
      nonce: row.nonce,
      nowMs: this.now(),
    });
    if (!verdict.ok) throw deny('deny.cadena_invalida', 'invalid chain', 422);

    // Revocation and demotion are checked AFTER the chain, so a revoked
    // registro never leaks whether the chain itself was valid.
    const issuer = await this.users.findById(Number(row.actor_id));
    if (!issuer || issuer.role !== 'admin') {
      throw deny('deny.registro_expirado', 'registro no longer authorized', 410);
    }
    return row;
  }

  private async withSerialLock<T>(
    serialNumber: string,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const runner = this.deps.pool as unknown as {
      tx?: <R>(callback: (client: pg.PoolClient) => Promise<R>) => Promise<R>;
      connect?: () => Promise<pg.PoolClient>;
    };
    const withLock = async (client: pg.PoolClient): Promise<T> => {
      await new PgDeviceRequestRepo(client).lockSerial(serialNumber);
      return fn(client);
    };
    if (typeof runner.tx === 'function') return runner.tx(withLock);
    if (typeof runner.connect !== 'function') {
      throw AppError.internal('No se pudo procesar la solicitud.');
    }
    const client = await runner.connect();
    try {
      await client.query('BEGIN');
      const result = await withLock(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  protected quotaSnapshot(row: EnrollmentRow): { equipos_registrados: number; restantes: number } {
    return {
      equipos_registrados: row.equipos_registrados,
      restantes: Math.max(0, row.max_equipos - row.equipos_registrados),
    };
  }

  /** Window length, exposed so a route/documentation can state the rotation. */
  static readonly chainWindowSeconds = CHAIN_WINDOW_SECONDS;

  protected async verifyOtp(
    actor: EnrollmentActor,
    scope: string,
    otpCode: string | undefined,
  ): Promise<{ otpId: string }> {
    if (!otpCode) throw AppError.badRequest('otp_code_required');
    const result = await this.deps.otp.verify({
      subject: actor.email,
      scope,
      code: otpCode,
    });
    if (!result.ok) {
      // Never distinguish invalid/expired/locked to the caller.
      throw AppError.unauthorized('otp_invalid');
    }
    return { otpId: result.otpId };
  }

  protected async writeAudit(input: {
    actor?: EnrollmentActor | null;
    action: AuditAction;
    entityId?: string | null;
    metadata?: Record<string, unknown>;
    otpId?: string | null;
    meta?: EnrollmentMeta;
  }): Promise<void> {
    await this.audit.write({
      actorId: input.actor ? String(input.actor.id) : 'unknown',
      actorEmail: input.actor?.email ?? null,
      action: input.action,
      entityType: 'device_enrollment',
      entityId: input.entityId ?? null,
      metadata: input.metadata,
      otpId: input.otpId ?? null,
      ip: input.meta?.ip ?? null,
      userAgent: input.meta?.userAgent ?? null,
    });
  }

  protected clampTtl(requested: number | undefined): number {
    const fallback = this.deps.config.DEVICE_ENROLLMENT_DEFAULT_TTL_MINUTES;
    const ceiling = this.deps.config.DEVICE_ENROLLMENT_MAX_TTL_MINUTES;
    const ttl = requested ?? fallback;
    return Math.min(Math.max(ttl, 5), ceiling);
  }
}
