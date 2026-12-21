import Fastify from 'fastify';
import { registerPushNoticesAdminRoutes } from '../../src/routes/push-notices-admin';
import { noticeStatus } from '../../src/repositories/pg-push-notices-admin';

class FakePool {
  async query(sql: string, values: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number }> {
    const query = sql.replace(/\s+/g, ' ');
    if (query.startsWith('SELECT count(*)::int AS total')) return { rows: [{ total: 1 }], rowCount: 1 };
    if (query.includes('push_deliveries') && query.includes('canvas_user_id')) return { rows: [{ installation_id: 'install', canvas_user_id: 42, student_name: 'Ada Student', matricula: 'M-42', outcome: 'sent', attempts: 1, response_outcome: 'sent', attempted_at: new Date('2026-01-15T10:00:00Z'), completed_at: new Date('2026-01-15T10:00:02Z'), next_attempt_at: null }], rowCount: 1 };
    if (query.includes('push_reminder_jobs')) return { rows: [{ occurrence_id: 'occ-1', title: 'Clase', course_id: 'course-1', notice_type: 'class_reminder', version: 1, starts_at: new Date('2026-01-15T12:00:00Z'), scheduled_at: new Date('2026-01-15T11:00:00Z'), job_state: 'done', updated_at: new Date('2026-01-15T10:00:02Z'), recipients: 1, sent: 1, failed: 0, uncertain: 0, skipped: 0, pending: 0 }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  }
}

describe('push notices admin HTTP routes', () => {
  it('derives every specified notice status deterministically', () => {
    const base = { job_state: 'done', recipients: 2, sent: 0, failed: 0, uncertain: 0, skipped: 0, pending: 0 };
    expect(noticeStatus({ ...base, job_state: 'invalidated' })).toBe('cancelado');
    expect(noticeStatus({ ...base, job_state: 'pending' })).toBe('por_entregar');
    expect(noticeStatus({ ...base, job_state: 'failed' })).toBe('no_entregado');
    expect(noticeStatus({ ...base, recipients: 0 })).toBe('sin_destinatarios');
    expect(noticeStatus({ ...base, recipients: 1, sent: 1 })).toBe('entregado');
    expect(noticeStatus({ ...base, recipients: 2, sent: 1, failed: 1 })).toBe('parcial');
    expect(noticeStatus({ ...base, recipients: 2, pending: 1 })).toBe('por_entregar');
    expect(noticeStatus({ ...base, recipients: 2, failed: 2 })).toBe('no_entregado');
  });
  async function harness(role?: string) {
    const app = Fastify({ logger: false });
    app.setValidatorCompiler((() => async () => true) as never);
    app.setSerializerCompiler((() => (data: unknown) => JSON.stringify(data)) as never);
    app.decorate('pg', new FakePool() as never);
    app.decorate('config', { FCM_ENVIRONMENT: 'test' } as never);
    app.addHook('preHandler', async (request) => {
      if (role) request.session = { user: { role } } as never;
    });
    app.setErrorHandler((error, _request, reply) => reply.code((error as { httpStatus?: number }).httpStatus ?? 500).send({ code: (error as { code?: string }).code }));
    await registerPushNoticesAdminRoutes(app);
    return app;
  }

  it('guards both reads with session auditor role', async () => {
    const anonymous = await harness();
    const operator = await harness('operator');
    try {
      expect((await anonymous.inject('/api/v1/push/notices')).statusCode).toBe(401);
      expect((await operator.inject('/api/v1/push/notices')).statusCode).toBe(403);
      expect((await operator.inject('/api/v1/push/notices/occ-1/deliveries?notice_type=class_reminder&version=1')).statusCode).toBe(403);
    } finally { await anonymous.close(); await operator.close(); }
  });

  it('lists filtered paginated notices and exposes derived counts/status only', async () => {
    const app = await harness('auditor');
    try {
      const response = await app.inject('/api/v1/push/notices?status=entregado&notice_type=class_reminder&from=2026-01-01&to=2026-01-31&search=Clase&page=1&page_size=7');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ page: 1, page_size: 7, total: 1, items: [{ occurrence_id: 'occ-1', status: 'entregado', recipients: 1, sent: 1, failed: 0 }] });
      expect(response.json().generated_at).toEqual(expect.any(String));
    } finally { await app.close(); }
  });

  it('returns resolved student delivery detail and never returns credentials or PII beyond the allowed identity', async () => {
    const app = await harness('admin');
    try {
      const response = await app.inject('/api/v1/push/notices/occ-1/deliveries?notice_type=class_reminder&version=1');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject([{ installation_id: 'install', canvas_user_id: 42, student_name: 'Ada Student', matricula: 'M-42', outcome: 'sent' }]);
      expect(JSON.stringify(response.json())).not.toMatch(/fcm_token|session_id|email|bearer|cookie/i);
    } finally { await app.close(); }
  });
});
