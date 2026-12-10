/**
 * Redis-backed counter for login rate limiting.
 *
 * Pattern: INCR a key on each attempt; if the result is 1 (first hit),
 * set the TTL to the window. Once the counter exceeds `max`, the call is
 * rejected until the window expires.
 *
 * The key namespacing is `login_attempts:<email-lowercased>` so two
 * different users on the same IP don't share a budget.
 */
export interface RedisLike {
  incr(key: string): Promise<number>;
  expire(key: string, ttlSeconds: number): Promise<number>;
  /** Optional: returns remaining TTL in seconds. -1 if no TTL, -2 if missing. */
  ttl?(key: string): Promise<number>;
  del(key: string): Promise<number>;
}

export interface RateLimitResult {
  ok: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export async function hitLoginRateLimit(
  redis: RedisLike,
  email: string,
  max: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  const key = `login_attempts:${email.toLowerCase()}`;
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, windowSeconds);
  if (count > max) {
    let retryAfterSeconds = windowSeconds;
    if (typeof redis.ttl === 'function') {
      const ttl = await redis.ttl(key);
      if (ttl > 0) retryAfterSeconds = ttl;
    }
    return { ok: false, remaining: 0, retryAfterSeconds };
  }
  return { ok: true, remaining: max - count, retryAfterSeconds: 0 };
}

export async function resetLoginRateLimit(redis: RedisLike, email: string): Promise<void> {
  await redis.del(`login_attempts:${email.toLowerCase()}`);
}

// ---------------------------------------------------------------------------
// Generic Redis-backed limiter (device-request surface)
// ---------------------------------------------------------------------------

/**
 * The outcome of a limiter hit. `ok: false` means the caller exceeded
 * the budget; `retryAfterSeconds` is the remaining TTL of the window.
 */
export interface RateLimitDecision {
  ok: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Counter-based limiter over an arbitrary key. Same shape as the login
 * limiter (INCR + first-hit EXPIRE) but parameterized by key so the
 * device-request surface can key on the marbete hash and on the client
 * IP.
 *
 * The key is namespaced by the caller; this helper only owns the
 * counter semantics.
 */
export async function hitRateLimit(
  redis: RedisLike,
  key: string,
  max: number,
  windowSeconds: number,
): Promise<RateLimitDecision> {
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, windowSeconds);
  if (count > max) {
    let retryAfterSeconds = windowSeconds;
    if (typeof redis.ttl === 'function') {
      const ttl = await redis.ttl(key);
      if (ttl > 0) retryAfterSeconds = ttl;
    }
    return { ok: false, remaining: 0, retryAfterSeconds };
  }
  return { ok: true, remaining: max - count, retryAfterSeconds: 0 };
}

/**
 * Rate-limit keys for the student-facing device-request surface.
 *
 * The budget is charged on TWO independent keys:
 *
 *   - `serial:<serial_number>` — one budget per DEVICE, so a single device
 *     cannot flood the queue with requests (S12: 5 per minute).
 *   - `ip:<addr>` — one budget per client address, so a leaked marbete code
 *     cannot be sprayed from many devices (S12: 20 per minute).
 *
 * The serial is not a secret (it is the device's printed identifier and it is
 * compared against MFA in the clear), so it may key the counter. The marbete
 * code never appears here: it is hashed before it reaches any key.
 *
 * The two budgets are SEPARATE (the caller applies one maximum per scope): a
 * classroom full of students behind the same NAT shares the IP budget, so the
 * IP maximum has to be larger than the per-serial one.
 */
export function deviceRequestRateLimitKeys(args: {
  serialNumber: string;
  ip: string | null;
}): { key: string; scope: 'serial' | 'ip' }[] {
  return [
    { key: `mfa_device_request:serial:${args.serialNumber}`, scope: 'serial' },
    { key: `mfa_device_request:ip:${args.ip ?? 'unknown'}`, scope: 'ip' },
  ];
}

/**
 * Key of the read budget of `GET /api/v1/mfa/device-requests/{id}` (S12: 60
 * requests per minute per client address).
 */
export function deviceRequestStateRateLimitKey(ip: string | null): string {
  return `mfa_device_request_state:ip:${ip ?? 'unknown'}`;
}
