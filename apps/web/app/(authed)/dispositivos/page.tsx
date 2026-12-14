import { redirect } from 'next/navigation';
import type { DispositivoStatus, DeviceRequestStatus } from '@quorum-backoffice/shared';
import {
  hasAtLeastRole,
  ListDispositivosFilter,
  ListDeviceRequestsFilter,
} from '@quorum-backoffice/shared';
import type { z } from 'zod';
import { listDeviceRequests, listDispositivos } from '@/lib/api-client';
import { getServerSession, getAuthCookieHeader } from '@/lib/server-session';
import { DispositivosPageClient } from './_components/dispositivos-page-client';
import { DeviceRequestsPageClient } from './_components/device-requests-page-client';

const VALID_STATUS: ReadonlySet<DispositivoStatus> = new Set(['active', 'revoked']);

/**
 * /dispositivos — list view (maquette v2).
 *
 * Server component: enforces auth + operator+ role and forwards the
 * session cookie to the API. We fetch up to 200 items (the API's hard
 * max) so the in-page metric cards can derive their counters from a
 * single source — the maquette keeps counters close to the data they
 * represent.
 *
 * The page client owns the full maquet rendering (header + actions +
 * metric cards + filters + table + pagination + 3 dialogs), mirroring
 * the marbetes v2 split. Filters stay inside the page client because
 * they need URL-driven sync via `useSearchParams`, which is only
 * available on client components.
 */
export default async function DispositivosPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[]>>;
}) {
  const user = await getServerSession();
  if (!user) redirect('/login');
  const sp = await searchParams;
  const solicitudes = sp.tab === 'solicitudes';
  if (solicitudes ? !hasAtLeastRole(user.role, 'auditor') : !hasAtLeastRole(user.role, 'operator'))
    redirect('/dashboard');
  const cookie = await getAuthCookieHeader();
  const pendingFilter: z.input<typeof ListDeviceRequestsFilter> = {
    status: 'pending',
    page: 1,
    page_size: 1,
  };
  const pendingCount = hasAtLeastRole(user.role, 'auditor')
    ? (await listDeviceRequests(pendingFilter, cookie)).total
    : 0;
  if (solicitudes) {
    const statuses = new Set<DeviceRequestStatus>(['pending', 'approved', 'rejected', 'expired']);
    const rawRequestStatus = typeof sp.status === 'string' ? sp.status : 'pending';
    const status = statuses.has(rawRequestStatus as DeviceRequestStatus)
      ? (rawRequestStatus as DeviceRequestStatus)
      : undefined;
    const parsedPage = Number(typeof sp.page === 'string' ? sp.page : 1);
    const page = Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;
    const pageSize = 20;
    const list = await listDeviceRequests({ status, page, page_size: pageSize }, cookie);
    return (
      <DeviceRequestsPageClient
        items={list.items}
        page={list.page}
        pageSize={list.page_size}
        total={list.total}
        status={status ?? 'all'}
        pendingCount={pendingCount}
        userRole={user.role}
      />
    );
  }

  const rawStatus = typeof sp.status === 'string' ? sp.status : '';
  const rawSearch = typeof sp.search === 'string' ? sp.search : '';
  const status: DispositivoStatus | undefined = VALID_STATUS.has(rawStatus as DispositivoStatus)
    ? (rawStatus as DispositivoStatus)
    : undefined;

  const filter: z.input<typeof ListDispositivosFilter> = {
    status,
    search: rawSearch || undefined,
    limit: 200,
    offset: 0,
  };

  const list = await listDispositivos(filter, cookie);

  return (
    <>
      <div className="inventory-page pb-0">
        <div
          className="mb-6 flex gap-2 border-b border-border"
          role="tablist"
          aria-label="Dispositivos"
        >
          <a
            className="border-b-2 border-primary-500 px-4 py-3 text-sm font-semibold text-primary-500"
            href="/dispositivos"
          >
            Inventario
          </a>
          <a className="px-4 py-3 text-sm text-text-muted" href="/dispositivos?tab=solicitudes">
            Solicitudes{pendingCount > 0 ? ` (${pendingCount})` : ''}
          </a>
        </div>
      </div>
      <DispositivosPageClient
        items={list.items}
        userRole={user.role}
        total={list.total}
        search={rawSearch}
      />
    </>
  );
}
