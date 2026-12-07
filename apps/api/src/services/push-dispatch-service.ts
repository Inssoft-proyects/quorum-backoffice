import { buildPushMessage, FcmClient } from '../lib/fcm-client';
import type { PgPushDeliveriesRepo } from '../repositories/pg-push-deliveries';
import type { PushDispatchResult, PushNotice, PushNoticeSink, PushRecipient } from './push-notice-sink';

export type { PushDispatchResult, PushNotice, PushNoticeSink, PushRecipient } from './push-notice-sink';
export interface PushDispatchDeps {
  deliveries: Pick<PgPushDeliveriesRepo, 'beginDelivery' | 'finishDelivery'>;
  fcm?: Pick<FcmClient, 'send'>;
  revalidate(notice: PushNotice, recipient: PushRecipient): Promise<boolean>;
  now?: () => Date;
}
export function createPushDispatchService(deps: PushDispatchDeps): PushNoticeSink {
  const fcm = deps.fcm ?? new FcmClient();
  return { async dispatch(notice, recipients) {
    const result: PushDispatchResult = { sent: 0, skipped: 0, failed: 0, uncertain: 0 };
    for (const recipient of recipients) {
      const now = (deps.now ?? (() => new Date()))();
      const limit = notice.noticeType === 'class_reminder' ? notice.startsAt : new Date(notice.scheduledAt.getTime() + 86_400_000);
      const validUntil = new Date(Math.min(limit.getTime(), recipient.sessionExpiresAt.getTime()));
      if (recipient.sessionExpiresAt.getTime() <= now.getTime() || limit.getTime() < now.getTime()) { result.skipped++; continue; }
      try {
        if (!await deps.revalidate(notice, recipient)) { result.skipped++; continue; }
      } catch { result.failed++; continue; }
      const key = { environment: notice.environment, installationId: recipient.installationId, occurrenceId: notice.occurrenceId, noticeType: notice.noticeType, version: notice.version };
      try {
        if (!await deps.deliveries.beginDelivery(key)) { result.skipped++; continue; }
      } catch { result.failed++; continue; }
      try {
        const startsAt = notice.noticeType === 'class_cancelled' ? notice.previousStartsAt : notice.startsAt;
        if (!startsAt) { await deps.deliveries.finishDelivery(key, 'stale'); result.skipped++; continue; }
        const type = notice.noticeType;
        await fcm.send({ projectId: notice.projectId, token: recipient.fcmToken, message: buildPushMessage({ type, startsAt, validUntil, now, late: type === 'class_reminder' && now.getTime() > notice.scheduledAt.getTime() }) });
        await deps.deliveries.finishDelivery(key, 'sent'); result.sent++;
      } catch (error) {
        const kind = (error as { kind?: string }).kind ?? 'uncertain';
        try { await deps.deliveries.finishDelivery(key, kind === 'invalid_token' ? 'invalid_token' : kind); } catch { /* The durable 'sending' claim prevents a blind resend. */ }
        if (kind === 'uncertain') result.uncertain++;
        else if (kind === 'transient' || kind === 'configuration') result.failed++;
        else result.skipped++;
      }
    }
    return result;
  } };
}
