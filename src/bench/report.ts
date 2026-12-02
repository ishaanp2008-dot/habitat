import type { ArmName, Task, TrialRecord } from '../contracts/bench.ts';
import { createRng } from '../core/rng.ts';
import { promptTokens } from '../agent/model.ts';
import { formatFixed, formatMicroUsd, formatRatio, formatSeconds } from './format.ts';
import { isRunStop, latestRecords } from './records.ts';
import {
  bootstrapMean,
  pairedBootstrapDifference,
  PROTOCOL_BOOTSTRAP,
  ratioOfMeansBootstrap,
  type BootstrapOptions,
  type ClusteredValue,
  type Interval,
  type RatioInterval,
} from './stats.ts';

/**
 * An interval with a flag for the case a percentile bootstrap cannot inform: when every task has
 * the same value, every replicate repeats it and the interval has zero width.
 */
export type Estimate = Interval & {
  /** True when every task has the same value, so the interval says nothing about uncertainty. */
  readonly uniform: boolean;
};

/** One arm's numbers over the complete tasks. Counts are trials unless named otherwise. */
export interface ArmSummary {
  readonly arm: ArmName;
  readonly trials: number;
  readonly answerableTrials: number;
  /** Outcomes on answerable tasks; with the four below they add up to `answerableTrials`. */
  readonly correct: number;
  readonly wrong: number;
  /** Answerable trials that submitted `not_found`. */
  readonly abstained: number;
  readonly noSubmission: number;
  readonly limitOrError: number;
  /** Mean over answerable tasks of each task's share of correct trials; null with no such task. */
  readonly accuracy: Estimate | null;
  readonly unanswerableTrials: number;
  readonly abstainedUnanswerable: number;
  readonly costMicroUsd: number;
  readonly promptTokens: number;
  readonly outputTokens: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
}

/** Habitat against the other arms on the complete tasks, as exploratory estimates. */
export interface Contrast {
  readonly answerableTasks: number;
  /** Habitat accuracy minus browse accuracy, as a share. */
  readonly accuracyDifference: Estimate;
  /** Habitat accuracy minus closed accuracy, as a share; null when the closed arm did not run. */
  readonly closedDifference: Estimate | null;
  readonly tasks: number;
  /**
   * Browse mean cost over Habitat mean cost; null when Habitat's mean cost was zero over the
   * tasks, or in every bootstrap replicate.
   */
  readonly costRatio: (RatioInterval & { readonly uniform: boolean }) | null;
}

/** Everything the report table shows. */
export interface ReportSummary {
  readonly models: readonly string[];
  readonly dryRun: boolean;
  readonly plannedTasks: number;
  readonly completeTasks: number;
  readonly answerableTasks: number;
  readonly trials: number;
  readonly seed: string;
  readonly replicates: number;
  readonly arms: readonly ArmSummary[];
  readonly contrast: Contrast | null;
}

/** What the report needs besides the records: the run's plan and how to draw intervals. */
export interface ReportOptions {
  readonly arms: readonly ArmName[];
  readonly trials: number;
  readonly seed: string;
  readonly dryRun: boolean;
  readonly bootstrap?: BootstrapOptions;
}

/** The records a report counts and the tasks they cover. */
export interface CountedRun {
  /** Tasks whose every arm and trial has a final record, in task file order. */
  readonly complete: readonly Task[];
  /** The final record of every unit of a complete task in a planned arm. */
  readonly counted: readonly TrialRecord[];
}

/**
 * The records a report counts. Only complete tasks count: tasks whose every arm and trial has a
 * final record (a trial stopped by the budget cap or the spending limit is not final). The newest
 * record of a unit replaces older ones.
 */
export function countedRun(
  records: readonly TrialRecord[],
  tasks: readonly Task[],
  options: Pick<ReportOptions, 'arms' | 'trials'>,
): CountedRun {
  const latest = latestRecords(records).filter((record) => !isRunStop(record));
  const needed = options.arms.length * options.trials;
  const complete = tasks.filter(
    (task) =>
      latest.filter(
        (record) =>
          record.task === task.id &&
          options.arms.includes(record.arm) &&
          record.trial >= 1 &&
          record.trial <= options.trials,
      ).length === needed,
  );
  const completeIds = new Set(complete.map((task) => task.id));
  const counted = latest.filter(
    (record) => completeIds.has(record.task) && options.arms.includes(record.arm),
  );
  return { complete, counted };
}

function nearestRank(values: readonly number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? 0;
}

