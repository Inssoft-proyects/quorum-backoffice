# Revisión Taste · Hallmark · Impeccable — quorum-backoffice

- **Proyecto:** quorum-backoffice (InecConecta BackOffice)
- **Commit auditado:** `046ea07` (`feat/design-artboards-and-login-tweaks`, igual a `origin/main`)
- **Build desplegado:** `fFNeofjgzEXDF10Nqmvus` (coincide con `apps/web/.next/BUILD_ID` local)
- **Fecha:** 2026-12-28
- **Entorno revisado:** producción `https://backoffice.inecuni.com` (web 4002 + API 4100 en k3s, BD `quorum_backoffice`)
- **Skills:** Taste Skill 2.5.1 (`design-taste-frontend`), Hallmark 2.0.0, Impeccable (engine 0.1.57, `pbakaus/impeccable` clonado en `/planQuorum/dev/impeccable`)
- **Navegador:** Playwright 1.63.0 (Chromium), más `CHROME_PATH` con lanzador `--no-sandbox` para Taste/Hallmark e Impeccable con `CI=1`
- **Alcance:** revisión de solo lectura. No se modificó código fuente ni se ejecutaron flujos de escritura (crear/editar/revocar/asignar) sobre producción. La sesión admin se obtuvo con login real usuario + OTP (`scripts/get-admin-otp.sh`, usuario `admin`) y se expuso a los verificadores mediante un proxy local inverso que inyecta la cookie `__Host-sid` (`http://127.0.0.1:3112`). El login se midió sin sesión en la URL de producción.

## 1. Evidencia y metodología

Todo el material crudo quedó en `.review/2026-12-28/evidence/` (no versionado):

| Herramienta | Comando principal | Resultado | Evidencia |
|---|---|---|---|
| Playwright (suite `lookfeel` existente) | `E2E_ADMIN_USERNAME=admin npx playwright test --config=e2e/lookfeel/playwright.config.ts` | **4 passed / 51 failed / 17 skipped** (deriva de tests, ver §2.3) | `.review/2026-12-28/lookfeel-live.log` |
| Playwright (revisión propia) | `node .review/2026-12-28/audit.mjs` | 6 rutas × 2 viewports + login + 12 interacciones de solo lectura | `.review/2026-12-28/evidence/report.json` y 15 capturas PNG |
| Impeccable Assessment A | Crítica de diseño (subagente dedicado, 1 pasada degradada) | **27/40, aceptable**; 9 hallazgos | `evidence/impeccable-critique-A.md` |
| Impeccable Assessment B / auditoría técnica | `impeccable detect --json <url> --viewport <WxH>` (12 capturas) | **9/20 Poor**; 147 instancias de detector | `evidence/impeccable-detect-*.json`, `evidence/impeccable-audit.md` |
| Hallmark (estático + render) | `sloplint.mjs apps/web/app --genre modern-minimal --render --before --url … --scope app` | **22 FAIL, 11 REFLEX, 47 WARN** (42 archivos, 7 URLs; render sí ejecutado) | `evidence/hallmark-sloplint-render.log`, `.hallmark/before.json` |
| Hallmark (solo estático) | igual sin `--render` (puppeteer-core ausente al inicio) | 12 FAIL, 1 REFLEX, 39 WARN | `evidence/hallmark-sloplint.log` |
| Taste consistency | `consistency.mjs <url> --quick --widths 1440,390 --profile .taste-skill/chrome-consistency` (7 rutas) | **253 FAIL / 135 WARN** acumulados (incluye heurísticas de landing) | `evidence/taste/consistency-<ruta>.log` |
| Taste perf | `perf.mjs <url> --profile .taste-skill/chrome-perf` (7 rutas) | 2 FAIL (solo `broken requests` por prefetch `?_rsc`), resto PASS; WARN de JS parseado | `evidence/taste/perf-<ruta>.log` |

Notas de entorno encontradas y resueltas para poder medir:

- Taste y Hallmark no encontraban navegador (`No Chrome, Edge or Chromium found; set CHROME_PATH`). Se usó el Chromium de Playwright mediante un envoltorio que agrega `--no-sandbox` (en este host los user namespaces están restringidos). Sin eso ambos skills abortan antes de medir.
- El detector de Impeccable falla al lanzar su navegador si no se ejecuta con `CI=1` (agrega `--no-sandbox`); con `CI=1` funciona.
- Hallmark `--render` requiere `puppeteer-core`; se apuntó `HALLMARK_PUPPETEER` a la copia cacheada por npx. La primera pasada del subagente quedó sin capa render; la segunda ya la ejecutó.
- Impeccable `detect` sobre código (`apps/web/app`) solo hace coincidencia regex en 42 archivos (`.css`, `.tsx`) y reportó 0 hallazgos: es un subconteo, no una señal de limpieza. Las conclusiones de Impeccable se basan en el escaneo de las páginas servidas.

