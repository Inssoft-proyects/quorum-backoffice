/**
 * Enrollment chain derivation and verification (odd/tasks/device-enrollment-registro.md D2/S7).
 *
 * The administrator presents a QR. What the QR carries is NOT a bearer token
 * stored anywhere: it is a chain derived on the fly for a 5-minute window,
 * bound to (`registro_id`, `nonce`) and signed with a server secret. The
 * registro row keeps the nonce; nothing keeps the chain.
 *
 * Properties this module guarantees:
 *
 *   - The window is aligned on the SERVER clock (`exp` is a multiple of the
 *     step), so every server instance derives the same chain for the same
 *     instant and the client's clock never decides validity.
 *   - One window of grace lets a scan performed just before a rotation be
 *     redeemed just after it, without widening the authority beyond one step.
 *   - A chain for a window further in the future than the current one is
 *     rejected, so a leaked chain cannot buy extra time.
 *   - Revocation is NOT handled here: the caller checks `revoked_at` on the
 *     registro row. This module only answers "is this chain authentic and
 *     current for this registro".
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Length of a chain window, in seconds (S7: 5 minutes). */
export const CHAIN_WINDOW_SECONDS = 300;

/**
 * Tolerance applied after a window closes, so a scan that crossed the
 * boundary is not rejected (D2).
 */
export const CHAIN_GRACE_SECONDS = 60;

/** Wire version of the chain format. Bumping it invalidates older chains. */
export const CHAIN_VERSION = 'v1';

const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const EXP_PATTERN = /^\d{1,12}$/;

/**
 * End of the window that contains `nowMs`, in epoch seconds, aligned on
 * {@link CHAIN_WINDOW_SECONDS}.
 */
export function currentWindowExp(nowMs: number): number {
  const nowSeconds = Math.floor(nowMs / 1000);
  return (Math.floor(nowSeconds / CHAIN_WINDOW_SECONDS) + 1) * CHAIN_WINDOW_SECONDS;
}

function deriveKey(secret: string, registroId: string, nonce: string): Buffer {
  return createHmac('sha256', secret).update(`${registroId}:${nonce}`, 'utf8').digest();
}

function chainDigest(
  secret: string,
  registroId: string,
  nonce: string,
  exp: number,
): string {
  return createHmac('sha256', deriveKey(secret, registroId, nonce))
    .update(`${registroId}.${exp}`, 'utf8')
    .digest('hex');
}

/** Derives the chain for one window of one registro. */
export function deriveChain(input: {
  secret: string;
  registroId: string;
  nonce: string;
  exp: number;
}): string {
  const digest = chainDigest(input.secret, input.registroId, input.nonce, input.exp);
  return `${CHAIN_VERSION}.${input.exp}.${digest}`;
}

export type ChainRejectionReason = 'malformed' | 'expired' | 'future' | 'mismatch';

export type ChainVerification =
  | { ok: true; exp: number }
  | { ok: false; reason: ChainRejectionReason };

/**
 * Verifies a chain against the registro it claims to belong to.
 *
 * The rejection reason is a category, never the raw chain: the caller maps it
 * to `deny.cadena_invalida` and the client re-scans.
 */
export function verifyChain(input: {
  chain: string;
  secret: string;
  registroId: string;
  nonce: string;
  nowMs: number;
  graceSeconds?: number;
}): ChainVerification {
  const parts = input.chain.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };

  const [version, expPart, digest] = parts as [string, string, string];
  if (version !== CHAIN_VERSION) return { ok: false, reason: 'malformed' };
  if (!EXP_PATTERN.test(expPart)) return { ok: false, reason: 'malformed' };
  if (!DIGEST_PATTERN.test(digest)) return { ok: false, reason: 'malformed' };

  const exp = Number(expPart);
  const graceMs = (input.graceSeconds ?? CHAIN_GRACE_SECONDS) * 1000;

  // A chain can never be valid for longer than the window it was derived for.
  if (exp * 1000 + graceMs < input.nowMs) return { ok: false, reason: 'expired' };

  // Nor can it belong to a window the server has not reached yet.
  if (exp > currentWindowExp(input.nowMs)) return { ok: false, reason: 'future' };

  const expected = chainDigest(input.secret, input.registroId, input.nonce, exp);
  const provided = Buffer.from(digest, 'hex');
  const computed = Buffer.from(expected, 'hex');
  if (provided.length !== computed.length) return { ok: false, reason: 'mismatch' };
  if (!timingSafeEqual(provided, computed)) return { ok: false, reason: 'mismatch' };

  return { ok: true, exp };
}
