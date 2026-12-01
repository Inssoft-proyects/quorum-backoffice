import { createHash } from 'node:crypto';
import { DeviceMarbeteResolutionService } from '../../src/services/device-enrollment-marbete';
import type { MarbeteRow } from '../../src/repositories/pg-marbetes';
import type { StudentRow } from '../../src/repositories/pg-students';

const marbete = (overrides: Partial<MarbeteRow> = {}): MarbeteRow => ({
  id: 1, public_uid: '123456', status: 'active', assigned_student_id: 7,
  assigned_at: null, created_at: new Date(), created_by: 'admin', deleted_at: null,
  deletion_reason: null, ...overrides,
});
const student = (overrides: Partial<StudentRow> = {}): StudentRow => ({
  id: 7, canvas_user_id: null, sis_id: '123456', full_name: null, email: null,
  last_synced_at: new Date(), is_active: true, ...overrides,
});

function fixture(options: { byHash?: MarbeteRow | null; byUid?: MarbeteRow | null; bySis?: StudentRow | null; assigned?: StudentRow | null } = {}) {
  const events: unknown[] = [];
  let savedMarbete: MarbeteRow | null = null;
  let savedStudent: StudentRow | null = null;
  const students = {
    findBySisId: jest.fn(async (sis: string) => sis === '123456' ? (options.bySis ?? savedStudent) : null),
    insertSisOnly: jest.fn(async (sis: string) => savedStudent = student({ id: 9, sis_id: sis })),
  };
  const marbetes = {
    findByCodeHash: jest.fn(async (_hash: string) => options.byHash ?? null),
    findByPublicUid: jest.fn(async (_uid: string) => options.byUid ?? null),
    insert: jest.fn(async (args: { publicUid: string; codeHash: string; createdBy: string; assignedStudentId: number | null }) => savedMarbete = marbete({ public_uid: args.publicUid, assigned_student_id: args.assignedStudentId })),
    studentOf: jest.fn(async (id: number) => id === 7 ? (options.assigned ?? student()) : null),
    rebind: jest.fn(async (id: number, studentId: number) => savedMarbete = marbete({ ...(options.byHash ?? options.byUid ?? savedMarbete ?? {}), id, assigned_student_id: studentId })),
  };
  const service = new DeviceMarbeteResolutionService({ marbetes, students, audit: { write: async (input: unknown) => { events.push(input); } } });
  return { service, marbetes, students, events };
}

const actor = { id: 4, email: 'admin@example.test' };

describe('DeviceMarbeteResolutionService', () => {
  it('resolves secret-layer code hash first and does not leak the secret to returned data or audit', async () => {
    const secret = 'secret-lenticular-value';
    const row = marbete({ public_uid: '123456' });
    const f = fixture({ byHash: row, assigned: student({ canvas_user_id: 42 }) });
    const result = await f.service.resolve(secret, actor, { ip: '127.0.0.1', userAgent: 'test' });
    expect(f.marbetes.findByCodeHash).toHaveBeenCalledWith(createHash('sha256').update(secret).digest('hex'));
    expect(result.marbete).toEqual(row);
    expect(JSON.stringify({ result, audit: f.events })).not.toContain(secret);
  });

  it('resolves the printed public uid and SIS student', async () => {
    const row = marbete({ assigned_student_id: null });
    const f = fixture({ byUid: row, bySis: student({ id: 9, canvas_user_id: 99 }) });
    const result = await f.service.resolve('123456', actor);
    expect(result.student?.id).toBe(9);
    expect(result.altaPendiente).toBe(false);
  });

  it('creates both layers for an unknown SIS without a Canvas id', async () => {
    const f = fixture();
    const result = await f.service.resolve('123456', actor);
    expect(f.marbetes.insert).toHaveBeenCalledWith(expect.objectContaining({ publicUid: '123456', assignedStudentId: 9 }));
    expect(f.students.insertSisOnly).toHaveBeenCalledWith('123456');
    expect(result.created).toEqual({ marbete: true, student: true });
    expect(result.altaPendiente).toBe(true);
  });

  it('rebinds to the printed SIS student and reports the prior SIS discrepancy', async () => {
    const row = marbete({ assigned_student_id: 7 });
    const f = fixture({ byUid: row, bySis: student({ id: 9, sis_id: '123456' }), assigned: student({ id: 7, sis_id: '999999' }) });
    const result = await f.service.resolve('123456', actor);
    expect(f.marbetes.rebind).toHaveBeenCalledWith(1, 9);
    expect(result.discrepancy).toEqual({ previousStudentId: 7, previousSisId: '999999', marbeteSis: '123456' });
    expect(f.events).toHaveLength(1);
  });

  it('records the discrepancy under an audit label the enum actually accepts', async () => {
    // `discrepancia_sis` is NOT an audit_action value: writing it would fail the
    // INSERT with a 500 on the delivery path. The rebind is a marbete
    // assignment, so the label is `marbete.assign` and the discrepancy travels
    // in the payload.
    const f = fixture({
      byUid: marbete({ public_uid: '123456', assigned_student_id: 7 }),
      assigned: student({ id: 7, sis_id: '999999', canvas_user_id: 42 }),
      bySis: student({ id: 9, sis_id: '123456', canvas_user_id: null }),
    });

    await f.service.resolve('123456', actor);

    const audit = f.events[0] as { action: string; metadata?: Record<string, unknown> };
    expect(audit.action).toBe('marbete.assign');
    expect(audit.metadata?.['discrepancia_sis']).toEqual({
      previous_sis_id: '999999',
      marbete_sis: '123456',
      previous_student_id: 7,
      resolved_student_id: 9,
    });
  });
});
