# Registro y entrega de dispositivos (flujo del administrador)

Feature: segundo flujo de dispositivos, separado del flujo de acceso. El administrador presenta un QR que
identifica su autoridad y habilita el "modo registro" de la app móvil; la app lee el identificador del propio
equipo, lo da de alta y, en su caso, escanea el marbete del alumno para registrar la entrega. Sin transcripción
de datos. El flujo de acceso (login del alumno) queda intacto.
Repo: `quorum-backoffice` · Rama: `feat/device-enrollment-registro` (desde `main`) · Estado: autorizado para planificación (2026-11-30).

## Specs

Los `S#` citan textualmente al operador; no agregan requisitos no pedidos.

- **S1** — "Desde el Rol de Administrador desde la aplicación Web o para un usuario en la aplicación móvil con rol de administrador, presentar un QR que permita identificar al administrador".
- **S2** — "El QR sólo dentifica al administrador y permite poner a la App móvilos en modo de regristro, por lo que recupera la información del dispositivo y lo manda al API, con cadena de seguridad que se leyó desde el QR para poder registrarlo. El admin no sabe los números de seri y es lo que registrará entre otros datos."
- **S3** — "El númeor del Marbete es el mismo número del SIS, es decir el número de matrícular del alumno."
- **S4** — "Los marbetes son físicos y no se repiten, para ese caso, se tedrá que reasignar uno nuevo. Nuevamente reintero, el número del marbete es el SIS. Si se debe reemplazar el mismo alumno cambiaría en su matrícula (SIS)".
- **S5** — "por eso el marbete (Dispositivo físico), es quien manda, por sobre los registros en canvas, como primera opción."
- **S6** — "Como este flujo es para registrar, si el marbete aún no está registrado, se registrará bajo el mismo entendido que lo está haciendo un administrador, por lo que podrá darse de alta como marbete y el SIS en Canvas, para que sea un alumno registrado."
- **S7** — "El QR entregará una cadena para dar de alta por un tiempo y luego deberá generar una nueva (Sugiero que se refresque cada 5 minutos, pero si consideras un tiempo diferente, proponlo)". Confirmado: "Rotación: Me parece bien lo que sugieres".
- **S8** — "Le llamamos número de serie, pero es un dato que la App Móvil toma directo del dispositivo como identificador. Así que no hay riesgo, por eso quien registra y lee será la misma App Móvil".
- **S9** — "El algo que nosotros no tenemos de qué preocuparnos, el algoritmo que ya tiene la aplicación móvil, generará el ID del móvil y entregará marca y modelo. Así que nosotros sólo deberemos recibirlo con la seguridad correspondiente y registrarlo".
- **S10** — "el fin de registrar un dispositivo y en su caso, asociarlo con un marbete de un usuario, para asignarlo y poder hacerle entrega al alumno de su dispositivo, de esa manera se registrará sin tener que transcribir los datos."
- **S11** — "De ese admin journey, permitirá dar de alta dispositivos y en su caso alta y asociarlos con los marbetes, rápidamente y sin tener que transcribir datos. Todo es por medio de la Aplicación Móvil."
- **S12** — "El acceso es el flujo que dices 'Prescedente implementado', eso está bien y es el login del alumno. Sin embargo, lo que estoy ahora pidiendo es un nuevo flujo y quien lo inicia y ejecuta, es para el administrador".
- **S13** — "Si, procede también con la parte del DELETE que sugieres. Y del resto está bien como propones".

## Frontera con el flujo de acceso (no negociable)

Este feature **NO** modifica: `POST /api/v1/mfa/authenticate`, `POST /api/v1/mfa/get-subject`,
`POST /api/v1/access-decisions`, `POST|GET /api/v1/mfa/device-requests` (ni su cola ni su decisión), la tabla
`device_requests`, la migración `0022_drop_device_assignment.sql` ni la regla vigente
"dispositivo = autorización (lista blanca), no identidad" (`odd/tasks/mfa-shared-device-allowlist.md` S1–S6).

