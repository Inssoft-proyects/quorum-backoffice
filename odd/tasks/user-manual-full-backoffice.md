# Manual de usuario completo y protegido — BackOffice

Ampliar el manual de usuario del BackOffice para documentar todas las pantallas (no un solo flujo) y publicarlo con autenticación básica en `/user-manual/` sobre HTTPS.

## Specs

- S1: «Coloca que requiera autenticación usuario 'pruebas' con contraseña 'inecpruebas', pero carga o despliega cada parte del manual de usuario, porque el que mostraste sólo tiene 1 flujo. La idea es conocer cada pantalla, no sólo una. prosigue hasta terminar, a menos que tengas dudas, preguntame antes de seguir»

## Tasks

- T1 (S1) Autenticación básica en `/user-manual/` (usuario `pruebas`, contraseña `inecpruebas`) en nginx
- T2 (S1) Captura de todas las pantallas y recorrido WebM completo (solo lectura contra producción)
- T3 (S1) Regenerar HTML y documento Word con una sección por pantalla
- T4 (S1) Publicar en `/opt/quorum-backoffice/docs/user-manual` y verificar con Playwright

## Log

- L1: «Coloca que requiera autenticación usuario 'pruebas' con contraseña 'inecpruebas', pero carga o despliega cada parte del manual de usuario, porque el que mostraste sólo tiene 1 flujo. La idea es conocer cada pantalla, no sólo una. prosigue hasta terminar, a menos que tengas dudas, preguntame antes de seguir»
- L2: Manual previo publicado en `https://backoffice.inecuni.com/user-manual/` con 8 capturas y 1 flujo de video; sin autenticación.
- L3: T1 aplicado en `/etc/nginx/snippets/loc-backoffice.conf` (respaldo `.bak-20261229-033349`): `auth_basic "Manual de usuario"` + `/etc/nginx/.htpasswd_user_manual` (usuario `pruebas`). Verificado: 401 sin credenciales y con contraseña incorrecta, 200 con `pruebas/inecpruebas` en HTML, assets, video y docx.
- L4: T2-T3: `capture-live.mjs` capturó en producción (solo lectura, sesión admin+OTP) 15 pantallas y un recorrido WebM de 48 s; `content.mjs` + `build-doc.mjs` generaron `index.html` (17 secciones) y `manual-quorum-backoffice.docx` (1.78 MB); `generate.mjs` y README actualizados. Publicado en `/opt/quorum-backoffice/docs/user-manual/` y verificado con Playwright autenticado: 15/15 imágenes cargadas, video `readyState 4` (48.28 s), 0 errores de consola, 0 peticiones fallidas.
