import { createHash, createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PushNoticeType } from './push-notice-types';

export interface PushMessage { notification: { title: string; body: string }; data: Record<string, string>; android: { ttl: string; priority: 'high'; notification: { channel_id: string } }; apns: { headers: Record<string, string>; payload: { aps: { sound: string } } } }
export type FcmFailureKind = 'invalid_token' | 'transient' | 'configuration' | 'uncertain';

const NOTICE_BODY_BY_TYPE: Record<Exclude<PushNoticeType, 'class_reminder'>, string> = {
  class_rescheduled: 'Cambió el horario de una clase. Consulta el calendario',
  class_created: 'Se creó una nueva clase. Consulta el calendario',
  class_deleted: 'Se eliminó una clase. Consulta el calendario',
  class_cancelled: 'Se canceló una clase. Consulta el calendario',
};

function noticeBody(type: PushNoticeType, late: boolean): string {
  if (type === 'class_reminder') return late ? 'Tu clase comienza pronto' : 'Tu clase comienza en 10 minutos.';
  return NOTICE_BODY_BY_TYPE[type];
}

export function buildPushMessage(input: { type: PushNoticeType; startsAt: Date; validUntil: Date; now: Date; late: boolean; title?: string | null; occurrenceId?: string }): PushMessage {
  const ttl = Math.max(0, Math.floor((input.validUntil.getTime() - input.now.getTime()) / 1000));
  const body = noticeBody(input.type, input.late);
  const rawTitle = typeof input.title === 'string' ? input.title.trim().slice(0, 120) : '';
  const eventTitle = rawTitle.length > 0 ? rawTitle : null;
  const genericTitle = input.type === 'class_reminder' ? 'Recordatorio de clase' : 'Aviso de clase';
  return { notification: { title: eventTitle ?? genericTitle, body }, data: { schema: '1', type: input.type, starts_at: input.startsAt.toISOString(), valid_until: input.validUntil.toISOString(), occurrence_id: input.occurrenceId ?? '', event_title: eventTitle ?? '' }, android: { ttl: `${ttl}s`, priority: 'high', notification: { channel_id: 'inec_class_reminders' } }, apns: { headers: { 'apns-expiration': String(Math.floor(input.validUntil.getTime() / 1000)) }, payload: { aps: { sound: 'default' } } } };
}
export type DeviceRevokedReason = 'marbete_reasignado' | 'dispositivo_revocado';
export function buildDeviceRejectedMessage(input: {
  now: Date;
  validUntil?: Date;
  requestId: string;
}): PushMessage {
  const validUntil = input.validUntil ?? new Date(input.now.getTime() + 86_400_000);
  const ttl = Math.max(0, Math.floor((validUntil.getTime() - input.now.getTime()) / 1000));
  return {
    notification: {
      title: 'No pudimos registrar este dispositivo',
      body: 'Tu solicitud para registrar este dispositivo fue rechazada.',
    },
    data: {
      schema: '1',
      type: 'device_rejected',
      status: 'rejected',
      request_id: input.requestId,
      valid_until: validUntil.toISOString(),
    },
    android: {
      ttl: `${ttl}s`,
      priority: 'high',
      notification: { channel_id: 'inec_class_reminders' },
    },
    apns: {
      headers: { 'apns-expiration': String(Math.floor(validUntil.getTime() / 1000)) },
      payload: { aps: { sound: 'default' } },
    },
  };
}
export function buildDeviceRevokedMessage(input: {
  now: Date;
  validUntil?: Date;
  reason?: DeviceRevokedReason;
}): PushMessage {
  const validUntil = input.validUntil ?? new Date(input.now.getTime() + 86_400_000);
  const ttl = Math.max(0, Math.floor((validUntil.getTime() - input.now.getTime()) / 1000));
  const reason = input.reason ?? 'marbete_reasignado';
  const body =
    reason === 'marbete_reasignado'
      ? 'El acceso de este dispositivo fue revocado porque el marbete se reasignó a otro dispositivo.'
      : 'El acceso de este dispositivo fue revocado por un administrador.';
  return {
    notification: {
      title: 'Acceso revocado',
      body,
    },
    data: {
      schema: '1',
      type: 'device_revoked',
      reason,
      action: 'logout',
      valid_until: validUntil.toISOString(),
    },
    android: {
      ttl: `${ttl}s`,
      priority: 'high',
      notification: { channel_id: 'inec_class_reminders' },
    },
    apns: {
      headers: { 'apns-expiration': String(Math.floor(validUntil.getTime() / 1000)) },
      payload: { aps: { sound: 'default' } },
    },
  };
}
export function buildDeviceApprovedMessage(input: {
  now: Date;
  validUntil?: Date;
  requestId?: string;
}): PushMessage {
  const validUntil = input.validUntil ?? new Date(input.now.getTime() + 86_400_000);
  const ttl = Math.max(0, Math.floor((validUntil.getTime() - input.now.getTime()) / 1000));
  return {
    notification: {
      title: 'Dispositivo aprobado',
      body: 'Tu dispositivo fue aprobado. Ya puedes iniciar sesión.',
    },
    data: {
      schema: '1',
      type: 'device_approved',
      status: 'approved',
      request_id: input.requestId ?? '',
      valid_until: validUntil.toISOString(),
    },
    android: {
      ttl: `${ttl}s`,
      priority: 'high',
      notification: { channel_id: 'inec_class_reminders' },
    },
    apns: {
      headers: { 'apns-expiration': String(Math.floor(validUntil.getTime() / 1000)) },
      payload: { aps: { sound: 'default' } },
    },
  };
}
/**
 * Immediate operator/service notice (`POST /api/v1/push/notices`).
 *
 * Reuses the same transport shape as the scheduled and device notices: a
 * 24-hour validity window, the shared Android channel and APNs default sound.
 * The caller supplies the title and body; `data` is always string-only and the
 * reserved keys (`schema`, `type`, `valid_until`) cannot be overridden.
 */
