/**
 * Contenido del manual de usuario de Quorum Backoffice: una sección por
 * pantalla. Lo consumen `build-doc.mjs` (HTML + DOCX) y `generate.mjs`
 * (regeneración local con capturas propias).
 */
export const title = 'Manual de usuario — Quorum Backoffice';
export const subtitle = 'Guía de operación administrativa por pantalla';
export const meta = [
  { label: 'Audiencia', value: 'Administración, operación y auditoría' },
  { label: 'Idioma', value: 'Español' },
  { label: 'Cobertura', value: 'Todas las pantallas del Backoffice (escritorio y móvil)' },
];

export const chapters = [
  {
    id: 'acceso',
    title: '1. Acceso al sistema',
    paragraphs: [
      'Quorum Backoffice centraliza la administración de marbetes, dispositivos autorizados, notificaciones push y la bitácora de auditoría. Todas las pantallas comparten la misma barra lateral de navegación y la barra superior con el usuario conectado, su rol y el botón «Salir».',
    ],
    steps: [
      'Abra la dirección del Backoffice proporcionada por el administrador.',
      'Escriba su usuario y el código de acceso vigente (seis caracteres alfanuméricos, se capturan en mayúsculas).',
      'Seleccione «Validar código». El botón permanece deshabilitado hasta que ambos campos son válidos.',
      'Si el código es rechazado verá un aviso en la parte superior del formulario; solicite un código nuevo y vuelva a intentar.',
      'Al autenticarse se abre la pantalla de Inicio. Use «Salir» en la barra superior para cerrar la sesión.',
    ],
    images: [
      { file: '01-login.png', caption: 'Pantalla de acceso: usuario y código de seis caracteres.' },
    ],
    notes: [
      'Los códigos de acceso son de un solo uso. No comparta su código ni lo escriba frente a terceros.',
    ],
  },
  {
    id: 'inicio',
    title: '2. Inicio (panel principal)',
    paragraphs: [
      'La pantalla de Inicio resume el estado del sistema en cuatro tarjetas de métricas: Marbetes, Dispositivos, Auditoría y Por atender. El subtítulo indica que es un resumen general del inventario.',
      'Cada tarjeta con la etiqueta «Filtrar» actúa como acceso directo: al seleccionarla abre el módulo correspondiente con el filtro aplicado. La tarjeta «Por atender» agrupa avisos que requieren atención (marbetes próximos a vencer o vencidos, dispositivos sin marca y registros de acceso fallidos).',
    ],
    steps: [
      'Use el menú lateral para moverse entre Inicio, Marbetes, Asignación de marbetes, Dispositivos, Notificaciones y Auditoría.',
      'El menú visible depende del rol: Notificaciones y Auditoría requieren rol auditor o administrador.',
      'Seleccione una tarjeta con «Filtrar» para ir directamente al listado filtrado.',
    ],
    images: [
      { file: '02-inicio.png', caption: 'Inicio: tarjetas de resumen y navegación principal.' },
    ],
  },
  {
    id: 'marbetes',
    title: '3. Inventario de marbetes',
    paragraphs: [
      'El módulo Marbetes muestra el inventario de credenciales físicas. Arriba se presentan cuatro tarjetas de resumen: Total, Disponibles, Asignados y Por atender. Debajo, el buscador y la tabla de marbetes registrados.',
      'La tabla incluye las columnas No. Marbete (número enmascarado), Estado, Estudiante, Fecha de carga, Vigencia y Acciones. Los encabezados con flecha permiten ordenar, y la barra inferior permite cambiar el tamaño de página y navegar entre páginas.',
    ],
    steps: [
      'Escriba en «Buscar por no. marbete» para localizar un registro en la página actual.',
      'Seleccione «Revelar número completo» (icono de ojo) para consultar el número; la acción queda registrada en auditoría.',
      'Seleccione «Dar de baja marbete» para iniciar la baja; el sistema solicita confirmación y código OTP.',
      'Use «Agregar marbete» para un alta individual y «Cargar marbetes» para la carga masiva desde plantilla.',
    ],
    images: [
      { file: '03-marbetes.png', caption: 'Inventario de marbetes: tarjetas, buscador, tabla y acciones.' },
    ],
  },
  {
    id: 'marbetes-agregar',
    title: '4. Agregar marbete',
    paragraphs: [
      'El diálogo «Agregar marbete» registra una credencial individual. Solicita el número o código del marbete y un código OTP vigente; la matrícula del estudiante es opcional en el alta.',
      'Si cancela o presiona Escape el diálogo se cierra sin guardar cambios.',
    ],
    steps: [
      'Desde Marbetes seleccione «Agregar marbete».',
      'Escriba el número del marbete (mínimo ocho caracteres) y complete el código OTP cuando el formulario lo solicite.',
      'Revise los datos y confirme. El sistema valida el OTP contra el servicio de códigos antes de registrar.',
      'Verifique el nuevo registro en la tabla de Marbetes.',
    ],
    images: [
      { file: '04-marbetes-agregar.png', caption: 'Diálogo para registrar un marbete individual.' },
    ],
  },
  {
    id: 'marbetes-cargar',
    title: '5. Carga masiva de marbetes',
    paragraphs: [
      'El diálogo «Cargar marbetes» permite registrar varios marbetes desde un archivo de Excel (.xlsx) con la plantilla oficial. Muestra una zona para arrastrar o seleccionar el archivo, el enlace a la plantilla y el estado del procesamiento.',
      'El resultado distingue altas exitosas de errores por fila para que pueda corregir el archivo y volver a intentar.',
    ],
    steps: [
      'Descargue la plantilla desde el enlace del diálogo y complete una fila por marbete.',
      'Seleccione o arrastre el archivo .xlsx.',
      'Complete el código OTP cuando corresponda y confirme la carga.',
      'Revise el resumen de resultados (registrados y rechazados) antes de cerrar.',
    ],
    images: [
      { file: '05-marbetes-cargar.png', caption: 'Diálogo de carga masiva de marbetes desde plantilla .xlsx.' },
    ],
  },
  {
    id: 'asociar-sin-asignar',
    title: '6. Asignación de marbetes — Sin asignar',
    paragraphs: [
      'La pantalla «Asignación de marbetes» vincula marbetes disponibles con matrículas activas. Presenta dos pestañas («Sin asignar» y «Asignados») y cuatro tarjetas: Matrículas totales, Marbetes en inventario, Matrículas sin marbete y Asignados.',
      'En la pestaña «Sin asignar» se listan las matrículas sin marbete. La selección puede hacerse fila por fila o con la casilla «Seleccionar todas las matrículas visibles»; la barra de acciones muestra cuántas matrículas están seleccionadas y habilita «Asignar marbetes».',
    ],
    steps: [
      'Localice la matrícula con el buscador o desplácese por la tabla.',
      'Marque una o varias casillas. Si no hay marbetes disponibles, la acción permanece deshabilitada y se muestra el aviso correspondiente.',
      'Seleccione «Asignar marbete» en una fila o «Asignar marbetes» en la barra para el grupo seleccionado.',
      'Confirme en el diálogo de revisión; el sistema solicita el motivo o el código OTP según la operación.',
      'Use «Sincronizar matrículas» para actualizar el listado desde el origen de matrículas.',
    ],
    images: [
      { file: '06-asociar-sin-asignar.png', caption: 'Asignación de marbetes: pestaña Sin asignar con selección de matrículas.' },
    ],
  },
  {
    id: 'asociar-asignados',
    title: '7. Asignación de marbetes — Asignados',
    paragraphs: [
      'La pestaña «Asignados» muestra las matrículas que ya cuentan con marbete. El buscador filtra por los campos de la matrícula.',
      'Desde esta vista puede revisar la asignación vigente e iniciar la operación de quitar el marbete («Desasignar»), que solicita un motivo obligatorio del catálogo y la confirmación correspondiente.',
    ],
    steps: [
      'Cambie a la pestaña «Asignados».',
      'Busque la matrícula o marbete que desea revisar.',
      'Seleccione la acción de la fila para revisar el detalle o iniciar la desasignación.',
      'Elija el motivo del catálogo, complete la confirmación y valide el resultado en la tabla.',
    ],
    images: [
      { file: '07-asociar-asignados.png', caption: 'Pestaña Asignados: matrículas con marbete vigente.' },
    ],
  },
  {
    id: 'dispositivos',
    title: '8. Inventario de dispositivos',
    paragraphs: [
      'El módulo Dispositivos permite consultar y administrar los equipos autorizados. La barra superior de la pantalla tiene dos pestañas: «Inventario» y «Solicitudes» (esta última muestra entre paréntesis la cantidad de solicitudes pendientes).',
      'En Inventario, las tarjetas resumen Total, Activos, Revocados y Sin marca. La tabla muestra ID, Serial, Marca, Modelo, Estado, Registrado y Acciones (Editar, Revocar o Reactivar según el estado).',
    ],
    steps: [
      'Use el buscador «Buscar por serial, marca o modelo» y el filtro «Estado» para acotar el listado.',
      'Seleccione «Registrar dispositivo» para dar de alta un equipo nuevo.',
      'En cada fila, use «Editar», «Revocar» o «Reactivar» según corresponda; estas acciones solicitan OTP y quedan en auditoría.',
    ],
    images: [
      { file: '08-dispositivos.png', caption: 'Inventario de dispositivos: tarjetas, filtros y tabla de equipos.' },
    ],
  },
  {
    id: 'dispositivos-registrar',
    title: '9. Registrar dispositivo',
    paragraphs: [
      'El diálogo «Registrar dispositivo» da de alta un equipo autorizado. Incluye los campos del dispositivo (serial, marca y modelo) y la solicitud de código OTP para confirmar la operación.',
      'Si cierra el diálogo o presiona Escape no se guarda ningún cambio.',
    ],
    steps: [
      'Desde Dispositivos seleccione «Registrar dispositivo».',
      'Complete serial, marca y modelo; revise que el serial coincida con la etiqueta del equipo.',
      'Escriba el código OTP solicitado y confirme el registro.',
      'Verifique que el nuevo dispositivo aparezca en la tabla con estado Activo.',
    ],
    images: [
      { file: '09-dispositivos-registrar.png', caption: 'Formulario de registro de un dispositivo autorizado.' },
    ],
  },
  {
    id: 'dispositivos-solicitudes',
    title: '10. Solicitudes de dispositivos',
    paragraphs: [
      'La pestaña «Solicitudes» muestra las peticiones enviadas desde la aplicación del estudiante. El filtro «Estado» permite ver Pendientes, Aprobadas, Rechazadas u otras categorías.',
      'La tabla incluye Alumno, Marbete, Serial, Marca/Modelo, Estado, Solicitado, Expira y Acciones. Las solicitudes pendientes permiten «Aprobar» o «Rechazar»; la decisión queda registrada y puede generar notificaciones push al estudiante.',
    ],
    steps: [
      'Abra Dispositivos y cambie a la pestaña «Solicitudes».',
      'Filtre por estado y localice la solicitud que va a decidir.',
      'Revise el serial y los datos del dispositivo antes de aprobar.',
      'Seleccione «Aprobar» o «Rechazar» y complete la confirmación u OTP que pida el sistema.',
    ],
    images: [
      { file: '10-dispositivos-solicitudes.png', caption: 'Solicitudes de dispositivos: filtro por estado y acciones Aprobar/Rechazar.' },
    ],
  },
  {
    id: 'notificaciones',
    title: '11. Notificaciones push',
    paragraphs: [
      'El módulo Notificaciones muestra el estado y las entregas de los avisos push programados. La tabla incluye Evento, Curso, Tipo, Inicio, Programado, Estado, Entregados/Fallidos/Total, Actualizado y Detalle.',
      'La barra de filtros permite buscar aviso, filtrar por Estado (por entregar, entregado, parcial, no entregado, cancelado, sin destinatarios), por Tipo de aviso (clase creada, recordatorio de clase, reprogramada, cancelada, eliminada) y por rango de fechas Desde/Hasta. El botón de embudo aplica los filtros.',
    ],
    steps: [
      'Escriba en «Buscar aviso» y elija Estado y Tipo de aviso si necesita acotar.',
      'Defina el rango «Desde» y «Hasta» cuando busque avisos de un periodo.',
      'Seleccione el botón de filtro (embudo) para aplicar y revise el contador de avisos.',
      'Use el icono de ojo de una fila para abrir el detalle de entregas.',
    ],
    images: [
      { file: '11-notificaciones.png', caption: 'Notificaciones: filtros, estado de entregas y paginación.' },
    ],
  },
  {
    id: 'notificaciones-detalle',
    title: '12. Detalle de notificación',
    paragraphs: [
      'El detalle de una notificación muestra los datos del aviso (tipo, curso, inicio, programado, totales de entrega y última actualización) y una tabla de entregas por estudiante.',
      'La tabla de entregas incluye Estudiante, Matrícula, Resultado, Intentos, Intentado, Completado y Próximo intento, lo que permite diagnosticar avisos no entregados.',
    ],
    steps: [
      'En la tabla de Notificaciones seleccione el icono de ojo de la fila que desea revisar.',
      'Revise los metadatos del aviso y la lista de entregas.',
      'Cierre el diálogo con la «X» o el botón «Cerrar».',
    ],
    images: [
      { file: '12-notificaciones-detalle.png', caption: 'Detalle de notificación: metadatos del aviso y entregas por estudiante.' },
    ],
  },
  {
    id: 'auditoria',
    title: '13. Auditoría',
    paragraphs: [
      'La bitácora de Auditoría ofrece la trazabilidad completa de los cambios en marbetes, dispositivos y sesiones. Las tarjetas superiores resumen Total, Marbetes, Dispositivos y Autenticación.',
      'La barra de filtros incluye búsqueda libre (por entity_id, otp_id, etc.), Tipo de entidad, Acción, Actor ID y rango Desde/Hasta. La tabla es ordenable y muestra ID, Fecha, Actor, Acción, Entidad, OTP y Detalle.',
    ],
    steps: [
      'Ajuste los filtros de la barra superior para acotar los movimientos; la URL se actualiza para poder compartir la consulta.',
      'Use los encabezados con flecha para ordenar por ID o Fecha.',
      'Seleccione «Ver detalle» en una fila para abrir el registro completo.',
    ],
    images: [
      { file: '13-auditoria.png', caption: 'Auditoría: tarjetas de resumen, filtros y tabla de movimientos.' },
    ],
  },
  {
    id: 'auditoria-detalle',
    title: '14. Detalle de auditoría',
    paragraphs: [
      'El detalle de un movimiento presenta todos los campos del evento: ID, Fecha, Actor ID, Email, Acción, Entidad, OTP ID, IP, User-Agent y los bloques «Before» y «After» con el estado previo y posterior del registro.',
      'Esta vista es de solo consulta; cierre el diálogo con Escape o con el botón «Cerrar».',
    ],
    steps: [
      'Desde la tabla de Auditoría seleccione «Ver detalle».',
      'Revise el actor, la entidad afectada y la diferencia entre «Before» y «After».',
      'Cierre el diálogo para volver a la bitácora.',
    ],
    images: [
      { file: '14-auditoria-detalle.png', caption: 'Detalle de auditoría con estado anterior y posterior del registro.' },
    ],
  },
  {
    id: 'movil',
    title: '15. Navegación en dispositivos móviles',
    paragraphs: [
      'En pantallas pequeñas la barra lateral se reemplaza por un menú lateral accesible desde el botón de tres líneas (☰) de la barra superior.',
      'El menú muestra las mismas secciones permitidas por el rol. En móvil, las tarjetas de Notificaciones y la tabla de Marbetes se adaptan para conservar la legibilidad.',
    ],
    steps: [
      'Toque el botón ☰ para abrir «Menú principal».',
      'Seleccione la sección deseada; el menú se cierra al navegar.',
      'Presione Escape o el botón de cierre para descartar el menú sin cambiar de pantalla.',
    ],
    images: [
      { file: '15-menu-movil.png', caption: 'Menú de navegación móvil abierto sobre Inicio (390×844).' },
    ],
  },
  {
    id: 'buenas-practicas',
    title: '16. Buenas prácticas y resolución de dudas',
    bullets: [
      'Los permisos dependen del rol: el administrador gestiona todos los módulos; el operador no ve Auditoría; el auditor tiene acceso de consulta.',
      'Las operaciones de escritura (altas, bajas, ediciones, asignaciones y decisiones sobre solicitudes) requieren un código OTP vigente y quedan registradas en auditoría.',
      'Mantenga privados los códigos de acceso; no deje sesiones abiertas en equipos compartidos.',
      'Si una acción no está disponible, valide su rol con la persona administradora antes de reintentar.',
      'Antes de aprobar una solicitud de dispositivo o revocar un marbete, confirme el serial o número exacto del caso autorizado.',
      'En caso de error, anote el módulo, la hora aproximada y el mensaje mostrado; no incluya códigos ni contraseñas en el reporte.',
    ],
    notes: [
      'Las capturas de este manual se tomaron de la interfaz en producción como apoyo visual; los datos mostrados corresponden a registros reales del sistema y no deben reutilizarse fuera de su contexto operativo.',
    ],
  },
];

