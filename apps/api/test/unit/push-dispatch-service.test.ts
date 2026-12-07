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
    expect(deliveries.beginDelivery).toHaveBeenCalledTimes(1);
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
});
