import { generateKeyPairSync } from 'node:crypto';
import { FcmClient } from '../../src/lib/fcm-client';
import { createPushDispatchService, type PushNotice, type PushRecipient } from '../../src/services/push-dispatch-service';

const notice: PushNotice = { occurrenceId: 'o', courseId: 'c', version: 2, noticeType: 'class_rescheduled', startsAt: new Date('2026-06-01T11:00:00Z'), previousStartsAt: new Date('2026-06-01T10:30:00Z'), scheduledAt: new Date('2026-06-01T10:00:00Z'), environment: 'qa', projectId: 'project' };
const recipient: PushRecipient = { installationId: 'i', canvasUserId: 4, fcmToken: 'private-token', platform: 'android', sessionId: 'private-session', deviceId: 2, sessionExpiresAt: new Date('2026-06-03T00:00:00Z') };
describe('PushNoticeSink', () => {
  it('dispatches once under the unique delivery key and does not resend a duplicate', async () => {
    const deliveries = { beginDelivery: jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false), finishDelivery: jest.fn() };
    const fcm = { send: jest.fn().mockResolvedValue(undefined) };
    const sink = createPushDispatchService({ deliveries: deliveries as never, fcm: fcm as never, now: () => new Date('2026-06-01T10:01:00Z'), revalidate: jest.fn().mockResolvedValue(true) });
    expect(await sink.dispatch(notice, [recipient, recipient])).toEqual({ sent: 1, skipped: 1, failed: 0, uncertain: 0 });
    expect(fcm.send).toHaveBeenCalledTimes(1);
    expect(deliveries.beginDelivery).toHaveBeenCalledWith({ environment: 'qa', installationId: 'i', occurrenceId: 'o', noticeType: 'class_rescheduled', version: 2 });
  });
  it('sends at the 24-hour boundary and skips after the limit before claiming delivery', async () => {
    const deliveries = { beginDelivery: jest.fn().mockResolvedValue(true), finishDelivery: jest.fn() };
    const fcm = { send: jest.fn().mockResolvedValue(undefined) };
    const atBoundary = createPushDispatchService({ deliveries: deliveries as never, fcm: fcm as never, now: () => new Date('2026-06-02T10:00:00Z'), revalidate: jest.fn().mockResolvedValue(true) });
    expect(await atBoundary.dispatch(notice, [recipient])).toEqual({ sent: 1, skipped: 0, failed: 0, uncertain: 0 });
    const afterLimit = createPushDispatchService({ deliveries: deliveries as never, fcm: fcm as never, now: () => new Date('2026-06-02T10:00:01Z'), revalidate: jest.fn().mockResolvedValue(true) });
    expect(await afterLimit.dispatch(notice, [recipient])).toEqual({ sent: 0, skipped: 1, failed: 0, uncertain: 0 });
    expect(deliveries.beginDelivery).toHaveBeenCalledTimes(2);
    expect(deliveries.finishDelivery).toHaveBeenCalledWith(expect.anything(), 'expired');
  });
  it('distinguishes definitive token invalidation, transient, configuration and uncertain failures', async () => {
    for (const [kind, outcome] of [['invalid_token','skipped'], ['transient','failed'], ['configuration','failed'], ['uncertain','uncertain']] as const) {
      const deliveries = { beginDelivery: jest.fn().mockResolvedValue(true), finishDelivery: jest.fn() };
      const fcm = { send: jest.fn().mockRejectedValue(Object.assign(new Error('failure'), { kind })) };
      const sink = createPushDispatchService({ deliveries: deliveries as never, fcm: fcm as never, now: () => new Date('2026-06-01T10:01:00Z'), revalidate: jest.fn().mockResolvedValue(true) });
      const result = await sink.dispatch(notice, [recipient]);
      expect(result[outcome]).toBe(1);
      expect(deliveries.finishDelivery).toHaveBeenCalledWith(expect.anything(), kind);
    }
  });

  it('records expired deliveries without sending and never retries configuration or uncertain outcomes', async () => {
    const now = new Date('2026-06-02T10:00:01Z');
    const expiredDeliveries = { beginDelivery: jest.fn().mockResolvedValue(true), finishDelivery: jest.fn() };
    const expiredFcm = { send: jest.fn() };
    const expiredSink = createPushDispatchService({ deliveries: expiredDeliveries as never, fcm: expiredFcm as never, now: () => now, revalidate: jest.fn() });
    expect(await expiredSink.dispatch(notice, [recipient])).toEqual({ sent: 0, skipped: 1, failed: 0, uncertain: 0 });
    expect(expiredDeliveries.finishDelivery).toHaveBeenCalledWith(expect.anything(), 'expired');
    expect(expiredFcm.send).not.toHaveBeenCalled();

    for (const kind of ['configuration', 'uncertain'] as const) {
      const deliveries = { beginDelivery: jest.fn().mockResolvedValue(true), finishDelivery: jest.fn(), claimDueRetries: jest.fn().mockResolvedValue([]) };
      const fcm = { send: jest.fn().mockRejectedValue(Object.assign(new Error('failure'), { kind })) };
      const sink = createPushDispatchService({ deliveries: deliveries as never, fcm: fcm as never, now: () => new Date('2026-06-01T10:01:00Z'), revalidate: jest.fn().mockResolvedValue(true) }) as any;
      await sink.dispatch(notice, [recipient]);
      await sink.retryDueDeliveries(new Date('2026-06-01T10:02:00Z'));
      expect(deliveries.claimDueRetries).toHaveBeenCalledTimes(1);
      expect(fcm.send).toHaveBeenCalledTimes(1);
    }
  });

  it('retries transient delivery three total attempts and stops after the terminal attempt', async () => {
    let attempt = 0;
    const deliveries = {
      beginDelivery: jest.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
      finishDelivery: jest.fn(),
      claimDueRetries: jest.fn().mockImplementation(async () => attempt < 2 ? [{ notice, recipient, key: { environment: 'qa', installationId: 'i', occurrenceId: 'o', noticeType: 'class_rescheduled', version: 2 }, attempts: ++attempt + 1 }] : []),
    };
    const fcm = { send: jest.fn().mockRejectedValue(Object.assign(new Error('busy'), { kind: 'transient' })) };
    const sink = createPushDispatchService({ deliveries: deliveries as never, fcm: fcm as never, now: () => new Date('2026-06-01T10:01:00Z'), revalidate: jest.fn().mockResolvedValue(true) }) as any;
    await sink.dispatch(notice, [recipient]);
    await sink.retryDueDeliveries(new Date('2026-06-01T10:02:00Z'));
    await sink.retryDueDeliveries(new Date('2026-06-01T10:08:00Z'));
    await sink.retryDueDeliveries(new Date('2026-06-01T10:24:00Z'));
    expect(fcm.send).toHaveBeenCalledTimes(3);
    expect(deliveries.claimDueRetries).toHaveBeenCalledTimes(3);
  });

  it('records a revalidation infrastructure error as transient instead of a confirmed stale recipient', async () => {
    const deliveries = { beginDelivery: jest.fn().mockResolvedValue(true), finishDelivery: jest.fn().mockResolvedValue(undefined) };
    const fcm = { send: jest.fn() };
    const sink = createPushDispatchService({ deliveries: deliveries as never, fcm: fcm as never, now: () => new Date('2026-06-01T10:01:00Z'), revalidate: jest.fn().mockRejectedValue(new Error('session store unavailable')) });
    expect(await sink.dispatch(notice, [recipient])).toEqual({ sent: 0, skipped: 0, failed: 1, uncertain: 0 });
    expect(deliveries.finishDelivery).toHaveBeenCalledWith(expect.anything(), 'transient');
    expect(deliveries.finishDelivery).not.toHaveBeenCalledWith(expect.anything(), 'stale');
    expect(fcm.send).not.toHaveBeenCalled();
  });

  it('exchanges OAuth credentials once for many sends on one client', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const fetcher = jest.fn(async (url: string | URL | Request) => String(url).includes('oauth2')
      ? new Response(JSON.stringify({ access_token: 'cached-access', expires_in: 3600 }), { status: 200 })
      : new Response('{}', { status: 200 }));
    const client = new FcmClient({ FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: 'test@example.invalid', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), project_id: 'project' }) } as NodeJS.ProcessEnv, fetcher as typeof fetch);
    await Promise.all(Array.from({ length: 12 }, () => client.send({ projectId: 'project', token: 'private-token', message: { notification: { title: 'x', body: 'x' }, data: {}, android: { ttl: '1s', priority: 'high', notification: { channel_id: 'inec_class_reminders' } }, apns: { headers: { 'apns-expiration': '1' }, payload: { aps: { sound: 'default' } } } } })));
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('oauth2')).length).toBe(1);
  });

  it('bounds concurrent sends to the injected pool size', async () => {
    let active = 0; let peak = 0;
    const fcm = { send: jest.fn(async () => { active++; peak = Math.max(peak, active); await new Promise((resolve) => setTimeout(resolve, 2)); active--; }) };
    const deliveries = { beginDelivery: jest.fn().mockResolvedValue(true), finishDelivery: jest.fn() };
    const sink = createPushDispatchService({ deliveries: deliveries as never, fcm: fcm as never, concurrency: 3, now: () => new Date('2026-06-01T10:01:00Z'), revalidate: jest.fn().mockResolvedValue(true) });
    await sink.dispatch(notice, Array.from({ length: 20 }, (_, i) => ({ ...recipient, installationId: `i${i}` })));
    expect(peak).toBe(3);
  });
});
