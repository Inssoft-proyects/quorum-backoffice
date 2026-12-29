import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildDocx } from '/planQuorum/dev/tools/user-manual-kit/lib/docx.mjs';
import { finishVideo, launch, snap, tick, VIEWPORT } from '/planQuorum/dev/tools/user-manual-kit/lib/capture.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, '../..');
const screenshots = path.join(dir, 'assets/screenshots');
const videos = path.join(dir, 'assets/video');
const base = process.env.MANUAL_BASE_URL ?? 'http://localhost:3002/backoffice';
const apiUrl = process.env.MANUAL_API_URL ?? 'http://127.0.0.1:3100';
const children = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.argv[2] === '--otp-stub') {
  createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/otps/verify') {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ valid: true, otp_id: 'manual-otp-1', consumed_at: new Date().toISOString() }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  }).listen(3198, '127.0.0.1');
} else {
  function start(args, cwd, env = {}) {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
    });
    children.push(child);
    return child;
  }

  async function stopGroup(child) {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGTERM'); } catch { return; }
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5000)]);
    try { process.kill(-child.pid, 0); process.kill(-child.pid, 'SIGKILL'); } catch {}
  }

  async function waitFor(url, child, label) {
    for (let attempt = 0; attempt < 90; attempt++) {
      if (child.exitCode !== null) throw new Error(`${label} exited with code ${child.exitCode}`);
      try { if ((await fetch(url)).ok) return; } catch {}
      await sleep(1000);
    }
    throw new Error(`${label} did not become ready at ${url}`);
  }

  let browser;
  let page;
  let videoMoved = false;
  try {
    await mkdir(screenshots, { recursive: true });
    await mkdir(videos, { recursive: true });

    const stub = start([fileURLToPath(import.meta.url), '--otp-stub'], dir);
    await sleep(250);
    const common = {
      NODE_ENV: 'development',
      DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://websop:quorum_backoffice_dev@127.0.0.1:5432/quorum_backoffice',
      REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
      OTP_SERVICE_URL: 'http://127.0.0.1:3198',
      OTP_SERVICE_TOKEN: 'manual-local-secret',
      OTP_SERVICE_NAME: 'quorum-backoffice',
      CANVAS_PORTAL_API_URL: process.env.CANVAS_PORTAL_API_URL ?? 'http://127.0.0.1:65535',
      CANVAS_PORTAL_API_TOKEN: process.env.CANVAS_PORTAL_API_TOKEN ?? 'manual-local-token',
      SESSION_SECRET: process.env.SESSION_SECRET ?? 'manual-local-session-secret-keep-local-1234567890',
      AUTH_OTP_REQUIRED: 'false',
      AUTH_COOKIE_SECURE: 'false',
      ALLOWED_ORIGIN: 'http://localhost:3002',
      API_HOST: '127.0.0.1',
      API_PORT: '3100',
    };
    const api = start([path.join(root, 'node_modules/tsx/dist/cli.mjs'), 'watch', 'src/server.ts'], path.join(root, 'apps/api'), common);
    const webEnv = {
      ...common,
      NODE_ENV: 'development',
      CI: '1',
      PORT: '3002',
      HOSTNAME: 'localhost',
      API_INTERNAL_URL: apiUrl,
    };
    delete webEnv.AI_AGENT;
    const web = start([path.join(root, 'node_modules/next/dist/bin/next'), 'dev', '-p', '3002'], path.join(root, 'apps/web'), webEnv);
    await waitFor(`${apiUrl}/healthz`, api, 'API');
    await waitFor(`${base}/login`, web, 'Web');

    const { browser: launched, context } = await launch({ videoDir: videos, viewport: VIEWPORT });
    browser = launched;
    page = await context.newPage();

    await page.goto(`${base}/login`, { waitUntil: 'networkidle' });
    await snap(page, path.join(screenshots, '01-login.png'));
    await page.getByTestId('login-username').fill('admin');
    await page.getByTestId('login-otp').locator('input').first().pressSequentially('123456');
    await page.getByTestId('login-submit').click();
    await page.waitForURL('**/dashboard', { timeout: 15000 });
    await tick(900);
    await snap(page, path.join(screenshots, '02-dashboard.png'));
    await tick(2800);

    await page.goto(`${base}/marbetes`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(700);
    await snap(page, path.join(screenshots, '03-marbetes.png'));
    await tick(2200);
    const create = page.getByRole('button', { name: /agregar marbete|crear marbete|nuevo marbete|crear/i }).first();
    await create.click();
    const addDialog = page.getByTestId('add-marbete-dialog');
    await addDialog.getByTestId('credential-number-input').fill(String(Date.now()));
    const otpCells = addDialog.getByTestId('add-marbete-otp').locator('input');
    if (await otpCells.count()) await otpCells.first().pressSequentially('123456');
    await snap(page, path.join(screenshots, '04-create-marbete.png'));
    await page.getByTestId('add-marbete-submit').click();
    await page.getByTestId('add-marbete-dialog').waitFor({ state: 'hidden', timeout: 15000 });
    await page.waitForTimeout(700);
    await snap(page, path.join(screenshots, '05-marbete-creado.png'));
    await tick(2400);

    await page.goto(`${base}/dispositivos`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(700);
    await snap(page, path.join(screenshots, '06-dispositivos.png'));
    await tick(2300);
    const firstRow = page.locator('tbody tr').first();
    if (await firstRow.count()) {
      const detailAction = firstRow.getByRole('button', { name: /detalle|ver/i }).first();
      const editAction = firstRow.getByRole('button', { name: 'Editar' }).first();
      if (await detailAction.count()) await detailAction.click();
      else if (await editAction.count()) await editAction.click();
    }
    await page.waitForTimeout(500);
    await snap(page, path.join(screenshots, '07-dispositivo-detalle.png'));
    await page.keyboard.press('Escape');
    await tick(2300);

    await page.goto(`${base}/audit`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(700);
    await snap(page, path.join(screenshots, '08-audit.png'));
    await tick(5000);

    const videoPath = await finishVideo(page);
    if (!videoPath) throw new Error('Playwright did not produce a video');
    const finalVideo = path.join(videos, 'recorrido.webm');
    await rename(videoPath, finalVideo);
    videoMoved = true;
    const videoStat = await stat(finalVideo);
    if (videoStat.size < 100 * 1024) throw new Error(`Recorded video is too small: ${videoStat.size} bytes`);

    const pictures = ['01-login.png', '02-dashboard.png', '03-marbetes.png', '04-create-marbete.png', '05-marbete-creado.png', '06-dispositivos.png', '07-dispositivo-detalle.png', '08-audit.png'];
    const captions = ['Pantalla de acceso: usuario y código de acceso.', 'Panel principal y navegación del Backoffice.', 'Listado de marbetes, filtros y acciones disponibles.', 'Formulario para registrar un nuevo marbete.', 'Confirmación visual del marbete de prueba creado.', 'Listado de dispositivos autorizados y sus estados.', 'Ficha informativa del dispositivo; no se guardan cambios en esta vista.', 'Bitácora de auditoría y consulta de actividad.'];
    const sections = [
      { type: 'heading', level: 1, text: '1. Acceso y navegación' },
      { type: 'paragraph', text: 'Quorum Backoffice centraliza la gestión administrativa de marbetes, dispositivos autorizados y consultas de auditoría. Ingrese con una cuenta habilitada y el método de autenticación configurado por su organización.' },
      { type: 'steps', items: ['Abra la dirección del Backoffice proporcionada por el administrador.', 'Escriba su usuario y el código de acceso vigente de seis caracteres alfanuméricos.', 'Seleccione “Validar código”. Al autenticarse, se abre el panel principal.', 'Use la navegación lateral para cambiar de módulo. Las opciones dependen del rol asignado.'] },
      { type: 'image', path: `assets/screenshots/${pictures[0]}`, width: 620, caption: captions[0] },
      { type: 'image', path: `assets/screenshots/${pictures[1]}`, width: 620, caption: captions[1] },
      { type: 'heading', level: 1, text: '2. Administración de marbetes' },
      { type: 'paragraph', text: 'En Marbetes puede revisar registros, filtrar resultados y abrir el formulario de creación. El alta solicita un código de al menos ocho caracteres; la matrícula Canvas es opcional. Las operaciones de escritura están sujetas a permisos y a las políticas OTP vigentes.' },
      { type: 'steps', items: ['Abra “Marbetes” desde la navegación.', 'Revise la tabla y aplique los filtros disponibles para localizar un registro.', 'Seleccione la opción para crear un marbete, ingrese un código de al menos ocho caracteres y el OTP solicitado por el formulario.', 'Confirme el alta y verifique el resultado en la lista.'] },
      { type: 'image', path: `assets/screenshots/${pictures[2]}`, width: 620, caption: captions[2] },
      { type: 'image', path: `assets/screenshots/${pictures[3]}`, width: 620, caption: captions[3] },
      { type: 'image', path: `assets/screenshots/${pictures[4]}`, width: 620, caption: captions[4] },
      { type: 'note', text: 'La regeneración crea un registro de prueba MANUAL- en la base local para documentar el flujo completo.' },
      { type: 'heading', level: 1, text: '3. Dispositivos autorizados' },
      { type: 'paragraph', text: 'El módulo Dispositivos permite consultar serial, marca, modelo, estado y fecha de registro. Las acciones disponibles dependen del rol y deben utilizarse conforme al procedimiento institucional.' },
      { type: 'steps', items: ['Abra “Dispositivos” y revise el estado de cada registro.', 'Use los encabezados o filtros disponibles para ordenar y localizar dispositivos.', 'Abra la ficha del dispositivo; la captura de referencia no guarda cambios.', 'Antes de editar, revocar o reactivar, confirme que el serial corresponda al caso autorizado.'] },
      { type: 'image', path: `assets/screenshots/${pictures[5]}`, width: 620, caption: captions[5] },
      { type: 'image', path: `assets/screenshots/${pictures[6]}`, width: 620, caption: captions[6] },
      { type: 'heading', level: 1, text: '4. Auditoría y buenas prácticas' },
      { type: 'paragraph', text: 'La bitácora presenta eventos registrados y ayuda a dar seguimiento a la actividad administrativa. El rol auditor tiene acceso de solo lectura; el rol operador no dispone del módulo de auditoría.' },
      { type: 'bullets', items: ['Consulte la bitácora después de una operación relevante y use los filtros para acotar resultados.', 'No comparta códigos de acceso ni deje una sesión abierta en un equipo compartido.', 'Si una acción no está disponible, valide su rol con la persona administradora.', 'En caso de error, registre el módulo, la hora aproximada y el mensaje mostrado; no incluya secretos en reportes.'] },
      { type: 'image', path: `assets/screenshots/${pictures[7]}`, width: 620, caption: captions[7] },
    ];
    await buildDocx({ output: path.join(dir, 'manual-quorum-backoffice.docx'), baseDir: dir, title: 'Manual de usuario — Quorum Backoffice', subtitle: 'Guía de operación administrativa', meta: [{ label: 'Audiencia', value: 'Administración, operación y auditoría' }, { label: 'Idioma', value: 'Español' }], sections });

    const imageHtml = pictures.map((name, i) => `<figure><img src="assets/screenshots/${name}" alt="${captions[i]}"><figcaption>${captions[i]}</figcaption></figure>`).join('\n');
    await writeFile(path.join(dir, 'index.html'), `<!doctype html>\n<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Manual de usuario — Quorum Backoffice</title><style>body{font:1rem/1.6 system-ui,sans-serif;max-width:960px;margin:auto;padding:2rem;color:#18324b}h1,h2{color:#1f4e79}figure{margin:2rem 0}img,video{display:block;max-width:100%;height:auto;border:1px solid #ccd5df}figcaption{color:#595959;margin-top:.5rem}video{width:100%}</style></head><body><header><h1>Manual de usuario — Quorum Backoffice</h1><p>Guía de operación administrativa · Español</p></header><main><h2>Recorrido en video</h2><video controls preload="metadata"><source src="assets/video/recorrido.webm" type="video/webm">Su navegador no admite video WebM.</video><h2>Acceso y navegación</h2><p>Ingrese con su usuario y el código de acceso vigente de seis caracteres alfanuméricos. El menú disponible depende del rol asignado.</p>${imageHtml}<h2>Marbetes</h2><p>Revise y filtre el listado. Para documentar el alta, el generador crea un registro local MANUAL- y muestra el formulario y el resultado.</p><h2>Dispositivos</h2><p>Consulte serial, marca, modelo y estado. Las acciones dependen del rol y del procedimiento institucional.</p><h2>Auditoría y buenas prácticas</h2><p>Consulte la bitácora y sus filtros. Mantenga privados los códigos de acceso y reporte errores sin incluir secretos.</p></main></body></html>\n`);
  } finally {
    if (page && !videoMoved) {
      try {
        const unfinishedVideo = await finishVideo(page);
        if (unfinishedVideo) await rename(unfinishedVideo, path.join(videos, 'recorrido.webm'));
      } catch {}
    }
    if (browser) await browser.close().catch(() => {});
    for (const child of children) await stopGroup(child);
  }
}
