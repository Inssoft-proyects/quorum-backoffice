/**
 * Zod DTOs for the device enrollment and delivery surface.
 *
 * This is the ADMINISTRATOR-driven registration journey, not the student
 * login journey. It is a separate plane:
 *
 *   1. The administrator opens a registro from the web app
 *      (`POST /api/v1/dispositivos/registros`, session + admin + operator OTP).
 *      The response carries `registro_id`; the app renders `qr.svg`, which is
 *      refreshed on every 5-minute window.
 *   2. The mobile app scans the QR, reads its own device identifier and POSTs
 *      it with the chain (`/registros/{id}/equipo`). There is no administrator
 *      session in that call: the app runs on the device being registered.
 *   3. Optionally the app scans the student marbete and records the delivery
 *      (`/registros/{id}/asignacion`), or the administrator records it from
 *      the backoffice (`POST /dispositivos/{id}/asignaciones`).
 *
 * Nothing in this module takes part in any access decision. A device
 * delivered to student A remains eligible for student B in the login flow;
 * that is intentional (odd/tasks/mfa-shared-device-allowlist.md S5).
 *
 * Wire-contract notes:
 *
 *   - snake_case throughout (D11): this is the mobile family, like
 *     `marbete_code` / `serial_number` / `request_id` in `device-request.ts`.
 *     The backoffice CRUD DTOs (`dispositivo.ts`, `marbete.ts`) stay camelCase.
 *   - `marbete_code` is the raw code the app scanned. It is hashed server-side
 *     and never stored, logged or echoed back.
 *   - `serial_number` is the identifier the app reports from the device (S8).
 *     It is never written to logs, error envelopes or denial audits (D9), but
 *     it IS returned in the success payload because it is the caller's own
 *     value.
 *   - The chain is the only authorization the two no-session redemptions
 *     carry. It is never echoed in a deny envelope; the deny code alone tells
 *     the app to re-scan.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// OTP scopes (administrator-only actions)
// ---------------------------------------------------------------------------
//
// Each administrator-driven action verifies its own operator OTP scope, so the
// audit trail can tell "opened a registro" from "delivered a device".
export const DEVICE_ENROLL_OTP_SCOPE = 'dispositivo.enroll';
export const DEVICE_DELIVER_OTP_SCOPE = 'dispositivo.entregar';
export const DEVICE_RETURN_OTP_SCOPE = 'dispositivo.devolver';

// ---------------------------------------------------------------------------
// Enums (mirror the Postgres enums from 0026/0027)
// ---------------------------------------------------------------------------
export const DeviceEnrollmentStatus = z.enum(['open', 'closed', 'revoked']);
export type DeviceEnrollmentStatus = z.infer<typeof DeviceEnrollmentStatus>;

export const DeviceAssignmentStatus = z.enum(['entregado', 'devuelto', 'perdido']);
export type DeviceAssignmentStatus = z.infer<typeof DeviceAssignmentStatus>;

// ---------------------------------------------------------------------------
// Denial taxonomy for this surface
// ---------------------------------------------------------------------------
//
// Kept in this module instead of the shared `DenialCode` enum the login flow
// uses: adding members to that enum would change a contract consumed by the
// Canvas integration, and this plane must be additive. The `deny.` prefix and
// the `code`/`message` envelope shape are shared.
export const EnrollmentDenialCode = z.enum([
  'deny.registro_unknown',
  'deny.registro_agotado',
  'deny.registro_expirado',
  'deny.cadena_invalida',
  'deny.marbete_unknown',
  'deny.serial_fuera_del_registro',
  'deny.marbete_ya_asignado',
  'deny.equipo_ya_asignado',
]);
export type EnrollmentDenialCode = z.infer<typeof EnrollmentDenialCode>;

// ---------------------------------------------------------------------------
// E1 - open a registro (session + admin + OTP)
// ---------------------------------------------------------------------------
export const CreateEnrollmentRequest = z.object({
  /** Life of the registro in minutes. Default 30, maximum 480 (8 h). */
  ttl_minutos: z.coerce.number().int().min(5).max(480).optional(),
  /** Devices this registro may register. Per registro, never per IP (D3). */
  max_equipos: z.coerce.number().int().min(1).max(50).optional(),
  /** Free-form operator batch label (grouping aid only). */
  lote: z.string().min(1).max(64).optional(),
});
export type CreateEnrollmentRequest = z.infer<typeof CreateEnrollmentRequest>;

export interface EnrollmentIssuedResponse {
  registro_id: string;
  expires_at: string;
  max_equipos: number;
  autorizado_por: string;
  lote: string | null;
}

// E1b' - the chain for the current window (session + admin)
export interface EnrollmentChainResponse {
  chain: string;
  expira_en: string;
  equipos_registrados: number;
  restantes: number;
}

// E1c - close a registro (session + admin)
export interface EnrollmentClosedResponse {
  cerrado_en: string;
}

/**
 * D2 one-click revocation. Distinct from {@link EnrollmentClosedResponse} so the
 * operator (and the generated document) can tell "closed after use" from
 * "revoked because something went wrong", which carries who did it.
 */
export interface EnrollmentRevokedResponse {
  revocado_en: string;
}

// Path param for every /registros/{id} route.
export const EnrollmentIdParam = z.object({
  id: z.string().uuid(),
});

