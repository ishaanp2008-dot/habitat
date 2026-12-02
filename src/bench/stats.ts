import { err, ok, type Result } from '../core/result.ts';
import type { Rng } from '../core/rng.ts';

/** A point estimate with the bounds of an interval around it. */
export interface Interval {
  readonly estimate: number;
  readonly lower: number;
  readonly upper: number;
}

/** One paired observation: the same unit measured under `a` and `b`, in cluster `cluster`. */
export interface PairedUnit {
  readonly cluster: string;
  readonly a: number;
  readonly b: number;
}

/**
 * Bootstrap settings. `replicates` resamples are drawn, each of whole clusters with replacement.
 * Intervals are two-sided at `level`.
 */
export interface BootstrapOptions {
  readonly replicates: number;
  readonly level: number;
}

/** 10,000 replicates, 95%. `summarize` in report.ts makes each task a cluster. */
export const PROTOCOL_BOOTSTRAP: BootstrapOptions = {
  replicates: 10_000,
  level: 0.95,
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

function resample(clusters: readonly (readonly PairedUnit[])[], rng: Rng): Sums {
  const sums: Sums = { a: 0, b: 0, n: 0 };
  let remaining = clusters.length;
  while (remaining > 0) {
    remaining -= 1;
    const cluster = clusters[rng.int(0, clusters.length - 1)] ?? [];
    for (const unit of cluster) {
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
 * clusters with replacement, keeping each unit's pair together. The same `rng` state gives the same interval. Throws a RangeError for no units or bad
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
    const sums = resample(clusters, rng);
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
    const sums = resample(clusters, rng);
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
