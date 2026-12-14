import Link from 'next/link';

interface Props {
  /** Which tab is the current route. */
  active: 'inventario' | 'solicitudes';
  /** Pending device requests, shown on the Solicitudes tab when above zero. */
  pendingCount: number;
}

/**
 * Tab bar shared by the inventory and the request queue.
 *
 * Uses `next/link` on purpose: the app is mounted under `basePath`
 * ('/backoffice'), and a raw `<a href="/dispositivos">` bypasses that prefix and
 * lands on a 404. `Link` applies the basePath for us.
 */
export function DispositivosTabs({ active, pendingCount }: Props) {
  return (
    <div className="assignment-tabs" role="tablist" aria-label="Dispositivos">
      <Link
        href="/dispositivos"
        role="tab"
        aria-selected={active === 'inventario'}
        data-testid="tab-inventario"
        className={'assignment-tab' + (active === 'inventario' ? ' is-active' : '')}
      >
        Inventario
      </Link>
      <Link
        href="/dispositivos?tab=solicitudes"
        role="tab"
        aria-selected={active === 'solicitudes'}
        data-testid="tab-solicitudes"
        className={'assignment-tab' + (active === 'solicitudes' ? ' is-active' : '')}
      >
        Solicitudes <span data-testid="tab-count-solicitudes">({pendingCount})</span>
      </Link>
    </div>
  );
}
