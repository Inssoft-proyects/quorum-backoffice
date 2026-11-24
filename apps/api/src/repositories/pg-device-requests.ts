/**
 * PostgreSQL repository for the MFA device-request queue.
 *
 * The table (`device_requests`, migration 0024) is the student-initiated
 * device registration queue:
 *
 *   - one `pending` row per device serial (partial unique index), so
 *     the create path is idempotent and a decided request never blocks
 *     a fresh one;
 *   - the queue is a global FIFO ordered by `(requested_at, id)`.
 *
 * Every method takes a `pg.Pool | pg.PoolClient` so the caller can run
 * the approve path inside a transaction (the device row and the request
 * decision must land together).
 *
 * Naming follows the repo convention: snake_case at the SQL boundary,
 * camelCase in the TypeScript row types.
 */
import type pg from 'pg';

type Client = pg.Pool | pg.PoolClient;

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
  status: 'pending' | 'approved' | 'rejected';
  requested_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  reject_reason: string | null;
  reject_comment: string | null;
}

/**
 * Administrator read model: the request row plus the public marbete
 * identifier the operator needs to recognise the student. The marbete
 * CODE is never exposed (only `public_uid`).
 */
export interface DeviceRequestAdminRow extends DeviceRequestRow {
  marbete_public_uid: string;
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
}

export interface DeviceRequestDecisionArgs {
  requestId: string;
  decision: 'approve' | 'reject';
  decidedBy: string;
  rejectReason: string | null;
  rejectComment: string | null;
}

export interface ListDeviceRequestsRepoFilter {
  status: 'pending' | 'approved' | 'rejected' | undefined;
  limit: number;
  offset: number;
}

// ---------------------------------------------------------------------------
// Repository
// ---------------------------------------------------------------------------

export class PgDeviceRequestRepo {
  constructor(private readonly client: Client) {}

