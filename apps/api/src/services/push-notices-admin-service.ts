import { PgPushNoticesAdminRepo, noticeStatus, type NoticeFilter } from '../repositories/pg-push-notices-admin';

export class PushNoticesAdminService {
  constructor(private readonly repo: PgPushNoticesAdminRepo, private readonly environment: string, private readonly now: () => Date = () => new Date()) {}
  async list(filter: Omit<NoticeFilter, 'environment'>) {
    const result = await this.repo.list({ ...filter, environment: this.environment });
    return { items: result.rows.map((row) => ({ ...row, starts_at: row.starts_at.toISOString(), scheduled_at: row.scheduled_at.toISOString(), updated_at: row.updated_at.toISOString(), status: noticeStatus(row) })), page: filter.page, page_size: filter.page_size, total: result.total, generated_at: this.now().toISOString() };
  }
  deliveries(occurrenceId: string, noticeType: string, version: number) { return this.repo.deliveries(occurrenceId, noticeType, version, this.environment); }
}
