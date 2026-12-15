import { Pool } from 'pg';
import path from 'node:path';
import { buildApp } from '../../src/app';
import { migrate } from '../../src/migrations';
import type { OtpClient } from '../../src/services/otp-client';

const DB = process.env['DATABASE_URL_TEST'] ?? 'postgresql://websop:quorum_backoffice_dev@127.0.0.1:5432/quorum_backoffice_test';
const ENV: NodeJS.ProcessEnv = { NODE_ENV: 'test', LOG_LEVEL: 'error', API_PORT: '3099', API_HOST: '127.0.0.1', DATABASE_URL: DB,
  REDIS_URL: process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379', OTP_SERVICE_URL: 'http://127.0.0.1:65535',
  OTP_SERVICE_TOKEN: 'test-otp-token-1234567890', OTP_SERVICE_NAME: 'quorum-backoffice', CANVAS_PORTAL_API_URL: 'http://127.0.0.1:65535',
  CANVAS_PORTAL_API_TOKEN: 'test-canvas-token-1234567890', SESSION_SECRET: 'a'.repeat(64), SESSION_TTL_SECONDS: '3600',
  AUTH_COOKIE_NAME: 'sid', AUTH_COOKIE_SECURE: 'false' };
const OTP = '123456';
const OTP_ID = 'enrollment-test-otp';
const mockOtp: OtpClient = { verify: async () => ({ ok: true, otpId: OTP_ID }) } as unknown as OtpClient;

