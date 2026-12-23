import type { PushNoticeType } from '../lib/push-notice-types';

export interface PlannedNotice { type: PushNoticeType; scheduledAt: Date; previousStartsAt: Date | null }
const TEN_MINUTES = 10 * 60_000;
const DAY = 24 * 60 * 60_000;

export function planOccurrence(input: {
  status: 'confirmed' | 'cancelled';
  startsAt: Date;
  previousStartsAt: Date | null;
  now: Date;
  firstSeen?: boolean;
}): PlannedNotice[] {
  const notices: PlannedNotice[] = [];
  const previous = input.previousStartsAt;
  if (input.firstSeen && input.status === 'confirmed' && input.startsAt > input.now) {
    notices.push({ type: 'class_created', scheduledAt: input.now, previousStartsAt: null });
  }
  if (previous && previous > input.now && previous.getTime() - input.now.getTime() <= DAY) {
    if (input.status === 'cancelled') {
      notices.push({ type: 'class_cancelled', scheduledAt: input.now, previousStartsAt: previous });
    } else if (previous.getTime() !== input.startsAt.getTime()) {
      notices.push({ type: 'class_rescheduled', scheduledAt: input.now, previousStartsAt: previous });
    }
  }
  if (input.status === 'confirmed' && input.startsAt.getTime() - input.now.getTime() >= TEN_MINUTES) {
    notices.push({ type: 'class_reminder', scheduledAt: new Date(input.startsAt.getTime() - TEN_MINUTES), previousStartsAt: null });
  }
  return notices;
}

/** A removed occurrence is announced while its start has not passed yet, regardless of any horizon. */
export function planDeletedOccurrence(input: { startsAt: Date; now: Date }): PlannedNotice[] {
  if (input.startsAt > input.now) {
    return [{ type: 'class_deleted', scheduledAt: input.now, previousStartsAt: input.startsAt }];
  }
  return [];
}

export interface EligibilityAudience { course_id: string; enrollment_state: string; section_ids: string[]; group_ids: string[] }
export interface EligibilityOccurrence { course_id: string; context_code: string | null; section_id: string | null; group_id: string | null }
export function isEligible(occurrence: EligibilityOccurrence, audience: EligibilityAudience): boolean {
  if (audience.course_id !== occurrence.course_id || audience.enrollment_state !== 'active') return false;
  const context = occurrence.context_code ?? '';
  if (context.startsWith('section_')) {
    const id = occurrence.section_id ?? context.slice('section_'.length);
    return !!id && audience.section_ids.includes(id);
  }
  if (context.startsWith('group_')) {
    const id = occurrence.group_id ?? context.slice('group_'.length);
    return !!id && audience.group_ids.includes(id);
  }
  return !context || context.startsWith('course_');
}
