import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { estimateTokens } from '../../core/tokens.ts';
import { McpToolProvider } from '../../agent/mcp-provider.ts';
import type { MonotonicClock } from '../../agent/model.ts';
import {
  dataDir,
  parseFlags,
  reportError,
  reportUsage,
  resolvePath,
  type CliIo,
} from '../../cli/command.ts';
import { badInput, intFlag } from '../cli-flags.ts';
import { mcpServerCommand, startServe } from '../processes.ts';
import { openBenchSnapshot } from '../snapshot-open.ts';
import { findCompanyFacts } from '../tasks/source-files.ts';
import { machineDescription, type MeasurementRecord } from './common.ts';
import {
  footprintRows,
  renderFootprint,
  sourceDocuments,
  toolDefinitionText,
  type FootprintResults,
} from './footprint.ts';
import {
  phaseLatency,
  renderLatency,
  requestMix,
  timeMix,
  type LatencyResults,
  type MixRequest,
  type TimedRequest,
} from './latency.ts';
import { printMeasurement, writeRecord } from './output.ts';

/**
 * `habitat measure latency`: starts `habitat serve` on the snapshot, sends the seeded mix once
 * (cold) and then `--warm-passes` more times (warm), one request at a time, timing each on
 * `clock`, and writes the record.
 */
export async function measureLatency(
  argv: readonly string[],
  io: CliIo,
  clock: MonotonicClock,
): Promise<number> {
  const parsed = parseFlags({
    args: [...argv],
    options: {
      snapshot: { type: 'string' },
      'per-kind': { type: 'string' },
      'warm-passes': { type: 'string' },
      seed: { type: 'string' },
      out: { type: 'string' },
    },
    allowPositionals: false,
  });
  if (!parsed.ok) {
    return reportUsage(io, 'measure', parsed.error);
  }
  const v = parsed.value.values;
  const perKind = intFlag(v['per-kind'], 'per-kind', 50);
  const passes = intFlag(v['warm-passes'], 'warm-passes', 5);
  if (!perKind.ok || !passes.ok) {
    return reportUsage(io, 'measure', perKind.ok ? (passes.ok ? '' : passes.error) : perKind.error);
  }
  if (v.snapshot === undefined) {
    return reportUsage(io, 'measure', '--snapshot is required');
  }
  const path = resolvePath(io, v.snapshot);
  const opened = openBenchSnapshot(path);
  if (!opened.ok) {
    return reportError(io, opened.error);
  }
  const seed = v.seed ?? 'latency-1';
  const snapshot = opened.value.reader.snapshot().id;
  let mix: MixRequest[];
  try {
    mix = requestMix(opened.value.reader, seed, perKind.value);
  } catch (error) {
    return reportError(io, badInput(error instanceof Error ? error.message : String(error)));
  } finally {
    opened.value.close();
  }
  const server = await startServe(io, path);
  if (!server.ok) {
    return reportError(io, server.error);
  }
  let cold: TimedRequest[];
  const warm: TimedRequest[] = [];
  let warmMs = 0;
  try {
    cold = (await timeMix(server.value.port, mix, clock)).timed;
    for (let pass = 0; pass < passes.value; pass++) {
      const run = await timeMix(server.value.port, mix, clock);
      warm.push(...run.timed);
      warmMs += run.totalMs;
    }
  } finally {
    server.value.stop();
  }
  const results: LatencyResults = {
    cold: phaseLatency(cold),
    warm: phaseLatency(warm),
    warmRequestsPerSecond: Math.round((warm.length / warmMs) * 10_000) / 10,
  };
  const record: MeasurementRecord<object, LatencyResults> = {
    measurement: 'latency',
    snapshot,
    machine: machineDescription(),
    settings: {
      seed,
      requestsPerPass: mix.length,
      warmPasses: passes.value,
      server: 'habitat serve on 127.0.0.1, a child process',
      client: 'one keep-alive connection, one request at a time',
    },
    results,
  };
  return printMeasurement(io, renderLatency(results), record, writeRecord(io, v.out, record));
}

/**
 * `habitat measure footprint`: for seeded fact questions, the estimated tokens of Habitat's answer
 * and tool definitions (listed by a real `habitat mcp` server) against each company's
 * companyfacts file, and writes the record.
 */
export async function measureFootprint(
  argv: readonly string[],
  io: CliIo,
  clock: MonotonicClock,
): Promise<number> {
  const parsed = parseFlags({
    args: [...argv],
    options: {
      snapshot: { type: 'string' },
      blobs: { type: 'string' },
      data: { type: 'string' },
      questions: { type: 'string' },
      seed: { type: 'string' },
      out: { type: 'string' },
    },
    allowPositionals: false,
  });
  if (!parsed.ok) {
    return reportUsage(io, 'measure', parsed.error);
  }
  const v = parsed.value.values;
  const questions = intFlag(v.questions, 'questions', 20);
  if (!questions.ok) {
    return reportUsage(io, 'measure', questions.error);
  }
  if (v.snapshot === undefined) {
    return reportUsage(io, 'measure', '--snapshot is required');
  }
  const blobs =
    v.blobs === undefined ? join(dataDir(io, v.data), 'blobs') : resolvePath(io, v.blobs);
  if (!existsSync(blobs) || !statSync(blobs).isDirectory()) {
    return reportError(
      io,
      badInput(`${blobs} is not a folder; pass --blobs with the companies' companyfacts files`),
    );
  }
  const path = resolvePath(io, v.snapshot);
  const opened = openBenchSnapshot(path);
  if (!opened.ok) {
    return reportError(io, opened.error);
  }
  const seed = v.seed ?? 'footprint-1';
  const { reader, service } = opened.value;
  const snapshot = reader.snapshot().id;
  const files = findCompanyFacts(blobs);
  const rows = footprintRows(reader, service, files, seed, questions.value);
  const sources = sourceDocuments(reader, files);
  opened.value.close();
  if (rows.length === 0) {
    return reportError(
      io,
      badInput(
        `no fact question could be sampled: no company in the snapshot has a file in ${blobs}`,
      ),
    );
  }
  const provider = await McpToolProvider.connect(mcpServerCommand(io, path), clock);
  if (!provider.ok) {
    return reportError(io, provider.error);
  }
  const definitions = toolDefinitionText(provider.value.tools());
  await provider.value.close();
  const results: FootprintResults = {
    toolDefinitionBytes: Buffer.byteLength(definitions, 'utf8'),
    toolDefinitionTokens: estimateTokens(definitions),
    sources,
    rows,
  };
  const record: MeasurementRecord<object, FootprintResults> = {
    measurement: 'footprint',
    snapshot,
    machine: machineDescription(),
    settings: {
      seed,
      questions: questions.value,
      estimator: 'estimateTokens in src/core/tokens.ts; estimates, not model token counts',
      toolDefinitions: 'name, description and input schema of each tool habitat mcp lists',
    },
    results,
  };
  return printMeasurement(io, renderFootprint(results), record, writeRecord(io, v.out, record));
}
