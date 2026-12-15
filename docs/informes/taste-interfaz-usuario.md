# Re-auditoría Taste — quorum-backoffice

## Verificación autenticada y ronda 3 (2026-12-15)

Esta sección incorpora la evidencia autenticada más reciente; las limitaciones de sesión del historial posterior describen la ronda previa y quedan superadas para las rutas indicadas aquí. Commit pre-ajuste auditado: `9a54548` (`origin/main`). Se usó sesión real con admin de prueba `ui_audit_admin` (BD local; login usuario+OTP con `scripts/get-admin-otp.sh`) expuesta por proxy local de auditoría `http://127.0.0.1:3112 → 3002`, cookies `sid` y `__Host-sid`, sobre build de producción (`next start`, API 3100). Sin cambios de código para auditar ni cambios de autenticación. La ruta login con cookie válida redirige al dashboard: para revisar el formulario se usó sin sesión `http://127.0.0.1:3004/backoffice/login`.

### Consistency pre-ajuste por ruta (9a54548)

El proxy 3112 cubrió login/dashboard/marbetes/dispositivos; asociar y audit se ejecutaron con `--quick`. El login con cookie redirigió al dashboard, por lo que el login real se midió post-ajuste sin sesión.

| Ruta | FAIL | WARN |
|---|---:|---:|
| login* | 63 | 27 |
| dashboard | 63 | 27 |
| marbetes | 81 | 36 |
| dispositivos | 112 | 38 |
| asociar | 78 | 26 |
| audit | 77 | 37 |

Hallazgos relevantes: `text-contrast` en marbetes/dispositivos (`#ab8620` sobre blanco, 3,41:1 en botón primario/paginación activa y blanco sobre `#ab8620`, 3,41:1); `field-label` en búsqueda sin label visible y select con label oculto; `overlap-text` entre búsqueda y contador «(10)» y paginación sticky sobre filas (heurística). `focus-ring` detectado por utilidades compiladas `focus:outline-none`/`focus-visible:outline-none`, aunque la regla global CSS `*:focus-visible` con `!important` sí dibuja outline de 2px `var(--color-focus-ring)`. Otros FAIL de estructura/landing (`hero-fill`, `section-height`, `one-section`, `container-edges`, `card-visual`, `cta`, etc.) no son fallos funcionales confirmados para una app operativa. Tema claro y shell móvil con hamburguesa ya funcionaban. Shoot pre-ajuste capturó 1440 y 390 de las seis rutas; se inspeccionaron dashboard y marbetes (tabla con scroll horizontal y acciones Revelar/Baja).

### Antes/después ronda 3

| Evidencia | Antes (9a54548) | Después (rama `feat/interfaz-usuario-r3`, build `lL_PRFmtqTm2Kk7MWGl8Q`) |
|---|---|---|
| Consistency | Conteos por ruta en tabla anterior. | `--quick`: login sin sesión (3004) **19 FAIL/14 WARN**; dashboard autenticado (3114) **39 FAIL/23 WARN**; dispositivos autenticado **71 FAIL/38 WARN**. En dispositivos no quedan `text-contrast`, `focus-visible` ni `overlap-text`; permanecen `focus-ring` x2 por utilidades outline-none y reglas estructurales/landing. |
| Gate | Dashboard autenticado: **GATE: FAIL 23 (round 1 of 3)**. | Dashboard autenticado: **GATE: FAIL 21 (round 1 of 3)**. |
| Cambios verificados | Botón primario, disabled, borde de campo, foco, tema y responsividad presentaban los problemas consignados arriba. | Foco instantáneo con `outline` (sin transición de `box-shadow`); contraste de primario/disabled y borde de campo corregidos; tokens de color/sombra y bloque dark reconocible; pills sin recorte; tabs sin corte de etiqueta; mayúsculas retiradas; añadido `prefers-reduced-motion`; login y su contraste/foco verificados sin sesión. |
| Pruebas de implementación | — | Typecheck OK; tests: 274 web + 466 API (1 skipped) OK; build OK; lint conserva 12 errores preexistentes ajenos, sin errores nuevos. |

Las reglas de landing siguen afectando el total de FAIL; el descenso del Gate no implica que todos los FAIL residuales sean problemas aplicables a una interfaz administrativa.

### Límites de la evidencia

