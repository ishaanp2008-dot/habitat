import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import { err, ok, type Result } from '../core/result.ts';
import { checkReach } from './guard.ts';
import { internalProblem, problem, problemHeaders, type Problem } from './responses.ts';

// The package's type declarations import `hono/ws`, whose types need the DOM library this project
// does not compile against, so the module is loaded through a specifier the checker does not
// resolve and the one function used is typed here.
// eslint-disable-next-line @typescript-eslint/no-inferrable-types -- a literal type would be resolved
const nodeServerPackage: string = '@hono/node-server';
const { getRequestListener } = (await import(nodeServerPackage)) as {
  readonly getRequestListener: (
    fetch: (request: Request) => Response | Promise<Response>,
  ) => (request: IncomingMessage, response: ServerResponse) => Promise<void>;
};

/** The address `start` binds when none is given: loopback only. */
export const DEFAULT_HOST = '127.0.0.1';

/** The port `start` binds when none is given. */
export const DEFAULT_PORT = 8787;

/** Node's limit on the time to receive a whole request, in milliseconds. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Node's limit on the time to receive the request headers, in milliseconds. */
export const HEADERS_TIMEOUT_MS = 10_000;

/** Most open connections; Node drops the ones above it. */
export const MAX_CONNECTIONS = 256;

/** A Node request handler, such as the MCP Streamable HTTP transport's. */
export type NodeHandler = (request: IncomingMessage, response: ServerResponse) => unknown;

/** Options of `start`. */
export interface StartOptions {
  /** The API: anything with a fetch-style handler, such as the app `createApp` returns. */
  readonly app: { readonly fetch: (request: Request) => Response | Promise<Response> };
  /** Receives every request whose path is `/mcp`. Without it, `/mcp` goes to the app. */
  readonly mcp?: NodeHandler;
  /** Default `DEFAULT_HOST`. */
  readonly host?: string;
  /** Default `DEFAULT_PORT`; 0 picks a free port. */
  readonly port?: number;
  /**
   * `Host` values served besides the loopback names at the bound port. The app returned by
   * `createApp` checks again with its own options, so give it the same lists.
   */
  readonly allowedHosts?: readonly string[];
  /** `Origin` values allowed besides loopback origins. */
  readonly allowedOrigins?: readonly string[];
  /** Called with anything the MCP handler throws or rejects with. */
  readonly onError?: (error: unknown) => void;
}

/** The limits a running server enforces, read back from the Node server after it listens. */
export interface ServerLimits {
  /** Milliseconds to receive a whole request. */
  readonly requestTimeout: number;
  /** Milliseconds to receive the request headers. */
  readonly headersTimeout: number;
  /** Most open connections. */
  readonly maxConnections: number;
}

/** A listening server. */
export interface RunningServer {
  /** The address the socket is bound to, as the operating system reports it. */
  readonly host: string;
  readonly port: number;
  /** `http://host:port` of the bound address, with an IPv6 host in brackets. */
  readonly url: string;
  readonly limits: ServerLimits;
  /** Stops accepting connections, closes the open ones and resolves once the server has closed. */
  close(): Promise<void>;
}

function writeProblem(response: ServerResponse, doc: Problem): void {
  response.writeHead(doc.status, problemHeaders());
  response.end(doc.body);
}

// The request target may be origin-form (`/mcp?x=1`) or absolute-form (`http://host/mcp`), which
// proxies send; both name the same path. A target that does not parse is left to the app.
function pathOf(target: string | undefined): string | null {
  try {
    return new URL(target ?? '/', 'http://target.invalid').pathname;
  } catch {
    return null;
  }
}

function listen(
  server: ReturnType<typeof createServer>,
  host: string,
  port: number,
): Promise<Error | null> {
  return new Promise((resolve) => {
    const onError = (error: Error): void => {
      resolve(error);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve(null);
    });
  });
}

/**
 * Starts one Node HTTP server on `host:port` (loopback by default) with Node's request and header
 * timeouts and a connection cap set. Every request first passes the reach check of `guard.ts`
 * against the bound port, so `/mcp` and the API are guarded alike; then a request whose path is
 * `/mcp` (in origin or absolute form) goes to `mcp` when given and everything else to `app`.
 * Resolves to the running server, whose `host` and `url` name the address actually bound, or to
 * `E_BAD_INPUT` when the address cannot be bound (in use, or not an address of this machine).
 */
export async function start(options: StartOptions): Promise<Result<RunningServer, HabitatError>> {
  const host = options.host ?? DEFAULT_HOST;
  const onError = options.onError ?? (() => undefined);
  const apiListener = getRequestListener(options.app.fetch);
  const { mcp } = options;
  let boundPort = 0;

  const server = createServer(
    { requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: HEADERS_TIMEOUT_MS },
    (request, response) => {
      const refused = checkReach(
        { host: request.headers.host, origin: request.headers.origin },
        {
          allowedHosts: options.allowedHosts ?? [],
          allowedOrigins: options.allowedOrigins ?? [],
          port: boundPort,
        },
      );
      if (refused !== null) {
        writeProblem(response, problem(refused, 403));
        return;
      }
      if (mcp === undefined || pathOf(request.url) !== '/mcp') {
        void apiListener(request, response);
        return;
      }
      Promise.resolve()
        .then(() => mcp(request, response))
        .catch((error: unknown) => {
          onError(error);
          if (response.headersSent) {
            response.destroy();
          } else {
            writeProblem(response, internalProblem());
          }
        });
    },
  );
  server.maxConnections = MAX_CONNECTIONS;

  const failure = await listen(server, host, options.port ?? DEFAULT_PORT);
  if (failure !== null) {
    return err({
      code: ErrorCode.E_BAD_INPUT,
      message: `cannot listen on ${host}:${String(options.port ?? DEFAULT_PORT)}: ${failure.message}; pass --host a local address and --port a free port.`,
    });
  }
  const bound = server.address() as AddressInfo;
  boundPort = bound.port;
  const urlHost = bound.address.includes(':') ? `[${bound.address}]` : bound.address;

  return ok({
    host: bound.address,
    port: boundPort,
    url: `http://${urlHost}:${String(boundPort)}`,
    limits: {
      requestTimeout: server.requestTimeout,
      headersTimeout: server.headersTimeout,
      maxConnections: server.maxConnections,
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) {
            resolve();
          } else {
            reject(error);
          }
        });
        server.closeAllConnections();
      }),
  });
}
