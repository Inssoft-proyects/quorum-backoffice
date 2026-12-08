import { performance } from 'node:perf_hooks';
import { createPushDispatchService } from '../../src/services/push-dispatch-service';
import { PushSchedulerService, type PushSchedulerOptions } from '../../src/services/push-scheduler-service';
import type { PushNotice, PushRecipient } from '../../src/services/push-notice-sink';

const peak = process.argv.includes('--peak');
const perClass = Number(process.argv.find((arg) => arg.startsWith('--students-per-class='))?.split('=')[1] ?? (peak ? 12_500 : 100));
if (!Number.isSafeInteger(perClass) || perClass < 1) throw new Error('students per class must be a positive integer');
const classCount = peak ? 2 : 2;
const now = new Date();
const notices: PushNotice[] = Array.from({ length: classCount }, (_, index) => ({
  occurrenceId: `load-occurrence-${index + 1}`,
  courseId: `load-course-${index + 1}`,
  version: 1,
  noticeType: 'class_reminder',
  startsAt: new Date(now.getTime() + 60 * 60_000),
  previousStartsAt: null,
  scheduledAt: new Date(now.getTime() - 1_000),
  environment: 'load-test',
  projectId: 'fake-project',
}));
let portalAudienceCalls = 0;
let installationsQueries = 0;
let recipientsSent = 0;
let concurrentSends = 0;
let peakConcurrentSends = 0;

const source = {
  fetchOccurrences: async () => [],
  getAudiences: async (courseId: string, occurrenceId: string) => {
    portalAudienceCalls++;
    const classIndex = Number(occurrenceId.split('-').at(-1)) - 1;
    if (courseId !== notices[classIndex]?.courseId) return { course_id: courseId, occurrence_id: occurrenceId, restriction: 'unresolved' as const, eligible: [], unresolved_restriction: true, generated_at: now.toISOString() };
    return {
      course_id: courseId, occurrence_id: occurrenceId, restriction: 'course' as const,
      eligible: Array.from({ length: perClass }, (_, user) => ({ canvas_user_id: classIndex * perClass + user + 1, enrollment_state: 'active', section_ids: [], group_ids: [] })),
      unresolved_restriction: false, generated_at: now.toISOString(),
    };
  },
};
const installations = {
  findActiveForCanvasUsers: async (userIds: number[], _projectId: string, _environment: string): Promise<PushRecipient[]> => {
    installationsQueries++;
    return userIds.map((canvasUserId) => ({
      installationId: `load-install-${canvasUserId}`,
      canvasUserId,
      fcmToken: `fake-token-${canvasUserId}`,
      platform: 'android',
      sessionId: `fake-session-${canvasUserId}`,
      deviceId: canvasUserId,
      sessionExpiresAt: new Date(now.getTime() + 86_400_000),
    }));
  },
};
const occurrenceRepo = {
  reconcile: async () => undefined,
  processDue: async (_at: Date, dispatch: (batch: PushNotice[]) => Promise<unknown[]>) => {
    await dispatch(notices);
    return notices.length;
  },
};
const deliveryState = new Set<string>();
const dispatch = createPushDispatchService({
  deliveries: {
    beginDelivery: async (key) => {
      const serialized = `${key.environment}|${key.installationId}|${key.occurrenceId}|${key.noticeType}|${key.version}`;
      if (deliveryState.has(serialized)) return false;
      deliveryState.add(serialized);
      return true;
    },
    finishDelivery: async () => undefined,
    claimDueRetries: async () => [],
  } as never,
  concurrency: 128,
  revalidate: async (_notice, _recipient) => true,
  now: () => now,
  fcm: {
    send: async () => {
      concurrentSends++;
      peakConcurrentSends = Math.max(peakConcurrentSends, concurrentSends);
      await Promise.resolve();
      concurrentSends--;
      recipientsSent++;
      return { name: 'fake-message' };
    },
  } as never,
});
const options: PushSchedulerOptions = {
  intervalMs: 30_000, lookAheadMs: 31 * 86_400_000, reconcilePastMs: 86_400_000,
  reconcileFutureMs: 31 * 86_400_000, environment: 'load-test', projectId: 'fake-project',
};
const scheduler = new PushSchedulerService(source as never, occurrenceRepo as never, installations as never, dispatch, options);
async function main(): Promise<void> {
  const started = performance.now();
  await scheduler.runExclusive(now);
  const wallTimeMs = Number((performance.now() - started).toFixed(2));
  console.log(JSON.stringify({
    scenario: peak ? '2x12500' : `2x${perClass}`,
    portalAudienceCalls,
    installationsQueries,
    wallTimeMs,
    recipientsSent,
    peakConcurrentSends,
  }));
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
