import { z } from 'zod';
import type { ErrorCode } from './errors.ts';
import type { IsoDate, Sha256Hex, SnapshotId } from './ids.ts';
import { ANSWER_KINDS, type SubmitAnswer } from './tools.ts';

/** The tool sets compared. Nothing else differs between arms. */
export type ArmName = 'habitat' | 'browse' | 'closed';

/** Every arm, in the order arms rotate within a block. */
export const ARM_NAMES: readonly ArmName[] = ['habitat', 'browse', 'closed'];

/**
 * The string every task file carries so that its text can be found if it leaks into training data
 * or a search index.
 */
export const BENCH_CANARY = 'habitat-bench-canary 6b0f3c2e-94d1-4a57-8e2b-1f7c5a9d3e60';

/**
 * Task families of the development set. `lookup`: one value for one company, metric and fiscal
 * period. `comparison`: a difference or percent change across two periods or two companies.
 * `point_in_time`: a value as first reported or as reported by a stated date. `unanswerable`: a
 * question with no answer in the world that a script can verify (a fiscal period not yet ended).
 */
export const TASK_FAMILIES = ['lookup', 'comparison', 'point_in_time', 'unanswerable'] as const;

/** A task family. */
export type TaskFamily = (typeof TASK_FAMILIES)[number];

const decimalString = z.string().regex(/^(?:0|-?(?:0\.\d*[1-9]|[1-9]\d*(?:\.\d*[1-9])?))$/);
const isoDateString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * Gold for a task. A number is exact in `unit`; a date is `YYYY-MM-DD`; `evidence` names the
 * accessions or citations the gold was read from.
 */
const goldSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('number'),
    value: decimalString,
    unit: z.string().min(1),
    evidence: z.array(z.string().min(1)).min(1),
  }),
  z.strictObject({
    kind: z.literal('date'),
    value: isoDateString,
    evidence: z.array(z.string().min(1)).min(1),
  }),
  z.strictObject({
    kind: z.literal('text'),
    value: z.string().min(1),
    evidence: z.array(z.string().min(1)).min(1),
  }),
  z.strictObject({ kind: z.literal('not_found'), reason: z.string().min(1) }),
]);

/**
 * One benchmark task as stored in a task file. `answerKind` equals `gold.kind`; `tolerance` is
 * the largest absolute difference from gold, in gold's unit, scored as correct, and is set exactly
 * for number tasks. `canary` is `BENCH_CANARY`.
 */
export const taskSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    family: z.enum(TASK_FAMILIES),
    question: z.string().min(1),
    answerKind: z.enum(ANSWER_KINDS),
    tolerance: decimalString.nullable(),
    gold: goldSchema,
    canary: z.literal(BENCH_CANARY),
  })
  .refine((task) => task.answerKind === task.gold.kind, {
    message: 'answerKind must equal gold.kind',
  })
  .refine((task) => (task.tolerance !== null) === (task.answerKind === 'number'), {
    message: 'tolerance is set for number tasks and only for them',
  });

/** A validated task. */
export type Task = z.output<typeof taskSchema>;

/** The gold of a task. */
export type Gold = Task['gold'];

/**
 * How a trial ended. An answerable task ends `correct`, `wrong`, `abstained`, `no_submission`,
 * `limit_hit` or `error`; an unanswerable one ends `abstained` (its correct outcome), `answered`,
 * `no_submission`, `limit_hit` or `error`. A refusal or an API failure after retries is `error`;
 * running out of context or a per-task limit is `limit_hit`.
 */
export type Outcome =
  'correct' | 'wrong' | 'abstained' | 'answered' | 'no_submission' | 'limit_hit' | 'error';

/** The outcomes an answerable task can end in. */
export const ANSWERABLE_OUTCOMES: readonly Outcome[] = [
  'correct',
  'wrong',
  'abstained',
  'no_submission',
  'limit_hit',
  'error',
];

/** The outcomes an unanswerable task can end in. */
export const UNANSWERABLE_OUTCOMES: readonly Outcome[] = [
  'abstained',
  'answered',
  'no_submission',
  'limit_hit',
  'error',
];

