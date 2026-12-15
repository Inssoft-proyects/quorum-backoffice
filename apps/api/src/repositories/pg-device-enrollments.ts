/**
 * PostgreSQL repository for the device enrollment plane (0026/0027).
 *
 * The repository owns SQL only. OTP verification, chain validation, audit
 * emission and error translation live in the services.
 *
 * Shape notes:
 *
 *   - The constructor accepts a Pool OR a PoolClient, so a caller that needs
 *     atomicity (`app.pg.tx`) can hand over the transaction client. Quota
 *     consumption, the idempotency insert and the delivery insert all run
 *     inside such a transaction.
 *   - Business outcomes are NOT thrown as generic errors: `registerDevice`
 *     reports `already` explicitly (D8), and the two unique partial indexes on
 *     `device_assignments` are translated into a typed conflict so the service
 *     can answer `deny.marbete_ya_asignado` / `deny.equipo_ya_asignado`
 *     without ever reading or echoing a raw code.
 *   - No method ever selects, logs or returns a marbete code or hash: the
 *     enrollment plane works with `marbete_id` and `public_uid` (the SIS).
 */
import type pg from 'pg';
import type {
  AssignmentHistoryItem,
  DeviceAssignmentStatus,
  DeviceEnrollmentStatus,
  EnrollmentPendingDeviceItem,
} from '@quorum-backoffice/shared';

type Client = pg.Pool | pg.PoolClient;

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------
export interface EnrollmentRow {
  id: number;
  registro_id: string;
  actor_id: string;
  role_at_issue: string;
  nonce: string;
  lote: string | null;
  status: DeviceEnrollmentStatus;
  max_equipos: number;
  equipos_registrados: number;
  issued_at: Date;
  expires_at: Date;
  closed_at: Date | null;
  revoked_at: Date | null;
  revoked_by: string | null;
}

export interface AssignmentRow {
  id: number;
  dispositivo_id: number;
  marbete_id: number;
  student_id: number | null;
  enrollment_id: number | null;
  estado: DeviceAssignmentStatus;
  entregado_en: Date;
  entregado_por: string;
  alta_pendiente: boolean;
  devuelto_en: Date | null;
  devuelto_por: string | null;
  motivo_devolucion: string | null;
  created_at: Date;
}

// ---------------------------------------------------------------------------
// Typed business failures
// ---------------------------------------------------------------------------
/**
 * The registro cannot accept another device. Thrown INSIDE the caller's
 * transaction so the child row insert is rolled back with it; the service
 * re-reads the enrollment to tell "agotado" from "expirado"/"cerrado".
 */
export class EnrollmentQuotaExceededError extends Error {
  constructor() {
    super('enrollment quota exhausted or enrollment no longer viable');
    this.name = 'EnrollmentQuotaExceededError';
  }
}

/**
 * A current delivery already holds one of the two partial unique slots.
 * `slot` names which one lost the race, never the raw values involved.
 */
export class AssignmentConflictError extends Error {
  constructor(readonly slot: 'dispositivo' | 'marbete') {
    super(`current delivery already exists for this ${slot}`);
    this.name = 'AssignmentConflictError';
  }
}

const isUniqueViolation = (err: unknown): err is { code: string; constraint?: string } =>
  typeof err === 'object' &&
  err !== null &&
  (err as { code?: string }).code === '23505';

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------
export class PgDeviceEnrollmentRepo {
  constructor(private readonly client: Client) {}

  // ---- enrollments -------------------------------------------------------

  async insertEnrollment(input: {
    actorId: string;
    roleAtIssue: string;
    nonce: string;
    lote?: string | null;
    maxEquipos: number;
    ttlMinutos: number;
  }): Promise<EnrollmentRow> {
    const r = await this.client.query<EnrollmentRow>(
      `INSERT INTO device_enrollments (actor_id, role_at_issue, nonce, lote, max_equipos, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + ($6::int * interval '1 minute'))
       RETURNING *`,
      [
        input.actorId,
        input.roleAtIssue,
        input.nonce,
        input.lote ?? null,
        input.maxEquipos,
        input.ttlMinutos,
      ],
    );
    return r.rows[0]!;
  }

  async findByRegistroId(registroId: string): Promise<EnrollmentRow | null> {
    const r = await this.client.query<EnrollmentRow>(
      'SELECT * FROM device_enrollments WHERE registro_id = $1',
      [registroId],
    );
    return r.rows[0] ?? null;
  }

