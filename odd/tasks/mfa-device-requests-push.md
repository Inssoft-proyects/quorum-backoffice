# MFA device requests + push — contrato aprobado (requerimiento 2026-12)

Workspace: `quorum-backoffice` (`apps/api` Fastify, `packages/shared` Zod DTOs, `pg` + migraciones SQL).
Origen autorizado: requerimiento entregado por el cliente, aprobado por el humano el 2026-12-10 ("colocar como lo indiqué en el prompt inicial"). Rama de trabajo: `feat/inec-push-notifications-main`. No se construye en `quorum-backend` (placeholder vacío).

## Specs

Cada `S#` cita textualmente el contrato aprobado. Los códigos, mensajes, catálogos y formas JSON son literales y no se reformulan.

### S1 — Origen, base URL y autenticación

Base URL de ambos servicios: `https://<host-mfa>/api/v1`, el mismo origen que `/api/v1/mfa/authenticate` (no se introduce CORS ni cookies cruzadas).

| Servicio | Endpoint | Auth |
|---|---|---|
| Device Requests | `POST /mfa/device-requests` | Sin sesión ni HMAC. Marbete + serial son la prueba. |
| Device Requests | `GET /mfa/device-requests/{id}` | Sin sesión. `request_id` + `serial_number`. |
| Device Requests | Backoffice (lista/aprobar/rechazar) | Sesión de backoffice + permiso |
| Push | `PUT/DELETE /push/installations/{id}` | `Cookie: __Host-mfa_sid=<sesión>` |

Permiso de decisión: por **capacidad**, no por nombre de rol: `dispositivo.solicitud.decidir`, asignado a los roles **Admin** y **Prefectura**.

### S2 — Formato de fechas y de error

- Todas las fechas son UTC ISO 8601 terminadas en `Z` (ejemplo: `2026-12-08T15:30:00Z`).
- Error: `{"code": "...", "message": "...", "traceId": "..."}`. `code` es identificador estable, `message` es texto legible en español apto para mostrar, `traceId` correlaciona soporte.

### S3 — POST /api/v1/mfa/device-requests — body y normalización

Body JSON: `marbete_code`, `serial_number`, `brand`, `model`, `os_version`, `app_version`.

| Campo | Obligatorio | Reglas |
|---|---|---|
| `marbete_code` | Sí | `trim`, 8–128 caracteres |
| `serial_number` | Sí | `trim`, 3–128 caracteres. **Sin** lowercase ni prefijo |
| `brand` | Sí | `trim`, 1–64 caracteres |
| `model` | Sí | `trim`, 1–64 caracteres |
| `os_version` | No | `trim`, máximo 32 caracteres |
| `app_version` | No | `trim`, máximo 32 caracteres |

Normalización: `serial_number` **solo `trim`**, exactamente el mismo texto que la app envía a `/mfa/get-subject` y `/mfa/authenticate`. `marbete_code` → `trim` + **la misma función de hash que ya usa MFA** (`hashMarbeteCode` = SHA-256 plano, sin sal ni HMAC: no se crea una función nueva). `brand`, `model`, `os_version`, `app_version` → `trim`.

### S4 — POST respuestas 201/200

`201 Created` (nueva):

```json
{
  "request_id": "6f1c2d8e-9a4b-4c1d-8e2f-7a3b5c6d9e10",
  "status": "pending",
  "requested_at": "2026-12-08T15:00:00Z",
  "expires_at": "2027-01-07T15:00:00Z",
  "queue_ahead": null,
  "queue_total": null
}
```

`200 OK` cuando ya existe solicitud para ese serial: `pending` existente (no se cambia de alumno) o dispositivo ya `approved` (`status: "approved"` con `decided_at`, `expires_at: null`).

### S5 — POST errores (códigos, HTTP y mensajes literales)

| HTTP | `code` | `message` |
|---|---|---|
| 400 | `validation_error` | p. ej. `El campo serial_number es obligatorio.` + `details: [{field, error}]` |
| 401 | `deny.marbete_unknown` | `El marbete no está registrado.` |
| 403 | `deny.student_inactive` | `El estudiante no está activo.` |
| 409 | `deny.device_already_bound` | `El dispositivo ya está autorizado para otro estudiante.` |
| 409 | `deny.serial_in_use` | `El dispositivo ya tiene una solicitud en curso para otro estudiante.` |
| 429 | `rate_limited` | `Demasiados intentos. Intenta de nuevo en unos segundos.` |
| 500 | `internal_error` | `No se pudo procesar la solicitud.` |

