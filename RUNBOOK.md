> ⚠️ **Operator alert — read first.**
>
> **Working tree**: `master @ f2594836fa27e2e466039ea83126d93edf0fe0ad`, tracking `origin/master`. Dirty; no staged files. Auth-related source/tests, the migration `0011_backoffice_username.sql`, the CORS vhost, and the ODD task files are **uncommitted** in the tree.
>
> **Auth state — NOT the design below.** The auth flow, `SMTP_*`/`LOGIN_OTP_*` env vars, `POST /api/v1/auth/login/request` + `POST /api/v1/auth/login`, and the OTP delivery section describe the historical Polish WU v6 email + 2-step OTP design, merged into the current `master` baseline `f2594836`. The current working tree has an **uncommitted, undeployed** username + pre-issued OTP draft — see `odd/tasks/backoffice-username-otp.md`. It accepts `{username, otp}` and uses the `OtpClient` HMAC contract; `../quorum-otp/` is read-only; `0011_backoffice_username.sql` is untracked and **not recorded as applied**. The live production version and schema were not queried.
>
> **CORS / subdomain fix — separate historical scope.** `infra/nginx/backoffice.quorum.asistentepro.mx.conf` and `odd/tasks/backoffice-cors-same-origin.md` retain legacy filenames and prior task history. The current canonical BackOffice host is `backoffice.inecuni.com`; the historical task’s production checks were not repeated in this audit.
>
> **Open code review issue (not fixed in this audit).** The auth flow's `user_unmapped` branch is unreachable in practice — `PgUserRepo.findByUsername` filters `NULL` usernames, so NULL-mapped accounts receive `invalid_credentials` and the audit records `unknown_user`. Plan for that mapping gap if this local auth draft is continued.
>
> **Operations NOT to perform without explicit user authorization.** `git reset`/`restore`/`stash`/`checkout`; deletion of working-tree files; `git commit`/`push`; branch switches; migration application against any environment (incl. `0011_backoffice_username.sql`); production deploys; secret restoration in Kubernetes; touching `../quorum-otp/`; running the API integration suite (it drops tables) against a non-disposable DB; real login submissions; any pod restart that depends on uncommitted config.
>
> Next step: confirm scope and authorization with the user before any source edit, commit, deploy, or migration. See `HANDOFF.md` §"Estado actual al cierre de la auditoría" for the full audit report.

---

# Quorum Backoffice — Operations Runbook

This runbook covers the day-to-day operational concerns for the Quorum
Backoffice service.

## Architecture

- **API**: Node 22 + Fastify 5 + PostgreSQL 18 + Redis 8. Listens on port
  3100 (dev) or 4100 (prod).
- **Web**: Next.js 15 App Router + React 19 + TypeScript 5 + Tailwind 4 +
  shadcn/ui. Listens on port 3002 (dev) or corresponding prod port.
- **Shared**: `packages/shared` — Zod DTOs and types. Built to `dist/` and
  consumed by both apps.

## Ports

| Service | Dev  | Prod |
| ------- | ---- | ---- |
| API     | 3100 | 4100 |
| Web     | 3002 | 4002 |
| PG      | 5432 | 5432 |
| Redis   | 6379 | 6379 |

## Environment variables

### API (`apps/api`)

| Variable                                   | Required  | Default                 | Notes                                                                   |
| ------------------------------------------ | --------- | ----------------------- | ----------------------------------------------------------------------- |
| `DATABASE_URL`                             | yes       | —                       | `postgresql://user:pass@host:5432/db`                                   |
| `REDIS_URL`                                | yes       | —                       | `redis://host:6379`                                                     |
| `OTP_SERVICE_URL`                          | yes       | —                       | `http://quorum-otp:3000`                                                |
| `OTP_SERVICE_TOKEN`                        | yes       | —                       | HMAC bearer token for OTP service                                       |
| `CANVAS_PORTAL_API_URL`                    | yes       | —                       | `http://portal-api:3000`                                                |
| `CANVAS_PORTAL_API_TOKEN`                  | yes       | —                       | HMAC bearer token for portal-api                                        |
| `SESSION_SECRET`                           | yes       | —                       | ≥32 chars; HMAC for cookie                                              |
| `SESSION_TTL_SECONDS`                      | no        | 3600                    | Operator session lifetime                                               |
| `MFA_SESSION_TTL_SECONDS`                  | no        | 3600                    | Student MFA session (`__Host-mfa_sid`) lifetime; independent of operator sessions |
| `TOKEN_BEARER_PUSH`                        | no        | —                       | ≥16 chars; bearer for `POST /api/v1/push/notices`; absent → bearer rejected |
| `AUTH_COOKIE_NAME`                         | no        | `sid`                   | Set to `__Host-sid` in prod (requires Secure flag)                      |
| `AUTH_COOKIE_SECURE`                       | no        | true                    | Set to false only in dev/test                                           |
| `AUTH_LOGIN_MAX_ATTEMPTS`                  | no        | 5                       | Per-email rate limit                                                    |
| `AUTH_LOGIN_WINDOW_SECONDS`                | no        | 900                     | 15 minutes                                                              |
| `API_HOST`                                 | no        | `127.0.0.1`             | Bind host                                                               |
| `API_PORT`                                 | no        | 3100                    | Bind port                                                               |
| `LOG_LEVEL`                                | no        | info                    | `fatal                                                                  | error | warn        | info | debug | trace` |
| `NODE_ENV`                                 | no        | development             | `development                                                            | test  | production` |
| `BOOTSTRAP_ADMIN_EMAIL`                    | no        | —                       | Optional: create initial admin on boot                                  |
| `BOOTSTRAP_ADMIN_PASSWORD`                 | no        | —                       | Optional: initial admin password                                        |
| `SMTP_HOST`                                | prod only | —                       | Hostname of the SMTP relay used to deliver login OTPs                   |
| `SMTP_PORT`                                | prod only | —                       | SMTP port (typically 587 for STARTTLS or 465 for TLS)                   |
| `SMTP_SECURE`                              | no        | false                   | `true` for implicit TLS (port 465)                                      |
| `SMTP_USER`                                | prod only | —                       | SMTP auth user                                                          |
| `SMTP_PASS`                                | prod only | —                       | SMTP auth password                                                      |
| `SMTP_FROM`                                | no        | `no-reply@quorum.local` | From address on OTP emails                                              |
| `LOGIN_OTP_TTL_SECONDS`                    | no        | 300                     | OTP validity window                                                     |
| `LOGIN_OTP_MAX_ATTEMPTS`                   | no        | 5                       | Max wrong codes per OTP                                                 |
| `LOGIN_OTP_REQUEST_MAX_PER_EMAIL`          | no        | 5                       | Max OTP requests per email / window                                     |
| `LOGIN_OTP_REQUEST_WINDOW_SECONDS`         | no        | 900                     | 15 minutes                                                              |
| `DEVICE_REQUEST_RATE_LIMIT_MAX`            | no        | 5                       | Máximo de solicitudes por marbete (presupuesto estrecho)                |
| `DEVICE_REQUEST_RATE_LIMIT_IP_MAX`         | no        | 200                     | Máximo de solicitudes por IP (presupuesto ancho: un salón comparte NAT) |
| `DEVICE_REQUEST_RATE_LIMIT_WINDOW_SECONDS` | no        | 3600                    | Ventana del límite de solicitudes (segundos)                            |