  async findById(id: number): Promise<EnrollmentRow | null> {
    const r = await this.client.query<EnrollmentRow>(
      'SELECT * FROM device_enrollments WHERE id = $1',
      [id],
    );
    return r.rows[0] ?? null;
  }

  async closeEnrollment(registroId: string): Promise<EnrollmentRow | null> {
    const r = await this.client.query<EnrollmentRow>(
      `UPDATE device_enrollments
          SET status = 'closed', closed_at = now()
        WHERE registro_id = $1
          AND status = 'open'
          AND revoked_at IS NULL
        RETURNING *`,
      [registroId],
    );
    return r.rows[0] ?? null;
  }

  async revokeEnrollment(registroId: string, revokedBy: string): Promise<EnrollmentRow | null> {
    const r = await this.client.query<EnrollmentRow>(
      `UPDATE device_enrollments
          SET status = 'revoked', revoked_at = now(), revoked_by = $2,
              closed_at = COALESCE(closed_at, now())
        WHERE registro_id = $1
          AND revoked_at IS NULL
        RETURNING *`,
      [registroId, revokedBy],
    );
    return r.rows[0] ?? null;
  }

  async listEnrollments(input: {
    limit: number;
    offset: number;
    status?: DeviceEnrollmentStatus;
  }): Promise<{ rows: EnrollmentRow[]; total: number }> {
    const rows = await this.client.query<EnrollmentRow>(
      `SELECT * FROM device_enrollments
        WHERE ($3::device_enrollment_status IS NULL OR status = $3)
        ORDER BY issued_at DESC, id DESC
        LIMIT $1 OFFSET $2`,
      [input.limit, input.offset, input.status ?? null],
    );
    const total = await this.client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM device_enrollments
        WHERE ($1::device_enrollment_status IS NULL OR status = $1)`,
      [input.status ?? null],
    );
    return { rows: rows.rows, total: Number(total.rows[0]?.count ?? 0) };
  }

  // ---- device registration (quota + idempotency) -------------------------

  /**
   * Registers a device under an enrollment, atomically.
   *
   * Order matters: the idempotency insert runs FIRST, so a replay never
   * charges the quota, and the quota UPDATE runs second, so a full registro
   * rolls the child row back with the transaction. Concurrent redemptions of
   * the same serial block on the unique index and then fall into the
   * `DO NOTHING` path; concurrent redemptions of different serials serialize
   * on the enrollment row lock taken by the UPDATE.
   */
  async registerDevice(input: {
    enrollmentId: number;
    dispositivoId: number;
    serialNumber: string;
    osVersion?: string | null;
    appVersion?: string | null;
  }): Promise<{ kind: 'registered' | 'already'; enrollment: EnrollmentRow }> {
    // The child insert and the quota charge MUST commit together. When the
    // repository was built with a Pool it owns the transaction; when it already
    // runs on a client, the caller owns it. Without this, a full/closed/expired
    // registro would leave the device linked and the quota uncharged, and the
    // retry would then answer "already".
    // Three collaborators are supported, and they are told apart by capability,
    // not by shape: a PoolClient extends pg.Client and therefore also exposes
    // `connect`, and the Fastify pg decorator exposes neither `connect` nor
    // `release` but does expose `tx`.
    const runner = this.client as {
      tx?: <T>(fn: (client: pg.PoolClient) => Promise<T>) => Promise<T>;
      connect?: unknown;
      release?: unknown;
    };

    if (typeof runner.tx === 'function') {
      // The host database decorator owns the transaction boundary.
      return runner.tx((client) => this.registerDeviceAtomic(input, client));
    }

    const ownsPool = typeof runner.connect === 'function' && typeof runner.release !== 'function';
    if (ownsPool) {
      const client = await (this.client as pg.Pool).connect();
      try {
        await client.query('BEGIN');
        const result = await this.registerDeviceAtomic(input, client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }

    // A checked-out client: the caller owns the transaction.
    return this.registerDeviceAtomic(input, this.client);
  }

  private async registerDeviceAtomic(
    input: {
      enrollmentId: number;
      dispositivoId: number;
      serialNumber: string;
      osVersion?: string | null;
      appVersion?: string | null;
    },
    client: Client,
  ): Promise<{ kind: 'registered' | 'already'; enrollment: EnrollmentRow }> {
    const inserted = await client.query<{ id: number }>(
      `INSERT INTO device_enrollment_devices
         (enrollment_id, dispositivo_id, serial_number, os_version, app_version)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        input.enrollmentId,
        input.dispositivoId,
        input.serialNumber,
        input.osVersion ?? null,
        input.appVersion ?? null,
      ],
    );

    if (inserted.rows.length === 0) {
      // Two different conflicts can land here, and they mean different things.
      const sameRegistro = await client.query<{ id: number }>(
        `SELECT id FROM device_enrollment_devices
          WHERE enrollment_id = $1 AND serial_number = $2`,
        [input.enrollmentId, input.serialNumber],
      );

      if (sameRegistro.rows.length > 0) {
        // Same device, same registro: no quota charge (D8).
        const current = await this.findById(input.enrollmentId);
        return { kind: 'already', enrollment: current! };
      }

      // Same PHYSICAL device under another registro (a later lote, a support
      // re-registration). The link moves forward and the new registro pays its
      // own quota unit; the earlier audit row keeps the previous history.
      await client.query(
        `UPDATE device_enrollment_devices
            SET enrollment_id = $2, serial_number = $3, os_version = $4,
                app_version = $5, registered_at = now()
          WHERE dispositivo_id = $1 AND enrollment_id <> $2`,
        [
          input.dispositivoId,
          input.enrollmentId,
          input.serialNumber,
          input.osVersion ?? null,
          input.appVersion ?? null,
        ],
      );
    }

    const consumed = await client.query<EnrollmentRow>(
      `UPDATE device_enrollments
          SET equipos_registrados = equipos_registrados + 1
        WHERE id = $1
          AND status = 'open'
          AND revoked_at IS NULL
          AND expires_at > now()
          AND equipos_registrados < max_equipos
        RETURNING *`,
      [input.enrollmentId],
    );

    if (consumed.rows.length === 0) {
      throw new EnrollmentQuotaExceededError();
    }
    return { kind: 'registered', enrollment: consumed.rows[0]! };
  }

  /** Row a device occupies under an enrollment, if any (403 gate for E3). */
  async findRegisteredDevice(
    enrollmentId: number,
    serialNumber: string,
  ): Promise<{ dispositivo_id: number; registered_at: Date } | null> {
    const r = await this.client.query<{ dispositivo_id: number; registered_at: Date }>(
      `SELECT dispositivo_id, registered_at
         FROM device_enrollment_devices
        WHERE enrollment_id = $1 AND serial_number = $2`,
      [enrollmentId, serialNumber],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Devices registered under a registro that still have no current delivery.
   * S10/S11: this is how the administrator finds the stale registration left
   * behind by a reinstalled app (identifierForVendor changes; see risks) and
   * revokes it instead of guessing.
   */
  async listPendingDevices(enrollmentId: number): Promise<EnrollmentPendingDeviceItem[]> {
    const r = await this.client.query<EnrollmentPendingDeviceItem>(
      `SELECT d.id           AS dispositivo_id,
              d.serial_number,
              d.brand,
              d.model,
              ed.registered_at
         FROM device_enrollment_devices ed
         JOIN dispositivos d ON d.id = ed.dispositivo_id
        WHERE ed.enrollment_id = $1
          AND NOT EXISTS (
            SELECT 1 FROM device_assignments a
             WHERE a.dispositivo_id = d.id AND a.estado = 'entregado'
          )
        ORDER BY ed.registered_at DESC, ed.id DESC`,
      [enrollmentId],
    );
    return r.rows;
  }

  // ---- deliveries --------------------------------------------------------

  async insertAssignment(input: {
    dispositivoId: number;
    marbeteId: number;
    studentId: number | null;
    enrollmentId: number | null;
    entregadoPor: string;
    altaPendiente: boolean;
  }): Promise<AssignmentRow> {
    try {
      const r = await this.client.query<AssignmentRow>(
        `INSERT INTO device_assignments
           (dispositivo_id, marbete_id, student_id, enrollment_id, entregado_por, alta_pendiente)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [
          input.dispositivoId,
          input.marbeteId,
          input.studentId,
          input.enrollmentId,
          input.entregadoPor,
          input.altaPendiente,
        ],
      );
      return r.rows[0]!;
    } catch (err) {
      if (isUniqueViolation(err)) {
        if (err.constraint === 'uq_device_assignments_current_marbete') {
          throw new AssignmentConflictError('marbete');
        }
        if (err.constraint === 'uq_device_assignments_current_dispositivo') {
          throw new AssignmentConflictError('dispositivo');
        }
      }
      throw err;
    }
  }

  async findCurrentAssignmentByDispositivo(dispositivoId: number): Promise<AssignmentRow | null> {
    const r = await this.client.query<AssignmentRow>(
      `SELECT * FROM device_assignments
        WHERE dispositivo_id = $1 AND estado = 'entregado'
        ORDER BY entregado_en DESC LIMIT 1`,
      [dispositivoId],
    );
    return r.rows[0] ?? null;
  }

  async findCurrentAssignmentByDispositivoForUpdate(dispositivoId: number): Promise<AssignmentRow | null> {
    const r = await this.client.query<AssignmentRow>(
      `SELECT * FROM device_assignments
        WHERE dispositivo_id = $1 AND estado = 'entregado'
        ORDER BY entregado_en DESC LIMIT 1 FOR UPDATE`,
      [dispositivoId],
    );
    return r.rows[0] ?? null;
  }

  async findCurrentAssignmentByMarbete(marbeteId: number): Promise<AssignmentRow | null> {
    const r = await this.client.query<AssignmentRow>(
      `SELECT * FROM device_assignments
        WHERE marbete_id = $1 AND estado = 'entregado'
        ORDER BY entregado_en DESC LIMIT 1`,
      [marbeteId],
    );
    return r.rows[0] ?? null;
  }

  async findCurrentAssignmentByMarbeteForUpdate(marbeteId: number): Promise<AssignmentRow | null> {
    const r = await this.client.query<AssignmentRow>(
      `SELECT * FROM device_assignments
        WHERE marbete_id = $1 AND estado = 'entregado'
        ORDER BY entregado_en DESC LIMIT 1 FOR UPDATE`,
      [marbeteId],
    );
    return r.rows[0] ?? null;
  }

  async findAssignmentById(id: number): Promise<AssignmentRow | null> {
    const r = await this.client.query<AssignmentRow>(
      'SELECT * FROM device_assignments WHERE id = $1',
      [id],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Returns the current delivery. The `estado = 'entregado'` predicate makes a
   * second return a no-op (no row) instead of rewriting `devuelto_en`.
   */
  async returnAssignment(input: {
    assignmentId: number;
    devueltoPor: string;
    motivo: string;
  }): Promise<AssignmentRow | null> {
    const r = await this.client.query<AssignmentRow>(
      `UPDATE device_assignments
          SET estado = 'devuelto', devuelto_en = now(),
              devuelto_por = $2, motivo_devolucion = $3
        WHERE id = $1 AND estado = 'entregado'
        RETURNING *`,
      [input.assignmentId, input.devueltoPor, input.motivo],
    );
    return r.rows[0] ?? null;
  }

  /** Delivery history of one device, newest first, with the SIS of each marbete. */
  async listAssignmentsByDispositivo(
    dispositivoId: number,
    input: { limit: number; offset: number },
  ): Promise<{ items: AssignmentHistoryItem[]; total: number }> {
    const r = await this.client.query<
      AssignmentHistoryItem & { total: string }
    >(
      `SELECT a.id,
              a.dispositivo_id,
              a.marbete_id,
              m.public_uid        AS marbete_public_uid,
              s.sis_id            AS student_sis_id,
              a.estado,
              a.entregado_en,
              a.entregado_por,
              a.devuelto_en,
              a.motivo_devolucion,
              a.alta_pendiente,
              COUNT(*) OVER ()::text AS total
         FROM device_assignments a
         JOIN marbetes m ON m.id = a.marbete_id
         LEFT JOIN students_cache s ON s.id = a.student_id
        WHERE a.dispositivo_id = $1
        ORDER BY a.entregado_en DESC, a.id DESC
        LIMIT $2 OFFSET $3`,
      [dispositivoId, input.limit, input.offset],
    );
    const total = r.rows.length > 0 ? Number(r.rows[0]!.total) : 0;
    const items = r.rows.map(({ total: _total, ...rest }) => rest as AssignmentHistoryItem);
    return { items, total };
  }
}
