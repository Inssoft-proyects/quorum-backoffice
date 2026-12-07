import { buildPushMessage, classifyFcmFailure } from '../../src/lib/fcm-client';

describe('FCM message contract', () => {
  const now = new Date('2026-06-01T10:00:00.000Z');
  it('builds a generic reminder with string data, remaining ttl and APNs expiry', () => {
    const msg = buildPushMessage({ type: 'class_reminder', startsAt: new Date('2026-06-01T10:10:00Z'), validUntil: new Date('2026-06-01T10:10:00Z'), now, late: false });
    expect(msg.notification).toEqual({ title: 'Recordatorio de clase', body: 'Tu clase comienza en 10 minutos.' });
    expect(msg.data).toEqual({ schema: '1', type: 'class_reminder', starts_at: '2026-06-01T10:10:00.000Z', valid_until: '2026-06-01T10:10:00.000Z' });
    expect(msg.android).toEqual({ ttl: '600s', priority: 'high', notification: { channel_id: 'inec_class_reminders' } });
    expect(msg.apns.headers['apns-expiration']).toBe('1780308600');
  });
  it('uses exact change and cancellation wording and late reminder text', () => {
    expect(buildPushMessage({ type: 'class_reminder', startsAt: new Date('2026-06-01T10:05:00Z'), validUntil: new Date('2026-06-01T10:05:00Z'), now, late: true }).notification.body).toBe('Tu clase comienza pronto');
    expect(buildPushMessage({ type: 'class_rescheduled', startsAt: new Date('2026-06-01T11:00:00Z'), validUntil: new Date('2026-06-02T10:00:00Z'), now, late: false }).notification.body).toBe('Cambió el horario de una clase. Consulta el calendario');
    expect(buildPushMessage({ type: 'class_cancelled', startsAt: new Date('2026-06-01T09:00:00Z'), validUntil: new Date('2026-06-02T10:00:00Z'), now, late: false }).notification.body).toBe('Se canceló una clase. Consulta el calendario');
  });
  it('classifies definitive invalid-token errors separately', () => {
    expect(classifyFcmFailure(404, { error: { details: [{ errorCode: 'UNREGISTERED' }] } })).toBe('invalid_token');
    expect(classifyFcmFailure(503, {})).toBe('transient');
    expect(classifyFcmFailure(403, {})).toBe('configuration');
  });
});
