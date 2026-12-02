import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ARM_NAMES } from '../../../src/contracts/bench.ts';
import { ok } from '../../../src/core/result.ts';
import { ScriptedModel } from '../../../src/agent/scripted.ts';
import { budgetMicroUsd } from '../../../src/bench/cli-flags.ts';
import { formatRatio } from '../../../src/bench/format.ts';
import { parseRecords } from '../../../src/bench/records.ts';
import { runCommand } from '../../../src/bench/run-cli.ts';
import { RUN_FILES } from '../../../src/bench/runner.ts';
import { memoryIo, scratchDir } from '../../../src/cli/testing.ts';
import { FixedDate } from '../../../src/mcp/testing.ts';
import { buildDemoSnapshot, type DemoSnapshot } from '../e2e/demo-snapshot.ts';
import { FIXTURE_BLOBS, habitat } from './cli.ts';

// The whole benchmark with the scripted model: tasks generated from the demo snapshot, all three
// arms, the habitat arm behind a real `habitat mcp` child process, records, transcripts and the
// report. No network and no key.
let demo: DemoSnapshot;
let scratch: ReturnType<typeof scratchDir>;
let tasks: string;

beforeAll(async () => {
  demo = await buildDemoSnapshot();
  scratch = scratchDir('hab-bench-');
  tasks = join(scratch.path, 'tasks.json');
  const made = await habitat([
    'bench',
    'tasks',
    '--snapshot',
    demo.path,
    '--seed',
    'run-test',
    '--blobs',
    FIXTURE_BLOBS,
    '--out',
    tasks,
    '--lookup',
    '2',
    '--comparison',
    '1',
    '--point-in-time',
    '1',
    '--regulation',
    '1',
    '--unanswerable',
    '1',
  ]);
  if (made.code !== 0) {
    throw new Error(made.err);
  }
}, 60_000);

afterAll(() => {
  scratch.remove();
  demo.remove();
});

// The SDK client times requests with Date.now, which the test guard blocks in this process.
beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function base(out: string): string[] {
  return ['bench', 'run', '--tasks', tasks, '--snapshot', demo.path, '--out', out];
}

