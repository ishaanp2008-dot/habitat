import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { HabitatError } from '../../contracts/errors.ts';
import { err, ok, type Result } from '../../core/result.ts';
import {
  dataDir,
  EXIT_OK,
  parseFlags,
  reportError,
  reportUsage,
  resolvePath,
  type CliIo,
} from '../../cli/command.ts';
import { formatJson, writeFileAtomic } from '../json-file.ts';
import { openBenchSnapshot } from '../snapshot-open.ts';
import { DEV_COUNTS, generateTasks, type FamilyCounts } from './generate.ts';
import { findCompanyFacts } from './source-files.ts';
import type { TaskSet } from './task-set.ts';

const usage = `Usage: habitat bench tasks --snapshot <file> --seed <text> --out <file> [options]

Generates a task set from a snapshot, deterministically: the same snapshot, companyfacts files,
seed and counts always write the same bytes. Families: single lookups, comparisons (two
companies or two years; difference or percent change), point in time (first reported against
most recently reported), regulation (the date a section's text took effect; whether it changed
between two dates) and unanswerable (a future fiscal year; a constructed company name).

Fact gold is read by the independent reader in src/bench/gold from each company's raw
companyfacts file and checked against the index. A candidate whose two readings differ is left
out and listed under "disagreements" in the file and on stdout. Every task carries the canary.

Options:
  --snapshot <file>      The snapshot to generate from.
  --seed <text>          The seed; recorded in the file.
  --out <file>           Where to write the task set (JSON).
  --blobs <dir>          A folder holding the companies' companyfacts files (a blob store or
                         test/fixtures/sec/blobs). Default: the blob store of --data.
  --data <dir>           A data directory whose blobs/ folder to read (default HABITAT_DATA_DIR,
                         else .data).
  --lookup <n>           Single lookups (default ${String(DEV_COUNTS.lookup)}).
  --comparison <n>       Comparisons (default ${String(DEV_COUNTS.comparison)}).
  --point-in-time <n>    Point-in-time questions (default ${String(DEV_COUNTS.pointInTime)}).
  --regulation <n>       Regulation questions (default ${String(DEV_COUNTS.regulation)}).
  --unanswerable <n>     Unanswerable questions (default ${String(DEV_COUNTS.unanswerable)}).
  -h, --help             Show this message.
`;

function count(value: string | undefined, name: string, fallback: number): Result<number, string> {
  if (value === undefined) {
    return ok(fallback);
  }
  const n = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(n) && n <= 1000
    ? ok(n)
    : err(`--${name} must be a whole number from 0 to 1000, got ${value}`);
}

function bad(message: string): HabitatError {
  return { code: 'E_BAD_INPUT', message: `E_BAD_INPUT: ${message}` };
}

/** The count of tasks made per kind, by the prefix of their ids. */
function made(set: TaskSet, prefix: string): number {
  return set.tasks.filter((task) => task.id.replace(/-\d+$/, '').startsWith(prefix)).length;
}

/** The summary `habitat bench tasks` prints: counts asked and made, and every disagreement. */
function tasksSummary(set: TaskSet, counts: FamilyCounts, path: string, sha256: string): string {
  const rows: [string, number, number][] = [
    ['lookup', counts.lookup, made(set, 'lookup')],
    ['comparison', counts.comparison, made(set, 'comparison')],
    ['point in time', counts.pointInTime, made(set, 'point-in-time')],
    ['regulation', counts.regulation, made(set, 'regulation')],
    ['unanswerable', counts.unanswerable, made(set, 'unanswerable')],
  ];
  const lines = [
    `generated ${String(set.tasks.length)} tasks from snapshot ${set.snapshot.slice(0, 12)} with seed ${set.seed}`,
    '',
    '| Kind | Asked | Made |',
    '| --- | ---: | ---: |',
    ...rows.map(([kind, asked, got]) => `| ${kind} | ${String(asked)} | ${String(got)} |`),
    '',
    `gold disagreements (candidates left out): ${String(set.disagreements.length)}`,
    ...set.disagreements.flatMap((entry) => [
      `  ${entry.family}: ${entry.question}`,
      ...entry.cells.map((cell) => `    ${cell.cell}: gold ${cell.gold}; index ${cell.index}`),
    ]),
    `wrote ${path}`,
    `sha256 ${sha256}`,
  ];
  return `${lines.join('\n')}\n`;
}

