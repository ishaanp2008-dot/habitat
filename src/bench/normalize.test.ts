import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Decimal } from '../core/decimal.ts';
import {
  normalizeText,
  readGoldScale,
  readSubmittedDate,
  readSubmittedNumber,
} from './normalize.ts';

describe('reading a submitted number', () => {
  it.each<[string, string | undefined, string, boolean | null]>([
    ['383285000000', undefined, '383285000000', null],
    ['$383,285,000,000', undefined, '383285000000', null],
    ['383,285 million', 'USD', '383285000000', null],
    ['383285', 'USD millions', '383285000000', null],
    ['383.285 billion', undefined, '383285000000', null],
    ['$383.3bn', undefined, '383300000000', null],
    ['5m', undefined, '5000000', null],
    ['12k', undefined, '12000', null],
    ['1.5 thousand', undefined, '1500', null],
    ['2 trillion', undefined, '2000000000000', null],
    ['-1,234', undefined, '-1234', null],
    ['(1,234)', undefined, '-1234', null],
    ['(1,234) million', undefined, '-1234000000', null],
    ['$(1,234)', undefined, '-1234', null],
    ['−1,234', undefined, '-1234', null],
    ['+7', undefined, '7', null],
    ['12.5%', undefined, '12.5', true],
    ['12.5 percent', undefined, '12.5', true],
    ['12.5', 'percent', '12.5', true],
    ['0.125', 'fraction', '0.125', false],
    ['.5', undefined, '0.5', null],
    ['007', undefined, '7', null],
    ['1 234 567', undefined, '1234567', null],
    ['1.20', undefined, '1.2', null],
    ['1.5 billion', 'USD millions', '1500000000', null],
  ])('reads %j with unit %j as %s', (value, unit, expected, percent) => {
    const read = readSubmittedNumber(value, unit);
    expect(read).toEqual({ ok: true, value: { value: expected, percent } });
  });

  it.each<[string, string | undefined]>([
    ['', undefined],
    ['about 5', undefined],
    ['5 million billion', undefined],
    ['5', 'million billion'],
    ['(-5)', undefined],
    ['1.2.3', undefined],
    ['1e6', undefined],
    ['n/a', undefined],
    ['$', undefined],
    // A comma that is not a thousands separator is a decimal comma or a typo; never guess.
    ['1,5', undefined],
    ['1.234,5', undefined],
    ['12,34', undefined],
    ['1,2345', undefined],
    [',123', undefined],
    ['1.234,567', undefined],
  ])('refuses %j with unit %j', (value, unit) => {
    expect(readSubmittedNumber(value, unit).ok).toBe(false);
  });

  it('reads a bare number in the default scale, and a number with a unit in that unit', () => {
    const millions = '1000000' as Decimal;
    expect(readSubmittedNumber('383285', undefined, millions)).toEqual({
      ok: true,
      value: { value: '383285000000', percent: null },
    });
    expect(readSubmittedNumber('383285', 'USD', millions)).toEqual({
      ok: true,
      value: { value: '383285', percent: null },
    });
    expect(readSubmittedNumber('383.285 billion', undefined, millions)).toEqual({
      ok: true,
      value: { value: '383285000000', percent: null },
    });
    expect(readSubmittedNumber('383285', 'thousands', millions)).toEqual({
      ok: true,
      value: { value: '383285000', percent: null },
    });
  });

  it('reads any plainly written integer exactly, separators or not', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }), (n) => {
        const plain = n.toString();
        const grouped =
          (n < 0n ? '-' : '') + (n < 0n ? -n : n).toString().replace(/\B(?=(\d{3})+$)/g, ',');
        expect(readSubmittedNumber(plain)).toEqual({
          ok: true,
          value: { value: plain, percent: null },
        });
        expect(readSubmittedNumber(grouped)).toEqual({
          ok: true,
          value: { value: plain, percent: null },
        });
      }),
    );
  });
});

describe('reading a submitted date', () => {
  it.each([
    ['2023-09-30', '2023-09-30'],
    ['September 30, 2023', '2023-09-30'],
    ['september 3, 2023', '2023-09-03'],
    [' 2024-02-29 ', '2024-02-29'],
  ])('reads %j as %s', (value, expected) => {
    expect(readSubmittedDate(value)).toEqual({ ok: true, value: expected });
  });

  it.each([
    '2023-02-29',
    'Sept 30, 2023',
    '30 September 2023',
    'September 31, 2023',
    '2023/09/30',
    '',
  ])('refuses %j', (value) => {
    expect(readSubmittedDate(value).ok).toBe(false);
  });
});

describe('normalizing text', () => {
  it.each([
    ['12 CFR 1026.43', '12 cfr 1026.43'],
    ['12 C.F.R. § 1026.43', '12 cfr 1026.43'],
    ['12 c.f.r. §§1026.43.', '12 cfr 1026.43'],
    ['  Yes. ', 'yes'],
    ['NO', 'no'],
  ])('writes %j as %j', (value, expected) => {
    expect(normalizeText(value)).toBe(expected);
  });
});

describe('reading a number too long to hold', () => {
  it('refuses more digits than an exact decimal may have', () => {
    expect(readSubmittedNumber('9'.repeat(2000)).ok).toBe(false);
  });
});

describe('reading the scale of a gold unit', () => {
  it.each([
    ['USD', '1'],
    ['shares', '1'],
    ['USD per share', '1'],
    ['percent', '1'],
    ['USD millions', '1000000'],
    ['USD thousands', '1000'],
    ['millions of USD', '1000000'],
    ['USD billions', '1000000000'],
  ])('reads %j as %s', (unit, scale) => {
    expect(readGoldScale(unit)).toEqual({ ok: true, value: scale });
  });

  it('refuses a unit with two scale words', () => {
    expect(readGoldScale('USD thousands millions').ok).toBe(false);
  });
});