La entrega registrada aquí **no** participa en ninguna decisión de acceso. Un equipo entregado al alumno A
sigue siendo elegible para el alumno B en el flujo de acceso; eso es intencional y consistente con S5 del
documento citado.

## Contrato derivado (evidencia de código, no requisito nuevo)

- **D1 — Dos planos de autorización, un solo momento humano.** El administrador autentica con sesión + rol
  `admin` + OTP de operador **al abrir el registro** (la cadena). Los dos canjes (`registro del equipo` y
  `entrega`) se autorizan con la cadena y **sin sesión**, porque la app que ejecuta corre en el equipo que se
  está registrando y no tiene sesión de administrador. Es la única forma de que el journey se ejecute en una
  sola mano (S8, S11).
- **D2 — Rotación de la cadena.** Ventana de 300 s (S7) con tolerancia de una ventana anterior (+60 s) para no
  fallar un escaneo en el borde. La cadena se deriva por ventana (`exp` alineado al paso de 5 min) y el
  servidor decide la validez, nunca el reloj del cliente. El registro tiene vida propia: 30 min por defecto,
  máximo 8 h, revocable en un clic; revocar mata las cadenas vivas porque el validador consulta `revoked_at`.
- **D3 — Cupo por registro, no por IP.** El sujeto del rate limit es `registro_id` (cupo 1–50, default 10). Se
  conserva un tope por IP amplio solo como red anti-abuso; el defecto del precedente (un solo presupuesto por
  IP tumbaba al sexto alumno detrás de un NAT) no debe repetirse (`mfa-device-requests.md` L11).
- **D4 — Marbete de identidad visible = SIS.** `marbetes.public_uid` es el SIS impreso (único global; los
  marbetes no se repiten, S4). `canonical`, la creación de marbete acepta un `secret_code` opcional: si se
  envía, `code_hash = sha256(secret_code)` y `public_uid = code`; si no, ambas capas son el mismo valor. Esto
  sostiene las dos realidades físicas sin migrar datos y sin degradar el flujo de acceso, que sigue usando
  `code_hash`. El DTO `CreateMarbeteRequest.code` pasa de `min(8)` a aceptar el formato SIS (6 alfanuméricos
  mayúsculas).
- **D5 — Resolución dual del marbete.** Al escanear: (1) `sha256(code) → marbetes.code_hash`; (2) si no hay
  fila, `marbetes.public_uid = code` / `students_cache.sis_id = code`. Así funciona tanto si el QR lenticular
  entrega un secreto como si entrega el SIS.
- **D6 — El marbete manda sobre Canvas (S5).** Si el SIS del marbete difiere del registrado en Canvas, gana el
  marbete; la discrepancia se registra en `audit_log` como `discrepancia_sis` y **nunca** se sobrescribe en
  silencio.
- **D7 — Alta del alumno sin Canvas.** `students_cache.canvas_user_id` es `NOT NULL UNIQUE`
  (`migrations/0001_init.sql:8-15`), así que un alumno identificado solo por SIS no cabe. Se relaja a nullable
  con índice único parcial (patrón de `0020_students_sis_id.sql`). El alta en Canvas es un sub-paso explícito y
  auditado, no un efecto colateral silencioso de escanear un marbete (S6).
- **D8 — Idempotencia obligatoria en móvil.** El mismo equipo escaneado dos veces en el mismo registro no
  consume cupo dos veces; un reintento de la entrega devuelve la asignación existente, no un 409.
- **D9 — Sin fugas.** Ni el identificador del equipo ni el código del marbete aparecen en logs, en el envelope
  de error ni en la auditoría de denegaciones. `DispositivosService.create` hoy ecoa el serial en el mensaje de
  conflicto (`serial_number 'X' already exists`); el canje necesita su propio mapeo de errores.
- **D10 — Etiquetas de auditoría nuevas.** No se reutilizan `dispositivo.assign` / `dispositivo.unassign`
  (literales deprecados que significaban "vincular equipo a alumno para acceso"). Van:
  `dispositivo.registro_emitido`, `dispositivo.registrado`, `dispositivo.entregado`, `dispositivo.devuelto`,
  `dispositivo.entrega_reemplazada`.
