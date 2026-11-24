#!/usr/bin/env tsx
/**
 * Mock quorum-otp service (HMAC plane) for local end-to-end runs.
 *
 * The sibling `mock-otp-service.ts` speaks the Bearer plane used by the
 * web Playwright runs. The BACKOFFICE API talks to quorum-otp with the
 * HMAC service-token plane (`Authorization: HMAC <name> <ts> <sig>`,
 * see `apps/api/src/services/otp-client.ts`), so this mock accepts that
 * header and answers the two endpoints the API uses:
 *
 *   POST /v1/otps        → issues a deterministic token (`123456`).
 *   POST /v1/otps/verify → answers `200 { valid: true, otp_id }` for
 *                          any code, which is exactly the shape the
 *                          OtpClient treats as "the OTP is valid".
 *
 * It never validates the signature: it exists to let a local end-to-end
 * run exercise the real HTTP surface of the API (routing, cookies,
 * sessions, rate limits, database writes) without a live quorum-otp.
 *
 * Run via: tsx apps/api/scripts/mock-otp-service-hmac.ts (development only).
 * Env: MOCK_OTP_HMAC_PORT (default 18081), MOCK_OTP_HMAC_CODE (default 123456).
 */
import http from 'node:http';

const PORT = Number(process.env['MOCK_OTP_HMAC_PORT'] ?? 18081);
const CODE = process.env['MOCK_OTP_HMAC_CODE'] ?? '123456';

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += String(c)));
  req.on('end', () => {
    const auth = req.headers['authorization'] ?? '';
    if (!auth.startsWith('HMAC ')) {
      res.statusCode = 401;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/otps') {
      const parsed = JSON.parse(body) as { subject: string; scope: string };
      res.statusCode = 201;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: 'mock-otp-id',
          token: CODE,
          subject: parsed.subject,
          scope: parsed.scope,
          ttl_seconds: 300,
          attempts_remaining: 5,
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/otps/verify') {
      const parsed = JSON.parse(body) as { subject: string; scope: string; code: string };
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          valid: true,
          otp_id: `mock-otp-${parsed.scope}-${parsed.subject}`,
          consumed_at: new Date().toISOString(),
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'not_found' }));
  });
});

server.listen(PORT, '127.0.0.1', () => {
  // eslint-disable-next-line no-console
  console.log(`mock-otp-service-hmac listening on http://127.0.0.1:${PORT} (code ${CODE})`);
});
