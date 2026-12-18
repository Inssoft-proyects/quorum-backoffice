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

When a device request is approved (queue approval or reactivation that approves a pending request), the API sends one immediate FCM notification to every unexpired `push_installations` row linked to the approved `device_id`. It is separate from the scheduled class-notice pipeline and best-effort after commit. The PII-free message has title `Dispositivo aprobado`, body `Tu dispositivo fue aprobado. Ya puedes iniciar sesión.`, and string-only `data` with `schema: "1"`, `type: "device_approved"`, `status: "approved"`, `request_id` and `valid_until` (24 hours). It reuses Android channel `inec_class_reminders`; a definitive `invalid_token` response expires the installation.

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