- **D11 — Contrato móvil en snake_case**, igual que la familia existente (`marbete_code`, `serial_number`,
  `request_id`). El CRUD del backoffice sigue en camelCase.
- **D12 — QR renderizado en servidor.** `apps/web` no tiene librería de QR; `quorum-qr` ya resuelve esto con
  `QrService` (SVG, corrección H, logo al 30 %). Se expone `qr.svg` por ventana y la web solo refresca un
  `<img>`; no se agrega dependencia al frontend.

## API

```
E1   POST /api/v1/dispositivos/registros                 sesión + admin + X-OTP-Code
     scope: dispositivo.enroll
     req  { ttl_minutos?, max_equipos?, lote? }
     201  { registro_id, expires_at, max_equipos, autorizado_por }

E1b  GET  /api/v1/dispositivos/registros/{id}/qr.svg     sesión + admin
     200  image/svg+xml            (ventana vigente)
E1b' GET  /api/v1/dispositivos/registros/{id}/cadena     sesión + admin
     200  { chain, expira_en, equipos_registrados, restantes }
E1c  POST /api/v1/dispositivos/registros/{id}/cerrar     sesión + admin
     200  { cerrado_en }

E2   POST /api/v1/dispositivos/registros/{id}/equipo     sin sesión
     req  { chain, serial_number, brand?, model?, os_version?, app_version? }
     201  { dispositivo, registro:{equipos_registrados,restantes}, autorizado_por }
     200  mismo cuerpo + already_registered:true
     401 deny.registro_unknown     409 deny.registro_agotado
     410 deny.registro_expirado    422 deny.cadena_invalida

E3   POST /api/v1/dispositivos/registros/{id}/asignacion sin sesión
     req  { chain, serial_number, marbete_code }
     201  { asignacion:{id,estado:'entregado',entregado_en},
            dispositivo, marbete, alumno, alta_pendiente }
     401 deny.marbete_unknown      403 deny.serial_fuera_del_registro
     409 deny.marbete_ya_asignado  409 deny.equipo_ya_asignado

E3'  POST /api/v1/dispositivos/{id}/asignaciones         sesión + admin + X-OTP-Code
     scope: dispositivo.entregar
     req  { marbete_code }

E4   DELETE /api/v1/dispositivos/{id}/asignaciones/actual sesión + admin + X-OTP-Code
     scope: dispositivo.devolver
     req  { reason }
     200  { asignacion:{id, estado:'devuelto', devuelto_en} }

GET  /api/v1/dispositivos/{id}/asignaciones              sesión + auditor
GET  /api/v1/dispositivos/registros                      sesión + auditor
```

## Tasks

