import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  ARM_NAMES,
  type ArmName,
  type RunConfig,
  type Task,
  type TrialRecord,
} from '../contracts/bench.ts';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import type { SubmitAnswer } from '../contracts/tools.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { ArmDefinition } from '../agent/arms.ts';
import { BudgetGuard, pricesFor, type PriceBook } from '../agent/cost.ts';
import { runTrial } from '../agent/loop.ts';
import type { ModelClient, MonotonicClock } from '../agent/model.ts';
import { MemoryTranscript, redactText, serializeTranscript } from '../agent/transcript.ts';
import { fileErrorReason } from './json-file.ts';
import { appendSpend, readSpendLedger } from './ledger.ts';
import { appendRecord, isRunStop, latestRecords, readRecordsFile } from './records.ts';
import { planBlocks, unitKey, type TrialUnit } from './schedule.ts';
import {
  citationMatches,
  errorCodeOf,
  outcomeOf,
  STRICT_SCORING,
  type ScoringOptions,
} from './scoring.ts';

/**
 * Names of the files a run writes inside its output folder. `spend` is the ledger of what every
 * response cost, appended as soon as each response is settled.
 */
export const RUN_FILES = {
  config: 'run.json',
  records: 'records.jsonl',
  spend: 'spend.jsonl',
  transcripts: 'transcripts',
} as const;

// A submitted answer with every string passed through `redactText`, for the record file.
function redactedAnswer(answer: SubmitAnswer, secrets: readonly string[]): SubmitAnswer {
  return {
    ...answer,
    value: redactText(answer.value, secrets),
    ...(answer.unit === undefined ? {} : { unit: redactText(answer.unit, secrets) }),
    citations: answer.citations.map((citation) => redactText(citation, secrets)),
  };
}

/**
 * Everything a run needs. `modelFor` returns the client for one unit: a fresh scripted model per
 * unit in a dry run, one shared real client otherwise. `secrets` are strings to remove from every
 * transcript and every recorded submission, in addition to anything shaped like a credential.
 */
export interface RunDeps {
  readonly config: RunConfig;
  readonly tasks: readonly Task[];
  readonly arms: Readonly<Partial<Record<ArmName, ArmDefinition>>>;
  readonly modelFor: (unit: TrialUnit) => ModelClient;
  readonly prices: PriceBook;
  readonly clock: MonotonicClock;
  readonly outDir: string;
  readonly concurrency: number;
  readonly scoring?: ScoringOptions;
  readonly secrets?: readonly string[];
}

/**
 * What a run did. `skipped` units already had a record from an earlier run in the same folder;
 * `completed` counts the records this run wrote; `stopped` says why the run ended early, if it
 * did; `spentMicroUsd` includes what earlier runs in the same folder spent.
 */
export interface RunSummary {
  readonly planned: number;
  readonly skipped: number;
  readonly completed: number;
  readonly stopped: 'budget_cap' | 'spend_limit' | null;
  readonly spentMicroUsd: number;
}

const positive = z.int().min(1);

/** The shape of a run folder's `run.json`: the `RunConfig` the run was started with. */
export const runConfigSchema = z.strictObject({
  model: z.string().min(1),
  arms: z.array(z.enum(ARM_NAMES as readonly [ArmName, ...ArmName[]])),
  trials: positive,
  seed: z.string(),
  taskFile: z.string(),
  taskFileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  snapshot: z.string().min(1),
  maxTokensPerRequest: positive,
  limits: z.strictObject({ requests: positive, wallMs: positive, inputTokens: positive }),
  capMicroUsd: z.int().min(0),
  dryRun: z.boolean(),
});

function badRun(message: string): HabitatError {
  return { code: ErrorCode.E_BAD_INPUT, message };
}

