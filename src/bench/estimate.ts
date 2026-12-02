import type { ArmName, TrialRecord } from '../contracts/bench.ts';
import { promptTokens } from '../agent/model.ts';
import { formatMicroUsd, formatRatio } from './format.ts';

/** One arm's share of an estimate, from the dry run's records of that arm. */
export interface ArmEstimate {
  readonly arm: ArmName;
  /** Trials the run would make in this arm: tasks times trials. */
  readonly trials: number;
  /** Trials the dry run made in this arm, which the means are over. */
  readonly dryTrials: number;
  readonly requests: number;
  readonly promptTokens: number;
  readonly outputTokens: number;
  readonly costMicroUsd: number;
}

/** What a run is expected to spend, by arm, before any model is called. */
export interface RunEstimate {
  readonly model: string;
  readonly arms: readonly ArmEstimate[];
  readonly totalMicroUsd: number;
}

/**
 * The expected spend of a run of `tasks` tasks, `trials` trials, in `arms`, from the records of a
 * dry run over the same tasks priced at `model`'s list prices: each arm's mean cost per dry trial
 * times its planned trials, rounded up to whole micro-dollars. Token and request counts are the dry
 * run's means per trial, rounded up. An arm with no dry record contributes nothing and shows zero
 * dry trials.
 */
export function estimateRun(
  dryRecords: readonly TrialRecord[],
  model: string,
  arms: readonly ArmName[],
  tasks: number,
  trials: number,
): RunEstimate {
  const planned = tasks * trials;
  const estimates = arms.map((arm): ArmEstimate => {
    const own = dryRecords.filter((record) => record.arm === arm);
    const n = own.length;
    const mean = (sum: number): number => (n === 0 ? 0 : Math.ceil(sum / n));
    const sum = (read: (record: TrialRecord) => number): number =>
      own.reduce((total, record) => total + read(record), 0);
    const cost = sum((record) => record.costMicroUsd);
    return {
      arm,
      trials: planned,
      dryTrials: n,
      requests: mean(sum((record) => record.requests)),
      promptTokens: mean(sum((record) => promptTokens(record.usage))),
      outputTokens: mean(sum((record) => record.usage.outputTokens)),
      costMicroUsd: n === 0 ? 0 : Math.ceil((cost * planned) / n),
    };
  });
  return {
    model,
    arms: estimates,
    totalMicroUsd: estimates.reduce((total, arm) => total + arm.costMicroUsd, 0),
  };
}

function count(value: number): string {
  return formatRatio(BigInt(value), 1n, 0, true);
}

/**
 * The estimate as Markdown, labelled as an estimate with what it leaves out, and the spending cap
 * when one is set.
 */
export function renderEstimate(estimate: RunEstimate, capMicroUsd: number | null): string {
  const rows = estimate.arms.map((arm) =>
    [
      arm.arm,
      count(arm.trials),
      count(arm.dryTrials),
      count(arm.requests),
      count(arm.promptTokens),
      count(arm.outputTokens),
      formatMicroUsd(BigInt(arm.costMicroUsd), 4),
    ].join(' | '),
  );
  const lines = [
    `Estimate, not a measurement: what the dry run's requests would cost at ${estimate.model} ` +
      'list prices. Token counts are the pinned estimator over the text the harness sent in a ' +
      'dry run, where a scripted model makes one or two requests per trial and never thinks. A ' +
      "real model makes more requests and writes more, and the browse arm's web results and " +
      'search fees cannot be counted offline, which raises the real spend. The estimate also ' +
      'prices every prompt token at the uncached rate, while a real run reads most of a repeated ' +
      'prompt from the cache, which lowers it. The spending cap is what bounds a run.',
    '',
    '| Arm | Trials planned | Dry trials | Requests per trial | Input tokens per trial | Output tokens per trial | Estimated cost |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...rows.map((row) => `| ${row} |`),
    '',
    `Estimated total: ${formatMicroUsd(BigInt(estimate.totalMicroUsd), 4)}.`,
  ];
  if (capMicroUsd !== null) {
    lines.push(
      `Spending cap: ${formatMicroUsd(BigInt(capMicroUsd), 2)}, enforced by the budget guard ` +
        'before every request.',
    );
  }
  return `${lines.join('\n')}\n`;
}