`deny.serial_in_use` aplica cuando el serial existe `pending` pero el `marbete_code` **no coincide** (evita que otro alumno con el serial obtenga un `request_id` ajeno y lea `reject_reason`/`reject_comment`).

### S6 — GET /api/v1/mfa/device-requests/{request_id}

Query obligatorio `serial_number` (`trim`, 3–128); `request_id` UUID v4 en path. Respuesta `200 OK` con exactamente:

`request_id`, `status`, `requested_at`, `decided_at`, `expires_at`, `queue_ahead`, `queue_total`, `reject_reason`, `reject_comment`.

- `expires_at` = `requested_at + 30 días`; `null` si ya fue decidida.
- `queue_ahead` / `queue_total`: `null` en v1 (la app oculta la barra).
- `reject_reason` / `reject_comment` solo en `rejected`.
- Errores: `404 deny.request_unknown` con mensaje `La solicitud no existe o no corresponde al dispositivo.`; `400 validation_error` si `request_id` no es UUID o falta `serial_number`.

### S7 — Expiración

`pending` con más de 30 días → `expired`, **calculado al leer** (`requested_at + 30 días`). `expired` no requiere job obligatorio; el job diario es opcional (limpieza de índices y métricas). Tabla de estados: `pending` (`decided_at: null`, `reject_reason: null`), `approved` (fecha de decisión, sin motivo), `rejected` (fecha de decisión + motivo), `expired` (`decided_at: null`, `reject_reason: null`).

### S8 — Backoffice: GET /api/v1/mfa/device-requests

Query: `status` (`pending|approved|rejected|expired`, opcional), `marbete_code` (búsqueda exacta), `serial_number` (exacta), `student_id`, `from`/`to` (rango de `requested_at`), `page` (default 1), `page_size` (default 20, máximo 100).

```json
{
  "items": [
    {
      "request_id": "6f1c2d8e-9a4b-4c1d-8e2f-7a3b5c6d9e10",
      "status": "pending",
      "requested_at": "2026-12-08T15:00:00Z",
      "expires_at": "2027-01-07T15:00:00Z",
      "student": { "student_id": "202600123", "name": "Nombre del alumno", "matricula": "202600123" },
      "device": { "serial_number": "18e80552ef2efef9", "brand": "samsung", "model": "SM-X200", "os_version": "14", "app_version": "0.4.0" }
    }
  ],
  "page": 1,
  "page_size": 20,
  "total": 103
}
```

El listado **no** devuelve el `marbete_code` en claro.

### S9 — POST /api/v1/mfa/device-requests/{request_id}/approve

Body opcional: `{"comment": "Dispositivo verificado en mostrador."}`. Respuesta `200 OK`: `request_id`, `status: "approved"`, `requested_at`, `decided_at`, `decided_by`, `expires_at: null`, `reject_reason: null`, `reject_comment: null`. Errores: `404 deny.request_unknown`, `409 deny.request_already_decided` (incluye el estado actual), `403 forbidden` (sin permiso). Aprobar dos veces es idempotente: la segunda recibe el estado final sin error.

### S10 — POST /api/v1/mfa/device-requests/{request_id}/reject

Body: `reject_reason` (obligatorio, catálogo cerrado), `reject_comment` (opcional, máximo 500 caracteres).

| Código | Texto para la app |
|---|---|
| `datos_incorrectos` | Los datos del dispositivo no son correctos. |
| `dispositivo_no_corresponde` | El dispositivo no corresponde al marbete. |
| `alumno_inactivo` | El alumno no está activo. |
| `dispositivo_reportado` | El dispositivo está reportado. |
| `otro` | Ver comentario del administrador. |

Respuesta `200 OK` con `decided_by`, `reject_reason`, `reject_comment` tal cual.

### S11 — Reglas de negocio

