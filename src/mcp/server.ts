import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema,
  ErrorCode as RpcErrorCode,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import packageJson from '../../package.json' with { type: 'json' };
import { ANSWER_FORMAT, type Envelope, type StatusAnswer } from '../contracts/envelope.ts';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import type { AnswerService } from '../contracts/service.ts';
import { TOOLS, type ToolName, type ToolOutputs } from '../contracts/tools.ts';
import { err, ok, type Result } from '../core/result.ts';

/** The server name every MCP client sees in the initialize result. */
const SERVER_NAME = 'habitat';

/** The message of the JSON-RPC internal error sent for a fault, in place of the fault's own text. */
export const INTERNAL_ERROR_MESSAGE = 'internal error';

/** Longest single issue in an input error message, in characters, before it is cut. */
export const MAX_ISSUE_LENGTH = 200;

/**
 * How results are written. The render functions return the compact text placed in a result's
 * `content`, and the serialize functions the JSON its `structuredContent` is parsed from; each
 * must be a pure function of its argument. All default to `JSON.stringify` of the value, which is
 * enough for tests; `habitat serve` and `habitat mcp` wire in renderCompact from
 * src/answer/compact.ts and serializeEnvelope from src/answer/serialize.ts.
 */
export interface McpServerOptions {
  /** Renders the envelope of `habitat_search`, `habitat_facts`, `habitat_passage` and `habitat_history`. */
  readonly renderEnvelope?: (envelope: Envelope) => string;
  /** Renders the answer of `habitat_status`. */
  readonly renderStatus?: (status: StatusAnswer) => string;
  /**
   * Writes an envelope as JSON. A result's `structuredContent` is that JSON parsed, so with the
   * canonical serializer (src/answer/serialize.ts) its bytes on the wire match the HTTP body. Default
   * `JSON.stringify`, which keeps the envelope's own key order.
   */
  readonly serializeEnvelope?: (envelope: Envelope) => string;
  /** Writes the status answer as JSON for `structuredContent`, as `serializeEnvelope` does. */
  readonly serializeStatus?: (status: StatusAnswer) => string;
}

// Element shapes are left open here: they are declared once in contracts/envelope.ts, and repeating
// them in every tool definition would make each tools/list cost several times more tokens.
const list = z.array(z.unknown());

/** What `structuredContent` holds for the four envelope tools, as advertised in `tools/list`. */
export const envelopeOutput = z.object({
  format: z.literal(ANSWER_FORMAT),
  snapshot: z.string(),
  published: z.string().nullable(),
  known: z.string(),
  facts: list,
  passages: list,
  hits: list,
  history: list,
  notFound: list,
  nextCursor: z.string().nullable(),
  budget: z.object({
    estimated: z.literal(true),
    maxTokens: z.number(),
    usedTokens: z.number(),
    omittedIds: z.array(z.string()),
    omittedCount: z.number(),
    truncated: z.boolean(),
  }),
});

/** What `structuredContent` holds for `habitat_status`, as advertised in `tools/list`. */
export const statusOutput = z.object({
  format: z.literal(ANSWER_FORMAT),
  snapshot: z.string(),
  published: z.string().nullable(),
  sources: list,
  coverage: list,
  dense: z.object({ available: z.boolean(), reason: z.string().nullable() }),
});

type ToolInput<N extends ToolName> = z.output<
  Extract<(typeof TOOLS)[number], { readonly name: N }>['inputSchema']
>;

type Answer<N extends ToolName> =
  Result<ToolOutputs[N], HabitatError> | Promise<Result<ToolOutputs[N], HabitatError>>;

type Calls = { readonly [N in ToolName]: (input: ToolInput<N>) => Answer<N> };

type Renders = { readonly [N in ToolName]: (output: ToolOutputs[N]) => string };

/**
 * The text of a failed call: the stable code first, then the one-line message. A message that
 * already starts with its code, as the answer service's and the store's do, is used as it is.
 */
export function errorText(error: HabitatError): string {
  return error.message.startsWith(`${error.code}:`)
    ? error.message
    : `${error.code}: ${error.message}`;
}

function toolError(error: HabitatError): CallToolResult {
  return { content: [{ type: 'text', text: errorText(error) }], isError: true };
}

/**
 * The error for input that failed its schema. A `too_big` issue anywhere means the request is over
 * a hard cap (`E_CAP_EXCEEDED`); any other issue is `E_BAD_INPUT`. The message lists every issue
 * with its path on one line: each run of whitespace, line breaks included, becomes one space, and
 * an issue longer than `MAX_ISSUE_LENGTH` characters is cut there and ends in `...`, since an
 * issue can quote a key the client chose.
 */
export function inputError(tool: ToolName, issues: readonly z.core.$ZodIssue[]): HabitatError {
  const code = issues.some((issue) => issue.code === 'too_big')
    ? ErrorCode.E_CAP_EXCEEDED
    : ErrorCode.E_BAD_INPUT;
  const details = issues.map((issue) => {
    const text =
      issue.path.length === 0 ? issue.message : `${issue.path.join('.')}: ${issue.message}`;
    const line = text.replace(/\s+/g, ' ');
    return line.length > MAX_ISSUE_LENGTH ? `${line.slice(0, MAX_ISSUE_LENGTH)}...` : line;
  });
  return { code, message: `${tool}: ${details.join('; ')}` };
}

