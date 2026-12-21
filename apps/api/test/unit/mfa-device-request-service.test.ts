import type { DeviceRequestRow } from '../../src/repositories/pg-device-requests';
import type { MfaDeviceRow, MfaMarbeteRow, MfaStudentRow } from '../../src/repositories/pg-mfa-repo';
import {
  DEVICE_REQUEST_MESSAGES,
  MfaDeviceRequestService,
  type DeviceRequestRepoLike,
  type MfaLookupRepoLike,
} from '../../src/services/mfa-device-request-service';

const CODE = 'DEVICE-REQUEST-CODE-123';
const SERIAL = 'SN-DEVICE-REQUEST-1';
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const requestedAt = new Date('2026-01-01T00:00:00.000Z');
const expiresAt = new Date('2026-01-31T00:00:00.000Z');

function row(overrides: Partial<DeviceRequestRow> = {}): DeviceRequestRow {
  return {
    id: 1,
    request_id: REQUEST_ID,
    marbete_id: 7,
    student_id: 9,
    serial_number: SERIAL,
    brand: 'Samsung',
    model: 'SM-X200',
    os_version: '14',
    app_version: '0.4.0',
    status: 'pending',
    requested_at: requestedAt,
    expires_at: expiresAt,
    decided_at: null,
    decided_by: null,
    reject_reason: null,
    reject_comment: null,
    device_id: null,
    ...overrides,
  };
}

function marbete(overrides: Partial<MfaMarbeteRow> = {}): MfaMarbeteRow {
  return {
    id: 7,
    public_uid: 'm-public',
    status: 'active',
    assigned_student_id: 9,
    deleted_at: null,
    ...overrides,
  };
}

function student(overrides: Partial<MfaStudentRow> = {}): MfaStudentRow {
  return {
    id: 9,
    canvas_user_id: 20,
    full_name: 'Test',
    email: 'test@example.test',
    sis_id: null,
    is_active: true,
    ...overrides,
  };
}

function activeDevice(overrides: Partial<MfaDeviceRow> = {}): MfaDeviceRow {
  return { id: 55, serial_number: SERIAL, status: 'active', revoked_at: null, ...overrides };
}

interface BuildOverrides {
  pending?: DeviceRequestRow | null;
  stale?: DeviceRequestRow[];
  approved?: DeviceRequestRow | null;
  approvedRows?: DeviceRequestRow[];
  approvedForMarbete?: DeviceRequestRow | null;
  assignment?: { id: number; marbete_id: number; student_id: number | null } | null;
  stateRow?: DeviceRequestRow | null;
  marbete?: MfaMarbeteRow | null;
  student?: MfaStudentRow | null;
  device?: MfaDeviceRow | null;
  normalizedActiveDevice?: MfaDeviceRow | null;
  rateAlwaysFails?: boolean;
  decideReturnsNull?: boolean;
}

