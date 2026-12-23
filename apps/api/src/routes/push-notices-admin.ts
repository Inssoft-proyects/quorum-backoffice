import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole } from '../plugins/rbac';
import { AppError } from '../lib/errors';
import { AppErrorEnvelope } from '../plugins/swagger';
import { PgPushNoticesAdminRepo } from '../repositories/pg-push-notices-admin';
import { PushNoticesAdminService } from '../services/push-notices-admin-service';

const Query = z.object({ status: z.enum(['cancelado','por_entregar','no_entregado','entregado','parcial','sin_destinatarios']).optional(), notice_type: z.enum(['class_created','class_reminder','class_rescheduled','class_cancelled','class_deleted']).optional(), from: z.string().date().optional(), to: z.string().date().optional(), search: z.string().trim().max(200).optional(), page: z.coerce.number().int().positive().default(1), page_size: z.coerce.number().int().positive().max(100).default(20) });
const DeliveriesQuery = z.object({ notice_type: z.enum(['class_created','class_reminder','class_rescheduled','class_cancelled','class_deleted']), version: z.coerce.number().int().positive() });
const ItemSchema = z.object({ occurrence_id:z.string(),title:z.string(),course_id:z.string(),notice_type:z.string(),version:z.number(),starts_at:z.string(),scheduled_at:z.string(),job_state:z.enum(['pending','done','failed','invalidated']),status:z.string(),recipients:z.number(),sent:z.number(),failed:z.number(),uncertain:z.number(),skipped:z.number(),pending:z.number(),updated_at:z.string() });
const ListSchema = z.object({items:z.array(ItemSchema),page:z.number(),page_size:z.number(),total:z.number(),generated_at:z.string()});
const DeliverySchema = z.object({installation_id:z.string(),canvas_user_id:z.number().nullable(),student_name:z.string().nullable(),matricula:z.string().nullable(),outcome:z.string(),attempts:z.number(),response_outcome:z.string().nullable(),attempted_at:z.string().nullable(),completed_at:z.string().nullable(),next_attempt_at:z.string().nullable()});
const ErrorResponses = { 400: AppErrorEnvelope, 401: AppErrorEnvelope, 403: AppErrorEnvelope };

export async function registerPushNoticesAdminRoutes(app: FastifyInstance): Promise<void> {
  const service = new PushNoticesAdminService(new PgPushNoticesAdminRepo(app.pg as unknown as import('pg').Pool), app.config.FCM_ENVIRONMENT ?? '');
  app.get('/api/v1/push/notices', { preHandler: requireRole('auditor'), schema: { tags:['push'], summary:'Lista el estado de avisos push programados', querystring: Query, response: { 200: ListSchema, ...ErrorResponses } } }, async (request) => {
    const parsed = Query.safeParse(request.query);
    if (!parsed.success) throw new AppError('validation_error','Los filtros de avisos push no son válidos.',400,{details:parsed.error.issues});
    const { from, to, ...filter } = parsed.data;
    if (from && to && from > to) throw new AppError('validation_error','El rango de fechas no es válido.',400);
    return service.list({ ...filter, ...(from ? { from } : {}), ...(to ? { to } : {}) });
  });
  app.get<{ Params: { occurrence_id: string } }>('/api/v1/push/notices/:occurrence_id/deliveries', { preHandler: requireRole('auditor'), schema: { tags:['push'], summary:'Consulta entregas por destinatario de un aviso push', params: z.object({ occurrence_id:z.string().min(1) }), querystring: DeliveriesQuery, response: { 200:z.array(DeliverySchema), ...ErrorResponses } } }, async (request) => {
    const params = z.object({ occurrence_id:z.string().min(1) }).parse(request.params);
    const query = DeliveriesQuery.safeParse(request.query);
    if (!query.success) throw new AppError('validation_error','Los filtros de entregas push no son válidos.',400,{details:query.error.issues});
    const rows = await service.deliveries(params.occurrence_id, query.data.notice_type, query.data.version);
    return rows.map((row) => ({ ...row, attempted_at: row.attempted_at?.toISOString() ?? null, completed_at: row.completed_at?.toISOString() ?? null, next_attempt_at: row.next_attempt_at?.toISOString() ?? null }));
  });
}
