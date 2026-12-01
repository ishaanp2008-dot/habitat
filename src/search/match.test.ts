import { describe, expect, it } from 'vitest';
import { MATCH_RANK_DEPTH, buildMatch, type MatchInput } from './match.ts';

const base: MatchInput = {
  termsMatched: 1,
  termsTotal: 2,
  lexicalRank: 1,
  denseRank: 1,
  denseAvailable: true,
};

describe('buildMatch', () => {
  it.each([
    [{ lexicalRank: 3, denseRank: 7 }, 'both'],
    [{ lexicalRank: 3, denseRank: null }, 'lexical_only'],
    [{ lexicalRank: null, denseRank: 7 }, 'dense_only'],
    [{ lexicalRank: 3, denseRank: null, denseAvailable: false }, 'dense_unavailable'],
  ] as const)('says which rankings hold the result: %j gives %s', (input, agreement) => {
    expect(buildMatch({ ...base, ...input }).agreement).toBe(agreement);
  });

  it(`reports ranks within the top ${String(MATCH_RANK_DEPTH)} and null below`, () => {
    const deep = buildMatch({ ...base, lexicalRank: MATCH_RANK_DEPTH, denseRank: 51 });
    expect(deep).toEqual({
      termsMatched: 1,
      termsTotal: 2,
      lexicalRank: 50,
      denseRank: null,
      agreement: 'both',
    });
  });

  it.each([
    { termsMatched: 3, termsTotal: 2 },
    { termsMatched: -1 },
    { termsMatched: 0.5 },
    { lexicalRank: 0 },
    { denseRank: 1.5 },
    { denseAvailable: false },
    { lexicalRank: null, denseRank: null },
  ])('rejects an input no search can produce: %j', (input) => {
    expect(() => buildMatch({ ...base, ...input })).toThrow(RangeError);
  });
});
