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

  it('fails closed when enrollment reassignment has no transaction runner', async () => {
    const { service, repo } = build({ resolver: { resolve: jest.fn(async () => ({ ...resolved, marbete: { ...resolved.marbete, id: 12 } })) }, findCurrentAssignmentByDispositivo: jest.fn(async () => assigned) });
    await expect(service.deliverFromEnrollment('registro-1', fromEnrollment, {}, actor)).rejects.toMatchObject({ code: 'internal', httpStatus: 500 });
    expect(repo.returnAssignment).not.toHaveBeenCalled();
    expect(repo.insertAssignment).not.toHaveBeenCalled();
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

  it('reassigns an enrollment delivery atomically and audits both rows without an OTP id', async () => {
    const replacement = { ...resolved, marbete: { ...resolved.marbete, id: 12 } };
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('dispositivo_id') && sql.includes('FOR UPDATE')) return { rows: [assigned] };
      if (sql.includes('marbete_id') && sql.includes('FOR UPDATE')) return { rows: [] };
      if (sql.includes('UPDATE device_assignments')) return { rows: [{ ...assigned, estado: 'devuelto', devuelto_en: now }] };
      if (sql.includes('INSERT INTO device_assignments')) return { rows: [{ ...assigned, id: 5, marbete_id: 12, enrollment_id: 2 }] };
      if (sql.includes('INSERT INTO audit_log')) return { rows: [] };
      return { rows: [] };
    });
    const transaction = jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn({ query }));
    const { service } = build({ resolver: { resolve: jest.fn(async () => replacement) }, transaction,
      findCurrentAssignmentByDispositivo: jest.fn(async () => assigned) });
    const result = await service.deliverFromEnrollment('registro-1', fromEnrollment, {}, actor);
    expect(result.status).toBe(201);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE device_assignments'))).toBe(true);
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO audit_log'))).toBe(true);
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
