import { describe, expect, it } from 'vitest';
import type { Decimal } from '../../core/decimal.ts';
import {
  differenceTolerance,
  farApart,
  percentChange,
  percentTolerance,
  valuePrecision,
  valueTolerance,
} from './arithmetic.ts';

const d = (text: string): Decimal => text as Decimal;

describe('valueTolerance', () => {
  it.each([
    ['383285000000', '500000'],
    ['154219000', '500'],
    ['6.13', '0.005'],
    ['-6.13', '0.005'],
    ['2000000000', '5000000'],
    ['0.45', '0.0005'],
    ['7', '0.005'],
    ['0', '0'],
  ])(
    'is half a unit in the last place of %s, at most at the third significant digit',
    (value, tolerance) => {
      expect(valueTolerance(d(value))).toBe(tolerance);
    },
  );
});

describe('valuePrecision', () => {
  it.each([
    ['383285000000', '1000000'],
    ['1141700000', '100000'],
    ['154219000', '1000'],
    ['6.13', '0.01'],
    ['2000000000', '10000000'],
  ])('is twice the tolerance of %s, and the value is a multiple of it', (value, precision) => {
    expect(valuePrecision(valueTolerance(d(value)))).toBe(precision);
    const [whole = '', fraction = ''] = value.split('.');
    const [pWhole = '', pFraction = ''] = precision.split('.');
    const places = Math.max(fraction.length, pFraction.length);
    const units = (w: string, f: string): bigint => BigInt(`${w}${f.padEnd(places, '0')}`);
    expect(units(whole, fraction) % units(pWhole, pFraction)).toBe(0n);
  });
});

describe('percentChange and percentTolerance', () => {
  it('rounds the change half away from zero to two places', () => {
    expect(percentChange(d('6.08'), d('7.46'))).toBe('22.7');
    expect(percentChange(d('200'), d('100'))).toBe('-50');
    expect(percentChange(d('3'), d('4'))).toBe('33.33');
    expect(percentChange(d('3'), d('2'))).toBe('-33.33');
    expect(percentChange(d('8'), d('9.0004'))).toBe('12.51');
  });

  it('refuses a change from zero', () => {
    expect(() => percentChange(d('0'), d('1'))).toThrow(RangeError);
    expect(() => percentTolerance(d('0'), d('1'), d('1'), d('1'))).toThrow(RangeError);
  });

  it('bounds the error the inputs can carry, rounded up, plus one unit in the last place', () => {
    // 100 * (0.005 * 6.08 + 7.46 * 0.005) / 6.08^2 = 0.1831..., up to 0.19, plus 0.01.
    expect(percentTolerance(d('6.08'), d('0.005'), d('7.46'), d('0.005'))).toBe('0.2');
    // Exact inputs leave only the rounding allowance.
    expect(percentTolerance(d('100'), d('0'), d('150'), d('0'))).toBe('0.01');
  });

  it('covers every pair of inputs within their tolerances', () => {
    const a = d('1000');
    const b = d('1250');
    const tolerance = Number(percentTolerance(a, d('5'), b, d('5')));
    const gold = Number(percentChange(a, b));
    for (const da of [-5, 0, 5]) {
      for (const db of [-5, 0, 5]) {
        const change = (100 * (1250 + db - (1000 + da))) / (1000 + da);
        expect(Math.abs(change - gold)).toBeLessThanOrEqual(tolerance);
      }
    }
  });
});

describe('differenceTolerance and farApart', () => {
  it('adds the tolerances of a difference', () => {
    expect(differenceTolerance(d('500000'), d('500'))).toBe('500500');
  });

  it('needs five tolerances between a first and a latest value', () => {
    expect(farApart(d('11.89'), d('2.97'), d('0.005'))).toBe(true);
    expect(farApart(d('100'), d('102.5'), d('0.5'))).toBe(true);
    expect(farApart(d('100'), d('102.4'), d('0.5'))).toBe(false);
  });
});