Perf pre-ajuste dio 1 FAIL/2 WARN en cada ruta: FAIL de `broken requests` por 4/3/8/4 requests `?_rsc=` de prefetch de `next/link`, artefacto del harness/proxy; JS parseado quedó como WARN (813–842 KiB en 12–13 archivos, 251–259K gz), ya no como el FAIL de 4,6 MiB de ronda 2. El layout check `assets/layout/check.mjs` terminó con exit 1 en dashboard y dispositivos: `TypeError: r.sections is not iterable` (limitación conocida en pantallas de app). Login con cookie redirige al dashboard; su medición de formulario se hizo sin sesión. Reglas como `hero-fill`, `section-height`, `one-section`, `container-edges` y otras heurísticas de landing no aplican literalmente a pantallas operativas. Estos límites se reportan, no se interpretan como defectos confirmados de producto.

- **Proyecto:** quorum-backoffice; worktree `.worktrees/interfaz_usuario` (informes y skills).
- **Commit auditado:** `c7f3301`.
- **Fecha:** 2026-12-14.
- **Skill:** design-taste-frontend / tasteskill 2.5.1.
- **Alcance:** revisión de `/backoffice/login` servida en `127.0.0.1:3002`; sin sesión. Checker acotado al código de interfaz bajo `apps/web/app`. Las reglas de landing comercial se interpretan con cautela en una pantalla operativa.

## Re-auditoría tras los ajustes

### Consistency

Comando funcional (URL posicional que requiere el script): `node .worktrees/interfaz_usuario/.agents/skills/design-taste-frontend/scripts/consistency.mjs http://127.0.0.1:3002/backoffice/login --profile .taste-skill/chrome-consistency`.

**39 FAIL, 11 WARN** totales. Desglose: 1440×900 19 FAIL/9 WARN; 1024×768 0/0; 820×1180 0/0; 768×1024 10/0; 390×844 9/1. En 320px: 1 FAIL (`off-viewport`) y aviso de tap target de 40px. Hallazgos repetidos: estructura/ritmo de landing que no aplica literalmente al login, falta de fact checker, cinco inputs segmentados sin label visible reconocido, foco sin ring, y desbordamiento del OTP a 320px. Sí son relevantes el tamaño táctil y los campos/foco a verificar.

La primera invocación con sintaxis sugerida `consistency.mjs --url URL` falló literalmente `No such file: /planQuorum/dev/quorum-backoffice/--url`; el script documenta URL posicional. Se repitió con sintaxis válida y se reporta ese resultado.

### Shoot y captura

`node .worktrees/interfaz_usuario/.agents/skills/design-taste-frontend/scripts/shoot.mjs --url http://127.0.0.1:3002/backoffice/login --w 1440 --out .taste-skill/shots/login-1440.png` → `saved .taste-skill/shots/login-1440.png (1440x900, 1 screens)`. Se inspeccionó la imagen: tarjeta centrada, bastante espacio vacío, icono dorado y botón pálido/deshabilitado. Es consistente con acceso interno; no permite juzgar páginas con sesión.

### Performance

`node .worktrees/interfaz_usuario/.agents/skills/design-taste-frontend/scripts/perf.mjs http://127.0.0.1:3002/backoffice/login` → **2 FAIL, 0 WARN**, uno por ancho 1440 y otro por 390: JS parseado 4692.5 KiB (15 archivos, 946.8K gz). Resto de filas PASS; transferencia 977.5 KiB, 18 solicitudes, CSS 18.1 KiB, blocking 162–163ms, LCP 168–176ms, CLS 0.

### Gate

`gate.mjs --start http://127.0.0.1:3002/backoffice/login` inició build de tres rondas. Luego `node /planQuorum/dev/quorum-backoffice/.worktrees/interfaz_usuario/.agents/skills/design-taste-frontend/scripts/gate.mjs` produjo literalmente **`GATE: FAIL 19 (round 1 of 3)`**. 19 FAIL abiertos: copy-fact; cinco field-label; dos focus-ring; hero-screen, section-height, one-section; seis container-edges; off-viewport a 320 y container sin `.wrap`. Hay 8 WARN, entre ellos copy-headline, copy-buttons, effects-fit, font-load, skip-link. La mayoría de fallos de sección/.wrap son reglas de web editorial aplicadas a login y deben registrarse como limitación de pertinencia, no justificar reconstruir la autenticación como landing.

### copy-lint y layout

Copy-lint no acepta URL según la documentación de Taste. Se intentó en la revisión previa contra URL y falló literalmente `copy-lint: cannot read http://127.0.0.1:3002/backoffice/login: ENOENT: no such file or directory, open 'http://127.0.0.1:3002/backoffice/login'`; no se obtuvo conteo. El gate sí evaluó copy desde navegador. No hay export HTML renderizado estático separado disponible para pasar al linter.

El layout checker de la primera revisión no fue parte de la lista de comandos requeridos en esta re-auditoría; el informe anterior documentaba error `TypeError: r.sections is not iterable`. Ese resultado previo no constituye prueba nueva ni válida de layout.

