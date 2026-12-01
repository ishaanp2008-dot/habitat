import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  formatFixed,
  formatMicroUsd,
  formatPercent,
  formatRatio,
  formatSeconds,
  groupThousands,
} from './format.ts';

describe('report number formatting', () => {
  it.each([
    ['0', '0'],
    ['999', '999'],
    ['1000', '1,000'],
    ['1234567', '1,234,567'],
    ['100000000', '100,000,000'],
  ])('groups %s as %s', (digits, expected) => {
    expect(groupThousands(digits)).toBe(expected);
  });

  it('rounds exact ratios half away from zero', () => {
    expect(formatRatio(1n, 8n, 2)).toBe('0.13');
    expect(formatRatio(-1n, 8n, 2)).toBe('-0.13');
    expect(formatRatio(1n, 3n, 0)).toBe('0');
    expect(formatRatio(2n, 3n, 0)).toBe('1');
    expect(formatRatio(-1n, 1000n, 2)).toBe('0.00');
    expect(formatRatio(1234567n, 1n, 1, true)).toBe('1,234,567.0');
    expect(() => formatRatio(1n, 0n, 2)).toThrow(RangeError);
  });

  it('rounds a double at its exact binary value, unlike a decimal reading', () => {
    // 1.005 is stored as 1.00499999999999989..., so it rounds down; 0.125 is exact and rounds up.
    expect(formatFixed(1.005, 2)).toBe('1.00');
    expect(formatFixed(0.125, 2)).toBe('0.13');
    expect(formatFixed(-2.5, 0)).toBe('-3');
    expect(formatFixed(Number.NaN, 2)).toBe('n/a');
    expect(formatFixed(1e21, 0)).toBe('1000000000000000000000');
  });

  it('agrees with integer arithmetic for every integer count of hundredths', () => {
    fc.assert(
      fc.property(fc.integer({ min: -10_000_000, max: 10_000_000 }), (hundredths) => {
        expect(formatRatio(BigInt(hundredths), 100n, 2)).toBe(
          `${hundredths < 0 ? '-' : ''}${String(Math.trunc(Math.abs(hundredths) / 100))}.${String(
            Math.abs(hundredths) % 100,
          ).padStart(2, '0')}`,
        );
      }),
    );
  });

  it('writes percentages, dollars and seconds in fixed forms', () => {
    expect(formatPercent(2 / 3)).toBe('66.7%');
    expect(formatPercent(1)).toBe('100.0%');
    expect(formatMicroUsd(1_234_567n, 4)).toBe('$1.2346');
    expect(formatMicroUsd(3_000_000_000n, 2)).toBe('$3,000.00');
    expect(formatMicroUsd(10n, 4, 4n)).toBe('$0.0000');
    expect(formatSeconds(1250)).toBe('1.3 s');
  });
});

describe('grouping input', () => {
  it('refuses anything but an unsigned integer', () => {
    expect(() => groupThousands('-1')).toThrow(RangeError);
    expect(() => groupThousands('1.5')).toThrow(RangeError);
  });
});