| ID  | S#         | Tarea                                                                                                                                                                                                                                                                                                                     | Ruta               | Commit    |
| --- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | --------- |
| T1  | S7         | Migración `0026_device_enrollments.sql`: enum `device_enrollment_status`, tabla `device_enrollments` (`registro_id`, `actor_id`, `role_at_issue`, `nonce`, `expires_at`, `max_equipos`, `equipos_registrados`, `revoked_at`, `revoked_by`, `lote`), índices. Guard `DO $$ … EXCEPTION WHEN duplicate_object` como en 0024 | inline             | work-unit |
| T2  | S10, S13   | Migración `0027_device_assignments.sql`: enum `device_assignment_status` (`entregado`/`devuelto`/`perdido`), tabla `device_assignments`, índices únicos parciales (una entrega vigente por equipo y por marbete)                                                                                                          | inline             | work-unit |
| T3  | S12        | Migración `0028_audit_action_device_registro.sql`: cinco etiquetas de D10                                                                                                                                                                                                                                                 | inline             | work-unit |
| T4  | S6         | Migración `0029_students_canvas_user_nullable.sql`: `canvas_user_id` nullable + índice único parcial `WHERE canvas_user_id IS NOT NULL` (D7). **Slice de revisión propio: toca la llave de emparejamiento con Canvas**                                                                                                    | inline             | work-unit |
| T5  | S2, S9     | DTOs Zod en `packages/shared/src/dto/device-enrollment.ts` + export en `index.ts` (snake_case, D11)                                                                                                                                                                                                                       | inline             | work-unit |
| T6  | S7, S10    | Repositorio `apps/api/src/repositories/pg-device-enrollments.ts`: CRUD de registros, consumo de cupo transaccional, asignaciones, historial                                                                                                                                                                               | inline             | work-unit |
| T7  | S1, S7     | Servicio `device-enrollment-service.ts`: emitir registro, derivar y validar cadena por ventana (300 s + 60 s de gracia), releer rol vigente del emisor, cerrar registro                                                                                                                                                   | inline             | work-unit |
| T8  | S2, S9     | Servicio `device-enrollment-service.ts`: canje del equipo (alta o reactivación vía `DispositivosService.create`, idempotencia por `(registro, serial)`, mapeo de errores sin ecoar el serial — D9)                                                                                                                        | inline             | work-unit |
| T9  | S3, S5, S6 | Resolución dual del marbete (D5) + upsert de `marbetes` y `students_cache` + regla de precedencia con Canvas y auditoría `discrepancia_sis` (D6)                                                                                                                                                                          | inline             | work-unit |
| T10 | S10, S13   | Servicio `device-assignment-service.ts`: entrega, reemplazo con revocación de la vigente, devolución (E4)                                                                                                                                                                                                                 | inline             | work-unit |
| T11 | S3, D4     | `CreateMarbeteRequest`: relajar `code` a formato SIS (6 alfanuméricos) + `secret_code` opcional con `code_hash = sha256(secret_code)`                                                                                                                                                                                     | inline             | work-unit |
| T12 | —          | Renderer QR server-side + `GET /registros/{id}/qr.svg` (D12, reutilizando el patrón de `quorum-qr/apps/api/src/services/qr-service.ts`)                                                                                                                                                                                   | inline             | work-unit |
| T13 | S1, S7, S8 | Rutas `apps/api/src/routes/device-enrollments.ts` + registro en `app.ts` + envelopes en `plugins/swagger.ts`                                                                                                                                                                                                              | inline             | work-unit |
| T14 | S7, S12    | Tests unit (rotación, gracia, cupo, idempotencia, resolución dual, precedencia) + integración (401/403/409/410/422, carrera por marbete, auditoría) RED→GREEN                                                                                                                                                             | inline             | work-unit |
| T15 | S13        | Smoke E2E por HTTP: `apps/api/scripts/device-enrollment-smoke.sh` (registro → QR → alta → entrega → devolución), con Postgres y Redis reales                                                                                                                                                                              | inline             | work-unit |
| T16 | —          | Docs: `apps/api/docs/openapi/device-enrollments.openapi.yaml` curado + documento generado + `apps/api/docs/mfa-mobile.md` sección "Registros" + `RUNBOOK.md` + `ENDPOINTS.md`                                                                                                                                             | inline             | work-unit |
| T17 | S1–S13     | Verificación independiente (`gentle-ai-verify`): alto riesgo por identidad, esquema y contrato consumido por un equipo externo                                                                                                                                                                                            | `gentle-ai-verify` | —         |
| T18 | S1–S13     | Commits de unidad de trabajo sobre `feat/device-enrollment-registro` (Conventional Commits, ~400 líneas authored por unidad)                                                                                                                                                                                              | inline             | work-unit |

## Riesgos registrados

| Riesgo                                                                 | Mitigación                                                                                                              |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| T4 relaja `students_cache.canvas_user_id` (NOT NULL UNIQUE → nullable) | slice de revisión propio + verificación independiente + búsqueda de todos los `findByCanvasId` afectados                |
| Escritura a Canvas (alta del alumno)                                   | sub-paso explícito, auditado, con bandera de configuración; falla cerrada y deja la entrega en `alta_pendiente`         |
| Cadena filtrada                                                        | ventana 5 min + 60 s, cupo, rol vigente releído, revocación de un clic, auditoría del canje con IP y user-agent         |
| `identifierForVendor` de iOS cambia al reinstalar                      | no hay deduplicación fiable: se exponen "equipos registrados sin entrega" para que el administrador revoque el obsoleto |
| El marbete ya no es secreto si la capa lenticular solo lleva el SIS    | D4 permite `secret_code`; documentar que en ese caso la fuerza probatoria del flujo de acceso descansa en el OTP        |

