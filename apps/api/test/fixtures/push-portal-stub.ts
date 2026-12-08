import type { FastifyInstance } from 'fastify';

const occurrenceRows = [
  { occurrence_id: 'restricted', course_id: 'c-10', source: 'event', source_id: 'restricted', starts_at: '2026-01-01T00:00:00.000Z', ends_at: null, all_day: false, status: 'confirmed', version: 1, context_code: 'section_21', section_id: '21', group_id: null, updated_at: '2026-01-01T00:00:00.000Z' },
  { occurrence_id: 'unresolved', course_id: 'c-10', source: 'event', source_id: 'unresolved', starts_at: '2026-01-01T00:00:00.000Z', ends_at: null, all_day: false, status: 'confirmed', version: 1, context_code: 'section_99', section_id: null, group_id: null, updated_at: '2026-01-01T00:00:00.000Z' },
];

export function registerPushPortalStub(app: FastifyInstance, serviceToken: string, occurrenceStatus = 200): void {
  app.get('/api/v1/push/occurrences', async (request, reply) => {
    if (request.headers.authorization !== `Bearer ${serviceToken}`) return reply.code(401).send({ error: 'unauthorized' });
    if (occurrenceStatus !== 200) return reply.code(occurrenceStatus).send({ error: 'portal_error' });
    const query = request.query as { cursor?: string };
    const items = query.cursor ? occurrenceRows.filter((item) => item.occurrence_id > query.cursor!) : occurrenceRows;
    return { items, total: occurrenceRows.length, next_cursor: null, generated_at: '2026-01-01T00:00:00.000Z' };
  });
  app.get('/api/v1/push/audiences', async (request, reply) => {
    if (request.headers.authorization !== `Bearer ${serviceToken}`) return reply.code(401).send({ error: 'unauthorized' });
    const query = request.query as { course_id?: string; occurrence_id?: string };
    if (query.course_id !== 'c-10') return reply.code(404).send({ error: 'not_found' });
    const occurrenceId = query.occurrence_id ?? null;
    if (occurrenceId === 'unresolved') return {
      course_id: 'c-10', occurrence_id: occurrenceId, restriction: 'unresolved', unresolved_restriction: true, eligible: [], generated_at: '2026-01-01T00:00:00.000Z',
    };
    if (occurrenceId === 'restricted') return {
      course_id: 'c-10', occurrence_id: occurrenceId, restriction: 'section', unresolved_restriction: false, eligible: [], generated_at: '2026-01-01T00:00:00.000Z',
    };
    return {
      course_id: 'c-10', occurrence_id: occurrenceId, restriction: 'course', unresolved_restriction: false,
      eligible: [{ canvas_user_id: 101, enrollment_state: 'active', section_ids: ['20'], group_ids: [] }], generated_at: '2026-01-01T00:00:00.000Z',
    };
  });
}
