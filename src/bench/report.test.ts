import { describe, expect, it } from 'vitest';
import {
  ARM_NAMES,
  BENCH_CANARY,
  type ArmName,
  type Outcome,
  type Task,
  type TrialRecord,
} from '../contracts/bench.ts';
import { createRng } from '../core/rng.ts';
import { ZERO_USAGE } from '../agent/model.ts';
import {
  countedRun,
  NO_RECORDS_BLOCK,
  renderReport,
  summarize,
  type ArmSummary,
  type ReportOptions,
  type ReportSummary,
} from './report.ts';
import { bootstrapMean, pairedBootstrapDifference } from './stats.ts';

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
    errorCode: outcome === 'limit_hit' ? 'limit_wall' : outcome === 'error' ? 'E_MODEL' : null,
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

function armOf(summary: ReportSummary | null, arm: ArmName): ArmSummary | undefined {
  return summary?.arms.find((entry) => entry.arm === arm);
}

describe('the report', () => {
  it('prints the no-records block when there are no records', () => {
    expect(summarize([], tasks, options)).toBeNull();
    expect(renderReport(null)).toBe(NO_RECORDS_BLOCK);
    expect(NO_RECORDS_BLOCK).toBe(
      'This run folder holds no trial record yet, so there is nothing to report.\n',
    );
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
      '| Arm | Trials | Accuracy (95% CI) | Correct | Wrong | Abstained | No submission | ' +
        'Limit or error | Unanswerable abstained | Cost per trial |',
    );
    expect(text).toContain(
      '| habitat | 3 | 100.0% (2 of 2; all tasks agree) | 2 | 0 | 0 | 0 | 0 | 1 of 1 | $0.0020 | ' +
        '1,500 | 100 | 1.0 s / 1.0 s |',
    );
    expect(text).toMatch(
      /^\| browse \| 3 \| 50\.0% \(0\.0% to 100\.0%\) \| 1 \| 1 \| 0 \| 0 \| 0 \| 0 of 1 \|/m,
    );
    expect(text).toContain(
      '| closed | 3 | 0.0% (0 of 2; all tasks agree) | 0 | 1 | 0 | 0 | 1 | 0 of 1 | $0.0010 |',
    );
    expect(text).toContain(
      'count trials on the 2 answerable tasks, 2 per arm. Unanswerable abstained counts the ' +
        'trials on the 1 unanswerable tasks',
    );
    expect(text).toMatch(
      /^Habitat minus browse accuracy: \+50\.0 points \(95% CI 0\.0 to \+100\.0\) over 2 answerable tasks\.$/m,
    );
    expect(text).toContain(
      'Habitat minus closed accuracy: +100.0 points over 2 answerable tasks (habitat 2 of 2 ' +
        'correct, closed 0 of 2). Every task has the same difference, so no interval can be ' +
        'estimated.',
    );
    expect(text).toContain(
      'Browse cost over Habitat cost: 3.00x over 3 tasks. Every task has the same ratio, so no ' +
        'interval can be estimated.',
    );
    expect(text).not.toMatch(/(\d+\.\d)% to \1%/);
    expect(text).not.toContain('Dry run');
    expect(renderReport(summarize(full, tasks, options))).toBe(text);
  });

  it('splits the outcomes on answerable tasks into counts that add up, apart from unanswerable ones', () => {
    const records = [
      rec('t1', 'habitat', 1, 'correct', 1),
      rec('t2', 'habitat', 1, 'wrong', 1),
      rec('t1', 'habitat', 2, 'abstained', 1),
      rec('t2', 'habitat', 2, 'no_submission', 1),
      rec('t1', 'habitat', 3, 'limit_hit', 1),
      rec('t2', 'habitat', 3, 'error', 1),
      rec('t3', 'habitat', 1, 'no_submission', 1),
      rec('t3', 'habitat', 2, 'answered', 1),
      rec('t3', 'habitat', 3, 'abstained', 1),
    ];
    const habitat = armOf(
      summarize(records, tasks, { ...options, arms: ['habitat'], trials: 3 }),
      'habitat',
    );
    expect(habitat).toMatchObject({
      trials: 9,
      answerableTrials: 6,
      correct: 1,
      wrong: 1,
      abstained: 1,
      noSubmission: 1,
      limitOrError: 2,
      unanswerableTrials: 3,
      abstainedUnanswerable: 1,
    });
  });

  it('flags an interval as uniform only when every task has the same count', () => {
    const twoThirds = [
      ...['t1', 't2'].flatMap((id) => [
        rec(id, 'habitat', 1, 'correct', 1),
        rec(id, 'habitat', 2, 'correct', 1),
        rec(id, 'habitat', 3, 'wrong', 1),
      ]),
      ...[1, 2, 3].map((trial) => rec('t3', 'habitat', trial, 'abstained', 1)),
    ];
    const plan = { ...options, arms: ['habitat'] as const, trials: 3 };
    const uniform = armOf(summarize(twoThirds, tasks, plan), 'habitat');
    expect(uniform?.accuracy?.uniform).toBe(true);
    expect(renderReport(summarize(twoThirds, tasks, plan))).toContain(
      '| habitat | 9 | 66.7% (4 of 6; all tasks agree) |',
    );
    const mixed = twoThirds.map((r) =>
      r.task === 't2' && r.trial === 3 ? { ...r, outcome: 'correct' as const } : r,
    );
    expect(armOf(summarize(mixed, tasks, plan), 'habitat')?.accuracy?.uniform).toBe(false);
  });

  it('keeps the fork names that fix every interval, and gives Habitat minus closed its own', () => {
    const summary = summarize(full, tasks, options);
    const bootstrap = { replicates: 500, level: 0.95 };
    const browse = bootstrapMean(
      [
        { cluster: 't1', value: 1 },
        { cluster: 't2', value: 0 },
      ],
      createRng('report-seed').fork('report').fork('accuracy:browse'),
      bootstrap,
    );
    expect(armOf(summary, 'browse')?.accuracy).toEqual({ ...browse, uniform: false });
    const contrast = createRng('report-seed').fork('report:contrast');
    const units = (b: readonly number[]) =>
      ['t1', 't2'].map((cluster, i) => ({ cluster, a: 1, b: b[i] ?? 0 }));
    expect(summary?.contrast?.accuracyDifference).toEqual({
      ...pairedBootstrapDifference(units([1, 0]), contrast.fork('accuracy'), bootstrap),
      uniform: false,
    });
    expect(summary?.contrast?.closedDifference).toEqual({
      ...pairedBootstrapDifference(units([0, 0]), contrast.fork('accuracy:closed'), bootstrap),
      uniform: true,
    });
  });

  it('labels a dry run, heads its cost column as an estimate and prints no contrast', () => {
    const text = renderReport(summarize(full, tasks, { ...options, dryRun: true }));
    expect(text).toMatch(
      /^Dry run with a scripted model: these numbers exercise the harness and say nothing about any model\.$/m,
    );
    expect(text).toMatch(/^Costs are estimates .* A dry run prints no comparison between arms\.$/m);
    expect(text).toContain('| Unanswerable abstained | Estimated cost per trial |');
    expect(text).not.toContain('| Cost per trial |');
    expect(text).not.toContain('Browse cost over Habitat cost');
    expect(text).not.toContain('Habitat minus');
  });

  it('counts only tasks with every arm and trial recorded', () => {
    const partial = full.filter((r) => !(r.task === 't2' && r.arm === 'closed'));
    const summary = summarize(partial, tasks, options);
    expect(summary?.completeTasks).toBe(2);
    expect(summary?.answerableTasks).toBe(1);
    expect(armOf(summary, 'habitat')?.trials).toBe(2);
    expect(countedRun(partial, tasks, options).complete.map((t) => t.id)).toEqual(['t1', 't3']);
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
      expect(armOf(summary, 'closed')?.correct).toBe(1);
    },
  );

  it('leaves out the contrasts when Habitat or browse did not run, and closed when it did not', () => {
    const closedOnly = full.filter((r) => r.arm === 'closed');
    const summary = summarize(closedOnly, tasks, { ...options, arms: ['closed'] });
    expect(summary?.contrast).toBeNull();
    expect(renderReport(summary)).not.toContain('Habitat minus');
    const noClosed = full.filter((r) => r.arm !== 'closed');
    const two = summarize(noClosed, tasks, { ...options, arms: ['habitat', 'browse'] });
    expect(two?.contrast?.closedDifference).toBeNull();
    const text = renderReport(two);
    expect(text).toContain('Habitat minus browse accuracy');
    expect(text).not.toContain('Habitat minus closed');
  });

  it('says n/a for a contrast with no answerable task, and for a Habitat that cost nothing', () => {
    const onlyUnanswerable = full.filter((r) => r.task === 't3');
    const free = onlyUnanswerable.map((r) => (r.arm === 'habitat' ? { ...r, costMicroUsd: 0 } : r));
    const text = renderReport(summarize(free, [tasks[2] ?? task('t3', false)], options));
    expect(text).toContain('| habitat | 1 | n/a |');
    expect(text).toContain('Habitat minus browse accuracy: n/a (no answerable task is complete).');
    expect(text).toContain(
      'Browse cost over Habitat cost: n/a (Habitat cost nothing, over the tasks or in every ' +
        'bootstrap replicate).',
    );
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
      wrong: 57,
      abstained: 0,
      noSubmission: 0,
      limitOrError: 0,
      accuracy: { estimate: share, lower: share, upper: 41 / 80, uniform: false },
      unanswerableTrials: 0,
      abstainedUnanswerable: 0,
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
      answerableTasks: 40,
      trials: 2,
      seed: 'report-seed',
      replicates: 10,
      arms: [arm],
      contrast: {
        answerableTasks: 40,
        accuracyDifference: { estimate: share, lower: -share, upper: 41 / 80, uniform: false },
        closedDifference: null,
        tasks: 40,
        costRatio: null,
      },
    };
    const text = renderReport(summary);
    expect(text).toContain('| habitat | 80 | 28.8% (28.8% to 51.3%) |');
    expect(text).toContain(
      'Habitat minus browse accuracy: +28.8 points (95% CI -28.8 to +51.3) over 40 answerable tasks.',
    );
  });
});
