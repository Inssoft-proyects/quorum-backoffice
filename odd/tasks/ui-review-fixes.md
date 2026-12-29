# UI review fixes (Taste · Hallmark · Impeccable, 2026-12-28)

Correcciones P1 y P2 derivadas de `docs/informes/revision-taste-hallmark-impeccable-2026-12-28.md` más la actualización de selectores de la suite E2E `lookfeel`.

## Specs

- S1: «Tema oscuro incompleto (login y tokens): `--color-text-primary`, `--color-text-muted`, colores de botón primario/deshabilitado no se reasignan en `html[data-theme='dark']` (`globals.css:65,118-133`); el `h1` de login (`login/page.tsx:40`) desaparece sobre la tarjeta oscura. Reasignar tokens semánticos y medir contraste de título, subtítulo y botón en oscuro.»
- S2: «Notificaciones en móvil: microtexto funcional de 10.5–11 px (141 instancias del detector) y tarjetas de 2 columnas con títulos cortados y fechas partidas (`collide` ×4 en Taste). Recomponer tarjetas (1 columna o jerarquía título/horas con grupos sin salto de línea) y subir tamaño de texto.»
- S3: «Objetivos táctiles pequeños: checkboxes de asignación 16×16 px (`/asociar`); `Salir`/hamburguesa por debajo del umbral táctil (WARN tap-size de Taste).»
- S4: «Contraste de etiqueta de navegación activa (#8f6e18 sobre #f7f3e9 = 4.3:1) y pestaña «Solicitudes (1)» en dispositivos (Taste `text-contrast` FAIL).»
- S5: «Accesibilidad de campos: nombres accesibles para usuario del login y filtros de auditoría (`unnamedInteractive`), búsquedas de inventario/notificaciones (`field-label`), selects de filtros y checkboxes; foco visible real en `input.absolute` (Hallmark 26a) y en búsquedas/selects (Taste `focus-visible`); borde de campo < 3:1 en audit/dispositivos (Hallmark 40).»
- S6: «Solapamientos y recortes de texto: etiqueta/valor de tarjeta métrica, etiqueta sobre fila AUD en auditoría (Hallmark 73 ×5), búsqueda vs contador y paginación sticky (Taste overlap-text), rótulo «Marbetes en inventario» truncado (`cut-text`), texto pegado al borde de tablas (Hallmark 72).»
- S7: «Acciones de fila de Marbetes apiladas en dos líneas (Revelar/Baja en ~44 px): acciones o menú compacto con etiquetas legibles.»
- S8: «Tablas a 375 px: columnas que quedan fuera de pantalla (auditoría desde «OTP», dispositivos desde «Modelo»); valorar scroll con pista o columna fija/primera columna.»
- S9: «Copy de Inicio: quitar «actividad reciente» o renderizar la sección prometida.»
- S10: «Arreglar la suite Playwright `lookfeel`: actualizar los 5 sitios que usan «Digit 1 of 6»/`.fill()` sobre el wrapper OTP para recuperar la verificación automatizada (hoy 51/72 fallan por deriva, no por producto).»
- S11: «Si, por favor procede»

## Tasks

- T1 (S1) Tokens de tema oscuro y contraste del login oscuro — apps/web/app/globals.css, apps/web/app/login/page.tsx
- T2 (S2) Notificaciones móviles: texto legible y tarjetas sin cortes — apps/web/app/globals.css, apps/web/app/(authed)/notificaciones/_components/notificaciones-page-client.tsx
- T3 (S3) Objetivos táctiles: checkboxes de asignación y botones del topbar — apps/web/app/globals.css
- T4 (S4) Contraste: etiqueta de navegación activa y pestaña «Solicitudes (1)» — apps/web/app/globals.css
- T5 (S5) Nombres accesibles, foco visible y borde de campo — components/interior/floating-label.tsx, audit-filters.tsx, login-form-otp.tsx/page.tsx, inventario/notificaciones search, globals.css
- T6 (S6) Solapamientos y recortes en tarjetas métricas, auditoría, búsquedas/paginación y tabla — globals.css, asociar/audit/notificaciones
- T7 (S7) Acciones de fila de Marbetes legibles — marbetes-table.tsx, globals.css
- T8 (S8) Tablas a 375px con columnas accesibles — globals.css, audit/dispositivos
- T9 (S9) Copy del dashboard — dashboard-page-client.tsx
- T10 (S10) Actualizar selectores E2E lookfeel — apps/web/e2e/lookfeel/**
- T11 (S1-S11) Verificación: typecheck, unit tests web, build, re-auditoría Playwright

## Log

- L1: «Realiza una nueva revisión con los skills Taste, Hallmark e Impeccable obteniendo revisión con playwright, para asegurar máxima funcionalidad»
- L2: Revisión completada en `docs/informes/revision-taste-hallmark-impeccable-2026-12-28.md`; hallazgos P1/P2 y deriva de la suite E2E documentados en §2.3 y §6.
- L3: «Si, por favor procede» — autoriza aplicar las correcciones P1/P2 de la lista consolidada y actualizar los selectores de la suite E2E.
- L4: Verificación previa con `ariaSnapshot` de Playwright: los nombres accesibles de login, OTP, búsquedas y filtros de auditoría ya existen (F6 retirado por falso positivo); la pestaña «Solicitudes (1)» mide 7:1 (FAIL `text-contrast` de Taste era falso positivo, no se cambia). Sí es real la supresión de outline de inputs flotantes/búsquedas/selects/OTP, que se corrige.
- L5: T1–T10 implementados en `apps/web` (ver §9 del informe): tokens oscuros completos y `--color-primary-active`, `btn--primary` a primary-700, foco global restaurado, bordes de control `--color-control-border`, checkboxes 24px, topbar 44px, OTP 40px a 320, tarjetas de notificaciones móviles en 1 columna con 12/14px y fechas sin salto, acciones Revelar/Baja en una línea, tarjeta de inventario con rótulo completo, primera columna sticky ≤47.99rem, subtítulo de Inicio y `aria-label` «Buscar aviso», selectores E2E actualizados a `login-otp input`.
- L6: «Vuelve a auditarlo y usa playwright, para asegurar correcta visibilidad». Verificación: typecheck 0; jest web 45 suites / 280 pruebas OK; `next build` 0; Playwright `--list` 72 tests/14 archivos; re-auditoría `audit-after.mjs` contra build local (:3004) con puente a la API de producción: 0 errores de consola y 0 overflow en 14 capturas; contraste login oscuro 13.88:1 título y 7.63:1 subtítulo; nav activa 7.04:1; foco audit `outline solid 2px`; checkbox 24×24; topbar 44×44 y 57×44; notificaciones móvil 1 columna, 12px/14px; Revelar/Baja fila 80×36; rótulo de inventario 225px sin corte; columna sticky a 375px. Evidencia en `.review/2026-12-28/after/`. Sin despliegue ni push.
- L7: Commits en la rama `feat/design-artboards-and-login-tweaks`: `487f26e` (T1-T9), `3ff6bff` (T10) y el commit `docs(audit)` que contiene el informe y este documento (T11). Slice de ~520 líneas; no se hacen más commits en este ciclo.
