import { createHash } from 'node:crypto';
import { AuditService } from './audit-service';
import { PgMarbeteRepo, type MarbeteRow } from '../repositories/pg-marbetes';
import { PgDeviceEnrollmentRepo } from '../repositories/pg-device-enrollments';
import { PgDispositivoRepo } from '../repositories/pg-dispositivos';
import { PgStudentRepo, type StudentRow } from '../repositories/pg-students';
import {
  DeviceRevokedPushService,
  type DeviceRevokedPushLike,
} from './device-revoked-push-service';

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
type DeviceAssignments = {
  findCurrentAssignmentByMarbete?(marbeteId: number): Promise<{ id: number; dispositivo_id: number; marbete_id: number } | null>;
  returnAssignment?(args: {
    assignmentId: number;
    devueltoPor: string;
    motivo: string;
  }): Promise<{ id: number; dispositivo_id: number; marbete_id: number } | null>;
};
type Dispositivos = {
  findById?(id: number): Promise<{ id: number; status: string } | null>;
  softRevoke?(id: number, reason: string): Promise<{ id: number; status: string } | null>;
  toResponse?(row: unknown): unknown;
};
type TxRunner = <T>(fn: (client: import('pg').PoolClient) => Promise<T>) => Promise<T>;
type RebindResources = {
  marbetes: Pick<PgMarbeteRepo, 'rebind'>;
  deviceAssignments?: DeviceAssignments;
  dispositivos?: Dispositivos;
  audit?: Audit;
};

export class DeviceMarbeteResolutionService {
  private readonly marbetes: Marbetes;
  private readonly students: Students;
  private readonly audit?: Audit;
  private readonly deviceAssignments?: DeviceAssignments;
  private readonly dispositivos?: Dispositivos;
  private readonly client?: ConstructorParameters<typeof PgMarbeteRepo>[0];
  private readonly transaction?: TxRunner;
  private readonly injectedRepos: boolean;
  private readonly deviceRevokedPush: DeviceRevokedPushLike | null;