## Commits

Corte de revisión `d3d105c..HEAD`. Una unidad de trabajo por tarea.

| Tarea | Commit                                                                   |
| ----- | ------------------------------------------------------------------------ |
| T1    | `c5d387f` feat(api): add the device enrollment schema                    |
| T2    | `8a3b9eb` feat(api): add the device delivery log                         |
| T3    | `0c5972e` feat(api): add the registration-plane audit labels             |
| T4    | `1ef4581` feat(api): allow a student known only by the SIS               |
| T5    | `9f179ff` feat(shared): add the device enrollment mobile contract        |
| T6    | `9d0a8cf` feat(api): add the device enrollment repository                |
| T7    | `2b3d8d3` feat(api): issue enrollment registros with a per-window chain  |
| T8    | `254fb60` feat(api): redeem a device with the enrollment chain           |
| T9    | `a68e3cf` feat(api): resolve the marbete from either physical layer      |
| T10   | `6acd97b` feat(api): record device deliveries and returns                |
| T11   | `b18dc04` feat(shared): accept the SIS as the marbete number             |
| T12   | `e915de5` feat(api): render the enrollment QR on the server              |
| T13   | `f501572` feat(api): expose the enrollment and delivery endpoints        |
| T14   | `8ae8ff9` test(api): pin the enrollment journey against real Postgres    |
| T15   | `78687cb` test(api): add the enrollment end-to-end smoke script          |
| T16   | `3627bc4` docs(api): publish the enrollment contract for the mobile team |

## Desviaciones respecto del documento

Cada una con la evidencia que la forzó; ninguna reabre D1–D12.

1. **T4 no usa índice único parcial.** PostgreSQL rechaza un índice parcial como destino de una FK, y
   `sessions.canvas_user_id` referencia `students_cache(canvas_user_id)`:
   `error: cannot drop constraint students_cache_canvas_user_id_key ... because other objects depend on it`.
   Se conserva la restricción `UNIQUE` completa, que ya permite infinitos `NULL` (en un `UNIQUE` los `NULL` son
   distintos) y satisface «único cuando existe» sin tocar `sessions`.
2. **Tabla hija `device_enrollment_devices`.** T1 enumera las columnas de `device_enrollments` pero D8 exige
   idempotencia por `(registro, serial)` y E3 exige `403 deny.serial_fuera_del_registro`; ambas cosas necesitan
   almacenar qué equipos pertenecen a un registro. Se añade la tabla hija con `UNIQUE (enrollment_id, serial_number)`
   y `UNIQUE (dispositivo_id)`.
3. **`role_at_issue` es `TEXT`, no `user_role`.** Las suites de integración preexistentes hacen
   `DROP TYPE user_role CASCADE`, que se lleva por delante la columna y deja la tabla mutilada; además un snapshot
   histórico no debe depender de un enum vivo.
4. **`discrepancia_sis` no es una etiqueta de `audit_action`.** Un `INSERT` con esa acción fallaría con 500 en el
   primer caso real. Se audita `marbete.assign` con el bloque `discrepancia_sis` en el payload, y el colaborador de
   auditoría está tipado por el escritor real para que una etiqueta inexistente no vuelva a compilar.
5. **Se añade `DELETE /api/v1/dispositivos/registros/{id}`.** El bloque `## API` del documento no lo enumera, pero D2
   exige revocación en un clic y `cerrar` (E1c) no alcanza el estado terminal `revoked`.
6. **El QR no lleva logo.** D12 describe el precedente de `quorum-qr` (corrección H, logo al 30 %). Aquí se mantiene
   la corrección H y se omite el logo: el backoffice no tiene pipeline de assets y el overlay solo reduce la superficie
   que lee la cámara.