function build(overrides: BuildOverrides = {}) {
  const inserts: unknown[] = [];
  const events: unknown[] = [];
  const decides: unknown[] = [];
  const keys: string[] = [];
  const maxes: number[] = [];
  let pending = overrides.pending ?? null;
  /**
   * `device_requests` holds at most one live row per serial: the partial unique
   * index covers `pending` AND `approved` (migration 0036). The fake has to
   * model that conflict, otherwise it hides the production 500 the service
   * produces when it tries to insert an `approved` row over a live `pending`.
   */
  let liveBySerial: DeviceRequestRow | null = pending ?? overrides.approved ?? null;

  const repo: DeviceRequestRepoLike = {
    findPendingBySerial: jest.fn(async () => pending),
    updatePendingFcmToken: jest.fn(async () => undefined),
    lockSerial: jest.fn(async () => undefined),
    expireStalePending: jest.fn(async () => overrides.stale ?? []),
    insert: jest.fn(async (args) => {
      inserts.push(args);
      if (liveBySerial !== null) return null;
      const created = row({ status: args.status });
      if (args.status === 'pending') pending = created;
      liveBySerial = created;
      return created;
    }),
    decide: jest.fn(async (args) => {
      decides.push(args);
      if (overrides.decideReturnsNull) return null;
      if (pending === null || pending.request_id !== args.requestId) return null;
      const decided = row({
        ...pending,
        status: 'approved',
        decided_at: new Date('2026-01-25T00:00:00.000Z'),
        decided_by: args.decidedBy,
        device_id: args.dispositivoId,
      });
      pending = null;
      liveBySerial = decided;
      return decided;
    }),
    findByRequestId: jest.fn(async () => overrides.stateRow ?? null),
    findApprovedBySerial: jest.fn(async () => overrides.approved ?? null),
    expireApprovedBySerial: jest.fn(async (_serial, excludingStudentId) => {
      const candidates = overrides.approvedRows ?? (overrides.approved ? [overrides.approved] : []);
      const expired = candidates
        .filter((candidate) => candidate.status === 'approved' && candidate.student_id !== excludingStudentId)
        .map((candidate) => row({ ...candidate, status: 'expired' }));
      if (expired.length > 0) liveBySerial = null;
      return expired;
    }),
    findLatestApprovedBySerial: jest.fn(async () => overrides.approvedForMarbete ?? null),
    findCurrentAssignment: jest.fn(async () => overrides.assignment ?? null),
    insertEvent: jest.fn(async (args) => {
      events.push(args);
    }),
  };

  const lookup: MfaLookupRepoLike = {
    findMarbeteByCodeHash: jest.fn(async () =>
      overrides.marbete === undefined ? marbete() : overrides.marbete,
    ),
    findStudentById: jest.fn(async () =>
      overrides.student === undefined ? student() : overrides.student,
    ),
    findDeviceBySerialNumber: jest.fn(async () => overrides.device ?? null),
    findActiveDeviceByNormalizedSerial: jest.fn(
      async () => overrides.normalizedActiveDevice ?? overrides.device ?? null,
    ),
  };

  const pool = {
    query: jest.fn(async () => ({ rows: [], rowCount: 1 })),
  };

  const service = new MfaDeviceRequestService({
    pool: pool as never,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    rateLimiter: {
      hit: async (key: string, max: number) => {
        keys.push(key);
        maxes.push(max);
        if (overrides.rateAlwaysFails) {
          return { ok: false, remaining: 0, retryAfterSeconds: 27 };
        }
        return { ok: true, remaining: 1, retryAfterSeconds: 0 };
      },
    },
    rateLimitPolicy: { serialMax: 5, ipMax: 20, stateIpMax: 60 },
    repoFactory: () => repo,
    lookupFactory: () => lookup,
  });

  return { service, repo, lookup, inserts, events, decides, keys, maxes, pool };
}

const input = {
  marbeteCode: CODE,
  serialNumber: SERIAL,
  brand: 'Samsung',
  model: 'SM-X200',
  osVersion: '14',
  appVersion: '0.4.0',
};

