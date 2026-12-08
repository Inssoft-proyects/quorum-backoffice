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
const audience = (eligible: Array<{ canvas_user_id: number; enrollment_state: string; section_ids: string[]; group_ids: string[] }>, unresolved = false, restriction: 'course' | 'section' | 'group' | 'unresolved' = unresolved ? 'unresolved' : 'course') => ({
  course_id: 'course-1', occurrence_id: 'occ-1', restriction,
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
    processDue: jest.fn(async (_now: Date, callback: (jobs: typeof dueNotice[]) => Promise<import('../../src/services/push-notice-sink').PushDispatchResult[]>) => {
      await callback([dueNotice]);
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

  it('fetches one audience per unique occurrence key and performs one installations lookup for a due batch', async () => {
    const { service, source, installations, sink, occurrences } = harness(audience([
      { canvas_user_id: 10, enrollment_state: 'active', section_ids: [], group_ids: [] },
    ]));
    const second = { ...dueNotice, occurrenceId: 'occ-2' };
    occurrences.processDue.mockImplementationOnce(async (_now: Date, callback: (jobs: typeof dueNotice[]) => Promise<any>) => {
      await callback([dueNotice, { ...dueNotice }, second]);
      return 3;
    });
    await service.runExclusive(new Date('2026-01-01T11:55:00Z'));
    expect(source.getAudiences).toHaveBeenCalledTimes(2);
    expect(installations.findActiveForCanvasUsers).toHaveBeenCalledTimes(1);
    expect(installations.findActiveForCanvasUsers).toHaveBeenCalledWith([10], 'project-test', 'test');
    expect(sink.dispatch).toHaveBeenCalledTimes(3);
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

  it('marks one failed audience lookup failed without dropping other notices in the batch', async () => {
    const { service, source, installations, sink, occurrences } = harness(audience([
      { canvas_user_id: 10, enrollment_state: 'active', section_ids: [], group_ids: [] },
    ]));
    source.getAudiences.mockImplementation(async (_courseId: string, occurrenceId: string) => {
      if (occurrenceId === 'occ-1') throw new Error('portal unavailable');
      return { ...audience([{ canvas_user_id: 20, enrollment_state: 'active', section_ids: [], group_ids: [] }]), occurrence_id: occurrenceId };
    });
    occurrences.processDue.mockImplementationOnce(async (_now: Date, callback: (jobs: typeof dueNotice[]) => Promise<any>) => {
      await callback([dueNotice, { ...dueNotice, occurrenceId: 'occ-2' }]);
      return 2;
    });
    await service.runExclusive(new Date('2026-01-01T11:55:00Z'));
    expect(installations.findActiveForCanvasUsers).toHaveBeenCalledWith([20], 'project-test', 'test');
    expect(sink.dispatch).toHaveBeenCalledTimes(1);
    expect(sink.dispatch).toHaveBeenCalledWith({ ...dueNotice, occurrenceId: 'occ-2', environment: 'test', projectId: 'project-test' }, expect.any(Array));
  });

  it('keeps a section-restricted audience limited to the source-resolved section members', async () => {
    const sectionAudience = audience([
      { canvas_user_id: 21, enrollment_state: 'active', section_ids: ['section-a'], group_ids: [] },
    ], false, 'section');
    const { service, installations, sink } = harness(sectionAudience);
    const allowed = { installationId: 'section-install', canvasUserId: 21, fcmToken: 'private', platform: 'ios' as const, sessionId: 'private', deviceId: 1, sessionExpiresAt: new Date('2026-01-02T00:00:00Z') };
    installations.findActiveForCanvasUsers.mockResolvedValue([allowed, { ...allowed, installationId: 'wrong-section', canvasUserId: 22 }]);
    await service.runExclusive(new Date('2026-01-01T11:55:00Z'));
    expect(installations.findActiveForCanvasUsers).toHaveBeenCalledWith([21], 'project-test', 'test');
    expect(sink.dispatch).toHaveBeenCalledWith({ ...dueNotice, environment: 'test', projectId: 'project-test' }, [allowed]);
  });

  it('keeps a group-restricted audience limited to the source-resolved group members', async () => {
    const groupAudience = audience([
      { canvas_user_id: 31, enrollment_state: 'active', section_ids: [], group_ids: ['group-b'] },
    ], false, 'group');
    const { service, installations, sink } = harness(groupAudience);
    const allowed = { installationId: 'group-install', canvasUserId: 31, fcmToken: 'private', platform: 'ios' as const, sessionId: 'private', deviceId: 1, sessionExpiresAt: new Date('2026-01-02T00:00:00Z') };
    installations.findActiveForCanvasUsers.mockResolvedValue([allowed, { ...allowed, installationId: 'wrong-group', canvasUserId: 32 }]);
    await service.runExclusive(new Date('2026-01-01T11:55:00Z'));
    expect(installations.findActiveForCanvasUsers).toHaveBeenCalledWith([31], 'project-test', 'test');
    expect(sink.dispatch).toHaveBeenCalledWith({ ...dueNotice, environment: 'test', projectId: 'project-test' }, [allowed]);
  });

  it('isolates a throwing dispatch inside a batch so the other notice still dispatches', async () => {
    const { service, sink, occurrences, installations } = harness(audience([
      { canvas_user_id: 10, enrollment_state: 'active', section_ids: [], group_ids: [] },
    ]));
    const second = { ...dueNotice, occurrenceId: 'occ-throw' };
    occurrences.processDue.mockImplementationOnce(async (_now: Date, callback: (jobs: (typeof dueNotice)[]) => Promise<any>) => {
      const results = await callback([dueNotice, second]);
      return results.length;
    });
    (sink.dispatch as jest.Mock).mockImplementation(async (notice: { occurrenceId: string }) => {
      if (notice.occurrenceId === 'occ-throw') throw new Error('transport exploded');
      return { sent: 1, skipped: 0, failed: 0, uncertain: 0 };
    });
    await service.runExclusive(new Date('2026-01-01T11:55:00Z'));
    expect(sink.dispatch).toHaveBeenCalledTimes(2);
    expect(installations.findActiveForCanvasUsers).toHaveBeenCalledTimes(1);
  });

  it('fails closed on unresolved restriction and dispatches no recipients', async () => {
    const { service, installations, sink } = harness(audience([], true));
    await service.runExclusive(new Date('2026-01-01T11:55:00Z'));
    expect(installations.findActiveForCanvasUsers).toHaveBeenCalledTimes(1);
    expect(installations.findActiveForCanvasUsers).toHaveBeenCalledWith([], 'project-test', 'test');
    expect(sink.dispatch).toHaveBeenCalledWith({ ...dueNotice, environment: 'test', projectId: 'project-test' }, []);
  });

  it('runs a delivery retry pass once after due-job processing', async () => {
    const { service, sink, occurrences } = harness();
    (sink as any).retryDueDeliveries = jest.fn().mockResolvedValue({ sent: 0, skipped: 0, failed: 0, uncertain: 0 });
    await service.runExclusive(new Date('2026-01-01T12:00:00Z'));
    expect(occurrences.processDue.mock.invocationCallOrder[0]).toBeLessThan((sink as any).retryDueDeliveries.mock.invocationCallOrder[0]);
    expect((sink as any).retryDueDeliveries).toHaveBeenCalledTimes(1);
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