### Web (`apps/web`)

| Variable              | Required                        | Default                 | Notes                                                                                                                                                                                               |
| --------------------- | ------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_API_URL` | no                              | _(same origin)_         | Absolute API origin inlined into the **browser** bundle at build time. Leave it unset behind nginx so the browser calls `/api/v1/...` on the page's own origin; set it only for a cross-origin API. |
| `API_INTERNAL_URL`    | yes (prod, server-side fetches) | `http://127.0.0.1:3100` | Server-only address the Next server uses for its own fetches and the local `/api` rewrite destination. In the k3s/hostNetwork deployment use `http://127.0.0.1:4100`. Not exposed to the browser.   |

### Change the student MFA session TTL

Update `MFA_SESSION_TTL_SECONDS` in the `quorum-backoffice-api-config` ConfigMap
and roll out/restart the API deployment so the process loads the new environment
value. No image rebuild is needed. For example, set it to `90000` for 25 hours.
This setting affects only student MFA sessions; operator sessions continue to
use `SESSION_TTL_SECONDS` (default 3600 seconds).

## Health endpoints

- `GET /healthz` — Liveness. Always 200 if the process is alive.
- `GET /readyz` — Readiness. Deep-checks PG, Redis, and OTP service in
  parallel. Returns 200 + `{status:'ok',checks:{...}}` when PG + Redis are
  up; 503 + `{status:'degraded',checks:{...}}` otherwise. OTP is
  reported but does not affect the status code.
- `GET /metrics` — Prometheus metrics. Default port 9090 not exposed;
  integrate via sidecar.

## Operational tasks

### Migrations

### Deploy (k3s cluster — actual flow as of 2026-09-26)

> ⚠️ El doc histórico `odd/tasks/deploy-bug-001.md` describe un flujo
> **ssh + systemd + git pull** que ya no aplica al cluster k3s real.
> El release real es:

**Topología real (verificada 2026-10-18, revisión 29):** el Deployment
`quorum-backoffice-web` usa la imagen `node:22-bookworm-slim` y ejecuta
`node .next/standalone/apps/web/server.js` desde el hostPath
`/opt/quorum-backoffice` montado en `/opt/qb` (`hostNetwork: true`, puerto
4002). No hay imagen propia con el bundle: **el release es el rebuild del
bundle en el hostPath + restart del pod**. La variante "imagen desde el
registry" descrita históricamente no está implementada para web.

#### Release del bundle web

> **Nunca construyas dentro de `/opt/quorum-backoffice` mientras el pod sirve.**
> `next build` reescribe `.next` **en sitio**: si el build falla a medias (por
> ejemplo, caché incremental de Turbopack corrupta) borra `standalone/` y
> `BUILD_ID` debajo del proceso en ejecución y el pod entra en
> `CrashLoopBackOff`. Incidente real: 2026-10-20, backoffice web inestable
> ~15 min.
>
> Camino seguro: construir en el worktree con `API_INTERNAL_URL` de producción,
> verificar las guardas (`standalone/apps/web/server.js`, logo, rewrites al
> puerto real, ausencia de `127.0.0.1:3100`) y publicar el artefacto con
> `rsync -a --delete` + `rollout restart`, conservando el `.next.rollback-<ts>`
> previo. Ver «Si el build en el hostPath falla…» más abajo.

```bash
TS=$(date +%Y%m%d-%H%M%S)
BASE=/opt/quorum-backoffice

# 1. Respaldo del bundle en producción (rollback)
cp -a "$BASE/apps/web/.next" "$BASE/apps/web/.next.rollback-$TS"

# 2. Sincronizar el árbol de trabajo autorizado (sin .next ni node_modules)
rsync -a --exclude '.next*' --exclude 'node_modules' --exclude 'test-results' \
  --exclude 'playwright-report' --exclude 'next-env.d.ts' --exclude '*.tsbuildinfo' \
  <WORKTREE>/apps/web/ "$BASE/apps/web/"
rsync -a --exclude 'node_modules' --exclude 'dist*' <WORKTREE>/packages/shared/ "$BASE/packages/shared/"
cp -a <WORKTREE>/package.json <WORKTREE>/package-lock.json "$BASE/"
rsync -a <WORKTREE>/scripts/ "$BASE/scripts/"

# 3. Dependencias (node_modules es root-owned en el host)
cd "$BASE" && sudo -n npm install --no-audit --no-fund
npm run build -w @quorum-backoffice/shared

# 4. Build del web EN MODO MISMO ORIGEN
#    NEXT_PUBLIC_API_URL debe estar SIN definir: se inlinea en el bundle.
cd "$BASE/apps/web"
unset NEXT_PUBLIC_API_URL
API_INTERNAL_URL=http://127.0.0.1:4100 npm run build

# 5. Env de servidor + rollout
kubectl -n quorum-backoffice set env deploy/quorum-backoffice-web \
  API_INTERNAL_URL=http://127.0.0.1:4100
kubectl -n quorum-backoffice rollout restart deploy/quorum-backoffice-web
kubectl -n quorum-backoffice rollout status deploy/quorum-backoffice-web --timeout=180s

# 6. Verificación
grep -rl '127\.0\.0\.1:3100' "$BASE/apps/web/.next/static/chunks" && echo "FALLA: base loopback inlineada"
curl -s -o /dev/null -w 'login %{http_code}\n' https://backoffice.inecuni.com/backoffice/login
curl -s -o /dev/null -w 'api %{http_code}\n'  https://backoffice.inecuni.com/api/v1/auth/me   # 401 esperado
```

**Rollback:** restaurar el respaldo y reiniciar.

```bash
mv "$BASE/apps/web/.next" "$BASE/apps/web/.next.failed-$TS"
mv "$BASE/apps/web/.next.rollback-$TS" "$BASE/apps/web/.next"
kubectl -n quorum-backoffice rollout restart deploy/quorum-backoffice-web
```

**Si el build en el hostPath falla por caché de Turbopack** (`Node.js subprocess
crashed while evaluating loaders [postcss]`, `failed to receive message`,
`Unexpected token` dentro de una regla generada): el `.next` del host quedó con
caché incremental corrupta. No se arregla reintentando. Construir en un árbol
limpio (el worktree de la rama) y publicar el artefacto:

