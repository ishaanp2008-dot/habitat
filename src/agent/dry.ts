import type { ArmName, UsageTotals } from '../contracts/bench.ts';
import { MAX_QUERY_CHARS, type SubmitAnswer } from '../contracts/tools.ts';
import { ok, type Result } from '../core/result.ts';
import { estimateTokens } from '../core/tokens.ts';
import {
  ZERO_USAGE,
  type ModelClient,
  type ModelFailure,
  type ModelMessage,
  type ModelRequest,
  type ModelTurn,
} from './model.ts';
import { ScriptedModel, scriptedSubmit, scriptedToolCall, type ScriptStep } from './scripted.ts';

/** The model id dry-run records carry, so no record is mistaken for a real model's. */
export const DRY_MODEL_ID = 'scripted';

/** The Habitat tool the dry script calls with the question text. */
export const DRY_TOOL = 'habitat_search';

/** The answer every dry trial submits: the scripted model reads nothing, so it never answers. */
export const DRY_ANSWER: SubmitAnswer = {
  kind: 'not_found',
  value: 'dry run: a scripted model that does not read tool results',
  citations: [],
};

/**
 * The fixed script of one dry trial. In the `habitat` arm it calls `habitat_search` with the
 * question text (cut to the tool's query limit), so the trial goes through the real MCP server,
 * then submits `DRY_ANSWER`; in every other arm it submits `DRY_ANSWER` at once.
 */
export function dryScript(arm: ArmName, question: string): readonly ScriptStep[] {
  const submit = (id: string): ScriptStep => scriptedSubmit(id, DRY_ANSWER);
  if (arm !== 'habitat') {
    return [submit('dry-1')];
  }
  return [
    scriptedToolCall('dry-1', DRY_TOOL, { query: question.slice(0, MAX_QUERY_CHARS) }),
    submit('dry-2'),
  ];
}

function messageText(message: ModelMessage): string {
  switch (message.kind) {
    case 'user_text':
      return message.text;
    case 'tool_results':
      return message.results.map((result) => result.text).join('') + (message.text ?? '');
    case 'assistant':
      return JSON.stringify(message.turn.content);
  }
}

/**
 * The text a request sends, for the token estimate: the system prompt, every tool definition as
 * JSON and the text of every message.
 */
export function requestText(request: ModelRequest): string {
  return (
    request.system +
    JSON.stringify(request.tools) +
    request.messages.map((message) => messageText(message)).join('')
  );
}

/**
 * A scripted model for dry runs whose usage is the pinned token estimate of what was actually sent
 * and returned, instead of fixed counts: `inputTokens` is the estimate of the request's text and
 * `outputTokens` that of the turn's content as JSON. Dry-run cost and token figures are therefore
 * estimates of the harness's real requests, never a model's counts. No network, no key.
 */
export class DryRunModel implements ModelClient {
  readonly model = DRY_MODEL_ID;
  readonly #script: ScriptedModel;

  /** A model that replays `steps`, one per request. */
  constructor(steps: readonly ScriptStep[]) {
    this.#script = new ScriptedModel(steps, DRY_MODEL_ID);
  }

  /** The next scripted turn, with its usage replaced by the estimates of this request and turn. */
  async turn(request: ModelRequest): Promise<Result<ModelTurn, ModelFailure>> {
    const result = await this.#script.turn(request);
    if (!result.ok) {
      return result;
    }
    const usage: UsageTotals = {
      ...ZERO_USAGE,
      inputTokens: estimateTokens(requestText(request)),
      outputTokens: estimateTokens(JSON.stringify(result.value.content)),
    };
    return ok({ ...result.value, usage });
  }
}
