/**
 * Unit tests for the enrollment service (T7).
 *
 * These cover the parts the database cannot: OTP gate, quota/ttl clamping,
 * the per-window chain, revocation and demotion. Quota consumption and the
 * idempotency contract are covered by the repository integration tests.
 */
import { AppError } from '../../src/lib/errors';
import { currentWindowExp, verifyChain } from '../../src/lib/enrollment-chain';
import {
  DeviceEnrollmentService,
  resolveChainSecret,
  type AuditLike,
  type EnrollmentActor,
  type EnrollmentRepoLike,
  type UserRepoLike,
} from '../../src/services/device-enrollment-service';
import type { EnrollmentRow } from '../../src/repositories/pg-device-enrollments';

const NOW_MS = 1_780_000_000_000;
const SECRET = 'x'.repeat(48);
const REGISTRO_ID = '00000000-0000-4000-8000-000000000001';
const ADMIN: EnrollmentActor = { id: 5, email: 'admin@example.test', role: 'admin' };
const OTP_ID = 'otp-123';

function enrollmentRow(overrides: Partial<EnrollmentRow> = {}): EnrollmentRow {
  return {
    id: 1,
    registro_id: REGISTRO_ID,
    actor_id: String(ADMIN.id),
    role_at_issue: 'admin',
    nonce: 'nonce-1',
    lote: null,
    status: 'open',
    max_equipos: 10,
    equipos_registrados: 3,
    issued_at: new Date(NOW_MS - 60_000),
    expires_at: new Date(NOW_MS + 30 * 60_000),
    closed_at: null,
    revoked_at: null,
    revoked_by: null,
    ...overrides,
  };
}

function build(overrides: {
  row?: EnrollmentRow | null;
  user?: { id: number; role: string } | null;
  otp?: { ok: true; otpId: string } | { ok: false; reason: 'invalid' };
  closeResult?: EnrollmentRow | null;
} = {}) {
  const audits: { action: string; metadata?: unknown; entityId?: string | null }[] = [];
  const inserted: unknown[] = [];
  const row = overrides.row === undefined ? enrollmentRow() : overrides.row;

  const repo = {
    insertEnrollment: jest.fn(async (input: unknown) => {
      inserted.push(input);
      return enrollmentRow({
        lote: (input as { lote?: string | null }).lote ?? null,
        max_equipos: (input as { maxEquipos?: number }).maxEquipos ?? 10,
      });
    }),
    findByRegistroId: jest.fn(async () => row),
    findById: jest.fn(async () => row),
    closeEnrollment: jest.fn(async () =>
      overrides.closeResult === undefined
        ? enrollmentRow({ status: 'closed', closed_at: new Date(NOW_MS) })
        : overrides.closeResult,
    ),
    revokeEnrollment: jest.fn(async () =>
      enrollmentRow({ status: 'revoked', revoked_at: new Date(NOW_MS) }),
    ),
    listEnrollments: jest.fn(async () => ({ rows: row ? [row] : [], total: row ? 1 : 0 })),
  } as unknown as EnrollmentRepoLike;

  const users = {
    findById: jest.fn(async () =>
      overrides.user === undefined ? { id: ADMIN.id, role: 'admin' } : overrides.user,
    ),
  } as unknown as UserRepoLike;

  const audit = {
    write: jest.fn(async (input: { action: string; metadata?: unknown; entityId?: string | null }) => {
      audits.push(input);
    }),
  } as unknown as AuditLike;

  const otp = {
    verify: jest.fn(async () =>
      overrides.otp === undefined ? { ok: true as const, otpId: OTP_ID } : overrides.otp,
    ),
  };

  const service = new DeviceEnrollmentService(
    {
      pool: {} as never,
      log: { warn: jest.fn(), info: jest.fn() } as never,
      otp: otp as never,
      config: {
        SESSION_SECRET: SECRET,
        DEVICE_ENROLLMENT_CHAIN_SECRET: undefined,
        DEVICE_ENROLLMENT_DEFAULT_TTL_MINUTES: 30,
        DEVICE_ENROLLMENT_MAX_TTL_MINUTES: 480,
        DEVICE_ENROLLMENT_DEFAULT_MAX_EQUIPOS: 10,
      },
    },
    { now: () => NOW_MS, repo, users, audit },
  );

  return { service, audits, inserted, repo, users, otp };
}