export function buildManualNoticeMessage(input: {
  title: string;
  body: string;
  data?: Record<string, string>;
  now: Date;
  validUntil?: Date;
}): PushMessage {
  const validUntil = input.validUntil ?? new Date(input.now.getTime() + 86_400_000);
  const ttl = Math.max(0, Math.floor((validUntil.getTime() - input.now.getTime()) / 1000));
  const callerData: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.data ?? {})) {
    if (key === 'schema' || key === 'type' || key === 'valid_until') continue;
    callerData[key] = value;
  }
  return {
    notification: {
      title: input.title,
      body: input.body,
    },
    data: {
      schema: '1',
      type: 'manual_notice',
      valid_until: validUntil.toISOString(),
      ...callerData,
    },
    android: {
      ttl: `${ttl}s`,
      priority: 'high',
      notification: { channel_id: 'inec_class_reminders' },
    },
    apns: {
      headers: { 'apns-expiration': String(Math.floor(validUntil.getTime() / 1000)) },
      payload: { aps: { sound: 'default' } },
    },
  };
}
export function classifyFcmFailure(status: number, body: any): FcmFailureKind {
  const code = body?.error?.details?.find((x: any) => typeof x?.errorCode === 'string')?.errorCode;
  if (code === 'UNREGISTERED' || code === 'INVALID_ARGUMENT' && status === 404) return 'invalid_token';
  if (status === 401 || status === 403 || status === 400) return 'configuration';
  if (status >= 500 || status === 429) return 'transient';
  return 'configuration';
}
export interface FcmSendInput { projectId: string; token: string; message: PushMessage }
export interface FcmEndpointOptions {
  oauthUrl?: string;
  sendUrl?: string;
}

const GOOGLE_OAUTH_URL = 'https://oauth2.googleapis.com';
const GOOGLE_SEND_URL = 'https://fcm.googleapis.com';

