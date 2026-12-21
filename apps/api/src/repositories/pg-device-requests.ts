/**
 * PostgreSQL repository for the MFA device-request queue.
 *
 * The table (`device_requests`, migrations 0024 + 0036) is the
 * student-initiated device registration queue of the approved contract
 * (`odd/tasks/mfa-device-requests-push.md`, S7/S11/S19):
 *
 *   - one `pending`-or-`approved` row per device serial (partial unique index),
 *     so the create path is idempotent and a decided request never blocks a
 *     fresh one;
 *   - `expires_at` is stored (`requested_at + 30 days`), so a `pending` row past
 *     its deadline reads as `expired` everywhere;
 *   - `device_request_events` records every transition.
 *
 * The effective status is computed in SQL (`effectiveStatus`) so no caller can
 * disagree about what "pending" means once the deadline passed.
 *
 * Every method takes a `pg.Pool | pg.PoolClient` so the caller can run the
 * approve path inside one transaction (device row, assignment, decision and
 * event must land together).
 *
 * Naming follows the repo convention: snake_case at the SQL boundary,
 * camelCase in the TypeScript row types.
 */
import type pg from 'pg';

type Client = pg.Pool | pg.PoolClient;

/** The status a reader sees: `pending` past its deadline is `expired`. */
export type EffectiveDeviceRequestStatus = 'pending' | 'approved' | 'rejected' | 'expired';

const EFFECTIVE_STATUS_SQL = `
  CASE
    WHEN dr.status = 'pending' AND dr.expires_at <= now() THEN 'expired'::device_request_status
    ELSE dr.status
  END`;

const ROW_COLUMNS = `
  dr.id,
  dr.request_id,
  dr.marbete_id,
  dr.student_id,
  dr.serial_number,
  dr.brand,
  dr.model,
  dr.os_version,
  dr.app_version,
  ${EFFECTIVE_STATUS_SQL} AS status,
  dr.requested_at,
  dr.expires_at,
  dr.decided_at,
  dr.decided_by,
  dr.reject_reason,
  dr.reject_comment,
  dr.device_id,
  dr.fcm_token`;

/**
 * How a serial is compared in this repository.
 *
 * Nothing in the pipeline normalizes serials on write: `dispositivos`,
 * `device_enrollment_devices` and `device_requests` all store whatever the
 * caller sent. An exact `serial_number = $1` therefore misses the same physical
 * device when the casing or the surrounding whitespace differs between the two
 * flows, which is how an administrator reactivation failed to find the student's
 * pending request. Every read here compares normalized forms instead.
 *
 * The partial unique index stays case-sensitive, so a genuine race between two
 * differently-cased creates for one serial is still possible; the create path
 * relies on these reads to keep a single live row in practice.
 */
const SERIAL_MATCH = 'lower(btrim(dr.serial_number)) = lower(btrim($1))';

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export interface DeviceRequestRow {
  id: number;
  request_id: string;
  marbete_id: number;
  student_id: number | null;
  serial_number: string;
  brand: string | null;
  model: string | null;
  os_version: string | null;
  app_version: string | null;
  status: EffectiveDeviceRequestStatus;
  requested_at: Date;
  expires_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  reject_reason: string | null;
  reject_comment: string | null;
  device_id: number | null;
  fcm_token?: string | null;
}

/**
 * Administrator read model: the request row plus the student whose marbete
 * asked for the device. The marbete CODE is never exposed (only `public_uid`).
 */
export interface DeviceRequestAdminRow extends DeviceRequestRow {
  marbete_public_uid: string | null;
  student_sis_id: string | null;
  student_canvas_user_id: string | null;
  student_full_name: string | null;
}

export interface DeviceRequestInsertArgs {
  marbeteId: number;
  studentId: number | null;
  serialNumber: string;
  brand: string | null;
  model: string | null;
  osVersion: string | null;
  appVersion: string | null;
  status: 'pending' | 'approved';
  decidedBy: string | null;
  createdIp: string | null;
  traceId: string | null;
  fcmToken?: string | null;
}

