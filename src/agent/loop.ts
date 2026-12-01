import type { TaskLimits, TrialTiming, UsageTotals } from '../contracts/bench.ts';
import type { ErrorCode } from '../contracts/errors.ts';
import { submitAnswerInput, SUBMIT_ANSWER, type SubmitAnswer } from '../contracts/tools.ts';
import { estimateTokens } from '../core/tokens.ts';
import {
  SUBMIT_ANSWER_TOOL,
  SYSTEM_PROMPT,
  type ArmDefinition,
  type ToolCallResult,
} from './arms.ts';
import {
  picoToMicroUsd,
  responseCostPico,
  worstCaseMicroUsd,
  type BudgetGuard,
  type TieredModelPrices,
} from './cost.ts';
import {
  addUsage,
  promptTokens,
  ZERO_USAGE,
  type ModelClient,
  type ModelMessage,
  type ModelTurn,
  type MonotonicClock,
  type ToolResultMessage,
} from './model.ts';
import { redactText, type TranscriptSink } from './transcript.ts';

/**
 * The one message sent when a turn ends without `submit_answer`, identical in every arm. A second
 * turn that ends without it ends the trial as `no_submission`.
 */
export const REMINDER =
  'You have not called submit_answer. Call it now with your final answer, or with kind ' +
  'not_found and a short reason if you cannot answer.';

// The local token estimate is not the model's tokenizer, so the budget guard doubles it and adds
// room for the hidden tool prompt the API inserts.
const estimateFactor = 2;
const promptOverheadTokens = 1000;

/** The per-task limit a trial ran into. */
export type LimitCode = 'limit_requests' | 'limit_wall' | 'limit_tokens';

/**
 * How a trial ended before scoring. `error` with `stopRun` set means no further request of the run
 * should be made: the budget guard refused one (`E_BUDGET_CAP`), or the provider refused one at
 * the account's spending limit (`E_SPEND_LIMIT`).
 */
export type LoopEnd =
  | { readonly kind: 'submitted'; readonly answer: SubmitAnswer }
  | { readonly kind: 'no_submission' }
  | { readonly kind: 'limit'; readonly code: LimitCode }
  | {
      readonly kind: 'error';
      readonly code: Extract<ErrorCode, 'E_MODEL' | 'E_BUDGET_CAP' | 'E_SPEND_LIMIT'>;
      readonly message: string;
      readonly stopRun: boolean;
    };

/** Everything measured in one trial. Usage and cost cover every response received. */
export interface LoopResult {
  readonly end: LoopEnd;
  readonly usage: UsageTotals;
  readonly costMicroUsd: number;
  readonly requests: number;
  readonly toolCalls: readonly (readonly [string, number])[];
  readonly timing: TrialTiming;
}

/**
 * What one trial needs. The same limits, prices and guard go to every arm of a run. `onSpend`,
 * when set, receives the cost of each response in micro-dollars as soon as the guard has settled
 * it, so a caller can keep a durable record of money spent by a trial that never finishes.
 */
export interface TrialContext {
  readonly task: string;
  readonly question: string;
  readonly trial: number;
  readonly arm: ArmDefinition;
  readonly model: ModelClient;
  readonly limits: TaskLimits;
  readonly maxTokensPerRequest: number;
  readonly prices: TieredModelPrices;
  readonly webSearchPerThousandMicroUsd: number;
  readonly budget: BudgetGuard;
  readonly clock: MonotonicClock;
  readonly transcript: TranscriptSink;
  readonly onSpend?: (microUsd: number) => void;
}

/**
 * Runs one task in one arm: sends the task with the arm's tools and `submit_answer`, answers tool
 * calls, and stops at the first valid `submit_answer` in any turn, at a second turn without it,
 * at a limit, at a refusal or failed request, or when the budget guard refuses the next request.
 * Limits are checked before every request; the wall-clock limit is also checked after every
 * response and every tool call, so an answer that arrives after it ends the trial as
 * `limit_wall`. Tool failures, unknown tools and invalid `submit_answer` input are returned to the
 * model as error results; a turn that called tools but ended without a valid `submit_answer` gets
 * their results and the reminder in one message. Server tool calls and their error codes are
 * written to the transcript. The transcript receives every event except `end`, which the caller
 * writes once the trial is scored.
 */
