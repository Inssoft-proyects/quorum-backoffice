'use client';

import { useState } from 'react';
import { getPushNoticeDeliveries, listPushNotices } from '@/lib/api-client';
import type { PushNotice, PushNoticeDelivery, PushNoticeFilter, PushNoticeStatus, PushNoticeType } from '@/lib/push-notices';
import { formatDateTime } from '@/lib/datetime';

const STATUS_LABEL: Record<PushNoticeStatus, string> = { por_entregar: 'Por entregar', entregado: 'Entregado', parcial: 'Parcial', no_entregado: 'No entregado', cancelado: 'Cancelado', sin_destinatarios: 'Sin destinatarios' };
const TYPE_LABEL: Record<PushNoticeType, string> = { class_reminder: 'Recordatorio de clase', class_rescheduled: 'Clase reprogramada', class_cancelled: 'Clase cancelada' };

export function NotificacionesPageClient({ initialItems, initialTotal, initialPage = 1, initialPageSize = 20 }: { initialItems: PushNotice[]; initialTotal: number; initialPage?: number; initialPageSize?: number }) {
  const [items, setItems] = useState(initialItems);
  const [total, setTotal] = useState(initialTotal);
  const [page, setPage] = useState(initialPage);
  const [pageSize] = useState(initialPageSize);
  const [status, setStatus] = useState('');
  const [noticeType, setNoticeType] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<PushNotice | null>(null);
  const [deliveries, setDeliveries] = useState<PushNoticeDelivery[]>([]);
  const [loading, setLoading] = useState(false);
  async function applyFilters(nextPage = 1) {
    const filter: PushNoticeFilter = { page: nextPage, page_size: pageSize, ...(status ? { status: status as PushNoticeStatus } : {}), ...(noticeType ? { notice_type: noticeType as PushNoticeType } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(search ? { search } : {}) };
    const response = await listPushNotices(filter);
    setItems(response.items); setTotal(response.total); setPage(response.page);
  }
  async function openDetails(notice: PushNotice) {
    setSelected(notice); setLoading(true);
    try { setDeliveries(await getPushNoticeDeliveries(notice.occurrence_id, notice.notice_type, notice.version)); }
    finally { setLoading(false); }
  }
  return <main className="inventory-page">
    <header className="inventory-header"><div className="inventory-header__content"><h1>Notificaciones</h1><p>Estado y entregas de avisos push programados.</p></div></header>
    <section className="inventory-section--table">
      <div className="flex flex-wrap items-end gap-3 py-4">
        <label className="grid gap-1 text-sm">Estado<select aria-label="Estado" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">Todos</option>{Object.entries(STATUS_LABEL).map(([key,label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label className="grid gap-1 text-sm">Tipo de aviso<select aria-label="Tipo de aviso" value={noticeType} onChange={(e) => setNoticeType(e.target.value)}><option value="">Todos</option>{Object.entries(TYPE_LABEL).map(([key,label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label className="grid gap-1 text-sm">Desde<input aria-label="Desde" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="grid gap-1 text-sm">Hasta<input aria-label="Hasta" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <label className="grid gap-1 text-sm">Búsqueda<input aria-label="Búsqueda" value={search} onChange={(e) => setSearch(e.target.value)} /></label>
        <button type="button" className="row-action" onClick={() => void applyFilters(1)}>Filtrar</button>
      </div>
      {items.length === 0 ? <p>No hay avisos que coincidan con el filtro.</p> : <div className="table-shell"><div className="table-scroll"><table className="data-table"><thead><tr>{['Evento','Curso','Tipo','Inicio','Programado','Estado','Entregados/Fallidos/Total','Actualizado','Detalle'].map((label) => <th key={label}>{label}</th>)}</tr></thead><tbody>{items.map((notice) => <tr key={`${notice.occurrence_id}-${notice.notice_type}-${notice.version}`}><td>{notice.title}<small className="block">{notice.occurrence_id}</small></td><td>{notice.course_id}</td><td>{TYPE_LABEL[notice.notice_type]}</td><td>{formatDateTime(notice.starts_at)}</td><td>{formatDateTime(notice.scheduled_at)}</td><td><span className="status-chip">{STATUS_LABEL[notice.status]}</span></td><td>{notice.sent}/{notice.failed}/{notice.recipients}</td><td>{formatDateTime(notice.updated_at)}</td><td><button type="button" className="row-action" aria-label={`Ver detalle ${notice.title}`} onClick={() => void openDetails(notice)}>Ver detalle</button></td></tr>)}</tbody></table></div></div>}
      <div className="flex items-center justify-between py-4"><span>{total} avisos · Página {page}</span><div className="flex gap-2"><button className="row-action" disabled={page <= 1} onClick={() => void applyFilters(page - 1)}>Anterior</button><button className="row-action" disabled={page * pageSize >= total} onClick={() => void applyFilters(page + 1)}>Siguiente</button></div></div>
    </section>
    {selected ? <div role="dialog" aria-modal="true" aria-labelledby="notice-detail-title" className="fixed inset-0 z-50 overflow-auto bg-black/40 p-4"><section className="mx-auto max-w-3xl rounded-lg bg-card p-6"><h2 id="notice-detail-title">Entregas · {selected.title}</h2>{loading ? <p>Cargando entregas…</p> : deliveries.length === 0 ? <p>Sin entregas registradas.</p> : <table className="data-table"><thead><tr><th>Estudiante</th><th>Matrícula</th><th>Resultado</th><th>Intentos</th><th>Intentado</th><th>Completado</th><th>Próximo intento</th></tr></thead><tbody>{deliveries.map((delivery) => <tr key={delivery.installation_id}><td>{delivery.student_name ?? '—'}</td><td>{delivery.matricula ?? '—'}</td><td>{delivery.outcome}</td><td>{delivery.attempts}</td><td>{formatDateTime(delivery.attempted_at)}</td><td>{formatDateTime(delivery.completed_at)}</td><td>{formatDateTime(delivery.next_attempt_at)}</td></tr>)}</tbody></table>}<button type="button" className="row-action mt-4" onClick={() => setSelected(null)}>Cerrar</button></section></div> : null}
  </main>;
}