export interface DeviceRequestDecisionArgs {
  requestId: string;
  decision: 'approve' | 'reject';
  decidedBy: string;
  rejectReason: string | null;
  rejectComment: string | null;
  dispositivoId: number | null;
}

export interface DeviceRequestEventArgs {
  requestId: string;
  fromStatus: EffectiveDeviceRequestStatus | null;
  toStatus: EffectiveDeviceRequestStatus;
  actorId: string | null;
  comment: string | null;
}

export interface ListDeviceRequestsRepoFilter {
  status?: EffectiveDeviceRequestStatus | undefined;
  marbeteCodeHash?: string | undefined;
  serialNumber?: string | undefined;
  studentId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  limit: number;
  offset: number;
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

export class PgDeviceRequestRepo {
  constructor(private readonly client: Client) {}

  /**
   * The live `pending` request for a serial, if any. A row past its deadline is
   * NOT returned: `expireStalePending` must turn it into `expired` first, so a
   * new request can be created for the same serial.
   */
  async findPendingBySerial(serialNumber: string): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `SELECT ${ROW_COLUMNS}
         FROM device_requests dr
        WHERE ${SERIAL_MATCH}
          AND dr.status = 'pending'
          AND dr.expires_at > now()
        ORDER BY dr.requested_at ASC, dr.id ASC
        LIMIT 1`,
      [serialNumber],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Turn a stale `pending` row for this serial into `expired`, in the caller's
   * transaction. Returns the expired rows so the caller can record the event.
   *
   * Without this step the widened unique index (`pending` or `approved`) would
   * keep blocking a legitimate new request forever (S11.6).
   */
  async expireStalePending(serialNumber: string): Promise<DeviceRequestRow[]> {
    const r = await this.client.query<DeviceRequestRow>(
      `UPDATE device_requests dr
          SET status = 'expired'::device_request_status
        WHERE ${SERIAL_MATCH}
          AND dr.status = 'pending'
          AND dr.expires_at <= now()
        RETURNING ${ROW_COLUMNS}`,
      [serialNumber],
    );
    return r.rows;
  }

