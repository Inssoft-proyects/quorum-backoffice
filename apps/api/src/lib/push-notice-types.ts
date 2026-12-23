export const PUSH_NOTICE_TYPES = [
  'class_created',
  'class_reminder',
  'class_rescheduled',
  'class_cancelled',
  'class_deleted',
] as const;

export type PushNoticeType = (typeof PUSH_NOTICE_TYPES)[number];

const CANCELLATION_NOTICE_TYPES: ReadonlySet<PushNoticeType> = new Set([
  'class_cancelled',
  'class_deleted',
]);

/** Cancellation and deletion notices report the previous start and expect a cancelled occurrence. */
export function isCancellationNotice(type: PushNoticeType): boolean {
  return CANCELLATION_NOTICE_TYPES.has(type);
}
