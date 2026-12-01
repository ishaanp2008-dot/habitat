import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOLS } from '../contracts/tools.ts';
import {
  MAX_BODY_BYTES,
  MAX_DRAIN_BYTES,
  createMcpHttpHandler,
  reachabilityError,
  type McpHttpOptions,
} from './http.ts';
import {
  FixedDate,
  MCP_POST_HEADERS,
  MISSING_SNAPSHOT,
  VALID_CALLS,
  connectRaw,
  fakeService,
  resultText,
  listenOnLoopback,
  loopbackFetch,
  rawRequest,
  type FakeService,
  type LoopbackServer,
  type RawResponse,
} from './testing.ts';

let fake: FakeService;
let listening: LoopbackServer | undefined;

beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
  fake = fakeService();
});

afterEach(async () => {
  await listening?.close();
  listening = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function serve(options?: McpHttpOptions): Promise<LoopbackServer> {
  listening = await listenOnLoopback(createMcpHttpHandler(fake.service, options));
  return listening;
}

async function withClient(server: LoopbackServer, use: (client: Client) => Promise<void>) {
  const client = new Client({ name: 'habitat-dev', version: '0.1' });
  await client.connect(new StreamableHTTPClientTransport(server.url, { fetch: loopbackFetch }));
  try {
    await use(client);
  } finally {
    await client.close();
  }
}

const listTools = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

function post(server: LoopbackServer, body: string, headers: Record<string, string> = {}) {
  return rawRequest(
    server.url,
    'POST',
    {
      ...MCP_POST_HEADERS,
      host: `127.0.0.1:${String(server.port)}`,
      ...headers,
    },
    body,
  );
}

function rpcError(response: RawResponse): { code: number; message: string } {
  return (JSON.parse(response.text) as { error: { code: number; message: string } }).error;
}

describe('createMcpHttpHandler with the SDK client', () => {
  it('lists the five tools and answers each one', async () => {
    const server = await serve();
    await withClient(server, async (client) => {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
      for (const { tool, args } of VALID_CALLS) {
        const result = (await client.callTool({ name: tool, arguments: args })) as CallToolResult;
        expect(result.isError).toBeUndefined();
        expect(resultText(result)).toBe(JSON.stringify(result.structuredContent));
      }
    });
    expect(fake.calls.map((call) => call.method)).toEqual(VALID_CALLS.map((c) => c.method));
    expect(fake.calls.map((call) => call.input)).toEqual(VALID_CALLS.map((c) => c.received));
  });

  it('returns invalid input and a service error as isError results', async () => {
    const server = await serve();
    await withClient(server, async (client) => {
      const invalid = (await client.callTool({
        name: 'habitat_search',
        arguments: { query: 'x', k: 0 },
      })) as CallToolResult;
      expect(invalid.isError).toBe(true);
      expect(resultText(invalid)).toMatch(/^E_BAD_INPUT: habitat_search: k: /);
      const missing = (await client.callTool({
        name: 'habitat_history',
        arguments: { citation: '12 CFR 1026.43', snapshot: MISSING_SNAPSHOT },
      })) as CallToolResult;
      expect(missing.isError).toBe(true);
      expect(resultText(missing)).toMatch(/^E_SNAPSHOT_NOT_FOUND: /);
    });
  });
});

describe('createMcpHttpHandler requests', () => {
  it('answers a lone tools/list in JSON with no session, as stateless mode requires', async () => {
    const server = await serve();
    const response = await post(server, listTools);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.headers['mcp-session-id']).toBeUndefined();
    const { result } = JSON.parse(response.text) as { result: { tools: unknown[] } };
    expect(result.tools).toHaveLength(TOOLS.length);
  });

  it.each([
    ['another name', 'example.com'],
    ['the right name at another port', 'localhost:1'],
    ['no port', '127.0.0.1'],
  ])('refuses a Host header with %s (403)', async (_, host) => {
    const server = await serve();
    const response = await post(server, listTools, { host });
    expect(response.status).toBe(403);
    expect(rpcError(response).message).toBe(
      `E_BAD_INPUT: host ${JSON.stringify(host)} is not served here; add it to HABITAT_ALLOWED_HOSTS to allow it`,
    );
  });

  it('accepts every loopback name at the server port, in any case', async () => {
    const server = await serve();
    for (const name of ['127.0.0.1', 'LocalHost', '[::1]']) {
      const response = await post(server, listTools, { host: `${name}:${String(server.port)}` });
      expect(response.status).toBe(200);
    }
  });

  it('accepts a Host listed in allowedHosts, and only then', async () => {
    const before = await serve();
    expect((await post(before, listTools, { host: 'habitat:8787' })).status).toBe(403);
    await before.close();
    const after = await serve({ allowedHosts: ['habitat:8787'] });
    expect((await post(after, listTools, { host: 'habitat:8787' })).status).toBe(200);
  });

  it('refuses any Origin not listed in allowedOrigins (403)', async () => {
    const server = await serve({ allowedOrigins: ['http://localhost:3000'] });
    const refused = await post(server, listTools, { origin: 'http://evil.example' });
    expect(refused.status).toBe(403);
    expect(rpcError(refused).message).toMatch(/^E_BAD_INPUT: origin "http:\/\/evil.example" /);
    const allowed = await post(server, listTools, { origin: 'http://localhost:3000' });
    expect(allowed.status).toBe(200);
  });

  it('accepts a loopback Origin at any port, as the API does, and refuses any other unlisted one', async () => {
    const server = await serve();
    for (const origin of [`http://127.0.0.1:${String(server.port)}`, 'http://localhost:3000']) {
      expect((await post(server, listTools, { origin })).status).toBe(200);
    }
    for (const origin of ['https://evil.example', 'http://localhost.evil.example', 'null']) {
      expect((await post(server, listTools, { origin })).status).toBe(403);
    }
  });

  it('refuses a GET with 405 and Allow: POST', async () => {
    const server = await serve();
    const response = await rawRequest(server.url, 'GET', {
      accept: 'text/event-stream',
      host: `127.0.0.1:${String(server.port)}`,
    });
    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe('POST');
  });

  it('accepts a body of exactly the cap and refuses one byte more with 413', async () => {
    const server = await serve();
    const atCap = listTools + ' '.repeat(MAX_BODY_BYTES - listTools.length);
    expect((await post(server, atCap)).status).toBe(200);
    const over = await post(server, `${atCap} `);
    expect(over.status).toBe(413);
    expect(rpcError(over).message).toBe('E_CAP_EXCEEDED: the body is over 65536 bytes');
  });

  it('refuses a body that is not JSON with a parse error (400)', async () => {
    const server = await serve();
    const response = await post(server, '{"jsonrpc":');
    expect(response.status).toBe(400);
    expect(rpcError(response)).toEqual({
      code: -32700,
      message: 'E_BAD_INPUT: the body is not JSON',
    });
  });

  it('refuses a batch of two messages and answers a batch of one', async () => {
    const server = await serve();
    const two = await post(server, `[${listTools},${listTools}]`);
    expect(two.status).toBe(400);
    expect(rpcError(two)).toEqual({
      code: -32600,
      message: 'E_CAP_EXCEEDED: a batch may hold at most 1 message',
    });
    const one = await post(server, `[${listTools}]`);
    expect(one.status).toBe(200);
  });

  it('refuses an empty batch as an invalid request (400)', async () => {
    const server = await serve();
    const empty = await post(server, '[]');
    expect(empty.status).toBe(400);
    expect(rpcError(empty)).toEqual({ code: -32600, message: 'E_BAD_INPUT: an empty batch' });
  });

  it('reads and drops the body of a refused request, so the connection can be reused', async () => {
    const server = await serve();
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const body = ' '.repeat(4 * MAX_BODY_BYTES);
      const refused = await rawRequest(
        server.url,
        'POST',
        { ...MCP_POST_HEADERS, host: 'example.com' },
        body,
        agent,
      );
      expect(refused.status).toBe(403);
      const next = await rawRequest(
        server.url,
        'POST',
        { ...MCP_POST_HEADERS, host: `127.0.0.1:${String(server.port)}` },
        listTools,
        agent,
      );
      expect(next.status).toBe(200);
      expect(next.reusedSocket).toBe(true);
    } finally {
      agent.destroy();
    }
  });
});