describe('MfaDeviceRequestService.create', () => {
  it('expires a live approval for a revoked device and creates a pending request', async () => {
    const approved = row({ status: 'approved', marbete_id: 99, student_id: 999 });
    const b = build({ approved, device: activeDevice({ status: 'revoked', revoked_at: requestedAt }) });

    await expect(b.service.create(input)).resolves.toMatchObject({ status: 'pending', created: true });
    expect(b.repo.expireApprovedBySerial).toHaveBeenCalledWith(SERIAL);
    expect(b.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ requestId: approved.request_id, fromStatus: 'approved', toStatus: 'expired', actorId: 'marbete:m-public' }),
    ]));
  });

  it('expires every normalized approved row once without changing decision metadata', async () => {
    const decidedAtA = new Date('2025-12-01T00:00:00.000Z');
    const decidedAtB = new Date('2025-12-02T00:00:00.000Z');
    const approvedA = row({ id: 11, request_id: '00000000-0000-4000-8000-000000000011', status: 'approved', decided_at: decidedAtA, decided_by: 'admin-a' });
    const approvedB = row({ id: 12, request_id: '00000000-0000-4000-8000-000000000012', serial_number: ` ${SERIAL.toLowerCase()} `, status: 'approved', decided_at: decidedAtB, decided_by: 'admin-b' });
    const b = build({ approved: approvedA, approvedRows: [approvedA, approvedB] });

    await expect(b.service.create(input)).resolves.toMatchObject({ status: 'pending', created: true });
    expect(b.repo.expireApprovedBySerial).toHaveBeenCalledTimes(1);
    expect(b.repo.expireApprovedBySerial).toHaveBeenCalledWith(SERIAL);
    expect(b.events.filter((event) => (event as { toStatus: string }).toStatus === 'expired')).toEqual([
      expect.objectContaining({ requestId: approvedA.request_id, fromStatus: 'approved', toStatus: 'expired' }),
      expect.objectContaining({ requestId: approvedB.request_id, fromStatus: 'approved', toStatus: 'expired' }),
    ]);
    const auditCalls = (b.pool.query.mock.calls as unknown as Array<[string, unknown[]?]>).filter(
      ([sql, params]) => String(sql).includes('INSERT INTO audit_log') && params?.[2] === 'device_request.expire',
    );
    expect(auditCalls).toHaveLength(2);
    expect(auditCalls.map(([, params]) => params?.[4])).toEqual([approvedA.request_id, approvedB.request_id]);
    const expiredRows = (await jest.mocked(b.repo.expireApprovedBySerial).mock.results[0]!.value) as DeviceRequestRow[];
    expect(expiredRows.map(({ decided_at, decided_by }) => [decided_at, decided_by])).toEqual([
      [decidedAtA, 'admin-a'], [decidedAtB, 'admin-b'],
    ]);
  });

  it('keeps the approval when the exact device row is revoked but a differently cased active row exists', async () => {
    const approved = row({ status: 'approved', marbete_id: 99, student_id: 999 });
    const b = build({
      approved,
      device: activeDevice({ id: 54, status: 'revoked', revoked_at: requestedAt }),
      normalizedActiveDevice: activeDevice({ id: 56, serial_number: SERIAL.toLowerCase() }),
    });

    await expect(b.service.create(input)).rejects.toMatchObject({ code: 'deny.device_already_bound', httpStatus: 409 });
    expect(b.repo.expireApprovedBySerial).not.toHaveBeenCalled();
    expect(b.events.filter((event) => (event as { toStatus: string }).toStatus === 'expired')).toHaveLength(0);
  });

  it('expires only the other student approval when the assignment names this student as owner', async () => {
    const decidedAtOwn = new Date('2025-11-01T00:00:00.000Z');
    const decidedAtOther = new Date('2025-11-02T00:00:00.000Z');
    const own = row({ id: 21, request_id: '00000000-0000-4000-8000-000000000021', status: 'approved', student_id: 9, serial_number: ` ${SERIAL.toLowerCase()} `, decided_at: decidedAtOwn, decided_by: 'admin-own' });
    const other = row({ id: 22, request_id: '00000000-0000-4000-8000-000000000022', status: 'approved', student_id: 999, marbete_id: 99, decided_at: decidedAtOther, decided_by: 'admin-other' });
    const b = build({
      approved: other,
      approvedRows: [other, own],
      device: activeDevice(),
      assignment: { id: 5, marbete_id: 7, student_id: 9 },
    });

    await expect(b.service.create(input)).resolves.toMatchObject({ status: 'approved' });
    expect(b.repo.expireApprovedBySerial).toHaveBeenCalledWith(SERIAL, 9);
    const expiredRows = (await jest.mocked(b.repo.expireApprovedBySerial).mock.results[0]!.value) as DeviceRequestRow[];
    expect(expiredRows.map(({ request_id }) => request_id)).toEqual([other.request_id]);
    expect(expiredRows[0]!.decided_at).toEqual(decidedAtOther);
    expect(expiredRows[0]!.decided_by).toBe('admin-other');
  });

  it('creates a pending request and returns its expiry', async () => {
    const b = build();
    const result = await b.service.create(input, { ip: '192.0.2.1' });

    expect(result).toMatchObject({
      requestId: REQUEST_ID,
      status: 'pending',
      created: true,
      expiresAt,
    });
    expect(b.inserts).toHaveLength(1);
    expect(b.events).toEqual([
      expect.objectContaining({ toStatus: 'pending', fromStatus: null }),
    ]);
  });

  it('replaces the token on the matching live pending request without exposing it', async () => {
    const token = 'latest-private-fcm-token';
    const b = build({ pending: row({ fcm_token: 'old-token' }) });
    const result = await b.service.create({ ...input, fcmToken: token });

    expect(result).not.toHaveProperty('fcm_token');
    expect(b.repo.updatePendingFcmToken).toHaveBeenCalledWith(REQUEST_ID, 7, token);
    expect(JSON.stringify(b.events)).not.toContain(token);
    expect((b.pool.query.mock.calls as unknown as unknown[][]).flat().join(' ')).not.toContain(token);
  });

  it('answers 200 with the same request id for the same serial and marbete', async () => {
    const b = build({ pending: row() });
    const result = await b.service.create(input);

    expect(result).toMatchObject({ requestId: REQUEST_ID, status: 'pending', created: false });
    expect(b.inserts).toHaveLength(0);
  });

  it('rejects an unknown marbete with the contract message', async () => {
    const b = build({ marbete: null });
    await expect(b.service.create(input)).rejects.toMatchObject({
      code: 'deny.marbete_unknown',
      httpStatus: 401,
      message: DEVICE_REQUEST_MESSAGES.marbeteUnknown,
    });
  });

  it('rejects an inactive student with 403', async () => {
    const b = build({ student: student({ is_active: false }) });
    await expect(b.service.create(input)).rejects.toMatchObject({
      code: 'deny.student_inactive',
      httpStatus: 403,
      message: DEVICE_REQUEST_MESSAGES.studentInactive,
    });
  });

  it('rejects a serial already pending for another marbete', async () => {
    const b = build({ pending: row({ marbete_id: 8 }) });
    await expect(b.service.create(input)).rejects.toMatchObject({
      code: 'deny.serial_in_use',
      httpStatus: 409,
      message: DEVICE_REQUEST_MESSAGES.serialInUse,
    });
    expect(b.inserts).toHaveLength(0);
  });

  it('rejects a device already authorized for another student', async () => {
    const b = build({
      device: activeDevice(),
      approved: row({ status: 'approved', student_id: 999 }),
    });
    await expect(b.service.create(input)).rejects.toMatchObject({
      code: 'deny.device_already_bound',
      httpStatus: 409,
      message: DEVICE_REQUEST_MESSAGES.deviceAlreadyBound,
    });
  });

  it('keeps an active device approval when the request serial differs in casing', async () => {
    const approved = row({ status: 'approved', student_id: 9 });
    const b = build({ device: activeDevice(), approved, approvedForMarbete: approved });
    await expect(b.service.create({ ...input, serialNumber: `  ${SERIAL.toLowerCase()} ` })).resolves.toMatchObject({ status: 'approved' });
    expect(b.repo.expireApprovedBySerial).not.toHaveBeenCalled();
  });

  it('supersedes another student approval when assignment now belongs to this student', async () => {
    const approved = row({ status: 'approved', marbete_id: 99, student_id: 999 });
    const b = build({ device: activeDevice(), assignment: { id: 3, marbete_id: 7, student_id: 9 }, approved });
    await expect(b.service.create(input)).resolves.toMatchObject({ status: 'approved' });
    expect(b.repo.expireApprovedBySerial).toHaveBeenCalled();
    expect(b.events).toEqual(expect.arrayContaining([expect.objectContaining({ requestId: approved.request_id, fromStatus: 'approved', toStatus: 'expired' })]));
  });

  it('answers 200 approved when the device belongs to this student', async () => {
    const approved = row({ status: 'approved', decided_at: new Date('2026-01-02T00:00:00.000Z') });
    const b = build({ device: activeDevice(), approved, approvedForMarbete: approved });

    await expect(b.service.create(input)).resolves.toMatchObject({
      requestId: REQUEST_ID,
      status: 'approved',
      created: false,
      expiresAt: null,
    });
  });

  it('decides the live pending row when the device is already assigned to this student', async () => {
    // Production 500: the device is registered and assigned to this student, a
    // live `pending` row holds the serial, so the `approved` insert conflicts
    // with the partial unique index and the service answered `internal_error`.
    const b = build({
      device: activeDevice(),
      assignment: { id: 3, marbete_id: 7, student_id: 9 },
      pending: row({ marbete_id: 7 }),
    });

    await expect(b.service.create(input)).resolves.toMatchObject({
      requestId: REQUEST_ID,
      status: 'approved',
      created: false,
      expiresAt: null,
    });
    expect(b.inserts).toHaveLength(0);
    expect(b.decides).toEqual([
      expect.objectContaining({ requestId: REQUEST_ID, decision: 'approve', dispositivoId: 55 }),
    ]);
    expect(b.events).toEqual([
      expect.objectContaining({ fromStatus: 'pending', toStatus: 'approved' }),
    ]);
  });

  it('answers the live pending row when a registered device belongs to no student', async () => {
    // Enrollment/registro registers the device without writing an owner: there
    // is no `entregado` assignment and no approved request. The device is
    // therefore authorized for nobody, so the request must stay pending instead
    // of being auto-approved (and instead of the 500 the insert conflict caused).
    const b = build({ device: activeDevice(), pending: row({ marbete_id: 7 }) });

    await expect(b.service.create(input)).resolves.toMatchObject({
      requestId: REQUEST_ID,
      status: 'pending',
      created: false,
    });
    expect(b.inserts).toHaveLength(0);
    expect(b.decides).toHaveLength(0);
  });

  it('creates a pending request for a registered device that belongs to no student', async () => {
    // Previously this answered 200 `approved`: any student who knew the serial
    // of an unassigned registered device got it marked as authorized for them.
    const b = build({ device: activeDevice() });

    await expect(b.service.create(input)).resolves.toMatchObject({
      requestId: REQUEST_ID,
      status: 'pending',
      created: true,
    });
    expect(b.inserts).toEqual([expect.objectContaining({ status: 'pending' })]);
    expect(b.decides).toHaveLength(0);
  });

  it('rejects a live pending row of another marbete when the device is this student\u2019s', async () => {
    const b = build({
      device: activeDevice(),
      assignment: { id: 3, marbete_id: 7, student_id: 9 },
      pending: row({ marbete_id: 99 }),
    });

    await expect(b.service.create(input)).rejects.toMatchObject({
      code: 'deny.serial_in_use',
      httpStatus: 409,
      message: DEVICE_REQUEST_MESSAGES.serialInUse,
    });
    expect(b.decides).toHaveLength(0);
    expect(b.inserts).toHaveLength(0);
  });

  it('inserts an approved request when the owned device has no live request', async () => {
    const b = build({
      device: activeDevice(),
      assignment: { id: 3, marbete_id: 7, student_id: 9 },
    });

    await expect(b.service.create(input)).resolves.toMatchObject({
      status: 'approved',
      created: false,
      expiresAt: null,
    });
    expect(b.inserts).toEqual([expect.objectContaining({ status: 'approved' })]);
    expect(b.decides).toHaveLength(0);
  });

  it('answers the live row instead of a 500 when the decision loses the compare-and-set', async () => {
    // A concurrent caller decided the row first, so `decide` writes nothing and
    // there is no approved row to read. The create path must answer the live
    // request instead of `internal_error` 500.
    const b = build({
      device: activeDevice(),
      assignment: { id: 3, marbete_id: 7, student_id: 9 },
      pending: row({ marbete_id: 7 }),
      decideReturnsNull: true,
    });

    await expect(b.service.create(input)).resolves.toMatchObject({
      requestId: REQUEST_ID,
      status: 'pending',
      created: false,
    });
  });

  it('never answers another marbete\u2019s approval after a lost decision race', async () => {
    // The fallback must be scoped to this marbete: reading any approved row of
    // the serial could hand this student another student's request.
    const b = build({
      device: activeDevice(),
      assignment: { id: 3, marbete_id: 7, student_id: 9 },
      pending: row({ marbete_id: 7 }),
      decideReturnsNull: true,
      approved: row({ status: 'approved', marbete_id: 99, student_id: 999 }),
      approvedForMarbete: null,
    });

    await expect(b.service.create(input)).resolves.toMatchObject({
      requestId: REQUEST_ID,
      status: 'pending',
      created: false,
    });
  });

  it('expires a stale pending row before creating the new request', async () => {
    const stale = row({ request_id: '00000000-0000-4000-8000-0000000000aa' });
    const b = build({ stale: [stale] });

    const result = await b.service.create(input);

    expect(result.created).toBe(true);
    expect(b.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ requestId: stale.request_id, toStatus: 'expired' }),
        expect.objectContaining({ toStatus: 'pending' }),
      ]),
    );
  });

  it('charges the serial budget and the IP budget separately', async () => {
    const b = build();
    await b.service.create(input, { ip: '192.0.2.1' });

    expect(b.keys).toEqual([
      `mfa_device_request:serial:${SERIAL}`,
      'mfa_device_request:ip:192.0.2.1',
    ]);
    expect(b.maxes).toEqual([5, 20]);
  });

  it('answers rate_limited with the retry window when a budget is exhausted', async () => {
    const b = build({ rateAlwaysFails: true });
    await expect(b.service.create(input, { ip: '192.0.2.1' })).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
      message: DEVICE_REQUEST_MESSAGES.rateLimited,
      details: { retry_after_seconds: 27 },
    });
  });
});

