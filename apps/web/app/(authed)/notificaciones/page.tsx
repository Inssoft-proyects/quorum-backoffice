import { redirect } from 'next/navigation';
import { hasAtLeastRole } from '@quorum-backoffice/shared';
import { listPushNotices } from '@/lib/api-client';
import { getAuthCookieHeader, getServerSession } from '@/lib/server-session';
import { NotificacionesPageClient } from './_components/notificaciones-page-client';
import type { PushNoticeStatus, PushNoticeType } from '@/lib/push-notices';

export default async function NotificacionesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[]>> }) {
  const user = await getServerSession();
  if (!user) redirect('/login');
  if (!hasAtLeastRole(user.role, 'auditor')) redirect('/dashboard');
  const params = await searchParams;
  const pick = (value: string | string[] | undefined) => typeof value === 'string' ? value : '';
  const status = pick(params.status);
  const noticeType = pick(params.notice_type);
  const pageRaw = Number(pick(params.page) || '1');
  const statusSet = new Set<PushNoticeStatus>(['por_entregar','entregado','parcial','no_entregado','cancelado','sin_destinatarios']);
  const typeSet = new Set<PushNoticeType>(['class_created','class_reminder','class_rescheduled','class_cancelled','class_deleted']);
  const result = await listPushNotices({ page: Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1, page_size: 20, ...(statusSet.has(status as PushNoticeStatus) ? { status: status as PushNoticeStatus } : {}), ...(typeSet.has(noticeType as PushNoticeType) ? { notice_type: noticeType as PushNoticeType } : {}), ...(pick(params.from) ? { from: pick(params.from) } : {}), ...(pick(params.to) ? { to: pick(params.to) } : {}), ...(pick(params.search) ? { search: pick(params.search) } : {}) }, await getAuthCookieHeader());
  return <NotificacionesPageClient initialItems={result.items} initialTotal={result.total} initialPage={result.page} initialPageSize={result.page_size} />;
}
