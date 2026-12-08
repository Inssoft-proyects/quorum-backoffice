import type { PgPushInstallationsRepo } from '../repositories/pg-push-installations';
import type { PgPushOccurrencesRepo } from '../repositories/pg-push-occurrences';
import type { PortalPushSource } from './portal-push-source';
import type { PushNotice, PushNoticeSink } from './push-notice-sink';

export interface PushSchedulerOptions {
  intervalMs: number;
  lookAheadMs: number;
  reconcilePastMs: number;
  reconcileFutureMs: number;
  environment: string;
  projectId: string;
}

export class PushSchedulerService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly source: PortalPushSource,
    private readonly occurrences: PgPushOccurrencesRepo,
    private readonly installations: PgPushInstallationsRepo,
    private readonly sink: PushNoticeSink,
    private readonly options: PushSchedulerOptions,
  ) {}

  async reconcile(now = new Date()): Promise<void> {
    const windowStart = new Date(now.getTime() - this.options.reconcilePastMs);
    const windowEnd = new Date(now.getTime() + Math.max(this.options.lookAheadMs, this.options.reconcileFutureMs));
    // Fetch all pages first. Any request or parse failure prevents cancellation-by-absence.
    const items = await this.source.fetchOccurrences(windowStart, windowEnd);
    await this.occurrences.reconcile(items, {
      start: windowStart,
      end: new Date(now.getTime() + this.options.reconcileFutureMs),
    }, now);
  }

  async runExclusive(now = new Date()): Promise<boolean> {
    if (this.inFlight) return false;
    const run = this.run(now);
    this.inFlight = run;
    try {
      await run;
      return true;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  start(onError?: () => void): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runExclusive().catch(() => onError?.());
    }, this.options.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.inFlight?.catch(() => undefined);
  }

  private async run(now: Date): Promise<void> {
    await this.reconcile(now);
    await this.occurrences.processDue(now, async (jobs) => {
      const audiences = new Map<string, ReturnType<PortalPushSource['getAudiences']>>();
      const keyFor = (job: PushNotice) => JSON.stringify([job.courseId, job.occurrenceId]);
      for (const job of jobs) {
        const key = keyFor(job);
        if (!audiences.has(key)) audiences.set(key, this.source.getAudiences(job.courseId, job.occurrenceId));
      }
      const resolved = await Promise.all(jobs.map(async (job) => {
        try {
          const audience = await audiences.get(keyFor(job))!;
          if (audience.course_id !== job.courseId || audience.unresolved_restriction || audience.restriction === 'unresolved') {
            return { job, allowed: new Set<number>(), failed: false };
          }
          return {
            job,
            // S9 already applies section/group membership at the source boundary.
            allowed: new Set(audience.eligible.filter((member) => member.enrollment_state === 'active').map((member) => member.canvas_user_id)),
            failed: false,
          };
        } catch {
          return { job, allowed: new Set<number>(), failed: true };
        }
      }));
      const allUsers = [...new Set(resolved.flatMap(({ allowed }) => [...allowed]))];
      const recipients = await this.installations.findActiveForCanvasUsers(allUsers, this.options.projectId, this.options.environment);
      return Promise.all(resolved.map(async ({ job, allowed, failed }) => {
        if (failed) return { sent: 0, skipped: 0, failed: 1, uncertain: 0 };
        const notice = { ...job, environment: this.options.environment, projectId: this.options.projectId };
        const scopedRecipients = recipients.filter((recipient) => allowed.has(recipient.canvasUserId));
        try {
          return await this.sink.dispatch(notice, scopedRecipients);
        } catch {
          return { sent: 0, skipped: 0, failed: 1, uncertain: 0 };
        }
      }));
    });
    const retrySink = this.sink as PushNoticeSink & { retryDueDeliveries?: (at: Date) => Promise<unknown> };
    await retrySink.retryDueDeliveries?.(now);
  }

}
