import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { estimateTokens } from './tokens.ts';

// Written out from the ASCII table, independently of the ranges in the implementation.
const dense = new Set('0123456789!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');

function oracle(text: string): number {
  const bytes = Buffer.byteLength(text, 'utf8');
  let p = 0;
  for (let i = 0; i < text.length; i++) {
    p += dense.has(text.charAt(i)) ? 1 : 0;
  }
  return Math.ceil(p / 2 + (bytes - p) / 3.5);
}

describe('estimateTokens', () => {
  it.each([
    ['', 0],
    ['a', 1],
    [' ', 1],
    ['abcdefg', 2],
    ['hello world', 4],
    ['1234', 2],
    ['2,062,000,000', 7],
    ['Revenue: $383,285,000,000', 11],
    ['é', 1],
    ['ééééééé', 4],
    ['€', 1],
    ['😀', 2],
    ['\uD800', 1],
  ])('estimates %j at %i tokens', (text, expected) => {
    expect(estimateTokens(text)).toBe(expected);
  });

  it('counts only ASCII digits and punctuation as dense, not spaces, letters or other scripts', () => {
    expect(dense.size).toBe(42);
    expect(estimateTokens('0'.repeat(14))).toBe(7);
    expect(estimateTokens(' '.repeat(14))).toBe(4);
    expect(estimateTokens('٣'.repeat(7))).toBe(4);
  });

  it('agrees with the pinned formula over UTF-8 bytes on any text, lone surrogates included', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 60 }), (text) => {
        expect(estimateTokens(text)).toBe(oracle(text));
      }),
    );
  });

  it('never decreases when text is appended, and never exceeds the parts summed', () => {
    fc.assert(
      fc.property(
        fc.string({ unit: 'binary', maxLength: 40 }),
        fc.string({ unit: 'binary', maxLength: 40 }),
        (a, b) => {
          const whole = estimateTokens(a + b);
          expect(whole).toBeGreaterThanOrEqual(Math.max(estimateTokens(a), estimateTokens(b)));
          expect(whole).toBeLessThanOrEqual(estimateTokens(a) + estimateTokens(b));
        },
      ),
    );
  });

  it('is zero only for the empty string', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', minLength: 1, maxLength: 10 }), (text) => {
        expect(estimateTokens(text)).toBeGreaterThan(0);
      }),
    );
  });
});
