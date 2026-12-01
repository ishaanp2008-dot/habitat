import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Rng, createRng } from './rng.ts';

const draws = (rng: Rng, count: number): number[] =>
  Array.from({ length: count }, () => rng.next());

// An independent transcription of the published xoshiro128** step in BigInt arithmetic, so it
// shares none of the 32-bit coercion tricks of the implementation under test.
function referenceDraws(state: readonly number[], count: number): number[] {
  const mask = 0xffffffffn;
  const rotl = (x: bigint, k: bigint): bigint => ((x << k) | (x >> (32n - k))) & mask;
  let [s0, s1, s2, s3] = state.map(BigInt) as [bigint, bigint, bigint, bigint];
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(Number((rotl((s1 * 5n) & mask, 7n) * 9n) & mask));
    const t = (s1 << 9n) & mask;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl(s3, 11n);
  }
  return out;
}

describe('Rng core algorithm', () => {
  it('gives the xoshiro128** output from state 1, 2, 3, 4', () => {
    const expected = [
      11520, 0, 5927040, 70819200, 2031721883, 1637235492, 1287239034, 3734860849, 3729100597,
      4258142804,
    ];
    expect(referenceDraws([1, 2, 3, 4], 10)).toEqual(expected);
    expect(draws(new Rng([1, 2, 3, 4], 'reference'), 10)).toEqual(expected);
  });

  it('agrees with the BigInt reference from any non-zero state', () => {
    const word = fc.integer({ min: 0, max: 2 ** 32 - 1 });
    const state = fc.tuple(word, word, word, word).filter((words) => words.some((w) => w !== 0));
    fc.assert(
      fc.property(state, (words) => {
        expect(draws(new Rng(words, 'reference'), 40)).toEqual(referenceDraws(words, 40));
      }),
    );
  });

  it.each([[[0, 0, 0, 0]], [[2 ** 32, 0, 0, 0]], [[-1, 0, 0, 0]], [[0.5, 1, 1, 1]]] as [
    [number, number, number, number],
  ][])('rejects the state %j', (state) => {
    expect(() => new Rng(state, 'x')).toThrow(RangeError);
  });
});

describe('createRng', () => {
  // Pinned outputs: a change here changes every generated task set and resampling result.
  it('gives the pinned stream for the seed "habitat"', () => {
    expect(draws(createRng('habitat'), 6)).toEqual([
      2841648859, 2652149870, 934180822, 950037048, 490516800, 3691594715,
    ]);
  });

  it('gives the pinned stream for the integer seed 20261201, the same as its decimal string', () => {
    const expected = [3319083829, 3028627926, 2100546054, 3055686655];
    expect(draws(createRng(20261201), 4)).toEqual(expected);
    expect(draws(createRng('20261201'), 4)).toEqual(expected);
  });

  it('gives the pinned shuffle, sample, int and float for the seed "habitat"', () => {
    const rng = createRng('habitat');
    expect(rng.shuffle([1, 2, 3, 4, 5, 6, 7, 8])).toEqual([2, 6, 3, 1, 8, 5, 7, 4]);
    expect(rng.sample(['a', 'b', 'c', 'd', 'e'], 3)).toEqual(['c', 'a', 'd']);
    expect(rng.int(1, 6)).toBe(2);
    expect(rng.float()).toBe(0.15356480511828774);
  });

  it('gives the same stream for the same seed and different streams for different seeds', () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (a, b) => {
        expect(draws(createRng(a), 4)).toEqual(draws(createRng(a), 4));
        if (a !== b) {
          expect(draws(createRng(a), 4)).not.toEqual(draws(createRng(b), 4));
        }
      }),
    );
  });

  it.each([1.5, Number.NaN, 2 ** 53])('rejects the integer seed %s', (seed) => {
    expect(() => createRng(seed)).toThrow(RangeError);
  });
});

describe('fork', () => {
  it('gives the pinned stream for fork("tasks") of "habitat"', () => {
    expect(draws(createRng('habitat').fork('tasks'), 4)).toEqual([
      3989760146, 2962161767, 4114672651, 3467596494,
    ]);
  });

  it('does not depend on how much the parent has drawn, and does not move the parent', () => {
    const parent = createRng('habitat');
    const early = draws(parent.fork('a'), 5);
    const parentNext = draws(createRng('habitat'), 3);
    expect(draws(parent, 3)).toEqual(parentNext);
    expect(draws(parent.fork('a'), 5)).toEqual(early);
  });

  it('gives streams that differ from the parent, from other labels and from nested forks', () => {
    const root = createRng('habitat');
    const streams = [
      draws(createRng('habitat'), 4),
      draws(root.fork('a'), 4),
      draws(root.fork('b'), 4),
      draws(root.fork('a').fork('b'), 4),
      draws(root.fork('b').fork('a'), 4),
    ].map((s) => JSON.stringify(s));
    expect(new Set(streams).size).toBe(streams.length);
  });

  it('cannot be confused by a label that imitates the key structure', () => {
    const left = createRng('x').fork('y","z');
    const right = createRng('x","y').fork('z');
    expect(draws(left, 4)).not.toEqual(draws(right, 4));
  });
});

