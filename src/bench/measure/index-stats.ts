import { existsSync, statSync } from 'node:fs';
import type { HabitatError } from '../../contracts/errors.ts';
import type { RecordKind } from '../../contracts/records.ts';
import type { StoreReader } from '../../contracts/store.ts';
import { err, ok, type Result } from '../../core/result.ts';
import type { MonotonicClock } from '../../agent/model.ts';
import { dataPaths, openDataStore } from '../../ingest/data-dir.ts';
import { buildSnapshot, verifySnapshot } from '../../store/snapshot.ts';
import { formatCount, formatMs } from './common.ts';

/** What the index holds: records by kind, period groups and their value changes up to latest. */
export interface IndexCounts {
  readonly records: readonly (readonly [RecordKind, number])[];
  readonly periodGroups: number;
  /** Over every group's history at latest: its first assertion and each later one by class. */
  readonly changes: {
    readonly first: number;
    readonly confirmed: number;
    readonly rounding: number;
    readonly rescaled: number;
    readonly changed: number;
  };
}

/** A timed build and verify of one commit into a fresh folder. */
export interface BuildTiming {
  readonly id: string;
  readonly path: string;
  readonly bytes: number;
  readonly seq: number;
  readonly buildMs: number;
  readonly verifyMs: number;
}

/**
 * Builds the latest commit of the data directory `root` into the empty folder `outDir` and
 * verifies the file, timing each on `clock`. Fails with `E_SNAPSHOT_NOT_FOUND` when there is no
 * working store or nothing is committed, and with the store's error otherwise.
 */
export function timeBuild(
  root: string,
  outDir: string,
  clock: MonotonicClock,
): Result<BuildTiming, HabitatError> {
  const paths = dataPaths(root);
  if (!existsSync(paths.workDb)) {
    return err({
      code: 'E_SNAPSHOT_NOT_FOUND',
      message: `E_SNAPSHOT_NOT_FOUND: no working store at ${paths.workDb}; pass --data a data directory, such as one habitat demo wrote.`,
    });
  }
  const opened = openDataStore(paths);
  if (!opened.ok) {
    return opened;
  }
  const store = opened.value;
  try {
    const seq = store.latestSeq();
    if (seq === 0) {
      return err({
        code: 'E_SNAPSHOT_NOT_FOUND',
        message: `E_SNAPSHOT_NOT_FOUND: nothing is committed in ${paths.workDb}; run habitat ingest or habitat demo first.`,
      });
    }
    const buildStart = clock.nowMs();
    const built = buildSnapshot(store, seq, outDir);
    const buildMs = clock.nowMs() - buildStart;
    if (!built.ok) {
      return built;
    }
    const verifyStart = clock.nowMs();
    const verified = verifySnapshot(built.value.path);
    const verifyMs = clock.nowMs() - verifyStart;
    if (!verified.ok) {
      return verified;
    }
    return ok({
      id: built.value.id,
      path: built.value.path,
      bytes: statSync(built.value.path).size,
      seq,
      buildMs,
      verifyMs,
    });
  } finally {
    store.close();
  }
}

/** Counts the records, period groups and value changes of a snapshot. */
export function indexCounts(reader: StoreReader): IndexCounts {
  let periodGroups = 0;
  const changes = { first: 0, confirmed: 0, rounding: 0, rescaled: 0, changed: 0 };
  for (const entity of reader.entities()) {
    for (const concept of reader.conceptsOf(entity.key)) {
      for (const group of reader.groups(entity.key, concept)) {
        periodGroups += 1;
        const head = reader.head(group.key, 'latest');
        if (head === undefined) {
          continue;
        }
        changes.first += 1;
        changes.confirmed += head.changes.confirmed;
        changes.rounding += head.changes.rounding;
        changes.rescaled += head.changes.rescaled;
        changes.changed += head.changes.changed;
      }
    }
  }
  return { records: reader.snapshot().manifest.counts, periodGroups, changes };
}

/** The index tables as Markdown. */
export function renderIndex(counts: IndexCounts, build: BuildTiming): string {
  return [
    '| Records | Count |',
    '| --- | ---: |',
    ...counts.records.map(([kind, n]) => `| ${kind} | ${formatCount(n)} |`),
    `| period groups (derived) | ${formatCount(counts.periodGroups)} |`,
    '',
    '| Assertions in group histories at latest | Count |',
    '| --- | ---: |',
    ...Object.entries(counts.changes).map(([kind, n]) => `| ${kind} | ${formatCount(n)} |`),
    '',
    '| Snapshot file | Value |',
    '| --- | ---: |',
    `| size, bytes | ${formatCount(build.bytes)} |`,
    `| build time, ms | ${formatMs(build.buildMs)} |`,
    `| verify time, ms | ${formatMs(build.verifyMs)} |`,
  ].join('\n');
}
