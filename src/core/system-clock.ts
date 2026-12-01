import type { Clock } from './clock.ts';
import type { IsoTimestamp } from './date.ts';

/**
 * The real clock: the platform's current UTC time in milliseconds. This file is the only place in
 * the core that reads the time; everything else receives a `Clock`.
 */
export const systemClock: Clock = {
  // toISOString always writes YYYY-MM-DDTHH:MM:SS.sssZ for years 0000 to 9999.
  now: () => new Date().toISOString() as IsoTimestamp,
};