## 2. Verificación funcional con Playwright (producción)

### 2.1 Sesión y rutas

- Login real en `https://backoffice.inecuni.com/backoffice/login` con `admin` + OTP fresco: redirección a `/backoffice/dashboard`, cookie `__Host-sid` emitida (HttpOnly/Secure). OK.
- Sin sesión, `/backoffice/dashboard` redirige a `/backoffice/login`. OK.
- Rutas autenticadas medidas a 1440×900 y 390×844: `/dashboard`, `/marbetes`, `/dispositivos`, `/asociar`, `/audit`, `/notificaciones`, más `/login` sin sesión.
- En las 14 capturas: **0 errores de consola, 0 `pageerror`, 0 desbordamiento horizontal** (`scrollWidth ≤ innerWidth`) y un solo `<h1>` por pantalla.
- Los únicos registros de red "fallidos" son prefetch `?_rsc=…` de `next/link` abortados al navegar (`net::ERR_ABORTED`); es el artefacto conocido del harness Next, no un fallo de producto.
- Tema oscuro: `qb-theme-mode=dark` aplica `data-theme="dark"`, pero `body` queda con color de texto `rgb(41,41,41)` sobre fondo `rgb(26,26,26)`. Ver §3.2.

### 2.2 Interacciones de solo lectura (todas sin errores de consola)

| Flujo | Resultado |
|---|---|
| Navegación por sidebar a las 6 rutas | OK |
| Marbetes: búsqueda filtra 10→0 filas y restaura 10; diálogo «Cargar marbetes» abre y cierra con Escape | OK |
| Dispositivos: diálogo «Registrar dispositivo» abre y cierra con Escape | OK |
| Audit: búsqueda actualiza URL (`?search=admin`), fila abre drawer y Escape lo cierra | OK |
| Asociar: las 2 pestañas cambian `aria-selected` | OK |
| Notificaciones: búsqueda, filtro por estado (`por_entregar`), detalle abre diálogo y cierra con Escape | OK |
| Menú móvil (390px): hamburguesa abre `role=dialog` con 6 enlaces; Escape cierra | OK |
| Tema oscuro | aplica `data-theme=dark` (con defecto de contraste, §3) |

Dos pasos del script fallaron por selector, no por producto: el botón de salida se llama **«Salir»** (no «Cerrar sesión») y el filtro de dispositivos tiene etiqueta **«Estado»** (no «Filtrar por estado», que corresponde a Solicitudes).

### 2.3 Defecto de la suite E2E existente (deriva de tests, no de producto)

`npx playwright test --config=e2e/lookfeel/playwright.config.ts` contra producción: **4 passed, 51 failed, 17 skipped** en 10.2 min. Prácticamente todos los fallos son la misma causa: el `OtpInput` ahora usa etiquetas contextuales (`"Código de acceso de 6 caracteres, carácter N de 6"`, `components/ui/otp-input.tsx:139-143` con `contextualCellLabels` en `login-form-otp.tsx`), pero los tests siguen buscando `"Digit 1 of 6"`:

- `apps/web/e2e/lookfeel/helpers/login.ts:167`
- `apps/web/e2e/lookfeel/12-maquette-parity.spec.ts:246`
- `apps/web/e2e/lookfeel/14-bulk-upload-flow.spec.ts:202`

Además dos specs hacen `.fill()` sobre el wrapper `getByTestId('login-otp')`, que es un `<div role="group">` no editable (`01-auth-and-roles.spec.ts:89`, `05-interaction-flows.spec.ts:39`). Resultado: la red de regresión visual/funcional existente queda inservible hasta actualizar los selectores (arreglo de una línea por sitio, o helper que localice `[data-testid="login-otp"] input`). Esto no es un fallo de la aplicación, pero sí impide usar la suite como verificación automática.

## 3. Impeccable

### 3.1 Assessment A — crítica de diseño (27/40, aceptable)

Modo Operate (herramienta administrativa). Especificidad de producto: **sí** — inventario de marbetes, asignación, dispositivos autorizados, auditoría y avisos push con terminología propia de INEC; la estructura no es intercambiable con un admin genérico. 2 fortalezas: shell administrativo consistente; retroalimentación y salidas claras (búsqueda, pestañas, detalle, Escape).

| Heurística | Puntaje |
|---|---:|
| Qué está pasando | 3 |
| Habla el idioma del usuario | 3 |
| Salir/deshacer | 3 |
| Consistencia | 3 |
| Prevención de errores | 2 |
| Nada que recordar | 3 |
| Rapidez para recurrentes | 3 |
| Nada innecesario | 3 |
| Recuperación de errores | 2 |
| Ayuda contextual | 2 |

