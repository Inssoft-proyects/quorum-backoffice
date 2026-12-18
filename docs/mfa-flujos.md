# Flujos de trabajo MFA — revisados y cerrados

Documento de referencia para ejecutar los flujos de **autenticación MFA** y de
**acceso a videoconferencia** de la suite Quorum. Describe, para cada flujo:

1. qué se necesita para iniciar y seguirlo,
2. a qué **endpoint** se llama (método, payload, respuesta),
3. qué **token** de secrets se requiere (y a quién pedirlo).

Los scripts que automatizan estos flujos están en `apps/api/scripts/` y ya están
probados de punta a punta contra el entorno real (sin mocks).

---

## 1. Requisitos generales (para iniciar cualquier flujo)

- **Acceso de red** a los hosts. Desde la dev-box se usan port-forwards; en otro
  entorno se usan las URLs públicas:

  | Servicio | URL local (port-forward) | URL pública |
  |---|---|---|
  | API Backoffice | `http://127.0.0.1:4100` | `https://backoffice.inecuni.com` |
  | Servicio OTP | `http://127.0.0.1:4200` | `https://otp.inecuni.com` |
  | Proxy Jitsi (videoconferencia) | — | `https://quorum.inecuni.com` |

- **Herramientas** instaladas (los scripts las verifican): `curl`, `openssl`,
  `python3` y `kubectl`.
- **Tokens HMAC** (sección 2). **Contacta al área de desarrollo para obtenerlos.**
- **Datos de fixture** (sección 3) para el ejemplo válido.

---

## 2. Secretos / tokens (NO se publican aquí)

Los tokens HMAC viven en el Secret de Kubernetes
`quorum-backoffice/quorum-backoffice-api-secret` y **no se incluyen en este
documento**. Si un flujo los requiere, **ponte en contacto con el área de
desarrollo** para que te los proporcione por un canal seguro (nunca en chat,
tickets o correo).

| Token | Uso | Dónde vive |
|---|---|---|
| `OTP_SERVICE_TOKEN` | Firmar `POST /v1/otps` (emitir el OTP de acceso) | Secret `quorum-backoffice-api-secret`, clave `OTP_SERVICE_TOKEN` |
| `BACKOFFICE_SERVICE_TOKENS` | Firmar `POST /api/v1/mfa/get-subject` (S2S) | Secret `quorum-backoffice-api-secret`, clave `BACKOFFICE_SERVICE_TOKENS`, formato `canvas:<secret>` |

> Los scripts `mfa-*.sh` leen estos secretos **automáticamente** vía `kubectl`;
> no necesitas exportarlos a mano. La firma es
> `HMAC-SHA256(secret, "<ts>.<cuerpo-json-exacto>")` en hex, con cabecera
> `Authorization: HMAC <name> <ts> <sig>`.

---

## 3. Datos de fixture (ejemplo válido de punta a punta)

| Campo | Valor |
|---|---|
| Matrícula SIS | `TOPGR4` |
| Subject (`canvas_user_id`) | `13` |
| Marbete | `VALIDO-2609982468` |
| Serial del dispositivo | `f401e1afcfd09b16` |
| Room (videoconferencia) | `sesion-de-prueba` (o `Curso-de-prueba`) |

---

## 4. Flujo 1 — Inicio de sesión desde la App móvil

**Script:** `apps/api/scripts/mfa-mobile-login.sh`

**Resumen:** resolver la identidad del alumno → emitir un OTP de acceso →
autenticarlo y obtener su `session_id`.

### 4.1 Pasos y endpoints

| # | Endpoint | Auth | Request (payload) | Response (salida) |
|---|---|---|---|---|
| 1 | `POST {BACKOFFICE}/api/v1/mfa/get-subject` | 🔑 HMAC S2S (`BACKOFFICE_SERVICE_TOKENS`) | `{"marbete_code":"…","serial_number":"…"}` | `{"canvas_user_id":13,"matricula":"TOPGR4"}` |
| 2 | `POST {OTP}/v1/otps` | 🔑 HMAC (`OTP_SERVICE_TOKEN`) | `{"subject":"13","scope":"mfa.access"}` | `{"id":"…","token":"K7QM3X","subject":"13","scope":"mfa.access","expires_at":"…",…}` |
| 3 | `POST {BACKOFFICE}/api/v1/mfa/authenticate` | 🟢 (el flujo ES la autenticación) | `{"marbete_code":"…","serial_number":"…","otp":"K7QM3X"}` | `{"canvas_user_id":13,"student_name":null,"student_email":null,"matricula":"TOPGR4","role":"student","session_id":"…","expires_at":"…"}` |

