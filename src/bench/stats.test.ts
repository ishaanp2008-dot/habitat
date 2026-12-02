import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createRng } from '../core/rng.ts';
import {
  bootstrapMean,
  pairedBootstrapDifference,
  percentileBounds,
  ratioOfMeansBootstrap,
  type BootstrapOptions,
  type PairedUnit,
} from './stats.ts';

const quick: BootstrapOptions = { replicates: 2000, level: 0.95 };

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
  const options: BootstrapOptions = { replicates: 300, level: 0.95 };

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
