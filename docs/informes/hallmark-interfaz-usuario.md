# Re-auditoría Hallmark — quorum-backoffice

## Verificación autenticada y ronda 3 (2026-12-15)

Esta sección registra la evidencia más reciente y prevalece sobre las limitaciones de autenticación descritas en el historial de la ronda anterior. Commit pre-ajuste auditado: `9a54548` (`origin/main`). La auditoría pre-ajuste se hizo sin cambios de código sobre build de producción (`next start`, API 3100) en 3002, mediante proxy local `http://127.0.0.1:3112 → 3002`, sesión real con usuario admin de prueba `ui_audit_admin` (BD local; usuario+OTP obtenido con `scripts/get-admin-otp.sh`) y cookies `sid` y `__Host-sid`. No se modificó código ni autenticación para auditar. Como `/backoffice/login` redirige al dashboard con cookie válida, el login real se midió sin sesión en `http://127.0.0.1:3004/backoffice/login`.

### Antes/después

| Medición | Alcance y resultado |
|---|---|
| Hallmark pre-ajuste | `node .worktrees/interfaz_usuario/.agents/skills/hallmark/scripts/sloplint.mjs apps/web/app --genre modern-minimal --render --before --url http://127.0.0.1:3112/backoffice/dashboard --url http://127.0.0.1:3112/backoffice/marbetes --url http://127.0.0.1:3112/backoffice/dispositivos --url http://127.0.0.1:3112/backoffice/asociar --url http://127.0.0.1:3112/backoffice/audit --url http://127.0.0.1:3112/backoffice/login --scope app` → **99 FAIL, 12 REFLEX, 21 WARN**, 40 archivos y 6 URLs (6 capturas). |
| Hallmark post-ajuste estático | **12 FAIL, 11 REFLEX, 36 WARN**. |
| Hallmark post-ajuste render | Login sin sesión + dashboard autenticado: **11 FAIL, 2 REFLEX, 36 WARN**, 40 archivos y 2 URLs. |

### Hallazgos y estado

Antes del ajuste: Gate 15 x9 transiciones `box-shadow` con `:focus-visible` (`.metric-card`, `.inventory-search__input`, `.form-field__input`, `.row-action`, `.admin-action`, `.custom-select__trigger`, `.btn` x2, `.bulk-upload__dropzone`); Gate 39a x2 foco por borde; Gate 40 x6 contraste (botón deshabilitado «Asignar marbetes» 1,76:1; «Cargar marbetes» blanco sobre `#ab8620`, 3,41:1; borde de búsqueda 1,35:1 en 3 rutas); Gate 48 x62 colores literales (12 en `.dark`, ~50 sombras/alphas); Gate 24a x9 + ~105 espaciados raw; Gate 62 x1 `data-state=closed` oculto por opacity; Gate 67 x3 mayúsculas; Gate 27 sin bloque `prefers-reduced-motion`; Gate 49a x2 etiquetas de tabs cortadas a 320px («Sin asignar (988)», «Asignados (10)»); Gate 73 x4 solapamiento de paginación/dropdowns (heurística). Gate 19 (rayas) ya no aparecía.

Los ajustes post-ronda resolvieron los problemas observables de contraste, foco, recorte de pill y etiquetas, mayúsculas y movimiento reducido; el dashboard a 1440 muestra completa «186 disp. sin marca». Login también quedó verificado visualmente sin sesión. Los FAIL residuales son Gate 20 sello Hallmark x1 (no aplicable), Gate 24a espaciado raw (9 líneas + ~105 casos), Gate 62 x1 y Gate 67 x1; no deben confundirse los cambios de conteo estático/render con regresiones visuales confirmadas.

