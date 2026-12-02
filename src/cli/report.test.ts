import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLOSED_ARM } from '../agent/arms.ts';
import type { PriceBook } from '../agent/cost.ts';
import { ScriptedModel, scriptedSubmit, scriptedText } from '../agent/scripted.ts';
import { parseRecords } from '../bench/records.ts';
import { NO_PAID_RUN_BLOCK, renderReport, summarize } from '../bench/report.ts';
import { RUN_FILES, runBench } from '../bench/runner.ts';
import { BENCH_CANARY, type RunConfig, type Task } from '../contracts/bench.ts';
import type { Sha256Hex, SnapshotId } from '../contracts/ids.ts';
import { run } from './main.ts';
import { memoryIo, scratchDir } from './testing.ts';

// Synthetic tasks: the questions and gold values describe no real company.
const tasks: readonly Task[] = [
  {
    id: 'syn-a',
    family: 'lookup',
    question: 'Synthetic question syn-a: what value, in USD?',
    answerKind: 'number',
    tolerance: '0.5',
    gold: { kind: 'number', value: '1000', unit: 'USD', evidence: ['0000000001-23-000010'] },
    canary: BENCH_CANARY,
  },
  {
    id: 'syn-none',
    family: 'unanswerable',
    question: 'Synthetic question: a value for a period that has not ended?',
    answerKind: 'not_found',
    tolerance: null,
    gold: { kind: 'not_found', reason: 'the period has not ended' },
    canary: BENCH_CANARY,
  },
];

const prices: PriceBook = {
  asOf: '2026-12-01' as PriceBook['asOf'],
  source: 'https://example.invalid/prices',
  models: [
    {
      model: 'scripted',
      input: 2_000_000,
      cacheWrite5m: 2_500_000,
      cacheWrite1h: 4_000_000,
      cacheRead: 100_000,
      output: 10_000_000,
    },
  ],
  webSearchPerThousandMicroUsd: 10_000_000,
};

let dir: ReturnType<typeof scratchDir>;
let runDir: string;
let taskPath: string;
let config: RunConfig;

beforeEach(() => {
  dir = scratchDir('hab-report-');
  runDir = join(dir.path, 'run');
  taskPath = join(dir.path, 'tasks.jsonl');
  const text = tasks.map((task) => JSON.stringify(task)).join('\n') + '\n';
  writeFileSync(taskPath, text);
  config = {
    model: 'scripted',
    arms: ['closed'],
    trials: 2,
    seed: 'report-seed',
    taskFile: taskPath,
    taskFileSha256: createHash('sha256').update(text).digest('hex') as Sha256Hex,
    snapshot: '1'.repeat(64) as SnapshotId,
    maxTokensPerRequest: 1000,
    limits: { requests: 10, wallMs: 600_000, inputTokens: 2_000_000 },
    capMicroUsd: 1_000_000_000,
    dryRun: true,
  };
});

afterEach(() => {
  dir.remove();
});

// A dry run in the closed arm: the scripted model answers the number task and gives up on the
// other one.
async function dryRun(): Promise<void> {
  let now = 0;
  const result = await runBench({
    config,
    tasks,
    arms: { closed: CLOSED_ARM },
    modelFor: (unit) =>
      new ScriptedModel(
        unit.task === 'syn-a'
          ? [scriptedSubmit('c1', { kind: 'number', value: '1000', citations: [] })]
          : [scriptedText('I do not know.'), scriptedText('Still unsure.')],
      ),
    prices,
    clock: { nowMs: () => (now += 1) },
    outDir: runDir,
    concurrency: 1,
  });
  expect(result.ok).toBe(true);
}

async function report(args: readonly string[]) {
  const io = memoryIo(dir.path);
  const code = await run(['report', ...args], io);
  return { code, out: io.out(), err: io.err() };
}