// Every attempt at a unit keeps its own transcript, `<task>.<arm>.<trial>.<attempt>.jsonl` with
// attempts counted from 1. Task ids and arm names hold no dot, so names never collide.
function transcriptPath(outDir: string, unit: TrialUnit): string {
  const base = join(
    outDir,
    RUN_FILES.transcripts,
    `${unit.task}.${unit.arm}.${String(unit.trial)}`,
  );
  let attempt = 1;
  while (existsSync(`${base}.${String(attempt)}.jsonl`)) {
    attempt += 1;
  }
  return `${base}.${String(attempt)}.jsonl`;
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortedKeys);
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([key, item]) => [key, sortedKeys(item)]));
  }
  return value;
}

// Everything that fixes what a run measures, independent of key order. The cap is left out: a run
// stopped at its cap may be resumed with a larger one.
function identity(config: z.output<typeof runConfigSchema> | RunConfig): string {
  return JSON.stringify(sortedKeys({ ...config, capMicroUsd: null }));
}

function checkRunFolder(deps: RunDeps): Result<null, HabitatError> {
  const path = join(deps.outDir, RUN_FILES.config);
  if (existsSync(path)) {
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      return err(
        badRun(`${path} is not valid JSON; pass --out a new folder or one this run wrote.`),
      );
    }
    const saved = runConfigSchema.safeParse(json);
    if (!saved.success) {
      return err(
        badRun(
          `${path} is not a run configuration; pass --out a new folder or one this run wrote.`,
        ),
      );
    }
    if (identity(saved.data) !== identity(deps.config)) {
      return err(badRun(`${deps.outDir} holds a run with a different configuration`));
    }
  }
  try {
    mkdirSync(join(deps.outDir, RUN_FILES.transcripts), { recursive: true });
    writeFileSync(path, `${JSON.stringify(deps.config, null, 2)}\n`);
  } catch (error) {
    return err(
      badRun(
        `cannot write the run folder ${deps.outDir} (${fileErrorReason(error)}); pass --out a folder you can write.`,
      ),
    );
  }
  return ok(null);
}

/**
 * Runs every task in every configured arm `trials` times, in the seeded block order, at most
 * `concurrency` trials at a time. What each response cost is appended to the spend ledger as soon
 * as it is settled. Each finished trial's transcript is written (to a temporary name, then
 * renamed) before its record is appended, so the record is the commit point.
 *
 * Run again with the same folder and configuration (the cap may change), it skips units that
 * already have a record, and the budget guard starts from the larger of the ledger total and the
 * records total, so money spent by a trial killed before its record was written still counts
 * against the cap. `run.json` then holds the current cap.
 *
 * When the budget guard refuses a request, or the provider reports its spending limit, no new
 * trial starts; trials in flight finish. The trial that was stopped gets a transcript and a record
 * with `E_BUDGET_CAP` or `E_SPEND_LIMIT` (`RUN_STOP_CODES`), which the report does not score
 * and a resumed run replaces. Every attempt keeps its own transcript. With `concurrency` above 1,
 * reservations held by trials in flight count against the cap, so a trial can be refused, and the
 * run stop as `budget_cap`, while some budget is still unspent; that trial runs again on resume.
 *
 * Fails before any request when the configuration, tasks, arms or prices do not fit together, the
 * folder holds another run, or its `run.json` or spend ledger is malformed.
 */
