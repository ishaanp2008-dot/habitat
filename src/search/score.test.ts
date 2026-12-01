import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { compareIds, roundScore, SCORE_SCALE } from './score.ts';

describe('roundScore', () => {
  it('rounds to six decimals so noise below that cannot reorder results', () => {
    expect(roundScore(0.1234564)).toBe(0.123456);
    expect(roundScore(0.1234566)).toBe(0.123457);
    expect(roundScore(0.1 + 0.2)).toBe(roundScore(0.3));
  });

  it('equals the integer ranking key divided by SCORE_SCALE across the documented range', () => {
    fc.assert(
      fc.property(fc.double({ min: 1e-6, max: 1e9, noNaN: true }), (score) => {
        expect(roundScore(score)).toBe(Math.floor(score * SCORE_SCALE + 0.5) / SCORE_SCALE);
      }),
      { numRuns: 2000 },
    );
    // Values on a half step, where half-to-even or half-toward-zero rounding would differ.
    for (const score of [20.6384005, 0.0000015, 1.0000005, 123.4567895]) {
      expect(roundScore(score)).toBe(Math.floor(score * SCORE_SCALE + 0.5) / SCORE_SCALE);
    }
  });

  it('never returns negative zero', () => {
    expect(Object.is(roundScore(-0.0000001), 0)).toBe(true);
    expect(Object.is(roundScore(-0), 0)).toBe(true);
  });
});

describe('compareIds', () => {
  it('orders by UTF-8 bytes, not by UTF-16 code units', () => {
    // U+FF21 is a higher UTF-16 unit than the lead surrogate of U+1F600, but a lower code point.
    const fullwidth = String.fromCodePoint(0xff21);
    const astral = String.fromCodePoint(0x1f600);
    expect(fullwidth.charCodeAt(0)).toBeGreaterThan(astral.charCodeAt(0));
    expect(compareIds(fullwidth, astral)).toBeLessThan(0);
    expect(compareIds('a', 'a')).toBe(0);
    expect(compareIds('a', 'ab')).toBeLessThan(0);
  });
});
