import { isEligible, planOccurrence } from '../../src/services/push-schedule-rules';

const now = new Date('2026-01-01T00:00:00Z');
const start = (minutes: number) => new Date(now.getTime() + minutes * 60_000);

describe('push schedule rules', () => {
  it('schedules reminders at T-10 and omits starts with less than ten minutes', () => {
    expect(planOccurrence({ status: 'confirmed', startsAt: start(40), previousStartsAt: null, now })).toEqual([{ type: 'class_reminder', scheduledAt: start(30), previousStartsAt: null }]);
    expect(planOccurrence({ status: 'confirmed', startsAt: start(10), previousStartsAt: null, now })).toEqual([{ type: 'class_reminder', scheduledAt: now, previousStartsAt: null }]);
    expect(planOccurrence({ status: 'confirmed', startsAt: start(9), previousStartsAt: null, now })).toEqual([]);
  });
  it('plans reschedules at inclusive 24h previous-start boundary only', () => {
    const atBoundary = planOccurrence({ status: 'confirmed', startsAt: start(60), previousStartsAt: start(24 * 60), now });
    expect(atBoundary.map((x) => x.type)).toEqual(['class_rescheduled', 'class_reminder']);
    expect(planOccurrence({ status: 'confirmed', startsAt: start(60), previousStartsAt: start(24 * 60 + 1), now }).map(x => x.type)).toEqual(['class_reminder']);
  });
  it('uses previous start for cancellation and does not plan a reminder', () => {
    const notices = planOccurrence({ status: 'cancelled', startsAt: start(90), previousStartsAt: start(90), now });
    expect(notices).toEqual([{ type: 'class_cancelled', scheduledAt: now, previousStartsAt: start(90) }]);
  });
  it('announces a newly observed future occurrence once and omits past starts', () => {
    expect(planOccurrence({ status: 'confirmed', startsAt: start(40), previousStartsAt: null, now, isNew: true })).toEqual([
      { type: 'class_created', scheduledAt: now, previousStartsAt: null },
      { type: 'class_reminder', scheduledAt: start(30), previousStartsAt: null },
    ]);
    expect(planOccurrence({ status: 'confirmed', startsAt: start(-5), previousStartsAt: null, now, isNew: true })).toEqual([]);
    expect(planOccurrence({ status: 'cancelled', startsAt: start(40), previousStartsAt: null, now, isNew: true })).toEqual([]);
  });
  it('announces deletion of a future occurrence regardless of the 24h window and omits past starts', () => {
    const far = start(48 * 60);
    expect(planOccurrence({ status: 'cancelled', startsAt: far, previousStartsAt: far, now, deleted: true })).toEqual([
      { type: 'class_deleted', scheduledAt: now, previousStartsAt: far },
    ]);
    expect(planOccurrence({ status: 'cancelled', startsAt: start(0), previousStartsAt: start(0), now, deleted: true })).toEqual([]);
    expect(planOccurrence({ status: 'cancelled', startsAt: start(-5), previousStartsAt: start(-5), now, deleted: true })).toEqual([]);
  });
  it('requires active matching course and resolved section/group membership', () => {
    const audience = { course_id: 'c1', enrollment_state: 'active', section_ids: ['s1'], group_ids: ['g1'] };
    expect(isEligible({ course_id: 'c1', context_code: 'course_c1', section_id: null, group_id: null }, audience)).toBe(true);
    expect(isEligible({ course_id: 'c1', context_code: 'section_s2', section_id: null, group_id: null }, audience)).toBe(false);
    expect(isEligible({ course_id: 'c1', context_code: 'section_s1', section_id: null, group_id: null }, audience)).toBe(true);
    expect(isEligible({ course_id: 'c1', context_code: 'group_g1', section_id: null, group_id: null }, audience)).toBe(true);
    expect(isEligible({ course_id: 'c2', context_code: 'course_c2', section_id: null, group_id: null }, audience)).toBe(false);
    expect(isEligible({ course_id: 'c1', context_code: 'course_c1', section_id: null, group_id: null }, { ...audience, enrollment_state: 'inactive' })).toBe(false);
  });
});
