# Push notification sender

The backoffice planner owns reconciliation, jobs, recipient selection and process lifecycle. It calls the exported `createPushDispatchService(deps): PushNoticeSink` for each notice with its recipient snapshot. The sender does not poll or claim planner jobs. Before each recipient send, the planner-supplied `revalidate` dependency must confirm the current MFA session, authorized device, active enrollment, occurrence version and expected status (`cancelled` for cancellation notices); a failed or unavailable revalidation fails closed.

## Firebase configuration

Set `FCM_PROJECT_ID` and `FCM_ENVIRONMENT` using the existing deployment configuration. Supply a service-account JSON document via the secret-backed `FCM_SERVICE_ACCOUNT_JSON` environment variable, or point `FCM_SERVICE_ACCOUNT_FILE` at a secret file outside the repository that holds the same document; the inline value wins when both are set. It must contain `client_email`, `private_key`, and `project_id` matching the token's Firebase project. Do not add credential files to the repository or log credential values. The client obtains an OAuth access token and sends Firebase HTTP v1 requests. Missing, malformed or mismatched credentials fail closed with a non-secret configuration error. Operators should provision the correct service account in the deployment's secret manager, verify its Firebase Messaging permissions and matching project ID, then restart/redeploy the service; do not retry with copied repository credentials.

The HTTP v1 request includes the event title as the notification title (falling back to generic reminder/change text when absent) with generic body text, and string-only data: schema `1`, notice type, ISO-8601 UTC start and expiry, the occurrence indicator (`occurrence_id`) and the event title (`event_title`). `FCM_OAUTH_URL` and `FCM_SEND_URL` default to Google's OAuth and FCM API bases; they may be overridden for controlled acceptance testing. Keep the production defaults unless deliberately routing to a trusted local test stub. Android uses channel `inec_class_reminders`, high priority and a TTL based on remaining seconds. APNs uses the Unix-seconds expiry and default sound. Lock-screen text contains no student names, matrícula, email, QR code, conference URL or credentials.

## Durable delivery and outcomes

`push_deliveries` records delivery state per `(environment, installation_id, occurrence_id, notice_type, version)`, including attempt count and next retry time. The unique key prevents duplicate initial delivery for that logical notice, including after a process restart. Transient FCM 5xx and 429 failures receive at most three total attempts, with delays of 1 minute after attempt one, 5 minutes after attempt two, and a terminal 15-minute next-attempt timestamp after attempt three (which is never claimed again). Each scheduler tick runs one retry pass after due notices. Row claims use `FOR UPDATE SKIP LOCKED`, preventing concurrent processes from retrying the same delivery. Uncertain outcomes and configuration failures are terminal and never retried; only definitive FCM invalid-token responses deactivate an installation. Configuration errors never deactivate tokens.

If the FCM response is lost, acceptance is uncertain. The sender persists the attempt before contacting FCM and does not blindly resend it, because that could duplicate a notification. Operators should inspect delivery outcome and Firebase telemetry; an uncertain attempt is not automatically replayed. This favors avoiding duplicates over guaranteeing delivery. The sender re-checks vigencia at dispatch and retry time and persists `expired` rather than sending late: reminder expiry is the occurrence start; change/cancellation expiry is at most 24 hours after confirmation. Sends use a bounded concurrency pool (default 16; injectable by the composition root) and the process caches OAuth access tokens until 60 seconds before expiry, sharing concurrent token exchanges. Each scheduler tick fetches each unique `(course_id, occurrence_id)` audience once and intersects the batch's eligible users with active installations in one query; occurrence-specific restrictions remain fail-closed. Tune the injected pool size against representative peak-hour load; the target is more than one simultaneous class of 12,500 students each.

Run `node_modules/.bin/tsx apps/api/scripts/load/push-peak-load.ts` for a small local synthetic run, or add `--peak` to simulate two concurrent classes with 12,500 students each. This exercises the real scheduler and dispatch service with an in-memory portal source, installations repository, delivery store and FCM transport; it makes no network calls. The single-line JSON output reports portal audience calls, installations queries, wall time, recipients sent and peak concurrent sends.