export const video = { file: 'assets/video/recorrido-con-puntero.webm', caption: 'Recorrido completo por todas las pantallas del Backoffice (versión corregida con puntero visible, microinteracción de clic y sonido de clic).' };
export const previousVideo = { file: 'assets/video/recorrido.webm', caption: 'Versión anterior (sin puntero ni sonido), conservada para comparación.' };

/** Construye los bloques para el documento Word (kit buildDocx). */
export function docxSections() {
  const blocks = [];
  blocks.push({ type: 'heading', level: 1, text: 'Recorrido en video' });
  blocks.push({ type: 'paragraph', text: 'El archivo HTML adjunto incluye el recorrido en video por todas las pantallas: acceso, inicio, marbetes, asignación, dispositivos, solicitudes, notificaciones, auditoría y navegación móvil.' });
  for (const ch of chapters) {
    blocks.push({ type: 'heading', level: 1, text: ch.title });
    for (const p of ch.paragraphs || []) blocks.push({ type: 'paragraph', text: p });
    if (ch.steps?.length) blocks.push({ type: 'steps', items: ch.steps });
    if (ch.bullets?.length) blocks.push({ type: 'bullets', items: ch.bullets });
    for (const img of ch.images || []) {
      blocks.push({ type: 'image', path: `assets/screenshots/${img.file}`, width: 620, caption: img.caption });
    }
    for (const note of ch.notes || []) blocks.push({ type: 'note', text: note });
  }
  return blocks;
}