7. **`ENDPOINTS.md` no existía.** T16 lo daba por existente; se crea como índice de endpoints del suite.

8. **Cerrar y revocar usan `dispositivo.update`.** D10 fija cinco etiquetas para emitir, registrar, entregar, devolver y
   reemplazar; ninguna corresponde a cerrar o revocar. Se audita `dispositivo.update` con `transition` en el payload en
   lugar de inventar una etiqueta que exigiría una migración del enum no autorizada.
9. **Límite conocido: el reemplazo no es transaccional.** `replaceCurrentDelivery` resuelve el marbete antes de liberar la
   entrega vigente —así un código inválido ya no deja al equipo sin entrega—, pero la liberación y el insert posterior no
   comparten transacción: si el insert falla, el equipo queda sin entrega vigente. La ruta de reemplazo no está expuesta
   todavía en HTTP. Corrección pendiente: ejecutar ambas escrituras con `PgDeviceEnrollmentRepo(client)` dentro de una
   transacción.
10. **S6 queda PARTIAL por diseño.** El flujo crea el alumno a partir del SIS con `canvas_user_id NULL` y reporta
    `alta_pendiente`, pero la creación del alumno en Canvas no está implementada: no aparece en el bloque `## API` del
    documento y exigiría el cliente de Canvas y un endpoint propio. Hoy la carencia se marca, no se silencia.

## Log

