import { err, ok, type Result } from '../core/result.ts';
import type { Rng } from '../core/rng.ts';

/** A point estimate with the bounds of an interval around it. */
export interface Interval {
  readonly estimate: number;
  readonly lower: number;
  readonly upper: number;
}

/** The standard normal quantile for a two-sided 95% interval. */
export const Z95 = 1.959963984540054;

function checkCount(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer: ${String(value)}`);
  }
}

/**
 * The Wilson score interval for `successes` out of `n` trials at normal quantile `z`. Bounds stay
 * within [0, 1]. Throws a RangeError unless `0 <= successes <= n` are integers and `n >= 1`.
 */
export function wilson(successes: number, n: number, z: number = Z95): Interval {
  checkCount('successes', successes);
  checkCount('n', n);
  if (n === 0 || successes > n) {
    throw new RangeError(
      `need 0 <= successes <= n and n >= 1: ${String(successes)} of ${String(n)}`,
    );
  }
  const p = successes / n;
  const z2 = z * z;
  const denominator = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;
  return {
    estimate: p,
    lower: Math.max(0, centre - half),
    upper: Math.min(1, centre + half),
  };
}

/**
 * The two-sided exact McNemar p-value for `b` and `c` discordant pairs: twice the binomial(b + c,
 * 1/2) probability of a count at most min(b, c), capped at 1. Computed with integers, so it is
 * exact to the precision of the returned double. Throws a RangeError for counts that are not
 * non-negative integers.
 */
export function mcnemarExact(b: number, c: number): number {
  checkCount('b', b);
  checkCount('c', c);
  const n = b + c;
  if (n === 0) {
    return 1;
  }
  const k = Math.min(b, c);
  let term = 1n;
  let tail = 1n;
  for (let i = 1; i <= k; i++) {
    term = (term * BigInt(n - i + 1)) / BigInt(i);
    tail += term;
  }
  const total = 1n << BigInt(n);
  const doubled = 2n * tail;
  if (doubled >= total) {
    return 1;
  }
  const scale = 10n ** 18n;
  return Number((doubled * scale) / total) / 1e18;
}

/** One paired observation: the same unit measured under `a` and `b`, in cluster `cluster`. */
export interface PairedUnit {
  readonly cluster: string;
  readonly a: number;
  readonly b: number;
}

/**
 * Bootstrap settings. `replicates` resamples are drawn; `hierarchical` also resamples units
 * within each drawn cluster. Intervals are two-sided at `level`.
 */
export interface BootstrapOptions {
  readonly replicates: number;
  readonly level: number;
  readonly hierarchical: boolean;
}

/** 10,000 replicates, 95%, clusters then units within them (protocol section 9.3). */
export const PROTOCOL_BOOTSTRAP: BootstrapOptions = {
  replicates: 10_000,
  level: 0.95,
  hierarchical: true,
};

function clustersOf(units: readonly PairedUnit[]): readonly (readonly PairedUnit[])[] {
  const groups = new Map<string, PairedUnit[]>();
  for (const unit of units) {
    const group = groups.get(unit.cluster);
    if (group === undefined) {
      groups.set(unit.cluster, [unit]);
    } else {
      group.push(unit);
    }
  }
  return [...groups.keys()]
    .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
    .map((key) => groups.get(key) ?? []);
}

interface Sums {
  a: number;
  b: number;
  n: number;
}

function resample(clusters: readonly (readonly PairedUnit[])[], rng: Rng, within: boolean): Sums {
  const sums: Sums = { a: 0, b: 0, n: 0 };
  let remaining = clusters.length;
  while (remaining > 0) {
    remaining -= 1;
    const cluster = clusters[rng.int(0, clusters.length - 1)] ?? [];
    for (const own of cluster) {
      const unit = within ? (cluster[rng.int(0, cluster.length - 1)] ?? own) : own;
      sums.a += unit.a;
      sums.b += unit.b;
      sums.n += 1;
    }
  }
  return sums;
}

function checkBootstrap(units: readonly PairedUnit[], options: BootstrapOptions): void {
  if (units.length === 0) {
    throw new RangeError('the bootstrap needs at least one unit');
  }
  if (!Number.isSafeInteger(options.replicates) || options.replicates < 1) {
    throw new RangeError(`replicates must be a positive integer: ${String(options.replicates)}`);
  }
  if (!(options.level > 0 && options.level < 1)) {
    throw new RangeError(`level must be between 0 and 1: ${String(options.level)}`);
  }
}

/**
 * The percentile interval of `values` at `level`: with the values sorted, the bounds are the
 * values at positions floor(B * alpha / 2) and ceil(B * (1 - alpha / 2)) - 1 (0-based), where
 * alpha = 1 - level. Throws a RangeError for an empty list.
 */
export function percentileBounds(values: readonly number[], level: number): [number, number] {
  if (values.length === 0) {
    throw new RangeError('no values');
  }
  const sorted = [...values].sort((x, y) => x - y);
  const alpha = 1 - level;
  const count = sorted.length;
  const lowIndex = Math.min(count - 1, Math.floor((count * alpha) / 2));
  const highIndex = Math.max(0, Math.ceil(count * (1 - alpha / 2)) - 1);
  return [sorted[lowIndex] ?? Number.NaN, sorted[highIndex] ?? Number.NaN];
}

/**
 * The mean of `a - b` over all units, with a percentile bootstrap interval that resamples whole
 * clusters with replacement (and units within them when `hierarchical`), keeping each unit's pair
 * together. The same `rng` state gives the same interval. Throws a RangeError for no units or bad
 * options.
 */
export function pairedBootstrapDifference(
  units: readonly PairedUnit[],
  rng: Rng,
  options: BootstrapOptions = PROTOCOL_BOOTSTRAP,
): Interval {
  checkBootstrap(units, options);
  const clusters = clustersOf(units);
  const draws: number[] = [];
  for (let r = 0; r < options.replicates; r++) {
    const sums = resample(clusters, rng, options.hierarchical);
    draws.push((sums.a - sums.b) / sums.n);
  }
  const estimate = units.reduce((total, unit) => total + unit.a - unit.b, 0) / units.length;
  const [lower, upper] = percentileBounds(draws, options.level);
  return { estimate, lower, upper };
}

/** One observation, in cluster `cluster`. */
export interface ClusteredValue {
  readonly cluster: string;
  readonly value: number;
}

/**
 * The mean of `value` over all units, with a percentile bootstrap interval resampled as in
 * `pairedBootstrapDifference`. A mean is a paired difference against zero, so for the same units
 * and `rng` state the result equals `pairedBootstrapDifference` with every `b` at zero. Throws a
 * RangeError for no units or bad options.
 */
export function bootstrapMean(
  units: readonly ClusteredValue[],
  rng: Rng,
  options: BootstrapOptions = PROTOCOL_BOOTSTRAP,
): Interval {
  const paired = units.map((unit) => ({ cluster: unit.cluster, a: unit.value, b: 0 }));
  return pairedBootstrapDifference(paired, rng, options);
}

/** A ratio of means with its interval, and how many replicates had a zero denominator. */
export interface RatioInterval extends Interval {
  readonly undefinedReplicates: number;
}

/**
 * The ratio mean(a) / mean(b) with a percentile bootstrap interval resampled as in
 * `pairedBootstrapDifference`. Replicates whose mean of `b` is zero have no ratio; they are left
 * out of the interval and counted. Fails when the observed mean of `b` is zero or no replicate
 * has a ratio.
 */
export function ratioOfMeansBootstrap(
  units: readonly PairedUnit[],
  rng: Rng,
  options: BootstrapOptions = PROTOCOL_BOOTSTRAP,
): Result<RatioInterval, 'zero_denominator'> {
  checkBootstrap(units, options);
  const sumA = units.reduce((total, unit) => total + unit.a, 0);
  const sumB = units.reduce((total, unit) => total + unit.b, 0);
  if (sumB === 0) {
    return err('zero_denominator');
  }
  const clusters = clustersOf(units);
  const draws: number[] = [];
  let undefinedReplicates = 0;
  for (let r = 0; r < options.replicates; r++) {
    const sums = resample(clusters, rng, options.hierarchical);
    if (sums.b === 0) {
      undefinedReplicates += 1;
    } else {
      draws.push(sums.a / sums.b);
    }
  }
  if (draws.length === 0) {
    return err('zero_denominator');
  }
  const [lower, upper] = percentileBounds(draws, options.level);
  return ok({ estimate: sumA / sumB, lower, upper, undefinedReplicates });
}

/**
 * The two-sided sign-flip permutation p-value for a paired difference at the cluster level: the
 * differences `a - b` are summed per cluster, and each of `draws` permutations flips every
 * cluster's sum with probability 1/2. The p-value is (1 + count of |permuted total| >= |observed
 * total|) / (1 + draws), so it is never zero. Throws a RangeError for no units or fewer than one
 * draw.
 */
export function signFlipTest(units: readonly PairedUnit[], rng: Rng, draws: number): number {
  if (units.length === 0 || !Number.isSafeInteger(draws) || draws < 1) {
    throw new RangeError('the sign-flip test needs units and a positive number of draws');
  }
  const totals = clustersOf(units).map((cluster) =>
    cluster.reduce((sum, unit) => sum + unit.a - unit.b, 0),
  );
  const observed = Math.abs(totals.reduce((sum, value) => sum + value, 0));
  let extreme = 0;
  for (let d = 0; d < draws; d++) {
    let total = 0;
    for (const value of totals) {
      total += (rng.next() & 1) === 1 ? value : -value;
    }
    // A relative slack absorbs rounding, so a permutation equal to the observed total counts.
    if (Math.abs(total) >= observed * (1 - 1e-12)) {
      extreme += 1;
    }
  }
  return (1 + extreme) / (1 + draws);
}
