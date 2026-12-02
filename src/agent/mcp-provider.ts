import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';
import type { ClientTool, ToolCallResult, ToolProvider } from './arms.ts';
import type { MonotonicClock } from './model.ts';
import { redactText } from './transcript.ts';

/**
 * How to start the MCP server: a command and its arguments, the working directory, and the whole
 * environment the server process receives besides the SDK's short default list. Nothing else from
 * the parent's environment reaches it, so a key in the parent never does.
 */
export interface McpServerCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/** How long one tool call took on the provider's monotonic clock, and whether it failed. */
export interface ToolCallTiming {
  readonly name: string;
  readonly ms: number;
  readonly isError: boolean;
}

/** The client name the provider announces to the server. */
export const MCP_CLIENT_NAME = 'habitat-bench';

const stderrLimit = 4096;

function message(error: unknown): string {
  return redactText(error instanceof Error ? error.message : String(error));
}

/**
 * A tool provider backed by a real MCP server over stdio, through the official SDK client. The
 * tool list is fetched once, at connect time, so every request of a run offers the same tools. A
 * call returns only the text content (the compact rendering), which is all a model sees; the
 * structured envelope is not passed on. Each call is timed on the given monotonic clock. A call
 * the server answers with `isError` is an error result, and a protocol failure is turned into one,
 * so `call` never rejects.
 */
export class McpToolProvider implements ToolProvider {
  readonly #client: Client;
  readonly #tools: readonly ClientTool[];
  readonly #clock: MonotonicClock;
  readonly #timings: ToolCallTiming[] = [];
  readonly #stderr: () => string;

  private constructor(
    client: Client,
    tools: readonly ClientTool[],
    clock: MonotonicClock,
    stderr: () => string,
  ) {
    this.#client = client;
    this.#tools = tools;
    this.#clock = clock;
    this.#stderr = stderr;
  }

  /**
   * Starts the server, connects and lists its tools. Fails with `E_BAD_INPUT` naming the server's
   * last stderr output when the process cannot be started, exits, or does not answer the
   * handshake or the listing; the process is stopped then.
   */
  static async connect(
    server: McpServerCommand,
    clock: MonotonicClock,
  ): Promise<Result<McpToolProvider, HabitatError>> {
    const transport = new StdioClientTransport({
      command: server.command,
      args: [...server.args],
      cwd: server.cwd,
      env: { ...server.env },
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-stderrLimit);
    });
    const client = new Client({ name: MCP_CLIENT_NAME, version: '0.1.0' });
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      const tools = listed.tools.map((tool): ClientTool => ({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema,
      }));
      return ok(new McpToolProvider(client, tools, clock, () => stderr));
    } catch (error) {
      await client.close().catch(() => undefined);
      const said = stderr.trim().split('\n').at(-1) ?? '';
      return err({
        code: 'E_BAD_INPUT',
        message:
          `E_BAD_INPUT: the MCP server did not start (${message(error)})` +
          (said === '' ? '' : `; it said: ${redactText(said)}`),
      });
    }
  }

  /** The tools the server listed at connect time, in its order. */
  tools(): readonly ClientTool[] {
    return this.#tools;
  }

  /**
   * Calls one tool and resolves with its text content and error flag; a protocol failure becomes
   * an error result. The call is timed and added to `timings`.
   */
  async call(name: string, input: unknown): Promise<ToolCallResult> {
    const began = this.#clock.nowMs();
    let result: ToolCallResult;
    try {
      const args =
        typeof input === 'object' && input !== null && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};
      const answer = await this.#client.callTool({ name, arguments: args });
      const content = Array.isArray(answer.content) ? (answer.content as unknown[]) : [];
      const text = content
        .flatMap((block) => {
          const { type, text: value } = block as { type?: unknown; text?: unknown };
          return type === 'text' && typeof value === 'string' ? [value] : [];
        })
        .join('\n');
      result = { isError: answer.isError === true, text };
    } catch (error) {
      result = { isError: true, text: `tool call failed: ${message(error)}` };
    }
    this.#timings.push({ name, ms: this.#clock.nowMs() - began, isError: result.isError });
    return result;
  }

  /** Every call made so far, in order, with its time on the provider's clock. */
  get timings(): readonly ToolCallTiming[] {
    return this.#timings;
  }

  /** The last few KiB the server wrote to stderr, for diagnosing a failed run. */
  get serverStderr(): string {
    return this.#stderr();
  }

  /** Closes the connection and stops the server process. */
  async close(): Promise<void> {
    await this.#client.close();
  }
}