/** `habitat bench tasks`: generate a task set from a snapshot and write it. */
export function tasksCommand(argv: readonly string[], io: CliIo): number {
  const parsed = parseFlags({
    args: [...argv],
    options: {
      snapshot: { type: 'string' },
      seed: { type: 'string' },
      out: { type: 'string' },
      blobs: { type: 'string' },
      data: { type: 'string' },
      lookup: { type: 'string' },
      comparison: { type: 'string' },
      'point-in-time': { type: 'string' },
      regulation: { type: 'string' },
      unanswerable: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });
  if (!parsed.ok) {
    return reportUsage(io, 'bench tasks', parsed.error);
  }
  const v = parsed.value.values;
  if (v.help === true) {
    io.stdout(usage);
    return EXIT_OK;
  }
  if (v.snapshot === undefined || v.seed === undefined || v.out === undefined) {
    return reportUsage(io, 'bench tasks', '--snapshot, --seed and --out are required');
  }
  if (v.seed.trim() === '') {
    return reportUsage(io, 'bench tasks', '--seed must not be empty');
  }
  if (v.blobs !== undefined && v.data !== undefined) {
    return reportUsage(io, 'bench tasks', 'give --blobs or --data, not both');
  }
  const flags = [
    count(v.lookup, 'lookup', DEV_COUNTS.lookup),
    count(v.comparison, 'comparison', DEV_COUNTS.comparison),
    count(v['point-in-time'], 'point-in-time', DEV_COUNTS.pointInTime),
    count(v.regulation, 'regulation', DEV_COUNTS.regulation),
    count(v.unanswerable, 'unanswerable', DEV_COUNTS.unanswerable),
  ];
  const values: number[] = [];
  for (const flag of flags) {
    if (!flag.ok) {
      return reportUsage(io, 'bench tasks', flag.error);
    }
    values.push(flag.value);
  }
  const [lookup = 0, comparison = 0, pointInTime = 0, regulation = 0, unanswerable = 0] = values;
  const counts: FamilyCounts = { lookup, comparison, pointInTime, regulation, unanswerable };
  const blobs =
    v.blobs === undefined ? join(dataDir(io, v.data), 'blobs') : resolvePath(io, v.blobs);
  if (!existsSync(blobs) || !statSync(blobs).isDirectory()) {
    return reportError(
      io,
      bad(`${blobs} is not a folder; pass --blobs with the companies' companyfacts files`),
    );
  }
  const snapshot = openBenchSnapshot(resolvePath(io, v.snapshot));
  if (!snapshot.ok) {
    return reportError(io, snapshot.error);
  }
  try {
    const files = findCompanyFacts(blobs);
    const generated = generateTasks({
      reader: snapshot.value.reader,
      service: snapshot.value.service,
      companyFacts: new Map([...files].map(([cik, file]) => [cik, file.text])),
      seed: v.seed,
      counts,
    });
    if (!generated.ok) {
      return reportError(io, generated.error);
    }
    const text = formatJson(generated.value);
    const out = resolvePath(io, v.out);
    const written = writeFileAtomic(out, text);
    if (!written.ok) {
      return reportError(io, written.error);
    }
    const sha = createHash('sha256').update(text).digest('hex');
    io.stdout(tasksSummary(generated.value, counts, out, sha));
    return EXIT_OK;
  } finally {
    snapshot.value.close();
  }
}
