import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BENCH_CANARY,
  type RunConfig,
  type Task,
  type TranscriptEvent,
} from '../contracts/bench.ts';
import type { Sha256Hex, SnapshotId } from '../contracts/ids.ts';
import type { SubmitAnswer } from '../contracts/tools.ts';
import { browseArm, CLOSED_ARM, FakeToolProvider, habitatArm } from '../agent/arms.ts';
import type { PriceBook } from '../agent/cost.ts';
import type { ModelClient, MonotonicClock } from '../agent/model.ts';
import {
  ScriptedModel,
  scriptedSubmit,
  scriptedText,
  scriptedToolCall,
  scriptedTurn,
  SCRIPTED_USAGE,
  type ScriptStep,
} from '../agent/scripted.ts';
import { hasCredentialShape } from '../agent/transcript.ts';
import { readRecordsFile } from './records.ts';
import { renderReport, summarize } from './report.ts';
import { RUN_FILES, runBench, type RunDeps } from './runner.ts';
import type { TrialUnit } from './schedule.ts';

// Synthetic tasks: the questions and gold values describe no real company.
function numberTask(id: string, value: string): Task {
  return {
    id,
    family: 'lookup',
    question: `Synthetic question ${id}: what value, in USD?`,
    answerKind: 'number',
    tolerance: '0.5',
    gold: { kind: 'number', value, unit: 'USD', evidence: ['0000000001-23-000010'] },
    canary: BENCH_CANARY,
  };
}

const tasks: readonly Task[] = [
  numberTask('syn-a', '1000'),
  numberTask('syn-b', '2500'),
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

const config: RunConfig = {
  model: 'scripted',
  arms: ['habitat', 'browse', 'closed'],
  trials: 2,
  seed: 'dry-run-seed',
  taskFile: 'synthetic.jsonl',
  taskFileSha256: '0'.repeat(64) as Sha256Hex,
  snapshot: '1'.repeat(64) as SnapshotId,
  maxTokensPerRequest: 1000,
  limits: { requests: 30, wallMs: 600_000, inputTokens: 2_000_000 },
  capMicroUsd: 1_000_000_000,
  dryRun: true,
};

function goldOf(task: Task): string {
  return task.gold.kind === 'number' ? task.gold.value : '';
}

function submit(id: string, kind: SubmitAnswer['kind'], value: string): ScriptStep {
  return scriptedSubmit(id, { kind, value, citations: ['0000000001-23-000010'] });
}

// What each arm's scripted model does: habitat looks the value up and answers it, browse searches
// and answers a wrong number, closed answers in text and then gives up.
function script(unit: TrialUnit): ScriptStep[] {
  const task = tasks.find((candidate) => candidate.id === unit.task);
  if (task === undefined) {
    throw new Error(`no task ${unit.task}`);
  }
  const unanswerable = task.gold.kind === 'not_found';
  switch (unit.arm) {
    case 'habitat':
      return [
        scriptedToolCall('h1', 'habitat_facts', { entities: ['SYN'] }),
        unanswerable
          ? submit('h2', 'not_found', 'not reported')
          : submit('h2', 'number', goldOf(task)),
      ];
    case 'browse':
      return [
        scriptedTurn(
          [{ type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'q' } }],
          'pause_turn',
          {
            ...SCRIPTED_USAGE,
            webSearchRequests: 1,
          },
        ),
        submit('b1', 'number', '999999'),
      ];
    case 'closed':
      return [scriptedText('I do not know.'), scriptedText('Still unsure.')];
  }
}

function steppingClock(): MonotonicClock {
  let now = 0;
  return {
    nowMs: () => {
      now += 1;
      return now;
    },
  };
}

let outDir = '';
beforeEach(() => {
  outDir = mkdtempSync(join(tmpdir(), 'habitat-bench-run-'));
});
afterEach(() => {
  rmSync(outDir, { recursive: true, force: true });
});

