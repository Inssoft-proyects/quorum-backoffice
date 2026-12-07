import { PushSchedulerService, type PushSchedulerOptions } from '../../src/services/push-scheduler-service';

const options: PushSchedulerOptions = {
  intervalMs: 30_000,
  lookAheadMs: 31 * 86_400_000,
  reconcilePastMs: 86_400_000,
  reconcileFutureMs: 31 * 86_400_000,
  environment: 'test',
  projectId: 'project-test',
};
const dueNotice = {
  occurrenceId: 'occ-1', courseId: 'course-1', version: 2,
  noticeType: 'class_reminder' as const,
  startsAt: new Date('2026-01-01T12:00:00Z'), previousStartsAt: null,
  scheduledAt: new Date('2026-01-01T11:50:00Z'), environment: '', projectId: '',
};
const audience = (eligible: Array<{ canvas_user_id: number; enrollment_state: string; section_ids: string[]; group_ids: string[] }>, unresolved = false) => ({
  course_id: 'course-1', occurrence_id: 'occ-1', restriction: unresolved ? 'unresolved' as const : 'course' as const,
  eligible, unresolved_restriction: unresolved, generated_at: '2026-01-01T00:00:00Z',
});

function harness(audiences = audience([]), sourceRead: () => Promise<unknown> = async () => []) {
  const source = {
    fetchOccurrences: jest.fn(sourceRead),
    getAudiences: jest.fn().mockResolvedValue(audiences),
  };
  const installations = { findActiveForCanvasUsers: jest.fn().mockResolvedValue([]) };
  const sink = { dispatch: jest.fn().mockResolvedValue({ sent: 0, skipped: 0, failed: 0, uncertain: 0 }) };
  const occurrences = {
    reconcile: jest.fn().mockResolvedValue(undefined),
    processDue: jest.fn(async (_now: Date, callback: (job: typeof dueNotice) => Promise<void>) => {
      await callback(dueNotice);
      return 1;
    }),
  };
  const service = new PushSchedulerService(source as never, occurrences as never, installations as never, sink, options);
  return { service, source, installations, sink, occurrences };
}

describe('PushSchedulerService', () => {
  it('reconciles the complete occurrence window before processing jobs', async () => {
    const { service, source, occurrences } = harness();
    const now = new Date('2026-01-01T00:00:00Z');
    await service.runExclusive(now);
    expect(source.fetchOccurrences).toHaveBeenCalledWith(new Date(now.getTime() - options.reconcilePastMs), new Date(now.getTime() + options.lookAheadMs));
    expect(occurrences.reconcile.mock.invocationCallOrder[0]).toBeLessThan(occurrences.processDue.mock.invocationCallOrder[0]!);
  });

  it('does not reconcile or infer cancellations when source read fails', async () => {
    const { service, occurrences } = harness(audience([]), async () => { throw new Error('partial page'); });
    await expect(service.runExclusive()).rejects.toThrow('partial page');
    expect(occurrences.reconcile).not.toHaveBeenCalled();
    expect(occurrences.processDue).not.toHaveBeenCalled();
  });

  it('resolves only active course audience users and passes intersected installations to the sink', async () => {
    const { service, installations, sink } = harness(audience([
      { canvas_user_id: 10, enrollment_state: 'active', section_ids: [], group_ids: [] },
      { canvas_user_id: 11, enrollment_state: 'inactive', section_ids: [], group_ids: [] },
    ]));
    const recipient = { installationId: 'install-1', canvasUserId: 10, fcmToken: 'token-private', platform: 'ios' as const, sessionId: 'session-private', deviceId: 4, sessionExpiresAt: new Date('2026-01-02T00:00:00Z') };
    installations.findActiveForCanvasUsers.mockResolvedValue([recipient]);
    await service.runExclusive(new Date('2026-01-01T11:55:00Z'));
    expect(installations.findActiveForCanvasUsers).toHaveBeenCalledWith([10], 'project-test', 'test');
    expect(sink.dispatch).toHaveBeenCalledWith({ ...dueNotice, environment: 'test', projectId: 'project-test' }, [recipient]);
  });

  it('fails closed on unresolved restriction and dispatches no recipients', async () => {
    const { service, installations, sink } = harness(audience([], true));
    await service.runExclusive(new Date('2026-01-01T11:55:00Z'));
    expect(installations.findActiveForCanvasUsers).not.toHaveBeenCalled();
    expect(sink.dispatch).toHaveBeenCalledWith({ ...dueNotice, environment: 'test', projectId: 'project-test' }, []);
  });

  it('prevents overlapping runs and waits for an in-flight reconciliation on stop', async () => {
    let release!: (value: unknown[]) => void;
    const { service } = harness(audience([]), () => new Promise((resolve) => { release = resolve; }));
    const first = service.runExclusive();
    expect(await service.runExclusive()).toBe(false);
    let stopped = false;
    const stopping = service.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release([]);
    await Promise.all([first, stopping]);
    expect(stopped).toBe(true);
  });
});