The migration is idempotent for integration suites that reapply migrations. PostgreSQL integration tests must use a newly created isolated schema/database or a disposable PostgreSQL instance, never a shared database. Unit tests stub transport and never contact Firebase.

## Device revocation notice (immediate)

When a device is revoked because a marbete was reassigned (`marbete_reasignado`) or an administrator revokes it (`dispositivo_revocado`), the API sends one immediate FCM notification to every unexpired `push_installations` row linked to that `device_id` in the configured `FCM_PROJECT_ID`/`FCM_ENVIRONMENT`. This path is separate from the scheduled class-notice pipeline and does not write `push_deliveries`. The message is PII-free: title `Acceso revocado`, body `El acceso de este dispositivo fue revocado porque el marbete se reasignó a otro dispositivo.` (or `El acceso de este dispositivo fue revocado por un administrador.` for a manual revocation), and string-only `data` with `schema: "1"`, `type: "device_revoked"`, `reason: "marbete_reasignado"` or `"dispositivo_revocado"`, `action: "logout"` (the mobile app should immediately close the session) and `valid_until` (24 hours). It reuses Android channel `inec_class_reminders`. Sending is best-effort and runs only after the revocation transaction commits; failures are logged without affecting the revocation, and a definitive `invalid_token` response expires the installation. With no FCM project/environment configured the notifier skips with a warning.

## Device approved notice (immediate)

When a device request is approved (queue approval or reactivation that approves a pending request), the API sends one immediate FCM notification to every unexpired `push_installations` row linked to the approved `device_id` and to the request's stored optional `fcm_token`. Duplicate tokens are sent only once. When rejected, the API sends one immediate notice to that stored request token. Both paths are separate from the scheduled class-notice pipeline and best-effort after commit. The approval message has title `Dispositivo aprobado`, body `Tu dispositivo fue aprobado. Ya puedes iniciar sesión.`, and string-only `data` with `schema: "1"`, `type: "device_approved"`, `status: "approved"`, `request_id` and `valid_until` (24 hours). The rejection message has title `No pudimos registrar este dispositivo`, body `Tu solicitud para registrar este dispositivo fue rechazada.`, and string-only `data` with `schema: "1"`, `type: "device_rejected"`, `status: "rejected"`, `request_id` and `valid_until` (24 hours); the operator's reason/comment is never sent. Both reuse Android channel `inec_class_reminders`; a definitive invalid request-token response is counted but does not remove the stored token, while an invalid installation token expires that installation. FCM tokens are never logged.

## BackOffice push notice status (`/backoffice/notificaciones`)

The read-only Notificaciones screen is visible to auditor and admin roles. It lists scheduled class notices and their derived delivery state, with filters for state, notice type, scheduled-date bounds and occurrence title/id, pagination, and per-recipient delivery detail. `GET /api/v1/push/notices` returns the paginated list and counts scoped to the configured deployment environment. `GET /api/v1/push/notices/{occurrence_id}/deliveries?notice_type=...&version=...` returns delivery outcomes and, when resolvable, student name and matrícula. Both endpoints require an authenticated BackOffice session with auditor or admin role. Neither endpoint exposes FCM tokens, session identifiers or credentials; this screen is read-only.

## Immediate push notice (`POST /api/v1/push/notices`)

A trusted caller can dispatch one immediate notice without waiting for the Canvas schedule. The endpoint is published in the same `/push/` OpenAPI surface and accepts two credential alternatives that coexist:

