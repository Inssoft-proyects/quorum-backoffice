# HTTP endpoint index

Routes below are grouped by area and verified in `apps/api/src/routes/`. `Session` means Backoffice session; role requirements are shown where enforced. OTP-gated routes use `X-OTP-Code` unless noted.

## Health and metrics

| Method | Path       | Auth                                  | Purpose               |
| ------ | ---------- | ------------------------------------- | --------------------- |
| GET    | `/healthz` | Public                                | Liveness probe.       |
| GET    | `/readyz`  | Public                                | Dependency readiness. |
| GET    | `/metrics` | Network-restricted operational access | Prometheus metrics.   |

## Authentication and internal auth

| Method | Path                               | Auth                 | Purpose                         |
| ------ | ---------------------------------- | -------------------- | ------------------------------- |
| POST   | `/api/v1/auth/login`               | Public               | Establish operator session.     |
| POST   | `/api/v1/auth/logout`              | Session              | End operator session.           |
| GET    | `/api/v1/auth/me`                  | Session optional     | Read current operator.          |
| POST   | `/api/v1/internal/auth/verify-otp` | Internal pre-handler | Verify OTP for internal caller. |

## Inventory and administration

| Method | Path                                   | Auth        | Purpose                           |
| ------ | -------------------------------------- | ----------- | --------------------------------- |
| GET    | `/api/v1/marbetes/counters`            | Session     | Read inventory counters.          |
| GET    | `/api/v1/marbetes/otp-grant`           | Session     | Read current OTP grant state.     |
| GET    | `/api/v1/marbetes`                     | Session     | List marbetes.                    |
| GET    | `/api/v1/marbetes/{id}`                | Session     | Read marbete details.             |
| POST   | `/api/v1/marbetes`                     | Admin + OTP | Create marbete.                   |
| POST   | `/api/v1/marbetes/bulk`                | Admin + OTP | Bulk create marbetes.             |
| POST   | `/api/v1/marbetes/bulk-csv`            | Admin + OTP | Import CSV marbetes.              |
| POST   | `/api/v1/marbetes/bulk-xlsx`           | Admin + OTP | Import XLSX marbetes.             |
| PATCH  | `/api/v1/marbetes/{id}`                | Admin + OTP | Update marbete; reassigning the student (or unassigning) releases the current delivery and revokes the previously bound device. |
| DELETE | `/api/v1/marbetes/{id}`                | Admin + OTP | Revoke/delete marbete.            |
| POST   | `/api/v1/marbetes/{id}/reveal`         | Admin + OTP | Reveal the full marbete code (audited). |
| GET    | `/api/v1/dispositivos`                 | Session     | List devices.                     |
| GET    | `/api/v1/dispositivos/{id}`            | Session     | Read device details.              |
| POST   | `/api/v1/dispositivos`                 | Admin + OTP | Create device.                    |
| PATCH  | `/api/v1/dispositivos/{id}`            | Admin + OTP | Update device.                    |
| DELETE | `/api/v1/dispositivos/{id}`            | Admin + OTP | Revoke device.                    |
| POST   | `/api/v1/dispositivos/{id}/reactivate` | Admin + OTP | Reactivate device; approves a live pending request for its serial. |
| POST   | `/api/v1/dispositivos/purge`           | Admin + OTP | Hard-delete a device and every request/event of its serial. API only, no backoffice screen. |
| GET    | `/api/v1/students`                     | Session     | Read student details.             |
| GET    | `/api/v1/matriculas`                   | Session     | List matriculas.                  |
| GET    | `/api/v1/matriculas/counters`          | Session     | Read matricula counters.          |
| POST   | `/api/v1/matriculas/assign`            | Admin + OTP | Assign matriculas.                |
| POST   | `/api/v1/matriculas/unassign`          | Admin + OTP | Unassign matriculas.              |
| POST   | `/api/v1/matriculas/sync`              | Admin       | Synchronize Canvas student cache. |
| GET    | `/api/v1/audit`                        | Auditor     | Search audit records.             |
| GET    | `/api/v1/audit/{id}`                   | Auditor     | Read audit record.                |

## Device enrollment and delivery

| Method | Path                                             | Auth                                         | Purpose                              |
| ------ | ------------------------------------------------ | -------------------------------------------- | ------------------------------------ |
| POST   | `/api/v1/dispositivos/registros`                 | Admin session + OTP (`dispositivo.enroll`)   | Open registration record.            |
| GET    | `/api/v1/dispositivos/registros`                 | Auditor session                              | List records.                        |
| GET    | `/api/v1/dispositivos/registros/{id}/qr.svg`     | Admin session                                | Retrieve current QR.                 |
| GET    | `/api/v1/dispositivos/registros/{id}/cadena`     | Admin session                                | Retrieve current chain and quota.    |
| POST   | `/api/v1/dispositivos/registros/{id}/cerrar`     | Admin session                                | Close registration.                  |
| DELETE | `/api/v1/dispositivos/registros/{id}`            | Admin session                                | Revoke registration.                 |
| POST   | `/api/v1/dispositivos/registros/{id}/equipo`     | No session; chain                            | Register device from its mobile app. |
| POST   | `/api/v1/dispositivos/registros/{id}/asignacion` | No session; chain                            | Record delivery with the chain (E3); denies a device already assigned to a different marbete. |
| POST   | `/api/v1/dispositivos/{id}/asignaciones`         | Admin session + OTP (`dispositivo.entregar`) | Deliver from the backoffice (E3'); atomically reassigns an already assigned device. |
| DELETE | `/api/v1/dispositivos/{id}/asignaciones/actual`  | Admin session + OTP (`dispositivo.devolver`) | Return the current delivery (E4).    |
| GET    | `/api/v1/dispositivos/{id}/asignaciones`         | Auditor session                              | Delivery history of one device.      |

## MFA, requests, and access decisions

| Method | Path                                                | Auth                                   | Purpose                                      |
| ------ | --------------------------------------------------- | -------------------------------------- | -------------------------------------------- |
| POST   | `/api/v1/mfa/authenticate`                          | Student factors (marbete, device, OTP) | Authenticate student; requires the current device-marbete assignment. |
| GET    | `/api/v1/mfa/session`                               | MFA session cookie                     | Read student session.                        |
| POST   | `/api/v1/mfa/redirect-token`                        | MFA session cookie                     | Issue one-use Canvas redirect token.         |
| POST   | `/api/v1/mfa/consume`                               | HMAC service auth                      | Consume redirect token.                      |
| POST   | `/api/v1/mfa/get-subject`                           | HMAC service auth                      | Resolve student identity for trusted caller; requires the current device-marbete assignment. |
| POST   | `/api/v1/mfa/device-requests`                       | Student marbete proof                  | Request device authorization.                |
| GET    | `/api/v1/mfa/device-requests`                       | Auditor session                        | List device requests.                        |
| GET    | `/api/v1/mfa/device-requests/{request_id}`          | Request ID + serial number             | Poll request status.                         |
| POST   | `/api/v1/mfa/device-requests/{request_id}/approve`  | Admin capability + OTP                 | Approve a device request; supersedes a current delivery of the same marbete and revokes the previously bound device. |
| POST   | `/api/v1/mfa/device-requests/{request_id}/reject`   | Admin capability + OTP                 | Reject a device request.                     |
| POST   | `/api/v1/access-decisions`                          | HMAC service auth                      | Return machine access policy decision; requires a current device-marbete assignment to the student. |