/**
 * Builds an MCP server that answers the five tools of `TOOLS`, in that order, from `service`.
 *
 * Every tool is read-only and closed-world, declares its input schema from `contracts/tools.ts`
 * and an output schema, and calls exactly one service method with the validated input (defaults
 * filled in). A success returns the compact text in `content` and the answer itself in
 * `structuredContent`. Both are returned because a model reads `content` and is charged for every
 * token of it, so it gets the compact rendering, while programs (the benchmark harness, an agent
 * framework) read `structuredContent` and get every field without parsing text. Clients that
 * predate structured output see only `content`.
 *
 * `habitat_status` answers for the served snapshot only: a `snapshot` reference that the served id
 * does not start with gets `E_SNAPSHOT_NOT_FOUND`. Its answer carries `checkedAt: null` for every
 * source, whatever the service reports, so a tool result never holds wall-clock time and is the
 * same bytes however recently a source was checked; `/v1/status` over HTTP is where it is served.
 *
 * A call never throws for an expected failure: input that fails its schema, an unknown tool, and
 * a `HabitatError` from the service all come back as a result with `isError: true` and text
 * `E_CODE: message`. The server replaces the SDK's `tools/call` handler so that input errors carry
 * these stable codes; the SDK's own messages for them are not stable. An exception thrown by the
 * service or a render function is a fault: it is logged in full with `console.error`, and the
 * client gets a JSON-RPC internal error (-32603) whose message is `INTERNAL_ERROR_MESSAGE`, so no
 * internal text leaves the server.
 *
 * The server holds no state between calls, so one instance can serve a long stdio session and a
 * fresh one can serve each stateless HTTP request.
 */
export function buildMcpServer(service: AnswerService, options: McpServerOptions = {}): McpServer {
  const renderEnvelope = options.renderEnvelope ?? plainText;
  const renderStatus = options.renderStatus ?? plainText;
  const calls: Calls = {
    habitat_search: (input) => service.search(input),
    habitat_facts: (input) => service.facts(input),
    habitat_passage: (input) => service.passage(input),
    habitat_history: (input) => service.history(input),
    habitat_status: (input) => servedStatus(service.status(), input.snapshot),
  };
  const renders: Renders = {
    habitat_search: renderEnvelope,
    habitat_facts: renderEnvelope,
    habitat_passage: renderEnvelope,
    habitat_history: renderEnvelope,
    habitat_status: renderStatus,
  };
  const serializeEnvelope = options.serializeEnvelope ?? plainText;
  const serializers: Renders = {
    habitat_search: serializeEnvelope,
    habitat_facts: serializeEnvelope,
    habitat_passage: serializeEnvelope,
    habitat_history: serializeEnvelope,
    habitat_status: options.serializeStatus ?? plainText,
  };

  const server = new McpServer({ name: SERVER_NAME, version: packageJson.version });
  const handlers = new Map<string, (args: unknown) => Promise<CallToolResult>>();
  for (const tool of TOOLS) {
    // calls and renders are keyed by tool name, so each pair below matches tool.inputSchema and
    // ToolOutputs[tool.name]; TypeScript cannot correlate a union key across the two tables.
    const call = calls[tool.name] as (input: unknown) => Answer<ToolName>;
    const render = renders[tool.name] as (output: Envelope | StatusAnswer) => string;
    const serialize = serializers[tool.name] as (output: Envelope | StatusAnswer) => string;
    const handle = async (args: unknown): Promise<CallToolResult> => {
      const parsed = tool.inputSchema.safeParse(args ?? {});
      if (!parsed.success) {
        return toolError(inputError(tool.name, parsed.error.issues));
      }
      const answer = await call(parsed.data);
      if (!answer.ok) {
        return toolError(answer.error);
      }
      return {
        content: [{ type: 'text', text: render(answer.value) }],
        structuredContent: JSON.parse(serialize(answer.value)) as Record<string, unknown>,
      };
    };
    handlers.set(tool.name, handle);
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.name === 'habitat_status' ? statusOutput : envelopeOutput,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      handle,
    );
  }

  // registerTool declares `listChanged: true`, but the tool list is fixed for the life of the
  // process and no list-changed notification is ever sent.
  server.server.registerCapabilities({ tools: { listChanged: false } });

  // The SDK's own tools/call handler validates input before calling `handle` and reports a failure
  // in its own words. This one hands the raw arguments to `handle`, which validates them and
  // answers with a stable code. registerTool still supplies tools/list and the schemas in it.
  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const handle = handlers.get(request.params.name);
    if (handle === undefined) {
      return toolError({
        code: ErrorCode.E_BAD_INPUT,
        message: `unknown tool ${JSON.stringify(request.params.name)}; the tools are ${TOOLS.map((tool) => tool.name).join(', ')}`,
      });
    }
    try {
      return await handle(request.params.arguments);
    } catch (error) {
      console.error(`habitat mcp: ${request.params.name} failed:`, error);
      // The SDK answers a thrown error with its `code` and `message` as they are. McpError would
      // prefix the message with "MCP error -32603: ", so a plain Error carries the code instead.
      throw Object.assign(new Error(INTERNAL_ERROR_MESSAGE), { code: RpcErrorCode.InternalError });
    }
  });
  return server;
}

// The status as the tool returns it: refused for a snapshot other than the one served, and with no
// check time. A reference is 12 or 64 lowercase hex characters, so a prefix test covers both.
function servedStatus(
  answer: Result<StatusAnswer, HabitatError>,
  snapshot: string | undefined,
): Result<StatusAnswer, HabitatError> {
  if (!answer.ok) {
    return answer;
  }
  if (snapshot !== undefined && !answer.value.snapshot.startsWith(snapshot)) {
    return err({
      code: ErrorCode.E_SNAPSHOT_NOT_FOUND,
      message: `no served snapshot matches ${snapshot}`,
    });
  }
  return ok({
    ...answer.value,
    sources: answer.value.sources.map((source) => ({ ...source, checkedAt: null })),
  });
}

function plainText(value: Envelope | StatusAnswer): string {
  return JSON.stringify(value);
}
