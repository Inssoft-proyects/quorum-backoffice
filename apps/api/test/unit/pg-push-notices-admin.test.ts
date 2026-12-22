import { PgPushNoticesAdminRepo } from '../../src/repositories/pg-push-notices-admin';

type Captured = { sql: string; params: unknown[] };

function repoWithCapture(rows: unknown[] = []) {
  const captured: Captured[] = [];
  const db = {
    query: async (sql: string, params: unknown[]) => {
      captured.push({ sql, params });
      return { rows };
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { repo: new PgPushNoticesAdminRepo(db as any), captured };
}

const row = {
  occurrence_id: 'occ-1', title: 'Recordatorio', course_id: 'c-1', notice_type: 'class_reminder',
  version: 1, starts_at: new Date(), scheduled_at: new Date(), job_state: 'done',
  recipients: 2, sent: 2, failed: 0, uncertain: 0, skipped: 0, pending: 0, updated_at: new Date(),
};

describe('PgPushNoticesAdminRepo.list', () => {
  it('builds valid SQL when no filters are present', async () => {
    const { repo, captured } = repoWithCapture([row]);
    const result = await repo.list({ page: 1, page_size: 20, environment: 'prod' });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.sql).not.toMatch(/WHERE\s+ORDER/i);
    expect(captured[0]!.sql).toMatch(/ORDER BY j\.scheduled_at DESC/);
    expect(result.total).toBe(1);
    expect(result.rows).toHaveLength(1);
  });

  it('keeps the WHERE clause when filters are present', async () => {
    const { repo, captured } = repoWithCapture([row]);
    await repo.list({ page: 1, page_size: 20, environment: 'prod', notice_type: 'class_reminder', status: 'entregado' });
    expect(captured[0]!.sql).toMatch(/WHERE j\.notice_type = \$2/);
    expect(captured[0]!.params).toEqual(['prod', 'class_reminder']);
  });
});
