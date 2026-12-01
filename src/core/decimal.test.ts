import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_DECIMAL_DIGITS,
  absDecimal,
  addDecimals,
  approxRatio,
  compareDecimals,
  isPowerOfThousandRatio,
  isRoundingOf,
  isZero,
  multiplyDecimals,
  negateDecimal,
  parseDecimal,
  roundToSignificant,
  significantDigits,
  subtractDecimals,
  type Decimal,
} from './decimal.ts';

function dec(input: string): Decimal {
  const parsed = parseDecimal(input);
  if (!parsed.ok) {
    throw new Error(`test setup: ${input} is not a decimal`);
  }
  return parsed.value;
}

const canonicalPattern = /^(0|-?(0|[1-9]\d*)(\.\d*[1-9])?)$/;

// A value as integer units and a scale, the independent model the laws are checked against.
const scaledValue = fc.record({
  units: fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }),
  scale: fc.integer({ min: 0, max: 12 }),
});

// Writes units / 10^scale in a deliberately non-canonical but valid JSON spelling: extra trailing
// fraction zeros, then optionally an exponent that shifts the point back.
function spell(units: bigint, scale: number, extraZeros: number, shift: number): string {
  const negative = units < 0n;
  const written = scale + extraZeros + shift;
  const digits =
    (negative ? -units : units).toString() + '0'.repeat(extraZeros + Math.max(0, -written));
  const totalScale = Math.max(0, written);
  const padded = digits.padStart(totalScale + 1, '0');
  const cut = padded.length - totalScale;
  const body = totalScale === 0 ? padded : `${padded.slice(0, cut)}.${padded.slice(cut)}`;
  const trimmed = body.replace(/^0+(?=\d)/, '');
  return `${negative ? '-' : ''}${trimmed}${shift === 0 ? '' : `e${String(shift)}`}`;
}

function modelOf(value: Decimal): { units: bigint; scale: number } {
  const [whole = '', fraction = ''] = value.split('.');
  return {
    units: BigInt(whole.replace('-', '') + fraction) * (value.startsWith('-') ? -1n : 1n),
    scale: fraction.length,
  };
}

function modelCompare(a: Decimal, b: Decimal): number {
  const x = modelOf(a);
  const y = modelOf(b);
  const s = Math.max(x.scale, y.scale);
  const xu = x.units * 10n ** BigInt(s - x.scale);
  const yu = y.units * 10n ** BigInt(s - y.scale);
  return xu < yu ? -1 : xu > yu ? 1 : 0;
}

const decimal = fc
  .tuple(scaledValue, fc.integer({ min: 0, max: 3 }), fc.integer({ min: -3, max: 3 }))
  .map(([{ units, scale }, extra, shift]) => dec(spell(units, scale, extra, shift)));