```bash
# 1. Build en el worktree, con el MISMO API_INTERNAL_URL de producción
cd <WORKTREE>/apps/web
unset NEXT_PUBLIC_API_URL
API_INTERNAL_URL=http://127.0.0.1:4100 npm run build
# 2. Verificar el artefacto antes de tocarlo
grep -rl '127\.0\.0\.1:3100' .next/static/chunks && echo "FALLA: base loopback"
python3 -c "import json;print(json.load(open('.next/standalone/apps/web/.next/routes-manifest.json'))['rewrites']['afterFiles'])"
# 3. Publicar con respaldo
cp -a /opt/quorum-backoffice/apps/web/.next /opt/quorum-backoffice/apps/web/.next.rollback-<ts>
rsync -a --delete .next/ /opt/quorum-backoffice/apps/web/.next/
kubectl -n quorum-backoffice rollout restart deploy/quorum-backoffice-web
```

El rsync de `.next` tarda segundos; si se quiere cero ventana, escalar el pod a
0, publicar y volver a 1.

**Errores que este procedimiento previene:**

- Construir con `NEXT_PUBLIC_API_URL` sin definir y el default histórico
  `http://127.0.0.1:3100` producía un bundle que llamaba a la máquina del
  visitante (bloqueado por CORS). Hoy el default es _mismo origen_; aun así,
  verificar el punto 6 después de cada release.
- `NEXT_PUBLIC_API_URL` definida **solo como env de runtime** no corrige un
  valor ya inlineado: hay que reconstruir.

> El build manual se usa hoy porque no existe pipeline de CI para web en este
> repo (`gh run list` vacío, sin `.github/workflows`). Si se implementa, migrar
> a `kubectl set image` y retirar el hostPath.

### Release del API (`apps/api`)

**Topología (verificada 2026-12-16):** el Deployment `quorum-backoffice-api` usa
la misma imagen `node:22-bookworm-slim` y ejecuta `node dist/src/server.js` desde
el hostPath `/opt/quorum-backoffice` montado en `/opt/qb` (`hostNetwork: true`,
puerto 4100). El pod **no puede escribir** en `/opt/qb` (root sin capacidades y
rootfs de solo lectura): el release se hace en la ruta del host, no con
`kubectl cp` ni `kubectl exec`.

```bash
set -euo pipefail
ROOT=/path/to/quorum-backoffice
TS=$(date +%Y%m%d-%H%M%S)
BASE=/opt/quorum-backoffice
cd "$ROOT"

# 1. Build en el repo o worktree (shared primero)
npx tsc -p packages/shared/tsconfig.json
npx tsc -p apps/api/tsconfig.json

# 2. Verificar que el artefacto esperado exista antes de tocar producción
grep -rl 'expireApprovedBySerial' apps/api/dist/src >/dev/null

# 3. Respaldo y publicación
mv "$BASE/apps/api/dist" "$BASE/apps/api/dist.rollback-$TS"
mv "$BASE/packages/shared/dist" "$BASE/packages/shared/dist.rollback-$TS"
cp -a "$ROOT/apps/api/dist" "$BASE/apps/api/dist"
cp -a "$ROOT/packages/shared/dist" "$BASE/packages/shared/dist"
cp -a "$ROOT"/apps/api/migrations/00NN_*.sql "$BASE/apps/api/migrations/"   # migraciones nuevas

# 4. Migraciones pendientes ANTES del reinicio (el usuario de la app es dueño de la base)
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$ROOT"/apps/api/migrations/00NN_*.sql

# 5. Reinicio y verificación
kubectl -n quorum-backoffice rollout restart deploy/quorum-backoffice-api
kubectl -n quorum-backoffice rollout status deploy/quorum-backoffice-api --timeout=180s
curl -s -o /dev/null -w 'readyz %{http_code}\n' https://backoffice.inecuni.com/readyz
```

**Rollback:** `mv` de los `dist.rollback-<ts>` de vuelta a `dist` (API y shared)
y `rollout restart`.

**Errores que este procedimiento previene:**

- Un `git push` a `main` **no despliega**: el pod sigue con el `dist` anterior
  hasta que se sincroniza el hostPath y se reinicia.
- Una migración de enum (`ALTER TYPE ... ADD VALUE`) con un usuario que no es
  dueño del tipo falla con «must be owner»; en la base del backoffice el usuario
  de la app (`websop`) es dueño. En la base del portal no lo es: ahí hay que
  aplicar con el dueño (`postgres`).
- Copiar el `dist` dentro del pod (`kubectl cp` a `/opt/qb`) no funciona: el
  contenedor no tiene permiso de escritura.

### Timezone and reminder cadence (Mountain Time / 60 s)

- **Storage and transport are UTC**: Canvas returns UTC, the database uses `timestamptz`, and APIs exchange ISO-8601 `Z` timestamps. Comparisons (`inicio − 10 min`, `scheduled_at <= now()`) are absolute instants and never depend on a timezone.
- **Human-facing times use the Canvas Mountain Time profile (`America/Denver`)**: the Canvas "Mountain Time (US & Canada)" user profile is the reference the BackOffice mirrors so calendar events and their notices render with the same wall time as Canvas. `America/Denver` is MST (UTC-7) in winter and MDT (UTC-6) in summer, matching that Canvas profile. The BackOffice web pins that zone explicitly in `apps/web/lib/datetime.ts` (`APP_TIME_ZONE`) for every date/time it renders, independent of the browser or server timezone. Operational conversations and examples use this Mountain Time zone as well.
- **Canvas → portal sync**: the Kubernetes CronJob `canvas-courses-sync` (namespace `quorum-media`) runs every minute (`* * * * *`); a session created in Canvas becomes visible to the portal/BackOffice within about one minute.
- **BackOffice planner**: `PushSchedulerService` reconciles and processes due jobs every 60 s (`PUSH_SCHEDULER_POLL_INTERVAL_SECONDS=60`, pinned in the `quorum-backoffice-api-config` ConfigMap).
- **Reminder rule (unchanged)**: a `class_reminder` job is created at `start − 10 min` only when, at reconcile time, `start − now >= 10 min`. Sessions confirmed with fewer than 10 minutes remaining get no reminder for that version. With the one-minute sync, a session created with roughly 11–12 minutes of anticipation is reminded; the job is dispatched within the following 60 s tick.
- **Calendar lifecycle notices**: a newly observed confirmed occurrence with `start > now` also creates an immediate `class_created` notice; an occurrence that disappears from the complete portal snapshot while `start > now` creates an immediate `class_deleted` notice regardless of the 24-hour change window. Existing occurrences already reconciled before this rule are not re-announced as created.

### Pre-merge verification gate (`scripts/ci-checks.sh`)

For anything other than a single-file docs change, the feature branch must
clear `scripts/ci-checks.sh` (F5/WU13 follow-up) before merge. The script
is bash-only, strict (`set -euo pipefail`), and chains:

1. `packages/shared` — `npm run build` + `npm run typecheck` (consumers
   compile against `dist/`).
2. `apps/api` — `npm run typecheck` + `npm test` (unit suite).
3. `apps/web` — `npm run typecheck` + `npm test` (unit suite).

