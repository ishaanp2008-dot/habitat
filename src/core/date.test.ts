import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_DAY_NUMBER,
  MIN_DAY_NUMBER,
  addDays,
  compareIsoDates,
  compareIsoTimestamps,
  daysBetween,
  fixedClock,
  fromDayNumber,
  parseIsoDate,
  parseIsoTimestamp,
  toDayNumber,
  type IsoDate,
  type IsoTimestamp,
} from './date.ts';

const msPerDay = 86_400_000;

// The platform Date is the independent oracle for these tests. The module under test never uses it.
function oracleDate(dayNumber: number): string {
  // eslint-disable-next-line no-restricted-syntax -- test oracle, not a clock read
  return new Date(dayNumber * msPerDay).toISOString().slice(0, 10);
}

function oracleIsRealDay(year: number, month: number, day: number): boolean {
  // eslint-disable-next-line no-restricted-syntax -- test oracle, not a clock read
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function date(input: string): IsoDate {
  const parsed = parseIsoDate(input);
  if (!parsed.ok) {
    throw new Error(`test setup: ${input} is not a date`);
  }
  return parsed.value;
}

function timestamp(input: string): IsoTimestamp {
  const parsed = parseIsoTimestamp(input);
  if (!parsed.ok) {
    throw new Error(`test setup: ${input} is not a timestamp`);
  }
  return parsed.value;
}

const dayNumber = fc.integer({ min: MIN_DAY_NUMBER, max: MAX_DAY_NUMBER });
const validDateString = dayNumber.map(oracleDate);
const isoDate = validDateString.map(date);
const pad = (n: number, width: number): string => String(n).padStart(width, '0');

describe('parseIsoDate', () => {
  it.each([
    ['2023-02-29', 'date_nonexistent'],
    ['1900-02-29', 'date_nonexistent'],
    ['2023-13-01', 'date_nonexistent'],
    ['2023-00-10', 'date_nonexistent'],
    ['2023-04-31', 'date_nonexistent'],
    ['2023-06-31', 'date_nonexistent'],
    ['2023-09-31', 'date_nonexistent'],
    ['2023-11-31', 'date_nonexistent'],
    ['2023-01-00', 'date_nonexistent'],
    ['2023-1-1', 'date_malformed'],
    ['2023-01-01 ', 'date_malformed'],
    [' 2023-01-01', 'date_malformed'],
    ['2023-01-01\n', 'date_malformed'],
    ['2023-01-01T00:00:00Z', 'date_malformed'],
    ['+2023-01-01', 'date_malformed'],
    ['20230101', 'date_malformed'],
    ['2023/01/01', 'date_malformed'],
    ['２０２３-01-01', 'date_malformed'],
    ['', 'date_malformed'],
  ])('rejects %j as %s', (input, code) => {
    expect(parseIsoDate(input)).toEqual({ ok: false, error: { code, input } });
  });

  it.each(['2024-02-29', '2000-02-29', '0000-01-01', '1970-01-01', '9999-12-31'])(
    'accepts %s, including leap days in years divisible by 4 and by 400',
    (input) => {
      expect(parseIsoDate(input)).toEqual({ ok: true, value: input });
    },
  );

  it('accepts every real calendar day', () => {
    fc.assert(
      fc.property(validDateString, (input) => {
        expect(parseIsoDate(input)).toEqual({ ok: true, value: input });
      }),
    );
  });

  it('accepts a well-formed string exactly when that day exists', () => {
    const fields = fc.tuple(
      fc.integer({ min: 0, max: 9999 }),
      fc.integer({ min: 0, max: 99 }),
      fc.integer({ min: 0, max: 99 }),
    );
    fc.assert(
      fc.property(fields, ([year, month, day]) => {
        const input = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
        expect(parseIsoDate(input).ok).toBe(oracleIsRealDay(year, month, day));
      }),
    );
  });

  // Random fields rarely land on a single wrong day such as the 31st of a 30-day month.
  it.each([0, 1900, 2000, 2023, 2024, 9999])(
    'in year %i, accepts months 00 to 13 and days 00 to 32 exactly when the day exists',
    (year) => {
      const wrong: string[] = [];
      for (let month = 0; month <= 13; month++) {
        for (let day = 0; day <= 32; day++) {
          const input = `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
          if (parseIsoDate(input).ok !== oracleIsRealDay(year, month, day)) {
            wrong.push(input);
          }
        }
      }
      expect(wrong).toEqual([]);
    },
  );
});

const range = (first: number, last: number): number[] =>
  Array.from({ length: last - first + 1 }, (_, i) => first + i);

describe('day numbers', () => {
  // The Gregorian calendar repeats every 400 years (146,097 days), so checking one whole cycle
  // covers every day-of-cycle position, including the last day of an era that sampling misses.
  const cycle = range(Date.UTC(1600, 2, 1) / msPerDay, Date.UTC(2000, 1, 29) / msPerDay);

  it('agree with the platform calendar on every day of a 400-year cycle and at both ends', () => {
    expect(cycle).toHaveLength(146_097);
    const edges = [
      ...range(MIN_DAY_NUMBER, MIN_DAY_NUMBER + 30),
      ...range(MAX_DAY_NUMBER - 30, MAX_DAY_NUMBER),
    ];
    const wrong = [...cycle, ...edges].filter((n) => {
      const expected = oracleDate(n);
      return fromDayNumber(n) !== expected || toDayNumber(date(expected)) !== n;
    });
    expect(wrong).toEqual([]);
  });

  it('span 0000-01-01 to 9999-12-31 with day 0 at 1970-01-01', () => {
    expect(fromDayNumber(0)).toBe('1970-01-01');
    expect(oracleDate(MIN_DAY_NUMBER)).toBe('0000-01-01');
    expect(oracleDate(MAX_DAY_NUMBER)).toBe('9999-12-31');
  });

  it('agree with the platform calendar on every day in range', () => {
    fc.assert(
      fc.property(dayNumber, (n) => {
        expect(fromDayNumber(n)).toBe(oracleDate(n));
      }),
    );
  });

  it('round trip from date to day number and back', () => {
    fc.assert(
      fc.property(isoDate, (d) => {
        expect(fromDayNumber(toDayNumber(d))).toBe(d);
      }),
    );
    fc.assert(
      fc.property(dayNumber, (n) => {
        expect(toDayNumber(fromDayNumber(n))).toBe(n);
      }),
    );
  });

  it.each([MIN_DAY_NUMBER - 1, MAX_DAY_NUMBER + 1, 0.5, Number.NaN, Infinity])(
    'fromDayNumber(%s) throws a RangeError',
    (n) => {
      expect(() => fromDayNumber(n)).toThrow(RangeError);
    },
  );
});

describe('date arithmetic', () => {
  it('daysBetween(d, addDays(d, n)) is n', () => {
    fc.assert(
      fc.property(dayNumber, dayNumber, (start, end) => {
        const d = fromDayNumber(start);
        const n = end - start;
        expect(daysBetween(d, addDays(d, n))).toBe(n);
      }),
    );
  });

  it('compareIsoDates agrees with day number order', () => {
    fc.assert(
      fc.property(isoDate, isoDate, (a, b) => {
        expect(compareIsoDates(a, b)).toBe(Math.sign(toDayNumber(a) - toDayNumber(b)));
      }),
    );
  });

  it.each([
    ['2024-02-28', 1, '2024-02-29'],
    ['2023-02-28', 1, '2023-03-01'],
    ['2023-12-31', 1, '2024-01-01'],
    ['2024-03-01', -1, '2024-02-29'],
    ['2023-01-31', 365, '2024-01-31'],
    ['2000-02-28', 1, '2000-02-29'],
    ['2000-02-29', 1, '2000-03-01'],
  ])('addDays(%s, %i) is %s', (start, n, expected) => {
    expect(addDays(date(start), n)).toBe(expected);
  });

  it('addDays throws a RangeError past 9999-12-31 or before 0000-01-01', () => {
    expect(() => addDays(date('9999-12-31'), 1)).toThrow(RangeError);
    expect(() => addDays(date('0000-01-01'), -1)).toThrow(RangeError);
  });
});

describe('parseIsoTimestamp', () => {
  it.each([
    ['2026-12-01T18:51:00Z', '2026-12-01T18:51:00.000Z'],
    ['2026-12-01T18:51:00.120Z', '2026-12-01T18:51:00.120Z'],
    ['2024-02-29T23:59:59.999Z', '2024-02-29T23:59:59.999Z'],
  ])('reads %s as %s', (input, expected) => {
    expect(parseIsoTimestamp(input)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ['2026-12-01T18:51:00+00:00', 'timestamp_malformed'],
    ['2026-12-01T18:51:00', 'timestamp_malformed'],
    ['2026-12-01t18:51:00z', 'timestamp_malformed'],
    ['2026-12-01 18:51:00Z', 'timestamp_malformed'],
    ['2026-12-01T18:51Z', 'timestamp_malformed'],
    ['2026-12-01T18:51:00.1234Z', 'timestamp_malformed'],
    ['2026-12-01T18:51:00.1Z', 'timestamp_malformed'],
    ['2026-12-01T18:51:00Z ', 'timestamp_malformed'],
    ['2026-12-01', 'timestamp_malformed'],
    ['2026-12-01T24:00:00Z', 'timestamp_nonexistent'],
    ['2026-12-01T23:60:00Z', 'timestamp_nonexistent'],
    ['2026-12-31T23:59:60Z', 'timestamp_nonexistent'],
    ['2023-02-29T00:00:00Z', 'timestamp_nonexistent'],
  ])('rejects %j as %s', (input, code) => {
    expect(parseIsoTimestamp(input)).toEqual({ ok: false, error: { code, input } });
  });

  const instant = fc.integer({
    min: MIN_DAY_NUMBER * msPerDay,
    max: (MAX_DAY_NUMBER + 1) * msPerDay - 1,
  });
  // eslint-disable-next-line no-restricted-syntax -- test oracle, not a clock read
  const oracleTimestamp = (ms: number): string => new Date(ms).toISOString();

  it('accepts every instant in the platform spelling, unchanged', () => {
    fc.assert(
      fc.property(instant, (ms) => {
        expect(parseIsoTimestamp(oracleTimestamp(ms))).toEqual({
          ok: true,
          value: oracleTimestamp(ms),
        });
      }),
    );
  });

  it('compareIsoTimestamps agrees with time order', () => {
    fc.assert(
      fc.property(instant, instant, (a, b) => {
        expect(
          compareIsoTimestamps(timestamp(oracleTimestamp(a)), timestamp(oracleTimestamp(b))),
        ).toBe(Math.sign(a - b));
      }),
    );
  });
});

describe('fixedClock', () => {
  it('reads the same instant every time', () => {
    const clock = fixedClock(timestamp('2026-12-01T18:51:00.000Z'));
    expect(clock.now()).toBe('2026-12-01T18:51:00.000Z');
    expect(clock.now()).toBe('2026-12-01T18:51:00.000Z');
  });
});
