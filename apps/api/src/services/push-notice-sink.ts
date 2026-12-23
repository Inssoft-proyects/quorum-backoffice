import type { PushNoticeType } from '../lib/push-notice-types';

export interface PushNotice {
  occurrenceId: string;
  courseId: string;
  version: number;
  noticeType: PushNoticeType;
  startsAt: Date;
  previousStartsAt: Date | null;
  scheduledAt: Date;
  environment: string;
  projectId: string;
  title?: string | null;
}

export interface PushRecipient {
  installationId: string;
  canvasUserId: number;
  fcmToken: string;
  platform: 'android' | 'ios';
  sessionId: string;
  deviceId: number;
  sessionExpiresAt: Date;
}

export interface PushDispatchResult {
  sent: number;
  skipped: number;
  failed: number;
  uncertain: number;
}

export interface PushNoticeSink {
  dispatch(notice: PushNotice, recipients: PushRecipient[]): Promise<PushDispatchResult>;
}
