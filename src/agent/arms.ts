import type {
  WebFetchTool20260318,
  WebSearchTool20260318,
} from '@anthropic-ai/sdk/resources/messages/messages';
import { z } from 'zod';
import type { ArmName } from '../contracts/bench.ts';
import { SUBMIT_ANSWER } from '../contracts/tools.ts';
import type { JsonSchemaObject, ToolSpec } from './model.ts';

/**
 * The system prompt of every arm, byte for byte. It names no tool, so it does not change with the
 * tool list, and it says that `not_found` is a valid answer.
 */
export const SYSTEM_PROMPT =
  'You answer questions about the reported financials of US public companies and about US ' +
  'federal regulations. Use the tools you have, if any, to find the answer. When you have it, ' +
  'call submit_answer exactly once. Give a number in the unit and scale the question asks for, ' +
  'and a date as YYYY-MM-DD. List the sources you relied on in citations. Some questions cannot ' +
  'be answered; for those, submit kind not_found with a short reason. Only the submit_answer ' +
  'call is scored.';

/** What the model sees from one client tool call. */
export interface ToolCallResult {
  readonly isError: boolean;
  readonly text: string;
}

/** A client tool as a provider lists it: name, description and JSON Schema of its input. */
export interface ClientTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
}

/**
 * Where the `habitat` arm's tools come from: in a run, an MCP client connected to the server; in
 * tests, `FakeToolProvider`. `tools` returns the list as it was fetched once, when the provider
 * connected, so it is the same on every call. `call` resolves with an error result for a failed
 * call rather than rejecting; the loop also turns a rejection into an error result.
 */
export interface ToolProvider {
  tools(): readonly ClientTool[];
  call(name: string, input: unknown): Promise<ToolCallResult>;
}

/**
 * Upper bounds on what the provider's server tools can add to one request, used by the budget
 * guard: each request may run up to `searchUses` searches of at most `searchResultTokens` each and
 * `fetchUses` fetches of at most `fetchContentTokens` each.
 */
export interface ServerToolBounds {
  readonly searchUses: number;
  readonly searchResultTokens: number;
  readonly fetchUses: number;
  readonly fetchContentTokens: number;
}

/** No server tools. */
export const NO_SERVER_TOOLS: ServerToolBounds = {
  searchUses: 0,
  searchResultTokens: 0,
  fetchUses: 0,
  fetchContentTokens: 0,
};

/**
 * One arm: its name, the tools it offers besides `submit_answer`, the provider that runs its
 * client tools (null when it has none) and the bounds of its server tools. The system prompt, the
 * limits and `submit_answer` are the same for every arm and are not part of this value.
 */
export interface ArmDefinition {
  readonly name: ArmName;
  readonly tools: readonly ToolSpec[];
  readonly provider: ToolProvider | null;
  readonly serverBounds: ServerToolBounds;
}

function inputSchemaOf(schema: z.ZodType): JsonSchemaObject {
  // The API reads the schema itself; the draft marker is noise in every request.
  const generated: Record<string, unknown> = { ...z.toJSONSchema(schema, { io: 'input' }) };
  delete generated.$schema;
  return generated;
}

/** `submit_answer` as a client tool, identical in every arm. Its schema is generated from the contract's. */
export const SUBMIT_ANSWER_TOOL: ToolSpec = {
  kind: 'client',
  name: SUBMIT_ANSWER.name,
  description: SUBMIT_ANSWER.description,
  inputSchema: inputSchemaOf(SUBMIT_ANSWER.inputSchema),
};

function byName<T extends { readonly name: string }>(a: T, b: T): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * The `habitat` arm over `provider`. Its tools are listed once, here, and sorted by name, so the
 * list sent with every request of a run is identical. Throws if the provider lists
 * `submit_answer`, which only the harness may define.
 */
export function habitatArm(provider: ToolProvider): ArmDefinition {
  const listed = [...provider.tools()].sort(byName);
  if (listed.some((tool) => tool.name === SUBMIT_ANSWER.name)) {
    throw new Error('a tool provider must not define submit_answer');
  }
  return {
    name: 'habitat',
    tools: listed.map((tool) => ({ kind: 'client', ...tool })),
    provider,
    serverBounds: NO_SERVER_TOOLS,
  };
}