| Ajuste ronda 3 | Evidencia post-ajuste |
|---|---|
| Foco instantáneo con `outline`/`focus-ring`, sin transición de sombra ni cambio de borde | Eliminadas las transiciones de `box-shadow`; foco global `*:focus-visible` usa `outline`. |
| Contraste de controles | `--color-primary-700` (`#6f5510`, 4,76:1 con blanco), colores específicos disabled sin opacity y `--color-control-border` (`#767676`). |
| Tokens y tema | ~24 tokens adicionales de color/sombra; ~50 literales reemplazados; `.dark` reconocible mediante `html[data-theme='dark']` y `data-theme` en ThemeProvider/bootstrap; `::selection` y `scrollbar-color` tematizados. Texto pequeño `text-primary-500` pasa a `primary-700`. |
| Adaptación responsive y tipografía | Pills con `flex-wrap`; tabs `white-space: nowrap` y scroll horizontal móvil; mayúsculas retiradas de topbar, `td::before` y header de revisión; añadido `prefers-reduced-motion`. |
| Verificación visual | Capturas post-ajuste inspeccionadas: dashboard 1440 (pill completa) y login 1440 (tema light, tarjeta centrada, OTP 6 celdas, botón disabled legible). |

### Cobertura y límites de evidencia

Los conteos pre-ajuste por ruta fueron conjuntos para las seis URLs, no desglose individual: no se dispone aquí de conteo Hallmark separado por ruta. Se inspeccionaron capturas de dashboard y marbetes a 1440/390 y login a 1440; post-ajuste dashboard y login a 1440. Login con cookie redirige al dashboard, por lo que el formulario se evaluó sin sesión. Los `?_rsc=` de prefetch son limitación del harness/proxy (detallados en informe Taste); el check de layout `assets/layout/check.mjs` falla en pantallas de app con `TypeError: r.sections is not iterable`; reglas de landing/editorial y sello Gate 20 no describen directamente esta app operativa. Estos límites no invalidan la sesión autenticada ni las capturas señaladas.

- **Proyecto:** quorum-backoffice
- **Commit auditado:** `c7f3301`
- **Fecha:** 2026-12-14
- **Skill:** Hallmark 2.0.0
- **Alcance:** `apps/web/app`, `--scope app`; render servido en `/backoffice/login`. No se autenticó. Objetivo limitado a `apps/web/app` para excluir artefactos de Playwright ajenos a la interfaz.

## Re-auditoría tras los ajustes

**92 FAIL, 1 REFLEX, 14 WARN**, distribuidos en 40 archivos y una URL. El checker registró 2 links, 13 fields, 120 handlers, 166 test hooks y 1 página renderizada. Render ejecutó cinco capturas: 1280×800, 1440×900, 1920×1080 y página completa a 1440 y 375.

Comando: `node .worktrees/interfaz_usuario/.agents/skills/hallmark/scripts/sloplint.mjs apps/web/app --genre modern-minimal --render --before --url http://127.0.0.1:3002/backoffice/login --scope app` (ejecutado desde `/planQuorum/dev/quorum-backoffice`). Resultado literal: `sloplint: 92 FAIL, 1 REFLEX, 14 WARN across 40 file(s) and 1 URL(s), grouped by gate; every line is in .hallmark/before.txt.` El archivo detallado es `.hallmark/before.txt`, registro `.hallmark/before.json` y capturas `.hallmark/before/`.

### Hallazgos anteriores: estado frente al informe de `c1ba326`

De los diez grupos de problemas Floor destacados en el informe previo, **2 resueltos, 8 siguen**. También continúa el Reflex previo. El conteo total baja de 96 a 92 FAIL, pero persisten varias familias de infracciones.

- **Resuelto — 10a, transición de width:** ya no aparece. Las transiciones width anteriormente señaladas en `globals.css:516` y `:2269` no están entre los hallazgos actuales.
- **Resuelto — 34, overflow horizontal:** `globals.css:137` ahora define `overflow-x: clip` para `html, body`; no reaparece el problema previo por `100vw`.
- **Sigue — 15/26a, foco:** `globals.css:943,1232` transiciona `box-shadow` en estados `:focus-visible`; el checker reporta FAIL 15 x5. El login también conserva problemas de foco renderizados.
- **Sigue y se amplía — 19, copy con guion:** FAIL x2: nuevo `–` en `apps/web/app/(authed)/dispositivos/_components/device-requests-page-client.tsx:161` y `—` en `apps/web/app/(authed)/marbetes/_components/marbetes-table.tsx:251` (antes línea 183).
- **Sigue — 24a, espaciado sin tokens:** FAIL x9, incluye `globals.css:166` y 105 longitudes adicionales resumidas por el checker.
- **Sigue — 39a, foco por borde:** FAIL x2, `globals.css:956` y `:3273`.
- **Sigue — 40, contraste:** FAIL x2 en login (1.76:1 en texto y borde de campo bajo 3:1); WARN x5 en componentes, por ejemplo `globals.css:646` y `:1168`.
- **Sigue — 48, colores fuera de tokens:** FAIL x67, por ejemplo `globals.css:91-92`.
- **Sigue — 62, contenido oculto:** `globals.css:1661` (`data-state=closed`); revisar el ciclo de vida de diálogo con JavaScript.
- **Sigue — 67, etiquetas en mayúsculas/tracking:** FAIL x3, por ejemplo `globals.css:828` y `:1560`.
- **Sigue — REFLEX 37:** el checker vuelve a interpretar tamaños tipográficos como familias en `globals.css:124`; validar el falso positivo antes de alterar la tipografía.
- **WARN previos:** permanecen los grupos F3, F4, F5, F7, F16 y F24; sus contadores actuales figuran en `.hallmark/before.txt`.

