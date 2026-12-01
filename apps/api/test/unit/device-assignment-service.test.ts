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
    findCurrentAssignmentByMarbete: jest.fn(async () => null),
    insertAssignment: jest.fn(async () => assigned),
    returnAssignment: jest.fn(async () => ({ ...assigned, estado: 'devuelto', devuelto_en: now })),
    listAssignmentsByDispositivo: jest.fn(async () => ({ items: [], total: 0 })),
    ...overrides,
  };
  const resolver = { resolve: jest.fn(async () => resolved) };
  const otp = { verify: jest.fn(async () => ({ ok: true as const, otpId: 'otp' })) };
  const audit = { write: jest.fn(async (_input?: { action: string }) => {}) };
  const service = new DeviceAssignmentService({
    repo: repo as never, marbeteResolution: resolver as never, otp: otp as never, audit: audit as never,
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

  it('replacement audits return and replacement', async () => {
    const current = jest.fn().mockResolvedValueOnce(assigned).mockResolvedValue(null);
    const { service, audit } = build({ findCurrentAssignmentByDispositivo: current,
      findCurrentAssignmentByMarbete: jest.fn(async () => null),
      insertAssignment: jest.fn(async () => ({ ...assigned, id: 5, marbete_id: 12 })),
    });
    await service.replaceCurrentDelivery(8, { marbete_code: 'new-code-secret' }, actor, '123456', {});
    expect(audit.write.mock.calls.map(([input]) => input?.action)).toEqual(expect.arrayContaining(['dispositivo.devuelto', 'dispositivo.entrega_reemplazada']));
  });
});
