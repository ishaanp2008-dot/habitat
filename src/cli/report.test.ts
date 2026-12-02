import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLOSED_ARM } from '../agent/arms.ts';
import type { PriceBook } from '../agent/cost.ts';
import { ScriptedModel, scriptedSubmit, scriptedText } from '../agent/scripted.ts';
import { parseRecords } from '../bench/records.ts';
import { NO_RECORDS_BLOCK, renderReport, summarize } from '../bench/report.ts';
import { RUN_FILES, runBench } from '../bench/runner.ts';
import { BENCH_CANARY, type RunConfig, type Task } from '../contracts/bench.ts';
import type { Sha256Hex, SnapshotId } from '../contracts/ids.ts';
import { run } from './main.ts';
import { NO_RUNS_BLOCK } from './report.ts';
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
async function dryRun(outDir = runDir): Promise<void> {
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
    outDir,
    concurrency: 1,
  });
  expect(result.ok).toBe(true);
}

async function habitat(args: readonly string[]) {
  const io = memoryIo(dir.path);
  const code = await run(args, io);
  return { code, out: io.out(), err: io.err() };
}

const report = (args: readonly string[]) => habitat(['report', ...args]);

describe('habitat report', () => {
  it('says there is no run when no folder under bench/results holds one', async () => {
    expect(await report([])).toEqual({ code: 0, out: NO_RUNS_BLOCK, err: '' });
    expect(NO_RUNS_BLOCK).toBe(
      'No run folder under bench/results holds a run.json, so there is nothing to report.\n',
    );
    mkdirSync(join(dir.path, 'bench', 'results', 'empty'), { recursive: true });
    writeFileSync(join(dir.path, 'bench', 'results', 'index.json'), '{}');
    expect(await report([])).toEqual({ code: 0, out: NO_RUNS_BLOCK, err: '' });
  });

  it('reports every run under bench/results in name order, each under its folder name', async () => {
    const results = join(dir.path, 'bench', 'results');
    await dryRun(join(results, 'b-run'));
    await dryRun(join(results, 'a-run'));
    const single = (await report(['--run', join(results, 'a-run')])).out;
    const all = await report([]);
    expect(all).toEqual({
      code: 0,
      out: `## bench/results/a-run\n\n${single}\n## bench/results/b-run\n\n${single}`,
      err: '',
    });
    expect((await report([])).out).toBe(all.out);
    const detailed = await report(['--detail']);
    expect(detailed.out.match(/^### Cost$/gm)).toHaveLength(2);
  });

  it('prints the no-records block for a run with no records yet', async () => {
    mkdirSync(runDir);
    writeFileSync(join(runDir, RUN_FILES.config), JSON.stringify(config));
    expect(await report(['--run', 'run'])).toEqual({ code: 0, out: NO_RECORDS_BLOCK, err: '' });
    expect(await report(['--run', 'run', '--detail'])).toEqual({
      code: 0,
      out: NO_RECORDS_BLOCK,
      err: '',
    });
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
    expect(printed.out).toContain('| closed | 4 | 100.0% (2 of 2; all tasks agree) | 2 | 0 |');
  });

  it('adds the detailed sections with --detail, reading the transcripts when there are any', async () => {
    await dryRun();
    const short = (await report(['--run', runDir])).out;
    const detailed = await report(['--run', runDir, '--detail']);
    expect(detailed.code).toBe(0);
    expect(detailed.out.startsWith(`${short}\n### Outcomes by kind\n`)).toBe(true);
    expect(detailed.out).toContain('| syn-a | lookup | correct | 2 of 2 |');
    expect(detailed.out).toContain(
      'Read from the last transcript of each counted trial: 4 of 4 trials have one.',
    );
    expect(detailed.out).toContain('| Arm | Estimated cost | Token cost |');
    rmSync(join(runDir, RUN_FILES.transcripts), { recursive: true });
    expect((await report(['--run', runDir, '--detail'])).out).toContain(
      'This run folder has no transcripts folder, so tool errors and fetched hosts are not counted.',
    );
  });

  it('reads the fee from --prices, and refuses --prices without --detail or a bad table', async () => {
    await dryRun();
    const table = join(dir.path, 'prices.json');
    writeFileSync(table, JSON.stringify({ ...prices, webSearchPerThousandMicroUsd: 5_000_000 }));
    expect((await report(['--run', runDir, '--detail', '--prices', 'prices.json'])).out).toContain(
      'their fee is $5.00 per 1,000 searches, from the price table dated 2026-12-01.',
    );
    expect(await report(['--run', runDir, '--prices', 'prices.json'])).toEqual({
      code: 2,
      out: '',
      err: 'habitat: E_BAD_INPUT: --prices is used only with --detail; run habitat report --help.\n',
    });
    writeFileSync(table, '{');
    const broken = await report(['--run', runDir, '--detail', '--prices', table]);
    expect(broken.code).toBe(1);
    expect(broken.err).toMatch(/^habitat: E_BAD_INPUT: .*prices\.json: not valid JSON/);
  });

  it('refuses a transcript line that is not a transcript event', async () => {
    await dryRun();
    const name = 'syn-a.closed.1.1.jsonl';
    appendFileSync(join(runDir, RUN_FILES.transcripts, name), 'not json\n');
    const printed = await report(['--run', runDir, '--detail']);
    expect(printed.code).toBe(1);
    expect(printed.err).toMatch(
      /^habitat: E_BAD_INPUT: .*transcripts: transcript .* line \d+ is not a transcript event\n$/,
    );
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

  it('writes the chart with --chart and prints the same report, naming the file on stderr', async () => {
    await dryRun();
    const plain = await report(['--run', runDir]);
    const chartPath = join(dir.path, 'out', 'chart.svg');
    const drawn = await report(['--run', runDir, '--chart', 'out/chart.svg']);
    expect(drawn).toEqual({ code: 0, out: plain.out, err: `habitat: wrote ${chartPath}\n` });
    const svg = readFileSync(chartPath, 'utf8');
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" version="1\.1" /);
    expect(svg).toContain('<title>Dry run of the benchmark, scripted on 2 tasks</title>');
    expect(svg).toContain('>2 of 2 correct</text>');
    expect((await report(['--run', runDir, '--detail', '--chart', chartPath])).out).toBe(
      (await report(['--run', runDir, '--detail'])).out,
    );
    expect(readFileSync(chartPath, 'utf8')).toBe(svg);
    expect(existsSync(`${chartPath}.partial`)).toBe(false);
  });

  it('refuses --chart without --run, for a run with nothing to draw, and where it cannot write', async () => {
    expect(await report(['--chart', 'chart.svg'])).toEqual({
      code: 2,
      out: '',
      err: 'habitat: E_BAD_INPUT: --chart is used only with --run; run habitat report --help.\n',
    });
    mkdirSync(runDir);
    writeFileSync(join(runDir, RUN_FILES.config), JSON.stringify(config));
    expect(await report(['--run', runDir, '--chart', 'chart.svg'])).toEqual({
      code: 1,
      out: '',
      err: `habitat: E_BAD_INPUT: ${runDir}: the run holds no trial record yet, so there is no chart to draw.\n`,
    });
    expect(existsSync(join(dir.path, 'chart.svg'))).toBe(false);
    await dryRun();
    writeFileSync(join(dir.path, 'file'), '');
    const blocked = await report(['--run', runDir, '--chart', 'file/chart.svg']);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toBe('');
    expect(blocked.err).toMatch(
      /^habitat: E_BAD_INPUT: cannot write .*chart\.svg \(\w+\); pass --chart a file path in a folder you can write\.\n$/,
    );
  });

  it('prints its help, and is a usage error for an unknown option or an argument', async () => {
    const help = (await report(['--help'])).out;
    expect(help).toMatch(
      /^Usage: habitat report \[--run <dir>\] \[--detail\] \[--prices <file>\] \[--chart <file>\]/,
    );
    expect(help).toContain('--chart <file> also writes');
    expect(help).toContain('--detail adds outcomes by kind and by task');
    expect(await report(['--json'])).toMatchObject({ code: 2 });
    expect((await report(['extra'])).err).toBe(
      "habitat: E_BAD_INPUT: unexpected argument 'extra'; run habitat report --help.\n",
    );
  });
});

describe('habitat bench report', () => {
  it('prints what habitat report prints for the same folder and flags', async () => {
    await dryRun();
    for (const flags of [[], ['--detail'], ['--chart', 'chart.svg']]) {
      const direct = await report(['--run', runDir, ...flags]);
      expect(await habitat(['bench', 'report', '--run', runDir, ...flags])).toEqual(direct);
    }
  });

  it('requires --run, and prints its help', async () => {
    expect(await habitat(['bench', 'report'])).toEqual({
      code: 2,
      out: '',
      err: 'habitat: E_BAD_INPUT: --run <dir> is required; run habitat bench report --help.\n',
    });
    const help = (await habitat(['bench', 'report', '--help'])).out;
    expect(help).toMatch(/^Usage: habitat bench report --run <dir> \[--detail\]/);
    expect(help).toContain('--detail adds outcomes by kind and by task');
    expect(help).toContain('--chart <file>   Also write the results chart of the run as SVG.');
  });
});