/** The web fetch content caps the protocol sweeps over. */
export type FetchContentTokens = 20000 | 50000 | 100000;

/** Per-request use caps of the browse arm (protocol section 3). */
export const BROWSE_SEARCH_MAX_USES = 10;
/** Per-request use cap of web fetch (protocol section 3). */
export const BROWSE_FETCH_MAX_USES = 15;
/** Domains the browse arm never searches or fetches, so published task sets cannot leak in. */
export const BROWSE_BLOCKED_DOMAINS: readonly string[] = [
  'huggingface.co',
  'github.com',
  'raw.githubusercontent.com',
];

/** Settings of the browse arm that the protocol leaves to the pilot. */
export interface BrowseOptions {
  /** Web fetch's `max_content_tokens`, chosen by the sweep. */
  readonly maxContentTokens: FetchContentTokens;
  /** The largest search result, in tokens, the budget guard assumes per search. */
  readonly searchResultTokens: number;
  /** Mirrors of task text found before the freeze, blocked in addition to the fixed list. */
  readonly extraBlockedDomains?: readonly string[];
  /** True for the ablation that turns dynamic filtering off with `allowed_callers: ["direct"]`. */
  readonly directCallerOnly?: boolean;
}

/**
 * The `browse` arm: `web_search_20260318` and `web_fetch_20260318`, run by the provider. Fetches
 * bypass the provider's cache so every page is read as it stands on the run day. The default
 * caller is kept (dynamic filtering on) unless `directCallerOnly` is set.
 */
export function browseArm(options: BrowseOptions): ArmDefinition {
  const blocked = [...BROWSE_BLOCKED_DOMAINS, ...(options.extraBlockedDomains ?? [])];
  const callers = options.directCallerOnly === true ? { allowed_callers: ['direct' as const] } : {};
  const search: WebSearchTool20260318 = {
    type: 'web_search_20260318',
    name: 'web_search',
    max_uses: BROWSE_SEARCH_MAX_USES,
    blocked_domains: blocked,
    ...callers,
  };
  const fetchTool: WebFetchTool20260318 = {
    type: 'web_fetch_20260318',
    name: 'web_fetch',
    max_uses: BROWSE_FETCH_MAX_USES,
    max_content_tokens: options.maxContentTokens,
    use_cache: false,
    blocked_domains: blocked,
    ...callers,
  };
  return {
    name: 'browse',
    tools: [
      { kind: 'server', name: search.name, definition: { ...search } },
      { kind: 'server', name: fetchTool.name, definition: { ...fetchTool } },
    ],
    provider: null,
    serverBounds: {
      searchUses: BROWSE_SEARCH_MAX_USES,
      searchResultTokens: options.searchResultTokens,
      fetchUses: BROWSE_FETCH_MAX_USES,
      fetchContentTokens: options.maxContentTokens,
    },
  };
}

/** The `closed` arm: no tools besides `submit_answer`. */
export const CLOSED_ARM: ArmDefinition = {
  name: 'closed',
  tools: [],
  provider: null,
  serverBounds: NO_SERVER_TOOLS,
};

/** A fake tool: its listing and the function that answers a call. */
export interface FakeTool extends ClientTool {
  readonly handler: (input: unknown) => ToolCallResult;
}

/**
 * A provider for tests and dry runs: it lists the given tools, answers each call with the tool's
 * handler, and records every call. A call to an unknown name is an error result.
 */
export class FakeToolProvider implements ToolProvider {
  readonly #tools: readonly FakeTool[];
  readonly #calls: { readonly name: string; readonly input: unknown }[] = [];

  constructor(tools: readonly FakeTool[]) {
    this.#tools = tools;
  }

  /** Every call made so far, in order. */
  get calls(): readonly { readonly name: string; readonly input: unknown }[] {
    return this.#calls;
  }

  tools(): readonly ClientTool[] {
    return this.#tools.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
  }

  call(name: string, input: unknown): Promise<ToolCallResult> {
    this.#calls.push({ name, input });
    const tool = this.#tools.find((candidate) => candidate.name === name);
    if (tool === undefined) {
      return Promise.resolve({ isError: true, text: `E_BAD_INPUT: no tool named ${name}` });
    }
    return Promise.resolve(tool.handler(input));
  }
}