/** Construye el HTML de la guía (index.html). */
export function buildHtml() {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const toc = chapters.map((c) => `<li><a href="#${c.id}">${esc(c.title)}</a></li>`).join('');
  const body = chapters
    .map((ch) => {
      const paras = (ch.paragraphs || []).map((p) => `<p>${esc(p)}</p>`).join('');
      const steps = ch.steps?.length ? `<ol>${ch.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : '';
      const bullets = ch.bullets?.length ? `<ul>${ch.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : '';
      const figs = (ch.images || [])
        .map((img) => `<figure><img src="assets/screenshots/${img.file}" alt="${esc(img.caption)}" loading="lazy"><figcaption>${esc(img.caption)}</figcaption></figure>`)
        .join('');
      const notes = (ch.notes || []).map((n) => `<p class="nota">${esc(n)}</p>`).join('');
      return `<section id="${ch.id}"><h2>${esc(ch.title)}</h2>${paras}${steps}${bullets}${figs}${notes}</section>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>
:root{--azul:#1f4e79;--texto:#18324b;--borde:#ccd5df;--suave:#f4f7fa}
*{box-sizing:border-box}
body{font:1rem/1.65 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:1000px;margin:auto;padding:2rem 1.25rem 4rem;color:var(--texto);background:#fff}
h1{color:var(--azul);font-size:2rem;margin:0 0 .25rem}
h2{color:var(--azul);font-size:1.4rem;margin:2.75rem 0 .75rem;padding-top:1rem;border-top:1px solid var(--borde)}
h3{color:var(--azul);font-size:1.1rem}
.sub{color:#595959;margin:0 0 1rem}
.nota{background:var(--suave);border-left:4px solid var(--azul);padding:.75rem 1rem;border-radius:4px;font-size:.95rem}
figure{margin:1.5rem 0}
img,video{display:block;max-width:100%;height:auto;border:1px solid var(--borde);border-radius:6px}
figcaption{color:#595959;margin-top:.4rem;font-size:.92rem}
video{width:100%}
ol,ul{padding-left:1.4rem}
li{margin:.3rem 0}
nav.toc{background:var(--suave);border:1px solid var(--borde);border-radius:8px;padding:1rem 1.25rem;margin:1.5rem 0}
nav.toc h2{border:0;margin:0 0 .5rem;padding:0;font-size:1.05rem}
nav.toc ol{columns:2;column-gap:2rem;margin:0}
@media (max-width:720px){nav.toc ol{columns:1}}
a{color:var(--azul)}
.btn{display:inline-block;margin:.5rem 0 0;padding:.65rem 1.1rem;background:var(--azul);color:#fff;text-decoration:none;border-radius:6px;font-weight:600}
.btn:hover,.btn:focus{background:#163a5c}
</style>
</head>
<body>
<header>
<h1>${esc(title)}</h1>
<p class="sub">${esc(subtitle)} · Español</p>
<p>Guía de operación por pantalla del BackOffice de InecConecta. Cubre acceso, inicio, marbetes, asignación de marbetes, dispositivos y solicitudes, notificaciones push, auditoría y navegación móvil.</p>
<p><a class="btn" href="manual-quorum-backoffice.docx" download>Descargar versión en Word (.docx)</a></p>
</header>
<nav class="toc" aria-label="Contenido"><h2>Contenido</h2><ol>${toc}</ol></nav>
<section id="video"><h2>Recorrido completo en video</h2>
<figure><video controls preload="metadata"><source src="${video.file}" type="video/webm">Su navegador no admite video WebM.</video><figcaption>${esc(video.caption)}</figcaption></figure>
<h3>Versión anterior (sin puntero ni sonido)</h3>
<figure><video controls preload="metadata"><source src="${previousVideo.file}" type="video/webm">Su navegador no admite video WebM.</video><figcaption>${esc(previousVideo.caption)}</figcaption></figure>
</section>
${body}
</body>
</html>
`;
}
