import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import Fastify from 'fastify';
import { Pool } from 'pg';
import { buildApp } from '../../src/app';
import { migrate } from '../../src/migrations';

const ROOT = path.resolve(__dirname, '../../../..');
// The audience source is the LTI portal, a sibling repository inside the same
// monorepo checkout. The push audience surface only exists on the portal branch
// that publishes occurrences + audiences, usually checked out as the
// `.wt/cursos-alumno` worktree; PORTAL_API_ROOT overrides the search.
const PORTAL_CANDIDATES: string[] = [
  process.env['PORTAL_API_ROOT'] ?? '',
  path.resolve(ROOT, '../.wt/cursos-alumno/apps/portal-api'),
  path.resolve(ROOT, '../quorum-jitsi/apps/portal-api'),
].filter((candidate) => candidate.length > 0);
const PORTAL_ROOT =
  PORTAL_CANDIDATES.find((candidate) =>
    existsSync(path.join(candidate, 'migrations/007_push_audiences.sql')),
  ) ?? PORTAL_CANDIDATES[0]!;
const PORTAL_MIGRATIONS = path.join(PORTAL_ROOT, 'migrations');
const BACKOFFICE_MIGRATIONS = path.join(ROOT, 'apps/api/migrations');
const PROJECT = 'push-acceptance-project';
const ENVIRONMENT = 'acceptance';
const ADMIN_TOKEN = 'push-acceptance-admin-token';
const INSTALLATION = '12345678901234567890123456789012';
const USER_ALLOWED = 700001;
const USER_OUTSIDE = 700002;
const USER_UNRESOLVED = 700003;

type StubMessage = Record<string, any>;
export interface PushE2ESummary {
  scenario: string;
  recipientsEligible: number;
  recipientsSent: number;
  messagesReceivedByStub: number;
  excludedCounts: Record<string, number>;
  firstReminderMessage: StubMessage;
  deliveries: Array<Record<string, unknown>>;
  jobs: Array<{ occurrence_id: string; notice_type: string; state: string }>;
  wallTimeMs: number;
}

