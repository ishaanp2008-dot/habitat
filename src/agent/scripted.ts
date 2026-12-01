import type { UsageTotals } from '../contracts/bench.ts';
import type { SubmitAnswer } from '../contracts/tools.ts';
import { err, ok, type Result } from '../core/result.ts';
import {
  ZERO_USAGE,
  type ModelBlock,
  type ModelClient,
  type ModelFailure,
  type ModelRequest,
  type ModelTurn,
  type StopReason,
} from './model.ts';

/** One step of a script: the turn to return, or the failure to report, for one request. */
export type ScriptStep =
  | { readonly kind: 'turn'; readonly turn: ModelTurn }
  | { readonly kind: 'failure'; readonly failure: ModelFailure };

/** What a scripted model was asked, copied when the request was made. */
export interface RecordedRequest {
  readonly system: string;
  readonly messageKinds: readonly string[];
  readonly lastMessage: ModelRequest['messages'][number] | null;
  readonly toolNames: readonly string[];
  readonly maxTokens: number;
}

/**
 * A model that replays a fixed script, one step per request, and records every request. It makes
 * no network call and needs no key. A request past the end of the script fails with kind `api`,
 * so a short script ends a trial as an error instead of hanging.
 */
export class ScriptedModel implements ModelClient {
  readonly model: string;
  readonly #steps: readonly ScriptStep[];
  readonly #requests: RecordedRequest[] = [];

  constructor(steps: readonly ScriptStep[], model = 'scripted') {
    this.#steps = steps;
    this.model = model;
  }

  /** The requests made so far, in order. */
  get requests(): readonly RecordedRequest[] {
    return this.#requests;
  }

  turn(request: ModelRequest): Promise<Result<ModelTurn, ModelFailure>> {
    const index = this.#requests.length;
    this.#requests.push({
      system: request.system,
      messageKinds: request.messages.map((message) => message.kind),
      lastMessage: request.messages.at(-1) ?? null,
      toolNames: request.tools.map((tool) => tool.name),
      maxTokens: request.maxTokens,
    });
    const step = this.#steps[index];
    if (step === undefined) {
      return Promise.resolve(
        err({ kind: 'api', message: `the script has no step ${String(index + 1)}` }),
      );
    }
    return Promise.resolve(step.kind === 'turn' ? ok(step.turn) : err(step.failure));
  }
}

/** Fixed usage for scripted turns, so dry runs exercise the cost path with known numbers. */
export const SCRIPTED_USAGE: UsageTotals = { ...ZERO_USAGE, inputTokens: 1000, outputTokens: 100 };

/** A scripted turn with the given blocks and stop reason. */
export function scriptedTurn(
  content: readonly ModelBlock[],
  stopReason: StopReason,
  usage: UsageTotals = SCRIPTED_USAGE,
): ScriptStep {
  return { kind: 'turn', turn: { content, stopReason, usage, replay: null } };
}

/** A scripted turn that ends with text only. */
export function scriptedText(text: string, stopReason: StopReason = 'end_turn'): ScriptStep {
  return scriptedTurn([{ type: 'text', text }], stopReason);
}

/** A scripted turn that calls one client tool. */
export function scriptedToolCall(id: string, name: string, input: unknown): ScriptStep {
  return scriptedTurn([{ type: 'tool_use', id, name, input }], 'tool_use');
}

/** A scripted turn that calls `submit_answer` with `answer`. */
export function scriptedSubmit(id: string, answer: SubmitAnswer): ScriptStep {
  return scriptedToolCall(id, 'submit_answer', answer);
}

/** A scripted failed request. */
export function scriptedFailure(failure: ModelFailure): ScriptStep {
  return { kind: 'failure', failure };
}