Optional phases, gated explicitly:

- `DATABASE_URL_TEST=… bash scripts/ci-checks.sh` — also runs
  `apps/api/test:integration`. The integration suite drops/creates tables;
  **only run it against a disposable DB** (never against the production
  cluster or a shared dev DB).
- `RUN_PARITY=1 bash scripts/ci-checks.sh` — also runs the lookfeel
  parity harness against the design canon.

Before any lookfeel / parity work the script exports
`MAQUETTE_DIR=${MAQUETTE_DIR:-/planQuorum/dev/quorum-design/design/Inec/Inec}`,
so CI pins the canonical maquette directory explicitly. The override is
honored as the first candidate by
`apps/web/e2e/lookfeel/helpers/maquette-server.ts:resolveMaquetteDir()`,
winning over the `quorum-design` sibling checkout and the in-repo
`diseno/maqueta_Inec/` fallback.

```bash
# minimal (shared + api unit + web unit)
bash scripts/ci-checks.sh

# with integration (disposable DB required)
DATABASE_URL_TEST=postgresql://user:pass@127.0.0.1:5432/quorum_backoffice_test \
  bash scripts/ci-checks.sh

# with parity harness (RUN_PARITY=1 + Playwright installed)
RUN_PARITY=1 bash scripts/ci-checks.sh
```

The script prints a `PASS — …` / `FAIL — …` summary line and exits
non-zero on any failed gate.

### Visual parity verification

`apps/web/e2e/lookfeel/12-maquette-parity.spec.ts` mide la paridad
pixel a pixel de las 4 pantallas authed contra el canon HTML en
`diseno/maqueta_Inec/Inec/inventario-credenciales.html`.

```bash
cd apps/web
E2E_ADMIN_USERNAME=admin \
PARITY_PRODUCTION_SID=$(curl -sk -i -X POST https://backoffice.inecuni.com/api/v1/auth/login \
  -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"otp\":\"$(./scripts/get-admin-otp.sh)\"}" \
  | grep -i 'set-cookie:' | head -1 | sed 's/.*__Host-sid=\([^;]*\).*/\1/') \
PARITY_PRODUCTION_DOMAIN=backoffice.inecuni.com \
PARITY_BASE_URL=https://backoffice.inecuni.com \
PARITY_THRESHOLD=95 \
npx playwright test --config=e2e/lookfeel/playwright.config.ts \
  e2e/lookfeel/12-maquette-parity.spec.ts --reporter=line
```

El reporte sale a `e2e/lookfeel/artifacts/parity/report.json`. Threshold
objetivo: 95% hybrid por pantalla, 100% structural checks. Score
actual contra el bundle desplegado: marbetes 96.68%, dispositivos
96.91%, audit 96.86%, dashboard 98.01%, TOTAL 97.11%.

Para análisis visual de diffs (PNG con rojo donde difieren), el helper
`apps/web/e2e/lookfeel/helpers/parity-diff.ts` produce `diff.png`,
`side-by-side.png` y `strip-stats.json`.

```bash
cd apps/api && npm run migrate
```

Reads `apps/api/migrations/*.sql` in order, tracks applied files in
`_migrations` table, runs each in a transaction. Idempotent.

### Bootstrap admin user (production)

After running migrations, create the first admin via SQL:

```sql
-- Generate bcrypt hash with cost 12 first:
--   node -e "console.log(require('bcrypt').hashSync('your-password', 12))"
INSERT INTO users (email, password_hash, role)
VALUES ('admin@yourdomain', '$2b$12$...', 'admin');
```

Then trigger an OTP for that address via `POST /api/v1/auth/login/request`
and complete the login with the emailed 6-digit code via
`POST /api/v1/auth/login`. The legacy `password` field on the login
DTO is parsed but ignored — Polish WU v6 moved the surface to
email + OTP and the `users.password_hash` column is preserved on
disk for recovery but no longer verified.

### OTP delivery (Polish WU v6 / A1)

Login OTPs are issued by the sibling `quorum-otp` service and delivered
to the user via SMTP from the backoffice. The two-step contract is:

```http
POST /api/v1/auth/login/request
Content-Type: application/json
{ "email": "admin@quorum.local" }

→ 200 { "ok": true, "retryAfterSeconds": 60 }

POST /api/v1/auth/login
Content-Type: application/json
{ "email": "admin@quorum.local", "otp": "K7QM3X" }

→ 200 { "user": { ... } } + Set-Cookie: __Host-sid=...
```

- The OTP service issues the token (`POST /v1/otps`); the backoffice
  receives it and forwards it to the user via SMTP.
- Both steps are rate-limited per email: 5 OTP requests / 15 min and
  5 verify attempts / 15 min.
- `users.password_hash` is NOT touched by the login flow; it stays on
  disk for legacy recovery but the column can be dropped in a future
  WU once the migration is stable.
- **Production failure modes:**
  - `SMTP_*` missing → service throws `serviceUnavailable` at boot.
    The API does NOT fall back to "log only" in production; the deploy
    fails-closed.
  - OTP service down → login request returns 503; verify returns 503.
  - Mailer error after issue → audit `auth.login.requested` with
    `entityId=delivery_failed:<otpId>` and the user-facing error is
    a generic 503 (no SMTP host leakage).
- **Dev convenience**: if `SMTP_HOST` is unset in dev/test, the
  mailer logs the OTP at `warn` level. Look for
  `smtp_dev_mode_otp_logged` in the logs to recover it locally.

### MFA device-request queue

Students request device authorization through `POST /api/v1/mfa/device-requests`; an administrator reviews the queue with `GET /api/v1/mfa/device-requests` and decides via `POST /api/v1/mfa/device-requests/{request_id}/approve` or `.../reject` (the legacy single-route `/decision` is gone). Decisions require a session, the `dispositivo.solicitud.decidir` **capability** (`admin` and `prefectura` roles), and a single-use OTP with scope `device_request.decide`. If quorum-otp runs in `enforce` scope mode, add `device_request.decide` to the allowed scopes for the `quorum-backoffice` service identity. Approval runs in one transaction: the device enters the allowlist, is bound to the student as the current `device_assignments` delivery, and the transition lands in `device_request_events`. The contract is published at `https://backoffice.inecuni.com/device-requests/`.

The student-facing rate limit has two Redis budgets with **separate maxima**, controlled by `DEVICE_REQUEST_RATE_LIMIT_MAX` (default `5`, per **device serial**), `DEVICE_REQUEST_RATE_LIMIT_IP_MAX` (default `20`, per client IP), `DEVICE_REQUEST_RATE_LIMIT_WINDOW_SECONDS` (default `60` seconds) and `DEVICE_REQUEST_STATE_RATE_LIMIT_MAX` (default `60` reads per minute per IP for `GET /mfa/device-requests/{id}`). Exceeding a budget answers `429 rate_limited` with `Retry-After`.