// ---------------------------------------------------------------------------
// E2 - register the device that scanned the QR (no session)
// ---------------------------------------------------------------------------
export const RegisterDeviceRequest = z.object({
  /** Chain read from the QR. Valid for its window plus one window of grace. */
  chain: z.string().min(16).max(512),
  /** Device identifier reported by the app (S8). Never logged or echoed. */
  serial_number: z.string().min(3).max(128),
  brand: z.string().max(64).optional(),
  model: z.string().max(128).optional(),
  os_version: z.string().max(64).optional(),
  app_version: z.string().max(64).optional(),
});
export type RegisterDeviceRequest = z.infer<typeof RegisterDeviceRequest>;

export interface EnrollmentQuotaSnapshot {
  equipos_registrados: number;
  restantes: number;
}

/**
 * Success payload for E2. `already_registered` is absent on the first
 * redemption and `true` on a replay, so the app can tell the difference
 * without treating the replay as an error (D8).
 */
export interface RegisterDeviceResponse {
  dispositivo: EnrollmentDeviceSummary;
  registro: EnrollmentQuotaSnapshot;
  autorizado_por: string;
  already_registered?: true;
}

/** snake_case device view for the mobile contract (D11). */
export interface EnrollmentDeviceSummary {
  id: number;
  serial_number: string;
  brand: string | null;
  model: string | null;
  os_version: string | null;
  app_version: string | null;
  status: 'active' | 'revoked';
  created_at: string;
}

// ---------------------------------------------------------------------------
// E3 - record the delivery from the app (no session)
// ---------------------------------------------------------------------------
export const AssignDeviceFromEnrollmentRequest = z.object({
  chain: z.string().min(16).max(512),
  /** The device being delivered. It must belong to this registro. */
  serial_number: z.string().min(3).max(128),
  /** Raw marbete code the app scanned. Hashed server-side, never stored. */
  marbete_code: z.string().min(3).max(128),
});
export type AssignDeviceFromEnrollmentRequest = z.infer<
  typeof AssignDeviceFromEnrollmentRequest
>;

/** Assignment row as exposed to the app. */
export interface EnrollmentAssignmentSummary {
  id: number;
  estado: DeviceAssignmentStatus;
  entregado_en: string;
  devuelto_en: string | null;
}

/** Marbete view: the public uid IS the printed SIS, never the secret. */
export interface EnrollmentMarbeteSummary {
  id: number;
  public_uid: string;
  status: 'active' | 'revoked';
}

/** Student view. `canvas_user_id` is null while the Canvas alta is pending. */
export interface EnrollmentStudentSummary {
  id: number;
  sis_id: string | null;
  canvas_user_id: number | null;
  full_name: string | null;
}

export interface AssignDeviceFromEnrollmentResponse {
  asignacion: EnrollmentAssignmentSummary;
  dispositivo: EnrollmentDeviceSummary;
  marbete: EnrollmentMarbeteSummary;
  alumno: EnrollmentStudentSummary;
  /**
   * True when the student exists from the SIS alone and the Canvas creation
   * sub-step is still owed (S6/D7). The API never creates a Canvas user as a
   * silent side effect of a scanned marbete.
   */
  alta_pendiente: boolean;
  /** Present and `true` when the delivery already existed (idempotent retry). */
  already_assigned?: true;
}

// ---------------------------------------------------------------------------
// E3' - record the delivery from the backoffice (session + admin + OTP)
// ---------------------------------------------------------------------------
export const AssignDeviceRequest = z.object({
  marbete_code: z.string().min(3).max(128),
});
export type AssignDeviceRequest = z.infer<typeof AssignDeviceRequest>;

export const DispositivoOtpHeader = z.object({
  'x-otp-code': z.string().length(6),
});

// ---------------------------------------------------------------------------
// E4 - return the current delivery (session + admin + OTP)
// ---------------------------------------------------------------------------
export const ReturnAssignmentRequest = z.object({
  /** Operator-authored reason. Required by the DB constraint as well. */
  reason: z.string().min(3).max(500),
});
export type ReturnAssignmentRequest = z.infer<typeof ReturnAssignmentRequest>;

export interface ReturnAssignmentResponse {
  asignacion: {
    id: number;
    estado: 'devuelto';
    devuelto_en: string;
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------
export interface AssignmentHistoryItem {
  id: number;
  dispositivo_id: number;
  marbete_id: number;
  /** Printed SIS of the delivered marbete. */
  marbete_public_uid: string;
  student_sis_id: string | null;
  estado: DeviceAssignmentStatus;
  entregado_en: string;
  entregado_por: string;
  devuelto_en: string | null;
  motivo_devolucion: string | null;
  alta_pendiente: boolean;
}

export interface AssignmentHistoryResponse {
  total: number;
  items: AssignmentHistoryItem[];
}

export interface EnrollmentSummary {
  registro_id: string;
  status: DeviceEnrollmentStatus;
  actor_id: string;
  role_at_issue: string;
  lote: string | null;
  issued_at: string;
  expires_at: string;
  max_equipos: number;
  equipos_registrados: number;
  closed_at: string | null;
  revoked_at: string | null;
}

export interface EnrollmentListResponse {
  total: number;
  items: EnrollmentSummary[];
}

/**
 * Devices registered under a registro that still have no current delivery.
 * S10/S11: the administrator needs the list to revoke the stale registration
 * when a device was reinstalled (identifierForVendor changes, see risks).
 */
export interface EnrollmentPendingDeviceItem {
  dispositivo_id: number;
  serial_number: string;
  brand: string | null;
  model: string | null;
  registered_at: string;
}

export interface EnrollmentPendingDevicesResponse {
  items: EnrollmentPendingDeviceItem[];
}
