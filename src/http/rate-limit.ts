const WINDOW_MS = 60_000;

export type RateLimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface RateLimiter {
  check(nowMs?: number): RateLimitResult;
}

/** Process-wide fixed-window per-minute request limiter for HTTP mode (ADR-009 §4.4). */
export function createRateLimiter(maxPerMinute: number): RateLimiter {
  let windowStart = 0;
  let count = 0;

  return {
    check(nowMs = Date.now()): RateLimitResult {
      if (nowMs - windowStart >= WINDOW_MS) {
        windowStart = nowMs;
        count = 0;
      }
      if (count >= maxPerMinute) {
        const remainingMs = Math.max(1, windowStart + WINDOW_MS - nowMs);
        return { allowed: false, retryAfterSeconds: Math.ceil(remainingMs / 1000) };
      }
      count += 1;
      return { allowed: true };
    },
  };
}
