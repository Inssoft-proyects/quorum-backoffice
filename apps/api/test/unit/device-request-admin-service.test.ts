import type pg from 'pg';
import { DeviceRequestAdminService, type DeviceRequestAdminRepoLike } from '../../src/services/device-request-admin-service';
import type { DeviceRequestRow } from '../../src/repositories/pg-device-requests';
import { AppError } from '../../src/lib/errors';

const REQUEST_ID = '00000000-0000-4000-8000-000000000010';

function pendingRow(overrides: Partial<DeviceRequestRow> = {}): DeviceRequestRow {
  return {
    id: 10,
    request_id: REQUEST_ID,
    marbete_id: 20,
    student_id: 11,
    serial_number: 'SN-REVOKED-1',
    brand: 'Samsung',
    model: 'SM-X200',
    os_version: '14',
    app_version: '0.4.0',
    status: 'pending',
    requested_at: new Date('2026-01-01T00:00:00.000Z'),
    expires_at: new Date('2026-02-01T00:00:00.000Z'),
    decided_at: null,
    decided_by: null,
    reject_reason: null,
    reject_comment: null,
    device_id: null,
    ...overrides,
  };
}

function build(assignDevice: DeviceRequestAdminRepoLike['assignDevice']) {
  const client = { query: jest.fn(async () => ({ rows: [] })) };
  const repo: DeviceRequestAdminRepoLike = {
    findByRequestId: jest.fn(async () => pendingRow()),
    list: jest.fn(async () => ({ rows: [], total: 0 })),
    decide: jest.fn(async () => pendingRow({ status: 'approved', device_id: 55 })),
    assignDevice: jest.fn(assignDevice),
    insertEvent: jest.fn(async () => undefined),
  };
  const service = new DeviceRequestAdminService({
    pool: {} as pg.Pool,
    tx: <T>(fn: (c: pg.PoolClient) => Promise<T>) => fn(client as unknown as pg.PoolClient),
    log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    otp: { verify: jest.fn(async () => ({ ok: true as const, otpId: 'otp-1' })) } as never,
    repoFactory: () => repo,
    dispositivoRepoFactory: () =>
      ({
        findBySerialNumber: jest.fn(async () => ({ id: 55, serial_number: 'SN-REVOKED-1', status: 'active' })),
        insert: jest.fn(),
        reactivate: jest.fn(),
      }) as never,
  });
  return { service, repo, client };
}

describe('DeviceRequestAdminService approval conflicts', () => {
  it('maps a marbete unique violation to 409 deny.marbete_ya_asignado instead of 500', async () => {
    const { service } = build(async () => {
      throw Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'uq_device_assignments_current_marbete',
      });
    });

    const error = await service
      .approve(REQUEST_ID, { comment: null, otpCode: '123456' }, 'admin')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({
      code: 'deny.marbete_ya_asignado',
      httpStatus: 409,
      message: 'El marbete ya está asignado a otro dispositivo.',
    });
  });

  it('still rejects with deny.device_already_bound when the device is delivered to another marbete', async () => {
    const { service } = build(async () => ({
      id: 99,
      marbete_id: 21,
      student_id: 11,
    }));

    const error = await service
      .approve(REQUEST_ID, { comment: null, otpCode: '123456' }, 'admin')
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 'deny.device_already_bound', httpStatus: 409 });
  });
});