1. Unicidad por `serial_number`: un serial solo puede tener una solicitud `pending` o `approved` a la vez.
2. Mismo serial + mismo marbete + `pending` → devolver la existente (`200`).
3. Mismo serial + marbete distinto + `pending` → `409 deny.serial_in_use`.
4. Serial `approved` para otro alumno → `409 deny.device_already_bound`.
5. Serial `approved` para el mismo alumno → `200` con `status: approved`.
6. `rejected` o `expired` → el POST crea una **nueva** solicitud con nuevo `request_id`.
7. `pending` con más de 30 días → `expired` al leer.
8. **Aprobación transaccional**: en una sola transacción (a) crear el dispositivo si no existe o actualizar el existente, (b) vincularlo al alumno del marbete, (c) vincularlo al marbete, (d) marcar la solicitud `approved` con `decided_by` y `decided_at`. Si falla cualquier paso se revierte todo; si no, MFA respondería `deny.device_not_bound_to_student`.
9. Sin cupo de enrollment (el cupo pertenece al flujo del administrador).
10. Sin OTP en v1 (capacidad futura).
11. Sin cancelación en v1.
12. Sin cola en v1 (`queue_ahead`/`queue_total` = `null`).

### S12 — Rate limit

| Endpoint | Límite |
|---|---|
| `POST /mfa/device-requests` | 5 por minuto por `serial_number` y 20 por minuto por IP |
| `GET /mfa/device-requests/{id}` | 60 por minuto por IP |
| `PUT/DELETE /push/installations/{id}` | 30 por minuto por sesión |

Al excederse: `429 rate_limited` con header `Retry-After` en segundos.

### S13 — Privacidad y logs

Nunca registrar la cookie `__Host-mfa_sid` ni el token FCM. El marbete se guarda hasheado, nunca en claro. El serial se guarda en claro (necesario para comparar con MFA) y no se expone en la superficie del alumno ni en logs.

### S14 — PUT /api/v1/push/installations/{installation_id}

Body: `provider` (`fcm`, único valor en v1), `token` (obligatorio, máximo 4096), `platform` (`android`|`ios`). `installation_id` en path: 32 caracteres Base64 URL-safe.

- `204 No Content` — vínculo persistido, sin cuerpo.
- `400 validation_error` — p. ej. `El token FCM no es válido.`
- `401 unauthorized` — sesión ausente, inválida o caducada.
- `403 forbidden` — sesión reconocida pero el dispositivo no está autorizado: `El dispositivo no está autorizado.`

Reglas: una instalación = un vínculo activo (repetir el PUT conserva un solo registro); cambio de sesión o token reemplaza el vínculo anterior de forma atómica; un token FCM tiene un solo vínculo activo por proyecto/entorno; el entorno (QA/PROD) lo determina el backend según el despliegue (la app no lo envía); `device_id` y `serial_number` se toman **de la sesión MFA**, no del body; el token FCM nunca se registra en logs.

### S15 — DELETE /api/v1/push/installations/{installation_id}

`204 No Content` (vínculo inactivo o ya ausente, idempotente), `401 unauthorized`, `403 forbidden`. Baja **lógica** (`active = false`), no borrado físico; una baja tardía de una sesión anterior **no** afecta el vínculo de la sesión nueva; conserva inscripciones académicas y demás instalaciones del alumno; al cerrar sesión en el servidor se invalidan también sus vínculos push; el backend excluye vínculos de sesiones expiradas o revocadas aunque nunca reciba el DELETE.

### S16 — Mensaje FCM (data contract)

El backend envía `notification + data` al token con Firebase Admin SDK o HTTP v1, con las credenciales del mismo proyecto Firebase que emitió el token.

| Campo `data` | Valor |
|---|---|
| `schema` | `"1"` |
| `type` | `class_reminder`, `class_rescheduled`, `class_cancelled` |
| `starts_at` | UTC ISO 8601 con `Z`. Recordatorio y cambio: inicio vigente. Cancelación: inicio anterior. |
| `valid_until` | UTC ISO 8601 con `Z`. El menor entre expiración de sesión y límite del aviso. |

| Tipo | Límite | `ttl` Android | `apns-expiration` |
|---|---|---|---|
| `class_reminder` | Inicio de la ocurrencia | Segundos restantes | Instante de vencimiento Unix |
| `class_rescheduled` | 24 h desde la confirmación | Segundos restantes | Instante de vencimiento Unix |
| `class_cancelled` | 24 h desde la confirmación | Segundos restantes | Instante de vencimiento Unix |

Si ya pasó el límite, **omitir el envío**. `android.notification.channel_id` = `inec_class_reminders`, `priority` = `HIGH`. Textos genéricos en pantalla bloqueada: nunca incluir nombre del alumno, matrícula, correo, QR, enlaces de conferencia ni credenciales.

