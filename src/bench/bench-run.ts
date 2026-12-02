import { join } from 'node:path';
import type { ArmName, RunConfig, Task, TaskLimits } from '../contracts/bench.ts';
import type { HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';
import {
  browseArm,
  CLOSED_ARM,
  habitatArm,
  type ArmDefinition,
  type BrowseOptions,
} from '../agent/arms.ts';
import type { PriceBook } from '../agent/cost.ts';
import { DryRunModel, dryScript } from '../agent/dry.ts';
import type { McpToolProvider, ToolCallTiming } from '../agent/mcp-provider.ts';
import type { ModelClient, MonotonicClock } from '../agent/model.ts';
import { estimateRun, type RunEstimate } from './estimate.ts';
import { readRecordsFile } from './records.ts';
import { RUN_FILES, runBench, type RunSummary } from './runner.ts';

/** Per-task limits (docs/BENCHMARK.md, section 4, item 2), the same in every arm. */
export const PROTOCOL_LIMITS: TaskLimits = {
  requests: 30,
  wallMs: 600_000,
  inputTokens: 2_000_000,
};

/** `max_tokens` per request (docs/BENCHMARK.md, section 3). */
export const PROTOCOL_MAX_TOKENS = 16_000;

/** The spending cap of a dry run, which spends nothing: the largest the run configuration holds. */
export const DRY_RUN_CAP_MICRO_USD = Number.MAX_SAFE_INTEGER;

/** Everything that fixes a benchmark run besides where it writes. */
export interface BenchPlan {
  readonly tasks: readonly Task[];
  readonly taskFile: string;
  readonly taskFileSha256: RunConfig['taskFileSha256'];
  readonly snapshot: RunConfig['snapshot'];
  readonly arms: readonly ArmName[];
  readonly trials: number;
  readonly model: string;
  readonly seed: string;
  readonly capMicroUsd: number;
  readonly dryRun: boolean;
  readonly prices: PriceBook;
  readonly browse: BrowseOptions;
  readonly concurrency: number;
}

/**
 * What a run needs from outside: the monotonic clock, a way to start the MCP server behind the
 * habitat arm, the real model for a live run (null for a dry run), and strings to remove from
 * every transcript (the key, in a live run).
 */
export interface BenchDeps {
  readonly clock: MonotonicClock;
  readonly connectHabitat: () => Promise<Result<McpToolProvider, HabitatError>>;
  readonly liveModel: ModelClient | null;
  readonly secrets: readonly string[];
}

/** A finished run: the runner's summary and every habitat tool call's time. */
export interface BenchOutcome {
  readonly summary: RunSummary;
  readonly toolTimings: readonly ToolCallTiming[];
}

/** The run configuration a plan is recorded under in `run.json`. */
function runConfigOf(plan: BenchPlan): RunConfig {
  return {
    model: plan.model,
    arms: plan.arms,
    trials: plan.trials,
    seed: plan.seed,
    taskFile: plan.taskFile,
    taskFileSha256: plan.taskFileSha256,
    snapshot: plan.snapshot,
    maxTokensPerRequest: PROTOCOL_MAX_TOKENS,
    limits: PROTOCOL_LIMITS,
    capMicroUsd: plan.capMicroUsd,
    dryRun: plan.dryRun,
  };
}

/**
 * Runs the plan into `outDir` with the runner. The habitat arm talks to a real MCP server started
 * through `deps.connectHabitat`, which is stopped when the run ends. A dry run gives every unit a
 * fresh `DryRunModel` with its arm's script; a live run shares `deps.liveModel`. Fails before any
 * request when the server does not start, a live run has no model, or the runner refuses the
 * configuration.
 */
export async function benchRun(
  plan: BenchPlan,
  deps: BenchDeps,
  outDir: string,
): Promise<Result<BenchOutcome, HabitatError>> {
  const live = deps.liveModel;
  if (!plan.dryRun && live === null) {
    return err({ code: 'E_MODEL', message: 'E_MODEL: a live run needs a model client' });
  }
  let provider: McpToolProvider | undefined;
  const arms: Partial<Record<ArmName, ArmDefinition>> = {};
  if (plan.arms.includes('habitat')) {
    const connected = await deps.connectHabitat();
    if (!connected.ok) {
      return connected;
    }
    provider = connected.value;
    arms.habitat = habitatArm(provider);
  }
  if (plan.arms.includes('browse')) {
    arms.browse = browseArm(plan.browse);
  }
  if (plan.arms.includes('closed')) {
    arms.closed = CLOSED_ARM;
  }
  const questions = new Map(plan.tasks.map((task) => [task.id, task.question]));
  try {
    const summary = await runBench({
      config: runConfigOf(plan),
      tasks: plan.tasks,
      arms,
      modelFor: (unit) =>
        live !== null && !plan.dryRun
          ? live
          : new DryRunModel(dryScript(unit.arm, questions.get(unit.task) ?? '')),
      prices: plan.prices,
      clock: deps.clock,
      outDir,
      concurrency: plan.concurrency,
      secrets: deps.secrets,
    });
    if (!summary.ok) {
      return summary;
    }
    return ok({ summary: summary.value, toolTimings: [...(provider?.timings ?? [])] });
  } finally {
    await provider?.close();
  }
}

/**
 * The expected spend of `plan`: a dry run of the same tasks and arms with one trial each, written
 * into `scratch` (which must be empty or absent), priced at the plan's model, scaled to the
 * plan's trials. Nothing is spent and no key is needed.
 */
export async function estimatePlan(
  plan: BenchPlan,
  deps: Pick<BenchDeps, 'clock' | 'connectHabitat'>,
  scratch: string,
): Promise<Result<RunEstimate, HabitatError>> {
  const dry: BenchPlan = {
    ...plan,
    trials: 1,
    dryRun: true,
    capMicroUsd: DRY_RUN_CAP_MICRO_USD,
  };
  const ran = await benchRun(dry, { ...deps, liveModel: null, secrets: [] }, scratch);
  if (!ran.ok) {
    return ran;
  }
  const records = readRecordsFile(join(scratch, RUN_FILES.records));
  return ok(estimateRun(records, plan.model, plan.arms, plan.tasks.length, plan.trials));
}
