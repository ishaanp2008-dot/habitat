import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isUnderDomain, matchRate, TokenBucket } from './rate-limit.ts';

describe('TokenBucket', () => {
  it('lets the first request through and spaces the next ones by 1000 / rate ms', () => {
    const bucket = new TokenBucket(5);
    expect([0, 0, 0, 0].map((t) => bucket.take(t))).toEqual([0, 200, 400, 600]);
  });

  it('refills over time, so a request after the interval waits for nothing', () => {
    const bucket = new TokenBucket(1);
    expect(bucket.take(0)).toBe(0);
    expect(bucket.take(1000)).toBe(0);
    expect(bucket.take(1500)).toBe(500);
  });

  it('never stores more than its capacity, however long it sits idle', () => {
    const bucket = new TokenBucket(2, 3);
    expect([60_000, 60_000, 60_000, 60_000].map((t) => bucket.take(t))).toEqual([0, 0, 0, 500]);
  });

  it('reads a clock that steps back as the last time it was given', () => {
    const bucket = new TokenBucket(1);
    expect(bucket.take(10_000)).toBe(0);
    expect(bucket.take(0)).toBe(1000);
  });

  it('admits at most capacity + rate x seconds requests in any run of bookings', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.5, max: 20, noNaN: true }),
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.integer({ min: 0, max: 3000 }), { minLength: 1, maxLength: 40 }),
        (perSecond, capacity, gaps) => {
          const bucket = new TokenBucket(perSecond, capacity);
          let now = 0;
          const sendTimes = gaps.map((gap) => {
            now += gap;
            return now + bucket.take(now);
          });
          const first = sendTimes[0] ?? 0;
          const last = sendTimes[sendTimes.length - 1] ?? 0;
          // The clock never steps back here, so the booked send times never decrease.
          expect([...sendTimes].sort((a, b) => a - b)).toEqual(sendTimes);
          const allowed = capacity + ((last - first) * perSecond) / 1000;
          // Waits are rounded up to whole milliseconds, which only delays a send.
          expect(sendTimes.length).toBeLessThanOrEqual(allowed + 1e-9);
        },
      ),
      { seed: 20261202, numRuns: 200 },
    );
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses a rate of %s', (rate) => {
    expect(() => new TokenBucket(rate)).toThrow(RangeError);
  });

  it.each([0, 1.5])('refuses a capacity of %s', (capacity) => {
    expect(() => new TokenBucket(1, capacity)).toThrow(RangeError);
  });
});

describe('host rates', () => {
  it('counts a subdomain as under its domain and a look-alike as not', () => {
    expect(isUnderDomain('data.sec.gov', 'sec.gov')).toBe(true);
    expect(isUnderDomain('SEC.GOV', 'sec.gov')).toBe(true);
    expect(isUnderDomain('evilsec.gov', 'sec.gov')).toBe(false);
    expect(isUnderDomain('sec.gov.example.com', 'sec.gov')).toBe(false);
  });

  it('takes the longest matching host, else none', () => {
    const sec = { host: 'sec.gov', perSecond: 5 };
    const www = { host: 'www.sec.gov', perSecond: 2 };
    expect(matchRate('www.sec.gov', [sec, www])).toBe(www);
    expect(matchRate('www.sec.gov', [www, sec])).toBe(www);
    expect(matchRate('data.sec.gov', [sec, www])).toBe(sec);
    expect(matchRate('www.ecfr.gov', [sec, www])).toBeUndefined();
  });
});
