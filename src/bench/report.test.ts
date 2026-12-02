import { describe, expect, it } from 'vitest';
import {
  ARM_NAMES,
  BENCH_CANARY,
  type ArmName,
  type Outcome,
  type Task,
  type TrialRecord,
} from '../contracts/bench.ts';
import { ZERO_USAGE } from '../agent/model.ts';
import {
  NO_PAID_RUN_BLOCK,
  renderReport,
  summarize,
  type ArmSummary,
  type ReportOptions,
  type ReportSummary,
} from './report.ts';

const task = (id: string, answerable = true): Task => ({
  id,
  family: answerable ? 'lookup' : 'unanswerable',
  question: `Synthetic question ${id}`,
  answerKind: answerable ? 'number' : 'not_found',
  tolerance: answerable ? '0' : null,
  gold: answerable
    ? { kind: 'number', value: '1', unit: 'USD', evidence: ['0000000001-23-000010'] }
    : { kind: 'not_found', reason: 'synthetic' },
  canary: BENCH_CANARY,
});

const tasks = [task('t1'), task('t2'), task('t3', false)];

function rec(
  taskId: string,
  arm: ArmName,
  trial: number,
  outcome: Outcome,
  cost: number,
): TrialRecord {
  return {
    task: taskId,
    arm,
    trial,
    model: 'claude-sonnet-5-5',
    outcome,
    submission: null,
    citationMatch: false,
    usage: { ...ZERO_USAGE, inputTokens: 1000, cacheReadTokens: 500, outputTokens: 100 },
    costMicroUsd: cost,
    requests: 1,
    toolCalls: [],
    timing: { totalMs: 1000 * trial, modelMs: 0, toolMs: 0 },
    errorCode: outcome === 'limit_hit' ? 'limit_wall' : null,
  };
}

const options: ReportOptions = {
  arms: ARM_NAMES,
  trials: 1,
  seed: 'report-seed',
  dryRun: false,
  bootstrap: { replicates: 500, level: 0.95 },
};

const full: TrialRecord[] = [
  rec('t1', 'habitat', 1, 'correct', 2000),
  rec('t2', 'habitat', 1, 'correct', 2000),
  rec('t3', 'habitat', 1, 'abstained', 2000),
  rec('t1', 'browse', 1, 'correct', 6000),
  rec('t2', 'browse', 1, 'wrong', 6000),
  rec('t3', 'browse', 1, 'answered', 6000),
  rec('t1', 'closed', 1, 'wrong', 1000),
  rec('t2', 'closed', 1, 'limit_hit', 1000),
  rec('t3', 'closed', 1, 'no_submission', 1000),
];