/** Token and server-tool counts summed from every response's `usage` block, never estimated. */
export interface UsageTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheWrite5mTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly cacheReadTokens: number;
  readonly webSearchRequests: number;
  readonly webFetchRequests: number;
}

/** List prices of one model in micro-dollars per million tokens, so every cost is an exact integer. */
export interface ModelPrices {
  readonly model: string;
  readonly input: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
  readonly output: number;
}

/** `bench/prices.json`: per-model prices, the web search price per 1,000 requests, and where they came from. */
export interface PriceTable {
  readonly asOf: IsoDate;
  readonly source: string;
  readonly models: readonly ModelPrices[];
  readonly webSearchPerThousandMicroUsd: number;
}

/** Per-task limits, the same in every arm. A trial that reaches one ends `limit_hit`. */
export interface TaskLimits {
  readonly requests: number;
  readonly wallMs: number;
  readonly inputTokens: number;
}

/**
 * Everything that fixes a run. `dryRun` replays a scripted model with no network and no key.
 * `capMicroUsd` is the spending cap the budget guard enforces before every request.
 */
export interface RunConfig {
  readonly model: string;
  readonly arms: readonly ArmName[];
  readonly trials: number;
  readonly seed: string;
  readonly taskFile: string;
  readonly taskFileSha256: Sha256Hex;
  readonly snapshot: SnapshotId;
  readonly maxTokensPerRequest: number;
  readonly limits: TaskLimits;
  readonly capMicroUsd: number;
  readonly dryRun: boolean;
}

/** Elapsed time of a trial from the harness's monotonic clock, in milliseconds. */
export interface TrialTiming {
  readonly totalMs: number;
  readonly modelMs: number;
  readonly toolMs: number;
}

/** The per-task limits a trial can reach, as recorded when it ends `limit_hit`. */
export const TRIAL_LIMIT_CODES = ['limit_requests', 'limit_wall', 'limit_tokens'] as const;

/** What a trial record carries when it ends `error` or `limit_hit`. */
export type TrialErrorCode = ErrorCode | (typeof TRIAL_LIMIT_CODES)[number];

/** The result of one task in one arm in one trial: what scoring and statistics read. */
export interface TrialRecord {
  readonly task: string;
  readonly arm: ArmName;
  readonly trial: number;
  readonly model: string;
  readonly outcome: Outcome;
  readonly submission: SubmitAnswer | null;
  /** True when a submitted citation contains a gold accession, with or without dashes. */
  readonly citationMatch: boolean;
  readonly usage: UsageTotals;
  readonly costMicroUsd: number;
  readonly requests: number;
  readonly toolCalls: readonly (readonly [string, number])[];
  readonly timing: TrialTiming;
  /**
   * Set when `outcome` is `error` or `limit_hit`. `E_BUDGET_CAP` marks a request the run's own
   * spending cap kept from starting, `E_SPEND_LIMIT` a request the provider refused at the
   * account's spending limit, and `E_MODEL` a failure or refusal of the model.
   */
  readonly errorCode: TrialErrorCode | null;
}

/**
 * One line of a transcript (JSONL), in order. `atMs` is monotonic time since the trial started.
 * A transcript never holds a key or an authorization header.
 */
export type TranscriptEvent =
  | {
      readonly kind: 'start';
      readonly atMs: number;
      readonly task: string;
      readonly arm: ArmName;
      readonly trial: number;
    }
  | { readonly kind: 'request'; readonly atMs: number; readonly turn: number }
  | {
      readonly kind: 'response';
      readonly atMs: number;
      readonly turn: number;
      readonly stopReason: string;
      readonly usage: UsageTotals;
      readonly text: string;
    }
  | {
      readonly kind: 'tool_call';
      readonly atMs: number;
      readonly turn: number;
      readonly name: string;
      readonly input: unknown;
    }
  | {
      readonly kind: 'tool_result';
      readonly atMs: number;
      readonly turn: number;
      readonly name: string;
      readonly isError: boolean;
      readonly text: string;
    }
  | { readonly kind: 'reminder'; readonly atMs: number; readonly turn: number }
  | { readonly kind: 'submit'; readonly atMs: number; readonly answer: SubmitAnswer }
  | { readonly kind: 'end'; readonly atMs: number; readonly outcome: Outcome };