- `Authorization: Bearer <TOKEN_BEARER_PUSH>` — service bearer token for signed and unsigned recipients. The body must name exactly one recipient: `installation_id` (an active, unexpired row of `push_installations` in the configured `FCM_PROJECT_ID`/`FCM_ENVIRONMENT`) or `fcm_token` (a raw FCM token, sent directly without requiring a stored row or an MFA session).
- MFA session cookie `__Host-mfa_sid` — signed user, validated with the `GET /api/v1/mfa/session` rules (active student session with an authorized device). The session determines the recipients: every active, unexpired installation bound to that session. `installation_id` and `fcm_token` are forbidden on this path.

When an `Authorization` header is present only the bearer path applies, so a wrong or malformed bearer answers `401` even if a valid cookie is also sent. `TOKEN_BEARER_PUSH` is trimmed and must be at least 16 characters; when absent or empty every bearer request is rejected with `401` (fail closed), while the cookie path keeps working. Comparison is constant-time over SHA-256 digests of both values. The bearer token, the session cookie and the FCM token are never logged.

The body is strict JSON: `title` (trimmed, 1–200), `body` (trimmed, 1–500), optional `data` (at most 10 entries, keys `^[a-z0-9_]{1,40}$`, string values 1–512; the reserved keys `schema`, `type` and `valid_until` are rejected). The FCM message reuses the existing transport shape: `notification: { title, body }`, string-only `data` with `schema: "1"`, `type: "manual_notice"` and `valid_until` (now + 24 h, ISO-8601 UTC) merged with the caller's `data`; Android TTL in remaining seconds, `priority: "high"`, channel `inec_class_reminders`; APNs `apns-expiration` in Unix seconds and default sound.

| Status | `code` | When |
|---|---|---|
| 200 | — | `{ status: "sent" \| "partial", recipients, sent, failed, invalidated }`; `status` is `"sent"` only when `failed` is 0 |
| 400 | `validation_error` | Invalid body, forbidden recipient field on the cookie path, or a bearer request without exactly one of `installation_id` / `fcm_token` |
| 401 | `unauthorized` | Missing, malformed, wrong or unconfigured bearer; absent, invalid or expired session |
| 403 | `forbidden` | Valid session whose device is not authorized |
| 404 | `installation_not_found` | Bearer `installation_id` unknown or inactive, or a session with no active installation |
| 502 | `push_send_failed` | No recipient could be reached; counts travel under `details` |
| 503 | `service_unavailable` | `FCM_PROJECT_ID`/`FCM_ENVIRONMENT` absent or FCM credentials unusable |

A definitive FCM `invalid_token` deactivates the matching installation rows (`expires_at = now()`) and counts as `invalidated`; transient and uncertain failures count as `failed` and are never retried by this endpoint. The endpoint writes no durable delivery record and applies no rate limit: the bearer token is a trusted service credential, and the cookie path can only target the caller's own installations.

## Installation registration contract

`PUT` and `DELETE /api/v1/push/installations/{installation_id}` are the only surfaces that write `push_installations`. Both require the MFA session cookie (`__Host-mfa_sid`) and an authorized device on that session; `device_id` and `serial_number` always come from the session, never from the body.

`installation_id` is 32 Base64 URL-safe characters. The `PUT` body is `{ provider: "fcm", token, platform: "android" | "ios" }`, `token` is capped at 4096 characters, and repeating the same `PUT` keeps a single active link.

| Status | `code` | When |
|---|---|---|
| 204 | — | Link persisted (PUT) or deactivated/idempotent (DELETE) |
| 400 | `validation_error` | Invalid `installation_id`, provider, token or platform |
| 401 | `unauthorized` | Session absent, invalid or expired |
| 403 | `forbidden` | Session valid but the device is not authorized |
| 429 | `rate_limited` | More than 30 requests per minute for that session; carries `Retry-After` in seconds |

Deactivation is logical (`active = false`). A late `DELETE` from an older session never revokes the newer session's link, closing a session invalidates its links, and links whose session expired or was revoked are excluded from sending even when the `DELETE` never arrives. Neither the cookie nor the FCM token is ever logged, and the per-session budget is keyed on a hash of the session token so the credential never reaches a Redis key.