describe('ranges', () => {
  it('float stays in [0, 1)', () => {
    const rng = createRng('float');
    for (let i = 0; i < 10_000; i++) {
      const x = rng.float();
      expect(x >= 0 && x < 1).toBe(true);
    }
  });

  it('int stays within its inclusive bounds', () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.integer({ min: -1000, max: 1000 }),
        fc.integer({ min: 0, max: 2 ** 32 - 1 }),
        (seed, lo, width) => {
          const rng = createRng(seed);
          for (let i = 0; i < 20; i++) {
            const x = rng.int(lo, lo + width);
            expect(Number.isInteger(x) && x >= lo && x <= lo + width).toBe(true);
          }
        },
      ),
    );
  });

  it('int(5, 5) always returns 5 and the full 2^32 range is allowed', () => {
    const rng = createRng('edges');
    expect(rng.int(5, 5)).toBe(5);
    const x = rng.int(0, 2 ** 32 - 1);
    expect(x >= 0 && x < 2 ** 32).toBe(true);
  });

  it.each([
    [2, 1],
    [0, 2 ** 32],
    [0.5, 2],
    [0, Number.POSITIVE_INFINITY],
  ])('int(%s, %s) throws a RangeError', (lo, hi) => {
    expect(() => createRng('x').int(lo, hi)).toThrow(RangeError);
  });

  it('int is roughly uniform: chi-square over 10 buckets passes at p = 0.001', () => {
    const rng = createRng('chi-square');
    const counts = new Array<number>(10).fill(0);
    const n = 100_000;
    for (let i = 0; i < n; i++) {
      const bucket = rng.int(0, 9);
      counts[bucket] = (counts[bucket] ?? 0) + 1;
    }
    const expected = n / 10;
    const chi = counts.reduce((sum, c) => sum + (c - expected) ** 2 / expected, 0);
    // 27.88 is the 0.999 quantile of chi-square with 9 degrees of freedom.
    expect(chi).toBeLessThan(27.88);
  });

  it('rejects biased draws: a span of 3 * 2^30 never maps the top quarter of uint32', () => {
    // With a span of 3 * 2^30, plain modulo would make values below 2^30 twice as likely.
    const rng = createRng('bias');
    const span = 3 * 2 ** 30;
    let low = 0;
    const n = 30_000;
    for (let i = 0; i < n; i++) {
      if (rng.int(0, span - 1) < 2 ** 30) {
        low++;
      }
    }
    expect(Math.abs(low / n - 1 / 3)).toBeLessThan(0.02);
  });
});

describe('shuffle and sample', () => {
  it('shuffle returns a permutation in a new array and leaves the input alone', () => {
    fc.assert(
      fc.property(fc.string(), fc.array(fc.integer(), { maxLength: 30 }), (seed, items) => {
        const copy = [...items];
        const shuffled = createRng(seed).shuffle(items);
        expect(items).toEqual(copy);
        expect(shuffled).not.toBe(items);
        expect([...shuffled].sort((a, b) => a - b)).toEqual([...items].sort((a, b) => a - b));
      }),
    );
  });

  it('shuffle reaches every order of three items about equally often', () => {
    const rng = createRng('orders');
    const counts = new Map<string, number>();
    for (let i = 0; i < 6000; i++) {
      const key = rng.shuffle(['a', 'b', 'c']).join('');
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    expect(counts.size).toBe(6);
    for (const count of counts.values()) {
      expect(Math.abs(count - 1000)).toBeLessThan(150);
    }
  });

  it('sample picks count distinct positions', () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc
          .uniqueArray(fc.integer(), { maxLength: 20 })
          .chain((items) =>
            fc.tuple(fc.constant(items), fc.integer({ min: 0, max: items.length })),
          ),
        (seed, [items, count]) => {
          const picked = createRng(seed).sample(items, count);
          expect(picked).toHaveLength(count);
          expect(new Set(picked).size).toBe(count);
          expect(picked.every((item) => items.includes(item))).toBe(true);
        },
      ),
    );
  });

  it.each([-1, 4, 1.5])('sample of %s from three items throws a RangeError', (count) => {
    expect(() => createRng('x').sample([1, 2, 3], count)).toThrow(RangeError);
  });
});
