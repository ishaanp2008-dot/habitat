import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BENCH_CANARY, type RunConfig, type Task } from '../contracts/bench.ts';
import type { Sha256Hex, SnapshotId } from '../contracts/ids.ts';
import { CLOSED_ARM, FakeToolProvider, habitatArm } from '../agent/arms.ts';
import type { PriceBook } from '../agent/cost.ts';
import type { ModelClient, MonotonicClock } from '../agent/model.ts';
import {
  ScriptedModel,
  scriptedFailure,
  scriptedSubmit,
  scriptedToolCall,
  type ScriptStep,
} from '../agent/scripted.ts';
import { readSpendLedger } from './ledger.ts';
import { readRecordsFile } from './records.ts';
import { RUN_FILES, runBench, type RunDeps } from './runner.ts';
import { unitKey, type TrialUnit } from './schedule.ts';

// A synthetic task: the question and gold describe no real company.
const task: Task = {
  id: 'syn-a',
  family: 'lookup',
  question: 'Synthetic question syn-a: what value, in USD?',
  answerKind: 'number',
  tolerance: '0.5',
  gold: { kind: 'number', value: '1000', unit: 'USD', evidence: ['0000000001-23-000010'] },
  canary: BENCH_CANARY,
};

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
  arms: ['habitat', 'closed'],
  trials: 1,
  seed: 'resume-seed',
  taskFile: 'synthetic.jsonl',
  taskFileSha256: '0'.repeat(64) as Sha256Hex,
  snapshot: '1'.repeat(64) as SnapshotId,
  maxTokensPerRequest: 1000,
  limits: { requests: 30, wallMs: 600_000, inputTokens: 2_000_000 },
  capMicroUsd: 1_000_000_000,
  dryRun: true,
};

// Each scripted response costs 3,000 micro-USD: 1,000 input tokens at $2 and 100 output tokens at
// $10 per million.
const responseCost = 3000;

function answers(): ScriptStep[] {
  return [
    scriptedToolCall('h1', 'habitat_facts', {}),
    scriptedSubmit('h2', { kind: 'number', value: '1000', citations: [] }),
  ];
}

/** A model that answers its first request and then stops as if the process had been killed. */
function killedAfterOneResponse(): ModelClient {
  const inner = new ScriptedModel(answers());
  return {
    model: inner.model,
    turn: (request) =>
      inner.requests.length === 0
        ? inner.turn(request)
        : Promise.reject(new Error('the process was killed')),
  };
}

function clock(): MonotonicClock {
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
  outDir = mkdtempSync(join(tmpdir(), 'habitat-bench-resume-'));
});
afterEach(() => {
  rmSync(outDir, { recursive: true, force: true });
});

function deps(modelFor: (unit: TrialUnit) => ModelClient): RunDeps {
  const provider = new FakeToolProvider([
    {
      name: 'habitat_facts',
      description: 'synthetic facts',
      inputSchema: { type: 'object' },
      handler: () => ({ isError: false, text: 'SYN value: 1000' }),
    },
  ]);
  return {
    config,
    tasks: [task],
    arms: { habitat: habitatArm(provider), closed: CLOSED_ARM },
    modelFor,
    prices,
    clock: clock(),
    outDir,
    concurrency: 1,
  };
}

const habitatKey = unitKey({ task: 'syn-a', arm: 'habitat', trial: 1 });

function ledgerTotal(): number {
  const read = readSpendLedger(join(outDir, RUN_FILES.spend));
  if (!read.ok) throw new Error(read.error.message);
  return read.value;
}

describe('resuming a run', () => {
  it('counts the spend of a trial killed before its record was written', async () => {
    const first = deps((unit) =>
      unit.arm === 'habitat' ? killedAfterOneResponse() : new ScriptedModel(answers()),
    );
    await expect(runBench(first)).rejects.toThrow('the process was killed');
    const records = join(outDir, RUN_FILES.records);
    expect(readRecordsFile(records).some((r) => unitKey(r) === habitatKey)).toBe(false);
    const lost = readFileSync(join(outDir, RUN_FILES.spend), 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { unit: string; microUsd: number })
      .filter((entry) => entry.unit === habitatKey);
    expect(lost).toEqual([{ unit: habitatKey, microUsd: responseCost }]);

    const resumed = await runBench(deps(() => new ScriptedModel(answers())));
    if (!resumed.ok) throw new Error(resumed.error.message);
    const recorded = readRecordsFile(records).reduce((sum, r) => sum + r.costMicroUsd, 0);
    // The guard started from the ledger, so the killed trial's response is part of the spend.
    expect(resumed.value.spentMicroUsd).toBe(ledgerTotal());
    expect(resumed.value.spentMicroUsd).toBe(recorded + responseCost);
  });

  it('does not score a trial the provider spending limit stopped, and runs it again', async () => {
    const limited = deps((unit) =>
      unit.arm === 'habitat'
        ? new ScriptedModel([scriptedFailure({ kind: 'spend_limit', message: 'limit' })])
        : new ScriptedModel(answers()),
    );
    const first = await runBench(limited);
    expect(first).toMatchObject({ ok: true, value: { stopped: 'spend_limit' } });
    const records = join(outDir, RUN_FILES.records);
    const stoppedTrial = readRecordsFile(records).filter((r) => unitKey(r) === habitatKey);
    expect(stoppedTrial.map((r) => [r.outcome, r.errorCode])).toEqual([['error', 'E_SPEND_LIMIT']]);

    const resumed = await runBench(deps(() => new ScriptedModel(answers())));
    expect(resumed).toMatchObject({ ok: true, value: { stopped: null } });
    const habitat = readRecordsFile(records).filter((r) => unitKey(r) === habitatKey);
    expect(habitat.map((r) => r.outcome)).toEqual(['error', 'correct']);
    // Both attempts keep their transcripts.
    const names = readdirSync(join(outDir, RUN_FILES.transcripts)).filter((name) =>
      name.startsWith('syn-a.habitat.1.'),
    );
    expect(names.sort()).toEqual(['syn-a.habitat.1.1.jsonl', 'syn-a.habitat.1.2.jsonl']);
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['JSON that is not a run configuration', '{"model":1}'],
  ])('refuses a folder whose run.json is %s', async (_label, text) => {
    writeFileSync(join(outDir, RUN_FILES.config), text);
    const result = await runBench(deps(() => new ScriptedModel(answers())));
    expect(result).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
  });

  it('refuses a folder whose spend ledger is malformed', async () => {
    writeFileSync(join(outDir, RUN_FILES.spend), '{"unit":"x","microUsd":-1}\n');
    const result = await runBench(deps(() => new ScriptedModel(answers())));
    expect(result).toMatchObject({ ok: false, error: { code: 'E_BAD_INPUT' } });
  });
});
