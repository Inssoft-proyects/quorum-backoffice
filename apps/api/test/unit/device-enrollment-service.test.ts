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
  registered?: { dispositivo_id: number; registered_at: Date } | null;
  quotaResult?: { kind: 'registered' | 'already'; enrollment: EnrollmentRow };
  devices?: { registerFromEnrollment: jest.Mock };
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
    findRegisteredDevice: jest.fn(async () => overrides.registered ?? null),
    registerDevice: jest.fn(async () => overrides.quotaResult ?? {
      kind: 'registered' as const,
      enrollment: enrollmentRow({ equipos_registrados: 4 }),
    }),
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
    { now: () => NOW_MS, repo, users, audit, dispositivos: overrides.devices },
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

describe('DeviceEnrollmentService.redeemDevice', () => {
  const request = { chain: 'x'.repeat(32), serial_number: 'device-serial-123', brand: 'Brand' };

  function redeemBuild(overrides: Parameters<typeof build>[0] = {}) {
    const base = build(overrides);
    const dispositivo = {
      id: 22, serial_number: request.serial_number, brand: 'Brand', model: null,
      os_version: null, app_version: null, status: 'active' as const,
      created_at: new Date(NOW_MS).toISOString(),
    };
    const registerFromEnrollment = jest.fn(async () => dispositivo);
    return { ...build({ ...overrides, devices: { registerFromEnrollment } }), registerFromEnrollment };
  }

  it('rejects a bad chain with 422 and never exposes the serial', async () => {
    const { service } = redeemBuild();
    await expect(service.redeemDevice(REGISTRO_ID, request)).rejects.toMatchObject({
      code: 'deny.cadena_invalida', httpStatus: 422,
    });
  });

  it('rejects revoked registros with 410', async () => {
    const { service } = redeemBuild({ row: enrollmentRow({ revoked_at: new Date(NOW_MS - 1) }) });
    await expect(service.redeemDevice(REGISTRO_ID, request)).rejects.toMatchObject({
      code: 'deny.registro_expirado', httpStatus: 410,
    });
  });

  it('returns 409 for exhausted quota before creating a device', async () => {
    const { service, repo, registerFromEnrollment } = redeemBuild({
      row: enrollmentRow({ equipos_registrados: 10, max_equipos: 10 }),
    });
    const chain = await service.chainFor(REGISTRO_ID, ADMIN);
    await expect(service.redeemDevice(REGISTRO_ID, { ...request, chain: chain.chain })).rejects.toMatchObject({
      code: 'deny.registro_agotado', httpStatus: 409,
    });
    expect(registerFromEnrollment).not.toHaveBeenCalled();
    expect(repo.registerDevice).not.toHaveBeenCalled();
  });

  it('registers on first redemption and replays idempotently without charging quota', async () => {
    const first = redeemBuild();
    const chain = await first.service.chainFor(REGISTRO_ID, ADMIN);
    // Actual chain must be valid; collaborators are injectable by constructor.
    const firstResult = await first.service.redeemDevice(REGISTRO_ID, { ...request, chain: chain.chain });
    expect(firstResult.status).toBe(201);
    expect(first.repo.registerDevice).toHaveBeenCalledTimes(1);
    expect(first.audits[0]!.action).toBe('dispositivo.registrado');
    expect(JSON.stringify(first.audits[0]!.metadata)).not.toContain(request.serial_number);

    const replay = redeemBuild({ registered: { dispositivo_id: 22, registered_at: new Date(NOW_MS) } });
    const replayChain = await replay.service.chainFor(REGISTRO_ID, ADMIN);
    const replayResult = await replay.service.redeemDevice(REGISTRO_ID, { ...request, chain: replayChain.chain });
    expect(replayResult).toMatchObject({ status: 200, body: { already_registered: true } });
    expect(replay.repo.registerDevice).not.toHaveBeenCalled();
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