function correctByTask(records: readonly TrialRecord[], tasks: readonly string[]): number[] {
  return tasks.map(
    (task) =>
      records.filter((record) => record.task === task && record.outcome === 'correct').length,
  );
}

function shareByTask(records: readonly TrialRecord[], tasks: readonly string[]): ClusteredValue[] {
  return tasks.map((task) => {
    const own = records.filter((record) => record.task === task);
    const correct = own.filter((record) => record.outcome === 'correct').length;
    return { cluster: task, value: correct / own.length };
  });
}

// Whole numbers are compared, never shares: 1 - 2/3 and 2/3 - 1/3 differ as doubles.
function allEqual(values: readonly (number | bigint)[]): boolean {
  return values.every((value) => value === values[0]);
}

/**
 * The summary of a run's records, or null when there are none. Only the records `countedRun`
 * keeps count. Intervals are percentile bootstraps over tasks drawn from `seed`, so the same
 * records give the same summary.
 */
export function summarize(
  records: readonly TrialRecord[],
  tasks: readonly Task[],
  options: ReportOptions,
): ReportSummary | null {
  if (records.length === 0) {
    return null;
  }
  const bootstrap = options.bootstrap ?? PROTOCOL_BOOTSTRAP;
  const { complete, counted } = countedRun(records, tasks, options);
  const answerable = complete
    .filter((task) => task.gold.kind !== 'not_found')
    .map((task) => task.id);
  const answerableSet = new Set(answerable);
  const rng = createRng(options.seed).fork('report');

  const arms = options.arms.map((arm): ArmSummary => {
    const own = counted.filter((record) => record.arm === arm);
    const onAnswerable = own.filter((record) => answerableSet.has(record.task));
    const onUnanswerable = own.filter((record) => !answerableSet.has(record.task));
    const times = own.map((record) => record.timing.totalMs);
    const count = (...outcomes: readonly TrialRecord['outcome'][]): number =>
      onAnswerable.filter((record) => outcomes.includes(record.outcome)).length;
    return {
      arm,
      trials: own.length,
      answerableTrials: onAnswerable.length,
      correct: count('correct'),
      wrong: count('wrong'),
      abstained: count('abstained'),
      noSubmission: count('no_submission'),
      limitOrError: count('limit_hit', 'error'),
      accuracy:
        answerable.length === 0
          ? null
          : {
              ...bootstrapMean(
                shareByTask(onAnswerable, answerable),
                rng.fork(`accuracy:${arm}`),
                bootstrap,
              ),
              uniform: allEqual(correctByTask(onAnswerable, answerable)),
            },
      unanswerableTrials: onUnanswerable.length,
      abstainedUnanswerable: onUnanswerable.filter((record) => record.outcome === 'abstained')
        .length,
      costMicroUsd: own.reduce((sum, record) => sum + record.costMicroUsd, 0),
      promptTokens: own.reduce((sum, record) => sum + promptTokens(record.usage), 0),
      outputTokens: own.reduce((sum, record) => sum + record.usage.outputTokens, 0),
      p50Ms: nearestRank(times, 0.5),
      p95Ms: nearestRank(times, 0.95),
    };
  });

  return {
    models: [...new Set(counted.map((record) => record.model))].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    ),
    dryRun: options.dryRun,
    plannedTasks: tasks.length,
    completeTasks: complete.length,
    answerableTasks: answerable.length,
    trials: options.trials,
    seed: options.seed,
    replicates: bootstrap.replicates,
    arms,
    contrast: contrastOf(counted, complete, answerable, options, bootstrap),
  };
}

const NO_ESTIMATE: Estimate = {
  estimate: Number.NaN,
  lower: Number.NaN,
  upper: Number.NaN,
  uniform: false,
};