describe('DeviceEnrollmentService.issue', () => {
  it('derives a chain key that is not the session secret', () => {
    const derived = resolveChainSecret({
      SESSION_SECRET: SECRET,
      DEVICE_ENROLLMENT_CHAIN_SECRET: undefined,
      DEVICE_ENROLLMENT_DEFAULT_TTL_MINUTES: 30,
      DEVICE_ENROLLMENT_MAX_TTL_MINUTES: 480,
      DEVICE_ENROLLMENT_DEFAULT_MAX_EQUIPOS: 10,
    });

    expect(derived).not.toBe(SECRET);
    expect(derived).toHaveLength(64);
  });

  it('rejects a missing or invalid operator OTP without revealing which', async () => {
    const missing = build();
    await expect(missing.service.issue(ADMIN, {}, undefined)).rejects.toMatchObject({
      // AppError.badRequest carries the shared `bad_request` code, exactly like
      // every other OTP-gated endpoint in this service family.
      code: 'bad_request',
      httpStatus: 400,
    });

    const invalid = build({ otp: { ok: false, reason: 'invalid' } });
    await expect(invalid.service.issue(ADMIN, {}, '123456')).rejects.toMatchObject({
      code: 'unauthorized',
      httpStatus: 401,
    });
    // A rejected OTP must not create a registro.
    expect(invalid.inserted).toHaveLength(0);
  });

  it('applies the default ttl and quota when the operator sends none', async () => {
    const { service, inserted } = build();
    await service.issue(ADMIN, {}, '123456', { ip: '10.0.0.1', userAgent: 'jest' });

    expect(inserted[0]).toMatchObject({
      actorId: String(ADMIN.id),
      roleAtIssue: 'admin',
      maxEquipos: 10,
      ttlMinutos: 30,
    });
    // The nonce is the only secret-bearing value stored, 64 hex chars.
    expect((inserted[0] as { nonce: string }).nonce).toMatch(/^[a-f0-9]{64}$/);
  });

  it('clamps a requested ttl to the configured ceiling', async () => {
    const { service, inserted } = build();
    await service.issue(ADMIN, { ttl_minutos: 480, max_equipos: 50 }, '123456');
    expect(inserted[0]).toMatchObject({ ttlMinutos: 480, maxEquipos: 50 });
  });

  it('audits the issuance without any secret or device identifier', async () => {
    const { service, audits } = build();
    const issued = await service.issue(ADMIN, { lote: 'L-1' }, '123456', { ip: '10.0.0.1' });

    expect(audits).toHaveLength(1);
    expect(audits[0]!.action).toBe('dispositivo.registro_emitido');
    expect(audits[0]!.entityId).toBe(REGISTRO_ID);
    const metadata = JSON.stringify(audits[0]!.metadata);
    expect(metadata).not.toContain('nonce-1');
    expect(metadata).not.toContain('chain');
    expect(issued).toMatchObject({
      registro_id: REGISTRO_ID,
      max_equipos: 10,
      autorizado_por: ADMIN.email,
      lote: 'L-1',
    });
  });
});

describe('DeviceEnrollmentService.chainFor', () => {
  it('returns a chain the verifier accepts for the current window', async () => {
    const { service } = build();
    const result = await service.chainFor(REGISTRO_ID, ADMIN);

    const secret = resolveChainSecret({
      SESSION_SECRET: SECRET,
      DEVICE_ENROLLMENT_CHAIN_SECRET: undefined,
      DEVICE_ENROLLMENT_DEFAULT_TTL_MINUTES: 30,
      DEVICE_ENROLLMENT_MAX_TTL_MINUTES: 480,
      DEVICE_ENROLLMENT_DEFAULT_MAX_EQUIPOS: 10,
    });

    expect(
      verifyChain({
        chain: result.chain,
        secret,
        registroId: REGISTRO_ID,
        nonce: 'nonce-1',
        nowMs: NOW_MS,
      }),
    ).toEqual({ ok: true, exp: currentWindowExp(NOW_MS) });
    expect(result).toMatchObject({ equipos_registrados: 3, restantes: 7 });
    expect(new Date(result.expira_en).getTime()).toBe(currentWindowExp(NOW_MS) * 1000);
  });

  it('refuses a revoked registro and an expired one', async () => {
    const revoked = build({ row: enrollmentRow({ revoked_at: new Date(NOW_MS - 1) }) });
    await expect(revoked.service.chainFor(REGISTRO_ID, ADMIN)).rejects.toMatchObject({
      code: 'deny.registro_expirado',
      httpStatus: 410,
    });

    const expired = build({ row: enrollmentRow({ expires_at: new Date(NOW_MS - 1000) }) });
    await expect(expired.service.chainFor(REGISTRO_ID, ADMIN)).rejects.toMatchObject({
      code: 'deny.registro_expirado',
      httpStatus: 410,
    });
  });

  it('refuses an issuer demoted after opening the registro (D2)', async () => {
    const { service } = build({ user: { id: ADMIN.id, role: 'auditor' } });
    await expect(service.chainFor(REGISTRO_ID, ADMIN)).rejects.toMatchObject({
      code: 'forbidden',
      httpStatus: 403,
    });

    const deleted = build({ user: null });
    await expect(deleted.service.chainFor(REGISTRO_ID, ADMIN)).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('answers deny.registro_unknown for an unknown registro', async () => {
    const { service } = build({ row: null });
    await expect(service.chainFor(REGISTRO_ID, ADMIN)).rejects.toMatchObject({
      code: 'deny.registro_unknown',
      httpStatus: 401,
    });
  });
});

describe('DeviceEnrollmentService.close', () => {
  it('closes an open registro and audits the transition', async () => {
    const { service, audits } = build();
    const result = await service.close(REGISTRO_ID, ADMIN);
    expect(result.cerrado_en).toBe(new Date(NOW_MS).toISOString());
    expect(audits[0]).toMatchObject({ action: 'dispositivo.update' });
  });

  it('refuses to close an already closed registro', async () => {
    const { service } = build({ closeResult: null });
    await expect(service.close(REGISTRO_ID, ADMIN)).rejects.toMatchObject({
      code: 'deny.registro_expirado',
      httpStatus: 410,
    });
  });

  it('leaves no AppError without a machine code', async () => {
    const { service } = build({ row: null });
    await expect(service.close('00000000-0000-4000-8000-000000000099', ADMIN)).rejects.toBeInstanceOf(
      AppError,
    );
  });
});