  constructor(options: {
    marbetes?: Marbetes;
    students?: Students;
    audit?: Audit;
    deviceAssignments?: DeviceAssignments;
    dispositivos?: Dispositivos;
    client?: ConstructorParameters<typeof PgMarbeteRepo>[0];
    transaction?: TxRunner;
    deviceRevokedPush?: DeviceRevokedPushLike | null;
  }) {
    if (options.marbetes && options.students) {
      this.marbetes = options.marbetes;
      this.students = options.students;
      this.injectedRepos = true;
    } else if (options.client) {
      this.marbetes = new PgMarbeteRepo(options.client);
      this.students = new PgStudentRepo(options.client);
      this.injectedRepos = false;
    } else {
      throw new Error('repositories_required');
    }
    this.client = options.client;
    const clientTx = options.client
      ? (options.client as unknown as { tx?: TxRunner }).tx
      : undefined;
    this.transaction =
      options.transaction ?? (typeof clientTx === 'function' ? clientTx.bind(options.client) : undefined);
    this.audit = options.audit ?? (options.client ? new AuditService(options.client) : undefined);
    this.deviceAssignments =
      options.deviceAssignments ??
      (options.client ? new PgDeviceEnrollmentRepo(options.client) : undefined);
    this.dispositivos =
      options.dispositivos ??
      (options.client ? new PgDispositivoRepo(options.client) : undefined);
    this.deviceRevokedPush =
      options.deviceRevokedPush === undefined
        ? options.client
          ? new DeviceRevokedPushService({ db: options.client })
          : null
        : options.deviceRevokedPush;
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
        const marbeteAtRebind = marbete;
        const rebindResult = this.transaction
          ? await this.transaction(async (txClient) =>
              this.performRebind(
                this.injectedRepos || !this.client
                  ? {
                      marbetes: this.marbetes,
                      deviceAssignments: this.deviceAssignments,
                      dispositivos: this.dispositivos,
                      audit: this.audit,
                    }
                  : {
                      marbetes: new PgMarbeteRepo(txClient),
                      deviceAssignments: new PgDeviceEnrollmentRepo(txClient),
                      dispositivos: new PgDispositivoRepo(txClient),
                      audit: new AuditService(txClient),
                    },
                marbeteAtRebind,
                student,
                previous,
                actor,
                meta,
              ),
            )
          : await this.performRebind(
              {
                marbetes: this.marbetes,
                deviceAssignments: this.deviceAssignments,
                dispositivos: this.dispositivos,
                audit: this.audit,
              },
              marbeteAtRebind,
              student,
              previous,
              actor,
              meta,
            );
        if (rebindResult.rebound) marbete = rebindResult.rebound;
        if (rebindResult.revokedDeviceIds.length > 0) {
          await this.deviceRevokedPush?.notify(rebindResult.revokedDeviceIds);
        }
      }
    }
    return this.result(marbete, student, false, createdStudent, discrepancy);
  }

  /**
   * Rebind a marbete to its printed SIS student and release the stale device
   * delivery atomically (inside one transaction when the client supports it).
   */
  private async performRebind(
    resources: RebindResources,
    marbete: MarbeteRow,
    student: StudentRow,
    previous: { id: number; sis_id: string | null },
    actor: Actor,
    meta?: Meta,
  ): Promise<{ rebound: MarbeteRow | null; revokedDeviceIds: number[] }> {
    const rebound = await resources.marbetes.rebind(marbete.id, student.id);
    const effectiveMarbete = rebound ?? marbete;
    const revokedDeviceIds = await this.releaseDeliveryAfterRebind(
      resources.deviceAssignments,
      resources.dispositivos,
      resources.audit,
      effectiveMarbete.id,
      actor,
      meta,
    );
    await resources.audit?.write({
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
    return { rebound, revokedDeviceIds };
  }

  /**
   * S1: a rebind moves the marbete to another student. The device delivered
   * with that marbete must not carry over: its delivery is returned and the
   * previously bound device is revoked when still active.
   */
  private async releaseDeliveryAfterRebind(
    deviceAssignments: DeviceAssignments | undefined,
    dispositivos: Dispositivos | undefined,
    audit: Audit | undefined,
    marbeteId: number,
    actor: Actor,
    meta?: Meta,
  ): Promise<number[]> {
    const revokedDeviceIds: number[] = [];
    const current = await deviceAssignments?.findCurrentAssignmentByMarbete?.(marbeteId);
    if (!current) return revokedDeviceIds;
    const returned = await deviceAssignments?.returnAssignment?.({
      assignmentId: current.id,
      devueltoPor: String(actor.id),
      motivo: 'replaced',
    });
    if (!returned) return revokedDeviceIds;
    await audit?.write({
      actorId: String(actor.id),
      actorEmail: actor.email,
      action: 'dispositivo.devuelto',
      entityType: 'device_assignment',
      entityId: String(returned.id),
      metadata: {
        assignment_id: returned.id,
        dispositivo_id: returned.dispositivo_id,
        marbete_id: returned.marbete_id,
      },
      ip: meta?.ip ?? null,
      userAgent: meta?.userAgent ?? null,
    });
    const previousDevice = await dispositivos?.findById?.(returned.dispositivo_id);
    if (previousDevice?.status !== 'active' || !dispositivos?.softRevoke) return revokedDeviceIds;
    const revoked = await dispositivos.softRevoke(previousDevice.id, 'marbete_reasignado');
    if (!revoked) return revokedDeviceIds;
    revokedDeviceIds.push(revoked.id);
    await audit?.write({
      actorId: String(actor.id),
      actorEmail: actor.email,
      action: 'dispositivo.revoke',
      entityType: 'dispositivo',
      entityId: String(revoked.id),
      beforeJson: dispositivos.toResponse?.(previousDevice),
      afterJson: dispositivos.toResponse?.(revoked),
      ip: meta?.ip ?? null,
      userAgent: meta?.userAgent ?? null,
    });
    return revokedDeviceIds;
  }

  private result(marbete: MarbeteRow, student: StudentRow | null, createdMarbete: boolean, createdStudent: boolean, discrepancy: ResolvedMarbete['discrepancy']): ResolvedMarbete {
    return {
      marbete, student, altaPendiente: student?.canvas_user_id == null,
      created: { marbete: createdMarbete, student: createdStudent }, discrepancy,
    };
  }
}
