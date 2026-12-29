import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildDocx } from '/planQuorum/dev/tools/user-manual-kit/lib/docx.mjs';
import { finishVideo, launch, snap, tick, VIEWPORT } from '/planQuorum/dev/tools/user-manual-kit/lib/capture.mjs';
import { buildManual } from './build-doc.mjs';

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

    // Capturas de solo lectura por pantalla (misma secuencia que capture-live.mjs).
    await page.goto(`${base}/login`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(400);
    await snap(page, path.join(screenshots, '01-login.png'));
    await tick(1600);

    await page.getByTestId('login-username').fill('admin');
    await page.getByTestId('login-otp').locator('input').first().pressSequentially('123456');
    await page.getByTestId('login-submit').click();
    await page.waitForURL('**/dashboard', { timeout: 15000 });
    await page.waitForTimeout(900);
    await snap(page, path.join(screenshots, '02-inicio.png'));
    await tick(2200);

    await page.goto(`${base}/marbetes`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(700);
    await snap(page, path.join(screenshots, '03-marbetes.png'));
    await tick(1600);
    const addBtn = page.getByRole('button', { name: /Agregar marbete/i }).first();
    if (await addBtn.count()) {
      await addBtn.click();
      await page.waitForTimeout(700);
      await snap(page, path.join(screenshots, '04-marbetes-agregar.png'));
      await tick(1600);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
    }
    const bulkBtn = page.getByRole('button', { name: /Cargar marbetes/i }).first();
    if (await bulkBtn.count()) {
      await bulkBtn.click();
      await page.waitForTimeout(700);
      await snap(page, path.join(screenshots, '05-marbetes-cargar.png'));
      await tick(1600);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
    }

    await page.goto(`${base}/asociar`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(700);
    await snap(page, path.join(screenshots, '06-asociar-sin-asignar.png'));
    await tick(1600);
    const assignedTab = page.getByTestId('tab-assigned');
    if (await assignedTab.count()) {
      await assignedTab.click();
      await page.waitForTimeout(900);
      await snap(page, path.join(screenshots, '07-asociar-asignados.png'));
      await tick(1600);
      await page.getByTestId('tab-unassigned').click();
      await page.waitForTimeout(500);
    }

    await page.goto(`${base}/dispositivos`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(700);
    await snap(page, path.join(screenshots, '08-dispositivos.png'));
    await tick(1600);
    const registerBtn = page.getByRole('button', { name: /Registrar dispositivo/i }).first();
    if (await registerBtn.count()) {
      await registerBtn.click();
      await page.waitForTimeout(700);
      await snap(page, path.join(screenshots, '09-dispositivos-registrar.png'));
      await tick(1600);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(500);
    }
    const reqTab = page.getByTestId('tab-solicitudes');
    if (await reqTab.count()) {
      await reqTab.click();
      await page.waitForTimeout(1200);
      await snap(page, path.join(screenshots, '10-dispositivos-solicitudes.png'));
      await tick(1800);
    }

    await page.goto(`${base}/notificaciones`, { waitUntil: 'networkidle' });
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

    await page.goto(`${base}/audit`, { waitUntil: 'networkidle' });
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

    await page.goto(`${base}/dashboard`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1400);

    const videoPath = await finishVideo(page);
    if (!videoPath) throw new Error('Playwright did not produce a video');
    const finalVideo = path.join(videos, 'recorrido-con-puntero.webm');
    await rename(videoPath, finalVideo);
    videoMoved = true;
    const videoStat = await stat(finalVideo);
    if (videoStat.size < 100 * 1024) throw new Error(`Recorded video is too small: ${videoStat.size} bytes`);

    // Navegación móvil (contexto aparte, sin video)
    const storage = await context.storageState();
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: storage, locale: 'es-MX' });
    try {
      const mp = await mobile.newPage();
      await mp.goto(`${base}/dashboard`, { waitUntil: 'networkidle' });
      await mp.getByTestId('mobile-nav-trigger').click();
      await mp.waitForTimeout(600);
      await snap(mp, path.join(screenshots, '15-menu-movil.png'));
    } finally {
      await mobile.close();
    }

    await buildManual(dir);
  } finally {
    if (page && !videoMoved) {
      try {
        const unfinishedVideo = await finishVideo(page);
        if (unfinishedVideo) await rename(unfinishedVideo, path.join(videos, 'recorrido-con-puntero.webm'));
      } catch {}
    }
    if (browser) await browser.close().catch(() => {});
    for (const child of children) await stopGroup(child);
  }
}
