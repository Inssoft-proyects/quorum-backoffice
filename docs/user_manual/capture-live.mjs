/**
 * Captura de solo lectura del manual completo de Quorum Backoffice contra
 * producción (https://backoffice.inecuni.com), con sesión admin + OTP.
 * No ejecuta acciones de escritura: solo navega, abre diálogos y los cierra,
 * cambia pestañas y abre detalles.
 *
 * Uso: node docs/user_manual/capture-live.mjs
 * Variables: MANUAL_BASE (default https://backoffice.inecuni.com),
 *            MANUAL_USER (default admin).
 */
import { execFileSync } from 'node:child_process';
import { mkdir, rename, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { finishVideo, launch, snap, tick, VIEWPORT } from '/planQuorum/dev/tools/user-manual-kit/lib/capture.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(dir, '../..');
const screenshots = path.join(dir, 'assets/screenshots');
const videos = path.join(dir, 'assets/video');
const base = (process.env.MANUAL_BASE ?? 'https://backoffice.inecuni.com').replace(/\/$/, '');
const user = process.env.MANUAL_USER ?? 'admin';

const otp = execFileSync(path.join(repoRoot, 'scripts/get-admin-otp.sh'), [], { encoding: 'utf8' }).trim();

await mkdir(screenshots, { recursive: true });
await mkdir(videos, { recursive: true });

const { browser, context } = await launch({ videoDir: videos, viewport: VIEWPORT });
let videoMoved = false;
let page = await context.newPage();
try {
  // 01 — Acceso (sin sesión)
  await page.goto(`${base}/backoffice/login`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(400);
  await snap(page, path.join(screenshots, '01-login.png'));
  await tick(1600);

  // Inicio de sesión real (usuario + OTP)
  await page.getByTestId('login-username').fill(user);
  await page.getByTestId('login-otp').locator('input').first().click();
  await page.keyboard.type(otp, { delay: 35 });
  await page.getByTestId('login-submit').click();
  await page.waitForURL('**/dashboard', { timeout: 20000 });
  await page.waitForTimeout(900);
  await snap(page, path.join(screenshots, '02-inicio.png'));
  await tick(2200);

  // 03-05 — Marbetes y sus diálogos (abrir y cerrar sin enviar)
  await page.goto(`${base}/backoffice/marbetes`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await snap(page, path.join(screenshots, '03-marbetes.png'));
  await tick(1600);

  await page.getByRole('button', { name: /Agregar marbete/i }).first().click();
  await page.waitForTimeout(700);
  await snap(page, path.join(screenshots, '04-marbetes-agregar.png'));
  await tick(1600);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);

  await page.getByRole('button', { name: /Cargar marbetes/i }).first().click();
  await page.waitForTimeout(700);
  await snap(page, path.join(screenshots, '05-marbetes-cargar.png'));
  await tick(1600);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);

  // 06-07 — Asignación de marbetes (pestaña Sin asignar y Asignados)
  await page.goto(`${base}/backoffice/asociar`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await snap(page, path.join(screenshots, '06-asociar-sin-asignar.png'));
  await tick(1600);
  await page.getByTestId('tab-assigned').click();
  await page.waitForTimeout(900);
  await snap(page, path.join(screenshots, '07-asociar-asignados.png'));
  await tick(1600);
  await page.getByTestId('tab-unassigned').click();
  await page.waitForTimeout(500);

  // 08-10 — Dispositivos (inventario, diálogo de registro, solicitudes)
  await page.goto(`${base}/backoffice/dispositivos`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await snap(page, path.join(screenshots, '08-dispositivos.png'));
  await tick(1600);

  await page.getByRole('button', { name: /Registrar dispositivo/i }).first().click();
  await page.waitForTimeout(700);
  await snap(page, path.join(screenshots, '09-dispositivos-registrar.png'));
  await tick(1600);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);

  await page.getByTestId('tab-solicitudes').click();
  await page.waitForTimeout(1200);
  await snap(page, path.join(screenshots, '10-dispositivos-solicitudes.png'));
  await tick(1800);

  // 11-12 — Notificaciones y detalle
  await page.goto(`${base}/backoffice/notificaciones`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await snap(page, path.join(screenshots, '11-notificaciones.png'));
  await tick(1600);
  const detail = page.locator('.notif-detail').first();
  if (await detail.count()) {
    await detail.click();
    await page.waitForTimeout(1100);
    await snap(page, path.join(screenshots, '12-notificaciones-detalle.png'));
    await tick(1800);
    await page.locator('.notif-modal__close').first().click();
    await page.waitForTimeout(500);
  }

  // 13-14 — Auditoría y detalle
  await page.goto(`${base}/backoffice/audit`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await snap(page, path.join(screenshots, '13-auditoria.png'));
  await tick(1600);
  const auditDetail = page.getByRole('button', { name: /Ver detalle/i }).first();
  if (await auditDetail.count()) {
    await auditDetail.click();
    await page.waitForTimeout(900);
    await snap(page, path.join(screenshots, '14-auditoria-detalle.png'));
    await tick(1800);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }

  // Regreso a Inicio para cerrar el recorrido
  await page.goto(`${base}/backoffice/dashboard`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);

  const videoPath = await finishVideo(page);
  page = null;
  if (!videoPath) throw new Error('Playwright no produjo el video');
  const finalVideo = path.join(videos, 'recorrido-con-puntero.webm');
  await rename(videoPath, finalVideo);
  videoMoved = true;
  const videoStat = await stat(finalVideo);
  if (videoStat.size < 100 * 1024) throw new Error(`Video demasiado pequeño: ${videoStat.size} bytes`);

  // 15 — Navegación móvil (contexto aparte en el mismo navegador, sin video)
  const storage = await context.storageState();
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: storage, locale: 'es-MX' });
  try {
    const mp = await mobile.newPage();
    await mp.goto(`${base}/backoffice/dashboard`, { waitUntil: 'networkidle' });
    await mp.getByTestId('mobile-nav-trigger').click();
    await mp.waitForTimeout(600);
    await snap(mp, path.join(screenshots, '15-menu-movil.png'));
  } finally {
    await mobile.close();
  }
  console.log('capturas y video listos');
} finally {
  if (page && !videoMoved) {
    try {
      const unfinished = await finishVideo(page);
      if (unfinished) await rename(unfinished, path.join(videos, 'recorrido-con-puntero.webm'));
    } catch {}
  }
  await browser.close().catch(() => {});
}
