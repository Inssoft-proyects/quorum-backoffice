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

function build(
  assignDevice: DeviceRequestAdminRepoLike['assignDevice'],
  options: { request?: DeviceRequestRow; push?: { notify: jest.Mock; notifyApproved: jest.Mock; notifyRejected: jest.Mock } } = {},
) {
  const client = { query: jest.fn(async () => ({ rows: [] })) };
  const repo: DeviceRequestAdminRepoLike = {
    findByRequestId: jest.fn(async () => options.request ?? pendingRow()),
    list: jest.fn(async () => ({ rows: [], total: 0 })),
    decide: jest.fn(async (args) => pendingRow({ status: args.decision === 'approve' ? 'approved' : 'rejected', device_id: 55 })),
    assignDevice: jest.fn(assignDevice),
    insertEvent: jest.fn(async () => undefined),
  };
  const service = new DeviceRequestAdminService({
    pool: {} as pg.Pool,
    tx: <T>(fn: (c: pg.PoolClient) => Promise<T>) => fn(client as unknown as pg.PoolClient),
    log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    otp: { verify: jest.fn(async () => ({ ok: true as const, otpId: 'otp-1' })) } as never,
    repoFactory: () => repo,
    ...(options.push ? { deviceRevokedPush: options.push } : {}),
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

  it('revokes the previously assigned device when a marbete is reassigned to a new device', async () => {
    const client = { query: jest.fn(async () => ({ rows: [] })) };
    const previousDevice = {
      id: 77,
      serial_number: 'SN-PREVIOUS',
      brand: null,
      model: null,
      status: 'active' as const,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      created_by: 'admin',
      revoked_at: null,
      revoked_reason: null,
    };
    const revokedDevice = {
      ...previousDevice,
      status: 'revoked' as const,
      revoked_at: new Date('2026-01-02T00:00:00.000Z'),
      revoked_reason: 'marbete_reasignado',
    };
    const softRevoke = jest.fn(async () => revokedDevice);
    const findById = jest.fn(async () => previousDevice);
    const dispositivoRepo = {
      findBySerialNumber: jest.fn(async () => ({
        id: 55,
        serial_number: 'SN-REVOKED-1',
        status: 'active',
      })),
      insert: jest.fn(),
      reactivate: jest.fn(),
      findById,
      softRevoke,
      toResponse: (row: unknown) => row,
    };
    const repo: DeviceRequestAdminRepoLike = {
      findByRequestId: jest.fn(async () => pendingRow({ marbete_id: 20 })),
      list: jest.fn(async () => ({ rows: [], total: 0 })),
      decide: jest.fn(async () => pendingRow({ status: 'approved', device_id: 55 })),
      assignDevice: jest.fn(async () => ({ id: 88, marbete_id: 20, student_id: 11 })),
      insertEvent: jest.fn(async () => undefined),
      findCurrentAssignment: jest.fn(async () => null),
      findCurrentAssignmentByMarbete: jest.fn(async () => ({
        id: 50,
        dispositivo_id: 77,
        student_id: 12,
      })),
      returnAssignment: jest.fn(async () => ({
        id: 50,
        dispositivo_id: 77,
        marbete_id: 20,
        student_id: 12,
      })),
    };
    const notify = jest.fn(async () => undefined);
    const notifyApproved = jest.fn(async () => undefined);
    const service = new DeviceRequestAdminService({
      pool: {} as pg.Pool,
      tx: <T>(fn: (c: pg.PoolClient) => Promise<T>) => fn(client as unknown as pg.PoolClient),
      log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      otp: { verify: jest.fn(async () => ({ ok: true as const, otpId: 'otp-1' })) } as never,
      repoFactory: () => repo,
      dispositivoRepoFactory: () => dispositivoRepo as never,
      deviceRevokedPush: { notify, notifyApproved },
    });

    await service.approve(REQUEST_ID, { comment: null, otpCode: '123456' }, 'admin');

    expect(softRevoke).toHaveBeenCalledWith(77, 'marbete_reasignado');
    expect(notify).toHaveBeenCalledWith([77]);
    expect(notifyApproved).toHaveBeenCalledWith([55], REQUEST_ID);
    const auditCalls = (client.query as jest.Mock).mock.calls.filter(
      (call: unknown[]) => typeof call[0] === 'string' && call[0].includes('INSERT INTO audit_log'),
    );
    const actions = auditCalls.map((call: unknown[]) => (call[1] as unknown[])[2]);
    expect(actions).toContain('dispositivo.revoke');
    expect(actions).toContain('dispositivo.devuelto');
    expect(actions).toContain('dispositivo.entrega_reemplazada');
  });

  it('includes the stored request token in the post-commit approval push', async () => {
    const push = {
      notify: jest.fn(async () => undefined),
      notifyApproved: jest.fn(async () => undefined),
      notifyRejected: jest.fn(async () => undefined),
    };
    const { service } = build(async () => ({ id: 88, marbete_id: 20, student_id: 11 }), {
      request: pendingRow({ fcm_token: 'private-request-token' }),
      push,
    });
    await service.approve(REQUEST_ID, { comment: null, otpCode: '123456' }, 'admin');
    expect(push.notifyApproved).toHaveBeenCalledWith([55], REQUEST_ID, 'private-request-token');
  });

  it('does not send a second push for an idempotent repeat decision', async () => {
    const push = {
      notify: jest.fn(async () => undefined),
      notifyApproved: jest.fn(async () => undefined),
      notifyRejected: jest.fn(async () => undefined),
    };
    const { service } = build(async () => ({ id: 88, marbete_id: 20, student_id: 11 }), {
      request: pendingRow({ status: 'approved', fcm_token: 'private-request-token' }),
      push,
    });
    await expect(service.approve(REQUEST_ID, { comment: null, otpCode: '123456' }, 'admin'))
      .resolves.toMatchObject({ status: 'approved' });
    expect(push.notifyApproved).not.toHaveBeenCalled();
    expect(push.notifyRejected).not.toHaveBeenCalled();
  });

  it('sends rejection only after the decision commits and keeps operator text out of the push call', async () => {
    const order: string[] = [];
    const push = {
      notify: jest.fn(async () => undefined),
      notifyApproved: jest.fn(async () => undefined),
      notifyRejected: jest.fn(async () => { order.push('push'); }),
    };
    const { service } = build(async () => ({ id: 88, marbete_id: 20, student_id: 11 }), {
      request: pendingRow({ fcm_token: 'private-request-token' }),
      push,
    });
    const result = await service.reject(REQUEST_ID, {
      rejectReason: 'otro', rejectComment: 'private operator comment', otpCode: '123456',
    }, 'admin');
    order.unshift('decision-returned');

    expect(result.status).toBe('rejected');
    expect(push.notifyRejected).toHaveBeenCalledWith('private-request-token', REQUEST_ID);
    expect(push.notifyApproved).not.toHaveBeenCalled();
    expect(order).toEqual(['decision-returned', 'push']);
  });

  it('expires another device approved request for the same marbete and revokes that device', async () => {
    const client = { query: jest.fn(async () => ({ rows: [] })) };
    const otherRow = pendingRow({
      id: 5,
      request_id: '00000000-0000-4000-8000-000000000099',
      serial_number: 'SN-OLD',
      status: 'approved',
      device_id: 77,
    });
    const oldDevice = {
      id: 77,
      serial_number: 'SN-OLD',
      brand: null,
      model: null,
      status: 'active' as const,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      created_by: 'admin',
      revoked_at: null,
      revoked_reason: null,
    };
    const revokedDevice = {
      ...oldDevice,
      status: 'revoked' as const,
      revoked_at: new Date('2026-01-02T00:00:00.000Z'),
      revoked_reason: 'marbete_reasignado',
    };
    const softRevoke = jest.fn(async () => revokedDevice);
    const expireApprovedRequest = jest.fn(async () => ({
      ...otherRow,
      status: 'expired' as const,
    }));
    const insertEvent = jest.fn(async () => undefined);
    const repo: DeviceRequestAdminRepoLike = {
      findByRequestId: jest.fn(async () => pendingRow({ marbete_id: 20 })),
      list: jest.fn(async () => ({ rows: [], total: 0 })),
      decide: jest.fn(async () => pendingRow({ status: 'approved', device_id: 55 })),
      assignDevice: jest.fn(async () => ({ id: 88, marbete_id: 20, student_id: 11 })),
      insertEvent,
      findCurrentAssignment: jest.fn(async () => null),
      findCurrentAssignmentByMarbete: jest.fn(async () => null),
      returnAssignment: jest.fn(async () => null),
      findApprovedByMarbeteExcludingSerial: jest.fn(async () => [otherRow]),
      expireApprovedRequest,
    };
    const dispositivoRepo = {
      findBySerialNumber: jest.fn(async () => ({
        id: 55,
        serial_number: 'SN-REVOKED-1',
        status: 'active',
      })),
      findById: jest.fn(async (id: number) => (id === 77 ? oldDevice : null)),
      insert: jest.fn(),
      reactivate: jest.fn(),
      softRevoke,
      toResponse: (row: unknown) => row,
    };
    const notify = jest.fn(async () => undefined);
    const notifyApproved = jest.fn(async () => undefined);
    const service = new DeviceRequestAdminService({
      pool: {} as pg.Pool,
      tx: <T>(fn: (c: pg.PoolClient) => Promise<T>) => fn(client as unknown as pg.PoolClient),
      log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      otp: { verify: jest.fn(async () => ({ ok: true as const, otpId: 'otp-1' })) } as never,
      repoFactory: () => repo,
      dispositivoRepoFactory: () => dispositivoRepo as never,
      deviceRevokedPush: { notify, notifyApproved },
    });

    await service.approve(REQUEST_ID, { comment: null, otpCode: '123456' }, 'admin');

    expect(expireApprovedRequest).toHaveBeenCalledWith(otherRow.request_id);
    expect(notify).toHaveBeenCalledWith([77]);
    expect(notifyApproved).toHaveBeenCalledWith([55], REQUEST_ID);
    expect(softRevoke).toHaveBeenCalledWith(77, 'marbete_reasignado');
    const actions = (client.query as jest.Mock).mock.calls
      .filter((call: unknown[]) => typeof call[0] === 'string' && call[0].includes('INSERT INTO audit_log'))
      .map((call: unknown[]) => (call[1] as unknown[])[2]);
    expect(actions).toEqual(
      expect.arrayContaining(['device_request.expire', 'dispositivo.revoke']),
    );
    expect(insertEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: otherRow.request_id,
        fromStatus: 'approved',
        toStatus: 'expired',
      }),
    );
  });
});
