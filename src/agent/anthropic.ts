import Anthropic, { APIError } from '@anthropic-ai/sdk';
import type {
  ContentBlock,
  ContentBlockParam,
  Message,
  MessageParam,
  MessageStreamParams,
  Tool,
  ToolUnion,
  Usage,
} from '@anthropic-ai/sdk/resources/messages/messages';
import type { UsageTotals } from '../contracts/bench.ts';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';
import {
  STOP_REASONS,
  type ModelBlock,
  type ModelClient,
  type ModelFailure,
  type ModelMessage,
  type ModelRequest,
  type ModelTurn,
  type ToolSpec,
} from './model.ts';
import { redactText } from './transcript.ts';

/** The reasoning effort sent with every request. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * How the real client is built. `maxRetries` and `timeoutMs` are passed to the SDK explicitly so a
 * run never depends on its defaults. `fetch` and `baseUrl` exist so tests can serve responses
 * without a network.
 */
export interface AnthropicModelOptions {
  readonly model: string;
  readonly effort: Effort;
  readonly maxRetries: number;
  readonly timeoutMs: number;
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
}

/** The retry policy every arm shares (protocol section 3): retries after the first attempt. */
export const PROTOCOL_MAX_RETRIES = 4;
/** The per-attempt timeout every arm shares (protocol section 3), in milliseconds. */
export const PROTOCOL_TIMEOUT_MS = 300_000;

/** The API host requests go to unless a test overrides it. */
export const DEFAULT_BASE_URL = 'https://api.anthropic.com';

// What an assistant turn needs to be sent back unchanged: the content as received and the code
// execution container it ran in, if any.
interface Replay {
  readonly content: readonly ContentBlock[];
  readonly containerId: string | null;
}

/**
 * Builds the client for the Messages API. The key is read from `env.ANTHROPIC_API_KEY` here and
 * nowhere else; it is held only inside the SDK client and never logged or returned. Fails with
 * `E_MODEL` when the key is absent, empty or `disabled`, so a run without a key stops before any
 * request.
 */
export function createAnthropicModel(
  options: AnthropicModelOptions,
  env: Readonly<Record<string, string | undefined>>,
): Result<ModelClient, HabitatError> {
  const apiKey = env.ANTHROPIC_API_KEY;
  if (apiKey === undefined || apiKey === '' || apiKey === 'disabled') {
    return err({
      code: ErrorCode.E_MODEL,
      message: 'ANTHROPIC_API_KEY is not set; set it to run against the API.',
    });
  }
  const sdk = new Anthropic({
    apiKey,
    authToken: null,
    baseURL: options.baseUrl ?? DEFAULT_BASE_URL,
    maxRetries: options.maxRetries,
    timeout: options.timeoutMs,
    logLevel: 'off',
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  return ok(new AnthropicModel(sdk, options.model, options.effort, [apiKey]));
}

class AnthropicModel implements ModelClient {
  readonly model: string;
  readonly #sdk: Anthropic;
  readonly #effort: Effort;
  readonly #secrets: readonly string[];

  constructor(sdk: Anthropic, model: string, effort: Effort, secrets: readonly string[]) {
    this.#sdk = sdk;
    this.model = model;
    this.#effort = effort;
    this.#secrets = secrets;
  }

  async turn(request: ModelRequest): Promise<Result<ModelTurn, ModelFailure>> {
    try {
      const stream = this.#sdk.messages.stream(buildParams(this.model, this.#effort, request));
      const message = await stream.finalMessage();
      return ok(toTurn(message));
    } catch (error) {
      return err(toFailure(error, this.#secrets));
    }
  }
}

/**
 * The request body for one turn: adaptive thinking, the fixed effort, the system prompt as one
 * cached block, automatic caching of the conversation tail, and the tools in the order given.
 */
export function buildParams(
  model: string,
  effort: Effort,
  request: ModelRequest,
): MessageStreamParams {
  const containerId = lastContainerId(request.messages);
  return {
    model,
    max_tokens: request.maxTokens,
    thinking: { type: 'adaptive' },
    output_config: { effort },
    system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
    cache_control: { type: 'ephemeral' },
    messages: request.messages.map(toParam),
    ...(request.tools.length === 0 ? {} : { tools: request.tools.map(toTool) }),
    ...(containerId === null ? {} : { container: containerId }),
  };
}

function toTool(spec: ToolSpec): ToolUnion {
  if (spec.kind === 'server') {
    return spec.definition as unknown as ToolUnion;
  }
  const tool: Tool = {
    name: spec.name,
    description: spec.description,
    input_schema: spec.inputSchema as unknown as Tool.InputSchema,
  };
  return tool;
}

function toParam(message: ModelMessage): MessageParam {
  switch (message.kind) {
    case 'user_text':
      return { role: 'user', content: message.text };
    case 'tool_results': {
      // Tool results must open the message; any text follows them.
      const content: ContentBlockParam[] = message.results.map((result) => ({
        type: 'tool_result' as const,
        tool_use_id: result.toolUseId,
        is_error: result.isError,
        content: result.text,
      }));
      if (message.text !== undefined) {
        content.push({ type: 'text', text: message.text });
      }
      return { role: 'user', content };
    }
    case 'assistant':
      return { role: 'assistant', content: assistantContent(message.turn) };
  }
}

function isReplay(value: unknown): value is Replay {
  return typeof value === 'object' && value !== null && Array.isArray((value as Replay).content);
}

function assistantContent(turn: ModelTurn): ContentBlockParam[] {
  if (isReplay(turn.replay)) {
    // Response blocks are accepted back as request blocks; the API requires them unchanged.
    return turn.replay.content as unknown as ContentBlockParam[];
  }
  const blocks: ContentBlockParam[] = [];
  for (const block of turn.content) {
    if (block.type === 'text') {
      blocks.push({ type: 'text', text: block.text });
    } else if (block.type === 'tool_use') {
      blocks.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input });
    }
  }
  return blocks;
}

function lastContainerId(messages: readonly ModelMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.kind === 'assistant' && isReplay(message.turn.replay)) {
      if (message.turn.replay.containerId !== null) {
        return message.turn.replay.containerId;
      }
    }
  }
  return null;
}

