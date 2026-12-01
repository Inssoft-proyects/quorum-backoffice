import { createHash } from 'node:crypto';
import type { AuditService } from './audit-service';
import { PgMarbeteRepo, type MarbeteRow } from '../repositories/pg-marbetes';
import { PgStudentRepo, type StudentRow } from '../repositories/pg-students';

export interface ResolvedMarbete {
  marbete: MarbeteRow;
  student: StudentRow | null;
  altaPendiente: boolean;
  created: { marbete: boolean; student: boolean };
  discrepancy: null | {
    previousStudentId: number;
    previousSisId: string | null;
    marbeteSis: string;
  };
}

type Actor = { id: number | string; email: string };
type Meta = { ip?: string | null; userAgent?: string | null };
type Marbetes = Pick<PgMarbeteRepo, 'findByCodeHash' | 'findByPublicUid' | 'insert' | 'studentOf' | 'rebind'>;
type Students = Pick<PgStudentRepo, 'findBySisId' | 'insertSisOnly'>;
type Audit = Pick<AuditService, 'write'>;

export class DeviceMarbeteResolutionService {
  private readonly marbetes: Marbetes;
  private readonly students: Students;
  private readonly audit?: Audit;

  constructor(options: { marbetes?: Marbetes; students?: Students; audit?: Audit; client?: ConstructorParameters<typeof PgMarbeteRepo>[0] }) {
    if (options.marbetes && options.students) {
      this.marbetes = options.marbetes;
      this.students = options.students;
    } else if (options.client) {
      this.marbetes = new PgMarbeteRepo(options.client);
      this.students = new PgStudentRepo(options.client);
    } else {
      throw new Error('repositories_required');
    }
    this.audit = options.audit;
  }

  async resolve(code: string, actor: Actor, meta?: Meta): Promise<ResolvedMarbete> {
    const codeHash = createHash('sha256').update(code).digest('hex');
    let marbete = await this.marbetes.findByCodeHash(codeHash);
    if (!marbete) marbete = await this.marbetes.findByPublicUid(code);
    let createdMarbete = false;
    let createdStudent = false;

    if (!marbete) {
      let student = await this.students.findBySisId(code);
      if (!student) {
        student = await this.students.insertSisOnly(code);
        createdStudent = true;
      }
      marbete = await this.marbetes.insert({
        publicUid: code,
        codeHash,
        createdBy: String(actor.id),
        assignedStudentId: student.id,
      });
      createdMarbete = true;
      return this.result(marbete, student, createdMarbete, createdStudent, null);
    }

    let student = await this.students.findBySisId(marbete.public_uid);
    if (!student) {
      student = await this.students.insertSisOnly(marbete.public_uid);
      createdStudent = true;
    }
    let discrepancy: ResolvedMarbete['discrepancy'] = null;
    if (marbete.assigned_student_id !== null) {
      const previous = await this.marbetes.studentOf(marbete.assigned_student_id);
      if (previous && previous.sis_id !== marbete.public_uid) {
        if (!student) throw new Error('student_not_found_for_marbete_sis');
        discrepancy = {
          previousStudentId: previous.id,
          previousSisId: previous.sis_id,
          marbeteSis: marbete.public_uid,
        };
        const rebound = await this.marbetes.rebind(marbete.id, student.id);
        if (rebound) marbete = rebound;
        await this.audit?.write({
          actorId: String(actor.id),
          actorEmail: actor.email,
          // The marbete wins over the Canvas record (S5/D6). The authorized
          // label for a rebind is `marbete.assign`; the discrepancy itself
          // travels in the payload under its own key, because `discrepancia_sis`
          // is not an audit_action enum value.
          action: 'marbete.assign',
          entityType: 'marbete',
          entityId: String(marbete.id),
          beforeJson: { assignedStudentId: previous.id, sisId: previous.sis_id },
          afterJson: { assignedStudentId: student.id, sisId: marbete.public_uid },
          metadata: {
            discrepancia_sis: {
              previous_sis_id: previous.sis_id,
              marbete_sis: marbete.public_uid,
              previous_student_id: previous.id,
              resolved_student_id: student.id,
            },
          },
          ip: meta?.ip ?? null,
          userAgent: meta?.userAgent ?? null,
        });
      }
    }
    return this.result(marbete, student, false, createdStudent, discrepancy);
  }

  private result(marbete: MarbeteRow, student: StudentRow | null, createdMarbete: boolean, createdStudent: boolean, discrepancy: ResolvedMarbete['discrepancy']): ResolvedMarbete {
    return {
      marbete, student, altaPendiente: student?.canvas_user_id == null,
      created: { marbete: createdMarbete, student: createdStudent }, discrepancy,
    };
  }
}
