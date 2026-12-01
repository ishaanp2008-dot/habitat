import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ANSWER_FORMAT, type Envelope, type StatusAnswer } from '../contracts/envelope.ts';
import { ErrorCode, type HabitatError } from '../contracts/errors.ts';
import type { IsoDate, IsoTimestamp, SnapshotId } from '../contracts/ids.ts';
import type { AnswerService } from '../contracts/service.ts';
import type { Known } from '../contracts/store.ts';
import { err, ok, type Result } from '../core/result.ts';

// A stand-in AnswerService for the transport tests. Its answers are made up and say nothing about
// any company or regulation; they only show which method ran and with what input.

/** The snapshot every fake answer is read from. */
export const FAKE_SNAPSHOT = 'a'.repeat(64) as SnapshotId;

/** A snapshot reference the fake does not serve: any request that pins it fails. */
export const MISSING_SNAPSHOT = 'f'.repeat(12);

/** The error the fake returns for `MISSING_SNAPSHOT`. */
export const MISSING_SNAPSHOT_ERROR: HabitatError = {
  code: ErrorCode.E_SNAPSHOT_NOT_FOUND,
  message: `no served snapshot matches ${MISSING_SNAPSHOT}`,
};

/** The check time the fake's status reports. */
export const FAKE_CHECKED_AT = '2026-11-30T12:00:00.000Z' as IsoTimestamp;

/** One call the fake received: the method and the validated input. */
export interface FakeCall {
  readonly method: keyof AnswerService;
  readonly input: unknown;
}

/** A fake service and the calls it has received, in order. */
export interface FakeService {
  readonly service: AnswerService;
  readonly calls: FakeCall[];
}

/**
 * A fake whose every envelope holds one hit: `ref` is the method that ran and `text` the JSON of
 * the input it received, so a test on the far side of a transport can see both.
 */
export function fakeService(): FakeService {
  const calls: FakeCall[] = [];
  const answer = (
    method: keyof AnswerService,
    input: { readonly known: Known; readonly snapshot?: string | undefined },
  ): Result<Envelope, HabitatError> => {
    calls.push({ method, input });
    return input.snapshot === MISSING_SNAPSHOT
      ? err(MISSING_SNAPSHOT_ERROR)
      : ok(fakeEnvelope(method, input.known, JSON.stringify(input)));
  };
  const service: AnswerService = {
    facts: (input) => answer('facts', input),
    search: (input) => Promise.resolve(answer('search', input)),
    passage: (input) => answer('passage', input),
    history: (input) => answer('history', input),
    status: () => {
      calls.push({ method: 'status', input: undefined });
      return ok(fakeStatus());
    },
  };
  return { service, calls };
}

/** The envelope the fake returns for `method`. */
export function fakeEnvelope(method: string, known: Known, text: string): Envelope {
  return {
    format: ANSWER_FORMAT,
    snapshot: FAKE_SNAPSHOT,
    published: '2026-11-30' as IsoDate,
    known,
    facts: [],
    passages: [],
    hits: [
      {
        kind: 'concept',
        id: method,
        ref: method,
        heading: 'fake',
        text,
        match: {
          termsMatched: 0,
          termsTotal: 0,
          lexicalRank: null,
          denseRank: null,
          agreement: 'dense_unavailable',
        },
      },
    ],
    history: [],
    notFound: [],
    nextCursor: null,
    budget: {
      estimated: true,
      maxTokens: 2000,
      usedTokens: 10,
      omittedIds: [],
      omittedCount: 0,
      truncated: false,
    },
  };
}

/** The status answer the fake returns. */
export function fakeStatus(): StatusAnswer {
  return {
    format: ANSWER_FORMAT,
    snapshot: FAKE_SNAPSHOT,
    published: '2026-11-30' as IsoDate,
    sources: [{ source: 'sec', normalizerVersion: 1, checkedAt: FAKE_CHECKED_AT }],
    coverage: [],
    dense: { available: false, reason: 'no vectors in the fake' },
  };
}

/** A server listening on a random loopback port. */
export interface LoopbackServer {
  readonly port: number;
  readonly url: URL;
  close(): Promise<void>;
}

/**
 * Starts `handler` on 127.0.0.1 at a port the system picks, with its URL at `/mcp`. A rejected
 * handler promise fails the test as an unhandled rejection.
 */
