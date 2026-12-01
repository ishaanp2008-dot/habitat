import type { UsageTotals } from '../contracts/bench.ts';
import type { Result } from '../core/result.ts';

/**
 * Why a model turn stopped, as the Messages API reports it. `pause_turn` asks the caller to send
 * the paused turn back unchanged; `model_context_window_exceeded` means the conversation no longer
 * fits the model's window.
 */
export type StopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'stop_sequence'
  | 'tool_use'
  | 'pause_turn'
  | 'refusal'
  | 'model_context_window_exceeded';

/** Every stop reason, for validating what a client reports. */
export const STOP_REASONS: readonly StopReason[] = [
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
  'model_context_window_exceeded',
];

/**
 * One block of a model turn, reduced to what the harness reads. `tool_use` is a call the harness
 * must answer; `server_tool_use` and `server_tool_result` ran on the provider's side and are only
 * counted and logged. A `server_tool_use` keeps its input (the search query or the fetched URL); a
 * `server_tool_result` names the tool that produced it, and `errorCode` is set when that tool
 * reported an error.
 */
export type ModelBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'tool_use';
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
    }
  | {
      readonly type: 'server_tool_use';
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
    }
  | {
      readonly type: 'server_tool_result';
      readonly toolUseId: string;
      readonly name: string;
      readonly errorCode: string | null;
    }
  | { readonly type: 'thinking' }
  | { readonly type: 'other'; readonly blockType: string };

/**
 * One response of the model. `usage` holds this response's counts only. `replay` is the response
 * content exactly as the client received it; the same client sends it back unchanged when the turn
 * is part of a later request, so signatures and encrypted results survive. A client that needs no
 * replay data sets it to null.
 */
export interface ModelTurn {
  readonly content: readonly ModelBlock[];
  readonly stopReason: StopReason;
  readonly usage: UsageTotals;
  readonly replay: unknown;
}

/** The answer to one `tool_use` block. `text` is all the model sees of it. */
export interface ToolResultMessage {
  readonly toolUseId: string;
  readonly isError: boolean;
  readonly text: string;
}

/**
 * A message of the conversation. A user turn is either text (the task, or the reminder) or the
 * results of every tool call of the previous assistant turn, in one message. `text`, when set,
 * follows the results in that same message: the reminder after a turn that called tools but ended
 * without a valid `submit_answer`.
 */
export type ModelMessage =
  | { readonly kind: 'user_text'; readonly text: string }
  | {
      readonly kind: 'tool_results';
      readonly results: readonly ToolResultMessage[];
      readonly text?: string;
    }
  | { readonly kind: 'assistant'; readonly turn: ModelTurn };

/** A JSON Schema object describing a tool's input. */
export type JsonSchemaObject = Readonly<Record<string, unknown>>;

/**
 * A tool offered to the model. A `client` tool is run by the harness; a `server` tool is run by
 * the provider, and `definition` is sent to the API exactly as given.
 */
export type ToolSpec =
  | {
      readonly kind: 'client';
      readonly name: string;
      readonly description: string;
      readonly inputSchema: JsonSchemaObject;
    }
  | {
      readonly kind: 'server';
      readonly name: string;
      readonly definition: Readonly<Record<string, unknown>>;
    };

/** Everything one model request carries. The same system prompt goes with every request of a trial. */
export interface ModelRequest {
  readonly system: string;
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ToolSpec[];
  readonly maxTokens: number;
}

/**
 * A model call that did not produce a turn. `spend_limit` means the provider refused because the
 * account's spending limit was reached, which no retry can fix and which ends the run; `api` is
 * any other failure after the client's retries. `message` never contains a credential.
 */
export interface ModelFailure {
  readonly kind: 'api' | 'spend_limit';
  readonly message: string;
}

/**
 * One model, one turn at a time. Implementations never throw for an expected failure (a refused
 * or failed request); they return it as a `ModelFailure`.
 */
export interface ModelClient {
  /** The model id requests are sent to, recorded with every trial. */
  readonly model: string;
  /** Sends one request and resolves with the complete response. */
  turn(request: ModelRequest): Promise<Result<ModelTurn, ModelFailure>>;
}

/**
 * A monotonic clock in milliseconds. Only differences between readings mean anything; the value
 * never decreases. The harness times trials with it and never reads wall-clock time.
 */
export interface MonotonicClock {
  nowMs(): number;
}

/** Usage with every count at zero. */
export const ZERO_USAGE: UsageTotals = {
  inputTokens: 0,
  outputTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  cacheReadTokens: 0,
  webSearchRequests: 0,
  webFetchRequests: 0,
};

/** The field-by-field sum of two usage blocks. */
export function addUsage(a: UsageTotals, b: UsageTotals): UsageTotals {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheWrite5mTokens: a.cacheWrite5mTokens + b.cacheWrite5mTokens,
    cacheWrite1hTokens: a.cacheWrite1hTokens + b.cacheWrite1hTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    webSearchRequests: a.webSearchRequests + b.webSearchRequests,
    webFetchRequests: a.webFetchRequests + b.webFetchRequests,
  };
}

/** Every input token a request was billed for: uncached input, both cache writes and cache reads. */
export function promptTokens(usage: UsageTotals): number {
  return (
    usage.inputTokens + usage.cacheWrite5mTokens + usage.cacheWrite1hTokens + usage.cacheReadTokens
  );
}
