# Design baseline artboards — InecConecta backoffice

Revisión visual del backoffice en el canvas de gentle-design antes de pedir ajustes.

## Specs

- S1: «Por favor inicia el gentle-design para revisar cómo están las pantallas sobre https://backoffice.inecuni.com/design, para que pueda solicitarte ajustes»
- S2: (elección del usuario) «Capturar pantallas actuales como artboards» — sincronizar el sistema de diseño y crear artboards fieles de las pantallas actuales (dashboard, marbetes, dispositivos, audit, login) para revisar en el canvas local.
- S3: comentarios del canvas aplicados a los artboards de login y dispositivos: «Por favor céntralos», «Cuando se selecciona se debe colocar el recuadro completo en dorado, no sólo la parte baja», «Mantén el ícono actual», «Hacer que las 4 tarjetas quepan en un sólo renglón... colocando el Inventario y su barra a la derecha de la 12... deba ser responsivo».
- S4: «Despliega todos los últimos cambios, para poderlos visualizar» + elección «Aplicar ajustes del canvas a la app y desplegar».
- S5: «la interfaz sigue fallando visualmente. Al menos el input text tiene sobrepuestas varios rectángulos con ángulos redondeados, a veces se ve gris o dorado. Noto que entre varios componentes no hay separaciones. En otros puntos, dejan partes derechas de renglones y colocan búsquedas u otros componentes en renglones más abajo, desperdiciando la interfaz y robando espacio para mostrar datos de las tablas, por ejemplo. No pares hasta terminar, haz commit y push a main, luego despliega para poderlo probar».

## Tasks

- T1 (S1-S2, inline) Sincronizar el sistema de diseño → `design/system.md`, `design/system.html`.
- T2 (S2, worker) Artboards fieles de las pantallas actuales → `design/quorum-backoffice/0N-*.html` + `design/quorum-backoffice/design.json`.
- T3 (S2, inline) Abrir canvas, self-check de tokens y reportar URL.
- T4 (S3, worker) Aplicar en `apps/web` los ajustes aprobados en el canvas: login (OTP centrado, recuadro dorado completo del campo seleccionado, mismo ícono) y dispositivos (4 tarjetas de resumen compactas en un renglón, con meta y barra a la derecha del número, responsivas).
- T5 (S4, inline) Sincronizar `/opt/quorum-backoffice` con el repo, construir api y web, hacer rollout en k3s y verificar en vivo.
- T6 (S5, worker) Pulido visual de la app tras revisión del humano: un solo recuadro por input (sin rectángulos superpuestos gris/dorado/azul), separaciones visibles entre componentes, y barras de herramientas sin renglones desperdiciados (búsqueda y filtros en el mismo renglón, más espacio para las tablas).

## Log

- L1: «Por favor inicia el gentle-design para revisar cómo están las pantallas sobre https://backoffice.inecuni.com/design, para que pueda solicitarte ajustes»
- L2: `https://backoffice.inecuni.com/design` devuelve 404: la app Next usa `basePath: '/backoffice'` y no existe ruta `/design` en `apps/web/app/` ni montaje en `infra/nginx/backoffice.quorum.asistentepro.mx.conf`. El usuario eligió capturar las pantallas actuales como artboards.
- L3: Sistema de diseño sincronizado en `design/system.md` y `design/system.html` (tokens de `apps/web/app/globals.css` y `diseno/maqueta_Inec/Inec/css/tokens.css`). Baseline creado en `design/quorum-backoffice/` con artboards `01-login.html`, `02-dashboard.html`, `03-marbetes.html`, `04-dispositivos.html`, `05-audit.html` y manifiesto `design/quorum-backoffice/design.json`. Los datos de tablas son representativos (tomados de fixtures y ejemplos), no una captura de producción.
- L4: Pedido del usuario: publicar el canvas en `https://backoffice.inecuni.com/design` con nginx apuntando al puerto 35043. Implementado con `scripts/design-nginx-link.sh`, que genera `/etc/nginx/snippets/loc-gentle-design.conf` y `/etc/nginx/snippets/gentle-design-maps.conf` (rewrite del token a `/design/`, CSP reescrito, guardas de origen y cross-site). Verificado en vivo: `/design/`, `/design/d/quorum-backoffice/`, artboards, assets, SSE y rechazo de escrituras foráneas (403). Puerto y token cambian por sesión de Pi: hay que reejecutar el script tras reiniciar.
- L5: El usuario pidió desplegar todos los últimos cambios para visualizarlos y eligió «Aplicar ajustes del canvas a la app y desplegar»: los ajustes aprobados en el canvas se implementan en `apps/web` y se hace rollout en k3s sincronizando `/opt/quorum-backoffice` con el repo.
- L6: T4 y T5 ejecutados. apps/web: otp-input centrado y borde dorado completo en el campo seleccionado; metric-card compacta (valor a la izquierda, ratio/meta/barra a la derecha) y metrics-grid 4 columnas >64rem, 2 columnas <=64rem, 1 columna en móvil. Desplegado en k3s: build en el worktree, rsync de .next, dist de api y shared a /opt/quorum-backoffice, rollout restart de web y api (rollbacks en .next.rollback-20261221-193641, dist.rollback-20261221-193641). Verificado en vivo con Playwright: login 200, OTP 6 celdas centradas (568-872 dentro de tarjeta 521-919), campo enfocado con anillo dorado rgb(171,134,32) en los 4 lados y en OTP borde dorado en los 4 lados; readyz 200, /api/v1/auth/me 401.
- L8: Capturas reales con sesión admin en producción (/tmp/live/{dashboard,marbetes,dispositivos,audit}.png). Defectos observados: (a) inputs con doble anillo: `*:focus-visible{outline:2px solid var(--color-focus-ring)!important}` de globals.css:3580 se pinta sobre el shell dorado de FloatingLabel y sobre las celdas OTP; inputs datetime muestran placeholder nativo encima del label flotante; (b) filas de filtros en renglón propio (dispositivos: select «Todos» solo; audit: 5 filtros) separadas de la búsqueda; (c) tarjetas de métricas con columna derecha estrecha que trunca «Solo el X% del total»; (d) filas de tabla altas y botones de acción partidos en dos líneas (marbetes: «Revelar»/«Baja»), sin separadores claros de fila.
