/**
 * A token bucket that hands out request slots in order. `take` books the next slot and returns how
 * long the caller must wait for it, so callers that arrive together are spaced out rather than
 * released at once. Time comes in as an argument (milliseconds on any monotonic scale), so the
 * bucket reads no clock and is fully determined by the times it is given.
 */
export class TokenBucket {
  readonly #perSecond: number;
  readonly #capacity: number;
  #tokens: number;
  #at: number | undefined;

  /**
   * A bucket that refills `perSecond` tokens a second up to `capacity`, starting full. Throws a
   * RangeError unless `perSecond` is a positive finite number and `capacity` an integer of at
   * least 1.
   */
  constructor(perSecond: number, capacity = 1) {
    if (!Number.isFinite(perSecond) || perSecond <= 0) {
      throw new RangeError(
        `a rate must be a positive number of requests a second: ${String(perSecond)}`,
      );
    }
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError(`a bucket holds at least one token: ${String(capacity)}`);
    }
    this.#perSecond = perSecond;
    this.#capacity = capacity;
    this.#tokens = capacity;
  }

  /**
   * Books one request at `nowMs` and returns the milliseconds to wait before sending it: 0 while a
   * token is free, otherwise the time until the booked slot. Over any window the bucket admits at
   * most `capacity + perSecond × seconds` requests. A time earlier than the last one given is read
   * as the last one, so a clock that steps back cannot release extra slots.
   */
  take(nowMs: number): number {
    const now = this.#at === undefined ? nowMs : Math.max(nowMs, this.#at);
    if (this.#at !== undefined) {
      const refill = ((now - this.#at) * this.#perSecond) / 1000;
      this.#tokens = Math.min(this.#capacity, this.#tokens + refill);
    }
    this.#at = now;
    this.#tokens -= 1;
    return this.#tokens >= 0 ? 0 : Math.ceil((-this.#tokens * 1000) / this.#perSecond);
  }
}

/** The request rate for one host and every host under it (`sec.gov` covers `data.sec.gov`). */
export interface HostRate {
  readonly host: string;
  readonly perSecond: number;
}

/**
 * Whether `hostname` is `domain` or a subdomain of it, compared without case. `evilsec.gov` is not
 * under `sec.gov`.
 */
export function isUnderDomain(hostname: string, domain: string): boolean {
  const host = hostname.toLowerCase();
  const base = domain.toLowerCase();
  return host === base || host.endsWith(`.${base}`);
}

/**
 * The entry that governs `hostname`: the one whose host is the longest match (exact or a parent
 * domain), or undefined when none matches.
 */
export function matchRate(hostname: string, rates: readonly HostRate[]): HostRate | undefined {
  let best: HostRate | undefined;
  for (const rate of rates) {
    if (
      isUnderDomain(hostname, rate.host) &&
      (best === undefined || rate.host.length > best.host.length)
    ) {
      best = rate;
    }
  }
  return best;
}
