import { describe, expect, it } from 'vitest';
import { DEFAULT_RETRY_POLICY, isRetryableStatus, parseRetryAfter, retryDelay } from './retry.ts';

const policy = DEFAULT_RETRY_POLICY;
// 2026-12-01T00:00:00Z, a fixed instant for HTTP-date arithmetic.
const now = Date.UTC(2026, 11, 1);

describe('isRetryableStatus', () => {
  it.each([429, 500, 502, 503, 599])('retries %i', (status) => {
    expect(isRetryableStatus(status)).toBe(true);
  });

  it.each([200, 301, 400, 403, 404, 410, 600])('does not retry %i', (status) => {
    expect(isRetryableStatus(status)).toBe(false);
  });
});

describe('parseRetryAfter', () => {
  it('reads whole seconds', () => {
    expect(parseRetryAfter('7', now)).toBe(7000);
    expect(parseRetryAfter(' 0 ', now)).toBe(0);
  });

  it('reads an HTTP date against the given wall time', () => {
    expect(parseRetryAfter('Tue, 01 Dec 2026 00:00:30 GMT', now)).toBe(30_000);
  });

  it('asks for no wait when the date has passed', () => {
    expect(parseRetryAfter('Mon, 30 Nov 2026 23:59:00 GMT', now)).toBe(0);
  });

  it.each([null, '', '1.5', '-3', 'soon', 'Tue, 01 Dec 2026 00:00:30', '2026-12-01T00:00:30Z'])(
    'ignores %j',
    (value) => {
      expect(parseRetryAfter(value, now)).toBeUndefined();
    },
  );
});

describe('retryDelay', () => {
  it('doubles from the base delay when the server names no wait', () => {
    expect([1, 2, 3].map((attempt) => retryDelay(policy, attempt, 503, undefined))).toEqual([
      1000, 2000, 4000,
    ]);
  });

  it('stops after maxAttempts attempts in all', () => {
    expect(retryDelay(policy, policy.maxAttempts, 503, undefined)).toBeNull();
  });

  it('honours the server wait exactly, even when it is shorter than the backoff', () => {
    expect(retryDelay(policy, 3, 429, 250)).toBe(250);
    expect(retryDelay(policy, 1, 429, 9000)).toBe(9000);
  });

  it('gives up rather than wait longer than maxDelayMs', () => {
    expect(retryDelay(policy, 1, 429, policy.maxDelayMs + 1)).toBeNull();
    expect(retryDelay(policy, 1, 429, policy.maxDelayMs)).toBe(policy.maxDelayMs);
  });

  it('caps the doubling at maxDelayMs', () => {
    const long = { maxAttempts: 20, baseDelayMs: 1000, maxDelayMs: 5000 };
    expect(retryDelay(long, 10, 500, undefined)).toBe(5000);
  });

  it('never retries a status that cannot improve', () => {
    expect(retryDelay(policy, 1, 404, 1000)).toBeNull();
  });
});