export class FcmClient {
  private static readonly accessTokens = new Map<string, { value: string; expiresAt: number }>();
  private static readonly tokenExchanges = new Map<string, Promise<string>>();
  private readonly oauthUrl: string;
  private readonly sendUrl: string;
  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetcher: typeof fetch = fetch,
    endpoints: FcmEndpointOptions = {},
  ) {
    this.oauthUrl = (endpoints.oauthUrl ?? this.env.FCM_OAUTH_URL ?? GOOGLE_OAUTH_URL).replace(/\/+$/, '');
    this.sendUrl = (endpoints.sendUrl ?? this.env.FCM_SEND_URL ?? GOOGLE_SEND_URL).replace(/\/+$/, '');
  }
  private readServiceAccount(): string | undefined {
    const inline = this.env.FCM_SERVICE_ACCOUNT_JSON;
    if (inline) return inline;
    const file = this.env.FCM_SERVICE_ACCOUNT_FILE;
    if (!file) return undefined;
    try {
      // The service-account JSON may live in a secret file kept outside the repository.
      return readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  }
  async send(input: FcmSendInput): Promise<void> {
    const raw = this.readServiceAccount();
    if (!raw) throw Object.assign(new Error('FCM credentials are not configured (set FCM_SERVICE_ACCOUNT_JSON or FCM_SERVICE_ACCOUNT_FILE).'), { kind: 'configuration' as const });
    let account: { client_email?: string; private_key?: string; project_id?: string };
    try { account = JSON.parse(raw); } catch { throw Object.assign(new Error('FCM credentials are invalid.'), { kind: 'configuration' as const }); }
    if (!account.client_email || !account.private_key || account.project_id !== input.projectId) throw Object.assign(new Error('FCM credentials are incomplete or do not match the token project.'), { kind: 'configuration' as const });
    const cacheKey = createHash('sha256').update(`${account.client_email}\0${account.project_id}\0${account.private_key}`).digest('hex');
    const nowMs = Date.now();
    let access = FcmClient.accessTokens.get(cacheKey);
    let accessToken: string;
    if (access && access.expiresAt - 60_000 > nowMs) accessToken = access.value;
    else {
      let exchange = FcmClient.tokenExchanges.get(cacheKey);
      if (!exchange) {
        exchange = (async () => {
          const now = Math.floor(Date.now() / 1000);
          const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
          const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iss: account.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: `${this.oauthUrl}/token`, iat: now, exp: now + 3600 })}`;
          let assertion: string;
          try { assertion = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(account.private_key!, 'base64url')}`; } catch { throw Object.assign(new Error('FCM credentials are invalid.'), { kind: 'configuration' as const }); }
          try {
            const auth = await this.fetcher(`${this.oauthUrl}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
            if (!auth.ok) throw new Error('auth');
            const response = await auth.json() as { access_token?: string; expires_in?: number };
            if (!response.access_token) throw new Error('auth');
            FcmClient.accessTokens.set(cacheKey, { value: response.access_token, expiresAt: Date.now() + Math.max(0, (response.expires_in ?? 3600) * 1000) });
            return response.access_token;
          } catch (error) {
            if ((error as { kind?: string }).kind === 'configuration') throw error;
            throw Object.assign(new Error('FCM authentication failed; verify deployment credentials and project configuration.'), { kind: 'configuration' as const });
          }
        })();
        FcmClient.tokenExchanges.set(cacheKey, exchange);
      }
      try { accessToken = await exchange; } finally { FcmClient.tokenExchanges.delete(cacheKey); }
    }
    try {
      const response = await this.fetcher(`${this.sendUrl}/v1/projects/${encodeURIComponent(input.projectId)}/messages:send`, { method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ message: { token: input.token, ...input.message } }) });
      if (!response.ok) { const body = await response.json().catch(() => ({})); throw Object.assign(new Error(`FCM request failed (${response.status}).`), { kind: classifyFcmFailure(response.status, body) }); }
    } catch (error) {
      if ((error as { kind?: string }).kind) throw error;
      throw Object.assign(new Error('FCM response was not received; acceptance is uncertain and this delivery will not be retried.'), { kind: 'uncertain' as const });
    }
  }
}