export async function runTrial(ctx: TrialContext): Promise<LoopResult> {
  const start = ctx.clock.nowMs();
  const at = (): number => ctx.clock.nowMs() - start;
  ctx.transcript.write({
    kind: 'start',
    atMs: 0,
    task: ctx.task,
    arm: ctx.arm.name,
    trial: ctx.trial,
  });

  const tools = [...ctx.arm.tools, SUBMIT_ANSWER_TOOL];
  const clientTools = new Set(
    ctx.arm.tools.filter((tool) => tool.kind === 'client').map((tool) => tool.name),
  );
  const messages: ModelMessage[] = [{ kind: 'user_text', text: ctx.question }];
  const counts = new Map<string, number>();
  const count = (name: string): void => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };

  let usage = ZERO_USAGE;
  let pico = 0n;
  let requests = 0;
  let modelMs = 0;
  let toolMs = 0;
  let reminded = false;
  let lastPrompt = 0;
  let lastOutput = 0;
  let addedText = SYSTEM_PROMPT + ctx.question + JSON.stringify(tools);

  const finish = (end: LoopEnd): LoopResult => ({
    end,
    usage,
    costMicroUsd: picoToMicroUsd(pico),
    requests,
    toolCalls: [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    timing: { totalMs: at(), modelMs, toolMs },
  });
  const pastWall = (): boolean => at() >= ctx.limits.wallMs;

  for (;;) {
    const limit = limitReached(ctx.limits, requests, at(), usage);
    if (limit !== null) {
      return finish({ kind: 'limit', code: limit });
    }
    const bound = lastPrompt + lastOutput + estimateTokens(addedText) * estimateFactor;
    const reserved = ctx.budget.reserve(
      worstCaseMicroUsd(
        {
          promptTokens: bound + promptOverheadTokens,
          maxOutputTokens: ctx.maxTokensPerRequest,
          bounds: ctx.arm.serverBounds,
        },
        ctx.prices,
        ctx.webSearchPerThousandMicroUsd,
      ),
    );
    if (!reserved.ok) {
      return finish({
        kind: 'error',
        code: 'E_BUDGET_CAP',
        message: reserved.error.message,
        stopRun: true,
      });
    }

    requests += 1;
    ctx.transcript.write({ kind: 'request', atMs: at(), turn: requests });
    const sent = ctx.clock.nowMs();
    const result = await ctx.model.turn({
      system: SYSTEM_PROMPT,
      messages: [...messages],
      tools,
      maxTokens: ctx.maxTokensPerRequest,
    });
    modelMs += ctx.clock.nowMs() - sent;
    if (!result.ok) {
      // A request that failed after retries returns no usage and is not billed.
      ctx.budget.settle(reserved.value, 0);
      const spendLimit = result.error.kind === 'spend_limit';
      return finish({
        kind: 'error',
        code: spendLimit ? 'E_SPEND_LIMIT' : 'E_MODEL',
        message: result.error.message,
        stopRun: spendLimit,
      });
    }

    const turn = result.value;
    const cost = responseCostPico(turn.usage, ctx.prices, ctx.webSearchPerThousandMicroUsd);
    const costMicroUsd = picoToMicroUsd(cost);
    pico += cost;
    ctx.budget.settle(reserved.value, costMicroUsd);
    ctx.onSpend?.(costMicroUsd);
    usage = addUsage(usage, turn.usage);
    lastPrompt = promptTokens(turn.usage);
    lastOutput = turn.usage.outputTokens;
    ctx.transcript.write({
      kind: 'response',
      atMs: at(),
      turn: requests,
      stopReason: turn.stopReason,
      usage: turn.usage,
      text: textOf(turn),
    });
    logServerTools(ctx.transcript, turn, requests, at, count);
    messages.push({ kind: 'assistant', turn });
    if (pastWall()) {
      return finish({ kind: 'limit', code: 'limit_wall' });
    }

    const calls = turn.content.filter((block) => block.type === 'tool_use');
    const stop = turn.stopReason;
    if (stop === 'refusal') {
      return finish({
        kind: 'error',
        code: 'E_MODEL',
        message: 'the model refused',
        stopRun: false,
      });
    }
    if (stop === 'model_context_window_exceeded') {
      return finish({ kind: 'limit', code: 'limit_tokens' });
    }
    if (stop === 'pause_turn') {
      // The paused turn goes back unchanged with no new user message.
      addedText = '';
      continue;
    }
    const results: ToolResultMessage[] = [];
    for (const call of calls) {
      ctx.transcript.write({
        kind: 'tool_call',
        atMs: at(),
        turn: requests,
        name: call.name,
        input: call.input,
      });
      count(call.name);
      let answer: ToolCallResult;
      if (call.name === SUBMIT_ANSWER.name) {
        const parsed = submitAnswerInput.safeParse(call.input);
        if (parsed.success) {
          ctx.transcript.write({ kind: 'submit', atMs: at(), answer: parsed.data });
          return finish({ kind: 'submitted', answer: parsed.data });
        }
        answer = { isError: true, text: `E_BAD_INPUT: ${parsed.error.issues[0]?.message ?? ''}` };
      } else {
        const began = ctx.clock.nowMs();
        answer = await callTool(ctx.arm, clientTools, call.name, call.input);
        toolMs += ctx.clock.nowMs() - began;
      }
      ctx.transcript.write({
        kind: 'tool_result',
        atMs: at(),
        turn: requests,
        name: call.name,
        isError: answer.isError,
        text: answer.text,
      });
      results.push({ toolUseId: call.id, isError: answer.isError, text: answer.text });
      if (pastWall()) {
        return finish({ kind: 'limit', code: 'limit_wall' });
      }
    }
    const resultText = results.map((entry) => entry.text).join('');
    if (results.length > 0 && (stop === 'tool_use' || stop === 'max_tokens')) {
      messages.push({ kind: 'tool_results', results });
      addedText = resultText;
      continue;
    }
    if (reminded) {
      return finish({ kind: 'no_submission' });
    }
    reminded = true;
    ctx.transcript.write({ kind: 'reminder', atMs: at(), turn: requests });
    // Every tool call must be answered before anything else, so the reminder follows any results.
    messages.push(
      results.length > 0
        ? { kind: 'tool_results', results, text: REMINDER }
        : { kind: 'user_text', text: REMINDER },
    );
    addedText = resultText + REMINDER;
  }
}

