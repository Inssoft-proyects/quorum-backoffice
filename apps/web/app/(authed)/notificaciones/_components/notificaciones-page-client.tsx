'use client';

import { useState } from 'react';
import { Bell, CalendarClock, Clock, Eye, GraduationCap, RefreshCw, Users } from 'lucide-react';
import { Field } from '@/components/ui/field';
import { getPushNoticeDeliveries, listPushNotices } from '@/lib/api-client';
import type { PushNotice, PushNoticeDelivery, PushNoticeFilter, PushNoticeStatus, PushNoticeType } from '@/lib/push-notices';
import { formatCompactDateTime, formatDateTime } from '@/lib/datetime';

const STATUS_LABEL: Record<PushNoticeStatus, string> = { por_entregar: 'Por entregar', entregado: 'Entregado', parcial: 'Parcial', no_entregado: 'No entregado', cancelado: 'Cancelado', sin_destinatarios: 'Sin destinatarios' };
const TYPE_LABEL: Record<PushNoticeType, string> = { class_reminder: 'Recordatorio de clase', class_rescheduled: 'Clase reprogramada', class_cancelled: 'Clase cancelada' };
const TYPE_LABEL_SHORT: Record<PushNoticeType, string> = { class_reminder: 'Record.', class_rescheduled: 'Reprog.', class_cancelled: 'Cancel.' };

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
    <section className="inventory-section--table notif-section">
      <div className="notif-toolbar" data-testid="notificaciones-toolbar">
        <div className="inventory-search" role="search">
          <span className="inventory-search__icon" aria-hidden />
          <input className="inventory-search__input" type="search" aria-label="Búsqueda" placeholder="Buscar aviso" value={search} onChange={(e) => setSearch(e.target.value)} />
          <span className="inventory-search__count" aria-live="polite">({total})</span>
        </div>
        <div className="custom-select"><select className="custom-select__trigger" aria-label="Estado" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">Todos</option>{Object.entries(STATUS_LABEL).map(([key,label]) => <option key={key} value={key}>{label}</option>)}</select></div>
        <div className="custom-select"><select className="custom-select__trigger" aria-label="Tipo de aviso" value={noticeType} onChange={(e) => setNoticeType(e.target.value)}><option value="">Todos</option>{Object.entries(TYPE_LABEL).map(([key,label]) => <option key={key} value={key}>{label}</option>)}</select></div>
        <Field id="notice-from" type="date" label="Desde" value={from} onChange={setFrom} />
        <Field id="notice-to" type="date" label="Hasta" value={to} onChange={setTo} />
        <button type="button" className="row-action" onClick={() => void applyFilters(1)}>Filtrar</button>
      </div>
      {items.length === 0 ? <p>No hay avisos que coincidan con el filtro.</p> : <div className="table-shell"><div className="table-scroll"><table className="data-table notif-table"><thead><tr>{['Evento','Curso','Tipo','Inicio','Programado','Estado','Entregados/Fallidos/Total','Actualizado','Detalle'].map((label) => <th key={label}>{label}</th>)}</tr></thead><tbody>{items.map((notice) => <tr key={`${notice.occurrence_id}-${notice.notice_type}-${notice.version}`}><td data-label="Evento"><strong>{notice.title}</strong><small className="notif-occurrence">{notice.occurrence_id}</small></td><td data-label="Curso"><span className="notif-meta"><GraduationCap size={12} className="notif-icon" aria-hidden /><span>{notice.course_id}</span></span></td><td data-label="Tipo"><span className="notif-meta"><Bell size={12} className="notif-icon" aria-hidden /><span className="notif-type-full">{TYPE_LABEL[notice.notice_type]}</span><span className="notif-type-short">{TYPE_LABEL_SHORT[notice.notice_type]}</span></span></td><td data-label="Inicio"><span className="notif-meta"><CalendarClock size={12} className="notif-icon" aria-hidden /><span className="notif-date-full">{formatDateTime(notice.starts_at)}</span><span className="notif-date-short">{formatCompactDateTime(notice.starts_at)}</span></span></td><td data-label="Programado"><span className="notif-meta"><Clock size={12} className="notif-icon" aria-hidden /><span className="notif-date-full">{formatDateTime(notice.scheduled_at)}</span><span className="notif-date-short">{formatCompactDateTime(notice.scheduled_at)}</span></span></td><td data-label="Estado"><span className="status-chip">{STATUS_LABEL[notice.status]}</span></td><td data-label="Entregados/Fallidos/Total"><span className="notif-meta"><Users size={12} className="notif-icon" aria-hidden /><span>{notice.sent}/{notice.failed}/{notice.recipients}</span></span></td><td data-label="Actualizado"><span className="notif-meta"><RefreshCw size={12} className="notif-icon" aria-hidden /><span className="notif-date-full">{formatDateTime(notice.updated_at)}</span><span className="notif-date-short">{formatCompactDateTime(notice.updated_at)}</span></span></td><td data-label="Detalle"><button type="button" className="row-action notif-detail" aria-label={`Ver detalle ${notice.title}`} onClick={() => void openDetails(notice)}><Eye size={16} aria-hidden /></button></td></tr>)}</tbody></table></div></div>}
      <div className="flex items-center justify-between py-4"><span>{total} avisos · Página {page}</span><div className="flex gap-2"><button className="row-action" disabled={page <= 1} onClick={() => void applyFilters(page - 1)}>Anterior</button><button className="row-action" disabled={page * pageSize >= total} onClick={() => void applyFilters(page + 1)}>Siguiente</button></div></div>
    </section>
    {selected ? <div role="dialog" aria-modal="true" aria-labelledby="notice-detail-title" className="fixed inset-0 z-50 overflow-auto bg-black/40 p-4"><section className="mx-auto max-w-3xl rounded-lg bg-card p-6"><h2 id="notice-detail-title">Entregas · {selected.title}</h2>{loading ? <p>Cargando entregas…</p> : deliveries.length === 0 ? <p>Sin entregas registradas.</p> : <table className="data-table"><thead><tr><th>Estudiante</th><th>Matrícula</th><th>Resultado</th><th>Intentos</th><th>Intentado</th><th>Completado</th><th>Próximo intento</th></tr></thead><tbody>{deliveries.map((delivery) => <tr key={delivery.installation_id}><td>{delivery.student_name ?? '—'}</td><td>{delivery.matricula ?? '—'}</td><td>{delivery.outcome}</td><td>{delivery.attempts}</td><td>{formatDateTime(delivery.attempted_at)}</td><td>{formatDateTime(delivery.completed_at)}</td><td>{formatDateTime(delivery.next_attempt_at)}</td></tr>)}</tbody></table>}<button type="button" className="row-action mt-4" onClick={() => setSelected(null)}>Cerrar</button></section></div> : null}
  </main>;
}
