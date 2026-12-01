/** How often and how long a request is retried. */
export interface RetryPolicy {
  /** Attempts in all, the first included. */
  readonly maxAttempts: number;
  /** The wait before the second attempt when the server names none; it doubles each time. */
  readonly baseDelayMs: number;
  /** The longest wait. A server that asks for longer is not retried. */
  readonly maxDelayMs: number;
}

/** Four attempts, waiting 1, 2 and 4 seconds unless the server says otherwise, never over a minute. */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 1000,
  maxDelayMs: 60_000,
};

/** Whether a status may succeed on a later try: 429 (too many requests) and every 5xx. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * The wait a `Retry-After` header asks for, in milliseconds: either a whole number of seconds or
 * an HTTP date, read against `nowEpochMs` (a date in the past asks for no wait). Undefined when the
 * header is absent or is neither form.
 */
export function parseRetryAfter(value: string | null, nowEpochMs: number): number | undefined {
  if (value === null) {
    return undefined;
  }
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    return Number(text) * 1000;
  }
  // An HTTP date always names a weekday and GMT; requiring both keeps loose strings out.
  if (!/^[A-Za-z]{3}, .* GMT$/.test(text)) {
    return undefined;
  }
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowEpochMs);
}

/**
 * The wait before the next attempt after attempt number `attempt` (counting from 1) ended with
 * `status`, or null when the request must not be retried: the status is not retryable, the
 * attempts are used up, or the server asked for a wait longer than `maxDelayMs`. A server's wait
 * is honoured exactly; without one the wait doubles from `baseDelayMs`, capped at `maxDelayMs`.
 */
export function retryDelay(
  policy: RetryPolicy,
  attempt: number,
  status: number,
  retryAfterMs: number | undefined,
): number | null {
  if (!isRetryableStatus(status) || attempt >= policy.maxAttempts) {
    return null;
  }
  if (retryAfterMs !== undefined) {
    return retryAfterMs > policy.maxDelayMs ? null : retryAfterMs;
  }
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
}