// Server tools ran on the provider's side; their calls (query or URL) and outcomes are logged so a
// run can be audited afterwards.
function logServerTools(
  transcript: TranscriptSink,
  turn: ModelTurn,
  requests: number,
  at: () => number,
  count: (name: string) => void,
): void {
  for (const block of turn.content) {
    if (block.type === 'server_tool_use') {
      count(block.name);
      transcript.write({
        kind: 'tool_call',
        atMs: at(),
        turn: requests,
        name: block.name,
        input: block.input,
      });
    } else if (block.type === 'server_tool_result') {
      transcript.write({
        kind: 'tool_result',
        atMs: at(),
        turn: requests,
        name: block.name,
        isError: block.errorCode !== null,
        text: block.errorCode ?? '',
      });
    }
  }
}

function limitReached(
  limits: TaskLimits,
  requests: number,
  elapsedMs: number,
  usage: UsageTotals,
): LimitCode | null {
  if (requests >= limits.requests) {
    return 'limit_requests';
  }
  if (elapsedMs >= limits.wallMs) {
    return 'limit_wall';
  }
  if (promptTokens(usage) >= limits.inputTokens) {
    return 'limit_tokens';
  }
  return null;
}

async function callTool(
  arm: ArmDefinition,
  clientTools: ReadonlySet<string>,
  name: string,
  input: unknown,
): Promise<ToolCallResult> {
  if (arm.provider === null || !clientTools.has(name)) {
    return { isError: true, text: `E_BAD_INPUT: the ${arm.name} arm has no tool named ${name}` };
  }
  try {
    return await arm.provider.call(name, input);
  } catch (error) {
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown failure';
    return { isError: true, text: `tool call failed: ${redactText(reason)}` };
  }
}

function textOf(turn: ModelTurn): string {
  return turn.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n');
}
