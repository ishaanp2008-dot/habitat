import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import type { AnswerService } from '../contracts/service.ts';
import { checkReach } from '../api/guard.ts';
import {
  INTERNAL_ERROR_MESSAGE,
  buildMcpServer,
  errorText,
  type McpServerOptions,
} from './server.ts';

/** Largest request body accepted, in bytes. */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Bytes of an oversized body read and dropped after `MAX_BODY_BYTES`, so that a client that sent
 * a little too much still sees the 413. A body longer than the two together is not read further.
 */
export const MAX_DRAIN_BYTES = 1024 * 1024;

/** Most JSON-RPC messages one request may carry. */
export const MAX_BATCH_SIZE = 1;

/** Who may reach the endpoint, beyond loopback hosts and origins. */
export interface Reachability {
  /** Further `Host` header values to accept, written `name:port` (`habitat:8787`). */
  readonly allowedHosts?: readonly string[];
  /** Further `Origin` header values to accept (`https://app.example`). */
  readonly allowedOrigins?: readonly string[];
}

/** Options of the HTTP handler: who may reach it, and how results are rendered. */
export interface McpHttpOptions extends McpServerOptions, Reachability {}

/**
 * Why a request may not reach the server, or null if it may. This is the API's rule
 * (`checkReach` in src/api/guard.ts), so `/mcp` and `/v1` on one server accept the same requests:
 * `Host` must be `127.0.0.1`, `localhost` or `[::1]` at `port` (at any port when `port` is
 * unknown), or one of `allowedHosts`; an `Origin`, when present, must be a loopback http or https
 * origin or one of `allowedOrigins`. Entries compare without regard to case. Together these stop
 * a web page on another site from calling the server, through DNS rebinding or otherwise.
 */
export function reachabilityError(
  host: string | undefined,
  origin: string | undefined,
  port: number | undefined,
  reach: Reachability,
): HabitatError | null {
  return checkReach(
    { host, origin },
    {
      allowedHosts: reach.allowedHosts ?? [],
      allowedOrigins: reach.allowedOrigins ?? [],
      port: port ?? null,
    },
  );
}

/**
 * A Node request handler for MCP over Streamable HTTP, to be mounted at `/mcp`. It is stateless
 * and answers in JSON: each POST gets a fresh server and transport, and no session id is issued.
 *
 * Before the transport sees a request, the handler refuses with a JSON-RPC error body: a host or
 * origin that `reachabilityError` rejects (403), any method but POST (405), a body over
 * `MAX_BODY_BYTES` (413, `E_CAP_EXCEEDED`), a body that is not JSON (400), an empty batch (400,
 * `E_BAD_INPUT`), and a batch of more than `MAX_BATCH_SIZE` messages (400, `E_CAP_EXCEEDED`).
 * Everything else, including header and JSON-RPC validation, is the SDK transport's. A body more
 * than `MAX_DRAIN_BYTES` over the cap is not read further: its 413 carries `Connection: close`.
 *
 * The returned promise never rejects, so the handler can be mounted as `void handler(req, res)`.
 * A client that disconnects mid-body gets no reply. A fault in the transport is logged with
 * `console.error`; the client gets a 500 with a JSON-RPC internal error (-32603) whose message is
 * `INTERNAL_ERROR_MESSAGE`, or, if the response had already started, a closed connection.
 */
export function createMcpHttpHandler(
  service: AnswerService,
  options: McpHttpOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const refused = reachabilityError(
      req.headers.host,
      req.headers.origin,
      req.socket.localPort,
      options,
    );
    if (refused !== null) {
      req.resume();
      reply(res, 403, -32000, errorText(refused));
      return;
    }
    if (req.method !== 'POST') {
      req.resume();
      res.setHeader('Allow', 'POST');
      reply(res, 405, -32000, `${ErrorCode.E_BAD_INPUT}: use POST`);
      return;
    }
    const body = await readBody(req);
    if (body.kind === 'aborted') {
      // The client has gone, and the socket with it: there is no one to answer.
      return;
    }
    if (body.kind !== 'complete') {
      const tooLarge = `${ErrorCode.E_CAP_EXCEEDED}: the body is over ${String(MAX_BODY_BYTES)} bytes`;
      reply(res, 413, -32600, tooLarge, body.kind === 'abandoned');
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(body.text);
    } catch {
      reply(res, 400, -32700, `${ErrorCode.E_BAD_INPUT}: the body is not JSON`);
      return;
    }
    if (Array.isArray(message) && message.length === 0) {
      reply(res, 400, -32600, `${ErrorCode.E_BAD_INPUT}: an empty batch`);
      return;
    }
    if (Array.isArray(message) && message.length > MAX_BATCH_SIZE) {
      reply(
        res,
        400,
        -32600,
        `${ErrorCode.E_CAP_EXCEEDED}: a batch may hold at most ${String(MAX_BATCH_SIZE)} message`,
      );
      return;
    }
    const server = buildMcpServer(service, options);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, message);
    } catch (error) {
      console.error('habitat mcp: an HTTP request failed:', error);
      if (res.headersSent) {
        res.destroy();
      } else {
        reply(res, 500, -32603, INTERNAL_ERROR_MESSAGE);
      }
    }
  };
}

type Body =
  | { readonly kind: 'complete'; readonly text: string }
  // Over the cap, read to its end.
  | { readonly kind: 'too-large' }
  // Over the cap and the drain allowance; reading stopped part way.
  | { readonly kind: 'abandoned' }
  // The client went away before the body ended.
  | { readonly kind: 'aborted' };

// Never rejects: a client that disconnects mid-body makes the request emit an error ('aborted',
// ECONNRESET), which here is an outcome, so one client cannot crash the process.
function readBody(req: IncomingMessage): Promise<Body> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) {
        chunks.push(chunk);
      } else if (size > MAX_BODY_BYTES + MAX_DRAIN_BYTES) {
        req.off('data', onData);
        req.pause();
        resolve({ kind: 'abandoned' });
      }
    };
    req.on('data', onData);
    req.once('end', () => {
      resolve(
        size > MAX_BODY_BYTES
          ? { kind: 'too-large' }
          : { kind: 'complete', text: Buffer.concat(chunks).toString('utf8') },
      );
    });
    // Once the body has ended or been abandoned the promise is settled, and these change nothing.
    req.once('error', () => {
      resolve({ kind: 'aborted' });
    });
    req.once('close', () => {
      resolve({ kind: 'aborted' });
    });
  });
}

// With `close`, the response tells the client the connection ends, and Node closes it once the
// response is written; the rest of an abandoned body is never read.
function reply(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
  close = false,
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    ...(close ? { Connection: 'close' } : {}),
  });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}
