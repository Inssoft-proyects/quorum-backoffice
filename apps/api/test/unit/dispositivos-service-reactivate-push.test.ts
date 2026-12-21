import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import { DispositivosService } from '../../src/services/dispositivos-service';

const revokedDevice = {
  id: 3,
  serial_number: 'SN-APPROVED-1',
  brand: null,
  model: null,
  status: 'revoked' as const,
  created_at: new Date('2026-01-01T00:00:00.000Z'),
  created_by: 'admin',
  revoked_at: new Date('2026-01-02T00:00:00.000Z'),
  revoked_reason: 'test',
};
const activeDevice = {
  ...revokedDevice,
  status: 'active' as const,
  revoked_at: null,
  revoked_reason: null,
};

const silentLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  trace: jest.fn(),
  fatal: jest.fn(),
  child() {
    return silentLogger;
  },
} as unknown as FastifyBaseLogger;

describe('DispositivosService.reactivate approval pushes', () => {
  it('notifies the revoked and approved devices after approving a pending request', async () => {
    const pendingRequest = {
      id: 21,
      request_id: 'req-1',
      marbete_id: 20,
      student_id: 11,
      serial_number: 'SN-APPROVED-1',
      status: 'pending',
      requested_at: new Date('2026-01-01T00:00:00.000Z'),
      expires_at: new Date('2026-02-01T00:00:00.000Z'),
      decided_at: null,
      decided_by: null,
      reject_reason: null,
      reject_comment: null,
      device_id: null,
      fcm_token: 'reactivation-private-token',
    };
    const client = {
      query: jest.fn(async (sql: string) => {
        if (/FROM device_requests/i.test(sql)) return { rows: [pendingRequest] };
        if (/FROM dispositivos/i.test(sql)) return { rows: [activeDevice] };
        return { rows: [] };
      }),
    };
    const poolQuery = jest.fn(async (sql: string) => {
      if (/FROM dispositivos/i.test(sql)) return { rows: [revokedDevice] };
      return { rows: [] };
    });
    const notify = jest.fn(async () => undefined);
    const notifyApproved = jest.fn(async () => undefined);
    const approvePendingInTx = jest.fn(
      async (args: { revokedDeviceIds?: number[] }) => {
        args.revokedDeviceIds?.push(77);
        return { requestId: 'req-1', dispositivoId: 3 };
      },
    );
    const service = new DispositivosService({
      pool: { query: poolQuery } as unknown as pg.Pool,
      log: silentLogger,
      otp: { verify: jest.fn(async () => ({ ok: true as const, otpId: 'otp-1' })) } as never,
      tx: <T>(fn: (c: pg.PoolClient) => Promise<T>) => fn(client as unknown as pg.PoolClient),
      pendingRequestDecider: { approvePendingInTx },
      deviceRevokedPush: { notify, notifyApproved },
    });

    const result = await service.reactivate('admin', 3, '123456', {});

    expect(result.id).toBe(3);
    expect(notify).toHaveBeenCalledWith([77]);
    expect(notifyApproved).toHaveBeenCalledWith([3], 'req-1', 'reactivation-private-token');
  });
});
