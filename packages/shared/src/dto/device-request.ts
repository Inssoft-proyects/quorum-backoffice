/**
 * Zod DTOs for the MFA device-request surface.
 *
 * The flow is the approved contract of `odd/tasks/mfa-device-requests-push.md`
 * (specs S3–S12): the mobile app asks to register the device it runs on, an
 * administrator decides from the backoffice, and the app polls the state.
 *
 *   1. `POST /api/v1/mfa/device-requests`
 *        body `{ marbete_code, serial_number, brand, model, os_version?,
 *        app_version? }` → 201 for a new request, 200 when the request already
 *        exists or when the device is already authorized.
 *   2. `GET /api/v1/mfa/device-requests/{request_id}?serial_number=…`
 *        → the state, bound to the device serial.
 *   3. Backoffice: `GET /api/v1/mfa/device-requests` (queue),
 *      `POST …/{request_id}/approve`, `POST …/{request_id}/reject`.
 *
 * Wire-contract notes:
 *
 *   - Every timestamp is UTC ISO 8601 ending in `Z`.
 *   - `expires_at` is `requested_at + 30 days` while the request is undecided,
 *     and `null` once a decision is recorded. A `pending` request past its
 *     expiry reads as `expired`.
 *   - `queue_ahead` / `queue_total` are always `null` in v1: the queue is a
 *     capability of a later version and the app hides the progress bar.
 *   - `reject_reason` / `reject_comment` are returned exactly as the operator
 *     wrote them, and only on a `rejected` request.
 *   - `deny.request_unknown` (404) is the "clean your local state" signal: the
 *     request does not exist, or it does not belong to the presented serial.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// DeviceRequestStatus (enum)
// ---------------------------------------------------------------------------
//
// Mirror of the Postgres `device_request_status` enum. `expired` is derived:
// a `pending` request past `expires_at` reads as `expired`, and it is written
// when a stale pending row would block a fresh request for the same serial.
export const DeviceRequestStatus = z.enum(['pending', 'approved', 'rejected', 'expired']);
export type DeviceRequestStatus = z.infer<typeof DeviceRequestStatus>;

/** The two terminal states an administrator can write. */
export const DeviceRequestDecisionStatus = z.enum(['approved', 'rejected']);
export type DeviceRequestDecisionStatus = z.infer<typeof DeviceRequestDecisionStatus>;

// ---------------------------------------------------------------------------
// Rejection catalogue (closed)
// ---------------------------------------------------------------------------
//
// The operator picks one code; the app renders `REJECT_REASON_TEXT[code]` and
// appends the operator's comment when there is one.
export const DeviceRequestRejectReason = z.enum([
  'datos_incorrectos',
  'dispositivo_no_corresponde',
  'alumno_inactivo',
  'dispositivo_reportado',
  'otro',
]);
export type DeviceRequestRejectReason = z.infer<typeof DeviceRequestRejectReason>;

export const REJECT_REASON_TEXT: Record<DeviceRequestRejectReason, string> = {
  datos_incorrectos: 'Los datos del dispositivo no son correctos.',
  dispositivo_no_corresponde: 'El dispositivo no corresponde al marbete.',
  alumno_inactivo: 'El alumno no está activo.',
  dispositivo_reportado: 'El dispositivo está reportado.',
  otro: 'Ver comentario del administrador.',
};

/** Maximum length of the free-form operator comment. */
export const DEVICE_REQUEST_REJECT_COMMENT_MAX = 500;

// ---------------------------------------------------------------------------
// Field bounds (S3)
// ---------------------------------------------------------------------------
export const MARBETE_CODE_MIN = 8;
export const MARBETE_CODE_MAX = 128;
export const DEVICE_SERIAL_MIN = 3;
export const DEVICE_SERIAL_MAX = 128;
export const DEVICE_METADATA_MAX = 64;
export const DEVICE_VERSION_MAX = 32;

/**
 * A trimmed, bounded text field whose failure messages are user-facing Spanish
 * (S2/S5): the app shows `message` verbatim, so the reason has to name the
 * field in the operator's language.
 */
function requiredText(field: string, min: number, max: number) {
  return z
    .string({
      required_error: `El campo ${field} es obligatorio.`,
      invalid_type_error: `El campo ${field} debe ser texto.`,
    })
    .trim()
    .min(min, `El campo ${field} debe tener al menos ${min} caracteres.`)
    .max(max, `El campo ${field} debe tener como máximo ${max} caracteres.`);
}