describe('MfaDeviceRequestService.getState', () => {
  it('accepts the request when the serial differs only in casing and padding', async () => {
    // Serials are persisted exactly as received, so the state read must compare
    // normalized forms; an exact comparison answered 404 for the same device.
    const b = build({ stateRow: row() });
    await expect(b.service.getState(REQUEST_ID, `  ${SERIAL.toLowerCase()} `)).resolves.toMatchObject({
      requestId: REQUEST_ID,
      status: 'pending',
    });
  });

  it('reports expires_at while the request is pending', async () => {
    const b = build({ stateRow: row() });
    await expect(b.service.getState(REQUEST_ID, SERIAL)).resolves.toMatchObject({
      status: 'pending',
      expiresAt,
      decidedAt: null,
      rejectReason: null,
    });
  });

  it('reports expired for a pending request past its deadline', async () => {
    const b = build({ stateRow: row({ status: 'expired' }) });
    await expect(b.service.getState(REQUEST_ID, SERIAL)).resolves.toMatchObject({
      status: 'expired',
      expiresAt,
    });
  });

  it('reports the rejection verbatim and no expiry once decided', async () => {
    const b = build({
      stateRow: row({
        status: 'rejected',
        decided_at: new Date('2026-01-03T00:00:00.000Z'),
        reject_reason: 'dispositivo_no_corresponde',
        reject_comment: 'El modelo no coincide.',
      }),
    });
    await expect(b.service.getState(REQUEST_ID, SERIAL)).resolves.toMatchObject({
      status: 'rejected',
      expiresAt: null,
      rejectReason: 'dispositivo_no_corresponde',
      rejectComment: 'El modelo no coincide.',
    });
  });

  it('answers deny.request_unknown when the serial does not match', async () => {
    const b = build({ stateRow: row({ serial_number: 'OTHER-SERIAL' }) });
    await expect(b.service.getState(REQUEST_ID, SERIAL)).rejects.toMatchObject({
      code: 'deny.request_unknown',
      httpStatus: 404,
      message: DEVICE_REQUEST_MESSAGES.requestUnknown,
    });
  });

  it('charges the read budget per IP', async () => {
    const b = build({ stateRow: row() });
    await b.service.getState(REQUEST_ID, SERIAL, { ip: '192.0.2.9' });
    expect(b.keys).toEqual(['mfa_device_request_state:ip:192.0.2.9']);
    expect(b.maxes).toEqual([60]);
  });
});