function contrastOf(
  counted: readonly TrialRecord[],
  complete: readonly Task[],
  answerable: readonly string[],
  options: ReportOptions,
  bootstrap: BootstrapOptions,
): Contrast | null {
  if (!options.arms.includes('habitat') || !options.arms.includes('browse')) {
    return null;
  }
  if (complete.length === 0) {
    return null;
  }
  const of = (arm: ArmName): TrialRecord[] => counted.filter((record) => record.arm === arm);
  // Fork names fix the random draws: a new contrast takes a new name, so the intervals already
  // printed for a run keep their values.
  const rng = createRng(options.seed).fork('report:contrast');
  const difference = (other: ArmName, fork: string): Estimate => {
    if (answerable.length === 0) {
      return NO_ESTIMATE;
    }
    const habitat = shareByTask(of('habitat'), answerable);
    const theirs = shareByTask(of(other), answerable);
    const units = habitat.map((unit, i) => ({
      cluster: unit.cluster,
      a: unit.value,
      b: theirs[i]?.value ?? 0,
    }));
    const ours = correctByTask(of('habitat'), answerable);
    const counts = correctByTask(of(other), answerable);
    return {
      ...pairedBootstrapDifference(units, rng.fork(fork), bootstrap),
      uniform: allEqual(ours.map((count, i) => count - (counts[i] ?? 0))),
    };
  };
  const costOf = (arm: ArmName, task: string): number =>
    of(arm)
      .filter((record) => record.task === task)
      .reduce((sum, record) => sum + record.costMicroUsd, 0);
  const sums = complete.map((task) => ({
    cluster: task.id,
    a: costOf('browse', task.id),
    b: costOf('habitat', task.id),
  }));
  // Every complete task has `trials` trials in each arm, so these are the per-task mean costs.
  const costUnits = sums.map((unit) => ({
    cluster: unit.cluster,
    a: unit.a / options.trials,
    b: unit.b / options.trials,
  }));
  const ratio = ratioOfMeansBootstrap(costUnits, rng.fork('cost'), bootstrap);
  const totalA = BigInt(sums.reduce((sum, unit) => sum + unit.a, 0));
  const totalB = BigInt(sums.reduce((sum, unit) => sum + unit.b, 0));
  // Every task has the observed ratio exactly when a_i * B = b_i * A for every task.
  const sameRatio = sums.every((unit) => BigInt(unit.a) * totalB === BigInt(unit.b) * totalA);
  return {
    answerableTasks: answerable.length,
    accuracyDifference: difference('browse', 'accuracy'),
    closedDifference: options.arms.includes('closed')
      ? difference('closed', 'accuracy:closed')
      : null,
    tasks: complete.length,
    costRatio: ratio.ok ? { ...ratio.value, uniform: sameRatio } : null,
  };
}

/** What the report prints for a run folder that holds no trial record yet. */
export const NO_RECORDS_BLOCK =
  'This run folder holds no trial record yet, so there is nothing to report.\n';

// Every share the report prints is a count over `trials` trials: a task's share is its correct
// trials over its trials, and a mean over tasks, or a bootstrap replicate of one, is a count over
// tasks times trials. Rounding to that grid recovers the count, so percentages are formatted from
// integers and a share exactly halfway between two tenths of a percent always rounds up.
function countOf(share: number, trials: number): bigint {
  return BigInt(Math.round(share * trials));
}

function percent(share: number, trials: number): string {
  return `${formatRatio(countOf(share, trials) * 100n, BigInt(trials), 1)}%`;
}

function points(share: number, trials: number): string {
  const count = countOf(share, trials);
  const text = formatRatio(count * 100n, BigInt(trials), 1);
  return count > 0n ? `+${text}` : text;
}

function perTrial(total: number, trials: number): string {
  return trials === 0 ? 'n/a' : formatRatio(BigInt(total), BigInt(trials), 0, true);
}

function accuracyCell(arm: ArmSummary): string {
  const { accuracy: interval, answerableTrials: n } = arm;
  if (interval === null || n === 0) {
    return 'n/a';
  }
  if (interval.uniform) {
    return `${percent(interval.estimate, n)} (${String(arm.correct)} of ${String(n)}; all tasks agree)`;
  }
  return (
    `${percent(interval.estimate, n)} (${percent(interval.lower, n)} to ` +
    `${percent(interval.upper, n)})`
  );
}

function armRow(arm: ArmSummary): string {
  const cells = [
    arm.arm,
    String(arm.trials),
    accuracyCell(arm),
    String(arm.correct),
    String(arm.wrong),
    String(arm.abstained),
    String(arm.noSubmission),
    String(arm.limitOrError),
    `${String(arm.abstainedUnanswerable)} of ${String(arm.unanswerableTrials)}`,
    arm.trials === 0 ? 'n/a' : formatMicroUsd(BigInt(arm.costMicroUsd), 4, BigInt(arm.trials)),
    perTrial(arm.promptTokens, arm.trials),
    perTrial(arm.outputTokens, arm.trials),
    `${formatSeconds(arm.p50Ms)} / ${formatSeconds(arm.p95Ms)}`,
  ];
  return `| ${cells.join(' | ')} |`;
}