function optionalText(field: string, max: number) {
  return z
    .string({ invalid_type_error: `El campo ${field} debe ser texto.` })
    .trim()
    .max(max, `El campo ${field} debe tener como máximo ${max} caracteres.`)
    .optional();
}

// ---------------------------------------------------------------------------
// DEVICE_REQUEST_DECISION_OTP_SCOPE
// ---------------------------------------------------------------------------
//
// The scope the administrator decision verifies the operator OTP against in
// the quorum-otp service. It is a distinct scope (not a reuse of
// `dispositivo.create`) because the decision is a privileged action on the
// queue, and the audit trail must tell "approved a device request" from
// "created a device row".
export const DEVICE_REQUEST_DECISION_OTP_SCOPE = 'device_request.decide';

// ---------------------------------------------------------------------------
// CreateDeviceRequestBody (S3)
// ---------------------------------------------------------------------------
//
// `serial_number` is trimmed ONLY: it must reach `/mfa/get-subject` and
// `/mfa/authenticate` byte-identical, so no lowercasing and no prefix.
export const CreateDeviceRequestBody = z.object({
  marbete_code: requiredText('marbete_code', MARBETE_CODE_MIN, MARBETE_CODE_MAX),
  serial_number: requiredText('serial_number', DEVICE_SERIAL_MIN, DEVICE_SERIAL_MAX),
  brand: requiredText('brand', 1, DEVICE_METADATA_MAX),
  model: requiredText('model', 1, DEVICE_METADATA_MAX),
  os_version: optionalText('os_version', DEVICE_VERSION_MAX),
  app_version: optionalText('app_version', DEVICE_VERSION_MAX),
  fcm_token: z
    .string({ invalid_type_error: 'El campo fcm_token debe ser texto.' })
    .trim()
    .min(1, 'El campo fcm_token debe tener al menos 1 caracteres.')
    .max(4096, 'El campo fcm_token debe tener como máximo 4096 caracteres.')
    .optional(),
});
export type CreateDeviceRequestBody = z.infer<typeof CreateDeviceRequestBody>;

// ---------------------------------------------------------------------------
// DeviceRequestStateResponse (S4 / S6)
// ---------------------------------------------------------------------------
export const DeviceRequestStateResponse = z.object({
  request_id: z.string().uuid(),
  status: DeviceRequestStatus,
  requested_at: z.string().datetime(),
  decided_at: z.string().datetime().nullable().optional(),
  expires_at: z.string().datetime().nullable().optional(),
  queue_ahead: z.number().int().nonnegative().nullable().optional(),
  queue_total: z.number().int().nonnegative().nullable().optional(),
  reject_reason: z.string().nullable().optional(),
  reject_comment: z.string().nullable().optional(),
});
export type DeviceRequestStateResponse = z.infer<typeof DeviceRequestStateResponse>;

// ---------------------------------------------------------------------------
// DeviceRequestStateQuery (S6)
// ---------------------------------------------------------------------------
//
// `serial_number` is REQUIRED: the read is bound to the device that created the
// request. A `request_id` presented with a different serial resolves to
// `deny.request_unknown` (404), so the app cannot read another device's request.
export const DeviceRequestStateQuery = z.object({
  serial_number: requiredText('serial_number', DEVICE_SERIAL_MIN, DEVICE_SERIAL_MAX),
});
export type DeviceRequestStateQuery = z.infer<typeof DeviceRequestStateQuery>;

/**
 * The operator OTP travels in the `X-OTP-Code` header (the header used by every
 * other destructive surface). Declared so the generated OpenAPI document
 * publishes it; the runtime validation stays in the service.
 */
export const DeviceRequestOtpHeader = z.object({
  'x-otp-code': z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .pipe(z.string().length(6, 'otp_code must be 6 chars'))
    .optional(),
});
export type DeviceRequestOtpHeader = z.infer<typeof DeviceRequestOtpHeader>;

const OtpCodeBody = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(z.string().length(6, 'otp_code must be 6 chars'))
  .optional();

// ---------------------------------------------------------------------------
// Approve / reject bodies (S9 / S10)
// ---------------------------------------------------------------------------
export const DeviceRequestApproveBody = z.object({
  comment: z
    .string()
    .trim()
    .max(
      DEVICE_REQUEST_REJECT_COMMENT_MAX,
      `El campo comment debe tener como máximo ${DEVICE_REQUEST_REJECT_COMMENT_MAX} caracteres.`,
    )
    .optional(),
  otp_code: OtpCodeBody,
});
export type DeviceRequestApproveBody = z.infer<typeof DeviceRequestApproveBody>;

