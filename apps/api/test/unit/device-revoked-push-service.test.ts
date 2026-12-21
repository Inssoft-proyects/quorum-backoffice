import { buildDeviceApprovedMessage, buildDeviceRejectedMessage, buildDeviceRevokedMessage } from '../../src/lib/fcm-client';
import { DeviceRevokedPushService } from '../../src/services/device-revoked-push-service';

describe('DeviceRevokedPushService', () => {
  const row = { installation_id: 'inst-1', fcm_token: 'private-token' };

  it('sends a device_revoked notice to each unexpired installation of the revoked device', async () => {
    const db = { query: jest.fn(async () => ({ rows: [row] })) };
    const fcm = { send: jest.fn(async () => undefined) };
    const log = { info: jest.fn(), warn: jest.fn() };
    const service = new DeviceRevokedPushService({
      db: db as never,
      fcm,
      projectId: 'inec-630db',
      environment: 'production',
      log,
      now: () => new Date('2026-12-19T00:00:00Z'),
    });

    await service.notify([1022, 1022, 0, -1]);

    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM push_installations'),
      [[1022], 'inec-630db', 'production'],
    );
    expect(fcm.send).toHaveBeenCalledTimes(1);
    const sent = (fcm.send.mock.calls as unknown as [[Record<string, unknown>]])[0]![0];
    expect(sent).toMatchObject({
      projectId: 'inec-630db',
      token: 'private-token',
      message: {
        notification: {
          title: 'Acceso revocado',
          body: 'El acceso de este dispositivo fue revocado porque el marbete se reasignó a otro dispositivo.',
        },
        data: {
          schema: '1',
          type: 'device_revoked',
          reason: 'marbete_reasignado',
          action: 'logout',
        },
      },
    });
    expect(JSON.stringify(sent)).not.toContain('canvas');
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ sent: 1, invalid: 0, failed: 0 }),
      'device_revoked_push_completed',
    );
  });

  it('expires the installation after an invalid_token response and keeps going', async () => {
    const db = { query: jest.fn(async () => ({ rows: [row, { installation_id: 'inst-2', fcm_token: 'token-2' }] })) };
    const fcm = {
      send: jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('invalid'), { kind: 'invalid_token' }))
        .mockResolvedValueOnce(undefined),
    };
    const service = new DeviceRevokedPushService({
      db: db as never,
      fcm,
      projectId: 'p',
      environment: 'qa',
    });

    await service.notify([77]);

    expect(fcm.send).toHaveBeenCalledTimes(2);
    const calls = db.query.mock.calls as unknown as unknown[][];
    const update = calls.find(
      (call) => typeof call[0] === 'string' && call[0].includes('UPDATE push_installations'),
    );
    expect(update).toBeDefined();
    expect((update?.[1] as unknown[])[0]).toBe('private-token');
  });

  it('does nothing when FCM project or environment is not configured', async () => {
    const db = { query: jest.fn() };
    const fcm = { send: jest.fn() };
    const log = { info: jest.fn(), warn: jest.fn() };
    const service = new DeviceRevokedPushService({
      db: db as never,
      fcm,
      projectId: undefined,
      environment: undefined,
      log,
    });
    const previousProject = process.env.FCM_PROJECT_ID;
    const previousEnv = process.env.FCM_ENVIRONMENT;
    delete process.env.FCM_PROJECT_ID;
    delete process.env.FCM_ENVIRONMENT;
    try {
      await service.notify([5]);
    } finally {
      if (previousProject !== undefined) process.env.FCM_PROJECT_ID = previousProject;
      if (previousEnv !== undefined) process.env.FCM_ENVIRONMENT = previousEnv;
    }
    expect(db.query).not.toHaveBeenCalled();
    expect(fcm.send).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ devices: 1 }),
      'device_revoked_push_skipped_unconfigured',
    );
  });

  it('swallows database and transport failures so revocation is never affected', async () => {
    const db = { query: jest.fn(async () => { throw new Error('db down'); }) };
    const log = { info: jest.fn(), warn: jest.fn() };
    const service = new DeviceRevokedPushService({
      db: db as never,
      fcm: { send: jest.fn() },
      projectId: 'p',
      environment: 'qa',
      log,
    });

    await expect(service.notify([9])).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'db down' }),
      'device_revoked_push_failed',
    );
  });

  it('uses the administrator-revocation text when reason is dispositivo_revocado', async () => {
    const db = { query: jest.fn(async () => ({ rows: [row] })) };
    const fcm = { send: jest.fn(async () => undefined) };
    const service = new DeviceRevokedPushService({
      db: db as never,
      fcm,
      projectId: 'p',
      environment: 'qa',
      now: () => new Date('2026-12-19T00:00:00Z'),
    });

    await service.notify([5], 'dispositivo_revocado');

    expect(fcm.send).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({
          notification: {
            title: 'Acceso revocado',
            body: 'El acceso de este dispositivo fue revocado por un administrador.',
          },
          data: expect.objectContaining({
            type: 'device_revoked',
            reason: 'dispositivo_revocado',
            action: 'logout',
          }),
        }),
      }),
    );
  });

  it('sends a device_approved notice only to the approved device installations', async () => {
    const db = { query: jest.fn(async () => ({ rows: [row] })) };
    const fcm = { send: jest.fn(async () => undefined) };
    const log = { info: jest.fn(), warn: jest.fn() };
    const service = new DeviceRevokedPushService({
      db: db as never,
      fcm,
      projectId: 'inec-630db',
      environment: 'production',
      log,
      now: () => new Date('2026-12-19T00:00:00Z'),
    });

    await service.notifyApproved([55], 'req-1');

    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM push_installations'),
      [[55], 'inec-630db', 'production'],
    );
    expect(fcm.send).toHaveBeenCalledTimes(1);
    const sent = (fcm.send.mock.calls as unknown as [[Record<string, unknown>]])[0]![0];
    expect(sent).toMatchObject({
      token: 'private-token',
      message: {
        notification: {
          title: 'Dispositivo aprobado',
          body: 'Tu dispositivo fue aprobado. Ya puedes iniciar sesión.',
        },
        data: {
          schema: '1',
          type: 'device_approved',
          status: 'approved',
          request_id: 'req-1',
        },
      },
    });
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ sent: 1, invalid: 0, failed: 0 }),
      'device_approved_push_completed',
    );
  });

  it('deduplicates the stored request token against device installations', async () => {
    const db = { query: jest.fn(async () => ({ rows: [row] })) };
    const fcm = { send: jest.fn(async () => undefined) };
    const service = new DeviceRevokedPushService({ db: db as never, fcm, projectId: 'p', environment: 'qa' });

    await service.notifyApproved([55], 'req-1', 'private-token');

    expect(fcm.send).toHaveBeenCalledTimes(1);
    expect(fcm.send).toHaveBeenCalledWith(expect.objectContaining({ token: 'private-token' }));
  });

  it('sends the rejection notice to the request token and swallows transport failures without logging it', async () => {
    const db = { query: jest.fn(async () => ({ rows: [] })) };
    const fcm = { send: jest.fn(async () => { throw new Error('transport failed'); }) };
    const log = { info: jest.fn(), warn: jest.fn() };
    const service = new DeviceRevokedPushService({ db: db as never, fcm, projectId: 'p', environment: 'qa', log });

    await expect(service.notifyRejected('private-token', 'req-1')).resolves.toBeUndefined();
    expect(fcm.send).toHaveBeenCalledWith(expect.objectContaining({ token: 'private-token' }));
    expect(JSON.stringify(log)).not.toContain('private-token');
    expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ sent: 0, failed: 1 }), 'device_rejected_push_completed');
  });

  it('builds a PII-free device_approved FCM message', () => {
    const message = buildDeviceApprovedMessage({
      now: new Date('2026-12-19T00:00:00Z'),
      requestId: 'req-1',
    });
    expect(message.notification.title).toBe('Dispositivo aprobado');
    expect(message.data.type).toBe('device_approved');
    expect(message.data.request_id).toBe('req-1');
    expect(message.data.schema).toBe('1');
  });

  it('builds the exact PII-free device_rejected message without operator reasons', () => {
    const message = buildDeviceRejectedMessage({ now: new Date('2026-12-19T00:00:00Z'), requestId: 'req-1' });
    expect(message).toEqual({
      notification: { title: 'No pudimos registrar este dispositivo', body: 'Tu solicitud para registrar este dispositivo fue rechazada.' },
      data: { schema: '1', type: 'device_rejected', status: 'rejected', request_id: 'req-1', valid_until: '2026-12-20T00:00:00.000Z' },
      android: { ttl: '86400s', priority: 'high', notification: { channel_id: 'inec_class_reminders' } },
      apns: { headers: { 'apns-expiration': '1797724800' }, payload: { aps: { sound: 'default' } } },
    });
    expect(Object.values(message.data).every((value) => typeof value === 'string')).toBe(true);
  });

  it('builds a PII-free device_revoked FCM message with the existing Android channel', () => {
    const message = buildDeviceRevokedMessage({ now: new Date('2026-12-19T00:00:00Z') });
    expect(message.notification.title).toBe('Acceso revocado');
    expect(message.data.type).toBe('device_revoked');
    expect(message.data.reason).toBe('marbete_reasignado');
    expect(message.data.action).toBe('logout');
    expect(message.android.notification.channel_id).toBe('inec_class_reminders');
    expect(message.android.ttl).toBe('86400s');
  });
});