The per-IP maximum must stay an order of magnitude above the per-marbete one: a classroom full of students shares a single NAT address, so a tight IP budget would answer `429 rate_limited` to the sixth student of the morning. Raise `DEVICE_REQUEST_RATE_LIMIT_IP_MAX` before lowering it.

To clear a locked-out budget, delete only the matching key after verifying the intended marbete hash or IP; the keys are `mfa_device_request:marbete:<sha256>` and `mfa_device_request:ip:<addr>`:

```bash
redis-cli DEL 'mfa_device_request:marbete:<sha256>'
redis-cli DEL 'mfa_device_request:ip:<addr>'
```

`<sha256>` is the lowercase SHA-256 hash of the marbete code (never put the raw code in the key); `<addr>` is the client IP recorded for the request. Delete the relevant one-key command only, not both budgets indiscriminately.

### Device enrollment records and delivery

The enrollment record is a registration-plane authorization only. A recorded handoff never grants or denies access; the existing access policy remains independent.

- **Open:** an admin with a Backoffice session opens `POST /api/v1/dispositivos/registros` with `X-OTP-Code` (scope `dispositivo.enroll`). Default lifetime is 30 minutes (maximum 8 hours); quota is per record (default 10, range 1–50). Display the current QR from `GET /api/v1/dispositivos/registros/{id}/qr.svg`.
- **Close:** `POST /api/v1/dispositivos/registros/{id}/cerrar` stops redemption.
- **Revoke:** `DELETE /api/v1/dispositivos/registros/{id}` is terminal and kills live chains. Use it immediately for a QR exposure or obsolete device; closing is not equivalent to revocation.
- **Stale chain:** ask the app to rescan the QR from the current server response. Chains rotate on server-aligned 300-second windows, with only one preceding window accepted for 60 seconds. Replicas must use server-aligned window computation; clock skew between replicas must not occur. Do not extend client-side validity or repeatedly retry a stale chain.

Five audit action labels identify enrollment lifecycle events: `dispositivo.registro_emitido` (record opened), `dispositivo.registrado` (device registered), `dispositivo.entregado` (delivery recorded), `dispositivo.devuelto` (delivery returned), and `dispositivo.entrega_reemplazada` (replacement delivery). These are distinct from retired `dispositivo.assign` / `dispositivo.unassign` labels.

If a marbete was handed out by mistake, use the supported return operation to end the current delivery, then make the corrected delivery. The feature API specifies `DELETE /api/v1/dispositivos/{id}/asignaciones/actual` with an audited reason; the assignment routes were not present in the inspected route registration, so do not assume these operations are currently callable. Do not free a marbete by modifying access allowlists or deleting audit history.

**Migration 0029 rollback:** `canvas_user_id` becoming nullable is additive. To restore `NOT NULL`, first verify there are no NULL rows (for example, `SELECT count(*) FROM students_cache WHERE canvas_user_id IS NULL;`). Re-add `NOT NULL` only when the count is zero; otherwise rollback is not safe until those rows are resolved. The partial unique index must also be considered when restoring the original uniqueness constraint.

### Publish an OpenAPI surface (Swagger UI + spec)

Each surface is published as static files inside the mounted volume, and the vhost serves them as-is.
The spec versioned in the repository is the source; `*.generated.yaml` (`npm run openapi:dump`) exists
only to review drift and is never deployed.

| Surface           | Swagger UI                                          | Spec                               | Source in repo                    | Target under `/opt`                              |
| ----------------- | --------------------------------------------------- | ---------------------------------- | --------------------------------- | ------------------------------------------------ |
| MFA               | `https://backoffice.inecuni.com/mfa/`               | `…/mfa/openapi.yaml`               | `mfa.openapi.yaml`                | `/opt/quorum-backoffice/docs/mfa/`               |
| Cursos            | `https://backoffice.inecuni.com/cursos/`            | `…/cursos/openapi.yaml`            | `cursos.openapi.yaml`             | `/opt/quorum-backoffice/docs/cursos/`            |
| Device enrollment | `https://backoffice.inecuni.com/device-enrollment/` | `…/device-enrollment/openapi.yaml` | `device-enrollments.openapi.yaml` | `/opt/quorum-backoffice/docs/device-enrollment/` |
| Device requests   | `https://backoffice.inecuni.com/device-requests/`    | `…/device-requests/openapi.yaml`   | `device-requests.openapi.yaml`    | `/opt/quorum-backoffice/docs/device-requests/`   |
| Push              | `https://backoffice.inecuni.com/push/`               | `…/push/openapi.yaml`              | `push.openapi.yaml`               | `/opt/quorum-backoffice/docs/push/`              |

Publishing a surface has TWO parts, and skipping the second is why a new surface answers 404 while the
vhost is healthy:

1. **Files.** Create the target directory, keep a timestamped backup of the previous spec, copy the
   curated spec as `openapi.yaml` plus that surface's Swagger UI template as `index.html`, and fix
   ownership and permissions (root:root, 644, directory 755).
2. **Nginx.** The vhost maps each surface with an explicit `location` block in
   `/etc/nginx/snippets/loc-backoffice.conf`; anything without one falls through to `location /` and
   the Next.js app answers instead. Back up the snippet, add the two blocks, run `nginx -t`, reload,
   and only then request the public URL.

```nginx
location /device-enrollment/ {
    root /opt/quorum-backoffice/docs;
    index index.html;
    try_files $uri $uri/ =404;
}
location = /device-enrollment/openapi.yaml {
    root /opt/quorum-backoffice/docs;
    add_header Content-Type application/yaml;
}
```

A 404 on the public URL means step 2 is missing (or the directory was never created): the URL follows
the convention but the surface is not published. Note the served spec carries two `content-type`
headers (`application/octet-stream` from the mime table, then `application/yaml` from `add_header`);
that is the existing behaviour of the MFA and Cursos surfaces too, not a regression.

> The API also serves its own Swagger UI at `/docs` (with `/docs/json` and `/docs/yaml`) whenever
> `NODE_ENV != test`, but it is **not published through nginx** and must not be: it renders the running
> build, so it drifts from the repository and cannot be reviewed or versioned. Publishing a contract
> means exactly the two steps above — a versioned spec in `apps/api/docs/openapi/` served as
> `/opt/quorum-backoffice/docs/<surface>/openapi.yaml`, plus its `location` blocks. Regenerate the
> per-surface specs with `npm run openapi:surfaces --workspace @quorum-backoffice/api`.
>
> **Historical verification note:** the legacy alias did not resolve from the development host when this earlier table was checked. Current live verification confirms `backoffice.inecuni.com` answers 302 without redirecting to a legacy host.

### Gentle Design canvas at `/design`

`https://backoffice.inecuni.com/design/` proxies to the gentle-design canvas that Pi serves on a
random loopback port with a random per-session token in its URL path. Because both the port and the
token change on every Pi restart, the nginx blocks are generated:

```bash
scripts/design-nginx-link.sh http://127.0.0.1:<port>/<token>/d/<slug>/
```