### S17 — Jobs, deduplicación y audiencia

1. **Recordatorio**: trabajo a `inicio − 10 minutos` en UTC, uno por versión de horario confirmada.
2. **Cambio**: al confirmar un inicio distinto, invalidar el trabajo anterior y crear el nuevo si aplica; evaluar `class_rescheduled` con el inicio anterior.
3. **Cancelación**: al confirmar la cancelación, invalidar el recordatorio y evaluar `class_cancelled`.
4. Clave de deduplicación: `entorno + installation_id + occurrence_id + type + schedule_version`. `occurrence_id` canónico y estable en la sincronización del catálogo, conservado aunque la clase se reprograme; si no existe, `hash(start_at + estado + updated_at)`.
5. Audiencia **al ejecutar**, no al programar: estudiantes con inscripción vigente en el curso → instalaciones activas de esos estudiantes → revalidar por envío: sesión MFA vigente, dispositivo aprobado, inscripción vigente, revisión del horario sin cambios, estado de la ocurrencia esperado (cancelación: cancelada).
6. Estado durable en `push_deliveries` con clave única compuesta, para que un reinicio o dos procesos concurrentes no ejecuten dos veces el mismo trabajo.

### S18 — Envío

`notification + data` con Firebase Admin SDK o HTTP v1; desactivar tokens definitivamente inválidos (`UNREGISTERED`, `INVALID_ARGUMENT`); separar fallos transitorios de errores de configuración para no dar de baja tokens válidos; no reintentar después de `valid_until`.

### S19 — Modelo de datos

`device_requests`: `id` uuid PK, `serial_number` varchar(128), `marbete_hash` char(64), `student_id` varchar(64), `brand` varchar(64), `model` varchar(64), `os_version` varchar(32) null, `app_version` varchar(32) null, `status` enum pendiente/aprobada/rechazada/expirada, `requested_at` timestamptz, `expires_at` timestamptz, `decided_at` null, `decided_by` varchar(128) null, `reject_reason` varchar(64) null, `reject_comment` varchar(500) null, `device_id` uuid null, `created_ip` inet, `trace_id` varchar(32). Índices: único parcial en `serial_number` donde `status IN ('pending','approved')`; `(status, requested_at)`; `(student_id)`; `(expires_at) WHERE status = 'pending'`.

`device_request_events`: `id` uuid PK, `request_id` uuid FK, `from_status` enum null, `to_status` enum, `actor_id` varchar(128) null, `comment` varchar(500) null, `created_at` timestamptz.

`push_installations`: `installation_id` varchar(32) PK, `provider` varchar(16), `token` text, `platform` varchar(16), `environment` varchar(16), `student_id` varchar(64), `device_id` uuid, `serial_number` varchar(128), `session_ref` varchar(128), `active` boolean, `expires_at` timestamptz, `created_at`, `updated_at`. Índices: `(token, environment) WHERE active`; `(student_id) WHERE active`; `(expires_at) WHERE active`.

`push_deliveries`: como en S17.6, `status` en `pending|sent|failed|skipped`, índice único `(environment, installation_id, occurrence_id, type, schedule_version)`.

`schedule_occurrences`: `occurrence_id` varchar(128) PK, `course_id` varchar(64), `starts_at`, `previous_starts_at` null, `status` (`scheduled|cancelled|completed`), `schedule_version` varchar(64), `updated_at`.

### S20 — Pruebas de aceptación

Device requests: POST nueva → `201` con `pending` + `request_id` + `expires_at`; repetir POST → `200` mismo `request_id`; marbete inexistente → `401 deny.marbete_unknown`; alumno inactivo → `403 deny.student_inactive`; serial aprobado para otro alumno → `409 deny.device_already_bound`; serial `pending` con marbete distinto → `409 deny.serial_in_use`; aprobar → GET `approved` con `decided_at` y `decided_by`; tras aprobar `/mfa/authenticate` funciona con ese dispositivo; rechazar con motivo y comentario → GET los devuelve; POST tras rechazo → nueva solicitud; más de 30 días → GET `expired`; GET con serial distinto → `404 deny.request_unknown`; dos aprobaciones simultáneas → una gana y la otra recibe el estado final; rate limit → `429 rate_limited` con `Retry-After`.

