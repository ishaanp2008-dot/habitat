import { addDays, daysBetween, type IsoDate } from './date.ts';

/** Inclusive dates as a source gives them: `start` is null for an instant. */
export interface InclusiveDates {
  readonly start: IsoDate | null;
  readonly end: IsoDate;
}

/** A half-open run of days: `from` is the first day in it and `to` the first day after it. */
export interface HalfOpenInterval {
  readonly from: IsoDate;
  readonly to: IsoDate;
}

/**
 * The half-open interval a slot covers. A duration is `[start, end + 1 day)` and an instant is
 * `[end, end + 1 day)`, so every interval holds at least one day and two slots overlap exactly
 * when their intervals do. Throws a RangeError when `start` is after `end`: parsers reject such
 * dates before they reach a slot.
 */
export function toInterval(dates: InclusiveDates): HalfOpenInterval {
  const from = dates.start ?? dates.end;
  if (from > dates.end) {
    throw new RangeError(`start ${from} is after end ${dates.end}`);
  }
  return { from, to: addDays(dates.end, 1) };
}

/**
 * The number of days in an inclusive duration, `end - start + 1`: Apple's fiscal 2023, 2022-09-25
 * to 2023-09-30, is 371. Throws a RangeError when `start` is after `end`.
 */
export function durationDays(start: IsoDate, end: IsoDate): number {
  const days = daysBetween(start, end) + 1;
  if (days < 1) {
    throw new RangeError(`start ${start} is after end ${end}`);
  }
  return days;
}

/**
 * The shape a duration's length allows: `FY` for 350 to 380 days, `quarter` for 80 to 100, `H1`
 * for 160 to 200 and `9M` for 240 to 300, all inclusive. A length is never in two ranges. The
 * length alone never makes a label: which quarter, and whether a half or nine months starts at
 * the fiscal year start, is decided against the company's fiscal years.
 */
export type LengthClass = 'FY' | 'quarter' | 'H1' | '9M';

const lengthRanges: readonly (readonly [LengthClass, number, number])[] = [
  ['quarter', 80, 100],
  ['H1', 160, 200],
  ['9M', 240, 300],
  ['FY', 350, 380],
];

/** The length class of a duration of `days` days, or null when the length fits no class. */
export function periodClassOf(days: number): LengthClass | null {
  for (const [lengthClass, min, max] of lengthRanges) {
    if (days >= min && days <= max) {
      return lengthClass;
    }
  }
  return null;
}