The script refuses to run unless that canvas answers, writes
`/etc/nginx/snippets/loc-gentle-design.conf` (the `/design` locations) and
`/etc/nginx/snippets/gentle-design-maps.conf` (CSP rewrite plus foreign-origin and cross-site
guards, included from `nginx.conf`), ensures the snippet is included by
`/etc/nginx/snippets/loc-backoffice.conf`, then runs `nginx -t` and reloads.

Notes that matter when editing it:

- The canvas rejects any `Host` other than `127.0.0.1:<port>` (421) and checks `Origin` on writes
  (403); the proxy relays both as the canvas's own loopback origin, so the guards in the map file are
  what stop a third-party page from writing through the public path: reads allow the opaque origin
  (`null`) that sandboxed artboards send for their own files and the injected `inspector.js`, while
  writes need `Origin: https://backoffice.inecuni.com` and are refused when `Sec-Fetch-Site` is
  `cross-site` (sandboxed artboards are cross-site to every origin, so that signal only damns a write).
- The canvas CSP is rewritten per response, and only for responses that already carried one: an
  artboard keeps `sandbox allow-scripts` with the explicit public host in `default-src` and
  `frame-ancestors` (a sandboxed document has an opaque origin where `'self'` matches nothing, so
  without that host the injected `inspector.js` never runs and the canvas can only select the whole
  page), the canvas page keeps its own policy, and the JS/CSS assets keep none — stamping a CSP on
  them makes Chromium block the inspector with `ERR_BLOCKED_BY_ORB`. The IPv6 loopback sources the
  canvas lists are dropped because CSP has no IPv6 host sources.
- `sub_filter` rewrites the token prefix to `/design/`; it needs an uncompressed response, so the
  location clears `Accept-Encoding`, and SSE (`/design/events`) needs `proxy_buffering off`.
- `/design/` is protected with HTTP Basic Auth (`user design`, credential in
  `/etc/nginx/gentle-design.htpasswd`) because the canvas comment endpoints deliver messages into
  the Pi session. The script prints the password it generated (or takes `GENTLE_DESIGN_PASSWORD`).
  Stop the canvas with the `gentle_design` tool (`stop`) to take `/design` down.

### Device assignment (admin + OTP)

> **Retired (fase 2 / dispositivos-assignment-retirement, 2026-10-16).**
> El modelo de dispositivos compartidos (pool de aula) eliminó el vínculo
> 1:1 dispositivo→alumno. Los endpoints `POST /api/v1/dispositivos/:id/assign`
> y `:id/unassign` se retiraron junto con la columna
> `dispositivos.assigned_student_id` (migration `0022`). Véase
> `odd/tasks/dispositivos-assignment-retirement.md`.

### Access-decision API (machine-to-machine, B3)

`POST /api/v1/access-decisions` is the authenticated policy-decision
endpoint the Canvas/Jitsi access gate will call. It is implemented and
tested but **not deployed**; no live caller exists yet.

- **Transport auth**: `Authorization: HMAC <name> <ts> <hex>` (the same
  wire format `quorum-otp` speaks; signature = HMAC-SHA256 over
  `<ts>.<rawBody>`). Callers come from `BACKOFFICE_SERVICE_TOKENS`
  (`name:secret,name:secret`); skew from
  `BACKOFFICE_SERVICE_HMAC_SKEW_SECONDS` (default 60). An empty
  registry rejects every call (fail-closed). All transport auth
  failures return 401 `deny.idp_untrusted`.
- **Request** (`DecisionRequest`): `device_id` (serial string),
  `otp_proof` (OTP code), `canvas_user_id` (interim identity until the
  IdP mapping exists), optional `idp_subject` (reserved), `room_id`,
  `media_policy`.
- **Response** (`DecisionResponse`): HTTP 200 for every AUTHENTICATED
  outcome — `{ decision: 'allow', student_id, room_id?, media_policy? }`
  or `{ decision: 'deny', denial: '<deny.* code>' }`. The nine `deny.*
codes are the locked taxonomy (migration-independent, in
`packages/shared/src/dto/access-decision.ts`).
- **Policy order** (first match wins): `deny.otp_missing` →
  `deny.otp_invalid` / `deny.lockout` (OTP verify rejected / locked) →
  `deny.dependency_fail` (OTP service down, timeout or 5xx — the
  endpoint never crashes on an outage) → `deny.device_unknown` (the
  fail-closed owner check returned no owner: unknown, revoked,
  unassigned, wrong owner and inactive student are deliberately
  INDISTINGUISHABLE) → `allow`.
- **Privacy**: no `deny.*` response ever echoes the device serial or
  any device detail (enforced by a parametric leak-guard test).
- **OTP scope**: `access.decision` (`ACCESS_DECISION_OTP_SCOPE`); the
  OTP subject is `String(canvas_user_id)`.
- **Implemented (B5)**: Canvas SIS lookup is the authoritative
  matrícula source. `students_cache.sis_id` (migration `0020`) is
  hydrated from `sis_user_id` on the Canvas portal-api
  `/v1/students` payload; rows whose `sis_id` is NULL when the MFA
  chain resolves them are denied with `deny.dependency_fail` (no
  OTP burned, no session issued). The earlier "Deferred: true Canvas
  SIS lookup" line is retired — see `odd/tasks/canvas-sis-lookup-b5.md`
  for the cross-repo contract.

### Manual smoke: access decision (B3)

Local-only acceptance smoke for the access-decision surface. Nothing
here touches production. Prereqs: local Postgres + Redis, `npm run
migrate` and `npm run seed:e2e` from `apps/api`, and env
`DATABASE_URL`, `REDIS_URL`, `OTP_SERVICE_URL`/`OTP_SERVICE_TOKEN`
(a running `quorum-otp`, e.g. its local docker-compose),
`CANVAS_PORTAL_API_URL`/`CANVAS_PORTAL_API_TOKEN` (unused by these
flows — placeholder is fine), `SESSION_SECRET`, and
`BACKOFFICE_SERVICE_TOKENS='demo-caller:demo-secret'`. API dev port: 3100.

Seed one student and one device:

```sql
INSERT INTO students_cache (canvas_user_id, full_name, email, is_active)
VALUES (9001, 'Smoke Student', 'smoke@quorum.local', TRUE);
```

Every destructive call needs a single-use OTP issued by `quorum-otp`
(`POST /v1/otps`, HMAC-signed) with the exact scope of the operation:
`dispositivo.create`, `dispositivo.update`, `dispositivo.revoke`,
`dispositivo.reactivate`, and `access.decision` (subject =
`String(canvas_user_id)`). Send it as `X-OTP-Code` (admin routes) or
as `otp_proof` (access decision).

> Device assignment (`dispositivo.assign` / `dispositivo.unassign`) was
> retired in fase 2 along with `dispositivos.assigned_student_id`;
> the remaining admin device ops are pure CRUD + audit.

**Flow A — machine access decision (B3).** Sign and send:

```bash
node -e '
const c = require("crypto");
const secret = "demo-secret", name = "demo-caller";
const body = JSON.stringify({ device_id: "SN-SMOKE-1", otp_proof: "<token>", canvas_user_id: 9001 });
const ts = Math.floor(Date.now() / 1000).toString();
const sig = c.createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
console.log(JSON.stringify({ auth: `HMAC ${name} ${ts} ${sig}`, body }));
' > /tmp/req.json
AUTH=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/tmp/req.json")).auth)')
BODY=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/tmp/req.json")).body)')
curl -s -X POST localhost:3100/api/v1/access-decisions \
  -H "content-type: application/json" -H "authorization: $AUTH" -d "$BODY"