- **L1** (petición original, textual): "Necesito que me ayudes, así como hicimos para el endpoint para la entrega de los datos de cursos, ahora necesitamos un endpoint para cubrir todo un customer journey, que es como sigue: - Desde el Rol de Administrador desde la aplicación Web o para un usuario en la aplicación móvil con rol de administrador, presentar un QR que permita identificar al administrador - Cuando, desde la aplicación móvil lee el QR del administrador, en automático toma todos los datos del número de serie y lo registra como dispositivo aprobado - Acto seguido, pregunta la App si desea asociarlo a algún marbete, si responde que si, solicita leer el marbete y con esos datos se pida al endpoint con todo el nivel de seguridad para que asocie el dispositivo recien registrado con el marbete del alumno asociado. De ese admin journey, permitirá dar de alta dispositivos y en su caso alta y asociarlos con los marbetes, rápidamente y sin tener que transescribir datos. Todo es por medio de la Aplicación Móvil."
- **L2** (corrección 1, textual): "El QR sólo dentifica al administrador y permite poner a la App móvilos en modo de regristro, por lo que recupera la información del dispositivo y lo manda al API, con cadena de seguridad que se leyó desde el QR para poder registrarlo. El admin no sabe los números de seri y es lo que registrará entre otros datos. Si no está bien comprendida esta parte, regresemos a las preguntas." y "El númeor del Marbete es el mismo número del SIS, es decir el número de matrícular del alumno. Por favor vuelve a hacer análisis y auditoría de todo lo que hemos hecho, porque parece que no estás en contexto."
- **L3** (separación de flujos, textual): "Ya veo que estás mal informado. El acceso es el flujo que dices 'Prescedente implementado', eso está bien y es el login del alumno. Sin embargo, lo que estoy ahora pidiendo es un nuevo flujo y quien lo inicia y ejecuta, es para el administrador, con el fin de registrar un dispositivo y en su caso, asociarlo con un marbete de un usuario, para asignarlo y poder hacerle entrega al alumno de su dispositivo, de esa manera se registrará sin tener que transcribir los datos."
- **L4** (auditoría previa, evidencia): el flujo de acceso está implementado en `device_requests` (0024/0025), `mfa/authenticate`, `mfa/get-subject` y `access-decisions`; `marbetes` guarda `public_uid` + `code_hash` colapsando las dos capas (`marbetes-service.ts:203-204`); `dispositivos.assigned_student_id` fue dropeada en 0022; no existe ninguna pantalla de QR en `apps/web` ni decisión registrada sobre un QR de administrador; `quorum-qr` ya tiene `QrService` para SVG. Evidencia completa en la sesión de diseño del 2026-11-30.
- **L5** (información de riesgos, textual): "Le llamamos número de serie, pero es un dato que la App Móvil toma directo del dispositivo como identificador. Así que no hay riesgo, por eso quien registra y lee será la misma App Móvil / El QR entregará una cadena para dar de alta por un tiempo y luego deberá generar una nueva (Sugiero que se refresque cada 5 minutos, pero si consideras un tiempo diferente, proponlo) / Como este flujo es para registrar, si el marbete aún no está registrado, se registrará bajo el mismo entendido que lo está haciendo un administrador, por lo que podrá darse de alta como marbete y el SIS en Canvas, para que sea un alumno registrado. / No entiendo cuál sería el problema, respecto a, cupo alto en un salon con NAT compartido / Como lo he repetido y debe estar en las especificaciones el número de marbete es igual al SIS, por eso el marbete (Dispositivo físico), es quien manda, por sobre los registros en canvas, como primera opción."
- **L7** (corrección de base, textual): "Desde feat/mfa-device-requests (0026–0029)". Discrepancia detectada antes de escribir: `main` (`a9aa897`) solo contiene migraciones hasta `0023` y no tiene `device_requests`, `mfa/authenticate`, `mfa/get-subject` ni `access-decisions`; ese precedente —citado por D1–D12— vive en `feat/mfa-device-requests` (`d3d105c`, 0024/0025, 15 commits sin mergear). La rama se ramifica desde `feat/mfa-device-requests`, así la numeración T1–T4 (0026–0029) del documento es correcta y consecutiva. No se reabre ninguna decisión de D1–D12.
- **L8** (estrategia de entrega, derivada de L7): la rama `feat/device-enrollment-registro` se apoya en `feat/mfa-device-requests` (`d3d105c`), no en `main`. El corte de revisión **de este feature** es `d3d105c..HEAD`: los 15 commits heredados pertenecen al feature MFA y no se revisan ni se reescriben aquí. Entrega como **PR encadenado** (base `feat/mfa-device-requests`), no contra `main`, hasta que aquel se mergee. Push, PR y merge quedan en manos del humano.
- **L6** (decisiones finales, textual): "Los marbetes son físicos y no se repiten, para ese caso, se tedrá que reasignar uno nuevo. Nuevamente reintero, el número del marbete es el SIS. Si se debe reemplazar el mismo alumno cambiaría en su matrícula (SIS) / El algo que nosotros no tenemos de qué preocuparnos, el algoritmo que ya tiene la aplicación móvil, generará el ID del móvil y entregará marca y modelo. Así que nosotros sólo deberemos recibirlo con la seguridad correspondiente y registrarlo / Rotación: Me parece bien lo que sugieres / Entrega: Si, procede también con la parte del DELETE que sugieres. Y del resto está bien como propones". Cierra D1–D12 y autoriza el plan.
- **L9** (verificación independiente, T17): `gentle-ai-verify` devolvió **DO NOT SHIP** con cinco hallazgos. Triaje con
  evidencia propia: (a) la integración fallida y los errores de `_migrations` eran artefactos de correr dos suites contra
  la misma base a la vez — la corrida limpia da 20 suites / 235 tests en verde; (b) **el typecheck de `apps/api` sí
  fallaba** por el tipado de `app.inject` en el test de integración: mi medición anterior con `$?` capturaba el `tail`,
  no `tsc`, y por eso lo reporté como 0 — corregido en `3a119d5`; (c) el reemplazo liberaba la entrega antes de resolver
  el marbete: reordenado en `5bc327b`, con la ventana transaccional restante registrada como desviación 9; (d) cerrar y
  revocar usan `dispositivo.update` porque D10 no tiene etiqueta para esas transiciones (desviación 8); (e) la revocación
  documentaba `revoked_at` y devolvía `cerrado_en`: ahora responde `revocado_en` y el contrato lo refleja (`f19c08d`).
  Además, el smoke encontró en su segunda corrida un 500 al registrar un equipo ya registrado en otro registro
  (`uq_device_enrollment_devices_dispositivo`), corregido en `ecc7702` con su caso de integración.