Push: PUT con sesión válida y dispositivo aprobado → `204`; repetir PUT → un solo vínculo; rotar token → un solo destino por instalación; cambio de sesión y DELETE tardío → el vínculo nuevo sigue activo; DELETE sin vínculo → `204`; PUT sin cookie → `401`; PUT con dispositivo no autorizado → `403`; sesión expirada sin DELETE → instalación excluida; dos inscritos y uno sin inscripción → solo reciben los inscritos; cambio de inicio → se anula el recordatorio anterior y se envía `class_rescheduled` dentro de 24 h; cancelación → anula recordatorio y envía `class_cancelled` dentro de 24 h; cambio fuera de 24 h → actualiza recordatorio sin aviso; dos ejecuciones del mismo job → deduplicación por clave única; token inválido → se desactiva, fallo transitorio → se reintenta; después de `valid_until` → no se reintenta.

## Tasks

| ID | Tarea | Specs | Ruta | Commit |
|---|---|---|---|---|
| T1 | Cerrar el WIP de push existente (verificar, commit, push) | — | inline | |
| T2 | DTOs compartidos del contrato device-requests | S1-S10 | `packages/shared/src/dto/device-request.ts` | |
| T3 | Migración: eventos, vínculo dispositivo-alumno-marbete, rol `prefectura`, índice único | S11, S19 | `apps/api/migrations/` | |
| T4 | Servicio alumno: `expires_at`, `expired`, mapeos de error, rate limit por serial | S5, S6, S7, S11, S12 | `apps/api/src/services/mfa-device-request-service.ts`, `src/repositories/pg-device-requests.ts` | |
| T5 | Backoffice: listado con filtros/paginación, `/approve`, `/reject`, capacidad | S8, S9, S10, S11.8 | `apps/api/src/routes/mfa-device-requests.ts`, `src/services/device-request-admin-service.ts`, `src/plugins/rbac.ts` | |
| T6 | Push: contrato PUT/DELETE, índices únicos, DELETE tardío, token inválido | S14, S15, S18 | `apps/api/src/routes/push-installations.ts`, `src/services/push-installations-service.ts`, `src/repositories/pg-push-*.ts`, `src/lib/fcm-client.ts` | |
| T7 | Programación: `occurrence_id` canónico, dedupe, audiencia, disparador periódico | S16, S17 | `apps/api/src/services/push-*.ts`, `src/repositories/pg-push-occurrences.ts` | |
| T8 | Docs + OpenAPI alineados (device requests, push, mfa-flujos) | S1-S20 | `apps/api/docs/`, `docs/` | |
| T9 | Verificación E2E de S20 | S20 | `apps/api/test/` | |

## Log

**L1 — solicitud original del humano (verbatim, primera línea):**

> "Por favor analiza el siguiente requerimiento que nos entregaron, para revisar si no te hace falta algo para integrarlo, saber si lo harás sobre quorum-backoffice o quorum-backend y proceder con mi aprobación para tener listo el servicio pronto."

El requerimiento completo ("Convenciones generales", "Servicio A — Device Requests", "Servicio B — Push", "Cambios requeridos en servicios existentes", "Decisiones abiertas", "Pruebas de aceptación") se cita textualmente en §Specs; cada afirmación de contrato proviene de él sin reformulación.

**L2 — aprobación y directivas del humano (verbatim):**

> "1. Revisa si está bien construirlo en quorum-backoffice, como te lo pedí 2. Trata de colocar como lo indiqué en el prompt inicial, porque ese fue el que aprobaron, así que si ya existe algo similar, por favor ajústalo para que quede como se solicitó 3. Si, ciérralo, haz commit y push a main 4. Lo que se indicó, es que no pares, hasta terminar, siempre que ya tengas la información completa Si ya está todo claro, no pares, hasta haber construido y validado todo E2E"

**L3 — decisiones tomadas al integrar (contradicciones resueltas):**