```

Expected: valid OTP + active device + active student →
`{"decision":"allow","student_id":...}`; revoked or inactive-student
device → `deny.device_unknown` (identical by design); empty
`otp_proof` → `deny.otp_missing`; rejected OTP → `deny.otp_invalid`;
OTP service down → `deny.dependency_fail`; bad or missing signature →
401 `deny.idp_untrusted`. No `deny.*` body ever contains the serial.

**Out of scope for this smoke**: real Canvas/Jitsi entry, Keycloak SSO
and SIS lookups — those stay behind the operator gates.

### Rotate a session secret

`SESSION_SECRET` is used to HMAC-sign cookies. Rotating invalidates
all active sessions — users get logged out. Plan maintenance window or
notify users.

### Add a new audit action

The `audit_action` enum is defined in `0004_audit.sql`. To add a new
action:

```sql
ALTER TYPE audit_action ADD VALUE 'new_entity.action';
```

Then update:

1. `packages/shared/src/dto/audit.ts` — `AuditAction` enum.
2. `apps/api/src/services/<entity>-service.ts` — use the new action in
   `AuditService.write()` calls.
3. Rebuild `packages/shared` (`npm run build`) so `dist` reflects the
   enum; if the DTO is imported by subpath, add an `exports` entry in
   `packages/shared/package.json` (a missing entry fails `tsc` while
   Jest's `moduleNameMapper` keeps tests green — a silent drift).

### Inspect audit log

```sql
-- Recent destructive operations
SELECT occurred_at, actor_id, action, entity_id, otp_id
FROM audit_log
WHERE action IN ('marbete.delete', 'dispositivo.revoke')
ORDER BY occurred_at DESC
LIMIT 50;

-- Verify REVOKE PUBLIC still in place (append-only enforcement)
SELECT grantee, privilege_type
FROM information_schema.role_table_grants
WHERE table_name = 'audit_log'
  AND privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE');
