import type { DeviceRequestRow } from '../../src/repositories/pg-device-requests';
import type { MfaDeviceRow, MfaMarbeteRow, MfaStudentRow } from '../../src/repositories/pg-mfa-repo';
import { MfaDeviceRequestService, type DeviceRequestRepoLike, type MfaLookupRepoLike } from '../../src/services/mfa-device-request-service';

const CODE = 'DEVICE-REQUEST-CODE-123';
const SERIAL = 'SN-DEVICE-REQUEST-1';
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const requestedAt = new Date('2026-01-01T00:00:00.000Z');

function row(overrides: Partial<DeviceRequestRow> = {}): DeviceRequestRow {
  return { id: 1, request_id: REQUEST_ID, marbete_id: 7, student_id: 9, serial_number: SERIAL,
    brand: 'Samsung', model: 'X', os_version: '14', app_version: '1', status: 'pending',
    requested_at: requestedAt, decided_at: null, decided_by: null, reject_reason: null,
    reject_comment: null, ...overrides };
}
function marbete(overrides: Partial<MfaMarbeteRow> = {}): MfaMarbeteRow {
  return { id: 7, public_uid: 'm-public', status: 'active', assigned_student_id: 9,
    deleted_at: null, ...overrides };
}
function student(overrides: Partial<MfaStudentRow> = {}): MfaStudentRow {
  return { id: 9, canvas_user_id: 20, full_name: 'Test', email: 'test@example.test', sis_id: null,
    is_active: true, ...overrides };
}
function build(overrides: { row?: DeviceRequestRow | null; marbete?: MfaMarbeteRow | null;
  student?: MfaStudentRow | null; device?: MfaDeviceRow | null; rateOk?: boolean; rateAlwaysFails?: boolean } = {}) {
  const inserts: unknown[] = [];
  const sql: string[] = [];
  const sqlParams: unknown[][] = [];
  let pending = overrides.row ?? null;
  const repo: DeviceRequestRepoLike = {
    findPendingBySerial: jest.fn(async () => pending),
    findLatestApprovedBySerial: jest.fn(async (_serialNumber: string, _marbeteId: number) => null),
    insert: jest.fn(async (args) => { inserts.push(args); const created = row({ status: args.status }); pending = created; return created; }),
    findByRequestId: jest.fn(async () => overrides.row ?? null),
    countPending: jest.fn(async () => 4),
    countPendingAhead: jest.fn(async () => 2),
  };
  const lookup: MfaLookupRepoLike = {
    findMarbeteByCodeHash: jest.fn(async () => overrides.marbete === undefined ? marbete() : overrides.marbete),
    findStudentById: jest.fn(async () => overrides.student === undefined ? student() : overrides.student),
    findDeviceBySerialNumber: jest.fn(async () => overrides.device ?? null),
  };
  const pool = { query: jest.fn(async (query: string, params: unknown[] = []) => { sql.push(query); sqlParams.push(params); return { rows: [], rowCount: 1 }; }) };
  const keys: string[] = [];
  const maxes: number[] = [];
  const service = new MfaDeviceRequestService({ pool: pool as never,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    rateLimiter: { hit: async (key: string, max: number) => { keys.push(key); maxes.push(max); if (overrides.rateAlwaysFails) return { ok: false, remaining: 0, retryAfterSeconds: 27 }; return { ok: overrides.rateOk !== false || keys.length === 1, remaining: 1, retryAfterSeconds: 27 }; } },
    rateLimitPolicy: { marbeteMax: 5, ipMax: 200 },
    repoFactory: () => repo, lookupFactory: () => lookup });
  return { service, repo, lookup, inserts, sql, sqlParams, keys, maxes };
}
const input = { marbeteCode: CODE, serialNumber: SERIAL, brand: 'Samsung' };

 describe('MfaDeviceRequestService', () => {
  it('creates a pending request with its queue counters', async () => {
    const b = build();
    await expect(b.service.create(input, { ip: '192.0.2.1' })).resolves.toMatchObject({
      requestId: REQUEST_ID, status: 'pending', created: true, queueAhead: 2, queueTotal: 4,
    });
    expect(b.inserts).toHaveLength(1);
  });
  it('returns the existing same-marbete pending request without inserting', async () => {
    const b = build({ row: row() });
    await expect(b.service.create(input)).resolves.toMatchObject({ requestId: REQUEST_ID, status: 'pending', created: false });
    expect(b.inserts).toHaveLength(0);
  });
  it('conflicts when the pending serial belongs to another marbete', async () => {
    const b = build({ row: row({ marbete_id: 8 }) });
    await expect(b.service.create(input)).rejects.toMatchObject({ code: 'conflict', httpStatus: 409 });
  });
  it('returns approved for an already-authorized device without a pending insert', async () => {
    const device: MfaDeviceRow = { id: 3, serial_number: SERIAL, status: 'active', revoked_at: null };
    const b = build({ device });
    await expect(b.service.create(input)).resolves.toMatchObject({ status: 'approved', created: false });
    expect(b.inserts).toHaveLength(1);
    expect(b.inserts[0]).toMatchObject({ status: 'approved' });
  });
  it.each([
    ['missing marbete', { marbete: null }],
    ['inactive marbete', { marbete: marbete({ status: 'inactive' }) }],
    ['soft-deleted marbete', { marbete: marbete({ deleted_at: new Date() }) }],
  ])('denies %s as unknown', async (_label, overrides) => {
    const b = build(overrides as never);
    await expect(b.service.create(input)).rejects.toMatchObject({ code: 'deny.marbete_unknown', httpStatus: 401 });
  });
  it.each([
    ['unassigned marbete', { marbete: marbete({ assigned_student_id: null }) }],
    ['missing student', { student: null }],
    ['inactive student', { student: student({ is_active: false }) }],
  ])('denies %s as inactive', async (_label, overrides) => {
    const b = build(overrides as never);
    await expect(b.service.create(input)).rejects.toMatchObject({ code: 'deny.student_inactive', httpStatus: 401 });
  });
  it('charges both rate-limit keys and reports the retry delay when limited', async () => {
    const b = build({ rateOk: false });
    await expect(b.service.create(input, { ip: '192.0.2.1' })).rejects.toMatchObject({ code: 'rate_limited', httpStatus: 429, details: { retry_after_seconds: 27 } });
    expect(b.keys).toHaveLength(2);
  });
  it('charges BOTH limiter keys even when the first one is rejected', async () => {
    // A rejected request must not leave one of the two budgets
    // untouched: an order-dependent limiter would let a caller with a
    // hot marbete keep its IP budget intact for free.
    const b = build({ rateAlwaysFails: true });
    await expect(b.service.create(input, { ip: '192.0.2.1' })).rejects.toMatchObject({ code: 'rate_limited', httpStatus: 429 });
    expect(b.keys).toHaveLength(2);
    expect(b.keys[0]).toContain('mfa_device_request:marbete:');
    expect(b.keys[1]).toBe('mfa_device_request:ip:192.0.2.1');
  });
  it('charges both keys on a permitted request', async () => {
    const b = build();
    await b.service.create(input, { ip: '192.0.2.1' });
    expect(b.keys).toHaveLength(2);
    expect(b.keys[0]).toContain('mfa_device_request:marbete:');
    expect(b.keys[1]).toBe('mfa_device_request:ip:192.0.2.1');
  });
  it('applies a separate maximum per scope (marbete tight, IP wide)', async () => {
    // A classroom shares one NAT address: the per-IP budget must not be
    // as tight as the per-marbete one, or the sixth student of the
    // morning would answer 429.
    const b = build();
    await b.service.create(input, { ip: '192.0.2.1' });
    expect(b.maxes[0]).toBe(5);
    expect(b.maxes[1]).toBe(200);
  });
  it.each([['unknown', null]])('returns request_unknown for %s id', async (_label, found) => {
    const b = build({ row: found });
    await expect(b.service.getState(REQUEST_ID, SERIAL)).rejects.toMatchObject({ code: 'deny.request_unknown', httpStatus: 404 });
  });
  it('returns request_unknown when serial does not match', async () => {
    const b = build({ row: row() });
    await expect(b.service.getState(REQUEST_ID, 'SN-WRONG')).rejects.toMatchObject({ code: 'deny.request_unknown', httpStatus: 404 });
  });
  it('returns queue position for pending state', async () => {
    const b = build({ row: row() });
    await expect(b.service.getState(REQUEST_ID, SERIAL)).resolves.toMatchObject({ status: 'pending', queueAhead: 2, queueTotal: 4, decidedAt: null });
  });
  it('surfaces rejection details without queue fields for decided state', async () => {
    const b = build({ row: row({ status: 'rejected', decided_at: new Date(), reject_reason: 'reason', reject_comment: 'comment' }) });
    const state = await b.service.getState(REQUEST_ID, SERIAL);
    expect(state).toMatchObject({ status: 'rejected', rejectReason: 'reason', rejectComment: 'comment' });
    expect(state).not.toHaveProperty('queueAhead');
    expect(state).not.toHaveProperty('queueTotal');
  });
  it('writes a create audit action without raw marbete code or serial', async () => {
    const b = build();
    await b.service.create(input);
    const index = b.sql.findIndex((statement) => statement.includes('INSERT'));
    expect(index).toBeGreaterThanOrEqual(0);
    expect(b.sql[index]).toContain('INSERT INTO audit_log');
    expect(b.sqlParams[index]).toContain('device_request.create');
    const auditPayload = JSON.stringify(b.sqlParams[index]);
    expect(auditPayload).not.toContain(CODE);
    expect(auditPayload).not.toContain(SERIAL);
  });
});
