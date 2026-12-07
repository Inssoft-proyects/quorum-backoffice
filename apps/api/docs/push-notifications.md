# Push notification sender

The backoffice planner owns reconciliation, jobs, recipient selection and process lifecycle. It calls the exported `createPushDispatchService(deps): PushNoticeSink` for each notice with its recipient snapshot. The sender does not poll or claim planner jobs. Before each recipient send, the planner-supplied `revalidate` dependency must confirm the current MFA session, authorized device, active enrollment, occurrence version and expected status (`cancelled` for cancellation notices); a failed or unavailable revalidation fails closed.

## Firebase configuration

Set `FCM_PROJECT_ID` and `FCM_ENVIRONMENT` using the existing deployment configuration. Supply a service-account JSON document via the secret-backed `FCM_SERVICE_ACCOUNT_JSON` environment variable. It must contain `client_email`, `private_key`, and `project_id` matching the token's Firebase project. Do not add credential files to the repository or log credential values. The client obtains an OAuth access token and sends Firebase HTTP v1 requests. Missing, malformed or mismatched credentials fail closed with a non-secret configuration error. Operators should provision the correct service account in the deployment's secret manager, verify its Firebase Messaging permissions and matching project ID, then restart/redeploy the service; do not retry with copied repository credentials.

The HTTP v1 request includes generic notification text and string-only data: schema `1`, notice type, ISO-8601 UTC start and expiry. Android uses channel `inec_class_reminders`, high priority and a TTL based on remaining seconds. APNs uses the Unix-seconds expiry and default sound. Lock-screen text contains no student names, matrícula, email, QR code, conference URL or credentials.

## Durable delivery and outcomes

`push_deliveries` records one attempt per `(environment, installation_id, occurrence_id, notice_type, version)` and stores outcome and attempt timestamps. The unique key prevents a second send for that logical notice, including after a process restart. Outcomes distinguish sent, definitively invalid token, transient, configuration, uncertain, and stale/expired skips. Only definitive FCM invalid-token responses deactivate the installation. Transient server/rate-limit errors and project/message configuration errors never disable a valid token. Correct configuration errors operationally before future notices; the planner should not spin on failed deliveries.

If the FCM response is lost, acceptance is uncertain. The sender persists the attempt before contacting FCM and does not blindly resend it, because that could duplicate a notification. Operators should inspect delivery outcome and Firebase telemetry; an uncertain attempt is not automatically replayed. This favors avoiding duplicates over guaranteeing delivery. The sender sends no notice after its session expiry or applicable notice limit: reminder expiry is the occurrence start; change/cancellation expiry is at most 24 hours after confirmation.

The migration is idempotent for integration suites that reapply migrations. PostgreSQL integration tests must use a newly created isolated schema/database or a disposable PostgreSQL instance, never a shared database. Unit tests stub transport and never contact Firebase.
