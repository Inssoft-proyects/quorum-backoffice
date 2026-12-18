# Push notification when a device request is approved

Branch: `feat/device-approved-push` (from `main`). Scope: `quorum-backoffice` API + tests + docs.

## Specs

- S1: «Por favor cuando se apruebe alguna asignación de dispositvos, ¿Podrías incluir el envío de un PUSH para que sea informado el dospotivo que ya fue aprobado?, cuando lo termines, por favor haz commit, push a main y despliega para probarlo»

## Tasks

- T1 [S1] Add an immediate device-approved push notice to the existing device access push service: FCM builder (`type: device_approved`, title/body in Spanish, optional `request_id`, no PII), sent only to the approved device's unexpired `push_installations` by `device_id`, best-effort after commit. Unit tests. Commit: work-unit.
- T2 [S1] Trigger `notifyApproved` after commit in device request approval paths (`DeviceRequestAdminService.decide` and the reactivation approval path in `DispositivosService.reactivate`). Unit tests. Commit: work-unit.
- T3 [S1] Docs, verification, delivery (commit, push to main, deploy API). Commit: work-unit.

## Log

- L1 (petición original, textual): «Por favor cuando se apruebe alguna asignación de dispositvos, ¿Podrías incluir el envío de un PUSH para que sea informado el dospotivo que ya fue aprobado?, cuando lo termines, por favor haz commit, push a main y despliega para probarlo»
- L2 (exploración): la aprobación de solicitudes de dispositivo corre en `DeviceRequestAdminService.decide` (aprobación desde la cola) y `DispositivosService.reactivate` (reactivar decide la solicitud pendiente vía `approvePendingInTx`). El aviso push inmediato existente (`DeviceRevokedPushService`) ya resuelve instalaciones por `device_id`; se extiende con `notifyApproved` para el dispositivo aprobado, sin PII y sólo a sus instalaciones vigentes.
- L3 (implementación): `buildDeviceApprovedMessage` en `fcm-client.ts` (`type: 'device_approved'`, `status: 'approved'`, `request_id`, título «Dispositivo aprobado», cuerpo «Tu dispositivo fue aprobado. Ya puedes iniciar sesión.»); `DeviceRevokedPushService.notifyApproved` reutiliza el envío por `device_id` a instalaciones vigentes; `DeviceRequestAdminService.decide` y `DispositivosService.reactivate` notifican tras el commit cuando la aprobación produce un dispositivo. Pruebas unitarias añadidas en `device-revoked-push-service.test.ts`, `device-request-admin-service.test.ts` y `dispositivos-service-reactivate-push.test.ts`.
- L4 (verificación): API unit suite completa 43 suites / 504 pruebas, `typecheck` sin errores, `git diff --check` limpio. Entrega: commit, fusión a `main`, push y despliegue del API; el aviso de aprobación queda documentado en `apps/api/docs/push-notifications.md`.
- L5 (entrega y despliegue, 2026-12-18): `9af64b2` fusionado a `main` y empujado a `origin/main`. Release del API: build de `packages/shared` y `apps/api`, respaldo `/opt/quorum-backoffice/**/dist.rollback-20261218-203827`, copia de `dist`, sin migraciones, `rollout restart`/`status` (pod `quorum-backoffice-api-855c49f5d5-hxx7z`, 1/1, 0 reintentos), `readyz` y `healthz` 200. Verificado en el pod: `device_approved` presente y `FCM_PROJECT_ID`, `FCM_ENVIRONMENT`, `FCM_SERVICE_ACCOUNT_JSON` configuradas. Rollback: restaurar los `dist.rollback-20261218-203827` y `rollout restart`.