> **Nota del paso 1:** hoy `get-subject` **aún no está desplegado** (PR #19 sin
> mergear). El script lo omite por defecto usando `SUBJECT=13` y solo lo resuelve
> si se indica `USE_GET_SUBJECT=1`.

### 4.2 Cómo ejecutarlo

```bash
cd /planQuorum/dev/quorum-backoffice/apps/api/scripts
./mfa-mobile-login.sh
```

La App móvil usa el campo **`session_id` del body** (no la cookie).

---

## 5. Flujo 2 — Acceso a una videoconferencia

**Script:** `apps/api/scripts/mfa-videoconference-join.sh`

**Resumen:** resolver/identificar al alumno → emitir un OTP de acceso → unirlo a
la sala Jitsi y obtener la `joinUrl` (con JWT de admisión).

### 5.1 Pasos y endpoints

| # | Endpoint | Auth | Request (payload) | Response (salida) |
|---|---|---|---|---|
| 1 | `POST {BACKOFFICE}/api/v1/mfa/get-subject` | 🔑 HMAC S2S | `{"marbete_code":"…","serial_number":"…"}` | `{"canvas_user_id":13,"matricula":"TOPGR4"}` |
| 2 | `POST {OTP}/v1/otps` | 🔑 HMAC (`OTP_SERVICE_TOKEN`) | `{"subject":"13","scope":"mfa.access"}` | `{…,"token":"K7QM3X",…}` |
| 3 | `POST {JOIN}/join` | 🟢 (el OTP es de un solo uso) | `{"room":"sesion-de-prueba","marbete_code":"…","serial_number":"…","otp":"K7QM3X"}` | `{"joinUrl":"https://quorum.inecuni.com/sesion-de-prueba?jwt=…"}` |

### 5.2 Cómo ejecutarlo

```bash
cd /planQuorum/dev/quorum-backoffice/apps/api/scripts
./mfa-videoconference-join.sh                        # room por defecto: Curso-de-prueba
ROOM='sesion-de-prueba' ./mfa-videoconference-join.sh  # sala específica
```

Abre la `joinUrl` resultante en el navegador para entrar a la videoconferencia.

---

## 6. Flujo 3 (subyacente) — Autenticación MFA (marbete + serial + OTP)

**Script:** `apps/api/scripts/mfa-authenticate-smoke.sh`

Es el núcleo común de los dos flujos anteriores: emitir el OTP y autenticarlo.

| # | Endpoint | Auth | Request | Response |
|---|---|---|---|---|
| 1 | `POST {OTP}/v1/otps` | 🔑 HMAC (`OTP_SERVICE_TOKEN`) | `{"subject":"13","scope":"mfa.access"}` | `{…,"token":"K7QM3X",…}` |
| 2 | `POST {BACKOFFICE}/api/v1/mfa/authenticate` | 🟢 | `{"marbete_code":"…","serial_number":"…","otp":"K7QM3X"}` | `{"canvas_user_id":13,…,"matricula":"TOPGR4","role":"student","session_id":"…",…}` |

```bash
cd /planQuorum/dev/quorum-backoffice/apps/api/scripts
./mfa-authenticate-smoke.sh
```

---

## 7. Endpoint nuevo — `POST /api/v1/mfa/get-subject`

Resuelve `marbete + serial` → `canvas_user_id` + matrícula SIS.