describe('device enrollment registration plane (HTTP + PostgreSQL)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let pool: Pool;
  const registroIds: string[] = [];
  const serials = [`ENROLL-${Date.now()}-A`, `ENROLL-${Date.now()}-B`, `BACKOFFICE-${Date.now()}`];
  const codes = Array.from({ length: 7 }, (_, i) => `SIS${(Date.now() + i).toString().slice(-6)}`);

  // `app` is typed loosely by the test builder, so `inject` resolves to the
  // callback overload and loses `statusCode`/`json()`. Awaiting it behind an
  // explicit response type keeps the assertions type-safe.
  interface InjectResponse {
    statusCode: number;
    body: string;
    headers: Record<string, string | string[] | undefined>;
    json: () => Record<string, unknown>;
  }
  const req = async (
    method: string,
    url: string,
    payload?: unknown,
    headers: Record<string, string> = {},
  ): Promise<InjectResponse> =>
    (await app.inject({
      method: method as 'GET' | 'POST' | 'DELETE' | 'PUT' | 'PATCH',
      url,
      headers: { ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    })) as unknown as InjectResponse;
  let admin: Record<string, string>;
  let otpHeaders: Record<string, string>;
  const issue = (max_equipos = 2) => req('POST', '/api/v1/dispositivos/registros', { max_equipos }, otpHeaders);

  let startedAt: Date;

  beforeAll(async () => {
    startedAt = new Date();
    pool = new Pool({ connectionString: DB, max: 4 });
    await pool.query(`DROP TABLE IF EXISTS device_enrollment_devices;
      DROP TABLE IF EXISTS device_assignments;
      DROP TABLE IF EXISTS device_enrollments;
      DROP TYPE IF EXISTS device_enrollment_status;
      DROP TYPE IF EXISTS device_assignment_status;
      DELETE FROM _migrations WHERE filename IN ('0026_device_enrollments.sql','0027_device_assignments.sql','0028_audit_action_device_registro.sql','0029_students_canvas_user_nullable.sql');`);
    await migrate({ pool, dir: path.resolve(__dirname, '..', '..', 'migrations') });
    app = await buildApp({ config: ENV });
    (app as unknown as { otpClient: OtpClient }).otpClient = mockOtp;
    (globalThis as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/v1/otps/verify')) return new Response(JSON.stringify({ id: OTP_ID, valid: true }), { status: 200 });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
  });

  afterAll(async () => {
    if (registroIds.length) {
      // Scoped to the window in which this suite ran: never delete audit rows
      // that pre-date it, even when they carry the same labels.
      await pool.query(
        `DELETE FROM audit_log
          WHERE occurred_at >= $1
            AND action IN ('dispositivo.registro_emitido','dispositivo.registrado','dispositivo.entregado','dispositivo.devuelto','dispositivo.entrega_reemplazada')`,
        [startedAt],
      );
      await pool.query('DELETE FROM device_assignments WHERE enrollment_id IN (SELECT id FROM device_enrollments WHERE registro_id = ANY($1::uuid[]))', [registroIds]);
      await pool.query('DELETE FROM device_assignments WHERE marbete_id IN (SELECT id FROM marbetes WHERE public_uid = ANY($1::text[]))', [codes]);
      await pool.query('DELETE FROM device_enrollment_devices WHERE enrollment_id IN (SELECT id FROM device_enrollments WHERE registro_id = ANY($1::uuid[]))', [registroIds]);
      await pool.query('DELETE FROM dispositivos WHERE serial_number = ANY($1::text[])', [serials]);
      await pool.query('DELETE FROM marbetes WHERE public_uid = ANY($1::text[])', [codes]);
      await pool.query('DELETE FROM device_enrollments WHERE registro_id = ANY($1::uuid[])', [registroIds]);
    }
    await app?.close();
    await pool?.end();
  });

  it('issues, redeems idempotently, delivers/races, returns, audits safely, and never touches the access queue', async () => {
    const beforeRequests = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM device_requests');
    const noSession = await req('POST', '/api/v1/dispositivos/registros', { max_equipos: 2 }, { 'content-type': 'application/json' });
    expect(noSession.statusCode).toBe(401);
    // A real operator session exercises the role boundary; x-test-actor is admin-only.
    const user = await pool.query<{ id: number }>(`INSERT INTO users (email, username, password_hash, role)
      VALUES ($1,$2,'unused','operator') RETURNING id`, [`enrollment-op-${Date.now()}@example.test`, `enrollment-op-${Date.now()}`]);
    const sessionId = `enrollment-session-${Date.now()}`;
    await pool.query('INSERT INTO sessions (id,user_id,expires_at,ip,user_agent) VALUES ($1,$2,now()+interval \'1 hour\',NULL,NULL)', [sessionId, user.rows[0]!.id]);
    const wrongRole = await req('POST', '/api/v1/dispositivos/registros', { max_equipos: 2 }, { cookie: `sid=${sessionId}`, 'x-otp-code': OTP, 'content-type': 'application/json' });
    expect(wrongRole.statusCode).toBe(403);
    const adminUser = await pool.query<{ id: number }>(`INSERT INTO users (email, username, password_hash, role)
      VALUES ($1,$2,'unused','admin') RETURNING id`, [`enrollment-admin-${Date.now()}@example.test`, `enrollment-admin-${Date.now()}`]);
    const adminSession = `enrollment-admin-session-${Date.now()}`;
    await pool.query('INSERT INTO sessions (id,user_id,expires_at,ip,user_agent) VALUES ($1,$2,now()+interval \'1 hour\',NULL,NULL)', [adminSession, adminUser.rows[0]!.id]);
    admin = { cookie: `sid=${adminSession}` };
    otpHeaders = { ...admin, 'x-otp-code': OTP, 'content-type': 'application/json' };
    const noOtp = await req('POST', '/api/v1/dispositivos/registros', { max_equipos: 2 }, admin);
    expect(noOtp.statusCode).toBe(400);
    const emitted = await issue(2);
    expect(emitted.statusCode).toBe(201);
    const { registro_id, expires_at, max_equipos } = emitted.json() as { registro_id: string; expires_at: string; max_equipos: number };
    registroIds.push(registro_id);
    expect(max_equipos).toBe(2);
    expect(new Date(expires_at).getTime()).toBeGreaterThan(Date.now());
    expect((await pool.query('SELECT max_equipos FROM device_enrollments WHERE registro_id=$1', [registro_id])).rowCount).toBe(1);

    const qr = await req('GET', `/api/v1/dispositivos/registros/${registro_id}/qr.svg`, undefined, admin);
    expect(qr.statusCode).toBe(200);
    expect(qr.headers['content-type']).toContain('image/svg+xml');
    expect(qr.body.startsWith('<svg')).toBe(true);
    const chainResp = await req('GET', `/api/v1/dispositivos/registros/${registro_id}/cadena`, undefined, admin);
    const chain = (chainResp.json() as { chain: string }).chain;

    const unknown = await req('POST', '/api/v1/dispositivos/registros/00000000-0000-4000-8000-000000000099/equipo', { chain, serial_number: serials[0] });
    expect(unknown.statusCode).toBe(401); expect(unknown.json()).toMatchObject({ code: 'deny.registro_unknown' });
    // A well-formed chain that is not the one this registro derives: this is the
    // case the contract describes (422 deny.cadena_invalida). A chain too short to
    // be a chain at all is rejected earlier, by the request schema (400).
    const forgedChain = `v1.1780000300.${'a'.repeat(64)}`;
    const forged = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/equipo`, { chain: forgedChain, serial_number: serials[0] });
    expect(forged.statusCode).toBe(422); expect(forged.json()).toMatchObject({ code: 'deny.cadena_invalida' });

    const malformed = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/equipo`, { chain: 'forged-chain', serial_number: serials[0] });
    expect(malformed.statusCode).toBe(400);
    const closed = await issue(1); const closedId = (closed.json() as { registro_id: string }).registro_id; registroIds.push(closedId);
    await req('POST', `/api/v1/dispositivos/registros/${closedId}/cerrar`, {}, otpHeaders);
    const closedChain = await req('GET', `/api/v1/dispositivos/registros/${closedId}/cadena`, undefined, admin);
    expect(closedChain.statusCode).toBe(410);
    // Closed/expired denial is checked before validating the chain.
    // A chain that satisfies the request schema, so the 410 comes from the
    // registro state and not from Zod.
    const expired = await req('POST', `/api/v1/dispositivos/registros/${closedId}/equipo`, { chain: forgedChain, serial_number: serials[0] });
    expect(expired.statusCode).toBe(410); expect(expired.json()).toMatchObject({ code: 'deny.registro_expirado' });

    const first = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/equipo`, { chain, serial_number: serials[0], brand: 'Apple', model: 'Tablet' });
    expect(first.statusCode).toBe(201);
    const replay = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/equipo`, { chain, serial_number: serials[0], brand: 'Apple', model: 'Tablet' });
    expect(replay.statusCode).toBe(200); expect(replay.json()).toMatchObject({ already_registered: true, registro: { equipos_registrados: 1, restantes: 1 } });
    expect((await pool.query('SELECT count(*)::int AS n FROM device_enrollment_devices WHERE enrollment_id=(SELECT id FROM device_enrollments WHERE registro_id=$1)', [registro_id])).rows[0]!.n).toBe(1);
    await req('POST', `/api/v1/dispositivos/registros/${registro_id}/equipo`, { chain, serial_number: serials[1] });
    const exhausted = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/equipo`, { chain, serial_number: `ENROLL-${Date.now()}-C` });
    expect(exhausted.statusCode).toBe(409); expect(exhausted.json()).toMatchObject({ code: 'deny.registro_agotado' });

    const student = await pool.query<{ id: number }>(`INSERT INTO students_cache (canvas_user_id,full_name,email,is_active,sis_id) VALUES ($1,'Enrollment student',$2,true,$3) RETURNING id`, [980000 + Math.floor(Math.random()*1000), `enrollment-${Date.now()}@example.test`, codes[0]]);
    const codeHash = require('node:crypto').createHash('sha256').update(codes[0]).digest('hex');
    await pool.query(`INSERT INTO marbetes (public_uid,code_hash,status,assigned_student_id,created_by,deleted_at,assigned_at) VALUES ($1,$2,'active',$3,'test',NULL,now())`, [codes[0], codeHash, student.rows[0]!.id]);
    const unregisteredSerial = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/asignacion`, { chain, serial_number: 'never-registered', marbete_code: codes[0] });
    expect(unregisteredSerial.statusCode).toBe(403); expect(unregisteredSerial.json()).toMatchObject({ code: 'deny.serial_fuera_del_registro' });
    const enrollmentReplacementStudent = await pool.query<{ id: number }>(
      `INSERT INTO students_cache (canvas_user_id,full_name,email,is_active,sis_id) VALUES ($1,'Enrollment replacement',$2,true,$3) RETURNING id`,
      [983000 + Math.floor(Math.random()*1000), `enrollment-replacement-${Date.now()}@example.test`, codes[1]],
    );
    const enrollmentReplacementHash = require('node:crypto').createHash('sha256').update(codes[1]).digest('hex');
    await pool.query(`INSERT INTO marbetes (public_uid,code_hash,status,assigned_student_id,created_by,deleted_at,assigned_at) VALUES ($1,$2,'active',$3,'test',NULL,now())`, [codes[1], enrollmentReplacementHash, enrollmentReplacementStudent.rows[0]!.id]);
    const deliveryArgs = { chain, serial_number: serials[0], marbete_code: codes[0] };
    const deliveries = await Promise.all([req('POST', `/api/v1/dispositivos/registros/${registro_id}/asignacion`, deliveryArgs), req('POST', `/api/v1/dispositivos/registros/${registro_id}/asignacion`, deliveryArgs)]);
    // The invariant that matters is the database one: exactly ONE current
    // delivery survives the race. Which caller wins is up to the scheduler, so
    // the loser is allowed to be 200 (it saw the winner's row and reported it as
    // already_assigned) or 409 (it lost the unique-index insert). Both are the
    // documented contract; two 201s would mean the slot was sold twice.
    const statuses = deliveries.map((r) => r.statusCode).sort();
    expect(statuses.filter((code) => code === 201)).toHaveLength(1);
    expect(statuses.filter((code) => code !== 201).every((code) => code === 200 || code === 409)).toBe(true);

    const current = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM device_assignments WHERE estado='entregado' AND devuelto_en IS NULL`);
    expect(Number(current.rows[0]!.n)).toBe(1);
    const deviceIdForEnrollment = (await pool.query<{ id: number }>('SELECT id FROM dispositivos WHERE serial_number=$1', [serials[0]])).rows[0]!.id;
    const enrollmentPrior = (await pool.query<{ id: number }>(`SELECT id FROM device_assignments WHERE dispositivo_id=$1 AND estado='entregado'`, [deviceIdForEnrollment])).rows[0]!;
    const enrollmentReplacement = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/asignacion`, { chain, serial_number: serials[0], marbete_code: codes[1] });
    expect(enrollmentReplacement.statusCode).toBe(201);
    const enrollmentNextId = (enrollmentReplacement.json() as { asignacion: { id: number } }).asignacion.id;
    expect((await pool.query(`SELECT id FROM device_assignments WHERE id=$1 AND estado='devuelto' AND motivo_devolucion='replaced' AND devuelto_en IS NOT NULL`, [enrollmentPrior.id])).rowCount).toBe(1);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM device_assignments WHERE dispositivo_id=$1 AND estado='entregado'`, [deviceIdForEnrollment])).rows[0]!.n)).toBe(1);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action='dispositivo.devuelto' AND entity_id=$1`, [String(enrollmentPrior.id)])).rows[0]!.n)).toBe(1);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action='dispositivo.entrega_reemplazada' AND entity_id=$1 AND otp_id IS NULL`, [String(enrollmentNextId)])).rows[0]!.n)).toBe(1);
    const unchangedEnrollment = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/asignacion`, { chain, serial_number: serials[0], marbete_code: codes[1] });
    expect(unchangedEnrollment.statusCode).toBe(200);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM device_assignments WHERE dispositivo_id=$1`, [deviceIdForEnrollment])).rows[0]!.n)).toBe(2);
    const secondDeviceForEnrollment = (await pool.query<{ id: number }>('SELECT id FROM dispositivos WHERE serial_number=$1', [serials[1]])).rows[0]!.id;
    const noCurrentEnrollment = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/asignacion`, { chain, serial_number: serials[1], marbete_code: codes[6] });
    expect(noCurrentEnrollment.statusCode).toBe(201);
    const beforeEnrollmentConflict = await pool.query(`SELECT id,estado,devuelto_en FROM device_assignments WHERE dispositivo_id=$1 ORDER BY id`, [secondDeviceForEnrollment]);
    const conflictEnrollment = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/asignacion`, { chain, serial_number: serials[1], marbete_code: codes[1] });
    expect(conflictEnrollment.statusCode).toBe(409);
    expect(conflictEnrollment.json()).toMatchObject({ code: 'deny.marbete_ya_asignado' });
    expect(await pool.query(`SELECT id,estado,devuelto_en FROM device_assignments WHERE dispositivo_id=$1 ORDER BY id`, [secondDeviceForEnrollment])).toEqual(beforeEnrollmentConflict);
    const secondDevice = await pool.query<{ id: number }>('SELECT id FROM dispositivos WHERE serial_number=$1', [serials[1]]);
    const conflict = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/asignacion`, { chain, serial_number: serials[1], marbete_code: codes[1] });
    expect(conflict.statusCode).toBe(409); expect(conflict.json()).toMatchObject({ code: 'deny.marbete_ya_asignado' });
    const returned = await req('DELETE', `/api/v1/dispositivos/${secondDevice.rows[0]!.id}/asignaciones/actual`, { reason: 'test return' }, otpHeaders);
    // Return the device that actually won the race, identified by current assignment.
    const winning = await pool.query<{ dispositivo_id: number }>(`SELECT dispositivo_id FROM device_assignments WHERE estado='entregado' AND devuelto_en IS NULL`);
    const returnWinner = returned.statusCode === 200 ? returned : await req('DELETE', `/api/v1/dispositivos/${winning.rows[0]!.dispositivo_id}/asignaciones/actual`, { reason: 'test return' }, otpHeaders);
    expect(returnWinner.statusCode).toBe(200); expect(returnWinner.json()).toMatchObject({ asignacion: { estado: 'devuelto' } });
    const redelivery = await req('POST', `/api/v1/dispositivos/registros/${registro_id}/asignacion`, deliveryArgs);
    expect(redelivery.statusCode).toBe(201);

    const replacementStudent = await pool.query<{ id: number }>(
      `INSERT INTO students_cache (canvas_user_id,full_name,email,is_active,sis_id) VALUES ($1,'Replacement student',$2,true,$3) RETURNING id`,
      [981000 + Math.floor(Math.random()*1000), `replacement-${Date.now()}@example.test`, codes[2]],
    );
    for (const i of [2, 3, 4]) {
      const holder = i === 2 ? replacementStudent : await pool.query<{ id: number }>(
        `INSERT INTO students_cache (canvas_user_id,full_name,email,is_active,sis_id) VALUES ($1,'Replacement student',$2,true,$3) RETURNING id`,
        [982000 + Math.floor(Math.random()*1000), `replacement-${Date.now()}-${i}@example.test`, codes[i]],
      );
      const hash = require('node:crypto').createHash('sha256').update(codes[i]).digest('hex');
      await pool.query(`INSERT INTO marbetes (public_uid,code_hash,status,assigned_student_id,created_by,deleted_at,assigned_at) VALUES ($1,$2,'active',$3,'test',NULL,now())`, [codes[i], hash, holder.rows[0]!.id]);
    }
    const deviceId = (await pool.query<{ id: number }>('SELECT id FROM dispositivos WHERE serial_number=$1', [serials[0]])).rows[0]!.id;
    const prior = (await pool.query<{ id: number }>(`SELECT id FROM device_assignments WHERE dispositivo_id=$1 AND estado='entregado'`, [deviceId])).rows[0]!;
    const replaced = await req('POST', `/api/v1/dispositivos/${deviceId}/asignaciones`, { marbete_code: codes[2] }, otpHeaders);
    expect(replaced.statusCode).toBe(201);
    const nextId = (replaced.json() as { asignacion: { id: number } }).asignacion.id;
    expect((await pool.query(`SELECT id FROM device_assignments WHERE id=$1 AND estado='devuelto' AND motivo_devolucion='replaced' AND devuelto_en IS NOT NULL AND devuelto_por=$2`, [prior.id, String(adminUser.rows[0]!.id)])).rowCount).toBe(1);
    expect((await pool.query(`SELECT id FROM device_assignments WHERE id=$1 AND dispositivo_id=$2 AND marbete_id=(SELECT id FROM marbetes WHERE public_uid=$3) AND estado='entregado'`, [nextId, deviceId, codes[2]])).rowCount).toBe(1);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM device_assignments WHERE dispositivo_id=$1 AND estado='entregado'`, [deviceId])).rows[0]!.n)).toBe(1);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action='dispositivo.devuelto' AND entity_id=$1`, [String(prior.id)])).rows[0]!.n)).toBe(1);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action='dispositivo.entrega_reemplazada' AND entity_id=$1`, [String(nextId)])).rows[0]!.n)).toBe(1);
    const history = await req('GET', `/api/v1/dispositivos/${deviceId}/asignaciones`, undefined, admin);
    expect(history.statusCode).toBe(200);
    expect(history.json()['items']).toEqual(expect.arrayContaining([expect.objectContaining({ id: prior.id, estado: 'devuelto' }), expect.objectContaining({ id: nextId, estado: 'entregado' })]));

    const replayReplacement = await req('POST', `/api/v1/dispositivos/${deviceId}/asignaciones`, { marbete_code: codes[2] }, otpHeaders);
    expect(replayReplacement.statusCode).toBe(200);
    expect(Number((await pool.query('SELECT count(*)::int AS n FROM device_assignments WHERE dispositivo_id=$1', [deviceId])).rows[0]!.n)).toBe(4);

    const otherDeviceId = (await pool.query<{ id: number }>('SELECT id FROM dispositivos WHERE serial_number=$1', [serials[1]])).rows[0]!.id;
    const otherDelivery = await req('POST', `/api/v1/dispositivos/${otherDeviceId}/asignaciones`, { marbete_code: codes[3] }, otpHeaders);
    expect(otherDelivery.statusCode).toBe(201);
    const beforeConflict = await pool.query(`SELECT id,estado,devuelto_en FROM device_assignments WHERE dispositivo_id=$1 ORDER BY id`, [deviceId]);
    const beforeAudit = Number((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action='dispositivo.devuelto'`)).rows[0]!.n);
    const conflictBackoffice = await req('POST', `/api/v1/dispositivos/${deviceId}/asignaciones`, { marbete_code: codes[3] }, otpHeaders);
    expect(conflictBackoffice.statusCode).toBe(409);
    expect(conflictBackoffice.json()).toMatchObject({ code: 'deny.marbete_ya_asignado' });
    expect(await pool.query(`SELECT id,estado,devuelto_en FROM device_assignments WHERE dispositivo_id=$1 ORDER BY id`, [deviceId])).toEqual(beforeConflict);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action='dispositivo.devuelto'`)).rows[0]!.n)).toBe(beforeAudit);

    await pool.query(`CREATE FUNCTION reject_test_assignment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.dispositivo_id = ${deviceId} THEN RAISE EXCEPTION 'forced assignment failure'; END IF; RETURN NEW; END $$`);
    await pool.query(`CREATE TRIGGER reject_test_assignment BEFORE INSERT ON device_assignments FOR EACH ROW EXECUTE FUNCTION reject_test_assignment()`);
    const failedReplacement = await req('POST', `/api/v1/dispositivos/${deviceId}/asignaciones`, { marbete_code: codes[4] }, otpHeaders);
    await pool.query('DROP TRIGGER reject_test_assignment ON device_assignments');
    await pool.query('DROP FUNCTION reject_test_assignment()');
    expect(failedReplacement.statusCode).toBe(500);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM device_assignments WHERE dispositivo_id=$1 AND estado='entregado' AND devuelto_en IS NULL`, [deviceId])).rows[0]!.n)).toBe(1);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE action='dispositivo.devuelto' AND entity_id=$1`, [String(nextId)])).rows[0]!.n)).toBe(0);
    const freshDevice = await pool.query<{ id: number }>(`INSERT INTO dispositivos (serial_number,brand,model,status,created_by,revoked_at) VALUES ($1,'Test','Device','active','test',NULL) RETURNING id`, [serials[2]]);
    const firstDelivery = await req('POST', `/api/v1/dispositivos/${freshDevice.rows[0]!.id}/asignaciones`, { marbete_code: codes[5] }, otpHeaders);
    expect(firstDelivery.statusCode).toBe(201);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM device_assignments WHERE dispositivo_id=$1 AND estado='entregado'`, [freshDevice.rows[0]!.id])).rows[0]!.n)).toBe(1);

    const raceAssignmentId = (firstDelivery.json() as { asignacion: { id: number } }).asignacion.id;
    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM device_assignments WHERE id=$1 FOR UPDATE', [raceAssignmentId]);
    await blocker.query(`UPDATE device_assignments SET estado='devuelto',devuelto_en=now(),devuelto_por='race-test',motivo_devolucion='replaced' WHERE id=$1`, [raceAssignmentId]);
    const racingDelivery = req('POST', `/api/v1/dispositivos/${freshDevice.rows[0]!.id}/asignaciones`, { marbete_code: codes[4] }, otpHeaders);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await blocker.query('COMMIT');
    blocker.release();
    const raceResponse = await racingDelivery;
    expect(raceResponse.statusCode).toBe(201);
    expect(Number((await pool.query(`SELECT count(*)::int AS n FROM device_assignments WHERE dispositivo_id=$1 AND estado='entregado'`, [freshDevice.rows[0]!.id])).rows[0]!.n)).toBe(1);

    // Counted only inside this suite's window, so rows written by other suites
    // (or by a previous run) can never make the expectation pass or fail.
    for (const label of ['dispositivo.registro_emitido','dispositivo.registrado','dispositivo.entregado','dispositivo.devuelto']) {
      const count = await pool.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM audit_log WHERE action=$1 AND occurred_at >= $2',
        [label, startedAt],
      );
      expect(Number(count.rows[0]!.n)).toBeGreaterThan(0);
    }
    // `audit_log` stores the payload in `after_jsonb`; there is no `metadata` column.
    const leaks = await pool.query<{ payload: unknown }>(`SELECT after_jsonb AS payload FROM audit_log WHERE action IN ('dispositivo.registro_emitido','dispositivo.registrado','dispositivo.entregado','dispositivo.devuelto') AND occurred_at >= $1`, [startedAt]);
    const encoded = JSON.stringify(leaks.rows);
    for (const secret of [...serials, ...codes]) expect(encoded).not.toContain(secret);
    // A device already registered under an earlier registro can be registered
    // again from a NEW one (a later lote, a support re-registration): the link
    // moves forward instead of exploding on the one-registro-per-device index.
    const second = await issue(1);
    expect(second.statusCode).toBe(201);
    const secondRegistro = second.json()['registro_id'] as string;
    registroIds.push(secondRegistro);
    const secondChain = (
      await req('GET', `/api/v1/dispositivos/registros/${secondRegistro}/cadena`, undefined, admin)
    ).json()['chain'] as string;
    const reRegistered = await req('POST', `/api/v1/dispositivos/registros/${secondRegistro}/equipo`, {
      chain: secondChain,
      serial_number: serials[0],
    });
    expect(reRegistered.statusCode).toBe(201);
    expect(reRegistered.json()).toMatchObject({ registro: { equipos_registrados: 1 } });

    const afterRequests = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM device_requests');
    expect(afterRequests.rows[0]!.n).toBe(beforeRequests.rows[0]!.n);
    await pool.query('DELETE FROM sessions WHERE id=$1', [sessionId]);
    await pool.query('DELETE FROM users WHERE id=$1', [user.rows[0]!.id]);
    await pool.query('DELETE FROM students_cache WHERE id=$1', [student.rows[0]!.id]);
    await pool.query(`DELETE FROM students_cache WHERE email LIKE 'replacement-%@example.test'`);
  });
});
