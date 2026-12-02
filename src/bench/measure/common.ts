import { cpus, release } from 'node:os';
import { formatRatio } from '../format.ts';

/** The machine a measurement ran on, recorded with every result. */
export interface MachineDescription {
  readonly cpu: string;
  readonly cores: number;
  readonly node: string;
  readonly platform: string;
}

/** The CPU model and logical core count, the Node version and the platform of this process. */
export function machineDescription(): MachineDescription {
  const list = cpus();
  return {
    cpu: list[0]?.model.trim() ?? 'unknown',
    cores: list.length,
    node: process.version,
    platform: `${process.platform} ${release()} ${process.arch}`,
  };
}

/**
 * The JSON record a measurement writes: what was measured, on which machine and snapshot, with
 * the settings that fix the measurement and its results.
 */
export interface MeasurementRecord<Settings, Results> {
  readonly measurement: 'latency' | 'footprint' | 'index' | 'retrieval';
  readonly snapshot: string;
  readonly machine: MachineDescription;
  readonly settings: Settings;
  readonly results: Results;
}

/**
 * The nearest-rank percentile of `values` (`share` from 0 to 1): the smallest value with at least
 * that share of values at or below it. Zero for no values.
 */
export function percentile(values: readonly number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? 0;
}

/** The p50, p95 and p99 of a set of timings, in milliseconds. */
export interface Percentiles {
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
}

/** Nearest-rank p50, p95 and p99 of `ms`, rounded to microseconds. */
export function percentiles(ms: readonly number[]): Percentiles {
  const round = (value: number): number => Math.round(value * 1000) / 1000;
  return {
    n: ms.length,
    p50: round(percentile(ms, 0.5)),
    p95: round(percentile(ms, 0.95)),
    p99: round(percentile(ms, 0.99)),
  };
}

/** Milliseconds with two decimals. */
export function formatMs(ms: number): string {
  return Number.isFinite(ms) ? formatRatio(BigInt(Math.round(ms * 1000)), 1000n, 2) : 'n/a';
}

/** A whole number with thousands separators. */
export function formatCount(value: number): string {
  return formatRatio(BigInt(Math.round(value)), 1n, 0, true);
}

/** The line that names the machine under a measurement table. */
export function machineLine(machine: MachineDescription, snapshot: string): string {
  return (
    `Measured on ${machine.cpu} (${String(machine.cores)} logical cores), Node ${machine.node}, ` +
    `${machine.platform}; snapshot ${snapshot.slice(0, 12)}.`
  );
}
