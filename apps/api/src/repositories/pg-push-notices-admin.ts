import type pg from 'pg';

export type NoticeStatus = 'cancelado' | 'por_entregar' | 'no_entregado' | 'entregado' | 'parcial' | 'sin_destinatarios';
export interface NoticeRow { occurrence_id: string; title: string; course_id: string; notice_type: string; version: number; starts_at: Date; scheduled_at: Date; job_state: string; recipients: number; sent: number; failed: number; uncertain: number; skipped: number; pending: number; updated_at: Date }
export interface DeliveryRow { installation_id: string; canvas_user_id: number | null; student_name: string | null; matricula: string | null; outcome: string; attempts: number; response_outcome: string | null; attempted_at: Date | null; completed_at: Date | null; next_attempt_at: Date | null }
export interface NoticeFilter { status?: string; notice_type?: string; from?: string; to?: string; search?: string; page: number; page_size: number; environment: string }

export function noticeStatus(row: Pick<NoticeRow, 'job_state'|'recipients'|'sent'|'failed'|'uncertain'|'skipped'|'pending'>): NoticeStatus {
  if (row.job_state === 'invalidated') return 'cancelado';
  if (row.job_state === 'pending') return 'por_entregar';
  if (row.job_state === 'failed') return 'no_entregado';
  if (row.pending > 0) return 'por_entregar';
  if (row.recipients === 0) return 'sin_destinatarios';
  if (row.sent === row.recipients) return 'entregado';
  if (row.sent > 0) return 'parcial';
  return 'no_entregado';
}

export class PgPushNoticesAdminRepo {
  constructor(private readonly db: pg.Pool) {}
  async list(filter: NoticeFilter): Promise<{ rows: NoticeRow[]; total: number }> {
    const params: unknown[] = [filter.environment];
    const where: string[] = [];
    const add = (sql: (n: number) => string, value: unknown) => { params.push(value); where.push(sql(params.length)); };
    if (filter.notice_type) add((n) => `j.notice_type = $${n}`, filter.notice_type);
    if (filter.from) add((n) => `j.scheduled_at >= $${n}::date`, filter.from);
    if (filter.to) add((n) => `j.scheduled_at < ($${n}::date + interval '1 day')`, filter.to);
    if (filter.search) add((n) => `(o.title ILIKE $${n} OR o.occurrence_id::text ILIKE $${n})`, `%${filter.search}%`);
    const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
    const base = `FROM push_reminder_jobs j JOIN push_occurrences o USING (occurrence_id) LEFT JOIN LATERAL (SELECT count(*)::int AS recipients, count(*) FILTER (WHERE d.outcome='sent')::int AS sent, count(*) FILTER (WHERE d.outcome NOT IN ('sent','sending','uncertain','expired','stale'))::int AS failed, count(*) FILTER (WHERE d.outcome='uncertain')::int AS uncertain, count(*) FILTER (WHERE d.outcome IN ('expired','stale'))::int AS skipped, count(*) FILTER (WHERE d.outcome='sending')::int AS pending FROM push_deliveries d WHERE d.environment=$1 AND d.occurrence_id=j.occurrence_id AND d.notice_type=j.notice_type AND d.version=j.version) x ON true${whereSql}`;
    const rowsResult = await this.db.query<NoticeRow>(`SELECT j.occurrence_id, o.title, o.course_id, j.notice_type, j.version, o.starts_at, j.scheduled_at, j.state AS job_state, x.recipients, x.sent, x.failed, x.uncertain, x.skipped, x.pending, j.updated_at ${base} ORDER BY j.scheduled_at DESC`, params);
    const matching = rowsResult.rows.filter((row) => !filter.status || noticeStatus(row) === filter.status);
    const offset = (filter.page - 1) * filter.page_size;
    return { rows: matching.slice(offset, offset + filter.page_size), total: matching.length };
  }
  async deliveries(occurrenceId: string, noticeType: string, version: number, environment: string): Promise<DeliveryRow[]> {
    const result = await this.db.query<DeliveryRow>(`SELECT d.installation_id, p.canvas_user_id::int AS canvas_user_id, s.full_name AS student_name, s.sis_id AS matricula, d.outcome, d.attempts, d.response_outcome, d.attempted_at, d.completed_at, d.next_attempt_at FROM push_deliveries d LEFT JOIN push_installations p ON p.installation_id=d.installation_id AND p.environment=d.environment LEFT JOIN students_cache s ON s.canvas_user_id=p.canvas_user_id WHERE d.environment=$1 AND d.occurrence_id=$2 AND d.notice_type=$3 AND d.version=$4 ORDER BY d.attempted_at DESC NULLS LAST`, [environment, occurrenceId, noticeType, version]);
    return result.rows;
  }
}