- **Estado:** código listo y probado; **pendiente de merge del PR #19**
  (https://github.com/Inssoft-proyects/quorum-backoffice/pull/19). Hasta que no
  se mergee, devuelve `404` en el API desplegado.
- **Auth:** 🔑 HMAC S2S sobre `BACKOFFICE_SERVICE_TOKENS` (caller `canvas`).
- **Request:** `{"marbete_code":"…","serial_number":"…"}`
- **Response (200):** `{"canvas_user_id":13,"matricula":"TOPGR4"}`
- **Denegaciones (401):** `deny.marbete_unknown`, `deny.student_inactive`,
  `deny.device_unknown`, `deny.idp_untrusted`.
  > El dispositivo es un factor de **autorización** y debe tener una asignación
  > vigente (`device_assignments` con `estado='entregado'`) para el marbete
  > leído: la combinación dispositivo-marbete es única. Un dispositivo `active`
  > y no revocado asociado a **otro** marbete responde `deny.device_unknown`.
  > La misma regla aplica a `POST /api/v1/mfa/authenticate` y a
  > `POST /api/v1/access-decisions` (donde el marbete vigente debe estar
  > asignado al alumno activo solicitado).

---

## 8. Solicitud de autorización de dispositivo (alumno + operador)

El alumno abre una solicitud con `POST {BACKOFFICE}/api/v1/mfa/device-requests`, enviando `marbete_code` (8–128 caracteres), `serial_number` (3–128, solo `trim`: el mismo texto que llega a `/mfa/get-subject` y `/mfa/authenticate`), `brand` y `model` (1–64, obligatorios) y opcionalmente `os_version` y `app_version` (máximo 32). El endpoint responde 201 al crearla, 200 cuando ya existe una solicitud `pending` del mismo serial y el mismo marbete (idempotente) o cuando el dispositivo ya está `approved` para ese alumno. Los errores son literales: `400 validation_error` (con `details[{field,error}]`), `401 deny.marbete_unknown`, `403 deny.student_inactive`, `409 deny.device_already_bound` (serial aprobado para otro alumno), `409 deny.serial_in_use` (serial `pending` con marbete distinto, para que nadie coseche el `request_id` ajeno), `429 rate_limited` con `Retry-After` (5 por minuto por serial y 20 por minuto por IP). La respuesta trae `requested_at`, `expires_at` (`requested_at + 30 días`) y `queue_ahead`/`queue_total` en `null` (v1 no tiene cola). El alumno consulta el resultado con `GET …/{request_id}?serial_number=…` (60 lecturas por minuto por IP), que devuelve `pending`, `approved`, `rejected` o `expired`; una `pending` con más de 30 días se lee como `expired` y deja de bloquear una solicitud nueva.

La cola de operador se consulta con `GET /api/v1/mfa/device-requests` (sesión + rol `auditor`), con filtros `status`, `marbete_code`, `serial_number`, `student_id`, `from` y `to`, y paginación `page`/`page_size` (20 por defecto, máximo 100). Cada ítem trae `student{student_id,name,matricula}` y `device{serial_number,brand,model,os_version,app_version}`, y nunca el `marbete_code` en claro. El operador decide con `POST …/{request_id}/approve` o `POST …/{request_id}/reject`, protegidos por la **capacidad** `dispositivo.solicitud.decidir` (roles `admin` y `prefectura`, ver `CAPABILITY_GRANTS` en `packages/shared/src/dto/auth.ts`) y por el OTP de operador (`X-OTP-Code`, scope `device_request.decide`). `reject` exige un `reject_reason` del catálogo cerrado (`datos_incorrectos`, `dispositivo_no_corresponde`, `alumno_inactivo`, `dispositivo_reportado`, `otro`) y acepta `reject_comment` de hasta 500 caracteres. Aprobar corre en una sola transacción: promueve el serial a `dispositivos` (reutiliza la fila si ya está `active`, reactiva la `revoked`), la vincula al alumno del marbete como entrega vigente en `device_assignments` (`estado='entregado'`), marca la solicitud `approved` con `decided_by`/`decided_at` y registra la transición en `device_request_events`. Si el marbete ya tenía una entrega vigente en otro dispositivo, esa entrega pasa a `devuelto` con motivo `replaced` y el dispositivo anteriormente asignado se revoca (`status='revoked'`, motivo `marbete_reasignado`) con auditoría `dispositivo.revoke`, en la misma transacción. Toda solicitud `approved` de otro dispositivo para el mismo marbete se marca `expired` (evento `approved -> expired` y auditoría `device_request.expire`), y su dispositivo activo se revoca si no está entregado con otro marbete; la migración `0040` reconcilia los casos previos. Decidir dos veces en el mismo sentido devuelve el estado final (idempotente); en sentido contrario, o sobre una solicitud ya expirada, responde `409 deny.request_already_decided` con el estado actual en `details.status`.

La cola de solicitudes pendientes es global y FIFO, ordenada por `(requested_at, id)`. En v1 los campos `queue_ahead` y `queue_total` se devuelven siempre en `null`; la app oculta la barra de progreso cuando son `null`.

### 8.1 Dónde se decide la solicitud en el backoffice

La cola tiene pantalla propia: `/backoffice/dispositivos?tab=solicitudes` (pestaña **Solicitudes**, junto a **Inventario** en `/backoffice/dispositivos`). Muestra alumno y matrícula, marbete (solo `public_uid`), serial, marca/modelo, estado —con el texto del motivo de rechazo y quién/cuándo decidió—, fechas y paginación, con filtro por estado que arranca en `pending`. La etiqueta de la pestaña lleva el número de pendientes. Solo las filas `pending` ofrecen **Aprobar** y **Rechazar**, y solo a quien tiene la capacidad `dispositivo.solicitud.decidir`; ambos diálogos piden el OTP de 6 caracteres con scope `device_request.decide` (y el comentario opcional; `reject` además el motivo del catálogo). Si la API responde `409 deny.request_already_decided`, el diálogo muestra el estado actual que viene en `details.status`.

El equipo **no** aparece en el inventario mientras la solicitud siga `pending`: recién se crea (o se promueve) al aprobar. Ese fue el motivo del reporte «el alta no se localiza en inventario»: la solicitud existía y no había dónde decidirla.

Al aprobar, si el dispositivo ya tiene una entrega vigente (`device_assignments` con `estado='entregado'`) **del mismo marbete** pero de otro alumno, esa entrega se reasigna al alumno de la solicitud aprobada (actualiza `student_id` y `entregado_por` con compare-and-set sobre el alumno leído). Si la entrega vigente es de **otro** marbete, la aprobación falla con `409 deny.device_already_bound` y no persiste nada: el alumno debe pedir la reasignación oficial a un administrador.

Reasignar el marbete a otro alumno o desasignarlo (`PATCH /api/v1/marbetes/{id}` con `canvasUserId`, o el rebind por discrepancia de SIS) también libera la entrega vigente (`devuelto`, motivo `replaced`) y revoca el dispositivo anteriormente vinculado (`marbete_reasignado`) con sus auditorías `dispositivo.devuelto` y `dispositivo.revoke` en la misma transacción.

### 8.2 Borrado físico de un dispositivo (solo API)

`DELETE /api/v1/dispositivos/{id}` es una **revocación lógica**. Para liberar por completo un serial existe `POST /api/v1/dispositivos/purge` con cuerpo `{ "serial_number": "..." }`, protegido por rol `admin` y OTP con scope `dispositivo.purge`. **No tiene pantalla en el backoffice a propósito**: se invoca solo desde la API.

En una sola transacción borra todo lo del serial (comparando `lower(btrim(serial_number))`): eventos de `device_request_events`, todas las solicitudes de cualquier estado en `device_requests`, y la fila de `dispositivos`; además limpia explícitamente `device_assignments`, `device_enrollment_devices` y `push_installations`, y desvincula `sessions.device_id`. Toma el mismo candado por serial normalizado que el alta, el registro y las decisiones, así que no puede cruzarse con ellos. Responde los conteos de lo destruido (`devices_deleted`, `requests_deleted`, `events_deleted`, `assignments_deleted`, `enrollment_devices_deleted`, `push_installations_deleted`, `sessions_device_id_unbound`, `requests_device_id_unbound`), `404` si el serial no existe en ninguna tabla, y deja una fila de auditoría `dispositivo.purge` (migración `0038`) con esos conteos, los ids del dispositivo, los `request_ids` eliminados y los ids de las filas hijas afectadas.

Reactivar el dispositivo en el backoffice (`POST /api/v1/dispositivos/{id}/reactivate`, Admin + OTP scope `dispositivo.reactivate`) **es también la decisión del operador**: si el serial tiene una solicitud `pending` vigente, la misma transacción la marca `approved` con el `decided_by` del operador, escribe el vínculo `entregado` en `device_assignments`, registra el evento con el comentario «Approved while reactivating the device in the backoffice.» y ambas auditorías (`dispositivo.reactivate` y `device_request.approve`) con el mismo `otpId`. No hay que aprobar la solicitud por separado. Si el dispositivo está entregado con **otro** marbete, la reactivación falla con `409 deny.device_already_bound` y no persiste nada: la solicitud sigue `pending` y el dispositivo sigue `revoked`. Sin solicitud pendiente, el comportamiento es el anterior: solo se restablecen `status`, `revoked_at` y `revoked_reason`, y una solicitud ya vencida se lee como `expired` en lugar de aprobarse.

## 9. Resumen de endpoints

| Método | Endpoint | Auth | Propósito |
|---|---|---|---|
| `POST` | `/api/v1/mfa/get-subject` | 🔑 HMAC S2S | marbete + serial → `canvas_user_id` + matrícula |
| `POST` | `/api/v1/mfa/authenticate` | 🟢 | autenticar (marbete + serial + OTP) → sesión estudiante |
| `POST` | `/v1/otps` | 🔑 HMAC | emitir OTP de acceso |
| `POST` | `/join` | 🟢 | unirse a videoconferencia → `joinUrl` |

**Tokens a solicitar al área de desarrollo:** `OTP_SERVICE_TOKEN` y
`BACKOFFICE_SERVICE_TOKENS` (ambos en `quorum-backoffice-api-secret`).