function deps(overrides: Partial<RunDeps> = {}): RunDeps {
  const provider = new FakeToolProvider([
    {
      name: 'habitat_facts',
      description: 'synthetic facts',
      inputSchema: { type: 'object' },
      handler: () => ({ isError: false, text: 'SYN value: see question' }),
    },
  ]);
  return {
    config,
    tasks,
    arms: {
      habitat: habitatArm(provider),
      browse: browseArm({ maxContentTokens: 20000, searchResultTokens: 100 }),
      closed: CLOSED_ARM,
    },
    modelFor: (unit): ModelClient => new ScriptedModel(script(unit)),
    prices,
    clock: steppingClock(),
    outDir,
    concurrency: 2,
    ...overrides,
  };
}

function transcriptLines(name: string): TranscriptEvent[] {
  return readFileSync(join(outDir, RUN_FILES.transcripts, name), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as TranscriptEvent);
}

describe('a dry run end to end', () => {
  it('runs every task, arm and trial, writes transcripts and records, and reports them', async () => {
    const result = await runBench(deps());
    expect(result).toMatchObject({
      ok: true,
      value: { planned: 18, skipped: 0, completed: 18, stopped: null },
    });
    const records = readRecordsFile(join(outDir, RUN_FILES.records));
    expect(records).toHaveLength(18);
    const outcomes = (arm: string): string[] =>
      [
        ...new Set(records.filter((r) => r.arm === arm).map((r) => `${r.task}:${r.outcome}`)),
      ].sort();
    expect(outcomes('habitat')).toEqual(['syn-a:correct', 'syn-b:correct', 'syn-none:abstained']);
    expect(outcomes('browse')).toEqual(['syn-a:wrong', 'syn-b:wrong', 'syn-none:answered']);
    expect(outcomes('closed')).toEqual([
      'syn-a:no_submission',
      'syn-b:no_submission',
      'syn-none:no_submission',
    ]);
    const browse = records.find((r) => r.arm === 'browse');
    expect(browse?.usage.webSearchRequests).toBe(1);
    expect(browse?.toolCalls).toEqual([
      ['submit_answer', 1],
      ['web_search', 1],
    ]);
    expect(records.find((r) => r.arm === 'habitat' && r.task === 'syn-a')?.citationMatch).toBe(
      true,
    );
    const total = records.reduce((sum, r) => sum + r.costMicroUsd, 0);
    expect(result.ok ? result.value.spentMicroUsd : -1).toBe(total);

    const files = readdirSync(join(outDir, RUN_FILES.transcripts)).sort();
    expect(files).toHaveLength(18);
    expect(files.some((name) => name.endsWith('.tmp'))).toBe(false);
    const events = transcriptLines('syn-a.closed.1.1.jsonl');
    expect(events.map((event) => event.kind)).toEqual([
      'start',
      'request',
      'response',
      'reminder',
      'request',
      'response',
      'end',
    ]);
    expect(events.at(-1)).toMatchObject({ kind: 'end', outcome: 'no_submission' });

    const summary = summarize(records, tasks, {
      arms: config.arms,
      trials: config.trials,
      seed: config.seed,
      dryRun: true,
      bootstrap: { replicates: 200, level: 0.95 },
    });
    expect(summary?.completeTasks).toBe(3);
    expect(summary?.arms.map((arm) => [arm.arm, arm.correct, arm.answerableTrials])).toEqual([
      ['habitat', 4, 4],
      ['browse', 0, 4],
      ['closed', 0, 4],
    ]);
    const report = renderReport(summary ?? null);
    expect(report).toContain('Dry run with a scripted model');
    expect(report).toContain(
      '| habitat | 6 | 100.0% (4 of 4; all tasks agree) | 4 | 0 | 0 | 0 | 0 | 2 of 2 |',
    );
    expect(summary?.contrast?.accuracyDifference.estimate).toBe(1);
    // A dry run's contrast is computed but never printed.
    expect(report).not.toContain('Habitat minus browse');
  });

  it('writes the same records for the same seed whatever the concurrency', async () => {
    await runBench(deps({ concurrency: 1 }));
    const serial = readRecordsFile(join(outDir, RUN_FILES.records));
    rmSync(outDir, { recursive: true, force: true });
    outDir = mkdtempSync(join(tmpdir(), 'habitat-bench-run-'));
    await runBench(deps({ concurrency: 3 }));
    const parallel = readRecordsFile(join(outDir, RUN_FILES.records));
    const strip = (rs: typeof serial): string[] =>
      rs.map((r) => JSON.stringify({ ...r, timing: null })).sort();
    expect(parallel).toHaveLength(18);
    expect(strip(parallel)).toEqual(strip(serial));
  });

  it('resumes without repeating a recorded trial, after cutting off a torn record', async () => {
    await runBench(deps());
    const path = join(outDir, RUN_FILES.records);
    appendFileSync(path, '{"task":"syn-a","arm":');
    const again = await runBench(deps());
    expect(again).toMatchObject({ ok: true, value: { planned: 18, skipped: 18, completed: 0 } });
    expect(readRecordsFile(path)).toHaveLength(18);
    expect(readFileSync(path, 'utf8').endsWith('}\n')).toBe(true);
  });

  it('refuses a folder that holds a run with another configuration', async () => {
    await runBench(deps());
    const other = await runBench(deps({ config: { ...config, seed: 'another' } }));
    expect(other).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
  });

  it('stops cleanly at the cap and finishes the rest when resumed with a larger one', async () => {
    // Enough for a few trials only; each request reserves its worst case first.
    const small = { ...config, capMicroUsd: 120_000 };
    const first = await runBench(deps({ config: small, concurrency: 1 }));
    expect(first).toMatchObject({ ok: true, value: { stopped: 'budget_cap' } });
    const path = join(outDir, RUN_FILES.records);
    const partial = readRecordsFile(path);
    expect(partial.length).toBeLessThan(18);
    expect(partial.at(-1)?.errorCode).toBe('E_BUDGET_CAP');
    const spent = partial.reduce((sum, r) => sum + r.costMicroUsd, 0);
    expect(spent).toBeLessThanOrEqual(small.capMicroUsd);
    expect(renderReport(summarize(partial, tasks, { ...config, dryRun: true }))).toMatch(
      /^Dry run[\s\S]* of 3 tasks have every arm/,
    );

    const resumed = await runBench(deps({ config, concurrency: 1 }));
    expect(resumed).toMatchObject({
      ok: true,
      value: { stopped: null, skipped: partial.length - 1 },
    });
    const all = readRecordsFile(path);
    expect(all).toHaveLength(partial.length + 18 - (partial.length - 1));
    const summary = summarize(all, tasks, {
      arms: config.arms,
      trials: config.trials,
      seed: config.seed,
      dryRun: true,
      bootstrap: { replicates: 100, level: 0.95 },
    });
    expect(summary?.completeTasks).toBe(3);
  });

  it('keeps credential-shaped text out of every transcript', async () => {
    const leaky = 'sk-ant-api03-SyntheticNotARealKey000000';
    await runBench(
      deps({
        modelFor: (unit) =>
          new ScriptedModel(
            unit.arm === 'closed'
              ? [scriptedText(`my key is ${leaky}`), scriptedText(`Bearer ${leaky}`)]
              : script(unit),
          ),
      }),
    );
    for (const name of readdirSync(join(outDir, RUN_FILES.transcripts))) {
      const text = readFileSync(join(outDir, RUN_FILES.transcripts, name), 'utf8');
      expect(text).not.toContain(leaky);
      expect(hasCredentialShape(text)).toBe(false);
    }
  });

  it('refuses a run whose pieces do not fit together, before any request', async () => {
    expect(await runBench(deps({ concurrency: 0 }))).toMatchObject({ ok: false });
    expect(await runBench(deps({ arms: { closed: CLOSED_ARM } }))).toMatchObject({ ok: false });
    expect(await runBench(deps({ tasks: [...tasks, ...tasks.slice(0, 1)] }))).toMatchObject({
      ok: false,
    });
    expect(await runBench(deps({ config: { ...config, model: 'unpriced' } }))).toMatchObject({
      ok: false,
    });
    expect(readdirSync(outDir)).toEqual([]);
  });
});
