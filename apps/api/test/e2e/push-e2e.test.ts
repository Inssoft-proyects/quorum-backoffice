import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

// The harness drives the LTI portal (a sibling repository) to resolve the push
// audience. The push audience surface only exists on the portal branch that
// publishes occurrences + audiences (checked out as `.wt/cursos-alumno`), so a
// portal checkout without it reports the suite as skipped instead of failing on
// a missing migration.
const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const PORTAL_CANDIDATES: string[] = [
  process.env['PORTAL_API_ROOT'] ?? '',
  path.join(REPO_ROOT, '.wt/cursos-alumno/apps/portal-api'),
  path.join(REPO_ROOT, 'quorum-jitsi/apps/portal-api'),
].filter((candidate) => candidate.length > 0);
const PORTAL_ROOT = PORTAL_CANDIDATES.find((candidate) =>
  existsSync(path.join(candidate, 'migrations/007_push_audiences.sql')),
);
const PORTAL_AVAILABLE = PORTAL_ROOT !== undefined;

function runHarness(): any {
  const script = path.resolve(__dirname, '../../scripts/e2e/push-e2e.ts');
  let output: string;
  try {
    output = execFileSync(process.execPath, ['--import', 'tsx', script], { encoding: 'utf8', timeout: 300_000, maxBuffer: 10 * 1024 * 1024 });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: Buffer | string; stdout?: Buffer | string };
    const stderr = failure.stderr?.toString().trim();
    const stdout = failure.stdout?.toString().trim();
    throw new Error(stderr || stdout || failure.message || 'push E2E harness failed');
  }
  const line = output.trim().split('\n').filter((entry: string) => entry.startsWith('{')).pop();
  if (!line) throw new Error('push E2E harness did not print its JSON summary');
  return JSON.parse(line);
}

(PORTAL_AVAILABLE ? describe : describe.skip)('real push end-to-end acceptance', () => {
  it('delivers exactly once to the resolved section audience using a private string-only payload', async () => {
    const result = runHarness();

    expect(result.recipientsEligible).toBe(1);
    expect(result.recipientsSent).toBe(2);
    expect(result.messagesReceivedByStub).toBe(2);
    expect(result.messagesReceivedByStub).toBe(result.audiences.section.eligible.length * 2);
    expect(result.audiences.section.restriction).toBe('section');
    expect(result.audiences.section.unresolved_restriction).toBe(false);
    // The portal reports canvas_user_id as a string because it is a BIGINT.
    expect(result.audiences.section.eligible.map((student: { canvas_user_id: string }) => student.canvas_user_id)).toEqual(['700001']);
    expect(result.audiences.unresolved.restriction).toBe('unresolved');
    expect(result.audiences.unresolved.unresolved_restriction).toBe(true);
    expect(result.audiences.unresolved.eligible).toEqual([]);
    expect(result.excludedCounts).toEqual({ unresolved_restriction: 1, outside_section: 1 });
    expect(result.messagesReceivedByStub).toBe(result.audiences.unresolved.eligible.length + 2);
    expect(result.jobs).toHaveLength(4);
    expect(result.jobs).toEqual(expect.arrayContaining([
      { occurrence_id: 'acceptance-section', notice_type: 'class_created', state: 'done' },
      { occurrence_id: 'acceptance-section', notice_type: 'class_reminder', state: 'done' },
      { occurrence_id: 'acceptance-unresolved', notice_type: 'class_created', state: expect.stringMatching(/^(done|failed|invalidated)$/) },
      { occurrence_id: 'acceptance-unresolved', notice_type: 'class_reminder', state: expect.stringMatching(/^(done|failed|invalidated)$/) },
    ]));

    const message = result.firstReminderMessage;
    expect(Object.values(message.data).every((value) => typeof value === 'string')).toBe(true);
    expect(message.android.notification.channel_id).toBe('inec_class_reminders');
    expect(message.android.ttl).toMatch(/^\d+s$/);
    expect(message.apns.headers['apns-expiration']).toMatch(/^\d+$/);
    expect(message.notification.body).not.toMatch(/student|student name|matr[ií]cula|email|qr|conference|credential/i);
    const serialized = JSON.stringify(message);
    expect(serialized).not.toMatch(/Push E2E Student|Excluded Student|Unresolved Student|push-e2e@example\.invalid|excluded@example\.invalid|unresolved@example\.invalid|@example\.invalid|700001|700002|700003|matricula|qr|conference|credential/i);
    expect(['Tu clase comienza pronto', 'Tu clase comienza en 10 minutos.']).toContain(message.notification.body);

    expect(result.deliveries).toHaveLength(2);
    expect(result.deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        environment: 'acceptance',
        notice_type: 'class_created',
        outcome: 'sent',
        occurrence_id: 'acceptance-section',
        installation_id: expect.any(String),
        version: 1,
      }),
      expect.objectContaining({
        environment: 'acceptance',
        notice_type: 'class_reminder',
        outcome: 'sent',
        occurrence_id: 'acceptance-section',
        installation_id: expect.any(String),
        version: 1,
      }),
    ]));
  });
});