describe('parseDecimal', () => {
  it.each([
    ['1E+3', '1000'],
    ['1.0e-4', '0.0001'],
    ['-0', '0'],
    ['-0.0', '0'],
    ['0.10', '0.1'],
    ['9007199254740993', '9007199254740993'],
    ['12345678901234567', '12345678901234567'],
    ['0', '0'],
    ['0e99999999999', '0'],
    ['-12.500', '-12.5'],
    ['1.5E2', '150'],
    ['1.5e-2', '0.015'],
    ['123.456e1', '1234.56'],
    ['-0.000e5', '0'],
    ['2062000000', '2062000000'],
    ['1e0', '1'],
    ['100e-2', '1'],
    ['0.1e+1', '1'],
    ['5e-1', '0.5'],
  ])('reads %s as %s', (input, expected) => {
    expect(parseDecimal(input)).toEqual({ ok: true, value: expected });
  });

  it('keeps a very long digit string exactly', () => {
    const digits = `9${'8'.repeat(500)}.${'7'.repeat(400)}1`;
    expect(parseDecimal(digits)).toEqual({ ok: true, value: digits });
    expect(parseDecimal(`-${digits}`)).toEqual({ ok: true, value: `-${digits}` });
  });

  it.each([
    '',
    ' 1',
    '1 ',
    '+1',
    '01',
    '-01.5',
    '.5',
    '5.',
    '1e',
    '1e+',
    '0x10',
    'NaN',
    'Infinity',
    '1_000',
    '1,000',
    '--1',
    '١',
  ])('rejects %j as decimal_malformed', (input) => {
    expect(parseDecimal(input)).toEqual({ ok: false, error: { code: 'decimal_malformed', input } });
  });

  it.each([
    '1e9999999',
    '1e-9999999',
    `1e${String(MAX_DECIMAL_DIGITS)}`,
    `1e-${String(MAX_DECIMAL_DIGITS + 1)}`,
    '1'.repeat(MAX_DECIMAL_DIGITS + 1),
  ])(
    'rejects %s, which needs more than MAX_DECIMAL_DIGITS digits, as decimal_too_long',
    (input) => {
      expect(parseDecimal(input)).toEqual({
        ok: false,
        error: { code: 'decimal_too_long', input },
      });
    },
  );

  it('accepts values exactly at the digit limit', () => {
    expect(parseDecimal(`1e${String(MAX_DECIMAL_DIGITS - 1)}`).ok).toBe(true);
    expect(parseDecimal(`1e-${String(MAX_DECIMAL_DIGITS)}`).ok).toBe(true);
    expect(parseDecimal('1'.repeat(MAX_DECIMAL_DIGITS)).ok).toBe(true);
  });

  it('always produces the canonical form', () => {
    fc.assert(
      fc.property(decimal, (value) => {
        expect(value).toMatch(canonicalPattern);
      }),
    );
  });

  it('is idempotent: parsing a printed decimal returns it unchanged', () => {
    fc.assert(
      fc.property(decimal, (value) => {
        expect(parseDecimal(value)).toEqual({ ok: true, value });
      }),
    );
  });

  it('gives every spelling of one value the same canonical form', () => {
    const spellings = fc.tuple(
      scaledValue,
      fc.integer({ min: 0, max: 4 }),
      fc.integer({ min: -4, max: 4 }),
      fc.integer({ min: 0, max: 4 }),
      fc.integer({ min: -4, max: 4 }),
    );
    fc.assert(
      fc.property(spellings, ([{ units, scale }, extraA, shiftA, extraB, shiftB]) => {
        expect(dec(spell(units, scale, extraA, shiftA))).toBe(
          dec(spell(units, scale, extraB, shiftB)),
        );
      }),
    );
  });

  it('agrees with the platform number for every value a double holds exactly', () => {
    fc.assert(
      fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), (n) => {
        const text = JSON.stringify(n);
        expect(Number(dec(text))).toBe(Object.is(n, -0) ? 0 : n);
      }),
    );
  });
});

describe('decimal arithmetic', () => {
  it('a + b - b = a', () => {
    fc.assert(
      fc.property(decimal, decimal, (a, b) => {
        expect(subtractDecimals(addDecimals(a, b), b)).toBe(a);
      }),
    );
  });

  it('addition is commutative and subtraction is adding the negation', () => {
    fc.assert(
      fc.property(decimal, decimal, (a, b) => {
        expect(addDecimals(a, b)).toBe(addDecimals(b, a));
        expect(subtractDecimals(a, b)).toBe(addDecimals(a, negateDecimal(b)));
      }),
    );
  });

  it('compare agrees with BigInt arithmetic at a common scale', () => {
    fc.assert(
      fc.property(decimal, decimal, (a, b) => {
        expect(compareDecimals(a, b)).toBe(modelCompare(a, b));
      }),
    );
  });

  it('compare is zero exactly when the canonical strings are equal', () => {
    fc.assert(
      fc.property(decimal, decimal, (a, b) => {
        expect(compareDecimals(a, b) === 0).toBe(a === b);
      }),
    );
  });

  it('multiplication agrees with BigInt arithmetic', () => {
    fc.assert(
      fc.property(decimal, decimal, (a, b) => {
        const x = modelOf(a);
        const y = modelOf(b);
        const product = modelOf(multiplyDecimals(a, b));
        const scale = Math.max(product.scale, x.scale + y.scale);
        expect(product.units * 10n ** BigInt(scale - product.scale)).toBe(
          x.units * y.units * 10n ** BigInt(scale - x.scale - y.scale),
        );
      }),
    );
  });

  it.each([
    ['0.1', '0.2', '0.3'],
    ['-1.5', '1.5', '0'],
    ['9007199254740993', '1', '9007199254740994'],
    ['1000', '-0.001', '999.999'],
  ])('%s + %s is exactly %s', (a, b, sum) => {
    expect(addDecimals(dec(a), dec(b))).toBe(sum);
  });

  it('negation never produces -0 and is its own inverse', () => {
    expect(negateDecimal(dec('0'))).toBe('0');
    expect(negateDecimal(dec('-2.5'))).toBe('2.5');
    fc.assert(
      fc.property(decimal, (a) => {
        expect(negateDecimal(negateDecimal(a))).toBe(a);
        expect(negateDecimal(a)).toMatch(canonicalPattern);
      }),
    );
  });

  it('absDecimal and isZero read the sign and zero correctly', () => {
    expect(absDecimal(dec('-3.25'))).toBe('3.25');
    expect(absDecimal(dec('3.25'))).toBe('3.25');
    expect(isZero(dec('-0.000'))).toBe(true);
    expect(isZero(dec('0.001'))).toBe(false);
  });
});

