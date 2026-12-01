import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Decimal } from '../contracts/ids.ts';
import { classifyChange, countChanges, foldValues, isSplitRatio } from './head.ts';

const d = (value: string): Decimal => value as Decimal;

describe('classifyChange', () => {
  it.each([
    ['2062000000', '2062000000', 'USD', 'confirmed'],
    ['2062000000', '2100000000', 'USD', 'rounding'],
    ['2100000000', '2062000000', 'USD', 'rounding'],
    ['5', '5000', 'USD', 'rescaled'],
    ['1500000', '1.5', 'USD', 'rescaled'],
    ['11.89', '2.97', 'USD/shares', 'rescaled'],
    ['11.89', '2.97', 'USD', 'changed'],
    ['100', '-100000', 'USD', 'changed'],
    ['100', '0', 'shares', 'changed'],
    ['100', '101', 'USD', 'changed'],
    ['110', '107', 'USD', 'rounding'],
    ['120', '107', 'USD', 'changed'],
  ])('classifies %s then %s in %s as %s', (head, next, unit, expected) => {
    expect(classifyChange(d(head), d(next), unit)).toBe(expected);
  });

  // The table tests of the specification, section 4.2.
  it.each([
    ['2062000000', '2100000000', 'rounding'],
    ['2000000000', '2400000000', 'changed'],
    ['11.89', '12', 'rounding'],
    ['0.45', '0.5', 'changed'],
    ['2062000000', '2062000', 'rescaled'],
  ])('follows the specification table: %s then %s is %s', (head, next, expected) => {
    expect(classifyChange(d(head), d(next), 'USD')).toBe(expected);
  });

  it('never calls a pair rounding when either side has one significant digit', () => {
    const oneDigit = fc
      .tuple(fc.integer({ min: 1, max: 9 }), fc.integer({ min: 0, max: 9 }))
      .map(([digit, zeros]) => d(`${String(digit)}${'0'.repeat(zeros)}`));
    const other = fc.integer({ min: 1, max: 10_000_000 }).map((n) => d(String(n)));
    fc.assert(
      fc.property(oneDigit, other, fc.boolean(), (single, value, singleFirst) => {
        const [head, next] = singleFirst ? [single, value] : [value, single];
        expect(classifyChange(head, next, 'USD')).not.toBe('rounding');
      }),
    );
  });
});

describe('isSplitRatio', () => {
  it('accepts ratios within 2% of an integer from 2 to 100, in either order', () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 100 }), fc.integer({ min: 1, max: 10_000 }), (k, n) => {
        const small = d(String(n * 50));
        const large = d(String(n * 50 * k + n)); // k + 0.02, inside 2%
        expect(isSplitRatio(small, large)).toBe(true);
        expect(isSplitRatio(large, small)).toBe(true);
      }),
    );
  });

  it('rejects a ratio below 2, above 102, or between two factors, and mixed signs', () => {
    expect(isSplitRatio(d('100'), d('150'))).toBe(false);
    expect(isSplitRatio(d('1'), d('103'))).toBe(false);
    expect(isSplitRatio(d('100'), d('250'))).toBe(false);
    expect(isSplitRatio(d('-1'), d('4'))).toBe(false);
    expect(isSplitRatio(d('0'), d('4'))).toBe(false);
  });
});

describe('foldValues', () => {
  it('keeps the more precise value through repeated roundings and counts no change', () => {
    const values = ['2062000000', '2100000000', '2100000000', '2100000000', '2062000000'].map(d);
    const steps = foldValues(values, 'USD');
    expect(steps.map((s) => s.class)).toEqual([
      'first',
      'rounding',
      'rounding',
      'rounding',
      'confirmed',
    ]);
    expect(steps.every((s) => values[s.head] === d('2062000000'))).toBe(true);
    expect(countChanges(steps)).toEqual({ confirmed: 1, rounding: 3, rescaled: 0, changed: 0 });
  });

  it('moves the head to a more precise rounding, a rescale and a change', () => {
    const values = ['2100000000', '2062000000', '2062000', '7'].map(d);
    const steps = foldValues(values, 'USD');
    expect(steps.map((s) => [s.class, s.head])).toEqual([
      ['first', 0],
      ['rounding', 1],
      ['rescaled', 2],
      ['changed', 3],
    ]);
  });

  it('moves the head to a one-digit value that follows a two-digit one', () => {
    const values = ['0.45', '0.5', '0.5'].map(d);
    const steps = foldValues(values, 'USD');
    expect(steps.map((s) => [s.class, s.head])).toEqual([
      ['first', 0],
      ['changed', 1],
      ['confirmed', 1],
    ]);
    expect(countChanges(steps)).toEqual({ confirmed: 1, rounding: 0, rescaled: 0, changed: 1 });
  });

  it('returns one step per value, the first one first, and an empty fold for no values', () => {
    expect(foldValues([], 'USD')).toEqual([]);
    fc.assert(
      fc.property(fc.array(fc.constantFrom('1', '1.0001', '1000', '2', '-2').map(d)), (values) => {
        const steps = foldValues(values, 'shares');
        expect(steps).toHaveLength(values.length);
        steps.forEach((step, i) => {
          expect(step.class === 'first').toBe(i === 0);
          expect(step.head).toBeLessThanOrEqual(i);
        });
      }),
    );
  });
});