describe('habitat report', () => {
  it('prints the no-run block without --run, and for a run with no records yet', async () => {
    expect(await report([])).toEqual({ code: 0, out: NO_PAID_RUN_BLOCK, err: '' });
    mkdirSync(runDir);
    writeFileSync(join(runDir, RUN_FILES.config), JSON.stringify(config));
    expect(await report(['--run', 'run'])).toEqual({ code: 0, out: NO_PAID_RUN_BLOCK, err: '' });
  });

  it('prints the table of a dry run from its folder, labelled as a dry run', async () => {
    await dryRun();
    const records = parseRecords(readFileSync(join(runDir, RUN_FILES.records), 'utf8'));
    expect(records).toHaveLength(4);
    const expected = renderReport(
      summarize(records, tasks, { arms: ['closed'], trials: 2, seed: 'report-seed', dryRun: true }),
    );
    const printed = await report(['--run', runDir]);
    expect(printed).toEqual({ code: 0, out: expected, err: '' });
    expect(printed.out).toMatch(/^Dry run with a scripted model/);
    expect(printed.out).toContain('| closed | 4 |');
  });

  it('ignores a torn last records line and leaves the file as it was', async () => {
    await dryRun();
    const path = join(runDir, RUN_FILES.records);
    appendFileSync(path, '{"task":"syn-a"');
    const before = readFileSync(path, 'utf8');
    expect((await report(['--run', runDir])).code).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('refuses a missing run folder, a changed task file and a malformed records line', async () => {
    const missing = await report(['--run', 'nowhere']);
    expect(missing.code).toBe(1);
    expect(missing.err).toBe(
      `habitat: E_BAD_INPUT: ${join(dir.path, 'nowhere', RUN_FILES.config)} does not exist; pass --run a folder holding a benchmark run.json.\n`,
    );
    await dryRun();
    appendFileSync(join(runDir, RUN_FILES.records), 'not json\n');
    expect((await report(['--run', runDir])).err).toMatch(
      /^habitat: E_BAD_INPUT: .*records\.jsonl: .*\n$/,
    );
    appendFileSync(taskPath, '\n');
    expect((await report(['--run', runDir])).err).toBe(
      `habitat: E_BAD_INPUT: ${taskPath} changed since the run; restore the task file the run used\n`,
    );
  });

  it('refuses a run.json that is not a run configuration, and a task file missing or malformed', async () => {
    mkdirSync(runDir);
    const configPath = join(runDir, RUN_FILES.config);
    writeFileSync(configPath, '{"model":');
    expect((await report(['--run', runDir])).err).toBe(
      `habitat: E_BAD_INPUT: ${configPath} is not a run configuration; pass --run a folder written by habitat bench run.\n`,
    );
    const elsewhere = join(dir.path, 'gone.jsonl');
    writeFileSync(configPath, JSON.stringify({ ...config, taskFile: elsewhere }));
    expect((await report(['--run', runDir])).err).toBe(
      `habitat: E_BAD_INPUT: the task file ${elsewhere} named in ${configPath} does not exist\n`,
    );
    const text = '{"id":"syn-a"}\n';
    writeFileSync(taskPath, text);
    const sha = createHash('sha256').update(text).digest('hex');
    writeFileSync(configPath, JSON.stringify({ ...config, taskFileSha256: sha }));
    expect((await report(['--run', runDir])).err).toBe(
      `habitat: E_BAD_INPUT: ${taskPath} line 1 is not a benchmark task; write task files with habitat bench tasks.\n`,
    );
  });

  it('prints its help, and is a usage error for an unknown option or an argument', async () => {
    expect((await report(['--help'])).out).toMatch(/^Usage: habitat report \[--run <dir>\]/);
    expect(await report(['--json'])).toMatchObject({ code: 2 });
    expect((await report(['extra'])).err).toBe(
      "habitat: E_BAD_INPUT: unexpected argument 'extra'; run habitat report --help.\n",
    );
  });
});