describe('habitat bench run --dry', () => {
  it('runs every task in every arm through the real MCP server and reports the records', async () => {
    const out = join(scratch.path, 'dry');
    const ran = await habitat([...base(out), '--dry', '--trials', '2']);
    expect(ran.err).toBe('');
    expect(ran.code).toBe(0);
    expect(ran.out).toMatch(
      /^dry run of 6 tasks x 3 arms x 2 trials: 36 planned, 0 already recorded, 36 recorded now$/m,
    );
    expect(ran.out).toMatch(
      /^nothing spent; the dry requests would cost \$\d+\.\d{4} at claude-sonnet-5-5 prices/m,
    );
    expect(ran.out).toMatch(
      /^habitat tool calls through MCP: 12, median \d+\.\d ms, p95 \d+\.\d ms$/m,
    );

    const records = parseRecords(readFileSync(join(out, RUN_FILES.records), 'utf8'));
    expect(records).toHaveLength(36);
    expect(new Set(records.map((record) => record.arm))).toEqual(new Set(ARM_NAMES));
    expect(records.every((record) => record.model === 'scripted')).toBe(true);
    expect(records.every((record) => record.submission?.kind === 'not_found')).toBe(true);
    const habitatRecords = records.filter((record) => record.arm === 'habitat');
    expect(habitatRecords.every((record) => record.requests === 2)).toBe(true);
    expect(
      habitatRecords.every((record) =>
        record.toolCalls.some(([name]) => name === 'habitat_search'),
      ),
    ).toBe(true);
    expect(records.every((record) => record.usage.inputTokens > 0)).toBe(true);

    const transcripts = readdirSync(join(out, RUN_FILES.transcripts));
    expect(transcripts).toHaveLength(36);
    const habitatTranscript = transcripts.find((name) => name.includes('.habitat.1.'));
    const lines = readFileSync(join(out, RUN_FILES.transcripts, habitatTranscript ?? ''), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind: string; isError?: boolean; text?: string });
    const result = lines.find((line) => line.kind === 'tool_result');
    expect(result?.isError).toBe(false);
    // The model is shown the compact text the MCP server rendered, starting with its header line.
    expect(result?.text).toMatch(
      /^habitat snapshot 76a5b1a36e68 \| published 2026-11-06 \| known latest\n/,
    );

    const report = await habitat(['bench', 'report', '--run', out]);
    expect(report.code).toBe(0);
    expect(report.out.split('\n')[0]).toBe(
      'Dry run with a scripted model: these numbers exercise the harness and say nothing about ' +
        'any model.',
    );
    expect(report.out).toContain('6 of 6 tasks have every arm and trial recorded');
    // The script only ever submits not_found, so every answerable trial is an abstention.
    for (const arm of ARM_NAMES) {
      expect(report.out).toContain(
        `| ${arm} | 12 | 0.0% (0 of 10; all tasks agree) | 0 | 0 | 10 | 0 | 0 | 2 of 2 |`,
      );
    }

    // Run again into the same folder: everything is recorded, nothing runs.
    const again = await habitat([...base(out), '--dry', '--trials', '2']);
    expect(again.out).toMatch(/36 planned, 36 already recorded, 0 recorded now/);
  }, 120_000);

  it('prints an estimate labelled as one and writes nothing', async () => {
    const out = join(scratch.path, 'estimate');
    const ran = await habitat([
      ...base(out),
      '--estimate',
      '--budget',
      '2.5',
      '--arms',
      'habitat,closed',
    ]);
    expect(ran.err).toBe('');
    expect(ran.code).toBe(0);
    expect(ran.out).toMatch(/^Estimate, not a measurement: /);
    expect(ran.out).toMatch(/^\| habitat \| 18 \| 6 \| 2 \| [\d,]+ \| [\d,]+ \| \$\d+\.\d{4} \|$/m);
    expect(ran.out).toMatch(/^\| closed \| 18 \| 6 \| 1 \|/m);
    expect(ran.out).toContain(
      'Spending cap: $2.50, enforced by the budget guard before every request.',
    );
    expect(existsSync(out)).toBe(false);
  }, 120_000);

  it('refuses a live run without a cap or without a key, before any request', async () => {
    const out = join(scratch.path, 'live');
    const noCap = await habitat(base(out));
    expect(noCap.code).toBe(2);
    expect(noCap.err).toMatch(/^habitat: E_BAD_INPUT: a live run needs --budget <usd>/);
    const noSearch = await habitat([...base(out), '--budget', '1']);
    expect(noSearch.code).toBe(2);
    expect(noSearch.err).toMatch(/needs --search-result-tokens/);
    const noKey = await habitat([...base(out), '--budget', '1', '--arms', 'closed']);
    expect(noKey.code).toBe(1);
    expect(noKey.err).toBe(
      'habitat: E_MODEL: ANTHROPIC_API_KEY is not set; set it to run against the API.\n',
    );
    expect(noKey.out).toBe('');
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  it('says what is wrong with a negative cap, a cap on a dry run and an unknown model', async () => {
    const out = join(scratch.path, 'usage');
    const refused = async (extra: readonly string[]): Promise<string> => {
      const io = memoryIo(scratch.path);
      const code = await runCommand([...base(out).slice(2), ...extra], io, { nowMs: () => 0 });
      expect(code).toBe(2);
      expect(io.out()).toBe('');
      return io.err();
    };
    expect(await refused(['--budget', '-1'])).toBe(
      'habitat: E_BAD_INPUT: --budget must be more than zero, got -1; run habitat bench run --help.\n',
    );
    expect(await refused(['--dry', '--budget', '1'])).toBe(
      'habitat: E_BAD_INPUT: --budget is the cap of a live run; a dry run spends nothing, so drop ' +
        'it; run habitat bench run --help.\n',
    );
    expect(await refused(['--estimate', '--model', 'no-such-model'])).toMatch(
      /^habitat: E_BAD_INPUT: the price table has no prices for model no-such-model; pass --model one of [^;]+[^.]; run habitat bench run --help\.\n$/,
    );
    expect(existsSync(out)).toBe(false);
  }, 60_000);

  it('refuses a cap below the largest first-request reservation, before the key and any trial', async () => {
    const out = join(scratch.path, 'low-cap');
    const browse = ['--search-result-tokens', '20000'];
    const low = await habitat([...base(out), '--budget', '3', ...browse]);
    expect(low.code).toBe(2);
    expect(low.out).toBe('');
    const refusal =
      /^habitat: E_BAD_INPUT: --budget 3\.00 cannot start the browse arm: the budget guard holds up to \$(\d+\.\d+) before a trial's first request there; the smallest cap that lets every arm start is --budget \1, and a smaller --fetch-tokens or --search-result-tokens lowers it; run habitat bench run --help\.\n$/.exec(
        low.err,
      );
    const smallest = refusal?.[1] ?? 'none';
    const micro = budgetMicroUsd(smallest);
    if (!micro.ok) {
      throw new Error(low.err);
    }
    // One micro-dollar less is refused; exactly the smallest cap passes the check and goes on to
    // the key, which the test environment does not have.
    const less = formatRatio(BigInt(micro.value - 1), 1_000_000n, 6);
    const under = await habitat([...base(out), '--budget', less, ...browse]);
    expect(under.code).toBe(2);
    expect(under.err).toContain(`--budget ${less} cannot start the browse arm`);
    const enough = await habitat([...base(out), '--budget', smallest, ...browse]);
    expect(enough.err).toBe(
      'habitat: E_MODEL: ANTHROPIC_API_KEY is not set; set it to run against the API.\n',
    );
    // A smaller fetch cap lowers the reservation below the same cap of 3 dollars.
    const smaller = await habitat([
      ...base(out),
      '--budget',
      '3',
      ...browse,
      '--fetch-tokens',
      '20000',
    ]);
    expect(smaller.code).toBe(1);
    expect(smaller.err).toMatch(/^habitat: E_MODEL: /);
    expect(existsSync(out)).toBe(false);
  }, 120_000);

  it('prints each arm’s first-request reservation with the estimate, and only with its flags', async () => {
    const out = join(scratch.path, 'estimate-reservations');
    const line =
      /^First-request reservation, the most the budget guard holds before a trial's first request \(the largest over the tasks\): habitat \$\d+\.\d+, browse \$\d+\.\d+, closed \$\d+\.\d+\.\nA live run needs --budget \d+\.\d+ or more; a smaller cap is refused before any trial starts\.$/m;
    const withFlag = await habitat([...base(out), '--estimate', '--search-result-tokens', '20000']);
    expect(withFlag.code).toBe(0);
    expect(withFlag.out).toMatch(line);
    const without = await habitat([...base(out), '--estimate']);
    expect(without.code).toBe(0);
    expect(without.out).not.toContain('First-request reservation');
    const dry = await habitat([...base(out), '--dry', '--trials', '1', '--arms', 'closed']);
    expect(dry.code).toBe(0);
    expect(dry.out).not.toContain('First-request reservation');
  }, 120_000);

  it('runs a live run whose cap covers every arm, with the reservations in its estimate block', async () => {
    const out = join(scratch.path, 'live-fake');
    const model = new ScriptedModel([], 'claude-sonnet-5-5');
    const io = memoryIo(scratch.path);
    const code = await runCommand(
      [
        ...base(out).slice(2),
        '--arms',
        'browse,closed',
        '--trials',
        '1',
        '--budget',
        '5',
        '--search-result-tokens',
        '20000',
      ],
      io,
      { nowMs: () => 0 },
      () => ok(model),
    );
    expect(io.err()).toBe('');
    expect(code).toBe(0);
    expect(io.out()).toMatch(
      /^Spending cap: \$5\.00, enforced by the budget guard before every request\.\nFirst-request reservation, .*: browse \$\d+\.\d+, closed \$\d+\.\d+\.$/m,
    );
    expect(io.out()).toMatch(/^live run of 6 tasks x 2 arms x 1 trials: 12 planned, /m);
    // Every trial made its first request; the scripted model has no steps, so each one failed.
    expect(model.requests).toHaveLength(12);
  }, 120_000);

  it('reports the committed run without --run, and refuses tasks from another snapshot', async () => {
    const all = await habitat(['report']);
    expect(all.code).toBe(0);
    expect(all.out.startsWith('## bench/results/dev-1-claude-sonnet-5-5\n\nModel ')).toBe(true);
    const missing = await habitat(['bench', 'report', '--run', join(scratch.path, 'nothing')]);
    expect(missing.code).toBe(1);
    const other = join(scratch.path, 'other.json');
    const text = readFileSync(tasks, 'utf8').replace(
      /"snapshot": "[0-9a-f]{64}"/,
      `"snapshot": "${'0'.repeat(64)}"`,
    );
    writeFileSync(other, text);
    const refused = await habitat([
      'bench',
      'run',
      '--tasks',
      other,
      '--snapshot',
      demo.path,
      '--dry',
      '--out',
      join(scratch.path, 'o'),
    ]);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(
      /the tasks were generated from snapshot 000000000000, not 76a5b1a36e68/,
    );
  }, 60_000);

  it('explains an --out it cannot write as a folder in one line', async () => {
    const file = join(scratch.path, 'a-file');
    writeFileSync(file, 'x');
    const ran = await habitat([...base(file), '--dry']);
    expect(ran.code).toBe(1);
    expect(ran.err).toMatch(
      /^habitat: E_BAD_INPUT: cannot write the run folder .*a-file \(E[A-Z]+\); pass --out a folder you can write[.]\n$/,
    );
  }, 60_000);
});