/**
 * The harness's view of a complete response. Throws for a response without a stop reason the
 * harness knows; `turn` reports that as a failed request.
 */
export function toTurn(message: Message): ModelTurn {
  const stopReason = message.stop_reason;
  if (stopReason === null || !(STOP_REASONS as readonly string[]).includes(stopReason)) {
    throw new Error(`response has no known stop reason: ${String(stopReason)}`);
  }
  const replay: Replay = { content: message.content, containerId: message.container?.id ?? null };
  return {
    content: message.content.map(toBlock),
    stopReason,
    usage: toUsage(message.usage),
    replay,
  };
}

function toBlock(block: ContentBlock): ModelBlock {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text };
    case 'tool_use':
      return { type: 'tool_use', id: block.id, name: block.name, input: block.input };
    case 'server_tool_use':
      return { type: 'server_tool_use', id: block.id, name: block.name, input: block.input };
    case 'web_search_tool_result':
      return {
        type: 'server_tool_result',
        toolUseId: block.tool_use_id,
        name: 'web_search',
        errorCode: Array.isArray(block.content) ? null : block.content.error_code,
      };
    case 'web_fetch_tool_result':
      return {
        type: 'server_tool_result',
        toolUseId: block.tool_use_id,
        name: 'web_fetch',
        errorCode:
          block.content.type === 'web_fetch_tool_result_error' ? block.content.error_code : null,
      };
    case 'thinking':
    case 'redacted_thinking':
      return { type: 'thinking' };
    case 'code_execution_tool_result':
    case 'bash_code_execution_tool_result':
    case 'text_editor_code_execution_tool_result':
    case 'tool_search_tool_result':
    case 'container_upload':
      return { type: 'other', blockType: block.type };
  }
}

/**
 * Usage counts from one response. When the response breaks cache writes down by lifetime that
 * breakdown is used; otherwise every cache write is counted at the default five-minute lifetime.
 */
export function toUsage(usage: Usage): UsageTotals {
  const breakdown = usage.cache_creation;
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheWrite5mTokens:
      breakdown === null
        ? (usage.cache_creation_input_tokens ?? 0)
        : breakdown.ephemeral_5m_input_tokens,
    cacheWrite1hTokens: breakdown === null ? 0 : breakdown.ephemeral_1h_input_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    webSearchRequests: usage.server_tool_use?.web_search_requests ?? 0,
    webFetchRequests: usage.server_tool_use?.web_fetch_requests ?? 0,
  };
}

const spendLimitCode = 'enforced_spend_limit_reached';

/**
 * A failure described by its status, type and code. The provider's message is included after
 * redaction; nothing from request headers is.
 */
export function toFailure(error: unknown, secrets: readonly string[]): ModelFailure {
  if (error instanceof APIError) {
    const body = JSON.stringify(error.error ?? null);
    const spendLimit = error.errorCode === spendLimitCode || body.includes(spendLimitCode);
    const parts = [
      `status ${error.status === undefined ? 'none' : String(error.status)}`,
      error.type ?? 'no type',
      error.errorCode ?? 'no code',
      error.apiMessage ?? error.name,
    ];
    return {
      kind: spendLimit ? 'spend_limit' : 'api',
      message: redactText(parts.join(': '), secrets),
    };
  }
  const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown failure';
  return { kind: 'api', message: redactText(message, secrets) };
}
