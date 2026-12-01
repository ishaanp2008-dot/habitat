import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RRF_K, reciprocalRankFusion } from './fusion.ts';
import { compareIds, roundScore } from './score.ts';

const id = fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f', 'g');
const ranking = fc.uniqueArray(id, { maxLength: 7 });
const rankings = fc.array(ranking, { minLength: 1, maxLength: 4 });

interface Scored {
  readonly id: string;
  readonly score: number;
}

const byScore = (items: readonly Scored[]): string[] =>
  items.toSorted((a, b) => b.score - a.score || compareIds(a.id, b.id)).map((item) => item.id);

describe('reciprocalRankFusion', () => {
  it('scores by the published formula with k = 60', () => {
    expect(RRF_K).toBe(60);
    expect(
      reciprocalRankFusion([
        ['a', 'b'],
        ['b', 'c'],
      ]),
    ).toEqual([
      { id: 'b', score: roundScore(1 / 62 + 1 / 61), ranks: [2, 1] },
      { id: 'a', score: roundScore(1 / 61), ranks: [1, null] },
      { id: 'c', score: roundScore(1 / 62), ranks: [null, 2] },
    ]);
  });

  it('puts an item ranked first in every list strictly first', () => {
    fc.assert(
      fc.property(rankings, (lists) => {
        const [top, ...others] = reciprocalRankFusion(lists.map((list) => ['top', ...list]));
        expect(top?.id).toBe('top');
        expect(others.every((item) => item.score < (top?.score ?? 0))).toBe(true);
      }),
    );
  });

  it('keeps an item missing from some lists, scored from the lists that hold it', () => {
    fc.assert(
      fc.property(rankings, ranking, (lists, extra) => {
        const fused = reciprocalRankFusion([...lists, extra]);
        const ids = new Set([...lists.flat(), ...extra]);
        expect(fused.map((item) => item.id).toSorted()).toEqual([...ids].toSorted());
        for (const item of fused) {
          const present = item.ranks.filter((rank) => rank !== null);
          expect(present.length).toBeGreaterThan(0);
          const sum = present.reduce((total, rank) => total + 1 / (RRF_K + rank), 0);
          expect(item.score).toBe(roundScore(sum));
        }
      }),
    );
  });

  it('depends only on positions, not on the scores that ordered each list', () => {
    const scored = fc.uniqueArray(
      fc.record({ id, score: fc.double({ min: -1e6, max: 1e6, noNaN: true }) }),
      { selector: (item) => item.id, maxLength: 7 },
    );
    const factor = fc.double({ min: 0.001, max: 1000, noNaN: true });
    fc.assert(
      fc.property(fc.array(scored, { minLength: 1, maxLength: 3 }), factor, (lists, scale) => {
        const rescaled = lists.map((items) =>
          items.map((item) => ({ id: item.id, score: item.score * scale + 12345 })),
        );
        // A positive affine change keeps each order except where rounding creates an exact tie.
        fc.pre(
          rescaled.every((items, i) => byScore(items).join() === byScore(lists[i] ?? []).join()),
        );
        expect(reciprocalRankFusion(rescaled.map(byScore))).toEqual(
          reciprocalRankFusion(lists.map(byScore)),
        );
      }),
    );
  });

  it('orders ties by id bytes and does not depend on the order of the lists', () => {
    fc.assert(
      fc.property(rankings, (lists) => {
        const forward = reciprocalRankFusion(lists);
        const backward = reciprocalRankFusion(lists.toReversed());
        const pairs = (items: typeof forward) => items.map((item) => [item.id, item.score]);
        expect(pairs(backward)).toEqual(pairs(forward));
        forward.slice(1).forEach((b, i) => {
          const a = forward[i];
          const ordered =
            a !== undefined &&
            (a.score > b.score || (a.score === b.score && compareIds(a.id, b.id) < 0));
          expect(ordered).toBe(true);
        });
      }),
    );
    expect(reciprocalRankFusion([['b'], ['a']]).map((item) => item.id)).toEqual(['a', 'b']);
  });

  it('rejects an id repeated within one list and an invalid k', () => {
    expect(() => reciprocalRankFusion([['a', 'a']])).toThrow(RangeError);
    expect(() => reciprocalRankFusion([['a']], -1)).toThrow(RangeError);
    expect(() => reciprocalRankFusion([['a']], Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(reciprocalRankFusion([])).toEqual([]);
  });
});
