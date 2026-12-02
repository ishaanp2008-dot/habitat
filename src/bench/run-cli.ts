import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ok } from '../core/result.ts';
import {
  createAnthropicModel,
  PROTOCOL_MAX_RETRIES,
  PROTOCOL_TIMEOUT_MS,
} from '../agent/anthropic.ts';
import { loadPriceBook, pricesFor } from '../agent/cost.ts';
import { McpToolProvider } from '../agent/mcp-provider.ts';
import type { MonotonicClock } from '../agent/model.ts';
import {
  EXIT_OK,
  parseFlags,
  reportError,
  reportUsage,
  resolvePath,
  type CliIo,
} from '../cli/command.ts';
import { benchRun, DRY_RUN_CAP_MICRO_USD, estimatePlan, type BenchPlan } from './bench-run.ts';
import { armsFlag, badInput, budgetMicroUsd, fetchTokensFlag, intFlag } from './cli-flags.ts';
import { renderEstimate } from './estimate.ts';
import { formatMicroUsd } from './format.ts';
import { percentile } from './measure/common.ts';
import { mcpServerCommand } from './processes.ts';
import { openBenchSnapshot } from './snapshot-open.ts';
import { parseTaskFile } from './tasks/task-set.ts';

/** The price table committed with the repository. */
export const DEFAULT_PRICES = fileURLToPath(new URL('../../bench/prices.json', import.meta.url));

/** The model a run uses when `--model` is not given (the protocol's headline model). */
export const DEFAULT_MODEL = 'claude-sonnet-5-5';

/** Builds the model client of a live run: `createAnthropicModel`, or a test's stand-in. */
export type LiveModelFactory = typeof createAnthropicModel;

/** The help text of `habitat bench run`. */
export const RUN_USAGE = `Usage: habitat bench run --tasks <file> --snapshot <file> (--dry | --estimate | --budget <usd>) [options]

Runs every task in every arm, trials times, and writes run.json, records.jsonl, spend.jsonl and
transcripts into --out. The habitat arm calls a real habitat mcp server on --snapshot over stdio.

  --dry       A scripted model: no network, no key. In the habitat arm it calls habitat_search
              with the question through the real MCP server, then submits not_found; elsewhere it
              submits not_found at once. Token counts are the pinned estimator's.
  --estimate  Prints the expected spend from the price table and the token counts of a dry run of
              the same tasks (an estimate, labelled as one), then exits. Writes nothing.
  Without either, a live run: it needs --budget and ANTHROPIC_API_KEY, prints the estimate and
  the cap first, and the budget guard refuses any request the cap could not cover.

Options:
  --tasks <file>                 A task file written by habitat bench tasks.
  --snapshot <file>              The snapshot the tasks were generated from.
  --out <dir>                    The run folder (required except with --estimate). A folder
                                 holding the same run is resumed.
  --arms <list>                  Comma-separated, from habitat,browse,closed (default all).
  --trials <n>                   Trials per task and arm (default 3).
  --model <id>                   A model in the price table (default ${DEFAULT_MODEL}).
  --budget <usd>                 Hard spending cap in US dollars; required for a live run.
  --seed <text>                  Seed of the run order (default the task file's seed).
  --prices <file>                Price table (default bench/prices.json).
  --fetch-tokens <n>             Browse arm web_fetch max_content_tokens: 20000, 50000 or 100000
                                 (default 50000).
  --search-result-tokens <n>     The largest web search result the budget guard assumes, in
                                 tokens; required for a live run with the browse arm.
  --concurrency <n>              Trials at a time (default 1).
  -h, --help                     Show this message.
`;

