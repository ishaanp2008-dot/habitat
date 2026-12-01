import { afterEach, describe, expect, it } from 'vitest';
import { ErrorCode } from '../contracts/errors.ts';
import { createApp } from './app.ts';
import {
  HEADERS_TIMEOUT_MS,
  MAX_CONNECTIONS,
  REQUEST_TIMEOUT_MS,
  start,
  type RunningServer,
  type StartOptions,
} from './server.ts';
import { FakeService, loopbackGet as get } from './testing.ts';
const running: RunningServer[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
});

async function serve(options: Partial<StartOptions> = {}): Promise<RunningServer> {
  const result = await start({ app: createApp(new FakeService()), port: 0, ...options });
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  running.push(result.value);
  return result.value;
}

describe('start', () => {
  it('binds loopback only by default and serves /healthz on a random port', async () => {
    const server = await serve();
    // host is the address the socket reports, so listening on every interface would show here.
    expect(server.host).toBe('127.0.0.1');
    expect(server.port).toBeGreaterThan(0);
    expect(server.url).toBe(`http://127.0.0.1:${String(server.port)}`);
    const reply = await get(server.port, '/healthz');
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ status: 'ok' });
  });

  it('enforces the request timeout, header timeout and connection cap', async () => {
    const server = await serve();
    expect(server.limits).toEqual({
      requestTimeout: REQUEST_TIMEOUT_MS,
      headersTimeout: HEADERS_TIMEOUT_MS,
      maxConnections: MAX_CONNECTIONS,
    });
    expect([REQUEST_TIMEOUT_MS, HEADERS_TIMEOUT_MS, MAX_CONNECTIONS]).toEqual([
      30_000, 10_000, 256,
    ]);
  });

  it('refuses a loopback Host at another port, before the app runs', async () => {
    const server = await serve();
    const reply = await get(server.port, '/healthz', {
      host: `localhost:${String(server.port + 1)}`,
    });
    expect(reply.status).toBe(403);
    expect(reply.headers['content-type']).toBe('application/problem+json');
    expect(JSON.parse(reply.body)).toMatchObject({ code: ErrorCode.E_BAD_INPUT });
  });

  it('serves a listed Host', async () => {
    const allowedHosts = ['habitat:8787'];
    const server = await serve({
      app: createApp(new FakeService(), { allowedHosts }),
      allowedHosts,
    });
    expect((await get(server.port, '/healthz', { host: 'habitat:8787' })).status).toBe(200);
  });

  it('sends /mcp to the MCP handler and everything else to the app', async () => {
    const seen: string[] = [];
    const server = await serve({
      mcp: (req, res) => {
        seen.push(`${req.method ?? ''} ${req.url ?? ''}`);
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('mcp');
      },
    });
    expect((await get(server.port, '/mcp?x=1', {}, 'POST')).body).toBe('mcp');
    expect((await get(server.port, '/healthz')).status).toBe(200);
    expect(seen).toEqual(['POST /mcp?x=1']);
  });

  it('sends an absolute-form /mcp request target to the MCP handler', async () => {
    const seen: string[] = [];
    const server = await serve({
      mcp: (req, res) => {
        seen.push(req.url ?? '');
        res.end('mcp');
      },
    });
    const target = `http://127.0.0.1:${String(server.port)}/mcp`;
    expect((await get(server.port, target, {}, 'POST')).body).toBe('mcp');
    expect(seen).toEqual([target]);
  });

  it('a request target that is not a URL goes to the app, not the MCP handler', async () => {
    const seen: string[] = [];
    const server = await serve({
      mcp: (_req, res) => {
        seen.push('called');
        res.end('mcp');
      },
    });
    const reply = await get(server.port, 'http://[/mcp', {}, 'POST');
    expect(reply.body).not.toBe('mcp');
    expect(seen).toEqual([]);
  });

  it('a failing MCP handler is not reported as a snapshot read failure', async () => {
    const server = await serve({ mcp: () => Promise.reject(new Error('bug')) });
    const reply = await get(server.port, '/mcp', {}, 'POST');
    expect(JSON.parse(reply.body)).toMatchObject({
      code: ErrorCode.E_STORE,
      detail: 'E_STORE: the server could not answer this request',
    });
  });

  it('guards /mcp with the same reach check', async () => {
    const seen: string[] = [];
    const server = await serve({
      mcp: (_req, res) => {
        seen.push('called');
        res.end();
      },
    });
    const reply = await get(server.port, '/mcp', { origin: 'https://evil.example' }, 'POST');
    expect(reply.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('a failing MCP handler gives a 500 problem without its message and is reported', async () => {
    const errors: unknown[] = [];
    const server = await serve({
      mcp: () => Promise.reject(new Error('secret detail')),
      onError: (error) => errors.push(error),
    });
    const reply = await get(server.port, '/mcp', {}, 'POST');
    expect(reply.status).toBe(500);
    expect(reply.body).not.toContain('secret detail');
    expect(errors).toHaveLength(1);
  });

  it('without an MCP handler /mcp is an unknown route of the app', async () => {
    const server = await serve();
    expect((await get(server.port, '/mcp')).status).toBe(404);
  });

  it('a port in use is E_BAD_INPUT, not a throw', async () => {
    const first = await serve();
    const second = await start({ app: createApp(new FakeService()), port: first.port });
    expect(second.ok).toBe(false);
    expect(second.ok ? null : second.error.code).toBe(ErrorCode.E_BAD_INPUT);
  });

  it('close stops the server', async () => {
    const result = await start({ app: createApp(new FakeService()), port: 0 });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    await result.value.close();
    await expect(get(result.value.port, '/healthz')).rejects.toThrow();
  });

  it('closing a closed server rejects', async () => {
    const result = await start({ app: createApp(new FakeService()), port: 0 });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    await result.value.close();
    await expect(result.value.close()).rejects.toThrow();
  });

  it('an MCP handler that fails after sending headers has its connection cut', async () => {
    const errors: unknown[] = [];
    const server = await serve({
      mcp: (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial');
        return Promise.reject(new Error('late failure'));
      },
      onError: (error) => errors.push(error),
    });
    await expect(get(server.port, '/mcp', {}, 'POST')).rejects.toThrow();
    expect(errors).toHaveLength(1);
  });
});
