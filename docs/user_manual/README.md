Manual de usuario de Quorum Backoffice: documento Word, guía HTML y material visual en español.

## Contenido

Una sección por pantalla del BackOffice (15 capturas + recorrido WebM completo):

1. Acceso (`01-login.png`)
2. Inicio (`02-inicio.png`)
3. Inventario de marbetes (`03-marbetes.png`)
4. Agregar marbete (`04-marbetes-agregar.png`)
5. Carga masiva de marbetes (`05-marbetes-cargar.png`)
6. Asignación de marbetes — Sin asignar (`06-asociar-sin-asignar.png`)
7. Asignación de marbetes — Asignados (`07-asociar-asignados.png`)
8. Inventario de dispositivos (`08-dispositivos.png`)
9. Registrar dispositivo (`09-dispositivos-registrar.png`)
10. Solicitudes de dispositivos (`10-dispositivos-solicitudes.png`)
11. Notificaciones push (`11-notificaciones.png`)
12. Detalle de notificación (`12-notificaciones-detalle.png`)
13. Auditoría (`13-auditoria.png`)
14. Detalle de auditoría (`14-auditoria-detalle.png`)
15. Navegación móvil (`15-menu-movil.png`)

Las secciones, pasos y textos viven en `content.mjs`; el HTML y el DOCX se generan con `build-doc.mjs`.

## Comandos

- **Reconstruir HTML + Word** (sin capturar): `node docs/user_manual/build-doc.mjs`
- **Capturar pantallas + video contra producción** (solo lectura, requiere OTP admin vía `scripts/get-admin-otp.sh`):
  `node docs/user_manual/capture-live.mjs`
  Variables opcionales: `MANUAL_BASE` (default `https://backoffice.inecuni.com`), `MANUAL_USER` (default `admin`).
- **Regenerar todo en local** (base local migrada y usuarios sembrados; levanta un stub OTP local en los puertos 3198, 3100 y 3002):
  `node docs/user_manual/generate.mjs`
  Crea registros locales con prefijo `MANUAL-`; no ejecutar contra la base de producción.

## Publicación

El árbol `docs/user_manual/` se publica en `/opt/quorum-backoffice/docs/user-manual/` y nginx lo sirve en
`https://backoffice.inecuni.com/user-manual/` con autenticación básica (usuario `pruebas`).