export const DeviceRequestRejectBody = z.object({
  reject_reason: DeviceRequestRejectReason,
  reject_comment: z
    .string()
    .trim()
    .max(
      DEVICE_REQUEST_REJECT_COMMENT_MAX,
      `El campo reject_comment debe tener como máximo ${DEVICE_REQUEST_REJECT_COMMENT_MAX} caracteres.`,
    )
    .optional(),
  otp_code: OtpCodeBody,
});
export type DeviceRequestRejectBody = z.infer<typeof DeviceRequestRejectBody>;

/**
 * The legacy single-route decision body. Kept exported while the backoffice UI
 * migrates to `/approve` + `/reject`.
 */
export const DeviceRequestDecisionBody = z.object({
  decision: z.enum(['approve', 'reject']),
  reject_reason: z.string().min(1).max(120).optional(),
  reject_comment: z.string().max(DEVICE_REQUEST_REJECT_COMMENT_MAX).optional(),
  otp_code: OtpCodeBody,
});
export type DeviceRequestDecisionBody = z.infer<typeof DeviceRequestDecisionBody>;

// ---------------------------------------------------------------------------
// ListDeviceRequestsFilter (administrator queue, S8)
// ---------------------------------------------------------------------------
export const DEVICE_REQUEST_PAGE_SIZE_DEFAULT = 20;
export const DEVICE_REQUEST_PAGE_SIZE_MAX = 100;

export const ListDeviceRequestsFilter = z.object({
  status: DeviceRequestStatus.optional(),
  marbete_code: z.string().trim().min(1).optional(),
  serial_number: z.string().trim().min(1).optional(),
  student_id: z.string().trim().min(1).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce
    .number()
    .int()
    .min(1)
    .max(
      DEVICE_REQUEST_PAGE_SIZE_MAX,
      `El campo page_size debe ser como máximo ${DEVICE_REQUEST_PAGE_SIZE_MAX}.`,
    )
    .default(DEVICE_REQUEST_PAGE_SIZE_DEFAULT),
});
export type ListDeviceRequestsFilter = z.infer<typeof ListDeviceRequestsFilter>;

// ---------------------------------------------------------------------------
// Administrator read models (S8)
// ---------------------------------------------------------------------------
//
// The queue carries the operational fields the student response deliberately
// omits. The marbete CODE is never exposed — only its public uid, and only when
// the operator needs it to recognise the student.
export const DeviceRequestAdminStudent = z.object({
  student_id: z.string(),
  name: z.string().nullable(),
  matricula: z.string().nullable(),
});
export type DeviceRequestAdminStudent = z.infer<typeof DeviceRequestAdminStudent>;

export const DeviceRequestAdminDevice = z.object({
  serial_number: z.string(),
  brand: z.string().nullable(),
  model: z.string().nullable(),
  os_version: z.string().nullable(),
  app_version: z.string().nullable(),
});
export type DeviceRequestAdminDevice = z.infer<typeof DeviceRequestAdminDevice>;

export const DeviceRequestAdminItem = z.object({
  request_id: z.string().uuid(),
  status: DeviceRequestStatus,
  requested_at: z.string().datetime(),
  decided_at: z.string().datetime().nullable(),
  expires_at: z.string().datetime().nullable(),
  decided_by: z.string().nullable(),
  reject_reason: z.string().nullable(),
  reject_comment: z.string().nullable(),
  marbete_public_uid: z.string().nullable(),
  student: DeviceRequestAdminStudent.nullable(),
  device: DeviceRequestAdminDevice,
});
export type DeviceRequestAdminItem = z.infer<typeof DeviceRequestAdminItem>;

export const DeviceRequestAdminListResponse = z.object({
  items: z.array(DeviceRequestAdminItem),
  page: z.number().int().positive(),
  page_size: z.number().int().positive(),
  total: z.number().int().nonnegative(),
});
export type DeviceRequestAdminListResponse = z.infer<typeof DeviceRequestAdminListResponse>;

// ---------------------------------------------------------------------------
// Decision responses (S9 / S10)
// ---------------------------------------------------------------------------
export const DeviceRequestDecisionResponse = z.object({
  request_id: z.string().uuid(),
  status: DeviceRequestDecisionStatus,
  requested_at: z.string().datetime(),
  decided_at: z.string().datetime().nullable(),
  decided_by: z.string().nullable(),
  expires_at: z.string().datetime().nullable(),
  reject_reason: z.string().nullable(),
  reject_comment: z.string().nullable(),
  dispositivo_id: z.number().int().positive().nullable(),
});
export type DeviceRequestDecisionResponse = z.infer<typeof DeviceRequestDecisionResponse>;