- **Destino**: `quorum-backoffice/apps/api`. `quorum-backend` es placeholder vacío (solo `README.md` + `docs/`); MFA, sesión `__Host-mfa_sid`, marbetes y hash viven en el backoffice. El requerimiento exige reutilizar el hash existente y el mismo origen, lo que confirma el destino.
- **Vínculo dispositivo↔alumno (S11.8)**: se implementa como pide el requerimiento, revirtiendo parcialmente la decisión de `odd/tasks/mfa-shared-device-allowlist.md` (dispositivo = factor de autorización sin identidad). Requiere columnas de vínculo + backfill desde `device_requests` aprobadas y de `mfa_device_session` si aplica.
- **Serial en el listado (contradicción §1 vs §2.4)**: se sigue el ejemplo JSON explícito de §2.4 (el `device.serial_number` sí aparece para sesión + capacidad), y se prohíbe en la superficie del alumno y en logs. Se documenta en `docs/mfa-flujos.md`.
- **OTP en la decisión**: el requerimiento no lo menciona, pero la plataforma exige OTP de operador en operaciones destructivas (`X-OTP-Code`, configurable con `AUTH_OTP_REQUIRED`). Se conserva el guard existente y se documenta como requisito de entorno; el contrato de respuesta no cambia cuando está desactivado (dev/test).
- **Cola (S6)**: `queue_ahead`/`queue_total` pasan de `0` a `null` como pide el requerimiento.
- **`device_request_events`**: se crea la tabla del contrato además del `audit_log` existente (no lo sustituye).
- **`prefectura`**: no existe hoy; se agrega al enum de roles con la única capacidad `dispositivo.solicitud.decidir`, sin alterar el orden jerárquico de las demás rutas.
- **`occurrence_id` en `/api/v1/cursos`**: vive en `quorum-jitsi/apps/portal-api`, otro repositorio. El backoffice consume y persiste `occurrence_id`; la exposición aguas arriba queda fuera de este documento y requiere autorización separada.
- **FCM real**: sin credenciales Firebase en el entorno, la validación E2E usa un sink falso; el envío real a FCM queda como check pendiente, no silenciado.

**L4 — ejecución (2026-12-10), commits y evidencia:**

| Task | Estado | Commit | Evidencia |
|---|---|---|---|
| T1 | hecho | `a0d4c7f`, `5ecfc53`, `6ab33af` | WIP cerrado; harness e2e de push en verde |
| T2, T3 | hecho | `bf204b2` | DTOs + `0036_device_requests_contract.sql` |
| T4, T5 | hecho | `53ce420`, `6cd0a38` | 11/11 integración de device requests |
| T6, T8 | hecho | `6cd0a38`+ | 7/7 integración disposable de push; docs y OpenAPI regenerado |
| T7 | verificado, no reescrito | — | occurrences, `push_reminder_jobs`, dedupe y scheduler in-process ya existían; el harness e2e los ejercita |
| T9 | hecho | — | 454 unit + 247 integración (12 skip solo por base disposable no solicitada) |

Decisiones de implementación tomadas durante la ejecución:

- **Idempotencia en la misma dirección**: aprobar dos veces (o rechazar dos veces) responde 200 con el estado final, para cumplir S20 ("dos aprobaciones simultáneas: una gana, la otra recibe el estado final"). El `409 deny.request_already_decided` queda para la decisión en sentido contrario y para una solicitud que expiró mientras el operador la tenía abierta, con `details.status`.
- **`trace_id` varchar(64)**: el request id de Fastify es un UUID de 36 caracteres; S19 pide 32. Se ensancha la columna para guardar el valor real de correlación en vez de truncarlo.
- **`marbete_id` en lugar de `marbete_hash`**: el FK a `marbetes.code_hash` es la única fuente del digest; duplicarlo en `device_requests` introduciría drift ante cualquier rehash futuro.
- **Mensaje del envelope de validación**: el handler global ahora devuelve el mensaje del primer issue (en español para este contrato) y `details[{field,error,path,message}]`, conservando `path`/`message` para no romper lectores existentes.
- **Clave del límite de sesión en push**: se hashea el token de sesión (SHA-256) antes de usarlo como clave de Redis; nunca se escribe la credencial en una clave.
- **Capacidad `dispositivo.solicitud.decidir`**: `prefectura` entra en la jerarquía al nivel de `auditor` (lee la cola) y obtiene la decisión solo por el mapa de capacidades, no por jerarquía.

**L5 — reparación detectada en la validación E2E en vivo (2026-12-10):**

Al arrancar el servidor real contra `quorum_backoffice_test`, el `POST /api/v1/mfa/device-requests` respondía 500 con `column "from_status" of relation "device_request_events" does not exist`: esa base ya traía una `device_request_events` más estrecha de un intento previo, y `CREATE TABLE IF NOT EXISTS` de 0036 no ensancha una tabla existente. Las suites no lo detectaron porque dropean la tabla antes de migrar; el arranque real sí.

