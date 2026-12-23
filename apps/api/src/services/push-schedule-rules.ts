export type NoticeType = 'class_created' | 'class_reminder' | 'class_rescheduled' | 'class_cancelled' | 'class_deleted';
export interface PlannedNotice { type: NoticeType; scheduledAt: Date; previousStartsAt: Date | null }
const TEN_MINUTES = 10 * 60_000;
const DAY = 24 * 60 * 60_000;

export function planOccurrence(input: {
  status: 'confirmed' | 'cancelled';
  startsAt: Date;
  previousStartsAt: Date | null;
  now: Date;
  isNew?: boolean;
  deleted?: boolean;
}): PlannedNotice[] {
  const notices: PlannedNotice[] = [];
  const previous = input.previousStartsAt;
  if (input.deleted) {
    // Deletion is an immediate calendar change with no 24-hour horizon, but it
    // is only informative while the removed session has not started yet.
    if (previous && previous > input.now) {
      notices.push({ type: 'class_deleted', scheduledAt: input.now, previousStartsAt: previous });
    }
    return notices;
  }
  if (input.isNew && input.status === 'confirmed' && input.startsAt > input.now) {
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
