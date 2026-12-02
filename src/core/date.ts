import { err, ok, type Result } from './result.ts';

declare const isoDateBrand: unique symbol;
declare const isoTimestampBrand: unique symbol;

/**
 * A calendar date in the proleptic Gregorian calendar, written `YYYY-MM-DD`, years 0000 to 9999.
 * Only `parseIsoDate` and the arithmetic in this module produce one, so every value names a day
 * that exists. The fixed width means string order is date order.
 */
export type IsoDate = string & { readonly [isoDateBrand]: true };

/**
 * An instant in UTC, always written `YYYY-MM-DDTHH:MM:SS.sssZ`. One instant has exactly one
 * spelling, so string equality is instant equality and string order is time order.
 */
export type IsoTimestamp = string & { readonly [isoTimestampBrand]: true };

/** Why a string was rejected. `malformed` is the wrong shape; `nonexistent` is no such day or time. */
export type DateErrorCode =
  'date_malformed' | 'date_nonexistent' | 'timestamp_malformed' | 'timestamp_nonexistent';

/** A rejected date or timestamp string, with the input that caused it. */
export interface DateError {
  readonly code: DateErrorCode;
  readonly input: string;
}

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const timestampPattern = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{3})?Z$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

// Howard Hinnant's days_from_civil: days since 1970-01-01, exact for any proleptic Gregorian date.
// Years are shifted to start in March so the leap day falls at the end of the cycle.
function dayNumberOf(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

/** The day number of 0000-01-01, the earliest `IsoDate`. Day 0 is 1970-01-01. */
export const MIN_DAY_NUMBER = dayNumberOf(0, 1, 1);

/** The day number of 9999-12-31, the latest `IsoDate`. */
export const MAX_DAY_NUMBER = dayNumberOf(9999, 12, 31);

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/**
 * Parses a strict `YYYY-MM-DD` calendar date. Rejects any other shape (including surrounding
 * whitespace and unpadded fields) and any day that does not exist, such as 2023-02-29.
 */
export function parseIsoDate(input: string): Result<IsoDate, DateError> {
  if (!datePattern.test(input)) {
    return err({ code: 'date_malformed', input });
  }
  const year = Number(input.slice(0, 4));
  const month = Number(input.slice(5, 7));
  const day = Number(input.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return err({ code: 'date_nonexistent', input });
  }
  return ok(input as IsoDate);
}

/** Days from 1970-01-01 to `date`; negative before it. */
export function toDayNumber(date: IsoDate): number {
  return dayNumberOf(Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10)));
}

/**
 * The date `day` days after 1970-01-01. Throws a RangeError if `day` is not an integer or falls
 * outside `MIN_DAY_NUMBER`..`MAX_DAY_NUMBER`: callers hold day numbers they computed themselves.
 */
export function fromDayNumber(day: number): IsoDate {
  if (!Number.isInteger(day) || day < MIN_DAY_NUMBER || day > MAX_DAY_NUMBER) {
    throw new RangeError(`day number out of range: ${String(day)}`);
  }
  // Hinnant's civil_from_days, the inverse of dayNumberOf.
  const z = day + 719468;
  const era = Math.floor(z / 146097);
  const dayOfEra = z - era * 146097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36524) -
      Math.floor(dayOfEra / 146096)) /
      365,
  );
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shiftedMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const dayOfMonth = dayOfYear - Math.floor((153 * shiftedMonth + 2) / 5) + 1;
  const month = shiftedMonth < 10 ? shiftedMonth + 3 : shiftedMonth - 9;
  const year = yearOfEra + era * 400 + (month <= 2 ? 1 : 0);
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(dayOfMonth, 2)}` as IsoDate;
}

/** Orders two dates: negative if `a` is earlier, zero if equal, positive if later. */
export function compareIsoDates(a: IsoDate, b: IsoDate): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The date `days` days after `date` (before it if negative). Throws a RangeError if `days` is not
 * an integer or the result leaves years 0000 to 9999.
 */
export function addDays(date: IsoDate, days: number): IsoDate {
  return fromDayNumber(toDayNumber(date) + days);
}

/** The number of days from `from` to `to`: positive when `to` is later. */
export function daysBetween(from: IsoDate, to: IsoDate): number {
  return toDayNumber(to) - toDayNumber(from);
}

/**
 * Parses a UTC timestamp `YYYY-MM-DDTHH:MM:SSZ` or `YYYY-MM-DDTHH:MM:SS.sssZ` and returns it in
 * the millisecond form. Rejects offsets other than `Z`, lowercase separators, more than three
 * fraction digits, hour 24 and leap seconds.
 */
export function parseIsoTimestamp(input: string): Result<IsoTimestamp, DateError> {
  const match = timestampPattern.exec(input);
  if (match === null) {
    return err({ code: 'timestamp_malformed', input });
  }
  const [, datePart = '', hours = '', minutes = '', seconds = '', fraction = '.000'] = match;
  const valid =
    parseIsoDate(datePart).ok && Number(hours) < 24 && Number(minutes) < 60 && Number(seconds) < 60;
  if (!valid) {
    return err({ code: 'timestamp_nonexistent', input });
  }
  return ok(`${datePart}T${hours}:${minutes}:${seconds}${fraction}Z` as IsoTimestamp);
}

/** Orders two timestamps: negative if `a` is earlier, zero if equal, positive if later. */
export function compareIsoTimestamps(a: IsoTimestamp, b: IsoTimestamp): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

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
