import { AppError } from '../../src/lib/errors';
import { AssignmentConflictError, type AssignmentRow, type EnrollmentRow } from '../../src/repositories/pg-device-enrollments';
import { DeviceAssignmentService } from '../../src/services/device-assignment-service';
import type { ResolvedMarbete } from '../../src/services/device-enrollment-marbete';

const actor = { id: 7, email: 'admin@example.test', role: 'admin' as const };
const enrollment = { id: 2, registro_id: 'registro-1' } as EnrollmentRow;
const now = new Date('2026-01-01T00:00:00.000Z');
const assigned: AssignmentRow = {
  id: 4, dispositivo_id: 8, marbete_id: 9, student_id: 10, enrollment_id: 2,
  estado: 'entregado', entregado_en: now, entregado_por: '7', alta_pendiente: false,
  devuelto_en: null, devuelto_por: null, motivo_devolucion: null, created_at: now,
};
const resolved = {
  marbete: { id: 9, public_uid: 'SIS12345', status: 'active' },
  student: { id: 10, sis_id: 'SIS12345', canvas_user_id: 11, full_name: 'Student' },
  altaPendiente: false,
} as ResolvedMarbete;

function build(overrides: Record<string, unknown> = {}) {
  const repo = {
    findRegisteredDevice: jest.fn(async () => ({ dispositivo_id: 8, registered_at: now })),
    findCurrentAssignmentByDispositivo: jest.fn(async () => null),
    findCurrentAssignmentByDispositivoForUpdate: jest.fn(async () => null),
    findCurrentAssignmentByMarbete: jest.fn(async () => null),
    findCurrentAssignmentByMarbeteForUpdate: jest.fn(async () => null),
    insertAssignment: jest.fn(async () => assigned),
    returnAssignment: jest.fn(async () => ({ ...assigned, estado: 'devuelto', devuelto_en: now })),
    listAssignmentsByDispositivo: jest.fn(async () => ({ items: [], total: 0 })),
    ...overrides,
  };
  const resolver = { resolve: jest.fn(async () => resolved), ...(overrides['resolver'] as object | undefined) };
  const otp = { verify: jest.fn(async () => ({ ok: true as const, otpId: 'otp' })) };
  const audit = { write: jest.fn(async (_input?: { action: string }) => {}) };
  const service = new DeviceAssignmentService({
    repo: repo as never, marbeteResolution: resolver as never, otp: otp as never, audit: audit as never,
    transaction: overrides['transaction'] as never,
    enrollmentResolver: { requireChain: jest.fn(async () => enrollment) },
  });
  return { service, repo, resolver, otp, audit };
}

const fromEnrollment = { chain: 'x'.repeat(32), serial_number: 'serial-secret-123', marbete_code: 'code-secret-123' };

