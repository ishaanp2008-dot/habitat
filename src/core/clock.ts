import type { IsoTimestamp } from './date.ts';

/**
 * The only way code outside the edge files learns the current time. Production code receives
 * `systemClock`; tests pass a fixed clock, so nothing they check depends on when they run.
 */
export interface Clock {
  /** The current instant, in the one canonical `IsoTimestamp` spelling. */
  now(): IsoTimestamp;
}

/** A clock that always reads `instant`. */
export function fixedClock(instant: IsoTimestamp): Clock {
  return { now: () => instant };
}
