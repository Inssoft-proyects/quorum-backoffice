import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPushMessage, classifyFcmFailure, FcmClient } from '../../src/lib/fcm-client';
import { CreateDeviceRequestBody } from '@quorum-backoffice/shared';

describe('device-request FCM token DTO contract', () => {
  const base = { marbete_code: 'DEVICE-CODE-1234', serial_number: 'SN-123', brand: 'A', model: 'B' };
  it('keeps the token optional and trims a valid token', () => {
    expect(CreateDeviceRequestBody.parse(base)).not.toHaveProperty('fcm_token');
    const parsed = CreateDeviceRequestBody.parse({ ...base, fcm_token: '  token  ' }) as { fcm_token?: string };
    expect(parsed.fcm_token).toBe('token');
  });
  it('rejects empty and overlong tokens', () => {
    expect(CreateDeviceRequestBody.safeParse({ ...base, fcm_token: '  ' }).success).toBe(false);
    expect(CreateDeviceRequestBody.safeParse({ ...base, fcm_token: 'x'.repeat(4097) }).success).toBe(false);
  });
});

describe('FCM message contract', () => {
  const now = new Date('2026-06-01T10:00:00.000Z');
  it('builds a generic reminder with string data, remaining ttl and APNs expiry', () => {
    const msg = buildPushMessage({ type: 'class_reminder', startsAt: new Date('2026-06-01T10:10:00Z'), validUntil: new Date('2026-06-01T10:10:00Z'), now, late: false });
    expect(msg.notification).toEqual({ title: 'Recordatorio de clase', body: 'Tu clase comienza en 10 minutos.' });
    expect(msg.data).toEqual({ schema: '1', type: 'class_reminder', starts_at: '2026-06-01T10:10:00.000Z', valid_until: '2026-06-01T10:10:00.000Z', occurrence_id: '', event_title: '' });
    expect(msg.android).toEqual({ ttl: '600s', priority: 'high', notification: { channel_id: 'inec_class_reminders' } });
    expect(msg.apns.headers['apns-expiration']).toBe('1780308600');
  });
  it('shows the event title and indicator in the notification and string data', () => {
    const msg = buildPushMessage({ type: 'class_reminder', startsAt: new Date('2026-06-01T10:10:00Z'), validUntil: new Date('2026-06-01T10:10:00Z'), now, late: false, title: '[PUSH-A1] Clase de prueba', occurrenceId: 'canvas:1167' });
    expect(msg.notification).toEqual({ title: '[PUSH-A1] Clase de prueba', body: 'Tu clase comienza en 10 minutos.' });
    expect(msg.data).toMatchObject({ occurrence_id: 'canvas:1167', event_title: '[PUSH-A1] Clase de prueba' });
    expect(Object.values(msg.data).every((value) => typeof value === 'string')).toBe(true);
    const rescheduled = buildPushMessage({ type: 'class_rescheduled', startsAt: new Date('2026-06-01T11:00:00Z'), validUntil: new Date('2026-06-02T10:00:00Z'), now, late: false, title: '   ', occurrenceId: 'canvas:1168' });
    expect(rescheduled.notification.title).toBe('Aviso de clase');
    expect(rescheduled.data).toMatchObject({ occurrence_id: 'canvas:1168', event_title: '' });
  });
  it('uses exact change and cancellation wording and late reminder text', () => {
    expect(buildPushMessage({ type: 'class_reminder', startsAt: new Date('2026-06-01T10:05:00Z'), validUntil: new Date('2026-06-01T10:05:00Z'), now, late: true }).notification.body).toBe('Tu clase comienza pronto');
    expect(buildPushMessage({ type: 'class_rescheduled', startsAt: new Date('2026-06-01T11:00:00Z'), validUntil: new Date('2026-06-02T10:00:00Z'), now, late: false }).notification.body).toBe('Cambió el horario de una clase. Consulta el calendario');
    expect(buildPushMessage({ type: 'class_cancelled', startsAt: new Date('2026-06-01T09:00:00Z'), validUntil: new Date('2026-06-02T10:00:00Z'), now, late: false }).notification.body).toBe('Se canceló una clase. Consulta el calendario');
    const created = buildPushMessage({ type: 'class_created', startsAt: new Date('2026-06-01T11:00:00Z'), validUntil: new Date('2026-06-02T10:00:00Z'), now, late: false });
    expect(created.notification).toEqual({ title: 'Aviso de clase', body: 'Se creó una nueva clase. Consulta el calendario' });
    expect(created.data).toMatchObject({ type: 'class_created', starts_at: '2026-06-01T11:00:00.000Z' });
    const deleted = buildPushMessage({ type: 'class_deleted', startsAt: new Date('2026-06-01T11:00:00Z'), validUntil: new Date('2026-06-02T10:00:00Z'), now, late: false });
    expect(deleted.notification).toEqual({ title: 'Aviso de clase', body: 'Se eliminó una clase. Consulta el calendario' });
    expect(deleted.data).toMatchObject({ type: 'class_deleted', starts_at: '2026-06-01T11:00:00.000Z' });
  });
  it('classifies definitive invalid-token errors separately', () => {
    expect(classifyFcmFailure(404, { error: { details: [{ errorCode: 'UNREGISTERED' }] } })).toBe('invalid_token');
    expect(classifyFcmFailure(503, {})).toBe('transient');
    expect(classifyFcmFailure(403, {})).toBe('configuration');
  });
});

describe('FCM service-account file credentials', () => {
  const message = buildPushMessage({ type: 'class_reminder', startsAt: new Date('2026-06-01T10:10:00Z'), validUntil: new Date('2026-06-01T10:10:00Z'), now: new Date('2026-06-01T10:00:00Z'), late: false });
  const accountJson = () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    return JSON.stringify({ client_email: 'svc@inec.invalid', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), project_id: 'project' });
  };
  const stubFetcher = () => jest.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ access_token: 'access-token', expires_in: 3600 }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

  it('reads the service account from FCM_SERVICE_ACCOUNT_FILE and sends', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fcm-secret-'));
    const file = join(dir, 'account.json');
    writeFileSync(file, accountJson(), { mode: 0o600 });
    const fetcher = stubFetcher();
    const client = new FcmClient({ FCM_SERVICE_ACCOUNT_FILE: file } as unknown as NodeJS.ProcessEnv, fetcher as unknown as typeof fetch);
    await client.send({ projectId: 'project', token: 'device-token', message });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('fails closed with a configuration error when the file is missing or unreadable', async () => {
    const client = new FcmClient({ FCM_SERVICE_ACCOUNT_FILE: join(tmpdir(), 'does-not-exist-fcm.json') } as unknown as NodeJS.ProcessEnv, stubFetcher() as unknown as typeof fetch);
    await expect(client.send({ projectId: 'project', token: 'device-token', message })).rejects.toMatchObject({ kind: 'configuration' });
  });
});
