import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { MarbetesService } from '../../src/services/marbetes-service';

const silentLogger: FastifyBaseLogger = {
  fatal: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  level: 'silent',
  silent: () => undefined,
  child: () => silentLogger,
} as unknown as FastifyBaseLogger;

const baseMarbete = {
  id: 1,
  public_uid: 'MARBETE-1',
  status: 'active' as const,
  assigned_student_id: 7,
  assigned_at: new Date('2026-01-01T00:00:00.000Z'),
  created_at: new Date('2026-01-01T00:00:00.000Z'),
  created_by: 'admin',
  deleted_at: null,
  deletion_reason: null,
};

const activeDevice = {
  id: 77,
  serial_number: 'SN-77',
  brand: null,
  model: null,
  status: 'active' as const,
  created_at: new Date('2026-01-01T00:00:00.000Z'),
  created_by: 'admin',
  revoked_at: null,
  revoked_reason: null,
};

const revokedDevice = {
  ...activeDevice,
  status: 'revoked' as const,
  revoked_at: new Date('2026-01-02T00:00:00.000Z'),
  revoked_reason: 'marbete_reasignado',
};

function setup(args: { initialStudentId: number; nextStudentId: number }) {
  let currentStudentId = args.initialStudentId;
  const auditActions: unknown[] = [];
  const poolQuery = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (/FROM students_cache\s+WHERE canvas_user_id/i.test(sql)) {
      return {
        rows: [
          {
            id: args.nextStudentId,
            canvas_user_id: params[0],
            sis_id: 'SIS-NEXT',
            full_name: 'Next Student',
            email: '',
            last_synced_at: new Date(),
            is_active: true,
          },
        ],
      };
    }
    if (/FROM students_cache\s+WHERE id/i.test(sql)) {
      return {
        rows: [
          {
            id: params[0],
            canvas_user_id: 123,
            sis_id: 'SIS-NEXT',
            full_name: 'Next Student',
            email: '',
          },
        ],
      };
    }
    if (/UPDATE marbetes/i.test(sql)) {
      currentStudentId = params[1] as number;
      return { rows: [{ ...baseMarbete, assigned_student_id: currentStudentId }] };
    }
    if (/FROM marbetes\s+WHERE id/i.test(sql)) {
      return { rows: [{ ...baseMarbete, assigned_student_id: currentStudentId }] };
    }
    return { rows: [] };
  });

  const clientQuery = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (/UPDATE device_assignments/i.test(sql)) {
      return {
        rows: [{ id: 50, dispositivo_id: 77, marbete_id: 1 }],
      };
    }
    if (/FROM device_assignments/i.test(sql)) {
      return {
        rows: [
          {
            id: 50,
            dispositivo_id: 77,
            marbete_id: 1,
            student_id: args.initialStudentId,
            estado: 'entregado',
          },
        ],
      };
    }
    if (/UPDATE dispositivos/i.test(sql)) {
      return { rows: [revokedDevice] };
    }
    if (/FROM dispositivos/i.test(sql)) {
      return { rows: [activeDevice] };
    }
    if (/UPDATE marbetes/i.test(sql)) {
      return { rows: [{ ...baseMarbete, assigned_student_id: params[1] }] };
    }
    if (/FROM marbetes/i.test(sql)) {
      return { rows: [{ ...baseMarbete, assigned_student_id: args.nextStudentId }] };
    }
    if (/INSERT INTO audit_log/i.test(sql)) {
      auditActions.push(params[2]);
      return { rows: [] };
    }
    return { rows: [] };
  });

  const tx = jest.fn(async <T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
    return fn({ query: clientQuery } as unknown as pg.PoolClient);
  });

  const pool = { query: poolQuery, tx } as unknown as pg.Pool;
  const notify = jest.fn(async () => undefined);
  const service = new MarbetesService({
    pool,
    log: silentLogger,
    otp: {
      verify: jest.fn(async () => ({ ok: true as const, otpId: 'otp-1' })),
    } as never,
    deviceRevokedPush: { notify },
  });
  return { service, poolQuery, clientQuery, tx, auditActions, notify };
}

describe('MarbetesService.update reassignment cleanup', () => {
  it('releases the current delivery and revokes the previous device when the marbete moves to another student', async () => {
    const setup_ = setup({ initialStudentId: 7, nextStudentId: 9 });

    const result = await setup_.service.update(
      'admin',
      1,
      { canvasUserId: 123 },
      '123456',
      { ip: '127.0.0.1', userAgent: 'test' },
    );

    expect(result.assignedStudentId).toBe(9);
    expect(setup_.tx).toHaveBeenCalledTimes(1);
    const queries = setup_.clientQuery.mock.calls.map((call: unknown[]) => call[0] as string);
    expect(queries.some((sql: string) => /UPDATE device_assignments/i.test(sql))).toBe(true);
    const revokeCall = setup_.clientQuery.mock.calls.find(
      (call: unknown[]) =>
        typeof call[0] === 'string' && /UPDATE dispositivos/i.test(call[0]),
    );
    expect(revokeCall).toBeDefined();
    expect((revokeCall?.[1] as unknown[])[1]).toBe('marbete_reasignado');
    expect(setup_.auditActions).toEqual(
      expect.arrayContaining(['dispositivo.devuelto', 'dispositivo.revoke', 'marbete.assign']),
    );
    expect(setup_.notify).toHaveBeenCalledWith([77]);
  });

  it('does not return a delivery or revoke when the same student keeps the marbete', async () => {
    const setup_ = setup({ initialStudentId: 7, nextStudentId: 7 });

    const result = await setup_.service.update(
      'admin',
      1,
      { canvasUserId: 123 },
      '123456',
    );

    expect(result.assignedStudentId).toBe(7);
    expect(setup_.tx).not.toHaveBeenCalled();
    const queries = setup_.clientQuery.mock.calls.map((call: unknown[]) => call[0] as string);
    expect(queries.some((sql: string) => /UPDATE dispositivos/i.test(sql))).toBe(false);
    expect(setup_.auditActions).toEqual([]);
    expect(setup_.notify).not.toHaveBeenCalled();
  });
});
