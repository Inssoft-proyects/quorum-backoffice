# Quorum Backoffice

Administrative backoffice for the Quorum suite. Owns the physical
security surface (security badges / "marbetes", authorized devices)
and the audit trail of every privileged action.

> **Status (2026-09-26)**: MVP COMPLETO + **paridad visual contra la maqueta Inec en las 4 pantallas authed** (merged en master `c85bb41`).
> Las pantallas `/backoffice/{dashboard,marbetes,dispositivos,audit}` están alineadas al canon HTML
> `diseno/maqueta_Inec/Inec/inventario-credenciales.html` con score híbrido 97.11% (pixel ≥93%, structural 100%) medido contra el bundle desplegado en producción.
> Login: usuario `admin` + OTP pre-issued (HMAC contra `quorum-otp`).
> Ver `odd/tasks/backoffice-maquette-parity.md` para el detalle por sub-tarea.

## Tabla de sistemas (Quorum suite)

| Sistema | Workspace / repo | URL pública | Acceso (rol / método) | Descripción |
|---|---|---|---|---|
| **Quorum Backoffice** (este repo) | `/planQuorum/dev/quorum-backoffice/` | `https://backoffice.inecuni.com/login` | Username (`admin` / `auditor` / `operator`) + OTP pre-issued vía HMAC contra `quorum-otp` (ver [§ Acceso seed](#acceso-seed-backoffice)) | Backoffice administrativo. Marbetes QR, dispositivos autorizados, audit log. **Polish WU v4** agregó bulk upload (`POST /api/v1/marbetes/bulk`); **Polish WU v5** rediseñó `/audit` per maqueta InecConecta; **`feature/backoffice-maquette-parity`** (merged `c85bb41`) alineó las 4 pantallas authed a la maqueta Inec con paridad 97.11% hybrid. |
| Quorum Backoffice API | (mismo workspace) | `https://backoffice.inecuni.com/api/v1/...` | Cookie `__Host-sid` (admin / auditor / operator) + header `X-OTP-Code` en operaciones destructivas | API REST Fastify 5 + TS. Health: `GET /healthz`, ready: `GET /readyz`. Login es `POST /api/v1/auth/login` con `{username, otp}` (HMAC contra `quorum-otp`). |
| Quorum Meet (Jitsi) | `/planQuorum/dev/quorum-jitsi/` | `https://quorum.inecuni.com/` | Libre (autoregistro) | Videoconferencia WebRTC. Jicofo + JVB + Prosody XMPP + Jibri recording. |
| Quorum LMS (Canvas) | `/planQuorum/dev/quorum-canvas/` | `https://lms.inecuni.com/` | LTI 1.3 launch desde Jitsi | LMS aislado de portal-api. LMS-side scripts (reconcile roster, one-shot import, force-sync) corren operator-side. |
| Quorum OTP | `/planQuorum/dev/quorum-otp/` | `http://127.0.0.1:8080/ui/` (dev) / `OTP_SERVICE_URL` (prod, ver configMap) | `E2E_OTP_*` env vars en deployment | Servicio OTP para operaciones destructivas. **En staging actual está en `http://placeholder.invalid/v1`** (modo bypass — destructive ops devuelven 401 `otp_required` con el flag `AUTH_OTP_REQUIRED` activo). |
| Quorum Portal (portal-api) | `/planQuorum/dev/quorum/` | (interno, jitsi-side via LTI) | LTI 1.3 OIDC `id_token` de Canvas | Fastify + `ltijs` valida el OIDC; anti-replay vía `portal-redis`. |
| Quorum OpenBao | (en `quorum/`) | `https://secret.inecuni.com/` | Token root + AppRole | Secrets management. Reemplaza a Vault en la nueva arquitectura. |
| Quorum Prometheus | (en `quorum/`) | `https://observability.inecuni.com/` | basic-auth (usuario `promadmin`; credencial gestionada fuera del repo) | Observabilidad (métricas). Scrapea `/metrics` del backoffice + jitsi + portal-api. |
| Quorum Storage (MinIO) | (en `quorum/`) | interno (S3-compatible) | service-account IAM | Almacenamiento de objetos (recordings, exports). |
| Quorum DR | (en `quorum/`) | interno (scripts operator-side) | SSH bastion + backups cifrados | Disaster recovery scripts. Fuera del runtime path. |
| Infra común | — | nginx del host `quorum` (216.225.193.226) | TLS via Let's Encrypt + certbot; nginx reverse proxy → k3s pods via `hostNetwork=true` | Reverse proxy unificado; el cluster k3s single-node `quorum` corre los pods en `216.225.193.226`. |

> **Nota**: cada workspace es un repo separado con su propio `package.json`
> + workspaces npm. Deploy per-namespace k3s (`quorum-backoffice`,
> `quorum-lms`, `quorum-media`, `quorum-storage`, `quorum-recording`,
> `quorum-observability`, `quorum-control`, `quorum-dr`).

## Acceso seed (Backoffice)

El script `apps/api/scripts/seed-e2e-users.ts` es un **fixture de E2E**
únicamente: se invoca manualmente con `npm run seed:e2e` (desde
`apps/api`) y **no** corre como parte del deploy ni del seed de
producción. La DB `quorum_backoffice` de producción se inicializa vía
migraciones + el procedimiento "Bootstrap admin user (production)" del
`RUNBOOK.md`. Cada campo del fixture es override-able por env vars
(`E2E_{ADMIN,AUDITOR,OPERATOR}_{EMAIL,USERNAME,PASSWORD}`).

| Rol | Email (default) | Username (default) | Rutas accesibles |
|---|---|---|---|
| `admin` | `admin@quorum.local` | `admin` | dashboard, marbetes, dispositivos, audit |
| `auditor` | `auditor@quorum.local` | `auditor` | dashboard, marbetes, dispositivos, audit (read-only) |
| `operator` | `operator@quorum.local` | `operator` | dashboard, marbetes, dispositivos (sin audit) |

**Login contract (OTP-only)**: `POST /api/v1/auth/login` acepta
`{ username, otp }` y **nunca** lee `users.password_hash`. El OTP se
pre-emite vía HMAC contra el servicio sibling `quorum-otp`. La columna
`password_hash` se conserva en disco por compatibilidad legacy pero
no participa en el flujo de login — el `admin1234` y demás valores
del fixture E2E son credenciales de prueba que solo existen en la DB
de desarrollo/E2E, no en producción.

**OTP**: en staging actual el servicio OTP apunta a `placeholder.invalid`,
así que las operaciones destructivas (create/update/delete/reveal/bulk)
requieren header `X-OTP-Code: 123456` y devuelven 503 `service_unavailable`
contra el placeholder. **Recomendado**: desactivar el enforcement en dev
local con `AUTH_OTP_REQUIRED=false` (env var) o apuntar a un OTP real
(`http://quorum-otp:8080`).

## Staging live

| Recurso | URL / endpoint | Estado |
|---|---|---|
| Backoffice Web | `https://backoffice.inecuni.com/backoffice/login` | ✅ live |
| Backoffice API healthz | `https://backoffice.inecuni.com/healthz` | 200 |
| Backoffice API readyz | `https://backoffice.inecuni.com/readyz` | 200 |
| Bulk endpoint | `POST /backoffice/api/v1/marbetes/bulk` | 401 sin auth, 401 `otp_required` sin OTP |
| Audit endpoint | `GET /backoffice/api/v1/audit?action=...&entityType=...` | auditor+ gated |

Pods (namespace `quorum-backoffice`):
- `quorum-backoffice-api-66c448fcf4-...` → port `4100` (hostNetwork)
- `quorum-backoffice-web-7ddf944fdd-...` → port `4002` (hostNetwork)

```bash
# Status rápido
kubectl -n quorum-backoffice get pods
curl -sS https://backoffice.inecuni.com/readyz
```

## Deploy

> ⚠️ El doc histórico `odd/tasks/deploy-bug-001.md` y esta sección
> (rsync + kubectl delete pod) describen un flujo **ssh + hostPath** que
> ya no aplica al cluster k3s real. Ver `RUNBOOK.md` § Operational tasks
> → Deploy para el flujo actualizado. La imagen del pod se construye en
> CI y se hace `kubectl set image` en el namespace `quorum-backoffice`.

Release real (single-node k3s cluster `quorum`, namespace `quorum-backoffice`):

1. Merge del feature a `master` (PR en GitHub o `git merge --no-ff` local + push).
2. El pipeline de CI build la imagen Docker de `apps/web` (Next.js 16 standalone) y la pushea al registry configurado.
3. ```bash
   kubectl -n quorum-backoffice set image deployment/quorum-backoffice-web \
     web=<registry>/quorum-backoffice-web:<tag>
   ```
4. ```bash
   kubectl -n quorum-backoffice rollout status deployment/quorum-backoffice-web --timeout=120s
   ```
5. Smoke check:
   ```bash
   curl -sk -o /dev/null -w 'login HTTP %{http_code}\n' https://backoffice.inecuni.com/login
   curl -sk -o /dev/null -w 'marbetes HTTP %{http_code}\n' https://backoffice.inecuni.com/backoffice/marbetes
   ```

Estado actual del cluster (verificado 2026-09-26):

```bash
$ kubectl -n quorum-backoffice get pods
NAME                                    READY   STATUS    RESTARTS   AGE
pod/quorum-backoffice-web-f6d9dd77-dwwxs 1/1    Running   0          7m
pod/quorum-backoffice-api-66c448fcf4-qw68n 1/1  Running   0          4d7h
```

## Quickstart (local)

```bash
# 1. Bootstrap local services (Postgres + Redis) — idempotente
bash scripts/dev-bootstrap.sh

# 2. Env vars
cp .env.example .env
cp apps/api/env.example apps/api/.env
cp apps/web/env.example apps/web/.env.local
# Editar: SESSION_SECRET (64+ chars), OTP_SERVICE_URL, etc.

# 3. Install
npm install

# 4. Migraciones + seed users
cd apps/api && npm run build
DATABASE_URL=postgresql://websop:quorum_backoffice_dev@127.0.0.1:5432/quorum_backoffice_dev \
  REDIS_URL=redis://127.0.0.1:6379 \
  OTP_SERVICE_URL=http://127.0.0.1:65535 \
  OTP_SERVICE_TOKEN=test \
  CANVAS_PORTAL_API_URL=http://127.0.0.1:65535 \
  CANVAS_PORTAL_API_TOKEN=test \
  SESSION_SECRET="$(head -c 64 /dev/urandom | base64)" \
  npm run seed:e2e

# 5. Dev (puertos DEV = 3xx)
npm run -w @quorum-backoffice/api dev    # API en :3100
npm run -w @quorum-backoffice/web dev    # Web en :3002

# 6. Tests
npm test                  # unit + integration
npm run test:cosmetic -w @quorum-backoffice/web  # smoke de navegador (Chromium + API stub, sin credenciales)
npx playwright test --config=apps/web/e2e/lookfeel/playwright.config.ts  # e2e (contra staging)
```

Puertos (convención):
- **DEV**: api `3100`, web `3002`
- **PROD**: api `4100`, web `4002` (ambos en hostNetwork vía k3s)

## Quality gates

```bash
npm run typecheck    # api + web + shared, strict TS
npm run lint         # api + web
npm test             # api + web unit (web RTL: 264 tests / 42 suites)
cd apps/web && npm run build  # 7 rutas verde
```

Coverage targets (mirror `quorum-otp`): lines/functions/statements ≥ 80%,
branches ≥ 70%.

## Estructura del repo

```
quorum-backoffice/
├── apps/
│   ├── api/                # Fastify 5 + TS (port 3100 dev / 4100 prod)
│   │   ├── migrations/      # 9 migrations (init → 0009_audit_action_bulk)
│   │   └── src/             # routes, services, repositories, plugins, scripts/seed-e2e
│   └── web/                # Next.js 16 + interior.dev (port 3002 dev / 4002 prod)
│       ├── app/             # /login, /(authed)/{dashboard,marbetes,dispositivos,audit}
│       ├── components/
│       │   ├── inventory/   # MetricCard, DonutChart, BulkUploadDialog, etc.
│       │   ├── layout/      # AppShell, Sidebar, Topbar, LogoutButton, MobileNav
│       │   ├── interior/    # fuentes interior.dev vendorizadas (MIT)
│       │   └── ui/          # adaptadores con API estable (Field, Modal, Button…)
│       ├── lib/             # api-client, server-session, auth-context
│       ├── e2e/lookfeel/   # Playwright suite (contra staging)
│       ├── e2e/cosmetic/   # smoke de navegador (stub API, sin credenciales)
│       └── test/unit/      # React Testing Library suite
├── packages/shared/         # Zod DTOs compartidos (AuditAction, BulkCreateMarbetes*, etc.)
├── odd/tasks/               # planes ODD + bitácora (quorum-backoffice-mvp.md + Polish WU vN.md)
├── diseno/                  # Brand tokens + InecConecta maquette
├── infra/                   # nginx + systemd (referencia; el deploy activo está en /opt)
├── scripts/dev-bootstrap.sh # Setup local de Postgres + Redis
├── HANDOFF.md               # prompt reutilizable al abrir nueva sesión Pi
├── RUNBOOK.md               # operador-facing (deploy + ops + alerts + DR)
└── README.md                # este archivo
```

## MFA push installation binding

The API exposes `PUT` and `DELETE /api/v1/push/installations/{installation_id}` for authenticated student sessions. PUT accepts `{ "provider": "fcm", "token": "…", "platform": "android" | "ios" }` and both methods require the `__Host-mfa_sid` cookie from an active MFA session bound to an active, non-revoked device. `installation_id` is 32 Base64URL characters. Successful operations return 204. An installation and FCM token each have one binding per configured Firebase project across environments; a token already owned by another installation returns 409 without modifying the existing binding. DELETE only removes a row owned by that session.

Set `FCM_PROJECT_ID` and `FCM_ENVIRONMENT` in the API deployment to enable registration; missing values fail closed. No Firebase credentials or message sending are implemented by this endpoint. Expired sessions are excluded by their stored expiration; revocation is rechecked on each request. Concurrent ownership changes are serialized with a PostgreSQL advisory transaction lock; conflict behavior across independent API implementations remains dependent on the database uniqueness constraint.

## Push notification scheduler

The API includes a background planner (not an API endpoint) that reconciles Canvas portal occurrences and durable notice jobs, then hands due notices and eligible installations to the FCM dispatch service. It starts only after Fastify is ready, is disabled in test mode, prevents overlapping runs per process, and waits for an in-flight run during shutdown. The planner and sender share the S14 `PushNoticeSink` contract; delivery attempts are owned by the sender.

Enable it explicitly with `PUSH_SCHEDULER_ENABLED=true`. Configure `PUSH_SCHEDULER_POLL_INTERVAL_SECONDS` (default `60`), `PUSH_SCHEDULER_LOOKAHEAD_DAYS` (default `31`), `PUSH_SCHEDULER_RECONCILE_PAST_DAYS` (default `1`), and `PUSH_SCHEDULER_RECONCILE_FUTURE_DAYS` (default `31`). The source read reaches at least the look-ahead and reconcile-future windows; the reconcile scope controls where a complete source snapshot may tombstone missing confirmed occurrences. The source read is fully paginated before state changes; a failed page leaves occurrence/job state untouched. Configure `FCM_PROJECT_ID` and `FCM_ENVIRONMENT` as deployment values; without them the scheduler will not start.

Eligibility comes from the S9 audiences endpoint, not enrollment counters. Section/group restrictions are applied by that endpoint. An unresolved restriction produces no recipients; otherwise eligible active course members are intersected with backoffice installations whose MFA session is still valid and whose device remains active and unrevoked. The sender revalidates the session, device, audience, occurrence version and status before each recipient attempt. Reminder jobs are scheduled at UTC start minus 10 minutes; reschedules and cancellations use the previous start only when it is still future and no more than 24 hours away. A reminder is omitted when the confirmed start is less than 10 minutes away. Canvas calendar lifecycle is also pushed immediately: `class_created` announces each newly observed confirmed occurrence whose start is still future, and `class_deleted` announces each previously confirmed occurrence that disappears from the complete portal snapshot while its start is still future, without the 24-hour limit.

Operational limits: reconciliation only proves absence inside its configured scope, so events outside that window are not inferred cancelled. Polling is per process with database row locking to coordinate replicas; operators should monitor API availability and portal audience failures. FCM acceptance can be uncertain when a response is lost, so retries may not be safe; delivery outcome and deduplication are handled by the sender, not the planner.

## Documentos vivos

- **`HANDOFF.md`** — prompt reutilizable al abrir nueva sesión Pi. Carga
  contexto completo (estado, pendientes, comandos de validación).
- **`RUNBOOK.md`** — operador-facing. Deploy manual, health checks, alerts,
  DR.
- **`odd/tasks/quorum-backoffice-mvp.md`** — plan ODD + bitácora §12 con los
  16 work-units cerrados (WU0–WU13 + Polish WU v1/v2/v3 + WU #2 dispositivos v2
  + Polish WU v4 bulk + Polish WU v5 audit).
- **`odd/tasks/polish-wu-vN.md`** — planes de los polish batches.
- **`apps/web/e2e/lookfeel/`** — Playwright suite; cada `.spec.ts` documenta
  su scope en el header.

## Tareas recientes (Polish WU v4 + v5)

| Batch | WUs | Hash | Commits | LOC |
|---|---|---|---|---|
| **Polish WU v4** (bulk upload end-to-end) | WU #3 backend + WU #4 frontend + WU #9 housekeeping | `3f430bc` + `06fda3d` + `f45f7bf` → merge `f1fee3a` | 3 work-unit commits + merge | ~1250 |
| **Polish WU v5** (audit v2) | redesign + Playwright spec + closeout | `959a5fb` → merge `dc6e46b` + docs `657dee7` | 1 work-unit + merge + docs | ~750 |
| **Audit gap fix** (post-Playwright) | CSS overflow + logout 500 + 6 stale test selectors | `466c9f1` | 1 fix commit | ~45 |

Estado final: **44 ✅ / 1 ⏭ / 0 ❌** Playwright contra staging.
