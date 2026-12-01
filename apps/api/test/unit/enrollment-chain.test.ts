/**
 * Unit tests for the enrollment chain (D2/S7).
 *
 * The chain is the ONLY authorization the two no-session redemptions carry,
 * and the SERVER decides its validity: the window is aligned on the server
 * clock, one window of grace lets a scan that happened at the boundary
 * through, and a forged or stale chain is rejected without revealing which
 * part failed beyond the reason category.
 */
import {
  CHAIN_WINDOW_SECONDS,
  CHAIN_GRACE_SECONDS,
  currentWindowExp,
  deriveChain,
  verifyChain,
} from '../../src/lib/enrollment-chain';

const SECRET = 'test-secret';
const REGISTRO_ID = '11111111-1111-1111-1111-111111111111';
const NONCE = 'nonce-abc';

// A fixed instant inside a window, so the test never depends on wall time.
const BASE_MS = 1_780_000_000_000;

describe('enrollment chain', () => {
  it('accepts a chain derived for the current window', () => {
    const exp = currentWindowExp(BASE_MS);
    const chain = deriveChain({ secret: SECRET, registroId: REGISTRO_ID, nonce: NONCE, exp });

    const result = verifyChain({
      chain,
      secret: SECRET,
      registroId: REGISTRO_ID,
      nonce: NONCE,
      nowMs: BASE_MS,
    });

    expect(result).toEqual({ ok: true, exp });
  });

  it('aligns the window end on the 5-minute step, never on the issuance instant', () => {
    const midWindow = Math.floor(BASE_MS / 1000) * 1000;
    const offsetMs = 90_000;

    expect(currentWindowExp(midWindow)).toBe(currentWindowExp(midWindow + offsetMs));
    expect(currentWindowExp(midWindow) % CHAIN_WINDOW_SECONDS).toBe(0);
    expect(currentWindowExp(midWindow) * 1000).toBeGreaterThan(midWindow);
    expect(currentWindowExp(midWindow) * 1000).toBeLessThanOrEqual(
      midWindow + CHAIN_WINDOW_SECONDS * 1000,
    );
  });

  it('rotates: the next window produces a different chain from the same nonce', () => {
    const first = deriveChain({
      secret: SECRET,
      registroId: REGISTRO_ID,
      nonce: NONCE,
      exp: currentWindowExp(BASE_MS),
    });
    const second = deriveChain({
      secret: SECRET,
      registroId: REGISTRO_ID,
      nonce: NONCE,
      exp: currentWindowExp(BASE_MS) + CHAIN_WINDOW_SECONDS,
    });

    expect(second).not.toBe(first);
  });

  it('accepts the previous window inside the grace period (D2)', () => {
    const previousExp = currentWindowExp(BASE_MS) - CHAIN_WINDOW_SECONDS;
    const chain = deriveChain({
      secret: SECRET,
      registroId: REGISTRO_ID,
      nonce: NONCE,
      exp: previousExp,
    });

    // The previous window ended exactly when the current one began; 59 s
    // later it is still inside the 60 s grace.
    const atBoundaryMs = previousExp * 1000 + (CHAIN_GRACE_SECONDS - 1) * 1000;
    expect(
      verifyChain({
        chain,
        secret: SECRET,
        registroId: REGISTRO_ID,
        nonce: NONCE,
        nowMs: atBoundaryMs,
      }),
    ).toEqual({ ok: true, exp: previousExp });
  });

  it('rejects the previous window once the grace period is over', () => {
    const previousExp = currentWindowExp(BASE_MS) - CHAIN_WINDOW_SECONDS;
    const chain = deriveChain({
      secret: SECRET,
      registroId: REGISTRO_ID,
      nonce: NONCE,
      exp: previousExp,
    });

    const afterGraceMs = previousExp * 1000 + (CHAIN_GRACE_SECONDS + 1) * 1000;
    expect(
      verifyChain({
        chain,
        secret: SECRET,
        registroId: REGISTRO_ID,
        nonce: NONCE,
        nowMs: afterGraceMs,
      }),
    ).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects a chain whose window is further in the future than one window', () => {
    const farExp = currentWindowExp(BASE_MS) + CHAIN_WINDOW_SECONDS * 2;
    const chain = deriveChain({ secret: SECRET, registroId: REGISTRO_ID, nonce: NONCE, exp: farExp });

    expect(
      verifyChain({
        chain,
        secret: SECRET,
        registroId: REGISTRO_ID,
        nonce: NONCE,
        nowMs: BASE_MS,
      }),
    ).toEqual({ ok: false, reason: 'future' });
  });

  it('rejects a tampered digest, a foreign registro and a foreign nonce', () => {
    const exp = currentWindowExp(BASE_MS);
    const chain = deriveChain({ secret: SECRET, registroId: REGISTRO_ID, nonce: NONCE, exp });
    const [version, expPart, digest] = chain.split('.');
    const flipped = `${digest!.slice(0, -1)}${digest!.endsWith('a') ? 'b' : 'a'}`;

    expect(
      verifyChain({
        chain: `${version}.${expPart}.${flipped}`,
        secret: SECRET,
        registroId: REGISTRO_ID,
        nonce: NONCE,
        nowMs: BASE_MS,
      }),
    ).toEqual({ ok: false, reason: 'mismatch' });

    expect(
      verifyChain({
        chain,
        secret: SECRET,
        registroId: '22222222-2222-2222-2222-222222222222',
        nonce: NONCE,
        nowMs: BASE_MS,
      }),
    ).toEqual({ ok: false, reason: 'mismatch' });

    expect(
      verifyChain({
        chain,
        secret: SECRET,
        registroId: REGISTRO_ID,
        nonce: 'other-nonce',
        nowMs: BASE_MS,
      }),
    ).toEqual({ ok: false, reason: 'mismatch' });

    // A different server secret must not validate either.
    expect(
      verifyChain({
        chain,
        secret: 'rotated-secret',
        registroId: REGISTRO_ID,
        nonce: NONCE,
        nowMs: BASE_MS,
      }),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('rejects malformed chains without throwing', () => {
    const malformed = [
      '',
      'v1',
      'v1.',
      'v1.123',
      'v1.123.',
      'v2.123.abc',
      'v1.notanumber.abc',
      'v1.123.zzzz',
      'v1.123.' + 'a'.repeat(63),
      'v1.123.' + 'a'.repeat(65),
    ];

    for (const chain of malformed) {
      expect(
        verifyChain({
          chain,
          secret: SECRET,
          registroId: REGISTRO_ID,
          nonce: NONCE,
          nowMs: BASE_MS,
        }),
      ).toEqual({ ok: false, reason: 'malformed' });
    }
  });
});