describe('the report', () => {
  it('prints the fixed no-run block when there are no records', () => {
    expect(summarize([], tasks, options)).toBeNull();
    expect(renderReport(null)).toBe(NO_PAID_RUN_BLOCK);
    expect(NO_PAID_RUN_BLOCK).toMatch(/^No paid run yet\./);
  });

  it('counts each arm and prints a fixed-format table', () => {
    const summary = summarize(full, tasks, options);
    expect(summary?.arms.map((arm) => [arm.arm, arm.correct, arm.abstainedUnanswerable])).toEqual([
      ['habitat', 2, 1],
      ['browse', 1, 0],
      ['closed', 0, 0],
    ]);
    const text = renderReport(summary);
    expect(text).toContain(
      'Model `claude-sonnet-5-5`. 3 of 3 tasks have every arm and trial recorded',
    );
    expect(text).toContain(
      '| habitat | 3 | 100.0% (100.0% to 100.0%) | 1 of 1 | 0 | 0 | $0.0020 | 1,500 | 100 | 1.0 s / 1.0 s |',
    );
    expect(text).toContain('| closed | 3 | 0.0% (0.0% to 0.0%) | 0 of 1 | 1 | 1 | $0.0010 |');
    expect(text).toContain(
      'Browse cost over Habitat cost: 3.00x (95% CI 3.00x to 3.00x) over 3 tasks.',
    );
    expect(text).toMatch(
      /Habitat minus browse accuracy: \+50\.0 points \(95% CI 0\.0 to \+100\.0\)/,
    );
    expect(text).not.toContain('Dry run');
    expect(text).not.toContain('(dry run, scripted model)');
    expect(renderReport(summarize(full, tasks, options))).toBe(text);
  });

  it('labels a dry run, heads its cost column as an estimate and prints no contrast', () => {
    const text = renderReport(summarize(full, tasks, { ...options, dryRun: true }));
    expect(text).toMatch(/^Dry run with a scripted model: .* No paid run yet\.$/m);
    expect(text).toMatch(/^Costs are estimates .* A dry run prints no comparison between arms\.$/m);
    expect(text).toContain('| Limit or error | Estimated cost per trial |');
    expect(text).not.toContain('| Cost per trial |');
    expect(text).not.toContain('Browse cost over Habitat cost');
    expect(text).not.toContain('Habitat minus browse');
  });

  it('counts only tasks with every arm and trial recorded', () => {
    const partial = full.filter((r) => !(r.task === 't2' && r.arm === 'closed'));
    const summary = summarize(partial, tasks, options);
    expect(summary?.completeTasks).toBe(2);
    expect(summary?.arms.find((arm) => arm.arm === 'habitat')?.trials).toBe(2);
  });

  it.each(['E_BUDGET_CAP', 'E_SPEND_LIMIT'] as const)(
    'treats a trial stopped by %s as missing, and a newer record as final',
    (code) => {
      const capped = { ...rec('t1', 'closed', 1, 'error', 0), errorCode: code };
      const withCap = [...full.filter((r) => !(r.task === 't1' && r.arm === 'closed')), capped];
      expect(summarize(withCap, tasks, options)?.completeTasks).toBe(2);
      const rerun = [...withCap, rec('t1', 'closed', 1, 'correct', 1000)];
      const summary = summarize(rerun, tasks, options);
      expect(summary?.completeTasks).toBe(3);
      expect(summary?.arms.find((arm) => arm.arm === 'closed')?.correct).toBe(1);
    },
  );

  it('leaves out the contrast when Habitat or browse did not run', () => {
    const closedOnly = full.filter((r) => r.arm === 'closed');
    const summary = summarize(closedOnly, tasks, { ...options, arms: ['closed'] });
    expect(summary?.contrast).toBeNull();
    expect(renderReport(summary)).not.toContain('Habitat minus browse');
  });
});

describe('the models line', () => {
  it('lists every model that produced a counted record, sorted', () => {
    const mixed = full.map((r, i) => (i % 2 === 0 ? r : { ...r, model: 'claude-haiku-5-5' }));
    expect(summarize(mixed, tasks, options)?.models).toEqual([
      'claude-haiku-5-5',
      'claude-sonnet-5-5',
    ]);
  });
});

describe('percentages', () => {
  it('are formatted from counts, so a share exactly halfway between tenths rounds up', () => {
    // 23 of 80 is exactly 28.75%; as a double, 23 / 80 * 100 lies just below it.
    const share = 23 / 80;
    const arm: ArmSummary = {
      arm: 'habitat',
      trials: 80,
      answerableTrials: 80,
      correct: 23,
      accuracy: { estimate: share, lower: share, upper: 41 / 80 },
      unanswerableTrials: 0,
      abstainedUnanswerable: 0,
      noSubmission: 0,
      limitOrError: 0,
      costMicroUsd: 0,
      promptTokens: 0,
      outputTokens: 0,
      p50Ms: 0,
      p95Ms: 0,
    };
    const summary: ReportSummary = {
      models: ['claude-sonnet-5-5'],
      dryRun: false,
      plannedTasks: 40,
      completeTasks: 40,
      trials: 2,
      seed: 'report-seed',
      replicates: 10,
      arms: [arm],
      contrast: {
        answerableTasks: 40,
        accuracyDifference: { estimate: share, lower: -share, upper: 41 / 80 },
        tasks: 40,
        costRatio: null,
      },
    };
    const text = renderReport(summary);
    expect(text).toContain('| habitat | 80 | 28.8% (28.8% to 51.3%) |');
    expect(text).toContain(
      'Habitat minus browse accuracy: +28.8 points (95% CI -28.8 to +51.3) over 40 answerable tasks.',
    );
    expect(text).toContain(
      'Browse cost over Habitat cost: n/a (Habitat cost nothing, over the tasks or in every ' +
        'bootstrap replicate).',
    );
  });
});