describe('DeviceAssignmentService', () => {
  it('delivers from a validated enrollment and audits ids only', async () => {
    const { service, repo, audit } = build();
    const result = await service.deliverFromEnrollment('registro-1', fromEnrollment, {}, actor);
    expect(result.status).toBe(201);
    expect(repo.insertAssignment).toHaveBeenCalledWith(expect.objectContaining({ dispositivoId: 8, marbeteId: 9 }));
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'dispositivo.entregado', entityId: '4' }));
    expect(JSON.stringify(audit.write.mock.calls)).not.toContain(fromEnrollment.serial_number);
    expect(JSON.stringify(audit.write.mock.calls)).not.toContain(fromEnrollment.marbete_code);
  });

  it('denies enrollment delivery to a device assigned to a different marbete without writing', async () => {
    const { service, repo, audit } = build({
      resolver: { resolve: jest.fn(async () => ({ ...resolved, marbete: { ...resolved.marbete, id: 12 } })) },
      findCurrentAssignmentByDispositivo: jest.fn(async () => assigned),
    });
    await expect(service.deliverFromEnrollment('registro-1', fromEnrollment, {}, actor)).rejects.toMatchObject({ code: 'deny.equipo_ya_asignado', httpStatus: 409 });
    expect(repo.returnAssignment).not.toHaveBeenCalled();
    expect(repo.insertAssignment).not.toHaveBeenCalled();
    expect(audit.write).not.toHaveBeenCalled();
  });

  it('returns an existing delivery idempotently without inserting again', async () => {
    const { service, repo } = build({ findCurrentAssignmentByDispositivo: jest.fn(async () => assigned) });
    const result = await service.deliverFromEnrollment('registro-1', fromEnrollment, {}, actor);
    expect(result).toMatchObject({ status: 200, body: { already_assigned: true } });
    expect(repo.insertAssignment).not.toHaveBeenCalled();
  });

  it.each([['marbete', 'deny.marbete_ya_asignado'], ['dispositivo', 'deny.equipo_ya_asignado']] as const)(
    'maps %s conflicts without echoing submitted identifiers', async (slot, code) => {
      const { service } = build({ insertAssignment: jest.fn(async () => { throw new AssignmentConflictError(slot); }) });
      await expect(service.deliverFromEnrollment('registro-1', fromEnrollment, {}, actor)).rejects.toMatchObject({ code, httpStatus: 409 });
      try { await service.deliverFromEnrollment('registro-1', fromEnrollment, {}, actor); } catch (e) {
        expect((e as Error).message).not.toContain(fromEnrollment.serial_number);
        expect((e as Error).message).not.toContain(fromEnrollment.marbete_code);
      }
    },
  );

  it('denies a serial outside the registro without leaking it', async () => {
    const { service } = build({ findRegisteredDevice: jest.fn(async () => null) });
    await expect(service.deliverFromEnrollment('registro-1', fromEnrollment, {}, actor)).rejects.toMatchObject({ code: 'deny.serial_fuera_del_registro', httpStatus: 403 });
  });

  it('returns 404 if there is no current delivery', async () => {
    const { service } = build();
    await expect(service.returnCurrent(8, { reason: 'returned to office' }, actor, '123456', {})).rejects.toMatchObject({ httpStatus: 404 });
  });

  it('returns and audits the current delivery', async () => {
    const { service, audit } = build({ findCurrentAssignmentByDispositivo: jest.fn(async () => assigned) });
    const result = await service.returnCurrent(8, { reason: 'returned to office' }, actor, '123456', {});
    expect(result.asignacion).toEqual({ id: 4, estado: 'devuelto', devuelto_en: now.toISOString() });
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({ action: 'dispositivo.devuelto' }));
  });

  it('serializes concurrent reassignments targeting the same unassigned marbete', async () => {
    const active = [
      { ...assigned, id: 4, dispositivo_id: 8, marbete_id: 21 },
      { ...assigned, id: 5, dispositivo_id: 18, marbete_id: 22 },
    ];
    let nextId = 6;
    let queue = Promise.resolve();
    const transaction = jest.fn(async (fn: (client: unknown) => Promise<unknown>) => {
      let release!: () => void;
      const previous = queue;
      queue = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        const client = { query: jest.fn(async (sql: string, params: unknown[] = []) => {
          if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
          if (sql.includes('SELECT * FROM device_assignments') && sql.includes('dispositivo_id')) {
            const row = active.find((item) => item.dispositivo_id === params[0] && item.estado === 'entregado');
            return { rows: row ? [row] : [] };
          }
          if (sql.includes('SELECT * FROM device_assignments') && sql.includes('marbete_id')) {
            const row = active.find((item) => item.marbete_id === params[0] && item.estado === 'entregado');
            return { rows: row ? [row] : [] };
          }
          if (sql.includes('UPDATE device_assignments')) {
            const index = active.findIndex((item) => item.id === params[0]);
            if (index < 0) return { rows: [] };
            active[index] = { ...active[index]!, estado: 'devuelto', devuelto_en: now };
            return { rows: [active[index]] };
          }
          if (sql.includes('INSERT INTO device_assignments')) {
            const row = { ...assigned, id: nextId++, dispositivo_id: Number(params[0]), marbete_id: Number(params[1]) };
            active.push(row);
            return { rows: [row] };
          }
          return { rows: [] };
        }) };
        return await fn(client);
      } finally { release(); }
    });
    const replacement = { ...resolved, marbete: { ...resolved.marbete, id: 99 } };
    const { service, repo } = build({
      resolver: { resolve: jest.fn(async () => replacement) },
      findCurrentAssignmentByDispositivo: jest.fn(async (id: number) => active.find((row) => row.dispositivo_id === id && row.estado === 'entregado') ?? null),
      transaction,
    });
    const outcomes = await Promise.allSettled([
      service.deliverFromBackoffice(8, { marbete_code: 'new-code' }, actor, '123456', {}),
      service.deliverFromBackoffice(18, { marbete_code: 'new-code' }, actor, '123456', {}),
    ]);
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(outcomes.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'deny.marbete_ya_asignado', httpStatus: 409 },
    });
    expect(active.filter((row) => row.marbete_id === 99 && row.estado === 'entregado')).toHaveLength(1);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(repo.insertAssignment).not.toHaveBeenCalled();
  });

  it('maps a PostgreSQL reassignment deadlock to deny.marbete_ya_asignado', async () => {
    const replacement = { ...resolved, marbete: { ...resolved.marbete, id: 12 } };
    const transaction = jest.fn(async () => { throw Object.assign(new Error('deadlock'), { code: '40P01' }); });
    const { service } = build({ resolver: { resolve: jest.fn(async () => replacement) },
      findCurrentAssignmentByDispositivo: jest.fn(async () => assigned), transaction });
    await expect(service.deliverFromBackoffice(8, { marbete_code: 'new-code' }, actor, '123456', {}))
      .rejects.toMatchObject({ code: 'deny.marbete_ya_asignado', httpStatus: 409 });
  });

  it.each([
    ['a current delivery with a different marbete', assigned, 201, 2],
    ['a current delivery with the same marbete', { ...assigned, marbete_id: 12 }, 200, 2],
    ['no current delivery after the second read', null, 201, 2],
  ] as const)('re-reads at most once when the first locked read is empty (%s)', async (_case, secondRead, expectedStatus, expectedReads) => {
    const replacement = { ...resolved, marbete: { ...resolved.marbete, id: 12 } };
    let lockedReads = 0;
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('SELECT * FROM device_assignments') && sql.includes('dispositivo_id') && sql.includes('FOR UPDATE')) {
        lockedReads += 1;
        return { rows: lockedReads === 1 || secondRead === null ? [] : [secondRead] };
      }
      if (sql.includes('SELECT * FROM device_assignments') && sql.includes('dispositivo_id')) return { rows: [] };
      if (sql.includes('SELECT * FROM device_assignments') && sql.includes('marbete_id')) return { rows: [] };
      if (sql.includes('UPDATE device_assignments')) return { rows: [{ ...assigned, estado: 'devuelto', devuelto_en: now }] };
      if (sql.includes('INSERT INTO device_assignments')) return { rows: [{ ...assigned, id: 5, marbete_id: 12 }] };
      return { rows: [] };
    });
    const { service } = build({
      resolver: { resolve: jest.fn(async () => replacement) },
      findCurrentAssignmentByDispositivo: jest.fn(async () => assigned),
      transaction: jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn({ query })),
    });
    const result = await service.deliverFromBackoffice(8, { marbete_code: 'new-code' }, actor, '123456', {});
    expect(result.status).toBe(expectedStatus);
    expect(lockedReads).toBe(expectedReads);
  });

  it('reassigns a backoffice delivery and audits return and replacement', async () => {
    const current = jest.fn().mockResolvedValueOnce(assigned).mockResolvedValueOnce(assigned).mockResolvedValue(null);
    const replacement = { ...resolved, marbete: { ...resolved.marbete, id: 12 } };
    const txCurrent = { ...assigned };
    let deviceReads = 0;
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('SELECT * FROM device_assignments') && sql.includes('dispositivo_id')) return { rows: deviceReads++ === 0 ? [txCurrent] : [] };
      if (sql.includes('SELECT * FROM device_assignments') && sql.includes('marbete_id')) return { rows: [] };
      if (sql.includes('UPDATE device_assignments')) return { rows: [{ ...txCurrent, estado: 'devuelto', devuelto_en: now }] };
      if (sql.includes('INSERT INTO device_assignments')) return { rows: [{ ...assigned, id: 5, marbete_id: 12 }] };
      return { rows: [] };
    });
    const transaction = jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn({ query }));
    const { service, audit } = build({ resolver: { resolve: jest.fn(async () => replacement) }, transaction, findCurrentAssignmentByDispositivo: current,
      findCurrentAssignmentByMarbete: jest.fn(async () => null),
      insertAssignment: jest.fn(async () => ({ ...assigned, id: 5, marbete_id: 12 })),
    });
    const result = await service.deliverFromBackoffice(8, { marbete_code: 'new-code-secret' }, actor, '123456', {});
    expect(result.status).toBe(201);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE device_assignments'))).toBe(true);
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO audit_log'))).toBe(true);
    expect(audit.write).not.toHaveBeenCalled();
  });
});
