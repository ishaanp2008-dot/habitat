import { Console } from 'node:console';
import type { Readable, Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { AnswerService } from '../contracts/service.ts';
import { buildMcpServer, type McpServerOptions } from './server.ts';

/** The three streams of a stdio server: protocol in, protocol out, and logs. */
export interface StdioStreams {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly stderr: Writable;
}

/**
 * Serves `service` over MCP on `streams` and resolves once stdin ends or is destroyed (at once
 * when it already has) and the server is closed.
 *
 * `stdout` is the protocol channel: only newline-delimited JSON-RPC messages are written to it.
 * While the server runs, the global console writes every level to `stderr`, so a `console.log`
 * anywhere in the process (a dependency included) becomes a log line and cannot corrupt the
 * stream; the previous console is restored when serving ends. Requests still in flight when stdin
 * ends get no response, since the client that sent them has gone.
 */
export async function serveStdio(
  service: AnswerService,
  options: McpServerOptions,
  streams: StdioStreams,
): Promise<void> {
  const previous = globalThis.console;
  globalThis.console = new Console({ stdout: streams.stderr, stderr: streams.stderr });
  const server = buildMcpServer(service, options);
  try {
    const ended = new Promise<void>((resolve) => {
      // A stdin already destroyed or ended emits nothing more, so serving ends at once.
      if (streams.stdin.destroyed || streams.stdin.readableEnded) {
        resolve();
        return;
      }
      streams.stdin.once('end', resolve);
      streams.stdin.once('close', resolve);
    });
    await server.connect(new StdioServerTransport(streams.stdin, streams.stdout));
    await ended;
  } finally {
    await server.close();
    globalThis.console = previous;
  }
}
