/**
 * Zod DTOs for the MFA device-request surface.
 *
 * The device-request flow is the student-facing half of the approved
 * device allowlist:
 *
 *   1. The mobile app POSTs `marbete_code` + `serial_number` (+ the
 *      device metadata it knows about) to
 *      `POST /api/v1/mfa/device-requests`.
 *   2. The backend creates a `pending` request row and answers 201 with
 *      the queue position, or 200 when the request already exists
 *      (idempotent) or when the device is already authorized.
 *   3. An administrator approves or rejects the request from the
 *      backoffice; the app polls
 *      `GET /api/v1/mfa/device-requests/{request_id}?serial_number=…`
 *      and reads the decision.
 *
 * Wire-contract notes:
 *
 *   - `queue_ahead` / `queue_total` are OPTIONAL. The queue is a global
 *     FIFO over the `pending` rows, so a decided request has no
 *     position to report; the app hides the progress bar when the
 *     fields are absent.
 *   - `reject_reason` / `reject_comment` are already redacted by the
 *     administrator before they are stored: the API never rewrites
 *     them, it returns exactly what the operator wrote.
 *   - `deny.request_unknown` (404) is the "clean your local state"
 *     signal: the request does not exist, or it does not belong to the
 *     `serial_number` presented in the query string.
 *
 * The `deny.*` labels themselves live in the shared taxonomy
 * (`dto/access-decision.ts` → `DenialCode`) so every surface of the
 * suite shares one vocabulary.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// DeviceRequestStatus (enum)
// ---------------------------------------------------------------------------
//
// Mirror of the Postgres `device_request_status` enum. `pending` is the
// only state a request can be in when it is created; `approved` and
// `rejected` are terminal states written by the administrator decision.
export const DeviceRequestStatus = z.enum(['pending', 'approved', 'rejected']);
export type DeviceRequestStatus = z.infer<typeof DeviceRequestStatus>;

// ---------------------------------------------------------------------------
// DEVICE_REQUEST_DECISION_OTP_SCOPE
// ---------------------------------------------------------------------------
//
// The scope the administrator decision endpoint verifies the operator
// OTP against in the quorum-otp service. It is a distinct scope (not a
// reuse of `dispositivo.create`) because the decision is a privileged
// action on the request queue, and the audit trail must be able to
// tell "approved a device request" from "created a device row".
//
// quorum-otp ships its scope allow-list in `log` mode by default
// (disallowed scopes are logged, not rejected); operators running it in
// `enforce` mode must add this scope for the `quorum-backoffice`
// service identity.
export const DEVICE_REQUEST_DECISION_OTP_SCOPE = 'device_request.decide';

// ---------------------------------------------------------------------------
// CreateDeviceRequestBody
// ---------------------------------------------------------------------------
//
// Body of `POST /api/v1/mfa/device-requests`.
//
//   - marbete_code : the raw marbete code. It is hashed (sha256) at
//                    request time and compared against
//                    `marbetes.code_hash`; the raw value is never
//                    stored and never logged. Bounds mirror
//                    `MfaAuthenticateRequest.marbete_code` so the
//                    validation envelope is identical across the MFA
//                    surface (an empty value is a 400
//                    `validation_error`, not a `deny.*`).
//   - serial_number: the device's printed identifier. Bounds mirror
//                    `dispositivos.serial_number` (3..128 chars).
//   - brand / model / os_version / app_version: device metadata, all
//                    optional. They are informational: the approval
//                    copies brand/model into the `dispositivos` row.
export const CreateDeviceRequestBody = z.object({
  marbete_code: z
    .string()
    .min(8, 'marbete_code must be at least 8 chars')
    .max(128, 'marbete_code must be at most 128 chars'),
  serial_number: z
    .string()
    .min(3, 'serial_number must be at least 3 chars')
    .max(128, 'serial_number must be at most 128 chars'),
  brand: z.string().max(64).optional(),
  model: z.string().max(128).optional(),
  os_version: z.string().max(64).optional(),
  app_version: z.string().max(64).optional(),
});
export type CreateDeviceRequestBody = z.infer<typeof CreateDeviceRequestBody>;

// ---------------------------------------------------------------------------
// DeviceRequestStateResponse
// ---------------------------------------------------------------------------
//
// The response shape shared by the create endpoint (201 / 200) and the
// state endpoint (200). One DTO for both so the app parses a single
// shape regardless of how it obtained the request.
//
//   - request_id    : opaque UUID the app stores and later polls.
//   - status        : `pending` | `approved` | `rejected`.
//   - requested_at  : ISO 8601 timestamp of the request creation.
//   - decided_at    : ISO 8601 timestamp of the decision; absent while
//                     the request is still pending.
//   - queue_ahead   : pending requests ordered before this one.
//   - queue_total   : total pending requests.
//   - reject_reason : administrator-authored rejection reason.
//   - reject_comment: administrator-authored rejection comment.
export const DeviceRequestStateResponse = z.object({
  request_id: z.string().uuid(),
  status: DeviceRequestStatus,
  requested_at: z.string().datetime(),
  decided_at: z.string().datetime().optional(),
  queue_ahead: z.number().int().nonnegative().optional(),
  queue_total: z.number().int().nonnegative().optional(),
  reject_reason: z.string().nullable().optional(),
  reject_comment: z.string().nullable().optional(),
});
export type DeviceRequestStateResponse = z.infer<typeof DeviceRequestStateResponse>;

// ---------------------------------------------------------------------------
// DeviceRequestStateQuery
// ---------------------------------------------------------------------------
//
// Query of `GET /api/v1/mfa/device-requests/{request_id}`.
//
// `serial_number` is REQUIRED: the read is bound to the device that
// created the request. A `request_id` presented with a different serial
// resolves to `deny.request_unknown` (404) so the app cannot read (or
// probe) another device's request.
export const DeviceRequestStateQuery = z.object({
  serial_number: z
    .string()
    .min(3, 'serial_number must be at least 3 chars')
    .max(128, 'serial_number must be at most 128 chars'),
});
export type DeviceRequestStateQuery = z.infer<typeof DeviceRequestStateQuery>;

/**
 * The operator OTP travels in the `X-OTP-Code` header (the header used
 * by every other destructive surface of the API). The schema is
 * declared so the generated OpenAPI document publishes it as a header
 * parameter; the runtime validation stays on the service (the handler
 * reads the header directly).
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

// ---------------------------------------------------------------------------
// DeviceRequestDecisionBody
// ---------------------------------------------------------------------------
//
// Body of `POST /api/v1/mfa/device-requests/{request_id}/decision`
// (administrator surface).
//
//   - decision        : `approve` promotes the device into the
//                       `dispositivos` allowlist; `reject` closes the
//                       request with the operator's reason/comment.
//   - reject_reason   : REQUIRED when rejecting (enforced by the
//                       service, not by the schema, so the failure
//                       lands on the documented `validation_error`
//                       envelope). Optional (and ignored) on approve.
//   - reject_comment  : free-form operator comment, already redacted.
//   - otp_code        : the 6-char operator OTP, mirroring the
//                       `X-OTP-Code` header used by the rest of the
//                       destructive surfaces.
export const DeviceRequestDecisionBody = z.object({
  decision: z.enum(['approve', 'reject']),
  reject_reason: z.string().min(1).max(120).optional(),
  reject_comment: z.string().max(500).optional(),
  otp_code: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .pipe(z.string().length(6, 'otp_code must be 6 chars'))
    .optional(),
});
export type DeviceRequestDecisionBody = z.infer<typeof DeviceRequestDecisionBody>;

// ---------------------------------------------------------------------------
// ListDeviceRequestsFilter (administrator queue)
// ---------------------------------------------------------------------------
export const ListDeviceRequestsFilter = z.object({
  status: DeviceRequestStatus.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type ListDeviceRequestsFilter = z.infer<typeof ListDeviceRequestsFilter>;

// ---------------------------------------------------------------------------
// Administrator read models
// ---------------------------------------------------------------------------
//
// The administrator queue carries the operational fields the student
// response deliberately omits (the marbete the request belongs to and
// the operator that decided it).
export const DeviceRequestAdminItem = z.object({
  request_id: z.string().uuid(),
  serial_number: z.string(),
  brand: z.string().nullable(),
  model: z.string().nullable(),
  os_version: z.string().nullable(),
  app_version: z.string().nullable(),
  status: DeviceRequestStatus,
  requested_at: z.string().datetime(),
  decided_at: z.string().datetime().nullable(),
  decided_by: z.string().nullable(),
  reject_reason: z.string().nullable(),
  reject_comment: z.string().nullable(),
  marbete_public_uid: z.string(),
});
export type DeviceRequestAdminItem = z.infer<typeof DeviceRequestAdminItem>;

export const DeviceRequestAdminListResponse = z.object({
  total: z.number().int().nonnegative(),
  limit: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  items: z.array(DeviceRequestAdminItem),
});
export type DeviceRequestAdminListResponse = z.infer<typeof DeviceRequestAdminListResponse>;

export const DeviceRequestDecisionResponse = z.object({
  request_id: z.string().uuid(),
  status: z.enum(['approved', 'rejected']),
  decided_at: z.string().datetime().nullable(),
  dispositivo_id: z.number().int().positive().nullable(),
});
export type DeviceRequestDecisionResponse = z.infer<typeof DeviceRequestDecisionResponse>;

export interface ListDeviceRequestsResponse {
  total: number;
  limit: number;
  offset: number;
  items: DeviceRequestAdminItem[];
}