describe('significant digits and rounding', () => {
  it.each([
    ['0', 0],
    ['2100000000', 2],
    ['2062000000', 4],
    ['100.5', 4],
    ['0.0012', 2],
    ['-11.89', 4],
    ['10', 1],
    ['10.1', 3],
  ])('significantDigits(%s) is %i, ignoring trailing zeros of an integer', (value, digits) => {
    expect(significantDigits(dec(value))).toBe(digits);
  });

  it.each([
    ['2062000000', 2, '2100000000'],
    ['2062000000', 3, '2060000000'],
    ['2.5', 1, '3'],
    ['-2.5', 1, '-3'],
    ['2.45', 2, '2.5'],
    ['9.96', 2, '10'],
    ['0.012345', 3, '0.0123'],
    ['-0.012355', 3, '-0.0124'],
    ['1.5', 5, '1.5'],
  ])('roundToSignificant(%s, %i) is %s, half away from zero', (value, digits, expected) => {
    expect(roundToSignificant(dec(value), digits)).toBe(expected);
  });

  it.each([0, -1, 1.5, Number.NaN])('roundToSignificant rejects %s digits', (digits) => {
    expect(() => roundToSignificant(dec('1.5'), digits)).toThrow(RangeError);
  });

  it('rounding leaves at most the requested significant digits and is idempotent', () => {
    fc.assert(
      fc.property(decimal, fc.integer({ min: 1, max: 20 }), (value, digits) => {
        const once = roundToSignificant(value, digits);
        expect(significantDigits(once)).toBeLessThanOrEqual(digits);
        expect(roundToSignificant(once, digits)).toBe(once);
      }),
    );
  });

  it('the Apple 2012-09-29 unrecognized tax benefits values are a rounding pair, in either order', () => {
    expect(isRoundingOf(dec('2062000000'), dec('2100000000'))).toBe(true);
    expect(isRoundingOf(dec('2100000000'), dec('2062000000'))).toBe(true);
  });

  it.each([
    ['2.97', '3', true],
    ['3', '3', false],
    ['2062000000', '2070000000', false],
    ['2062000000', '2060000000', true],
    ['11.89', '2.97', false],
    ['1.24', '1.25', false],
    ['0', '0.4', false],
    ['-2.5', '-3', true],
    ['2.5', '-3', false],
  ])('isRoundingOf(%s, %s) is %s', (a, b, expected) => {
    expect(isRoundingOf(dec(a), dec(b))).toBe(expected);
  });

  it('every value is a rounding of itself rounded to fewer significant digits, when that differs', () => {
    fc.assert(
      fc.property(decimal, fc.integer({ min: 1, max: 6 }), (value, digits) => {
        const rounded = roundToSignificant(value, digits);
        if (rounded !== value && significantDigits(rounded) < significantDigits(value)) {
          expect(isRoundingOf(value, rounded)).toBe(true);
        }
      }),
    );
  });
});

describe('ratios', () => {
  it.each([
    ['2062000000', '2062000', true],
    ['2062', '2062000', true],
    ['-5', '-5000000000', true],
    ['5', '-5000', false],
    ['1005', '1', true],
    ['1006', '1', false],
    ['995', '1', true],
    ['994.99', '1', false],
    ['1', '1', false],
    ['0', '0', false],
    ['11.89', '2.97', false],
  ])('isPowerOfThousandRatio(%s, %s) is %s', (a, b, expected) => {
    expect(isPowerOfThousandRatio(dec(a), dec(b))).toBe(expected);
  });

  it.each([
    ['11.89', '2.97', '4', '0.02', true],
    ['12.2', '2.97', '4', '0.02', false],
    ['3', '0', '1', '1', false],
    ['-9', '3', '-3', '0', true],
    ['1', '3', '0.3333', '0.00011', true],
    ['1', '3', '0.3333', '0.0001', false],
  ])('approxRatio(%s, %s, %s, %s) is %s', (n, d, target, tolerance, expected) => {
    expect(approxRatio(dec(n), dec(d), dec(target), dec(tolerance))).toBe(expected);
  });

  it('matches the exact relative distance at the tolerance boundary', () => {
    fc.assert(
      fc.property(decimal, decimal, (target, denominator) => {
        fc.pre(!isZero(target) && !isZero(denominator));
        const exact = multiplyDecimals(target, denominator);
        const edge = multiplyDecimals(absDecimal(exact), dec('0.01'));
        const inside = addDecimals(exact, edge);
        const outside = addDecimals(inside, dec('0.0000000000000000000000000001'));
        expect(approxRatio(inside, denominator, target, dec('0.01'))).toBe(true);
        expect(approxRatio(outside, denominator, target, dec('0.01'))).toBe(false);
      }),
    );
  });
});
