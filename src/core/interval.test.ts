import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { addDays, daysBetween, parseIsoDate, type IsoDate } from './date.ts';
import { durationDays, periodClassOf, toInterval, type LengthClass } from './interval.ts';

function date(input: string): IsoDate {
  const parsed = parseIsoDate(input);
  if (!parsed.ok) {
    throw new Error(`test setup: ${input} is not a date`);
  }
  return parsed.value;
}

// Dates and lengths taken from the saved companyfacts samples of Apple (CIK 320193) and Tootsie
// Roll (CIK 98677).
const sampleDurations: readonly (readonly [string, string, number, LengthClass | null])[] = [
  ['2022-09-25', '2023-09-30', 371, 'FY'],
  ['2021-09-26', '2022-09-24', 364, 'FY'],
  ['2022-09-25', '2022-12-31', 98, 'quarter'],
  ['2022-09-25', '2023-04-01', 189, 'H1'],
  ['2022-09-25', '2023-07-01', 280, '9M'],
  ['2013-03-31', '2013-06-29', 91, 'quarter'],
  ['2013-04-01', '2013-06-29', 90, 'quarter'],
  ['2013-01-01', '2013-06-29', 180, 'H1'],
  ['2013-01-01', '2013-12-31', 365, 'FY'],
];

describe('durationDays', () => {
  it.each(sampleDurations)('counts both ends: %s to %s is %i days', (start, end, days) => {
    expect(durationDays(date(start), date(end))).toBe(days);
  });

  it('is one day for a duration that starts and ends on the same day', () => {
    expect(durationDays(date('2013-06-29'), date('2013-06-29'))).toBe(1);
  });

  it('refuses a start after the end', () => {
    expect(() => durationDays(date('2013-06-30'), date('2013-06-29'))).toThrow(RangeError);
  });
});

describe('periodClassOf', () => {
  it.each(sampleDurations)('classes %s to %s (%i days) by length', (_start, _end, days, cls) => {
    expect(periodClassOf(days)).toBe(cls);
  });

  it.each([
    [79, null],
    [80, 'quarter'],
    [100, 'quarter'],
    [101, null],
    [159, null],
    [160, 'H1'],
    [200, 'H1'],
    [201, null],
    [239, null],
    [240, '9M'],
    [300, '9M'],
    [301, null],
    [349, null],
    [350, 'FY'],
    [380, 'FY'],
    [381, null],
    [1, null],
  ] as const)('puts %i days in %s, inclusive at both bounds', (days, cls) => {
    expect(periodClassOf(days)).toBe(cls);
  });
});

describe('toInterval', () => {
  it('makes a duration [start, end + 1 day)', () => {
    expect(toInterval({ start: date('2022-09-25'), end: date('2023-09-30') })).toEqual({
      from: '2022-09-25',
      to: '2023-10-01',
    });
  });

  it('makes an instant [end, end + 1 day)', () => {
    expect(toInterval({ start: null, end: date('2012-09-29') })).toEqual({
      from: '2012-09-29',
      to: '2012-09-30',
    });
  });

  it('crosses a year end and a leap day', () => {
    expect(toInterval({ start: null, end: date('2023-12-31') }).to).toBe('2024-01-01');
    expect(toInterval({ start: null, end: date('2024-02-28') }).to).toBe('2024-02-29');
  });

  it('refuses a start after the end', () => {
    expect(() => toInterval({ start: date('2013-07-01'), end: date('2013-06-29') })).toThrow(
      RangeError,
    );
  });

  const dayNumber = fc.integer({ min: 0, max: 30_000 });
  const span = fc.tuple(dayNumber, fc.integer({ min: 0, max: 400 })).map(([offset, length]) => {
    const start = addDays(date('1970-01-01'), offset);
    return { start, end: addDays(start, length) };
  });

  it('holds exactly durationDays days for every duration', () => {
    fc.assert(
      fc.property(span, ({ start, end }) => {
        const interval = toInterval({ start, end });
        expect(daysBetween(interval.from, interval.to)).toBe(durationDays(start, end));
      }),
      { seed: 20261202, numRuns: 500 },
    );
  });

  it('gives an instant the same interval as a one-day duration on its date', () => {
    fc.assert(
      fc.property(span, ({ end }) => {
        expect(toInterval({ start: null, end })).toEqual(toInterval({ start: end, end }));
      }),
      { seed: 20261202, numRuns: 500 },
    );
  });
});