export async function runBench(deps: RunDeps): Promise<Result<RunSummary, HabitatError>> {
  const { config } = deps;
  if (!Number.isSafeInteger(deps.concurrency) || deps.concurrency < 1) {
    return err(badRun('concurrency must be a positive integer'));
  }
  for (const arm of config.arms) {
    if (deps.arms[arm] === undefined) {
      return err(badRun(`no definition for arm ${arm}`));
    }
  }
  const tasks = new Map(deps.tasks.map((task) => [task.id, task]));
  if (tasks.size !== deps.tasks.length) {
    return err(badRun('task ids are not distinct'));
  }
  const prices = pricesFor(deps.prices, config.model);
  if (!prices.ok) {
    return prices;
  }
  const folder = checkRunFolder(deps);
  if (!folder.ok) {
    return folder;
  }

  const recordsPath = join(deps.outDir, RUN_FILES.records);
  const spendPath = join(deps.outDir, RUN_FILES.spend);
  const ledger = readSpendLedger(spendPath);
  if (!ledger.ok) {
    return ledger;
  }
  const existing = readRecordsFile(recordsPath);
  const done = new Set(
    latestRecords(existing)
      .filter((record) => !isRunStop(record))
      .map(unitKey),
  );
  const recorded = existing.reduce((sum, record) => sum + record.costMicroUsd, 0);
  const budget = new BudgetGuard(config.capMicroUsd, Math.max(ledger.value, recorded));
  const plan = planBlocks([...tasks.keys()], config.arms, config.trials, config.seed).flat();
  // Every planned unit names a known task and a configured arm, both checked above.
  const queue = plan.flatMap((unit) => {
    const task = tasks.get(unit.task);
    const arm = deps.arms[unit.arm];
    return task === undefined || arm === undefined || done.has(unitKey(unit))
      ? []
      : [{ unit, task, arm }];
  });

  let next = 0;
  let completed = 0;
  let stopped: RunSummary['stopped'] = null;

  const runUnit = async (unit: TrialUnit, task: Task, arm: ArmDefinition): Promise<void> => {
    const model = deps.modelFor(unit);
    const transcript = new MemoryTranscript();
    const result = await runTrial({
      task: task.id,
      question: task.question,
      trial: unit.trial,
      arm,
      model,
      limits: config.limits,
      maxTokensPerRequest: config.maxTokensPerRequest,
      prices: prices.value,
      webSearchPerThousandMicroUsd: deps.prices.webSearchPerThousandMicroUsd,
      budget,
      clock: deps.clock,
      transcript,
      onSpend: (microUsd) => {
        appendSpend(spendPath, { unit: unitKey(unit), microUsd });
      },
    });
    const { end } = result;
    const outcome = outcomeOf(task, end, deps.scoring ?? STRICT_SCORING);
    transcript.write({ kind: 'end', atMs: result.timing.totalMs, outcome });
    const target = transcriptPath(deps.outDir, unit);
    writeFileSync(`${target}.tmp`, serializeTranscript(transcript.events, deps.secrets ?? []));
    renameSync(`${target}.tmp`, target);
    if (end.kind === 'error' && end.stopRun) {
      stopped ??= end.code === ErrorCode.E_BUDGET_CAP ? 'budget_cap' : 'spend_limit';
    }
    const submission = end.kind === 'submitted' ? end.answer : null;
    const record: TrialRecord = {
      task: task.id,
      arm: unit.arm,
      trial: unit.trial,
      model: model.model,
      outcome,
      // Scored as submitted, stored with the run's secrets removed, as transcripts are.
      submission: submission === null ? null : redactedAnswer(submission, deps.secrets ?? []),
      citationMatch: citationMatches(task, submission),
      usage: result.usage,
      costMicroUsd: result.costMicroUsd,
      requests: result.requests,
      toolCalls: result.toolCalls,
      timing: result.timing,
      errorCode: errorCodeOf(end),
    };
    appendRecord(recordsPath, record);
    completed += 1;
  };

  const worker = async (): Promise<void> => {
    while (stopped === null && next < queue.length) {
      const item = queue[next];
      next += 1;
      if (item !== undefined) {
        await runUnit(item.unit, item.task, item.arm);
      }
    }
  };
  const workers = Math.min(deps.concurrency, queue.length);
  await Promise.all(Array.from({ length: workers }, worker));

  return ok({
    planned: plan.length,
    skipped: plan.length - queue.length,
    completed,
    stopped,
    spentMicroUsd: budget.spentMicroUsd,
  });
}
