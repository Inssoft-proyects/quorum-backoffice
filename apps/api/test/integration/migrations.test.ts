/**
 * WU2 integration tests:
 *   1. Runner is idempotent (re-runs apply zero migrations)
 *   2. All four tables exist with expected columns
 *   3. audit_log is append-only: UPDATE/DELETE from a non-owner role fails
 *   4. marbetes one-active-per-student constraint holds
 *
 * Uses quorum_backoffice_test (auto-created by scripts/dev-bootstrap.sh).
 * Test cleanup drops the tables + _migrations between runs so this is safe.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Pool } from 'pg';
import { migrate, ensureMigrationsTable } from '../../src/migrations';

const TEST_DATABASE_URL =
  process.env['DATABASE_URL_TEST'] ??
  'postgresql://websop:quorum_backoffice_dev@127.0.0.1:5432/quorum_backoffice_test';

const MIGRATIONS_DIR = path.resolve(__dirname, '..', '..', 'migrations');

describe('migrations runner (integration, real PG)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 4 });
    await ensureMigrationsTable(pool);
    // Clean before each test run so re-runs are deterministic.
    await pool.query(`
      DROP TABLE IF EXISTS device_enrollment_devices CASCADE;
      DROP TABLE IF EXISTS device_enrollments CASCADE;
      DROP TABLE IF EXISTS device_assignments CASCADE;
      DROP TABLE IF EXISTS push_installations CASCADE;
      DROP TABLE IF EXISTS push_occurrences CASCADE;
      DROP TABLE IF EXISTS push_notice_audit CASCADE;
      DROP TABLE IF EXISTS push_reminder_jobs CASCADE;
      DROP TABLE IF EXISTS push_deliveries CASCADE;
      DROP TABLE IF EXISTS device_requests CASCADE;
      DROP TABLE IF EXISTS audit_log CASCADE;
      DROP TABLE IF EXISTS dispositivos CASCADE;
      DROP TABLE IF EXISTS marbetes CASCADE;
      DROP TABLE IF EXISTS sessions CASCADE;
      DROP TABLE IF EXISTS students_cache CASCADE;
      DROP TABLE IF EXISTS users CASCADE;
      DROP TYPE IF EXISTS device_enrollment_status CASCADE;
      DROP TYPE IF EXISTS device_assignment_status CASCADE;
      DROP TYPE IF EXISTS device_request_status CASCADE;
      DROP TYPE IF EXISTS audit_action CASCADE;
      DROP TYPE IF EXISTS dispositivo_status CASCADE;
      DROP TYPE IF EXISTS marbete_status CASCADE;
      DROP TYPE IF EXISTS user_role CASCADE;
      DELETE FROM _migrations;
    `);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('applies all migrations', async () => {
    const result = await migrate({ pool, dir: MIGRATIONS_DIR });
    expect(result.applied.sort()).toEqual([
      '0001_init.sql',
      '0002_marbetes.sql',
      '0003_dispositivos.sql',
      '0004_audit.sql',
      '0005_auth.sql',
      '0006_students_active.sql',
      '0007_audit_archival.sql',
      '0008_audit_action_reveal.sql',
      '0009_audit_action_bulk.sql',
      '0010_audit_action_otp_login.sql',
      '0011_backoffice_username.sql',
      '0012_otp_grants.sql',
      '0013_matriculas.sql',
      '0014_sequence_repair.sql',
      '0015_device_student_assignment.sql',
      '0016_audit_action_device_assignment.sql',
      '0017_mfa_sessions_kind.sql',
      '0018_audit_action_mfa_authenticate.sql',
      '0019_audit_action_mfa_consume.sql',
      '0020_students_sis_id.sql',
      '0021_audit_action_device_reactivate.sql',
      '0022_drop_device_assignment.sql',
      '0023_audit_action_auth_verify_service.sql',
      '0024_device_requests.sql',
      '0025_audit_action_device_request.sql',
      '0026_device_enrollments.sql',
      '0027_device_assignments.sql',
      '0028_audit_action_device_registro.sql',
      '0029_students_canvas_user_nullable.sql',
      '0030_mfa_session_device.sql',
      '0031_push_installations.sql',
      '0032_push_occurrences.sql',
      '0033_push_jobs.sql',
      '0034_push_deliveries.sql',
      '0035_push_delivery_retries.sql',
      '0036_device_requests_contract.sql',
      '0037_device_request_events_repair.sql',
      '0038_audit_action_device_purge.sql',
      '0039_audit_action_device_request_expire.sql',
      '0040_reconcile_device_request_single_approved.sql',
      '0041_push_occurrences_title.sql',
      '0042_device_requests_fcm_token.sql',
    ]);
    expect(result.skipped).toEqual([]);
  });

  it('is idempotent on second run', async () => {
    const result = await migrate({ pool, dir: MIGRATIONS_DIR });
    expect(result.applied).toEqual([]);
    expect(result.skipped.sort()).toEqual([
      '0001_init.sql',
      '0002_marbetes.sql',
      '0003_dispositivos.sql',
      '0004_audit.sql',
      '0005_auth.sql',
      '0006_students_active.sql',
      '0007_audit_archival.sql',
      '0008_audit_action_reveal.sql',
      '0009_audit_action_bulk.sql',
      '0010_audit_action_otp_login.sql',
      '0011_backoffice_username.sql',
      '0012_otp_grants.sql',
      '0013_matriculas.sql',
      '0014_sequence_repair.sql',
      '0015_device_student_assignment.sql',
      '0016_audit_action_device_assignment.sql',
      '0017_mfa_sessions_kind.sql',
      '0018_audit_action_mfa_authenticate.sql',
      '0019_audit_action_mfa_consume.sql',
      '0020_students_sis_id.sql',
      '0021_audit_action_device_reactivate.sql',
      '0022_drop_device_assignment.sql',
      '0023_audit_action_auth_verify_service.sql',
      '0024_device_requests.sql',
      '0025_audit_action_device_request.sql',
      '0026_device_enrollments.sql',
      '0027_device_assignments.sql',
      '0028_audit_action_device_registro.sql',
      '0029_students_canvas_user_nullable.sql',
      '0030_mfa_session_device.sql',
      '0031_push_installations.sql',
      '0032_push_occurrences.sql',
      '0033_push_jobs.sql',
      '0034_push_deliveries.sql',
      '0035_push_delivery_retries.sql',
      '0036_device_requests_contract.sql',
      '0037_device_request_events_repair.sql',
      '0038_audit_action_device_purge.sql',
      '0039_audit_action_device_request_expire.sql',
      '0040_reconcile_device_request_single_approved.sql',
      '0041_push_occurrences_title.sql',
      '0042_device_requests_fcm_token.sql',
    ]);
  });

  it('audit_action enum includes dispositivo.assign and dispositivo.unassign after 0016', async () => {
    // B2a: the device-assignment endpoint emits these two events; the
    // 0016 migration must extend the enum with both values, mirroring
    // the byte-for-byte labels in packages/shared/src/dto/audit.ts.
    const r = await pool.query<{ enum_label: string }>(
      "SELECT unnest(enum_range(NULL::audit_action))::text AS enum_label",
    );
    const labels = r.rows.map((row) => row.enum_label);
    expect(labels).toContain('dispositivo.assign');
    expect(labels).toContain('dispositivo.unassign');
  });

  it('audit_action enum includes dispositivo.reactivate after 0021', async () => {
    // Logical-delete model: the reactivation endpoint and the create-upsert
    // emit this event; the 0021 migration must extend the enum with the same
    // byte-for-byte label in packages/shared/src/dto/audit.ts.
    const r = await pool.query<{ enum_label: string }>(
      "SELECT unnest(enum_range(NULL::audit_action))::text AS enum_label",
    );
    const labels = r.rows.map((row) => row.enum_label);
    expect(labels).toContain('dispositivo.reactivate');
  });

  it('0022_drop_device_assignment drops the dispositivos.assigned_student_id column and its index', async () => {
    // Fase 2 / dispositivos-assignment-retirement. The migration
    // drops the FK column and the partial index added by 0015; the
    // marbete → student FK is INTENTIONALLY preserved.
    const col = await pool.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_name = 'dispositivos' AND column_name = 'assigned_student_id'`,
    );
    expect(col.rows).toHaveLength(0);

    const idx = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = 'idx_dispositivos_assigned_student_id'`,
    );
    expect(idx.rows).toHaveLength(0);

    // The marbete → student FK is INTENTIONALLY kept (it is the
    // spine of the MFA chain and is unrelated to the device
    // allowlist model).
    const marbeteCol = await pool.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_name = 'marbetes' AND column_name = 'assigned_student_id'`,
    );
    expect(marbeteCol.rows).toHaveLength(1);
  });

  it('0011_backoffice_username adds a nullable unique users.username column without backfill', async () => {
    // The migration must not infer usernames from email — production
    // username assignments are out of scope (see migration header).
    // Verify the column exists, is NULL-able, has a case-insensitive
    // partial unique index, and that no rows are pre-populated.
    const col = await pool.query<{
      column_name: string;
      is_nullable: string;
      data_type: string;
    }>(
      `SELECT column_name, is_nullable, data_type
         FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'username'`,
    );
    expect(col.rows).toHaveLength(1);
    expect(col.rows[0]?.is_nullable).toBe('YES');

    const idx = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = 'uq_users_username_lower'`,
    );
    expect(idx.rows.map((r) => r.indexname)).toContain('uq_users_username_lower');

    const count = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM users WHERE username IS NOT NULL`,
    );
    expect(Number(count.rows[0]?.count)).toBe(0);
  });

  it('creates expected tables including device_requests', async () => {
    const r = await pool.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename IN ('students_cache','marbetes','dispositivos','audit_log','device_requests') ORDER BY tablename",
    );
    expect(r.rows.map((row) => row.tablename)).toEqual([
      'audit_log',
      'device_requests',
      'dispositivos',
      'marbetes',
      'students_cache',
    ]);

    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'device_requests' ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'id', 'request_id', 'marbete_id', 'student_id', 'serial_number', 'brand', 'model',
      'os_version', 'app_version', 'status', 'requested_at', 'decided_at', 'decided_by',
      'reject_reason', 'reject_comment',
      // 0036_device_requests_contract.sql
      'expires_at', 'device_id', 'created_ip', 'trace_id', 'fcm_token',
    ]);

    const statuses = await pool.query<{ enum_label: string }>(
      "SELECT unnest(enum_range(NULL::device_request_status))::text AS enum_label",
    );
    expect(statuses.rows.map((row) => row.enum_label)).toEqual([
      'pending',
      'approved',
      'rejected',
      'expired',
    ]);

    const actions = await pool.query<{ enum_label: string }>(
      "SELECT unnest(enum_range(NULL::audit_action))::text AS enum_label",
    );
    const labels = actions.rows.map((row) => row.enum_label);
    expect(labels).toEqual(expect.arrayContaining([
      'device_request.create', 'device_request.approve', 'device_request.reject', 'device_request.expire',
    ]));
  });

  it('0026 creates the device enrollment plane and its idempotency spine', async () => {
    // The enrollment plane is SEPARATE from the access plane: these tables
    // must exist alongside `device_requests` without altering it.
    const tables = await pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename IN ('device_enrollments','device_enrollment_devices')
        ORDER BY tablename`,
    );
    expect(tables.rows.map((row) => row.tablename)).toEqual([
      'device_enrollment_devices',
      'device_enrollments',
    ]);

    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'device_enrollments'
        ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'id', 'registro_id', 'actor_id', 'role_at_issue', 'nonce', 'lote', 'status',
      'max_equipos', 'equipos_registrados', 'issued_at', 'expires_at', 'closed_at',
      'revoked_at', 'revoked_by',
    ]);

    const statuses = await pool.query<{ enum_label: string }>(
      "SELECT unnest(enum_range(NULL::device_enrollment_status))::text AS enum_label",
    );
    expect(statuses.rows.map((row) => row.enum_label)).toEqual(['open', 'closed', 'revoked']);

    const indexes = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'uq_device_enrollment_devices_pair',
            'uq_device_enrollment_devices_dispositivo',
            'idx_device_enrollments_open'
          )
        ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      'idx_device_enrollments_open',
      'uq_device_enrollment_devices_dispositivo',
      'uq_device_enrollment_devices_pair',
    ]);
  });

  it('0026 enforces the 1..50 quota bound at the database level', async () => {
    // D3: quota is per registro and bounded. The bound is a CHECK, so an
    // out-of-range value is rejected by PostgreSQL, not only by Zod.
    await expect(
      pool.query(
        `INSERT INTO device_enrollments (actor_id, role_at_issue, nonce, expires_at, max_equipos)
         VALUES ('t', 'admin', 'n', now() + interval '5 minutes', 51)`,
      ),
    ).rejects.toThrow(/chk_device_enrollments_max_equipos/);

    await expect(
      pool.query(
        `INSERT INTO device_enrollments (actor_id, role_at_issue, nonce, expires_at, max_equipos)
         VALUES ('t', 'admin', 'n', now() + interval '5 minutes', 0)`,
      ),
    ).rejects.toThrow(/chk_device_enrollments_max_equipos/);
  });

  it('0027 creates the delivery log with one current delivery per device and per marbete', async () => {
    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'device_assignments'
        ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'id', 'dispositivo_id', 'marbete_id', 'student_id', 'enrollment_id', 'estado',
      'entregado_en', 'entregado_por', 'alta_pendiente', 'devuelto_en', 'devuelto_por',
      'motivo_devolucion', 'created_at',
    ]);

    const statuses = await pool.query<{ enum_label: string }>(
      "SELECT unnest(enum_range(NULL::device_assignment_status))::text AS enum_label",
    );
    expect(statuses.rows.map((row) => row.enum_label)).toEqual(
      ['entregado', 'devuelto', 'perdido'],
    );

    const student = await pool.query<{ id: string }>(
      `INSERT INTO students_cache (canvas_user_id, full_name, email)
       VALUES (990027, 'T2 Student', 't2@example.test') RETURNING id`,
    );
    const studentId = student.rows[0]!.id;
    const marbeteA = await pool.query<{ id: string }>(
      `INSERT INTO marbetes (public_uid, code_hash, created_by)
       VALUES ('SIS990027A', repeat('a', 64), 'test') RETURNING id`,
    );
    const marbeteB = await pool.query<{ id: string }>(
      `INSERT INTO marbetes (public_uid, code_hash, created_by)
       VALUES ('SIS990027B', repeat('b', 64), 'test') RETURNING id`,
    );
    const deviceA = await pool.query<{ id: string }>(
      `INSERT INTO dispositivos (serial_number, created_by)
       VALUES ('T2-SERIAL-A', 'test') RETURNING id`,
    );
    const deviceB = await pool.query<{ id: string }>(
      `INSERT INTO dispositivos (serial_number, created_by)
       VALUES ('T2-SERIAL-B', 'test') RETURNING id`,
    );
    const [marbeteAId, marbeteBId] = [marbeteA.rows[0]!.id, marbeteB.rows[0]!.id];
    const [deviceAId, deviceBId] = [deviceA.rows[0]!.id, deviceB.rows[0]!.id];

    const deliver = (dispositivoId: string, marbeteId: string) =>
      pool.query(
        `INSERT INTO device_assignments (dispositivo_id, marbete_id, student_id, entregado_por)
         VALUES ($1, $2, $3, 't2@example.test')`,
        [dispositivoId, marbeteId, studentId],
      );

    try {
      await deliver(deviceAId, marbeteAId);

      // The same device cannot hold two current deliveries.
      await expect(deliver(deviceAId, marbeteBId)).rejects.toThrow(
        /uq_device_assignments_current_dispositivo/,
      );
      // The same marbete cannot be handed out twice.
      await expect(deliver(deviceBId, marbeteAId)).rejects.toThrow(
        /uq_device_assignments_current_marbete/,
      );

      // Returning frees both slots: the marbete can be delivered again.
      await pool.query(
        `UPDATE device_assignments SET estado = 'devuelto', devuelto_en = now(),
                motivo_devolucion = 'T2 check' WHERE dispositivo_id = $1`,
        [deviceAId],
      );
      await expect(deliver(deviceBId, marbeteAId)).resolves.toBeDefined();

      // A return without a reason is rejected by the constraint, not only by Zod.
      await expect(
        pool.query(`UPDATE device_assignments SET estado = 'devuelto', devuelto_en = now()`),
      ).rejects.toThrow(/chk_device_assignments_returned_fields/);
    } finally {
      await pool.query('DELETE FROM device_assignments WHERE student_id = $1', [studentId]);
      await pool.query('DELETE FROM dispositivos WHERE id = ANY($1::bigint[])', [
        [deviceAId, deviceBId],
      ]);
      await pool.query('DELETE FROM marbetes WHERE id = ANY($1::bigint[])', [
        [marbeteAId, marbeteBId],
      ]);
      await pool.query('DELETE FROM students_cache WHERE id = $1', [studentId]);
    }
  });

  it('0028 adds the registration-plane audit labels and none of them reuse dispositivo.assign', async () => {
    // D10: the new flow gets its own five labels. Reusing the deprecated
    // access-binding labels would falsify the audit trail.
    const r = await pool.query<{ enum_label: string }>(
      "SELECT unnest(enum_range(NULL::audit_action))::text AS enum_label",
    );
    const labels = r.rows.map((row) => row.enum_label);
    expect(labels).toEqual(
      expect.arrayContaining([
        'dispositivo.registro_emitido',
        'dispositivo.registrado',
        'dispositivo.entregado',
        'dispositivo.devuelto',
        'dispositivo.entrega_reemplazada',
      ]),
    );
  });

  it('0029 makes canvas_user_id nullable while keeping both keys unique when present', async () => {
    // D7: a student identified only by the marbete SIS must be storable, and
    // the Canvas pairing key must stay unique when it exists.
    const col = await pool.query<{ is_nullable: string }>(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_name = 'students_cache' AND column_name = 'canvas_user_id'`,
    );
    expect(col.rows[0]?.is_nullable).toBe('YES');

    // The whole-column UNIQUE constraint is deliberately KEPT: it is the
    // foreign-key target of sessions.canvas_user_id, PostgreSQL does not accept
    // a partial unique index there, and NULLs are distinct in a UNIQUE
    // constraint anyway. Dropping or replacing it would break `sessions`.
    const constraint = await pool.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'students_cache'::regclass
          AND conname = 'students_cache_canvas_user_id_key'`,
    );
    expect(constraint.rows).toHaveLength(1);

    const sessionsFk = await pool.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'sessions'::regclass
          AND conname = 'sessions_canvas_user_id_fkey'`,
    );
    expect(sessionsFk.rows).toHaveLength(1);

    const insertSisOnly = (sisId: string) =>
      pool.query(
        `INSERT INTO students_cache (canvas_user_id, sis_id, full_name)
         VALUES (NULL, $1, 'SIS only student')`,
        [sisId],
      );

    try {
      // Two SIS-only students coexist: NULL never collides with NULL.
      await expect(insertSisOnly('SIS-D7-A')).resolves.toBeDefined();
      await expect(insertSisOnly('SIS-D7-B')).resolves.toBeDefined();

      // The SIS stays unique when present (0020 kept working).
      await expect(insertSisOnly('SIS-D7-A')).rejects.toThrow(/uq_students_sis_id/);

      // The Canvas key stays unique when present.
      await pool.query(
        `INSERT INTO students_cache (canvas_user_id, full_name) VALUES (880029, 'canvas A')`,
      );
      await expect(
        pool.query(
          `INSERT INTO students_cache (canvas_user_id, full_name) VALUES (880029, 'canvas B')`,
        ),
      ).rejects.toThrow(/students_cache_canvas_user_id_key/);
    } finally {
      await pool.query(
        `DELETE FROM students_cache WHERE sis_id LIKE 'SIS-D7-%' OR canvas_user_id = 880029`,
      );
    }
  });

  it('audit_log UPDATE/DELETE revoked from PUBLIC in ACL', async () => {
    // Verify via pg_class.relacl: a PUBLIC entry would show as "=arw...".
    // After REVOKE PUBLIC, only the owner should appear.
    const r = await pool.query<{ relacl: unknown }>(
      "SELECT relacl FROM pg_class WHERE relname='audit_log' AND relnamespace='public'::regnamespace",
    );
    expect(r.rows).toHaveLength(1);
    const acl = r.rows[0]?.relacl ?? [];
    const aclText = JSON.stringify(acl);
    expect(aclText).not.toMatch(/[{,]=/);
    expect(aclText).not.toMatch(/"=/);
  });

  it('audit_log rejects UPDATE and DELETE from a non-owner role', async () => {
    const roleName = 'qb_audit_reader_' + Math.random().toString(36).slice(2, 8);
    await pool.query(`CREATE ROLE ${roleName} NOSUPERUSER NOLOGIN`);
    await pool.query(`GRANT INSERT, SELECT ON audit_log TO ${roleName}`);
    try {
      const acl = await pool.query<{ has_update: boolean; has_delete: boolean }>(
        `SELECT has_table_privilege('${roleName}', 'audit_log', 'UPDATE') AS has_update,
                has_table_privilege('${roleName}', 'audit_log', 'DELETE') AS has_delete`,
      );
      const row = acl.rows[0];
      expect(row?.has_update).toBe(false);
      expect(row?.has_delete).toBe(false);
    } finally {
      await pool.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${roleName}`);
      await pool.query(`DROP ROLE IF EXISTS ${roleName}`);
    }
  });

  it('audit_log accepts INSERT (writes a row)', async () => {
    await pool.query(
      `INSERT INTO audit_log (actor_id, actor_email, action, entity_type, entity_id)
       VALUES ('test-user', 'test@quorum.local', 'marbete.create', 'marbete', 'm-TEST01')`,
    );
    const r = await pool.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM audit_log');
    expect(Number(r.rows[0]?.count)).toBeGreaterThanOrEqual(1);
  });

  it('marbetes enforces one-active-per-student', async () => {
    const s = await pool.query<{ id: string }>(
      `INSERT INTO students_cache (canvas_user_id, full_name, email) VALUES (99991, 'Test Student', 's@tests.local') RETURNING id`,
    );
    const studentId = s.rows[0]?.id;
    expect(studentId).toBeDefined();

    await pool.query(
      `INSERT INTO marbetes (public_uid, code_hash, assigned_student_id, created_by)
       VALUES ('m-TEST-A', $1, $2, 'tester')`,
      ['a'.repeat(64), studentId],
    );

    await expect(
      pool.query(
        `INSERT INTO marbetes (public_uid, code_hash, assigned_student_id, created_by)
         VALUES ('m-TEST-B', $1, $2, 'tester')`,
        ['b'.repeat(64), studentId],
      ),
    ).rejects.toThrow(/uq_marbete_active_per_student/);
  });

  it('rejects malformed code_hash', async () => {
    await expect(
      pool.query(
        `INSERT INTO marbetes (public_uid, code_hash, created_by) VALUES ('m-BAD', 'not-a-sha', 'tester')`,
      ),
    ).rejects.toThrow();
  });
});

describe('migrations runner — empty directory (unit)', () => {
  it('returns empty result for empty dir', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-mig-'));
    try {
      const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 2 });
      try {
        await ensureMigrationsTable(pool);
        const r = await migrate({ pool, dir: tmpDir });
        expect(r).toEqual({ applied: [], skipped: [] });
      } finally {
        await pool.end();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
