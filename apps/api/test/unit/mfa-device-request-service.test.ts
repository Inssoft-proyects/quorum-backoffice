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
  approvedForMarbete?: DeviceRequestRow | null;
  assignment?: { id: number; marbete_id: number; student_id: number | null } | null;
  stateRow?: DeviceRequestRow | null;
  marbete?: MfaMarbeteRow | null;
  student?: MfaStudentRow | null;
  device?: MfaDeviceRow | null;
  rateAlwaysFails?: boolean;
}

function build(overrides: BuildOverrides = {}) {
  const inserts: unknown[] = [];
  const events: unknown[] = [];
  const keys: string[] = [];
  const maxes: number[] = [];
  let pending = overrides.pending ?? null;

  const repo: DeviceRequestRepoLike = {
    findPendingBySerial: jest.fn(async () => pending),
    expireStalePending: jest.fn(async () => overrides.stale ?? []),
    insert: jest.fn(async (args) => {
      inserts.push(args);
      const created = row({ status: args.status });
      pending = created;
      return created;
    }),
    findByRequestId: jest.fn(async () => overrides.stateRow ?? null),
    findApprovedBySerial: jest.fn(async () => overrides.approved ?? null),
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

  return { service, repo, lookup, inserts, events, keys, maxes };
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