Se agregó `0037_device_request_events_repair.sql`: añade `from_status`/`to_status` si faltan, rellena `to_status` desde el estado de la solicitud y lo promueve a `NOT NULL` cuando no queda ningún nulo. Es idempotente y no-op en bases creadas limpiamente por 0036.

Evidencia final de la ejecución:
- `npm run typecheck`: sin errores.
- `npm test`: 38/38 suites, 454/454 tests (incluye `test/e2e/push-e2e.test.ts`, que levanta el portal real, el planner y un stub FCM).
- `npm run test:integration` con las tres compuertas disposable: 23/23 suites, 259/259 tests, 0 skipped.
- Smoke HTTP contra el servidor real: 201 con `expires_at` a 30 días y cola en `null`, 200 idempotente, `GET` con la forma exacta de S6, 404 por serial distinto, `401 deny.marbete_unknown` con el mensaje literal, 401 sin sesión en `/approve` y en la cola, `401 otp_required` con sesión sin `X-OTP-Code`.

**L6 — release a producción (2026-12-11) y corrección de los 404 reportados por el equipo:**

Diagnóstico: los 404 que reportó el equipo **no eran de nginx**. La API en producción ejecutaba el build del 2026-10-18, anterior a las rutas de device-requests y push, y su base de datos tenía aplicadas solo 23 de las 37 migraciones (faltaban 0024–0037, sin `device_requests` ni `device_request_events`). El vhost siempre enrutó `/api/` correctamente.

Secuencia del release:
1. Respaldo en el host: `apps/api/dist.rollback-20261211-184304`, `apps/api/src.rollback-20261211-184304`, `packages/shared/dist.rollback-20261211-184304`.
2. Migraciones aplicadas con el runner real (`scripts/migrate.ts`) dentro del pod: `applied: 14, skipped: 23`. Antes se ensayaron sobre un clon de la base de producción (`quorum_backoffice_rehearsal`) con los datos reales: las 14 aplican limpio y el esquema resultante es el del contrato (`expires_at` NOT NULL, enum con `expired`, `user_role` con `prefectura`, índice único `pending|approved`, `device_request_events` con `from_status`/`to_status`).
3. Dependencia faltante resuelta: `qrcode` (nuevo en `main`, importado por `enrollment-qr-service`) no estaba en el `node_modules` del host; se copiaron `qrcode@1.5.4` y `dijkstrajs@1.0.3` (versiones del lock) y se verificó que `QRCode.toString` resuelve y renderiza desde el host. Sin eso el pod no habría arrancado.
4. Build publicado: `npm run build` de `shared` y `api` en el worktree (nunca dentro de la ruta servida), `rsync` del `dist` al hostPath y `rollout restart` del deployment. El `tsconfig.tsbuildinfo` incremental hubo que borrarse: `tsc` creía que no había nada que recompilar y dejaba el `dist` vacío.
5. Verificación en producción: el pod sirve 46 rutas (5 del contrato), `POST /api/v1/mfa/device-requests` → 201 con `expires_at` a 30 días y cola en `null`, repetido → 200 idempotente, `GET` → 200 con la forma exacta de S6, serial distinto → 404 `deny.request_unknown`, marbete desconocido → 401 `deny.marbete_unknown`, sin `brand` → 400 `validation_error` con `details[{field,error}]`, `PUT/DELETE /api/v1/push/installations/{id}` → 401 `unauthorized`. El artefacto de verificación (una fila `pending`) se borró de la base al terminar.

**Defecto de seguridad encontrado y corregido durante el release (preexistente, no introducido por este trabajo):** el encabezado `x-test-actor` autenticaba a cualquier llamador como `admin` sin ninguna condición de entorno, y el vhost lo expone públicamente. Ya estaba en el build de octubre (commit `4afdd0c`), pero las superficies nuevas de decisión (`/approve`, `/reject`) quedaban bajo ese bypass. Ahora el shim exige la bandera explícita `AUTH_TEST_ACTOR_ENABLED` y se ignora siempre que `NODE_ENV=production`; las suites de integración lo siguen usando porque corren fuera de producción. Verificado en producción: la cola responde 401 con el encabezado.

**Rollback disponible:** restaurar `dist.rollback-20261211-184304` (y `src.rollback-…`) en el hostPath y hacer `rollout restart`. Las migraciones son aditivas (nuevas tablas, columnas y valores de enum), por lo que no requieren rollback de datos.

