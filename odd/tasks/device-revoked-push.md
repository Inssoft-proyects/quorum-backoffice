# Push notification when a device is revoked by marbete reassignment

Branch: `feat/device-revoked-push` (from `main`). Scope: `quorum-backoffice` API + tests + docs.

## Specs

- S1: «¿Habría forma de que cuando se revoque la asociación del dispositivo previo, se mande un mensaje PUSH informando que se revoca dado que el dispositivo se reasignó. Gracias»
- S2: «Por favor ajusta el campo para que todo esté en inglés de accion a action. ASí quedaría:
     - type: "device_revoked"
     - reason: "marbete_reasignado"
     - action: "logout"
     - schema: "1", valid_until»

## Tasks

- T1 [S1, S2] Add an immediate device-revoked push notifier: FCM message builder (`device_revoked`, `action: logout`, title/body in Spanish without PII), installation lookup by `device_id` for unexpired `push_installations`, invalid-token handling and best-effort logging. Unit tests. Commit: work-unit. Status: done.
- T2 [S1, S2] Trigger the notifier after commit in every reassignment revocation path (device-request approval supersede/cleanup, marbete student reassignment, rebind, reactivation). Unit tests. Commit: work-unit. Status: done.
- T3 [S1, S2] Update push docs and record verification. Commit: work-unit. Status: done (docs updated; tests 42 suites / 500 API, web 43 / 274, typecheck and diff check clean).

## Log

- L1 (petición original, textual): «¿Habría forma de que cuando se revoque la asociación del dispositivo previo, se mande un mensaje PUSH informando que se revoca dado que el dispositivo se reasignó. Gracias»
- L2 (exploración): el envío inmediato existente es `createPushDispatchService` sobre FcmClient/FCM HTTP v1, orientado a avisos de clase con `push_deliveries` (CHECK de `notice_type` solo para clases). Las instalaciones `push_installations` ligan `device_id`, `canvas_user_id`, `session_id`, `fcm_token`, `expires_at`; la consulta de destinatarios activos excluye dispositivos revocados, así que la notificación debe resolver el token del dispositivo revocado por `device_id` y no por la consulta de audiencia.
- L3 (decisión): envío inmediato best-effort por `FcmClient` directo (sin `push_deliveries`, que es de avisos programados de clase): un mensaje por instalación vigente del dispositivo revocado, sin PII; si FCM responde `invalid_token` se expira la instalación; cualquier fallo se registra sin afectar la revocación ya confirmada. Se dispara después del commit de cada transacción de revocación.
- L4 (cambio de requisito): «Esa notificación, sería bueno que agregues algo adicional, como: "accion":"logout", para que no solo se avise de la revocación, sino que de inmediato deje fuera de sesión a quienes puedan estar en la App Móvil. Gracias». El payload `data` incluye `accion: 'logout'` en todas las notificaciones `device_revoked`.
- L5 (implementación): T1 añade `buildDeviceRevokedMessage` en `fcm-client.ts` (`type: 'device_revoked'`, `reason: 'marbete_reasignado'`, `accion: 'logout'`) y `DeviceRevokedPushService`; T2 dispara `notify(revokedDeviceIds)` tras el commit en la aprobación/reasignación de `device-request-admin-service`, `dispositivos-service.reactivate`, `marbetes-service.update` y el rebind de `device-enrollment-marbete`. `apps/api/docs/push-notifications.md` documenta el aviso inmediato. Pruebas: API 42 suites / 500 pruebas, web 43 / 274, `typecheck` sin errores, `git diff --check` limpio. Pendiente: decisión de push/deploy.

## Delivery slice

- Single work-unit commit on branch `feat/device-revoked-push`: T1–T3 (notifier, hooks, docs, tests; ~443 authored lines).
- L6 (entrega y despliegue, 2026-12-18): `main` avanzó a `04e6bd0` y se empujó a `origin/main`. Release del API: build de `packages/shared` y `apps/api`, respaldo `/opt/quorum-backoffice/apps/api/dist.rollback-20261218-201011` y `packages/shared/dist.rollback-20261218-201011`, copia de `dist`, sin migraciones nuevas, `rollout restart`/`status` de `quorum-backoffice-api` (pod `quorum-backoffice-api-5fb6dcc578-rkg7c`, 1/1, 0 reintentos), `readyz` y `healthz` 200. Verificado en el pod: `buildDeviceRevokedMessage` presente y variables `FCM_PROJECT_ID`, `FCM_ENVIRONMENT` y `FCM_SERVICE_ACCOUNT_JSON` configuradas. Rollback: restaurar los `dist.rollback-20261218-201011` y `rollout restart`.
- L7 (cambio de requisito): «Por favor ajusta el campo para que todo esté en inglés de accion a action. ASí quedaría: - type: "device_revoked" - reason: "marbete_reasignado" - action: "logout" - schema: "1", valid_until». El payload `data` usa `action: 'logout'`; `accion` deja de existir.
- L8 (entrega y despliegue, 2026-12-18): `c51955a` (renombre `accion` → `action`) fusionado a `main` y empujado a `origin/main`. Release del API: build de `packages/shared` y `apps/api`, respaldo `/opt/quorum-backoffice/**/dist.rollback-20261218-202320`, copia de `dist`, sin migraciones, `rollout restart`/`status` (pod `quorum-backoffice-api-69f4489f5c-228wn`, 1/1, 0 reintentos), `readyz` y `healthz` 200. Verificado en el pod: `action: 'logout'` presente y `accion` ausente. Rollback: restaurar los `dist.rollback-20261218-202320` y `rollout restart`.
