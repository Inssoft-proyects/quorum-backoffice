'use client';

import { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import type {
  DeviceRequestAdminItem,
  DeviceRequestStatus,
  UserRole,
} from '@quorum-backoffice/shared';
import { REJECT_REASON_TEXT, hasCapability } from '@quorum-backoffice/shared';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { DeviceRequestDecisionDialog } from './device-request-decision-dialog';

interface Props {
  items: DeviceRequestAdminItem[];
  page: number;
  pageSize: number;
  total: number;
  status: DeviceRequestStatus | 'all';
  pendingCount: number;
  userRole: UserRole;
}
const STATUS_OPTIONS = [
  { value: 'pending', label: 'Pendientes' },
  { value: 'approved', label: 'Aprobadas' },
  { value: 'rejected', label: 'Rechazadas' },
  { value: 'expired', label: 'Expiradas' },
  { value: 'all', label: 'Todas' },
];
const STATUS_TEXT: Record<DeviceRequestStatus, string> = {
  pending: 'Pendiente',
  approved: 'Aprobada',
  rejected: 'Rechazada',
  expired: 'Expirada',
};

export function DeviceRequestsPageClient({
  items,
  page,
  pageSize,
  total,
  status,
  pendingCount,
  userRole,
}: Props) {
  const router = useRouter();
  const params = useSearchParams();
  const [decision, setDecision] = useState<{
    item: DeviceRequestAdminItem;
    kind: 'approve' | 'reject';
  } | null>(null);
  const canDecide = hasCapability(userRole, 'dispositivo.solicitud.decidir');
  function update(key: string, value: string) {
    const next = new URLSearchParams(params.toString());
    next.set('tab', 'solicitudes');
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    router.push(`/dispositivos?${next.toString()}`);
  }
  return (
    <div className="inventory-page">
      <div
        className="assignment-tabs mb-6 flex gap-2 border-b border-border"
        role="tablist"
        aria-label="Dispositivos"
      >
        <a className="assignment-tab px-4 py-3 text-sm text-text-muted" href="/dispositivos">
          Inventario
        </a>
        <a
          className="assignment-tab is-active border-b-2 border-primary-500 px-4 py-3 text-sm font-semibold text-primary-500"
          href="/dispositivos?tab=solicitudes"
        >
          Solicitudes{pendingCount > 0 ? ` (${pendingCount})` : ''}
        </a>
      </div>
      <header className="inventory-header">
        <div className="inventory-header__content">
          <h1>Solicitudes de dispositivos</h1>
          <p>Revisa y decide las solicitudes enviadas desde la aplicación.</p>
        </div>
      </header>
      <section className="inventory-section--table">
        <div className="mb-4 flex items-center gap-3">
          <label htmlFor="request-status">Estado</label>
          <Select
            id="request-status"
            aria-label="Filtrar por estado"
            options={STATUS_OPTIONS}
            value={status}
            onChange={(e) => update('status', e.target.value)}
          />
        </div>
        <div className="table-shell">
          <div className="table-scroll">
          <table className="data-table inventory-table w-full">
            <thead>
              <tr>
                {[
                  'Alumno',
                  'Marbete',
                  'Serial',
                  'Marca/Modelo',
                  'Estado',
                  'Solicitado',
                  'Expira',
                  'Acciones',
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.request_id}>
                  <td>
                    {item.student?.name ?? '—'}
                    <br />
                    <span className="text-text-muted">{item.student?.matricula ?? '—'}</span>
                  </td>
                  <td>{item.marbete_public_uid ?? '—'}</td>
                  <td>{item.device.serial_number}</td>
                  <td>
                    {[item.device.brand, item.device.model].filter(Boolean).join(' / ') || '—'}
                  </td>
                  <td>
                    {STATUS_TEXT[item.status]}
                    {item.status === 'rejected' ? (
                      <div className="text-sm text-text-muted">
                        {REJECT_REASON_TEXT[
                          item.reject_reason as keyof typeof REJECT_REASON_TEXT
                        ] ?? item.reject_reason}
                        {item.reject_comment ? ` ${item.reject_comment}` : ''}
                      </div>
                    ) : null}
                    {item.decided_at ? (
                      <div className="text-sm text-text-muted">
                        {new Date(item.decided_at).toLocaleString('es')} · {item.decided_by ?? '—'}
                      </div>
                    ) : null}
                  </td>
                  <td>{new Date(item.requested_at).toLocaleString('es')}</td>
                  <td>{item.expires_at ? new Date(item.expires_at).toLocaleString('es') : '—'}</td>
                  <td>
                    {item.status === 'pending' && canDecide ? (
                      <div className="flex gap-2">
                        <Button onClick={() => setDecision({ item, kind: 'approve' })}>
                          Aprobar
                        </Button>
                        <Button
                          variant="outline"
                          onClick={() => setDecision({ item, kind: 'reject' })}
                        >
                          Rechazar
                        </Button>
                      </div>
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
        <div className="mt-4 flex items-center justify-between">
          <span>
            Mostrando {total ? (page - 1) * pageSize + 1 : 0}–{Math.min(page * pageSize, total)} de{' '}
            {total}
          </span>
          <div className="flex gap-2">
            <Button
              variant="outline"
              disabled={page <= 1}
              onClick={() => update('page', String(page - 1))}
            >
              Anterior
            </Button>
            <span className="py-2">
              Página {page} de {Math.max(1, Math.ceil(total / pageSize))}
            </span>
            <Button
              variant="outline"
              disabled={page * pageSize >= total}
              onClick={() => update('page', String(page + 1))}
            >
              Siguiente
            </Button>
          </div>
        </div>
      </section>
      <DeviceRequestDecisionDialog
        decision={decision}
        onClose={() => setDecision(null)}
        onSuccess={() => {
          setDecision(null);
          router.refresh();
        }}
      />
    </div>
  );
}