const options = {
  tasks: { type: 'string' },
  snapshot: { type: 'string' },
  out: { type: 'string' },
  arms: { type: 'string' },
  trials: { type: 'string' },
  model: { type: 'string' },
  budget: { type: 'string' },
  seed: { type: 'string' },
  prices: { type: 'string' },
  'fetch-tokens': { type: 'string' },
  'search-result-tokens': { type: 'string' },
  concurrency: { type: 'string' },
  dry: { type: 'boolean' },
  estimate: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

function ms(value: number): string {
  return value.toFixed(1);
}

/**
 * `habitat bench run`, timed on `clock`. A live run checks, in order and before anything is
 * spent: `--budget`, `--search-result-tokens` when the browse arm runs, the task file, the
 * snapshot (the one the tasks came from), the price table and model, and the key; then it prints
 * the estimate and the cap. The key is never printed and is removed from every transcript.
 * `makeModel` builds the live client from the options and `io.env`; a test passes one whose
 * requests never leave the process.
 */
export async function runCommand(
  argv: readonly string[],
  io: CliIo,
  clock: MonotonicClock,
  makeModel: LiveModelFactory = createAnthropicModel,
): Promise<number> {
  const parsed = parseFlags({ args: [...argv], options, allowPositionals: false });
  const usageError = (message: string): number => reportUsage(io, 'bench run', message);
  if (!parsed.ok) {
    return usageError(parsed.error);
  }
  const v = parsed.value.values;
  if (v.help === true) {
    io.stdout(RUN_USAGE);
    return EXIT_OK;
  }
  if (v.tasks === undefined || v.snapshot === undefined) {
    return usageError('--tasks and --snapshot are required');
  }
  if (v.dry === true && v.estimate === true) {
    return usageError('give --dry or --estimate, not both');
  }
  if (v.out === undefined && v.estimate !== true) {
    return usageError('--out is required');
  }
  const live = v.dry !== true && v.estimate !== true;
  const arms = armsFlag(v.arms);
  const trials = intFlag(v.trials, 'trials', 3);
  const concurrency = intFlag(v.concurrency, 'concurrency', 1);
  const fetch = fetchTokensFlag(v['fetch-tokens']);
  const search = intFlag(v['search-result-tokens'], 'search-result-tokens', 0);
  const budget = v.budget === undefined ? ok(null) : budgetMicroUsd(v.budget);
  for (const flag of [arms, trials, concurrency, fetch, search, budget]) {
    if (!flag.ok) {
      return usageError(flag.error);
    }
  }
  if (!arms.ok || !trials.ok || !concurrency.ok || !fetch.ok || !search.ok || !budget.ok) {
    return usageError('invalid options');
  }
  if (live && budget.value === null) {
    return usageError(
      'a live run needs --budget <usd>, a hard spending cap; or pass --dry or --estimate',
    );
  }
  if (live && arms.value.includes('browse') && search.value === 0) {
    return usageError('a live run with the browse arm needs --search-result-tokens <n>');
  }

  const taskPath = resolvePath(io, v.tasks);
  if (!existsSync(taskPath)) {
    return reportError(
      io,
      badInput(`${taskPath} does not exist; write one with habitat bench tasks`),
    );
  }
  const taskBytes = readFileSync(taskPath);
  const taskFile = parseTaskFile(taskBytes.toString('utf8'), taskPath);
  if (!taskFile.ok) {
    return reportError(io, taskFile.error);
  }
  const snapshotPath = resolvePath(io, v.snapshot);
  const snapshot = openBenchSnapshot(snapshotPath);
  if (!snapshot.ok) {
    return reportError(io, snapshot.error);
  }
  const snapshotId = snapshot.value.reader.snapshot().id;
  snapshot.value.close();
  const set = taskFile.value.set;
  if (set !== null && set.snapshot !== snapshotId) {
    return reportError(
      io,
      badInput(
        `the tasks were generated from snapshot ${set.snapshot.slice(0, 12)}, not ` +
          `${snapshotId.slice(0, 12)}; pass the snapshot they came from`,
      ),
    );
  }
  const prices = loadPriceBook(resolvePath(io, v.prices ?? DEFAULT_PRICES));
  if (!prices.ok) {
    return reportError(io, prices.error);
  }
  const model = v.model ?? DEFAULT_MODEL;
  const priced = pricesFor(prices.value, model);
  if (!priced.ok) {
    return reportError(io, priced.error);
  }
  const liveModel = live
    ? makeModel(
        {
          model,
          effort: 'medium',
          maxRetries: PROTOCOL_MAX_RETRIES,
          timeoutMs: PROTOCOL_TIMEOUT_MS,
        },
        io.env,
      )
    : ok(null);
  if (!liveModel.ok) {
    return reportError(io, liveModel.error);
  }
  const plan: BenchPlan = {
    tasks: taskFile.value.tasks,
    taskFile: v.tasks,
    taskFileSha256: createHash('sha256')
      .update(taskBytes)
      .digest('hex') as BenchPlan['taskFileSha256'],
    snapshot: snapshotId,
    arms: arms.value,
    trials: trials.value,
    model,
    seed: v.seed ?? set?.seed ?? 'bench',
    capMicroUsd: budget.value ?? DRY_RUN_CAP_MICRO_USD,
    dryRun: !live,
    prices: prices.value,
    // A dry run never runs a server tool; without the flag its guard assumes the fetch cap.
    browse: {
      maxContentTokens: fetch.value,
      searchResultTokens: search.value === 0 ? fetch.value : search.value,
    },
    concurrency: concurrency.value,
  };
  const deps = {
    clock,
    connectHabitat: () => McpToolProvider.connect(mcpServerCommand(io, snapshotPath), clock),
  };

  if (v.estimate === true || live) {
    const scratch = mkdtempSync(join(tmpdir(), 'hab-estimate-'));
    try {
      const estimate = await estimatePlan(plan, deps, scratch);
      if (!estimate.ok) {
        return reportError(io, estimate.error);
      }
      io.stdout(renderEstimate(estimate.value, budget.value));
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    if (v.estimate === true) {
      return EXIT_OK;
    }
    io.stdout('\n');
  }

  const outDir = resolvePath(io, v.out ?? '.');
  const key = io.env.ANTHROPIC_API_KEY;
  const ran = await benchRun(
    plan,
    { ...deps, liveModel: liveModel.value, secrets: live && key !== undefined ? [key] : [] },
    outDir,
  );
  if (!ran.ok) {
    return reportError(io, ran.error);
  }
  const { summary, toolTimings } = ran.value;
  const spent = formatMicroUsd(BigInt(summary.spentMicroUsd), 4);
  const times = toolTimings.map((timing) => timing.ms);
  const lines = [
    `${live ? 'live' : 'dry'} run of ${String(plan.tasks.length)} tasks x ${String(plan.arms.length)} ` +
      `arms x ${String(plan.trials)} trials: ${String(summary.planned)} planned, ` +
      `${String(summary.skipped)} already recorded, ${String(summary.completed)} recorded now` +
      (summary.stopped === null ? '' : `, stopped early (${summary.stopped})`),
    live
      ? `spent ${spent} (every run in this folder)`
      : `nothing spent; the dry requests would cost ${spent} at ${model} prices (an estimate ` +
        'from the pinned token estimator)',
  ];
  if (times.length > 0) {
    lines.push(
      `habitat tool calls through MCP: ${String(times.length)}, median ` +
        `${ms(percentile(times, 0.5))} ms, p95 ${ms(percentile(times, 0.95))} ms`,
    );
  }
  lines.push(`wrote ${outDir}`, `report: habitat bench report --run ${outDir}`);
  io.stdout(`${lines.join('\n')}\n`);
  return EXIT_OK;
}
