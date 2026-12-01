import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createRng } from '../core/rng.ts';
import {
  bootstrapMean,
  mcnemarExact,
  pairedBootstrapDifference,
  percentileBounds,
  ratioOfMeansBootstrap,
  signFlipTest,
  wilson,
  type BootstrapOptions,
  type PairedUnit,
} from './stats.ts';

describe('the Wilson interval', () => {
  // Newcombe (1998), Statistics in Medicine 17:857-872, Table I, method 3 (score interval).
  it.each([
    [81, 263, 0.2553, 0.3662],
    [15, 148, 0.0624, 0.1605],
    [0, 20, 0, 0.1611],
    [1, 29, 0.0061, 0.1718],
    [29, 29, 0.883, 1],
  ])('gives the published interval for %i of %i', (successes, n, lower, upper) => {
    const interval = wilson(successes, n);
    expect(interval.estimate).toBe(successes / n);
    expect(interval.lower).toBeCloseTo(lower, 4);
    expect(interval.upper).toBeCloseTo(upper, 4);
  });

  it('always contains the estimate and stays within [0, 1]', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5000 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (n, share) => {
          const successes = Math.floor(share * n);
          const interval = wilson(successes, n);
          expect(interval.lower).toBeGreaterThanOrEqual(0);
          expect(interval.upper).toBeLessThanOrEqual(1);
          expect(interval.lower).toBeLessThanOrEqual(interval.estimate + 1e-12);
          expect(interval.upper).toBeGreaterThanOrEqual(interval.estimate - 1e-12);
        },
      ),
    );
  });

  it('refuses impossible counts', () => {
    expect(() => wilson(0, 0)).toThrow(RangeError);
    expect(() => wilson(3, 2)).toThrow(RangeError);
    expect(() => wilson(-1, 2)).toThrow(RangeError);
  });
});

describe('the exact McNemar test', () => {
  // Two-sided exact binomial tail over the discordant pairs, worked by hand:
  // (1, 8): 2 * (1 + 9) / 2^9; (2, 10): 2 * (1 + 12 + 66) / 2^12; (0, 5): 2 / 2^5.
  it.each([
    [1, 8, 20 / 512],
    [8, 1, 20 / 512],
    [2, 10, 158 / 4096],
    [0, 5, 2 / 32],
    [3, 3, 1],
    [0, 0, 1],
    [4, 5, 1],
  ])('gives p for b = %i, c = %i', (b, c, p) => {
    expect(mcnemarExact(b, c)).toBe(p);
  });

  it('stays exact for many pairs, where 2^n overflows a double', () => {
    const p = mcnemarExact(600, 600);
    expect(p).toBe(1);
    const tiny = mcnemarExact(0, 1100);
    expect(tiny).toBe(0);
    expect(mcnemarExact(500, 700)).toBeGreaterThan(0);
    expect(mcnemarExact(500, 700)).toBeLessThan(1e-7);
  });
});

const quick: BootstrapOptions = { replicates: 2000, level: 0.95, hierarchical: false };

function units(differences: readonly number[], perCluster = 1): PairedUnit[] {
  return differences.map((d, i) => ({
    cluster: `c${String(Math.floor(i / perCluster))}`,
    a: 1 + d,
    b: 1,
  }));
}