-- Must return zero rows with grantee='PUBLIC'.
```

### Audit log archival

The `audit_log` table has `REVOKE UPDATE, DELETE, TRUNCATE FROM PUBLIC` (see
`apps/api/migrations/0004_audit.sql`) so it is append-only by application
users. A SECURITY DEFINER function `archive_audit_log(retention_days integer)`
moves rows older than `retention_days` into the `audit_log_archive` table
(added in migration `0007_audit_archival.sql`).

To run it manually (as the migration owner or an admin role):

```sql
SELECT archive_audit_log(365);   -- archive rows older than 1 year
```

Returns the number of rows moved.

Recommended cron schedule (run weekly, off-peak):

```
0 3 * * 0  psql "$DATABASE_URL" -c "SELECT archive_audit_log(365);"
```

Wire the schedule into your existing cron manager (k8s CronJob, systemd
timer, host crontab). The retention window is a policy decision; 365 days
is the project's default per HANDOFF §"Polish items pendientes" #4.

### Verify Redis rate-limit counters

```bash
redis-cli KEYS 'login_attempts:*' | head
redis-cli GET 'login_attempts:admin@yourdomain'
redis-cli TTL 'login_attempts:admin@yourdomain'
```

The counter increments per failed login. Reset with `redis-cli DEL`.

## Common alerts

| Alert                 | Likely cause                   | Action                                                                                   |
| --------------------- | ------------------------------ | ---------------------------------------------------------------------------------------- |
| /readyz returns 503   | PG or Redis down               | Check `docker compose ps`, `pg_isready`, `redis-cli ping`                                |
| Login 429 spike       | Brute force or credential leak | Check `audit_log WHERE action='auth.failed'`, rotate creds, consider blocking IP at edge |
| Audit log growth slow | Old `_migrations` not pruning  | Archive > 1 year to cold storage; never DELETE                                           |
| OTP 503 in /readyz    | quorum-otp service down        | Check quorum-otp health; auth still works for already-issued sessions                    |

## Disaster recovery

- **PG corruption**: restore from nightly backup; re-run migrations are
  no-op due to `_migrations` tracking.
- **Redis loss**: rate-limit counters reset (brute-force window resets);
  sessions in `sessions` table still valid; users may stay logged in
  until cookie TTL expires (no session lookup needs Redis).
- **quorum-otp loss**: existing sessions unaffected (no OTP needed for
  GETs); destructive operations (POST/PATCH/DELETE marbetes/dispositivos)
  fail with 503 until OTP service returns.

## E2E test setup

Before running `npm run test:e2e` from `apps/web`, seed three users via
the dedicated idempotent CLI (cost-12 bcrypt hashes, same as
`AuthService`):

```bash
cd apps/api && npm run seed:e2e
```

This upserts the three default users — `admin@quorum.local`,
`operator@quorum.local`, `auditor@quorum.local` — with passwords
`admin1234`, `operator1234`, `auditor1234` (matching the defaults in
`apps/web/e2e/auth.spec.ts`).

> **E2E-only fixture values.** `admin1234` / `operator1234` /
> `auditor1234` are test fixture values hard-coded in
> `apps/api/scripts/seed-e2e-users.ts` and only exist in the E2E /
> dev database. They are **not** used to seed production: the
> production bootstrap is a separate SQL insert with a freshly
> generated bcrypt hash (see §"Bootstrap admin user (production)"
> above), and the login flow is OTP-only
> (`POST /api/v1/auth/login` with `{ username, otp }` — it never
> reads `users.password_hash`).

Each user is created if missing or
refreshed with a fresh bcrypt hash if already present.

This script is idempotent — running it multiple times upserts users
with fresh bcrypt hashes. Safe to re-run before each e2e test session.

Override any default via env vars before running the script:

- `E2E_ADMIN_EMAIL` / `E2E_ADMIN_PASSWORD`
- `E2E_OPERATOR_EMAIL` / `E2E_OPERATOR_PASSWORD`
- `E2E_AUDITOR_EMAIL` / `E2E_AUDITOR_PASSWORD`

Then run from `apps/web`:

```bash
npm run test:e2e
```

For the access-flow suite (`e2e/access-flow.spec.ts`) run against a
local stack (quorum-otp + API) with:

```bash
NEXT_PUBLIC_API_URL=http://127.0.0.1:4310 E2E_API_URL=http://127.0.0.1:4310 \
E2E_OTP_URL=http://127.0.0.1:8085 E2E_OTP_SERVICE_NAME=e2e-service \
E2E_OTP_SERVICE_TOKEN=<secret> npx playwright test e2e/access-flow.spec.ts
```

The suite issues its own OTPs out of band through quorum-otp's HMAC API
(see `e2e/otp-issuer.ts`). Note that the per-route `OtpClient` in
`dispositivos`/`marbetes` routes signs as `quorum-backoffice` regardless
of `OTP_SERVICE_NAME`, so a local quorum-otp must register that name
(see B7 in the ODD task file).

The Playwright config starts `next build && next start` automatically
via `webServer`. Pre-existing dev server on port 3002 is reused if
`reuseExistingServer` is enabled (default outside CI).

## Limitations

### Playwright browser download

Playwright tests require a Chromium binary. If the host environment
cannot reach the Playwright CDN (firewall, no outbound network, or
disk constraints), run:

```bash
npx playwright install chromium
```

If that command fails in this environment, the test files in
`apps/web/e2e/` are still authored and will run in a properly
provisioned CI environment. They will not execute locally until the
browser is downloaded.

### OTP service health probe

The OTP probe in `/readyz` calls `${OTP_SERVICE_URL}/healthz` with a
2-second timeout. If `OTP_SERVICE_URL` points at a host that has no
`/healthz` route, `/readyz` will report `otp: 'down'`. This is by
design — the OTP service must expose a health endpoint — but it means
`/readyz` will show a non-`ok` OTP check during outages or until the
OTP service ships its own `/healthz`.

## Web lint status

`apps/web` runs ESLint through `npm run lint -w @quorum-backoffice/web` (`eslint . --ext
.ts,.tsx,.js,.jsx --max-warnings=9999`). As of the round 3 UI release it still reports **12
pre-existing errors** (unused imports/vars in e2e and component files, unrelated to the UI
work) and 3 warnings; no new errors were introduced by the UI rounds. Cleaning those 12
errors is an optional follow-up in a separate commit.

## UI/UX rounds (Hallmark 2.0.0 + Taste Skill 2.5.1)

UI-only rounds (no API, auth, routes or business-logic changes; shadcn/ui components, Tailwind
4 tokens; `quorum-backoffice` defaults to the light theme for end users, with the theme
toggle and saved preference preserved).

| Round | `origin/main` | BUILD_ID | Rollback |
|---|---|---|---|
| 1 | `6a3864f` | `yqUqIFFyj3ygHm8BMb8KD` | — |
| 2 | `9a54548` | `sksNGRWAxth0RLC3JTSK4` | `.next.rollback-20261214-224614` |
| 3 | `aa69a3a` | `lL_PRFmtqTm2Kk7MWGl8Q` | `.next.rollback-20261214-234824` |

Round 3 included the authenticated audit (admin test session; login is username + OTP) and the
resulting fixes: instant outline focus rings, contrast tokens for primary/disabled buttons and
field edges (`--color-control-border`), attention pills without clipping, assignment tabs that do
not wrap at 320px, sentence-case labels, a `prefers-reduced-motion` block, color/shadow tokens
extracted from component CSS and a recognisable dark token block (`html[data-theme='dark']`).
Post-deploy check: `scripts/smoke-post-deploy.sh` 6/6 PASS.

The audit reports (rondas 0–3) are versioned in `docs/informes/hallmark-interfaz-usuario.md` and
`docs/informes/taste-interfaz-usuario.md`.

## Historical VPS deployment with nginx (retired; current production uses k3s)

The following legacy VPS recipe is retained for historical reference only. Do not use it for current production; follow the k3s release procedure above. Its vhost file remains under a legacy filename in `infra/nginx/`, with the operational guide in `infra/nginx/README.md`. The historical README walks through:

1. Install nginx + certbot (`apt install nginx certbot python3-certbot-nginx`).
2. Build the app (`npm install && npm run build --workspaces --if-present`).

   > **Standalone assets (build gap).** `apps/web` uses Next.js
   > `output: 'standalone'`. `next build` writes the client chunks to the
   > top-level `.next/static/` and the public assets to `public/`, but
   > these are NOT copied into the standalone server directory on their
   > own — so every rebuild would serve SSR HTML that 404s its chunks
   > and breaks login. The `postbuild` hook in `apps/web/package.json`
   > runs `scripts/copy-web-standalone-assets.sh` automatically after
   > every build, which copies them into the standalone tree at:
   >
   > ```text
   > apps/web/.next/static/...   ->   apps/web/.next/standalone/apps/web/.next/static/...
   > apps/web/public/...         ->   apps/web/.next/standalone/apps/web/public/...
   > ```
   >
   > Note that the `static` tree is mirrored under a nested `.next/`
   > inside the standalone output (Next.js looks for it at that path at
   > runtime), while `public/` sits directly under `standalone/apps/web/`.
   > A manual equivalent (GNU coreutils; `cp -rT` keeps re-runs
   > idempotent — plain `cp -r` would nest into `static/static`):
   >
   > ```bash
   > cd apps/web
   > cp -rT .next/static .next/standalone/apps/web/.next/static
   > cp -rT public        .next/standalone/apps/web/public
   > ```
   >
   > If you build outside `npm` (raw `next build`), run
   > `bash scripts/copy-web-standalone-assets.sh` afterwards.

3. Drop env files into `/etc/quorum-backoffice/` (api.env + web.env).
4. Enable the systemd units (templates in `infra/nginx/README.md` §5).
5. Symlink the retained legacy-named vhost file into `/etc/nginx/sites-enabled/`.
6. Provision TLS for the canonical `quorum.inecuni.com` host.
7. `systemctl reload nginx` — done.

The vhost:

- HTTP→HTTPS redirect on port 80.
- TLS 1.2/1.3 only via Let's Encrypt (auto-renewal).
- Routes `/healthz`, `/readyz`, `/metrics` (CIDR-restricted) to the API.
- Routes `/api/*` to the API.
- Catch-all to the Next.js web (port 3002).
- Adds HSTS, X-Frame-Options DENY, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, X-XSS-Protection.
- `server_tokens off` (no nginx version leak).
- `_next/static/*` cached 1 year with immutable.

For production HTTPS mode in the api:

- `ALLOWED_ORIGIN=https://backoffice.inecuni.com` — single-origin CORS allow.
- `AUTH_COOKIE_SECURE=true` — cookies only over HTTPS.
- `AUTH_COOKIE_NAME=__Host-sid` — cookie hardening (requires Secure + Path=/).
- `SESSION_SECRET` — generate fresh with `openssl rand -hex 32`.

The Quorum Backoffice now uses the dedicated `backoffice.inecuni.com` host. The Next.js app uses `basePath: '/backoffice'` (in `apps/web/next.config.ts`) to auto-prefix internal links. Nginx routes API and web traffic to their respective upstreams.

See `infra/nginx/README.md` for the full operational guide.