describe('createMcpHttpHandler under faults', () => {
  function head(server: LoopbackServer, length: number): string {
    return (
      'POST /mcp HTTP/1.1\r\n' +
      `Host: 127.0.0.1:${String(server.port)}\r\n` +
      'Content-Type: application/json\r\n' +
      'Accept: application/json, text/event-stream\r\n' +
      `Content-Length: ${String(length)}\r\n\r\n`
    );
  }

  it('settles without replying when the client disconnects mid-body, and keeps serving', async () => {
    const handler = createMcpHttpHandler(fake.service);
    const handled: Promise<void>[] = [];
    let entered = (): void => undefined;
    const invoked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    listening = await listenOnLoopback((req, res) => {
      const promise = handler(req, res);
      handled.push(promise);
      entered();
      return promise;
    });
    const connection = await connectRaw(listening.port);
    connection.socket.write(`${head(listening, 1000)}{"jsonrpc":`);
    await invoked;
    connection.socket.destroy();
    expect(await connection.received).toBe('');
    await expect(handled[0]).resolves.toBeUndefined();
    expect((await post(listening, listTools)).status).toBe(200);
  });

  it('stops reading a body far over the cap and closes the connection after the 413', async () => {
    const server = await serve();
    const connection = await connectRaw(server.port);
    // The declared length is never sent: a server that read on would wait for it until timeout.
    connection.socket.write(head(server, 8 * MAX_DRAIN_BYTES));
    connection.socket.write(' '.repeat(MAX_BODY_BYTES + MAX_DRAIN_BYTES + 64 * 1024));
    const received = await connection.received;
    expect(received).toMatch(/^HTTP\/1\.1 413 /);
    expect(received.toLowerCase()).toContain('connection: close');
    expect(received).toContain('E_CAP_EXCEEDED: the body is over 65536 bytes');
  });

  it('answers a transport fault with a fixed 500, logs it, and keeps serving', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockRejectedValueOnce(
      new Error('fault at /srv/data/working.db'),
    );
    const server = await serve();
    const failed = await post(server, listTools);
    expect(failed.status).toBe(500);
    expect(rpcError(failed)).toEqual({ code: -32603, message: 'internal error' });
    expect(failed.text).not.toContain('working.db');
    expect(logged).toHaveBeenCalledWith(
      'habitat mcp: an HTTP request failed:',
      expect.objectContaining({ message: 'fault at /srv/data/working.db' }),
    );
    expect((await post(server, listTools)).status).toBe(200);
  });

  it('closes the connection on a transport fault after the response has started', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockImplementationOnce(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"jsonrpc":');
        return Promise.reject(new Error('late fault'));
      },
    );
    const server = await serve();
    await expect(post(server, listTools)).rejects.toThrow();
    expect((await post(server, listTools)).status).toBe(200);
  });

  it('sends a fixed internal error, not the text of an exception from the service', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    listening = await listenOnLoopback(
      createMcpHttpHandler({
        ...fake.service,
        status: () => {
          throw new Error('SQLITE_CORRUPT at /srv/data/snapshot.habitat');
        },
      }),
    );
    const response = await post(
      listening,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'habitat_status', arguments: {} },
      }),
    );
    expect(JSON.parse(response.text)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32603, message: 'internal error' },
    });
  });
});

describe('reachabilityError', () => {
  it('refuses a request with no Host header', () => {
    expect(reachabilityError(undefined, undefined, 8787, {})?.message).toBe(
      'host "" is not served here; add it to HABITAT_ALLOWED_HOSTS to allow it',
    );
  });

  it('checks a loopback Host against the local port, and at any port when it is unknown', () => {
    expect(reachabilityError('localhost:8787', undefined, 8787, {})).toBeNull();
    expect(reachabilityError('localhost:8788', undefined, 8787, {})).not.toBeNull();
    expect(reachabilityError('localhost:8788', undefined, undefined, {})).toBeNull();
    expect(reachabilityError('habitat:8787', undefined, undefined, {})).not.toBeNull();
    expect(
      reachabilityError('Habitat:8787', undefined, undefined, { allowedHosts: ['habitat:8787'] }),
    ).toBeNull();
  });
});
