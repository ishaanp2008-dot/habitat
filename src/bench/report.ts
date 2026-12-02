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

/** One arm's numbers over the complete tasks. Counts are trials unless named otherwise. */
export interface ArmSummary {
  readonly arm: ArmName;
  readonly trials: number;
  readonly answerableTrials: number;
  readonly correct: number;
  /** Mean over answerable tasks of each task's share of correct trials; null with no such task. */
  readonly accuracy: Interval | null;
  readonly unanswerableTrials: number;
  readonly abstainedUnanswerable: number;
  readonly noSubmission: number;
  readonly limitOrError: number;
  readonly costMicroUsd: number;
  readonly promptTokens: number;
  readonly outputTokens: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
}

/** Habitat against browse on the complete tasks, both as exploratory estimates. */
export interface Contrast {
  readonly answerableTasks: number;
  /** Habitat accuracy minus browse accuracy, as a share. */
  readonly accuracyDifference: Interval;
  readonly tasks: number;
  /**
   * Browse mean cost over Habitat mean cost; null when Habitat's mean cost was zero over the
   * tasks, or in every bootstrap replicate.
   */
  readonly costRatio: RatioInterval | null;
}

/** Everything the report table shows. */
export interface ReportSummary {
  readonly models: readonly string[];
  readonly dryRun: boolean;
  readonly plannedTasks: number;
  readonly completeTasks: number;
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

function nearestRank(values: readonly number[], share: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] ?? 0;
}

function shareByTask(records: readonly TrialRecord[], tasks: readonly string[]): ClusteredValue[] {
  return tasks.map((task) => {
    const own = records.filter((record) => record.task === task);
    const correct = own.filter((record) => record.outcome === 'correct').length;
    return { cluster: task, value: correct / own.length };
  });
}

/**
 * The summary of a run's records, or null when there are none. Only complete tasks count: tasks
 * whose every arm and trial has a final record (a trial stopped by the budget cap is not final).
 * The newest record of a unit replaces older ones. Intervals are percentile bootstraps over tasks
 * drawn from `seed`, so the same records give the same summary.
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
    return {
      arm,
      trials: own.length,
      answerableTrials: onAnswerable.length,
      correct: onAnswerable.filter((record) => record.outcome === 'correct').length,
      accuracy:
        answerable.length === 0
          ? null
          : bootstrapMean(
              shareByTask(onAnswerable, answerable),
              rng.fork(`accuracy:${arm}`),
              bootstrap,
            ),
      unanswerableTrials: onUnanswerable.length,
      abstainedUnanswerable: onUnanswerable.filter((record) => record.outcome === 'abstained')
        .length,
      noSubmission: own.filter((record) => record.outcome === 'no_submission').length,
      limitOrError: own.filter(
        (record) => record.outcome === 'limit_hit' || record.outcome === 'error',
      ).length,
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
    trials: options.trials,
    seed: options.seed,
    replicates: bootstrap.replicates,
    arms,
    contrast: contrastOf(counted, complete, answerable, options, bootstrap),
  };
}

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
  const habitat = shareByTask(of('habitat'), answerable);
  const browse = shareByTask(of('browse'), answerable);
  const rng = createRng(options.seed).fork('report:contrast');
  const accuracyUnits = habitat.map((unit, i) => ({
    cluster: unit.cluster,
    a: unit.value,
    b: browse[i]?.value ?? 0,
  }));
  const meanCost = (arm: ArmName, task: string): number => {
    const own = of(arm).filter((record) => record.task === task);
    return own.reduce((sum, record) => sum + record.costMicroUsd, 0) / own.length;
  };
  const costUnits = complete.map((task) => ({
    cluster: task.id,
    a: meanCost('browse', task.id),
    b: meanCost('habitat', task.id),
  }));
  const ratio = ratioOfMeansBootstrap(costUnits, rng.fork('cost'), bootstrap);
  return {
    answerableTasks: answerable.length,
    accuracyDifference:
      answerable.length === 0
        ? { estimate: Number.NaN, lower: Number.NaN, upper: Number.NaN }
        : pairedBootstrapDifference(accuracyUnits, rng.fork('accuracy'), bootstrap),
    tasks: complete.length,
    costRatio: ratio.ok ? ratio.value : null,
  };
}

/** The fixed text the report shows while no run has produced a record. */
export const NO_PAID_RUN_BLOCK =
  'No paid run yet. No model has been called through the benchmark harness, so there are no ' +
  'accuracy, token, cost or latency results to report.\n';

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