function port(): number { return 55_000 + Math.floor(Math.random() * 8_000); }
function run(binary: string, args: string[], cwd = ROOT): string {
  return execFileSync(binary, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function start(binary: string, args: string[], cwd = ROOT): ChildProcess {
  const child = spawn(binary, args, { cwd, stdio: 'ignore' });
  child.on('error', () => undefined);
  return child;
}
async function waitFor(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('push acceptance timed out waiting for scheduler delivery');
}

export async function runPushE2E(): Promise<PushE2ESummary> {
  const started = Date.now();
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'push-e2e-'));
  const pgBin = '/usr/lib/postgresql/18/bin';
  const pgPort = port();
  const redisPort = port();
  const pgData = path.join(scratch, 'pg', 'data');
  const pgSocket = path.join(scratch, 'pg', 'sock');
  let redis!: ChildProcess;
  let backPool!: Pool;
  let portalPool!: Pool;
  let pgStarted = false;
  let portal: ReturnType<typeof Fastify> | undefined;
  let back: Awaited<ReturnType<typeof buildApp>> | undefined;
  let fcm: ReturnType<typeof Fastify> | undefined;
  try {
  await mkdir(path.dirname(pgData), { recursive: true });
  await mkdir(pgSocket, { recursive: true });
  run(path.join(pgBin, 'initdb'), ['-D', pgData, '-U', 'postgres', '--auth=trust']);
  pgStarted = true;
  run(path.join(pgBin, 'pg_ctl'), ['-D', pgData, '-o', `-k ${pgSocket} -p ${pgPort} -c listen_addresses=127.0.0.1`, '-l', path.join(scratch, 'pg.log'), 'start', '-w']);
  for (const db of ['push_backoffice', 'push_portal']) run(path.join(pgBin, 'createdb'), ['-h', '127.0.0.1', '-p', String(pgPort), '-U', 'postgres', db]);
  const backUrl = `postgresql://postgres@127.0.0.1:${pgPort}/push_backoffice`;
  const portalUrl = `postgresql://postgres@127.0.0.1:${pgPort}/push_portal`;
  redis = start('/usr/bin/redis-server', ['--bind', '127.0.0.1', '--port', String(redisPort), '--save', '', '--appendonly', 'no', '--dir', scratch]);
  backPool = new Pool({ connectionString: backUrl, max: 12 });
  portalPool = new Pool({ connectionString: portalUrl, max: 6 });
  const messages: StubMessage[] = [];
  let stubFailureStatus = 200;
  fcm = Fastify({ logger: false });
  // Fastify only parses JSON by default, so a form-encoded body would be rejected with
  // 415 before any handler runs. The real client posts the JWT bearer grant as a form.
  fcm.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => {
    try { done(null, Object.fromEntries(new URLSearchParams(body as string))); } catch (error) { done(error as Error, undefined); }
  });
  // The real client posts the JWT bearer grant as a form-encoded body, so the stub
  // must accept that content type or the exchange fails with 415 before any send.
  fcm.post('/token', async (request, reply) => {
    const contentType = String(request.headers['content-type'] ?? '');
    if (!contentType.includes('application/x-www-form-urlencoded')) {
      return reply.code(415).send({ error: 'unsupported_media_type' });
    }
    const body = request.body as Record<string, string>;
    if (!body.assertion || body.grant_type !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
      return reply.code(400).send({ error: 'invalid_grant' });
    }
    return reply.send({ access_token: 'local-stub-access', expires_in: 3600, token_type: 'Bearer' });
  });
  fcm.post('/v1/projects/:projectId/messages:send', async (request, reply) => {
    messages.push(request.body as StubMessage);
    if (stubFailureStatus !== 200) return reply.code(stubFailureStatus).send({ error: { status: 'UNAVAILABLE' } });
    return reply.send({ name: `projects/${PROJECT}/messages/${messages.length}` });
  });
    await fcm.listen({ host: '127.0.0.1', port: 0 });
    const fcmAddress = fcm.server.address();
    if (!fcmAddress || typeof fcmAddress === 'string') throw new Error('FCM stub did not bind');
    const fcmBase = `http://127.0.0.1:${fcmAddress.port}`;

    for (const filename of ['001_courses_users_schema.sql','002_canvas_sync_state.sql','003_users_sis_user_id.sql','004_course_events.sql','005_enrollments_canvas_state.sql','006_push_occurrences.sql','007_push_audiences.sql']) {
      await portalPool.query(await readFile(path.join(PORTAL_MIGRATIONS, filename), 'utf8'));
    }
    await portalPool.query(`INSERT INTO courses(id,name,term,status,canvas_id) VALUES ('c-10','Acceptance course','term','active','10'),('c-20','Unresolved course','term','active','20')`);
    for (const [id, canvasId] of [[1, USER_ALLOWED],[2, USER_OUTSIDE],[3, USER_UNRESOLVED]] as const) {
      await portalPool.query(`INSERT INTO users(id,iss,client_id,deployment_id,sub,canvas_id) VALUES($1,'https://canvas','acceptance','acceptance',$2,$3)`, [id,`canvas|${canvasId}`,canvasId]);
    }
    await portalPool.query(`INSERT INTO enrollments(user_id,course_id,role,status,canvas_state,canvas_section_id,canvas_group_ids,membership_resolved,section_membership_resolved,group_membership_resolved)
      VALUES (1,'c-10','Learner','active','active','20',ARRAY[]::text[],true,true,true),
             (2,'c-10','Learner','active','active','21',ARRAY[]::text[],true,true,true),
             (3,'c-20','Learner','active','active',NULL,ARRAY[]::text[],false,false,false)`);
    const occurrencesModule = await import(path.join(PORTAL_ROOT, 'src/push/occurrences.ts'));
    const audiencesModule = await import(path.join(PORTAL_ROOT, 'src/push/audiences.ts'));
    portal = Fastify({ logger: false });
    occurrencesModule.registerPushOccurrenceRoutes(portal, { pool: portalPool, adminToken: ADMIN_TOKEN });
    audiencesModule.registerPushAudienceRoutes(portal, { pool: portalPool, adminToken: ADMIN_TOKEN });
    const portalAddress = await portal.listen({ host: '127.0.0.1', port: 0 });

    const backMigration = await migrate({ pool: backPool, dir: BACKOFFICE_MIGRATIONS });
    if (!backMigration.applied.includes('0035_push_delivery_retries.sql')) throw new Error('Backoffice migrations did not include push delivery retry schema');
    const device = await backPool.query<{ id: number }>(`INSERT INTO dispositivos(serial_number,status,created_by)
      VALUES ('PUSH-E2E-DEVICE','active','push-acceptance') RETURNING id`);
    const deviceId = device.rows[0]!.id;
    const session = randomBytes(32).toString('base64url');
    await backPool.query(`INSERT INTO students_cache(canvas_user_id,full_name,email,is_active)
      VALUES ($1,'Push E2E Student','push-e2e@example.invalid',true),($2,'Excluded Student','excluded@example.invalid',true),($3,'Unresolved Student','unresolved@example.invalid',true)`, [USER_ALLOWED, USER_OUTSIDE, USER_UNRESOLVED]);
    await backPool.query(`INSERT INTO sessions(id,user_id,kind,canvas_user_id,device_id,expires_at)
      VALUES ($1,NULL,'student',$2,$3,now()+interval '1 hour'),($4,NULL,'student',$5,$6,now()+interval '1 hour'),($7,NULL,'student',$8,$9,now()+interval '1 hour')`,
      [session, USER_ALLOWED, deviceId, randomBytes(32).toString('base64url'), USER_OUTSIDE, deviceId, randomBytes(32).toString('base64url'), USER_UNRESOLVED, deviceId]);
    const keyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const credentials = JSON.stringify({ type: 'service_account', project_id: PROJECT, client_email: 'push-e2e@example.invalid', private_key: keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }) });
    Object.assign(process.env, {
      NODE_ENV: 'development', DATABASE_URL: backUrl, REDIS_URL: `redis://127.0.0.1:${redisPort}`,
      OTP_SERVICE_URL: `http://127.0.0.1:${port()}`, OTP_SERVICE_TOKEN: 'acceptance-otp-unused',
      SESSION_SECRET: randomBytes(32).toString('base64url'), CANVAS_PORTAL_API_URL: portalAddress,
      CANVAS_PORTAL_API_TOKEN: ADMIN_TOKEN, FCM_PROJECT_ID: PROJECT, FCM_ENVIRONMENT: ENVIRONMENT,
      FCM_SERVICE_ACCOUNT_JSON: credentials, FCM_OAUTH_URL: fcmBase, FCM_SEND_URL: fcmBase,
      PUSH_SCHEDULER_ENABLED: 'true', PUSH_SCHEDULER_POLL_INTERVAL_SECONDS: '1',
    });
    const { resetConfigForTests } = await import('../../src/config');
    resetConfigForTests();
    back = await buildApp();
    const backAddress = await back.listen({ host: '127.0.0.1', port: 0 });
    const registration = await fetch(`${backAddress}/api/v1/push/installations/${INSTALLATION}`, {
      method: 'PUT', headers: { cookie: `__Host-mfa_sid=${session}`, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'fcm', token: 'acceptance-fcm-token', platform: 'android' }),
    });
    if (registration.status !== 204) throw new Error(`Real installation registration failed with ${registration.status}`);
    // Add the out-of-section token through the same persisted contract; the scheduler must exclude it.
    await backPool.query(`INSERT INTO push_installations(installation_id,project_id,environment,fcm_token,platform,canvas_user_id,device_id,session_id,expires_at)
      VALUES ('abcdefghijklmnopqrstuvABCDEFGHIJ',$1,$2,'excluded-token','android',$3,$4,$5,now()+interval '1 hour'),
             ('mnopqrstuvABCDEFGHIJabcdefghijkl',$1,$2,'unresolved-token','android',$6,$4,$7,now()+interval '1 hour')`,
      [PROJECT, ENVIRONMENT, USER_OUTSIDE, deviceId, (await backPool.query<{ id: string }>('SELECT id FROM sessions WHERE canvas_user_id=$1',[USER_OUTSIDE])).rows[0]!.id,
       USER_UNRESOLVED, (await backPool.query<{ id: string }>('SELECT id FROM sessions WHERE canvas_user_id=$1',[USER_UNRESOLVED])).rows[0]!.id]);

    // Seed only after the scheduler and all installations are ready; the margin keeps scheduled_at briefly in the future.
    const startsAt = new Date(Date.now() + 603_000);
    const unresolvedStart = new Date(Date.now() + 603_000);
    await portalPool.query(`INSERT INTO push_occurrences(occurrence_id,course_id,source,source_id,starts_at,ends_at,all_day,context_code,section_id,group_id,status,version)
      VALUES ('acceptance-section','c-10','event','acceptance-section',$1::timestamptz,$1::timestamptz + interval '1 hour',false,'section_20','20',NULL,'confirmed',1),
             ('acceptance-unresolved','c-20','event','acceptance-unresolved',$2::timestamptz,$2::timestamptz + interval '1 hour',false,'section_99',NULL,NULL,'confirmed',1)`, [startsAt, unresolvedStart]);
    const sectionAudienceResponse = await fetch(`${portalAddress}/api/v1/push/audiences?course_id=10&occurrence_id=acceptance-section`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    const unresolvedAudienceResponse = await fetch(`${portalAddress}/api/v1/push/audiences?course_id=20&occurrence_id=acceptance-unresolved`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    const courseAudienceResponse = await fetch(`${portalAddress}/api/v1/push/audiences?course_id=10`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    if (!sectionAudienceResponse.ok || !unresolvedAudienceResponse.ok || !courseAudienceResponse.ok) throw new Error('Portal audience endpoint failed');
    const sectionAudience = await sectionAudienceResponse.json() as { restriction: string; unresolved_restriction: boolean; eligible: Array<{ canvas_user_id: string }> };
    const unresolvedAudience = await unresolvedAudienceResponse.json() as { restriction: string; unresolved_restriction: boolean; eligible: Array<{ canvas_user_id: string }> };
    const courseAudience = await courseAudienceResponse.json() as { eligible: Array<{ canvas_user_id: string }> };

    // Real app lifecycle creates the creation and reminder jobs for both seeded occurrences.
    try {
      // Wait until the scheduler has made all four durable jobs terminal so the reads below are stable.
      await waitFor(async () => {
        const rows = await backPool.query<{ state: string }>(`SELECT state FROM push_reminder_jobs WHERE occurrence_id IN ('acceptance-section','acceptance-unresolved')`);
        return rows.rows.length === 4 && rows.rows.every((row) => ['done','failed','invalidated'].includes(row.state));
      });
    } catch (error) {
      const jobs = (await backPool.query(`SELECT occurrence_id,state,scheduled_at FROM push_reminder_jobs ORDER BY occurrence_id`)).rows;
      const sends = (await backPool.query(`SELECT occurrence_id,outcome FROM push_deliveries ORDER BY occurrence_id`)).rows;
      throw new Error(`scheduler delivery timeout; jobs=${JSON.stringify(jobs)} deliveries=${JSON.stringify(sends)} messages=${messages.length}; ${error instanceof Error ? error.message : 'unknown'}`);
    }
    const deliveries = (await backPool.query(`SELECT environment,installation_id,occurrence_id,notice_type,version,outcome FROM push_deliveries ORDER BY occurrence_id`)).rows;
    const jobs = await backPool.query<{ occurrence_id: string; notice_type: string; state: string }>(`SELECT occurrence_id,notice_type,state FROM push_reminder_jobs WHERE occurrence_id IN ('acceptance-section','acceptance-unresolved') ORDER BY occurrence_id,notice_type`);
    if (jobs.rows.length !== 4 || jobs.rows.some((row) => !['done','failed','invalidated'].includes(row.state))) throw new Error(`expected all durable jobs terminal; jobs=${JSON.stringify(jobs.rows)}`);
    if (jobs.rows.find((row) => row.occurrence_id === 'acceptance-section' && row.notice_type === 'class_reminder')?.state !== 'done') throw new Error('section reminder notice job did not complete');
    if (deliveries.length !== 2 || deliveries.some((row) => row.occurrence_id !== 'acceptance-section')) throw new Error(`unexpected durable deliveries=${JSON.stringify(deliveries)}`);
    if (messages.length !== sectionAudience.eligible.length * 2 || unresolvedAudience.eligible.length !== 0 || !unresolvedAudience.unresolved_restriction) throw new Error('source audience and FCM message counts did not agree');
    if (stubFailureStatus !== 200) throw new Error('stub failure mode was unexpectedly enabled');
    return {
      scenario: 'real-portal-real-backoffice-real-scheduler-local-fcm',
      recipientsEligible: sectionAudience.eligible.length,
      recipientsSent: deliveries.filter((row) => row.outcome === 'sent').length,
      messagesReceivedByStub: messages.length,
      excludedCounts: {
        unresolved_restriction: Number(unresolvedAudience.unresolved_restriction && unresolvedAudience.eligible.length === 0),
        outside_section: Number(courseAudience.eligible.some((student) => student.canvas_user_id === String(USER_OUTSIDE)) && !deliveries.some((row) => row.installation_id === 'abcdefghijklmnopqrstuvABCDEFGHIJ')),
      },
      firstReminderMessage: (messages.find((entry) => entry.message?.data?.type === 'class_reminder') ?? messages[0])?.message,
      audiences: { section: sectionAudience, unresolved: unresolvedAudience },
      deliveries,
      jobs: jobs.rows,
      wallTimeMs: Date.now() - started,
    };
  } finally {
    if (back) await back.close().catch(() => undefined);
    if (portal) await portal.close().catch(() => undefined);
    await fcm?.close().catch(() => undefined);
    await backPool?.end().catch(() => undefined);
    await portalPool?.end().catch(() => undefined);
    if (redis && !redis.killed) {
      redis.kill('SIGTERM');
      try { await once(redis, 'exit'); } catch { /* process may already have exited */ }
    }
    if (pgStarted) {
      try { run(path.join(pgBin, 'pg_ctl'), ['-D', pgData, '-m', 'fast', 'stop', '-w']); } catch { /* best-effort cleanup */ }
    }
    if (process.env.PUSH_E2E_KEEP_SCRATCH !== '1') await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  runPushE2E().then((summary) => console.log(JSON.stringify(summary))).catch((error) => {
    console.error(error instanceof Error ? error.message : 'push_e2e_failed');
    process.exitCode = 1;
  });
}