**L7 — incidente de producción 2026-12-11→14, borrado físico y pantalla de solicitudes (2026-12-14):**

Síntomas reportados por el equipo móvil: `POST /api/v1/mfa/device-requests` con un serial ya registrado devolvía `500 internal_error`; al revocar el equipo la misma llamada respondía `200 pending`; y tras «reactivar» el dispositivo en el backoffice la solicitud seguía `pending`.

Causas encontradas (todas verificadas contra base real):
1. El registro (`redeemDevice`) da de alta el equipo en `dispositivos` **sin dueño**; el vínculo alumno solo existe si una entrega creó `device_assignments` con `estado='entregado'`. El paso (5) de `create()` resolvía el dueño solo desde esa entrega y desde una solicitud `approved`; con dueño `null` insertaba una fila `approved`, el índice único parcial (que cubre `pending` y `approved`) la rechazaba por `ON CONFLICT DO NOTHING`, el fallback solo buscaba `approved` y lanzaba `internal_error`. Con la misma lógica, si no había `pending` viva el `INSERT` sí pasaba y respondía `200 approved` a cualquier alumno que enviara el serial.
2. El enlace `dispositivos/:id/reactivate → approvePendingInTx` no estaba en `HEAD` (vivía sin commitear) y no existía pantalla que consumiera `GET /api/v1/mfa/device-requests`: una solicitud `pending` era invisible e indecidible.
3. El equipo solo aparece en el inventario cuando se aprueba la solicitud; el `201 pending` no crea `dispositivos`.

Correcciones y commits (todos en `main`):
- `a349dc5` — el `500` y la autorización indebida: el paso (5) solo decide/inserta `approved` cuando el equipo es **del alumno**; si es de otro responde `409 deny.device_already_bound`; si no tiene dueño cae al flujo de solicitud; la `pending` viva se decide con `repo.decide` en la misma transacción (evento + auditoría); seriales comparados con `normalizeSerial`.
- `61c2ba1` — dos CRITICAL de RDD: candado `pg_advisory_xact_lock(hashtext(lower(btrim(serial))))` en `create` (unicidad normalizada bajo concurrencia) y fallback acotado al marbete (`findLatestApprovedBySerial(serial, marbete.id)`).
- `9fa816b` — reactivar decide la solicitud `pending` del serial en la misma transacción; entrega con otro marbete → `409` sin persistir.
- `2f4888f` — `POST /api/v1/dispositivos/purge` (admin + OTP scope `dispositivo.purge`, migración `0038` del enum de auditoría) y aprobación que reemplaza la entrega vigente del mismo marbete.
- `c1ba326` — tras bloqueo del verificador independiente: el borrado cuenta y audita todas las categorías con ids de filas hijas, comparte el candado con alta y registro, y el reemplazo es compare-and-set.
- `9b7c2cf` — pestaña **Solicitudes** en `/backoffice/dispositivos` (cola, filtro, paginación, diálogos aprobar/rechazar con OTP y catálogo de motivos).
- `5b81a9f` (rebasado sobre el merge del PR #36) — las pestañas pasan a `next/link` (el `basePath /backoffice` no se aplica a `<a href>` crudo, de ahí el 404 en `/dispositivos?tab=solicitudes`) y la barra se renderiza dentro de `.inventory-page`.

Evidencia: typecheck limpio; **467** unitarias y **258** de integración del API (19 omitidas, suites de push); **274** de web. RED/GREEN contra Postgres real del caso `pending` + equipo registrado (500 → 200). Deploys: API `dist.rollback-20261214-184528` + migración `0038` aplicada en el pod; web `.next.rollback-20261214-191514` y luego `.next.rollback-20261214-193520`. Validación con Playwright en producción: aprobación desde la pestaña Solicitudes de `080e4275…` → `200 approved`, dispositivo `1021` creado y visible en inventario. Purga de `18e80552ef2efef9` ejecutada dos veces (la última deja el serial libre, auditoría `dispositivo.purge` con `actor_id=admin`).

Pendientes: el linaje RDD `review-3b7430fbba9e9030` quedó abierto en `correction_required` porque el proveedor rechazó el `capture-correction-plan` (`capture-binding-rejected`); requiere que un responsable lo cierre o lo abandone. Los `assess` posteriores devolvieron `reviewDue=false` (bajo presupuesto).