Hallazgos (ID del archivo de archivo, severidad, ubicación):

| ID | Sev. | Hallazgo | Evidencia |
|---|---|---|---|
| F1 | P1 | **Login en tema oscuro pierde el título y el contraste**: `h1` usa `text-text-primary` (#292929) y el bloque oscuro no redefine `--color-text-primary`; el subtítulo `text-text-muted` tampoco cambia. Sobre tarjeta `#262626`/fondo `#1a1a1a` el título es casi invisible. El botón primario queda blanco sobre `#ab8620` (contraste AA no medido). | `apps/web/app/globals.css:65,118-133`; `apps/web/app/login/page.tsx:40`; `evidence/login-desktop-dark.png` |
| F2 | P1 | **Checkboxes de asignación de 16×16 px** (select-all y una por fila) en `/asociar`; objetivo táctil por debajo de 24 px (WCAG 2.5.8). | `report.json` → asociar `smallTargets`; `globals.css` `.assignment-checkbox` |
| F3 | P2 | **Título de tarjeta métrica truncado** en `/asociar`: «Marbetes en…» (el texto completo solo está en `title`). El contador es central para asignar con seguridad; debería ser «Marbetes en inventario» visible o un rótulo corto intencional. | `evidence/asociar-desktop.png`; `asociar-page-client.tsx`; `.metric-card__label` |
| F4 | P2 | **Tarjetas de notificaciones en móvil apretadas**: títulos cortados con elipsis («Diplomado de Derechos…»), fechas/horas partidas en dos líneas dentro de dos columnas de 150 px; microtexto de 10.5–11 px (ver §3.2). Difícil de escanear. | `evidence/notificaciones-mobile.png`; `globals.css` reglas móviles de `.notif-*` |
| F5 | P2 | **Acciones de fila en Marbetes apiladas en dos líneas** («Revelar» / «Baja» como botones icono+texto de ~44 px); acciones sobre credenciales físicas que pierden claridad. | `evidence/marbetes-desktop.png`; `globals.css:1280-1345`; `marbetes-table.tsx:190-228` |
| F6 | P2 | **RETIRADO — falso positivo.** La medición inicial solo miraba `aria-label`/`title`, no `label for`. El `ariaSnapshot` de Playwright confirma nombres accesibles reales: «Usuario», «Código de acceso de 6 caracteres, carácter N de 6», «Búsqueda libre», «Tipo de entidad», «Acción», «Actor ID», «Desde», «Hasta». No requería cambio. | `ariaSnapshot` en login/audit (§9) |
| F7 | P3 | Inputs nativos `type="date"` muestran `mm/dd/yyyy` (locale del navegador) en una interfaz es-MX; el formato de las fechas de tabla sí es español. Dar pista de formato o fijar locale compatible. **P3, fuera del alcance P1/P2 autorizado; pendiente.** | `evidence/notificaciones-mobile.png`; `notificaciones-page-client.tsx` |
| F8 | P3 | El subtítulo de Inicio promete «actividad reciente» pero solo hay 4 tarjetas de métricas; no existe sección de actividad. | `evidence/dashboard-desktop.png`; `dashboard-page-client.tsx` |
| F9 | P3 | La búsqueda de notificaciones se anuncia como «Búsqueda» genérica aunque el placeholder dice «Buscar aviso». | `notificaciones-page-client.tsx` (input search) |

Carga cognitiva: 3/8 fallas (jerarquía y agrupamiento en tarjetas móviles de notificaciones; rótulo truncado en asignación). Persona con lector de pantalla: shell y Escape funcionan, pero campos de login/auditoría sin nombre fiable. Persona en teléfono asignando credenciales: casillas pequeñas y tarjetas de aviso difíciles de leer.

### 3.2 Assessment B — auditoría técnica Impeccable (9/20, Poor)

| Dimensión | Puntaje | Hallazgo principal |
|---|---:|---|
| Accesibilidad | 1 | Contraste del título en login oscuro y de etiqueta de navegación activa; microtexto en notificaciones; nombres accesibles faltantes |
| Rendimiento | 2 | Perf de Taste con PASS en FCP/LCP/CLS (`0.000`) y bundles JS parseados de 638–844 KiB (WARN) |
| Tematización | 2 | Tokens light/dark existen pero `--color-text-primary`, `--color-text-muted` y colores de botón no se reasignan en oscuro |
| Responsive | 2 | 141 instancias de texto < 12 px en `/notificaciones` a 390×844; columnas fuera de pantalla a 375 px en audit/dispositivos (Hallmark F25) |
| Integridad de implementación | 2 | Sistema de tokens y componentes propio y consistente, con deriva de contraste/espaciado repetida |

Detección renderizada (`detect`, 12 capturas 1440×900 y 390×844):

| Ruta | 1440×900 | 390×844 |
|---|---|---|
| login (sin sesión) | 0 | 0 |
| dashboard | 1 `low-contrast` (advisory) | 0 |
| marbetes | 1 `low-contrast` | 0 |
| dispositivos | 1 `low-contrast` | 0 |
| asociar | 1 `low-contrast` | 0 |
| audit | 1 `low-contrast` | 0 |
| notificaciones | 1 `low-contrast` + 1 `tiny-text` (warning, `th` 11 px) | **141 `undersized-ui-text`** (warning; texto funcional 10.5 px, p. ej. `span.notif-meta > span`) |

- El `low-contrast` repetido en las 6 rutas autenticadas es el mismo componente: etiqueta de navegación activa `#8f6e18` sobre `#f7f3e9` = 4.3:1 (< 4.5:1 AA para texto normal).
- El escaneo de `/notificaciones` a 390 salió con código 2 pese a producir JSON válido (hay hallazgos primarios: los 141 `undersized-ui-text` son `warning`, revisar el estado del detector; se reporta tal cual).
- Límites: el detector es heurístico renderizado; no sustituye pruebas manuales de teclado, lector de pantalla, zoom de texto ni dispositivo físico. Las 147 instancias son selectores repetidos, no 147 causas raíz.

## 4. Hallmark (2.0.0)

`sloplint app --genre modern-minimal --render --before --url … --scope app`:

- **Con render (capa completa):** `22 FAIL, 11 REFLEX, 47 WARN` sobre 42 archivos y 7 URLs; `.hallmark/before.json` registró 9 enlaces, 40 campos, 131 handlers, 168 hooks y 7 páginas renderizadas.
- **Solo estático:** `12 FAIL, 1 REFLEX, 39 WARN`. La diferencia son hallazgos que solo existen renderizado.

Hallazgos FAIL aplicables a una app operativa:

| Gate | Detalle | Ubicación |
|---|---|---|
| 24a | 9 longitudes de espaciado crudas + 124 adicionales con token `--space-*` existente (p. ej. `gap: 1.5rem` en `.inventory-header`) | `globals.css:230` y +124 |
| 26a | **Nada muestra foco de teclado** en `input.absolute` (auditoría y login, 1440) | `audit`, `login` |
| 40 | Borde de campo < 3:1 contra su entorno (auditoría, dispositivos; 3 casos) | rutas `audit`, `dispositivos` |
| 48 | Color literal `rgb(0 0 0 / 40%)` fuera de tokens en `.notif-backdrop` | `globals.css:1544` |
| 62 | `[data-state='closed']` oculto por opacidad (contenido invisible con JS desactivado; revisar lifecycle de diálogo) | `globals.css:1793` |
| 67 | `.sort-button` en mayúsculas | `globals.css:875` |
| 73 ×5 | Texto pintado debajo de otro elemento: `span.metric-card__…` en asociar/audit; `label` sobre «AUD-31…» en audit | asociar, audit |
| REFLEX 39b ×5 | Altura de `button.metric-card` fuera de 32–52 px | asociar, audit |
| REFLEX 72 ×5 | Texto pegado al borde de `div.table-shell` (padding insuficiente) | asociar, audit |
| REFLEX 37 | 4 familias/tamaños contados como familias (`montserrat, 0.75rem, …`); falso positivo a validar | `globals.css:153` |
| WARN 40 ×29 | Contraste estático < 4.5:1 en `html, body`, `.metric-card`, `.data-table th`, `.sort-button`, `.form-field__input`, `.notif-control`, `.btn--secondary`… (estático, verificar en contexto; falsos positivos posibles) | `globals.css` |
| WARN 41 ×2 | Texto de botón ≈ relleno en `.sort-button:hover` / `.is-active` | `globals.css:901,912` |
| WARN F19 ×5 | 4 pesos tipográficos en uso (400/500/600/700) | asociar, audit |
| WARN F25 ×3 | Tabla abre con columnas fuera de pantalla a 375 px: auditoría (desde «OTP»), dispositivos (desde «Modelo») | audit, dispositivos |
| WARN F5/F7/F24/F3/F4 | Monedas de icono coloreadas (`.app-alert__icon`, `.inventory-search__icon::after`), píldoras en no-controles, borde+halo en `.app-alert`, sin `text-wrap: balance`, tres recetas de botón primario | `globals.css` |

No se elevaron a defecto las reglas de landing (`hero-fill`, `section-height`, `one-section`, sello Gate 20, etc.) porque describen páginas comerciales, no un panel administrativo.

## 5. Taste Skill (2.5.1)

### 5.1 Consistency (`--quick --widths 1440,390`)

| Ruta | 1440×900 | 390×844 | Total |
|---|---|---|---|
| login (sin sesión) | 21 F / 10 W | 0 F / 1 W | **21 F / 12 W** |
| dashboard | 19 F / 9 W | 5 F / 3 W | **24 F / 14 W** |
| marbetes | 30 F / 11 W | 9 F / 6 W | **39 F / 22 W** |
| dispositivos | 32 F / 13 W | 10 F / 7 W | **42 F / 25 W** |
| asociar | 36 F / 16 W | 8 F / 6 W | **45 F / 25 W** |
| audit | 33 F / 11 W | 11 F / 6 W | **44 F / 22 W** |
| notificaciones | 27 F / 8 W | 11 F / 4 W | **38 F / 15 W** |

Los totales incluyen heurísticas estructurales de landing (`hero-fill`, `card-visual`, `cta`, `section-tile`, `container-edges`, `empty-area` — p. ej. 73 % de la sección vacía en dashboard a 1440, coherente con F8). Hallazgos aplicables a la app:

- **focus/teclado:** `focus-ring` ×3 por utilidades `outline-none` y `focus-visible` FAIL en `input#username`, `input#unassigned-search`, `button#inventory-page-size`, `input#filter-search`, `select#filter-entity-type`, `select#filter-action`, `input#filter-actor`, `select#filter-status`, `input.inventory-search__input` («Buscar marbete»/«Buscar dispositivo»), `select#notif-status`, `select#notif-type`, búsqueda de notificaciones. Hallmark 26a confirma que en `input.absolute` (auditoría y login) no hay indicador de foco visible: hay que revisar el foco real de esos campos, no solo la utilidad CSS.
- **field-label:** cajas OTP del login (5 de 6 marcadas, aunque tienen `aria-label` contextual), búsqueda de inventario en marbetes/dispositivos/notificaciones, `select#filter-status`, `select#filter-entity-type`, `select#filter-action`, y todos los checkboxes de `/asociar`.
- **text-contrast FAIL:** pestaña «Solicitudes (1)» en dispositivos.
- **collide FAIL ×4:** títulos de notificaciones en móvil (`Diplomado de Derechos Humanos`, «Sesión Derecho Fiscal y Tributación», etc.) — confirma F4.
- **cut-text WARN:** `metric-card__label` «Marbetes en inventario» truncado en `/asociar` — confirma F3.
- **overlap-text:** contador «(10)»/«(101)» junto a la búsqueda, paginación sticky sobre filas, chips de estado en notificaciones, etiqueta sobre valor en la tarjeta de asignación.
- **button-contrast WARN:** botones deshabilitados «Validar código», «Asignar marbetes», «Asignar marbete».
- **tap-size WARN:** «Salir» y hamburguesa en topbar (y a 320 px en dashboard/audit/notificaciones); `input#otp-1` a 320 px en login.
- **row-lines FAIL:** toolbar de notificaciones y cabecera de tabla (pistas de líneas en lugar de separación).

### 5.2 Performance (`perf.mjs`)

| Ruta | FCP | LCP | CLS | JS parseado | FAIL/WARN |
|---|---:|---:|---:|---|---|
| login | 84 ms | 460 ms | 0.000 | 638.2 KiB (8 arch.) | 0 F / 2 W |
| dashboard | 108 ms | 108 ms | 0.000 | 815.8 KiB (13) | 0 F / 2 W |
| marbetes | 176 ms | 176 ms | 0.000 | 832.1 KiB (13) | **1 F** / 2 W |
| dispositivos | 168 ms | 168 ms | 0.000 | 839.7 KiB (13) | **1 F** / 2 W |
| asociar | 112 ms | 112 ms | 0.000 | 844.5 KiB (14) | 0 F / 2 W |
| audit | 152 ms | 152 ms | 0.000 | 825.2 KiB (13) | 0 F / 2 W |
| notificaciones | 176 ms | 176 ms | 0.000 | 753.7 KiB (12) | 0 F / 2 W |

Los 2 FAIL son `broken requests` por prefetch `?_rsc=…` abortados (artefacto de Next/harness); el resto de filas PASS (sin imágenes sin lazy, sin WebGL, sin long tasks problemáticas: 1–4 tareas de 86–126 ms, blocking time 30–86 ms). El WARN constante es el tamaño de JS parseado (638–844 KiB, 823–852 KiB gzip reportado).

## 6. Lista priorizada consolidada (para el siguiente ciclo de corrección)

**P1 — corregir primero**

1. **Tema oscuro incompleto (login y tokens):** `--color-text-primary`, `--color-text-muted`, colores de botón primario/deshabilitado no se reasignan en `html[data-theme='dark']` (`globals.css:65,118-133`); el `h1` de login (`login/page.tsx:40`) desaparece sobre la tarjeta oscura. Reasignar tokens semánticos y medir contraste de título, subtítulo y botón en oscuro.
2. **Notificaciones en móvil:** microtexto funcional de 10.5–11 px (141 instancias del detector) y tarjetas de 2 columnas con títulos cortados y fechas partidas (`collide` ×4 en Taste). Recomponer tarjetas (1 columna o jerarquía título/horas con grupos sin salto de línea) y subir tamaño de texto.
3. **Objetivos táctiles pequeños:** checkboxes de asignación 16×16 px (`/asociar`); `Salir`/hamburguesa por debajo del umbral táctil (WARN tap-size de Taste).
4. **Contraste de etiqueta de navegación activa** (#8f6e18 sobre #f7f3e9 = 4.3:1) y **pestaña «Solicitudes (1)»** en dispositivos (Taste `text-contrast` FAIL).

**P2 — calidad operativa**

5. **Accesibilidad de campos:** nombres accesibles para usuario del login y filtros de auditoría (`unnamedInteractive`), búsquedas de inventario/notificaciones (`field-label`), selects de filtros y checkboxes; foco visible real en `input.absolute` (Hallmark 26a) y en búsquedas/selects (Taste `focus-visible`); borde de campo < 3:1 en audit/dispositivos (Hallmark 40).
6. **Solapamientos y recortes de texto:** etiqueta/valor de tarjeta métrica, etiqueta sobre fila AUD en auditoría (Hallmark 73 ×5), búsqueda vs contador y paginación sticky (Taste overlap-text), rótulo «Marbetes en inventario» truncado (`cut-text`), texto pegado al borde de tablas (Hallmark 72).
7. **Acciones de fila de Marbetes** apiladas en dos líneas (Revelar/Baja en ~44 px): acciones o menú compacto con etiquetas legibles.
8. **Tablas a 375 px:** columnas que quedan fuera de pantalla (auditoría desde «OTP», dispositivos desde «Modelo»); valorar scroll con pista o columna fija/primera columna.
9. **Copy de Inicio:** quitar «actividad reciente» o renderizar la sección prometida.
10. **Arreglar la suite Playwright `lookfeel`:** actualizar los 5 sitios que usan «Digit 1 of 6»/`.fill()` sobre el wrapper OTP para recuperar la verificación automatizada (hoy 51/72 fallan por deriva, no por producto).

**P3 — pulido**

11. Placeholders de fecha nativos en `mm/dd/yyyy` en UI es-MX: pista de formato o control con formato local.
12. Deriva de tokens en CSS: 9+124 espaciados crudos (Hallmark 24a), color literal `rgb(0 0 0 / 40%)` (`globals.css:1544`), `[data-state='closed']` con opacidad (`:1793`), `.sort-button` en mayúsculas (`:875`), 4 pesos tipográficos, píldoras en no-controles, monedas de icono.
13. Peso de JS parseado 638–844 KiB y `prefers-reduced-motion`/detalles de interacción no verificados manualmente.

## 7. Lo que no se pudo verificar

- Flujos de escritura (crear/editar/revocar/asignar/carga masiva): no se ejecutaron contra producción por ser mutantes; las suites que los cubren dependen de la semilla y el OTP de servicio (`E2E_OTP_*`) y, además, hoy están bloqueadas por la deriva de selectores descrita.
- Revisión manual con teclado real, lector de pantalla, zoom de texto, gestos táctiles y dispositivo físico: el detector y Playwright no los acreditan.
- Los códigos de salida de Taste `consistency` son 1 en todas las rutas (por hallazgos FAIL), y `perf` es 1 en dispositivos y marbetes por los 2 `broken requests` de prefetch; el archivo JSON de cada corrida se conserva.
- Los escaneos de Impeccable de `/notificaciones` a 390×844 salieron con código 2 aun con JSON válido (hallazgos presentes). Se reporta el contenido, no se interpreta como fallo operativo.
- El subagente que ejecutó Taste/Hallmark no pudo usar navegador en la primera pasada; los resultados de Taste de este informe son de la segunda pasada con `CHROME_PATH` configurado, y los de Hallmark render de la pasada con `HALLMARK_PUPPETEER`.
- Las heurísticas de landing (Taste y Hallmark) se midieron pero no se elevan a defectos del panel administrativo.

## 8. Rutas de evidencia

- `.review/2026-12-28/evidence/report.json` — métricas DOM e interacciones Playwright (9 rutas/viewports + 12 pasos).
- `.review/2026-12-28/evidence/*.png` — capturas 1440×900 y 390×844 (login claro/oscuro, dashboard, marbetes, dispositivos, asociar, audit, notificaciones).
- `.review/2026-12-28/evidence/impeccable-critique-A.md` — crítica Impeccable (Assessment A).
- `.review/2026-12-28/evidence/impeccable-audit.md` — auditoría técnica Impeccable (Assessment B).
- `.review/2026-12-28/evidence/impeccable-detect-*.json` — JSON del detector por ruta y viewport.
- `.review/2026-12-28/evidence/hallmark-sloplint-render.log` y `.hallmark/` — Hallmark con render.
- `.review/2026-12-28/evidence/taste/consistency-*.log` y `perf-*.log` — Taste por ruta.
- `.review/2026-12-28/lookfeel-live.log` — corrida de la suite Playwright existente.

_No se modificó código de la aplicación durante esta revisión._

## 9. Correcciones aplicadas y re-auditoría Playwright (2026-12-28)

Autorizadas por el usuario («Si, por favor procede» / «Vuelve a auditarlo y usa playwright, para asegurar correcta visibilidad»). Documento de seguimiento: `odd/tasks/ui-review-fixes.md`.

### 9.1 Verificación de falsos positivos antes de corregir

- `ariaSnapshot` de Playwright contra producción demostró que **los campos sí tienen nombre accesible** (F6 retirado): `textbox "Usuario"`, cajas OTP `"Código de acceso de 6 caracteres, carácter N de 6"`, `searchbox "Búsqueda libre"`, `combobox "Tipo de entidad"`, `combobox "Acción"`, `textbox "Actor ID"`, `textbox "Desde"`, `textbox "Hasta"`.
- La pestaña «Solicitudes (1)» de dispositivos mide `rgb(89,89,89)` sobre blanco = **7:1** (el FAIL `text-contrast` de Taste era falso positivo; no se tocó).
- En cambio, sí era real un defecto de foco: la lista final de supresión (`outline: none !important` para `.floating-label-shell input:focus-visible`, `.inventory-search__input:focus-visible`, `.custom-select__trigger:focus-visible`, cajas OTP) dejaba a esos controles **sin outline propio**.

### 9.2 Cambios aplicados

| Hallazgo | Cambio | Archivos |
|---|---|---|
| F1 tema oscuro | Bloque `html[data-theme='dark']` completo: `--color-text-primary` (#f5f5f5), `--color-text-muted`, `--color-text-muted-bold/-strong`, bordes de control (#8f8f8f), `--color-secondary-600` claro (#8fd3a8), alertas y éxito oscuros, `--color-primary-active`; regla oscura para la tarjeta activa. `.btn--primary` pasa a `--color-primary-700` (4.76:1 con texto blanco; antes 3.41:1). | `apps/web/app/globals.css` |
| F2 checkboxes 16px | Checkboxes de tabla/asignación a 24×24 px (WCAG 2.5.8). | `apps/web/app/globals.css` |
| F3 rótulo truncado | `.assignment-inventory-card` con áreas `label label / value meta / value bar`: «Marbetes en inventario» ocupa todo el ancho y no se corta. | `apps/web/app/globals.css` |
| F4 notificaciones móvil | Texto funcional a 12 px, títulos a 14 px, estado 11 px, fechas sin salto de línea, tarjetas en 1 columna ≤48rem, botón de detalle 44 px, padding mayor. | `apps/web/app/globals.css` |
| F5 acciones Marbetes | `.admin-action--reveal/danger` en fila (icono + etiqueta en una línea, 80×36 px). | `apps/web/app/globals.css` |
| Foco visible | Eliminada la lista de supresión de outline; el `*:focus-visible` global (2 px `--color-focus-ring`, offset 2 px) aplica a inputs flotantes, búsquedas, selects nativos y OTP. | `apps/web/app/globals.css` |
| Hallmark 40 | Bordes de `.custom-select__trigger` y `.form-field__input` a `--color-control-border` (#767676, 4.5:1 sobre blanco). | `apps/web/app/globals.css` |
| F8 copy Inicio | Subtítulo: «Resumen general del inventario.» (sin prometer actividad inexistente). | `apps/web/app/(authed)/dashboard/_components/dashboard-page-client.tsx` |
| F9 búsqueda aviso | `aria-label` del buscador de notificaciones: «Buscar aviso» (y test unitario actualizado). | `notificaciones-page-client.tsx`, `test/unit/notificaciones-page-client.test.tsx` |
| S3 tap targets topbar | Hamburguesa 44×44, botón «Salir» 57×44, cajas OTP 40×40 a 320 px. | `mobile-nav.tsx`, `logout-button.tsx`, `globals.css` |
| S4 nav activa | Nueva utilidad `text-primary-active` (7.04:1 en claro; #e9c15c en oscuro). | `globals.css`, `sidebar.tsx`, `test/unit/sidebar.test.tsx` |
| S8 tablas 375px | Primera columna (identidad) sticky en `≤47.99rem` para tablas que no son tarjetas de notificaciones. | `apps/web/app/globals.css` |
| S10 suite E2E | Los 5 sitios que usaban `getByRole('textbox', { name: 'Digit 1 of 6' })` o `.fill()` sobre el grupo pasan a `getByTestId('login-otp').locator('input').first()` (login.ts, 12-maquette-parity, 14-bulk-upload, 10-auth-otp, y tecleo en 01-auth-and-roles/05-interaction-flows). | `apps/web/e2e/lookfeel/**` |

### 9.3 Verificación ejecutada

- **Typecheck** `apps/web`: exit 0.
- **Unit tests** `apps/web` (jest): **45 suites / 280 pruebas passed**, exit 0.
- **Build** `next build`: exit 0 (postbuild standalone assets OK).
- **Playwright `--list`**: 72 tests en 14 archivos (specs parsean tras el cambio de selectores).
- **Re-auditoría Playwright sobre el build local de producción** (`http://127.0.0.1:3004`, puente `/api` → API de producción 4100, sesión admin real con OTP; `audit-after.mjs`, capturas en `.review/2026-12-28/after/`):

| Comprobación | Antes | Después (medido) |
|---|---|---|
| Login oscuro: título sobre tarjeta | `rgb(41,41,41)` sobre `rgb(26,26,26)`, casi invisible | `rgb(245,245,245)` sobre `rgb(38,38,38)` = **13.88:1** |
| Login oscuro: subtítulo | `rgb(41,41,41)` | `rgb(184,184,184)` sobre `rgb(38,38,38)` = **7.63:1** |
| Login oscuro: botón deshabilitado | blanco con texto gris | `rgb(47,47,47)` con texto `rgb(163,163,163)` |
| Nav activa en claro | `rgb(143,110,24)` sobre tinte ≈ 4.3:1 | `rgb(111,85,16)` sobre blanco = **7.04:1** |
| Foco teclado en `#filter-actor` (auditoría) | `outline: none` heredado de la supresión | `outline: solid 2px rgb(0,95,204)` visible |
| Borde del select de estado (dispositivos) | `rgb(217,223,217)` = 1.35:1 | `rgb(118,118,118)` = 4.5:1 |
| Checkbox de asignación | 16×16 | **24×24** (móvil y escritorio) |
| Tap targets topbar (390px) | 36×36 aprox. | hamburguesa **44×44**, «Salir» **57×44** |
| Cajas OTP (320 y general) | 44×44 (34×34 a 320) | **44×44**; 40×40 a 320 |
| «Marbetes en inventario» (`/asociar`) | 74 px de ancho, 2 líneas con corte | **225 px**, 1 línea, `clipped: false` |
| Botones Revelar/Baja (Marbetes) | columna, 2 líneas, 53×39 | **fila, 1 línea, 80×36** |
| Notificaciones 390px | 2 columnas, celdas 10.5 px, títulos 13 px, detalle 32 px | **1 columna**, celdas **12 px**, títulos **14 px**, estado 11 px, detalle **44 px** |
| Tabla a 375px (auditoría) | columnas fuera de pantalla sin ancla | primera columna `position: sticky` |
| Subtítulo Inicio | «…y la actividad reciente.» | «Resumen general del inventario.» |
| Errores de consola / overflow documento | 0 / ninguno | **0 / ninguno** en 14 capturas (login claro/oscuro ×2 viewports, 6 rutas ×2 viewports) |

Capturas revisadas visualmente: `after/login-desktop-dark.png` (título, subtítulo y botón legibles), `after/notificaciones-mobile.png` (tarjetas de una columna, fechas en una línea, títulos completos), `after/marbetes-desktop.png` (Revelar/Baja en una línea), `after/asociar-desktop.png` (rótulo completo y casillas de 24 px), `after/audit-focus-desktop.png` (anillo azul visible), `after/audit-375.png`, `after/dispositivos-desktop.png` (borde de select visible).

### 9.4 Pendiente (fuera del alcance P1/P2 autorizado)

- P3: placeholders nativos `mm/dd/yyyy` (F7), deriva de tokens de espaciado (Hallmark 24a), `rgb(0 0 0 / 40%)` (`globals.css:1544`), `[data-state='closed']` con opacidad, `.sort-button` en mayúsculas, 4 pesos tipográficos, tamaño de JS parseado (638–844 KiB) y `prefers-reduced-motion` detallado.
- La verificación de los flujos de escritura y de la suite `lookfeel` completa contra producción no se ejecutó en este ciclo (los selectores quedaron corregidos y verificados en listing/typecheck y en el login Playwright local).
- No se desplegó a k3s ni se hizo push: los commits quedan en la rama de trabajo local.