function differenceLine(
  summary: ReportSummary,
  contrast: Contrast,
  other: ArmName,
  diff: Estimate,
): string {
  const label = `Habitat minus ${other} accuracy`;
  if (contrast.answerableTasks === 0) {
    return `${label}: n/a (no answerable task is complete).`;
  }
  const n = contrast.answerableTasks * summary.trials;
  const tasks = `${String(contrast.answerableTasks)} answerable tasks`;
  if (diff.uniform) {
    const correct = (arm: ArmName): string =>
      String(summary.arms.find((entry) => entry.arm === arm)?.correct ?? 0);
    return (
      `${label}: ${points(diff.estimate, n)} points over ${tasks} (habitat ${correct('habitat')} ` +
      `of ${String(n)} correct, ${other} ${correct(other)} of ${String(n)}). Every task has the ` +
      'same difference, so no interval can be estimated.'
    );
  }
  return (
    `${label}: ${points(diff.estimate, n)} points (95% CI ${points(diff.lower, n)} to ` +
    `${points(diff.upper, n)}) over ${tasks}.`
  );
}

function costRatioLine(contrast: Contrast): string {
  const ratio = contrast.costRatio;
  if (ratio === null) {
    return (
      'Browse cost over Habitat cost: n/a (Habitat cost nothing, over the tasks or in every ' +
      'bootstrap replicate).'
    );
  }
  const tasks = `${String(contrast.tasks)} tasks`;
  if (ratio.uniform) {
    return (
      `Browse cost over Habitat cost: ${formatFixed(ratio.estimate, 2)}x over ${tasks}. Every ` +
      'task has the same ratio, so no interval can be estimated.'
    );
  }
  return (
    `Browse cost over Habitat cost: ${formatFixed(ratio.estimate, 2)}x (95% CI ` +
    `${formatFixed(ratio.lower, 2)}x to ${formatFixed(ratio.upper, 2)}x) over ${tasks}.`
  );
}

/**
 * The results block as Markdown, in a fixed format: `NO_RECORDS_BLOCK` for no summary, and
 * otherwise a note on what was counted, one table row per arm, a note on the columns, and the
 * contrasts with Habitat when Habitat and browse both ran. A dry run is labelled as one, heads its
 * cost column as an estimate and prints no contrast. Where every task has the same value, counts
 * replace the interval. Numbers are formatted by the helpers in format.ts.
 */
export function renderReport(summary: ReportSummary | null): string {
  if (summary === null) {
    return NO_RECORDS_BLOCK;
  }
  const lines: string[] = [];
  if (summary.dryRun) {
    lines.push(
      'Dry run with a scripted model: these numbers exercise the harness and say nothing about ' +
        'any model.',
      '',
      'Costs are estimates from the pinned token estimator at list prices; nothing was spent. A ' +
        'dry run prints no comparison between arms.',
      '',
    );
  }
  const unanswerable = summary.completeTasks - summary.answerableTasks;
  lines.push(
    `Model ${summary.models.map((model) => `\`${model}\``).join(', ') || 'n/a'}. ` +
      `${String(summary.completeTasks)} of ${String(summary.plannedTasks)} tasks have every arm ` +
      `and trial recorded, and only those are counted; ${String(summary.trials)} trials per task ` +
      `and arm. Intervals are 95% percentile bootstrap intervals over tasks ` +
      `(${formatRatio(BigInt(summary.replicates), 1n, 0, true)} replicates, seed ` +
      `\`${summary.seed}\`) and are exploratory.`,
    '',
    `| Arm | Trials | Accuracy (95% CI) | Correct | Wrong | Abstained | No submission | Limit or error | Unanswerable abstained | ${summary.dryRun ? 'Estimated cost per trial' : 'Cost per trial'} | Input tokens per trial | Output tokens per trial | Time p50 / p95 |`,
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...summary.arms.map(armRow),
    '',
    'Correct, Wrong, Abstained (the arm answered not_found), No submission and Limit or error ' +
      `count trials on the ${String(summary.answerableTasks)} answerable tasks, ` +
      `${String(summary.answerableTasks * summary.trials)} per arm. Unanswerable abstained counts ` +
      `the trials on the ${String(unanswerable)} unanswerable tasks that answered not_found, the ` +
      'correct outcome there. Where every task has the same score, the count replaces the ' +
      'interval: resampling tasks that all agree gives the same value every time, so the ' +
      'interval cannot be estimated from them.',
  );
  const { contrast } = summary;
  // A dry run's contrasts would compare scripted requests, so they are not printed at all.
  if (contrast !== null && !summary.dryRun) {
    lines.push('', differenceLine(summary, contrast, 'browse', contrast.accuracyDifference));
    if (contrast.closedDifference !== null) {
      lines.push(differenceLine(summary, contrast, 'closed', contrast.closedDifference));
    }
    lines.push(costRatioLine(contrast));
  }
  return `${lines.join('\n')}\n`;
}