## Hallazgos anteriores: estado

El reporte anterior registraba `GATE: FAIL 20 (round 1 of 3)`, consistency 55 checks con 17 FAIL, perf 2 FAIL y shoot de login. Ahora gate baja a **19 FAIL**, pero persisten los principales problemas funcionales observados en login. **1 de los 3 hallazgos recurrentes con soporte de comparación directa queda resuelto** (la visual/consistencia general de responsive a 1024/820, que ahora no arroja FAIL); foco, campos OTP y rendimiento siguen. Los conteos no son directamente comparables al total anterior: las ejecuciones/páginas y versiones de checkers difieren.

- **Sigue — accesibilidad OTP:** cinco `field-label` en inputs segmentados y dos fallos focus-ring (consistency/gate). Informe previo ya señalaba los labels OTP y el foco del primer Tab.
- **Sigue — rendimiento:** perf sigue en 2 FAIL; JS parseado pasa de 4690.9 KiB a 4692.5 KiB en esta medición.
- **Sigue — estructura/hecho/copy de login:** `copy-fact`, `hero-screen`, `one-section`, `container-edges`, etc.; en su mayoría heurísticas de página promocional no aplicables sin adaptación a formulario de acceso.
- **Sigue — tap-size:** WARN en input username: 308×40px a 390; en 320 es 238×40px.
- **Diferencia de checker/configuración:** la ejecución anterior reportó 17 FAIL/55 y la actual 11 FAIL/39 en consistency; actualizó metadatos/inputs observados y los anchos ahora no fallan en 1024 ni 820. No asumir que el descenso total equivale a una lista de defectos funcionales resueltos.

## Nueva pantalla de solicitudes y tabs

`apps/web/app/(authed)/dispositivos/_components/device-requests-page-client.tsx:38-44` presenta encabezado y copy de solicitudes; `:53-56` filtra estado y `:69-158` muestra tabla, acciones y paginación. El checker Hallmark marca copy con en dash en `:161`. `apps/web/app/(authed)/dispositivos/page.tsx:31-65` carga la pestaña y protege roles/datos. `apps/web/app/(authed)/dispositivos/_components/dispositivos-tabs.tsx:20-31` usa `next/link` y roles tab; por línea 7-10 explica el uso para conservar `basePath`. Es conveniente verificar con teclado el modelo `tablist` y la selección activa cuando se disponga de sesión; no es hallazgo confirmado por consistency del login.

## Lo que no se pudo verificar

Sin autenticación no se inspeccionaron dashboard, inventario de dispositivos, solicitudes, marbetes, asociación, auditoría, diálogos ni estados reales de API. No se intentó iniciar sesión ni buscar credenciales. No se probó OTP correcto/incorrecto, accesibilidad completa de tabs ni estados cargando/error/success protegidos. Se capturó solo 1440×900; los otros tamaños proceden de consistency, no de inspección individual de screenshots. No se pudo generar conteo de copy-lint sobre URL/render.

## Recomendaciones priorizadas para la segunda ronda

1. **Alta — reducir JS de login:** investigar chunking/imports y carga innecesaria; `apps/web/app/login/page.tsx:1-49` y dependencias de la ruta. Confirmar perf en 1440 y 390.
2. **Alta — accesibilidad OTP y foco:** dar nombre visible adecuado al grupo/celdas, ring visible por teclado, y recorrido coherente; `apps/web/app/login/login-form-otp.tsx:57-125`, `apps/web/app/globals.css` (reglas globales detectadas por gate).
3. **Alta — OTP responsive:** hacer que las seis celdas se ajusten dentro de 320px y aumentar altura táctil del username de 40 a al menos 44px; `apps/web/app/login/login-form-otp.tsx:90-115` y estilos OTP/globales en `apps/web/app/globals.css`.
4. **Media — claridad visual de login:** revisar contraste del borde/copy y estado deshabilitado del botón según los FAIL Hallmark, manteniendo el tema claro de quorum-backoffice; `apps/web/app/login/page.tsx:33-49`, `apps/web/app/globals.css:91-92`.
5. **Media — validar tabs de solicitudes:** revisar navegación, teclado y selección en sesión de prueba autorizada; `apps/web/app/(authed)/dispositivos/_components/dispositivos-tabs.tsx:20-31` y `apps/web/app/(authed)/dispositivos/_components/device-requests-page-client.tsx:38-56`.

La guía de checker Taste está orientada a páginas públicas: no convertir `hero-screen`, `.wrap` o `moment-none` en cambios de producto para login sin criterio de pertinencia. Reutilizar shadcn/ui existente y mantener tema claro para backoffice.