function armRow(arm: ArmSummary): string {
  const { accuracy: interval, answerableTrials: n } = arm;
  const accuracy =
    interval === null || n === 0
      ? 'n/a'
      : `${percent(interval.estimate, n)} (${percent(interval.lower, n)} to ` +
        `${percent(interval.upper, n)})`;
  const cells = [
    arm.arm,
    String(arm.trials),
    accuracy,
    `${String(arm.abstainedUnanswerable)} of ${String(arm.unanswerableTrials)}`,
    String(arm.noSubmission),
    String(arm.limitOrError),
    arm.trials === 0 ? 'n/a' : formatMicroUsd(BigInt(arm.costMicroUsd), 4, BigInt(arm.trials)),
    perTrial(arm.promptTokens, arm.trials),
    perTrial(arm.outputTokens, arm.trials),
    `${formatSeconds(arm.p50Ms)} / ${formatSeconds(arm.p95Ms)}`,
  ];
  return `| ${cells.join(' | ')} |`;
}

/**
 * The results block as Markdown, in a fixed format: `NO_PAID_RUN_BLOCK` for no summary, and
 * otherwise a note on what was counted, one table row per arm, and the Habitat-against-browse
 * estimates when both arms ran. A dry run is labelled as one, heads its cost column as an estimate
 * and prints no comparison between arms. Numbers are formatted by the helpers in format.ts.
 */
export function renderReport(summary: ReportSummary | null): string {
  if (summary === null) {
    return NO_PAID_RUN_BLOCK;
  }
  const lines: string[] = [];
  if (summary.dryRun) {
    lines.push(
      'Dry run with a scripted model: these numbers exercise the harness and say nothing about ' +
        'any model. No paid run yet.',
      '',
      'Costs are estimates from the pinned token estimator at list prices; nothing was spent. A ' +
        'dry run prints no comparison between arms.',
      '',
    );
  }
  lines.push(
    `Model ${summary.models.map((model) => `\`${model}\``).join(', ') || 'n/a'}. ` +
      `${String(summary.completeTasks)} of ${String(summary.plannedTasks)} tasks have every arm ` +
      `and trial recorded, and only those are counted; ${String(summary.trials)} trials per task ` +
      `and arm. Intervals are 95% percentile bootstrap intervals over tasks ` +
      `(${formatRatio(BigInt(summary.replicates), 1n, 0, true)} replicates, seed ` +
      `\`${summary.seed}\`) and are exploratory.`,
    '',
    `| Arm | Trials | Accuracy (95% CI) | Unanswerable abstained | No submission | Limit or error | ${summary.dryRun ? 'Estimated cost per trial' : 'Cost per trial'} | Input tokens per trial | Output tokens per trial | Time p50 / p95 |`,
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...summary.arms.map(armRow),
  );
  const { contrast } = summary;
  // A dry run's contrasts would compare scripted requests, so they are not printed at all.
  if (contrast !== null && !summary.dryRun) {
    const diff = contrast.accuracyDifference;
    const n = contrast.answerableTasks * summary.trials;
    lines.push(
      '',
      contrast.answerableTasks === 0
        ? `Habitat minus browse accuracy: n/a (no answerable task is complete).`
        : `Habitat minus browse accuracy: ${points(diff.estimate, n)} points (95% CI ` +
            `${points(diff.lower, n)} to ${points(diff.upper, n)}) over ` +
            `${String(contrast.answerableTasks)} answerable tasks.`,
    );
    const ratio = contrast.costRatio;
    lines.push(
      ratio === null
        ? `Browse cost over Habitat cost: n/a (Habitat cost nothing, over the tasks or in every ` +
            'bootstrap replicate).'
        : `Browse cost over Habitat cost: ${formatFixed(ratio.estimate, 2)}x (95% CI ` +
            `${formatFixed(ratio.lower, 2)}x to ${formatFixed(ratio.upper, 2)}x) over ` +
            `${String(contrast.tasks)} tasks.`,
    );
  }
  return `${lines.join('\n')}\n`;
}