  /**
   * Insert a request row.
   *
   * The `ON CONFLICT ... DO NOTHING` clause targets the partial unique index
   * (`uq_device_requests_undecided_serial`), so two concurrent creates for the
   * same serial cannot both insert: the loser gets `null` back and re-reads the
   * winner's row.
   *
   * `expires_at` is written from `requested_at` so the deadline never depends on
   * the column default drifting.
   */
  async insert(args: DeviceRequestInsertArgs): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `WITH inserted AS (
         INSERT INTO device_requests
           (marbete_id, student_id, serial_number, brand, model, os_version, app_version,
            status, decided_at, decided_by, created_ip, trace_id, expires_at, fcm_token)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::device_request_status,
                 CASE WHEN $8::text = 'pending' THEN NULL ELSE now() END,
                 $9, $10, $11, now() + interval '30 days', $12)
         ON CONFLICT (serial_number) WHERE status IN ('pending', 'approved') DO NOTHING
         RETURNING *
       )
       SELECT ${ROW_COLUMNS} FROM inserted dr`,
      [
        args.marbeteId,
        args.studentId,
        args.serialNumber,
        args.brand,
        args.model,
        args.osVersion,
        args.appVersion,
        args.status,
        args.decidedBy,
        args.createdIp,
        args.traceId,
        args.fcmToken ?? null,
      ],
    );
    return r.rows[0] ?? null;
  }

  /** Replace the token only on the matching live pending request. */
  async updatePendingFcmToken(requestId: string, marbeteId: number, token: string): Promise<void> {
    await this.client.query(
      `UPDATE device_requests SET fcm_token = $3
        WHERE request_id = $1 AND marbete_id = $2 AND status = 'pending' AND expires_at > now()`,
      [requestId, marbeteId, token],
    );
  }

  /** Expire the live approval for a serial before a new request is opened. */
  async expireApprovedBySerial(
    serialNumber: string,
    excludingStudentId?: number,
  ): Promise<DeviceRequestRow[]> {
    const r = await this.client.query<DeviceRequestRow>(
      `UPDATE device_requests dr
          SET status = 'expired'::device_request_status
        WHERE ${SERIAL_MATCH}
          AND dr.status = 'approved'
          AND ($2::integer IS NULL OR dr.student_id IS DISTINCT FROM $2)
        RETURNING ${ROW_COLUMNS}`,
      [serialNumber, excludingStudentId ?? null],
    );
    return r.rows;
  }

  /**
   * The most recent `approved` request for a serial, whatever marbete asked for
   * it. The create path uses it to tell "already authorized for THIS student"
   * (200) from "already authorized for ANOTHER student" (409
   * `deny.device_already_bound`).
   */
  async findApprovedBySerial(serialNumber: string): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `SELECT ${ROW_COLUMNS}
         FROM device_requests dr
        WHERE ${SERIAL_MATCH}
          AND dr.status = 'approved'
        ORDER BY dr.requested_at DESC, dr.id DESC
        LIMIT 1`,
      [serialNumber],
    );
    return r.rows[0] ?? null;
  }

  /**
   * The most recent `approved` request for a serial AND marbete. Reused so a
   * student who retries does not accumulate one approved row per attempt.
   */
  async findLatestApprovedBySerial(
    serialNumber: string,
    marbeteId: number,
  ): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `SELECT ${ROW_COLUMNS}
         FROM device_requests dr
        WHERE ${SERIAL_MATCH}
          AND dr.marbete_id = $2
          AND dr.status = 'approved'
        ORDER BY dr.requested_at DESC, dr.id DESC
        LIMIT 1`,
      [serialNumber, marbeteId],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Approved requests for a marbete whose serial is not the excluded one.
   * Used on approval so a marbete never keeps a second approved device.
   */
  async findApprovedByMarbeteExcludingSerial(args: {
    marbeteId: number;
    serialNumber: string;
  }): Promise<DeviceRequestRow[]> {
    const r = await this.client.query<DeviceRequestRow>(
      `SELECT ${ROW_COLUMNS}
         FROM device_requests dr
        WHERE dr.marbete_id = $1
          AND dr.status = 'approved'
          AND lower(btrim(dr.serial_number)) <> lower(btrim($2))
        ORDER BY dr.decided_at DESC NULLS LAST, dr.id DESC`,
      [args.marbeteId, args.serialNumber],
    );
    return r.rows;
  }

  /** Expire one approved request (compare-and-set on status = approved). */
  async expireApprovedRequest(requestId: string): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `WITH expired AS (
         UPDATE device_requests
            SET status = 'expired'::device_request_status
          WHERE request_id = $1
            AND status = 'approved'
          RETURNING *
       )
       SELECT ${ROW_COLUMNS} FROM expired dr`,
      [requestId],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Read a request by its public id. The serial binding is applied by the
   * service (it compares `row.serial_number` with the serial presented in the
   * query string) so the repository stays a thin data-access layer.
   */
  async findByRequestId(requestId: string): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `SELECT ${ROW_COLUMNS}
         FROM device_requests dr
        WHERE dr.request_id = $1`,
      [requestId],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Administrator queue listing (S8). Filters compose; the marbete filter is an
   * exact match on the hashed code (the raw code never leaves the request), and
   * the student filter accepts the SIS id or the Canvas user id.
   */
  async list(filter: ListDeviceRequestsRepoFilter): Promise<{
    rows: DeviceRequestAdminRow[];
    total: number;
  }> {
    const params: unknown[] = [];
    const clauses: string[] = [];

    if (filter.status) {
      params.push(filter.status);
      clauses.push(`${EFFECTIVE_STATUS_SQL} = $${params.length}::device_request_status`);
    }
    if (filter.marbeteCodeHash) {
      params.push(filter.marbeteCodeHash);
      clauses.push(`m.code_hash = $${params.length}`);
    }
    if (filter.serialNumber) {
      params.push(filter.serialNumber);
      clauses.push(`dr.serial_number = $${params.length}`);
    }
    if (filter.studentId) {
      params.push(filter.studentId);
      clauses.push(
        `(s.sis_id = $${params.length} OR s.canvas_user_id::text = $${params.length})`,
      );
    }
    if (filter.from) {
      params.push(filter.from);
      clauses.push(`dr.requested_at >= $${params.length}`);
    }
    if (filter.to) {
      params.push(filter.to);
      clauses.push(`dr.requested_at <= $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const countResult = await this.client.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM device_requests dr
         LEFT JOIN marbetes m ON m.id = dr.marbete_id
         LEFT JOIN students_cache s ON s.id = dr.student_id
         ${where}`,
      params,
    );

    params.push(filter.limit, filter.offset);
    const r = await this.client.query<DeviceRequestAdminRow>(
      `SELECT ${ROW_COLUMNS},
              m.public_uid  AS marbete_public_uid,
              s.sis_id      AS student_sis_id,
              s.canvas_user_id::text AS student_canvas_user_id,
              s.full_name   AS student_full_name
         FROM device_requests dr
         LEFT JOIN marbetes m ON m.id = dr.marbete_id
         LEFT JOIN students_cache s ON s.id = dr.student_id
         ${where}
        ORDER BY dr.requested_at DESC, dr.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    return { rows: r.rows, total: Number(countResult.rows[0]?.count ?? '0') };
  }

  /**
   * Apply a decision to a live `pending` request. The predicates make the write
   * a compare-and-set: a request that was already decided (or expired while the
   * operator was looking at it) returns `null`, and the service turns that into
   * `409 deny.request_already_decided`.
   */
  async decide(args: DeviceRequestDecisionArgs): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `WITH decided AS (
         UPDATE device_requests dr
            SET status = CASE WHEN $2::text = 'approve' THEN 'approved'::device_request_status
                              ELSE 'rejected'::device_request_status END,
                decided_at = now(),
                decided_by = $3,
                reject_reason = CASE WHEN $2::text = 'approve' THEN NULL ELSE $4 END,
                reject_comment = CASE WHEN $2::text = 'approve' THEN NULL ELSE $5 END,
                device_id = CASE WHEN $2::text = 'approve' THEN $6 ELSE dr.device_id END
          WHERE dr.request_id = $1
            AND dr.status = 'pending'
            AND dr.expires_at > now()
          RETURNING dr.*
       )
       SELECT ${ROW_COLUMNS} FROM decided dr`,
      [
        args.requestId,
        args.decision,
        args.decidedBy,
        args.rejectReason,
        args.rejectComment,
        args.dispositivoId,
      ],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Serialize every create for the same physical device inside the caller's
   * transaction.
   *
   * The reads above compare normalized serials, but the partial unique index is
   * case-sensitive, so two concurrent creates for `SN-1` and ` sn-1 ` could both
   * observe no live row and insert one each. Holding this lock for the whole
   * transaction makes the second caller read the first one's committed row, so
   * one physical device can never end up with two live requests.
   */
  async lockSerial(serialNumber: string): Promise<void> {
    await this.client.query('SELECT pg_advisory_xact_lock(hashtext(lower(btrim($1))))', [
      serialNumber,
    ]);
  }

  /** The current (`entregado`) assignment of a device, if it has one. */
  async findCurrentAssignment(dispositivoId: number): Promise<{
    id: number;
    marbete_id: number;
    student_id: number | null;
  } | null> {
    const r = await this.client.query<{ id: number; marbete_id: number; student_id: number | null }>(
      `SELECT id, marbete_id, student_id
         FROM device_assignments
        WHERE dispositivo_id = $1
          AND estado = 'entregado'
        LIMIT 1`,
      [dispositivoId],
    );
    return r.rows[0] ?? null;
  }

  /** The current (`entregado`) assignment OF a marbete, if it has one. */
  async findCurrentAssignmentByMarbete(marbeteId: number): Promise<{
    id: number;
    dispositivo_id: number;
    student_id: number | null;
  } | null> {
    const r = await this.client.query<{
      id: number;
      dispositivo_id: number;
      student_id: number | null;
    }>(
      `SELECT id, dispositivo_id, student_id
         FROM device_assignments
        WHERE marbete_id = $1
          AND estado = 'entregado'
        LIMIT 1`,
      [marbeteId],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Return a current (`entregado`) delivery, keeping the row as history. The
   * `estado = 'entregado'` predicate makes a second return a no-op (no row).
   */
  async returnAssignment(args: {
    assignmentId: number;
    devueltoPor: string;
    motivo: string;
  }): Promise<{
    id: number;
    dispositivo_id: number;
    marbete_id: number;
    student_id: number | null;
  } | null> {
    const r = await this.client.query<{
      id: number;
      dispositivo_id: number;
      marbete_id: number;
      student_id: number | null;
    }>(
      `UPDATE device_assignments
          SET estado = 'devuelto', devuelto_en = now(),
              devuelto_por = $2, motivo_devolucion = $3
        WHERE id = $1 AND estado = 'entregado'
        RETURNING id, dispositivo_id, marbete_id, student_id`,
      [args.assignmentId, args.devueltoPor, args.motivo],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Bind a device to the student through the marbete that asked for it: the
   * `device_assignments` row is the current (`entregado`) delivery.
   *
   * Returns the existing current assignment when there is one; the caller
   * compares `marbete_id` to tell "already bound exactly like this" from
   * "bound to a different marbete".
   */
  async assignDevice(args: {
    dispositivoId: number;
    marbeteId: number;
    studentId: number | null;
    actor: string;
  }): Promise<{ id: number; marbete_id: number; student_id: number | null } | null> {
    const current = await this.findCurrentAssignment(args.dispositivoId);
    if (current) {
      if (current.marbete_id !== args.marbeteId) return current;
      if (current.student_id !== args.studentId) {
        const updated = await this.client.query<{
          id: number;
          marbete_id: number;
          student_id: number | null;
        }>(
          `UPDATE device_assignments
              SET student_id = $2, entregado_por = $3
            WHERE id = $1 AND estado = 'entregado'
              AND student_id IS NOT DISTINCT FROM $4
            RETURNING id, marbete_id, student_id`,
          [current.id, args.studentId, args.actor, current.student_id],
        );
        if (updated.rows[0]) return updated.rows[0];
        return this.findCurrentAssignment(args.dispositivoId);
      }
      return current;
    }

    const r = await this.client.query<{ id: number; marbete_id: number; student_id: number | null }>(
      `INSERT INTO device_assignments
         (dispositivo_id, marbete_id, student_id, entregado_por, estado)
       VALUES ($1, $2, $3, $4, 'entregado')
       RETURNING id, marbete_id, student_id`,
      [args.dispositivoId, args.marbeteId, args.studentId, args.actor],
    );
    return r.rows[0] ?? null;
  }

  /** Record one transition in `device_request_events`. */
  async insertEvent(args: DeviceRequestEventArgs): Promise<void> {
    await this.client.query(
      `INSERT INTO device_request_events
         (request_id, from_status, to_status, actor_id, comment)
       VALUES ($1, $2::device_request_status, $3::device_request_status, $4, $5)`,
      [args.requestId, args.fromStatus, args.toStatus, args.actorId, args.comment],
    );
  }
}