describe('the paired bootstrap', () => {
  it('is the same for the same seed and differs for another', () => {
    // Twenty single-unit clusters with distinct differences, so replicate means rarely tie.
    const data = units(Array.from({ length: 20 }, (_, i) => ((i * 37) % 20) / 10 - 0.8));
    const one = pairedBootstrapDifference(data, createRng('seed-a'), quick);
    const again = pairedBootstrapDifference(data, createRng('seed-a'), quick);
    const other = pairedBootstrapDifference(data, createRng('seed-b'), quick);
    expect(again).toEqual(one);
    expect([other.lower, other.upper]).not.toEqual([one.lower, one.upper]);
    expect(one.estimate).toBeCloseTo(0.15, 12);
    expect(one.lower).toBeLessThanOrEqual(one.estimate);
    expect(one.upper).toBeGreaterThanOrEqual(one.estimate);
  });

  it('gives a zero-width interval when every difference is the same', () => {
    const interval = pairedBootstrapDifference(units([0.25, 0.25, 0.25]), createRng(1), quick);
    expect(interval).toEqual({ estimate: 0.25, lower: 0.25, upper: 0.25 });
  });

  it('keeps a cluster together, so one cluster cannot be split across replicates', () => {
    // Two clusters with opposite effects: every replicate mean is +1, 0 or -1.
    const data: PairedUnit[] = [
      { cluster: 'x', a: 2, b: 1 },
      { cluster: 'x', a: 2, b: 1 },
      { cluster: 'y', a: 0, b: 1 },
      { cluster: 'y', a: 0, b: 1 },
    ];
    const interval = pairedBootstrapDifference(data, createRng(7), quick);
    expect([-1, 0, 1]).toContain(interval.lower);
    expect([-1, 0, 1]).toContain(interval.upper);
  });

  it('resamples within clusters only when asked to', () => {
    const data = units([1, 0, 1, 0, 1, 0], 3);
    const flat = pairedBootstrapDifference(data, createRng(3), quick);
    const nested = pairedBootstrapDifference(data, createRng(3), { ...quick, hierarchical: true });
    expect(flat.estimate).toBe(nested.estimate);
    expect([flat.lower, flat.upper]).not.toEqual([nested.lower, nested.upper]);
  });

  it('refuses no data and bad options', () => {
    expect(() => pairedBootstrapDifference([], createRng(1), quick)).toThrow(RangeError);
    expect(() =>
      pairedBootstrapDifference(units([1]), createRng(1), { ...quick, replicates: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      pairedBootstrapDifference(units([1]), createRng(1), { ...quick, level: 1 }),
    ).toThrow(RangeError);
  });
});

describe('percentile bounds', () => {
  it('take the documented positions of the sorted values', () => {
    const values = Array.from({ length: 1000 }, (_, i) => 999 - i);
    expect(percentileBounds(values, 0.95)).toEqual([25, 974]);
    expect(percentileBounds([5], 0.95)).toEqual([5, 5]);
    expect(() => percentileBounds([], 0.95)).toThrow(RangeError);
  });
});

describe('the ratio of means', () => {
  it('is the ratio of the sums, with a seeded interval around it', () => {
    const data: PairedUnit[] = [
      { cluster: 'a', a: 30, b: 10 },
      { cluster: 'b', a: 20, b: 10 },
      { cluster: 'c', a: 10, b: 10 },
    ];
    const result = ratioOfMeansBootstrap(data, createRng('r'), quick);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.estimate).toBe(2);
    expect(result.value.lower).toBeGreaterThanOrEqual(1);
    expect(result.value.upper).toBeLessThanOrEqual(3);
    expect(result.value.undefinedReplicates).toBe(0);
    expect(ratioOfMeansBootstrap(data, createRng('r'), quick)).toEqual(result);
  });

  it('counts replicates with a zero denominator and refuses a zero observed denominator', () => {
    const data: PairedUnit[] = [
      { cluster: 'a', a: 1, b: 0 },
      { cluster: 'b', a: 1, b: 2 },
    ];
    const result = ratioOfMeansBootstrap(data, createRng(9), quick);
    expect(result.ok && result.value.undefinedReplicates > 0).toBe(true);
    expect(ratioOfMeansBootstrap([{ cluster: 'a', a: 1, b: 0 }], createRng(9), quick)).toEqual({
      ok: false,
      error: 'zero_denominator',
    });
  });
});

describe('the sign-flip test', () => {
  it('gives p = 1 when there is no difference', () => {
    expect(signFlipTest(units([0, 0, 0, 0]), createRng(1), 999)).toBe(1);
  });

  it('approaches 2 / 2^K when all K clusters favour one arm equally', () => {
    const p = signFlipTest(units([1, 1, 1, 1, 1, 1]), createRng('flip'), 20000);
    expect(p).toBeGreaterThan(0.025);
    expect(p).toBeLessThan(0.038);
  });

  it('is seed-stable and never zero', () => {
    const data = units([0.5, 0.2, 0.9, 0.1, 0.4, 0.3, 0.7, 0.6, 0.8, 1.0, 0.2, 0.3]);
    const p = signFlipTest(data, createRng('s'), 5000);
    expect(signFlipTest(data, createRng('s'), 5000)).toBe(p);
    expect(p).toBeGreaterThan(0);
    expect(() => signFlipTest([], createRng(1), 10)).toThrow(RangeError);
  });
});

describe('a ratio with no defined replicate', () => {
  it('is refused rather than reported', () => {
    const data: PairedUnit[] = [
      { cluster: 'a', a: 1, b: 0 },
      { cluster: 'b', a: 1, b: 0 },
      { cluster: 'c', a: 1, b: 3 },
    ];
    // With one replicate, some seed draws only the clusters whose denominator is zero.
    const seeds = Array.from({ length: 50 }, (_, i) => i);
    const outcomes = seeds.map((seed) =>
      ratioOfMeansBootstrap(data, createRng(seed), { ...quick, replicates: 1 }),
    );
    expect(outcomes.some((result) => !result.ok)).toBe(true);
    expect(outcomes.some((result) => result.ok)).toBe(true);
  });
});

describe('the bootstrap mean', () => {
  const options: BootstrapOptions = { replicates: 300, level: 0.95, hierarchical: false };

  it('is the paired difference against zero, and its interval lies within the data', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 12 }),
        fc.string(),
        (counts, seed) => {
          const units = counts.map((count, i) => ({ cluster: 't' + String(i), value: count / 4 }));
          const mean = bootstrapMean(units, createRng(seed), options);
          const paired = pairedBootstrapDifference(
            units.map((unit) => ({ cluster: unit.cluster, a: unit.value, b: 0 })),
            createRng(seed),
            options,
          );
          expect(mean).toEqual(paired);
          const values = units.map((unit) => unit.value);
          expect(mean.estimate).toBeCloseTo(values.reduce((a, b) => a + b, 0) / values.length, 12);
          expect(mean.lower).toBeGreaterThanOrEqual(Math.min(...values));
          expect(mean.upper).toBeLessThanOrEqual(Math.max(...values));
          expect(mean.lower).toBeLessThanOrEqual(mean.upper);
        },
      ),
      { numRuns: 50 },
    );
  });
});