### Hallazgos nuevos y observación de interfaz

- `device-requests-page-client.tsx:38-44,53-56`: la nueva pantalla organiza encabezado, filtro, tabla, decisiones y paginación; el guion de copy se marca en línea 161. El contenido autenticado no fue renderizado por el checker sin sesión, por lo que no se atribuye un hallazgo visual R/J a esa pantalla.
- `apps/web/app/(authed)/dispositivos/page.tsx:31-65`: la selección de tab/ruta y los permisos condicionan qué datos se cargan.
- `apps/web/app/(authed)/dispositivos/_components/dispositivos-tabs.tsx:1-32`: tabs reutilizan `next/link` y respetan `basePath`; revisar semántica tablist/tab y selección/teclado en una sesión autorizada. Es un foco de revisión, no un FAIL confirmado por esta ejecución.
- Login sigue mostrando tarjeta centrada, logo/icono dorado y botón deshabilitado pálido. La captura 1440×900 fue revisada; el checker confirma los dos problemas de contraste listados arriba.

## Lo que no se pudo verificar

Sin sesión no se pudo inspeccionar el dashboard ni las pantallas de marbetes, dispositivos/solicitudes, asociación y auditoría, sus datos, diálogos ni interacciones. No se intentó autenticar ni localizar credenciales. Tampoco se verificaron MFA, errores/success de API o navegación de teclado de componentes protegidos. El render representa solo login, no prueba cada breakpoint o estado.

## Recomendaciones priorizadas para la segunda ronda

1. **Alta — accesibilidad de foco:** hacer aparición instantánea del anillo y evitar cambiar borde en foco; `apps/web/app/globals.css:943-956,1232,3273`.
2. **Alta — contraste del login:** corregir par de texto y borde señalados por render; `apps/web/app/login/page.tsx:33-49` y tokens/reglas correspondientes en `apps/web/app/globals.css:91-92`.
3. **Alta — tokens y espaciado:** reducir literales de color fuera de tokens y longitudes de spacing raw; `apps/web/app/globals.css:91-92,166` (ver lista completa del checker para los 67/105 casos).
4. **Media — copy nuevo y heredado:** sustituir rayas tipográficas marcadas por puntuación permitida sin alterar datos; `apps/web/app/(authed)/dispositivos/_components/device-requests-page-client.tsx:161` y `apps/web/app/(authed)/marbetes/_components/marbetes-table.tsx:251`.
5. **Media — solicitudes y navegación:** verificar responsive, tabla/acciones y estado accesible de tabs en contexto autenticado; `apps/web/app/(authed)/dispositivos/_components/device-requests-page-client.tsx:38-44,53-56,89-158` y `apps/web/app/(authed)/dispositivos/_components/dispositivos-tabs.tsx:20-31`.

## Resumen

Hallmark encontró 92 FAIL, 1 REFLEX y 14 WARN (vs. 96/1/14 anteriores); de los diez grupos Floor destacados, dos se resolvieron y ocho siguen. Se agregaron hallazgos en solicitudes de dispositivo y permanecen problemas de foco, contraste, copy, tokens y spacing. Auditoría visual limitada a login; revisar pantallas autenticadas con una sesión de prueba autorizada.