  /**
   * The `pending` request for a serial, if any. The lookup is the
   * idempotency anchor of the create path: a second POST for the same
   * serial returns this row instead of creating a duplicate.
   */
  async findPendingBySerial(serialNumber: string): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `SELECT id, request_id, marbete_id, student_id, serial_number, brand, model,
              os_version, app_version, status, requested_at, decided_at, decided_by,
              reject_reason, reject_comment
         FROM device_requests
        WHERE serial_number = $1
          AND status = 'pending'
        ORDER BY requested_at ASC, id ASC
        LIMIT 1`,
      [serialNumber],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Insert a request row.
   *
   * The `ON CONFLICT ... DO NOTHING` clause targets the PARTIAL unique
   * index (`uq_device_requests_pending_serial`), so two concurrent
   * creates for the same serial cannot both insert a `pending` row:
   * the loser gets `null` back and re-reads the winner's row.
   *
   * A row inserted with `status = 'approved'` (the "device was already
   * authorized" short-circuit) does not participate in the partial
   * index, so it never conflicts.
   */
  async insert(args: DeviceRequestInsertArgs): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `INSERT INTO device_requests
         (marbete_id, student_id, serial_number, brand, model, os_version, app_version,
          status, decided_at, decided_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::device_request_status,
               CASE WHEN $8::text = 'pending' THEN NULL ELSE now() END,
               $9)
       ON CONFLICT (serial_number) WHERE status = 'pending' DO NOTHING
       RETURNING id, request_id, marbete_id, student_id, serial_number, brand, model,
                 os_version, app_version, status, requested_at, decided_at, decided_by,
                 reject_reason, reject_comment`,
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
      ],
    );
    return r.rows[0] ?? null;
  }

  /**
   * The most recent `approved` request for a serial AND marbete, if
   * any. The create path reuses it when the device is already
   * authorized, so a student who retries does not accumulate one
   * approved row per attempt. The marbete filter matters because the
   * device allowlist is a SHARED pool: another student's approved
   * request for the same serial must not be handed back to this
   * student.
   */
  async findLatestApprovedBySerial(
    serialNumber: string,
    marbeteId: number,
  ): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `SELECT id, request_id, marbete_id, student_id, serial_number, brand, model,
              os_version, app_version, status, requested_at, decided_at, decided_by,
              reject_reason, reject_comment
         FROM device_requests
        WHERE serial_number = $1
          AND marbete_id = $2
          AND status = 'approved'
        ORDER BY requested_at DESC, id DESC
        LIMIT 1`,
      [serialNumber, marbeteId],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Read a request by its public id. The serial binding is applied by
   * the service (it compares `row.serial_number` with the serial
   * presented in the query string) so the repository stays a thin
   * data-access layer.
   */
  async findByRequestId(requestId: string): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `SELECT id, request_id, marbete_id, student_id, serial_number, brand, model,
              os_version, app_version, status, requested_at, decided_at, decided_by,
              reject_reason, reject_comment
         FROM device_requests
        WHERE request_id = $1`,
      [requestId],
    );
    return r.rows[0] ?? null;
  }

  /**
   * Total number of `pending` requests — the denominator of the queue
   * position the mobile app renders.
   */
  async countPending(): Promise<number> {
    const r = await this.client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM device_requests WHERE status = 'pending'`,
    );
    return Number(r.rows[0]?.count ?? '0');
  }

  /**
   * Number of `pending` requests ordered BEFORE this one. The tuple
   * comparison `(requested_at, id) < ($1, $2)` keeps the ordering
   * deterministic even when two requests share the same timestamp.
   */
  async countPendingAhead(requestedAt: Date, id: number): Promise<number> {
    const r = await this.client.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM device_requests
        WHERE status = 'pending'
          AND (requested_at, id) < ($1, $2)`,
      [requestedAt, id],
    );
    return Number(r.rows[0]?.count ?? '0');
  }

  /**
   * Administrator queue listing. The marbete public uid is joined in so
   * the operator can recognise the student; the marbete CODE is never
   * selected.
   */
  async list(filter: ListDeviceRequestsRepoFilter): Promise<{
    rows: DeviceRequestAdminRow[];
    total: number;
  }> {
    const params: unknown[] = [];
    let where = '';
    if (filter.status) {
      params.push(filter.status);
      where = `WHERE dr.status = $${params.length}`;
    }

    const countResult = await this.client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM device_requests dr ${where}`,
      params,
    );

    params.push(filter.limit, filter.offset);
    const r = await this.client.query<DeviceRequestAdminRow>(
      `SELECT dr.id, dr.request_id, dr.marbete_id, dr.student_id, dr.serial_number,
              dr.brand, dr.model, dr.os_version, dr.app_version, dr.status,
              dr.requested_at, dr.decided_at, dr.decided_by, dr.reject_reason,
              dr.reject_comment, m.public_uid AS marbete_public_uid
         FROM device_requests dr
         JOIN marbetes m ON m.id = dr.marbete_id
         ${where}
        ORDER BY dr.requested_at DESC, dr.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    return { rows: r.rows, total: Number(countResult.rows[0]?.count ?? '0') };
  }

  /**
   * Apply a decision to a `pending` request. The `status = 'pending'`
   * predicate makes the write a compare-and-set: a request that was
   * already decided returns `null` (the service turns that into a 409
   * conflict) and no row can be decided twice.
   */
  async decide(args: DeviceRequestDecisionArgs): Promise<DeviceRequestRow | null> {
    const r = await this.client.query<DeviceRequestRow>(
      `UPDATE device_requests
          SET status = CASE WHEN $2::text = 'approve' THEN 'approved'::device_request_status
                            ELSE 'rejected'::device_request_status END,
              decided_at = now(),
              decided_by = $3,
              reject_reason = CASE WHEN $2::text = 'approve' THEN NULL ELSE $4 END,
              reject_comment = CASE WHEN $2::text = 'approve' THEN NULL ELSE $5 END
        WHERE request_id = $1
          AND status = 'pending'
        RETURNING id, request_id, marbete_id, student_id, serial_number, brand, model,
                  os_version, app_version, status, requested_at, decided_at, decided_by,
                  reject_reason, reject_comment`,
      [
        args.requestId,
        args.decision,
        args.decidedBy,
        args.rejectReason,
        args.rejectComment,
      ],
    );
    return r.rows[0] ?? null;
  }
}
