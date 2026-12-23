import { buildPushMessage, FcmClient } from '../lib/fcm-client';
import { isCancellationNotice } from '../lib/push-notice-types';
import type { DeliveryKey, PgPushDeliveriesRepo, RetryDelivery } from '../repositories/pg-push-deliveries';
import type { PushDispatchResult, PushNotice, PushNoticeSink, PushRecipient } from './push-notice-sink';

export type { PushDispatchResult, PushNotice, PushNoticeSink, PushRecipient } from './push-notice-sink';
export interface PushDispatchDeps {
  deliveries: Pick<PgPushDeliveriesRepo, 'beginDelivery' | 'finishDelivery' | 'claimDueRetries'>;
  fcm?: Pick<FcmClient, 'send'>;
  revalidate(notice: PushNotice, recipient: PushRecipient): Promise<boolean>;
  now?: () => Date;
  concurrency?: number;
}
export interface PushRetrySink extends PushNoticeSink { retryDueDeliveries(now?: Date): Promise<PushDispatchResult> }

export function createPushDispatchService(deps: PushDispatchDeps): PushRetrySink {
  const fcm = deps.fcm ?? new FcmClient();
  const concurrency = Math.max(1, Math.floor(deps.concurrency ?? 16));
  const clock = deps.now ?? (() => new Date());

  async function inPool<T>(items: T[], operation: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        await operation(items[index]!);
      }
    }));
  }

  async function sendOne(notice: PushNotice, recipient: PushRecipient, result: PushDispatchResult, claimed: boolean): Promise<void> {
    const now = clock();
    const limit = notice.noticeType === 'class_reminder' ? notice.startsAt : new Date(notice.scheduledAt.getTime() + 86_400_000);
    const validUntil = new Date(Math.min(limit.getTime(), recipient.sessionExpiresAt.getTime()));
    const key: DeliveryKey = { environment: notice.environment, installationId: recipient.installationId, occurrenceId: notice.occurrenceId, noticeType: notice.noticeType, version: notice.version };
    if (!claimed) {
      try {
        if (!await deps.deliveries.beginDelivery(key)) { result.skipped++; return; }
      } catch { result.failed++; return; }
    }
    if (recipient.sessionExpiresAt.getTime() <= now.getTime() || limit.getTime() < now.getTime()) {
      try { await deps.deliveries.finishDelivery(key, 'expired'); } catch { result.failed++; return; }
      result.skipped++;
      return;
    }
    try {
      if (!await deps.revalidate(notice, recipient)) {
        await deps.deliveries.finishDelivery(key, 'stale');
        result.skipped++;
        return;
      }
    } catch {
      // The revalidation hook could not run, so eligibility is unknown rather than disproved.
      // Recording it as `stale` would conflate an infrastructure failure with a confirmed
      // stale recipient and silently retire a delivery that never reached the device.
      try { await deps.deliveries.finishDelivery(key, 'transient'); } catch { /* Preserve the claimed row for operator inspection. */ }
      result.failed++;
      return;
    }
    const startsAt = isCancellationNotice(notice.noticeType) ? notice.previousStartsAt : notice.startsAt;
    if (!startsAt) {
      await deps.deliveries.finishDelivery(key, 'stale');
      result.skipped++;
      return;
    }
    try {
      await fcm.send({ projectId: notice.projectId, token: recipient.fcmToken, message: buildPushMessage({ type: notice.noticeType, startsAt, validUntil, now, late: notice.noticeType === 'class_reminder' && now.getTime() > notice.scheduledAt.getTime(), title: notice.title ?? null, occurrenceId: notice.occurrenceId }) });
      await deps.deliveries.finishDelivery(key, 'sent');
      result.sent++;
    } catch (error) {
      const kind = (error as { kind?: string }).kind ?? 'uncertain';
      try { await deps.deliveries.finishDelivery(key, kind === 'invalid_token' ? 'invalid_token' : kind); } catch { /* The durable claim prevents a blind resend. */ }
      if (kind === 'uncertain') result.uncertain++;
      else if (kind === 'transient' || kind === 'configuration') result.failed++;
      else result.skipped++;
    }
  }

  return {
    async dispatch(notice, recipients) {
      const result: PushDispatchResult = { sent: 0, skipped: 0, failed: 0, uncertain: 0 };
      await inPool(recipients, (recipient) => sendOne(notice, recipient, result, false));
      return result;
    },
    async retryDueDeliveries(now = clock()) {
      const result: PushDispatchResult = { sent: 0, skipped: 0, failed: 0, uncertain: 0 };
      let due: RetryDelivery[];
      try { due = await deps.deliveries.claimDueRetries(now); } catch { return { ...result, failed: 1 }; }
      await inPool(due, (delivery) => sendOne(delivery.notice, delivery.recipient, result, true));
      return result;
    },
  };
}
