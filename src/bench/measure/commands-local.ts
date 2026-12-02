import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MonotonicClock } from '../../agent/model.ts';
import {
  dataDir,
  parseFlags,
  reportError,
  reportUsage,
  resolvePath,
  type CliIo,
} from '../../cli/command.ts';
import { openServed } from '../../cli/compose.ts';
import { denseOptions } from '../../cli/dense.ts';
import { MAX_SEARCH_K } from '../../contracts/tools.ts';
import { openSnapshot } from '../../store/snapshot.ts';
import { intFlag } from '../cli-flags.ts';
import { openBenchSnapshot } from '../snapshot-open.ts';
import { machineDescription, type MeasurementRecord } from './common.ts';
import { indexCounts, renderIndex, timeBuild } from './index-stats.ts';
import { printMeasurement, writeRecord } from './output.ts';
import {
  DENSE_ROW_NOTE,
  denseOrder,
  lexicalOrder,
  methodScores,
  renderRetrieval,
  retrievalQueries,
  serviceRanker,
  type MethodScores,
} from './retrieval.ts';

/**
 * `habitat measure index`: builds the latest commit of the data directory into a fresh scratch
 * folder and verifies it, timing both on `clock`, counts what the file holds, and writes the
 * record. The scratch folder is removed afterwards.
 */
export function measureIndex(argv: readonly string[], io: CliIo, clock: MonotonicClock): number {
  const parsed = parseFlags({
    args: [...argv],
    options: { data: { type: 'string' }, out: { type: 'string' } },
    allowPositionals: false,
  });
  if (!parsed.ok) {
    return reportUsage(io, 'measure', parsed.error);
  }
  const v = parsed.value.values;
  const scratch = mkdtempSync(join(tmpdir(), 'hab-index-'));
  try {
    const build = timeBuild(dataDir(io, v.data), scratch, clock);
    if (!build.ok) {
      return reportError(io, build.error);
    }
    const file = openSnapshot(build.value.path);
    if (!file.ok) {
      return reportError(io, file.error);
    }
    const counts = indexCounts(file.value);
    file.value.close();
    const { id, bytes, seq, buildMs, verifyMs } = build.value;
    const record: MeasurementRecord<object, object> = {
      measurement: 'index',
      snapshot: id,
      machine: machineDescription(),
      settings: { seq, built: 'the latest commit, into an empty folder' },
      results: { ...counts, snapshotBytes: bytes, buildMs, verifyMs },
    };
    return printMeasurement(
      io,
      renderIndex(counts, build.value),
      record,
      writeRecord(io, v.out, record),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * `habitat measure retrieval`: scores lexical search on the seeded queries, and dense and fused
 * search when the served snapshot fuses (it holds vectors and `HABITAT_MODEL_DIR` has the model);
 * otherwise it says why they were not measured. Writes the record.
 */
export async function measureRetrieval(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseFlags({
    args: [...argv],
    options: {
      snapshot: { type: 'string' },
      sentences: { type: 'string' },
      seed: { type: 'string' },
      out: { type: 'string' },
    },
    allowPositionals: false,
  });
  if (!parsed.ok) {
    return reportUsage(io, 'measure', parsed.error);
  }
  const v = parsed.value.values;
  const sentences = intFlag(v.sentences, 'sentences', 3);
  if (!sentences.ok) {
    return reportUsage(io, 'measure', sentences.error);
  }
  if (v.snapshot === undefined) {
    return reportUsage(io, 'measure', '--snapshot is required');
  }
  const path = resolvePath(io, v.snapshot);
  const lexical = openBenchSnapshot(path);
  if (!lexical.ok) {
    return reportError(io, lexical.error);
  }
  const seed = v.seed ?? 'retrieval-1';
  const snapshot = lexical.value.reader.snapshot().id;
  const queries = retrievalQueries(lexical.value.reader, seed, sentences.value);
  const methods: MethodScores[] = [];
  let denseMissing: string | null = null;
  try {
    const scored = await methodScores(
      'lexical',
      queries,
      serviceRanker(lexical.value.service, lexicalOrder),
    );
    if (!scored.ok) {
      return reportError(io, scored.error);
    }
    methods.push(scored.value);
    const served = await openServed(path, denseOptions(io));
    if (!served.ok) {
      return reportError(io, served.error);
    }
    try {
      if (served.value.retrieval?.mode === 'fused') {
        for (const [method, order] of [
          ['dense', denseOrder],
          ['fused', lexicalOrder],
        ] as const) {
          const result = await methodScores(
            method,
            queries,
            serviceRanker(served.value.service, order),
          );
          if (!result.ok) {
            return reportError(io, result.error);
          }
          methods.push(result.value);
        }
      } else {
        const status = served.value.service.status();
        denseMissing = status.ok
          ? (status.value.dense.reason ?? 'dense search is unavailable')
          : status.error.message;
      }
    } finally {
      served.value.close();
    }
  } finally {
    lexical.value.close();
  }
  const record: MeasurementRecord<object, object> = {
    measurement: 'retrieval',
    snapshot,
    machine: machineDescription(),
    settings: {
      seed,
      sentencesPerSection: sentences.value,
      k: MAX_SEARCH_K,
      labelledAnswer: 'the section the query was taken from',
      denseRow: methods.some((m) => m.method === 'dense') ? DENSE_ROW_NOTE : null,
    },
    results: { queries: queries.length, methods, denseMissing },
  };
  return printMeasurement(
    io,
    renderRetrieval(methods, denseMissing),
    record,
    writeRecord(io, v.out, record),
  );
}