export async function listenOnLoopback(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>,
): Promise<LoopbackServer> {
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    url: new URL(`http://127.0.0.1:${String(port)}/mcp`),
    close: () =>
      new Promise<void>((resolve) => {
        // close reports an error only for a server that is not listening, which this one is.
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

/** A TCP connection to a loopback port, and all it receives until it closes. */
export interface RawConnection {
  readonly socket: net.Socket;
  /** The text received, once the connection has closed for any reason. */
  readonly received: Promise<string>;
}

/**
 * Opens a TCP connection to 127.0.0.1 at `port`, for requests that node:http will not send, such
 * as a body cut off part way. A reset or write error only closes the connection, since a server
 * may reset one whose body it has stopped reading.
 */
export async function connectRaw(port: number): Promise<RawConnection> {
  const socket = net.connect(port, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.on('error', () => undefined);
  const received = new Promise<string>((resolve) => {
    socket.once('close', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
  return { socket, received };
}

/** A raw HTTP response: status, headers, body text, and whether it came on a reused connection. */
export interface RawResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly text: string;
  readonly reusedSocket: boolean;
}

/** The headers a Streamable HTTP client sends with a JSON-RPC POST. */
export const MCP_POST_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
} as const;

/**
 * Sends one request to `url` over node:http and reads the whole response. `headers` may set
 * `host` to anything, since the connection always goes to the URL's loopback address. `agent`
 * defaults to Node's global agent.
 */
export function rawRequest(
  url: URL,
  method: string,
  headers: http.OutgoingHttpHeaders,
  body?: string,
  agent?: http.Agent,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, ...(agent ? { agent } : {}) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
          reusedSocket: req.reusedSocket,
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * A fetch for the SDK's HTTP client that works under the test guard, which replaces the global
 * fetch: it sends the request over node:http, so it can only reach what a loopback socket can.
 */
export async function loopbackFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const headers: http.OutgoingHttpHeaders = {};
  new Headers(init?.headers).forEach((value, name) => {
    headers[name] = value;
  });
  // The SDK client always sends its JSON-RPC body as a string.
  const body = (init?.body ?? undefined) as string | undefined;
  const raw = await rawRequest(new URL(input), init?.method ?? 'GET', headers, body);
  const responseHeaders = new Headers();
  for (const [name, value] of Object.entries(raw.headers)) {
    for (const item of Array.isArray(value) ? value : [value ?? '']) {
      responseHeaders.append(name, item);
    }
  }
  return new Response(raw.text === '' ? null : raw.text, {
    status: raw.status,
    headers: responseHeaders,
  });
}

/**
 * A Date whose clock stands at zero. The SDK reads `Date.now` to time its requests; tests stub
 * the global Date with this so they never read the real clock. It is never constructed.
 */
export class FixedDate extends Date {
  static override now(): number {
    return 0;
  }
}

/** One valid call per tool, and what the service must receive once defaults are filled in. */
export const VALID_CALLS = [
  {
    tool: 'habitat_search',
    method: 'search',
    args: { query: 'revenue' },
    received: { query: 'revenue', known: 'latest', k: 10, max_tokens: 2000 },
  },
  {
    tool: 'habitat_facts',
    method: 'facts',
    args: { entities: ['AAPL'], metrics: ['revenue'], periods: ['FY2023'], known: '2024-01-31' },
    received: {
      entities: ['AAPL'],
      metrics: ['revenue'],
      periods: ['FY2023'],
      known: '2024-01-31',
      hindsight: false,
      max_tokens: 2000,
    },
  },
  {
    tool: 'habitat_passage',
    method: 'passage',
    args: { citation: '12 CFR 1026.43', valid: '2021-03-01' },
    received: {
      citation: '12 CFR 1026.43',
      valid: '2021-03-01',
      known: 'latest',
      max_tokens: 2000,
    },
  },
  {
    tool: 'habitat_history',
    method: 'history',
    args: { citation: '12 CFR 1026.43', limit: 5 },
    received: { citation: '12 CFR 1026.43', known: 'latest', limit: 5 },
  },
  { tool: 'habitat_status', method: 'status', args: {}, received: undefined },
] as const;

/** The text of a tool result's first content block, or the empty string if it has no text. */
export function resultText(result: CallToolResult): string {
  const [first] = result.content;
  return first?.type === 'text' ? first.text : '';
}
