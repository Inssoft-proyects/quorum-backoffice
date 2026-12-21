/**
 * generate-surface-specs — writes the curated, per-surface OpenAPI documents
 * that the public Swagger UI surfaces serve.
 *
 * Delivery pattern (see RUNBOOK.md § "Swagger / OpenAPI surfaces"):
 *
 *   repo spec (versioned)  →  /opt/quorum-backoffice/docs/<surface>/openapi.yaml
 *                          →  nginx `location /<surface>/` with `root /opt/...`
 *                          →  https://backoffice.inecuni.com/<surface>/
 *
 * Each surface owns exactly one spec covering its paths, so a reader sees the
 * contract of that surface and not the whole API. The document is generated
 * from the running code instead of hand-maintained, so it cannot drift from the
 * routes it describes.
 *
 * Run via:
 *   npm run openapi:surfaces --workspace @quorum-backoffice/api
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { buildApp } from '../src/app';

const TEST_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  API_PORT: '3099',
  API_HOST: '127.0.0.1',
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:65535/test',
  REDIS_URL: 'redis://127.0.0.1:65535',
  OTP_SERVICE_URL: 'http://127.0.0.1:65535',
  OTP_SERVICE_TOKEN: 'test-otp-token-1234567890',
  CANVAS_PORTAL_API_URL: 'http://127.0.0.1:65535',
  CANVAS_PORTAL_API_TOKEN: 'test-canvas-token-1234567890',
  SESSION_SECRET: 'a'.repeat(64),
  SESSION_TTL_SECONDS: '3600',
};

interface SurfaceSpec {
  /** Directory name under `docs/<surface>/` and URL segment. */
  surface: string;
  /** Versioned file name inside `apps/api/docs/openapi/`. */
  file: string;
  /** Path prefixes this surface documents. */
  prefixes: string[];
  title: string;
  description: string;
}

const SURFACES: SurfaceSpec[] = [
  {
    surface: 'device-requests',
    file: 'device-requests.openapi.yaml',
    prefixes: ['/api/v1/mfa/device-requests'],
    title: 'Quorum — Solicitudes de autorización de dispositivo (API)',
    description:
      'Contrato aprobado del flujo de solicitudes de dispositivo: alta del alumno, consulta del estado, cola del backoffice y decisión (aprobar/rechazar).',
  },
  {
    surface: 'push',
    file: 'push.openapi.yaml',
    prefixes: ['/api/v1/push/installations', '/api/v1/push/notices'],
    title: 'Quorum — Notificaciones push (registro de instalaciones y avisos inmediatos)',
    description:
      'Registro y baja de instalaciones push (FCM) para una sesión MFA vigente con dispositivo autorizado, y envío inmediato de avisos push con bearer token (TOKEN_BEARER_PUSH) o cookie de sesión MFA.',
  },
];

type OpenApiDoc = {
  info?: Record<string, unknown>;
  paths?: Record<string, unknown>;
  tags?: unknown[];
  [key: string]: unknown;
};

async function main(): Promise<void> {
  const app = await buildApp({ config: TEST_ENV });
  try {
    await app.ready();
    const doc = (app as unknown as { swagger: () => OpenApiDoc }).swagger();
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const outDir = path.resolve(__dirname, '..', 'docs', 'openapi');
    await fs.mkdir(outDir, { recursive: true });

    for (const surface of SURFACES) {
      const paths: Record<string, unknown> = {};
      for (const [routePath, item] of Object.entries(doc.paths ?? {})) {
        if (surface.prefixes.some((prefix) => routePath.startsWith(prefix))) {
          paths[routePath] = item;
        }
      }
      if (Object.keys(paths).length === 0) {
        throw new Error(
          `surface '${surface.surface}' matched no paths for prefixes ${surface.prefixes.join(', ')}`,
        );
      }

      const surfaceDoc: OpenApiDoc = {
        ...doc,
        info: {
          ...(doc.info ?? {}),
          title: surface.title,
          description: surface.description,
        },
        paths,
      };

      const outPath = path.join(outDir, surface.file);
      const yaml = stringify(surfaceDoc, { lineWidth: 120 });
      await fs.writeFile(outPath, yaml, 'utf8');
      // eslint-disable-next-line no-console
      console.warn(
        `wrote ${outPath} (${Object.keys(paths).length} paths, ${yaml.length} bytes)`,
      );
    }
  } finally {
    await app.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.error('surface_specs_failed', error);
    process.exitCode = 1;
  });
}
