import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serializeEnvelope } from '../../../src/answer/serialize.ts';
import { PINNED_CACHE_CONTROL, UNPINNED_CACHE_CONTROL } from '../../../src/api/app.ts';
import type { OpenedSnapshot } from '../../../src/api/command.ts';
import { loopbackGet, type LoopbackReply } from '../../../src/api/testing.ts';
import { openServed } from '../../../src/cli/compose.ts';
import { run } from '../../../src/cli/main.ts';
import { memoryIo, type MemoryIo } from '../../../src/cli/testing.ts';
import { factsInput, passageInput } from '../../../src/contracts/tools.ts';
import { MCP_POST_HEADERS } from '../../../src/mcp/testing.ts';
import {
  buildDemoSnapshot,
  DEMO_SNAPSHOT_ID,
  repoRoot,
  type DemoSnapshot,
} from './demo-snapshot.ts';

// `habitat serve` runs in-process on a random loopback port over the demo snapshot. Its answers
// are compared byte for byte with the same snapshot read through the composition root directly.
let demo: DemoSnapshot;
let direct: OpenedSnapshot;
let stop: AbortController;
let exit: Promise<number>;
let io: MemoryIo;
let port: number;

async function listeningPort(read: () => string): Promise<number> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(read());
    if (match !== null) {
      return Number(match[1]);
    }
    await delay(10);
  }
  throw new Error(`serve did not start: ${read()}`);
}

beforeAll(async () => {
  demo = await buildDemoSnapshot();
  const opened = await openServed(demo.path, {});
  if (!opened.ok) {
    throw new Error(opened.error.message);
  }
  direct = opened.value;
  stop = new AbortController();
  io = memoryIo(repoRoot, {}, stop.signal);
  exit = run(['serve', '--snapshot', demo.path, '--port', '0'], io);
  port = await listeningPort(() => io.out() + io.err());
});

afterAll(async () => {
  stop.abort();
  expect(await exit).toBe(0);
  direct.close();
  demo.remove();
});

const factsPath = '/v1/facts?entities=AAPL&metrics=revenue&periods=FY2023';

function expectedFacts(): string {
  const answer = direct.service.facts(
    factsInput.parse({ entities: ['AAPL'], metrics: ['revenue'], periods: ['FY2023'] }),
  );
  if (!answer.ok) {
    throw new Error(answer.error.message);
  }
  return serializeEnvelope(answer.value);
}

function postMcp(body: object, extra: Record<string, string> = {}): Promise<LoopbackReply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: { ...MCP_POST_HEADERS, host: `127.0.0.1:${String(port)}`, ...extra },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

describe('habitat serve over the demo snapshot', () => {
  it('/v1/facts returns the envelope bytes the service gives for the same question', async () => {
    const reply = await loopbackGet(port, factsPath);
    expect(reply.status).toBe(200);
    expect(reply.body).toBe(expectedFacts());
    expect(reply.headers['cache-control']).toBe(UNPINNED_CACHE_CONTROL);
  });

  it('/v1/passages returns the envelope bytes the service gives for the same citation', async () => {
    const reply = await loopbackGet(
      port,
      '/v1/passages?citation=12%20CFR%201026.43&valid=2021-02-28',
    );
    const answer = direct.service.passage(
      passageInput.parse({ citation: '12 CFR 1026.43', valid: '2021-02-28' }),
    );
    expect(answer.ok && reply.body).toBe(answer.ok && serializeEnvelope(answer.value));
  });

  it('names the code of a service error once in the problem detail', async () => {
    const reply = await loopbackGet(port, '/v1/passages?citation=foo');
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body)).toMatchObject({
      code: 'E_BAD_CITATION',
      detail: 'E_BAD_CITATION: "foo" is not a CFR section citation such as 12 CFR 1026.43.',
    });
  });

  it('names every route, /mcp included, in the 404 for an unknown path', async () => {
    const reply = await loopbackGet(port, '/v2/facts');
    expect(reply.status).toBe(404);
    expect((JSON.parse(reply.body) as { detail: string }).detail).toBe(
      'E_BAD_INPUT: no such route; the routes are /v1/facts, /v1/search, /v1/passages, /v1/history, /v1/status, /healthz and /mcp (MCP over Streamable HTTP, POST)',
    );
  });

  it('gives the same request the same ETag and answers a matching If-None-Match with 304', async () => {
    const first = await loopbackGet(port, factsPath);
    const second = await loopbackGet(port, factsPath);
    const tag = first.headers.etag;
    expect(tag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(second.headers.etag).toBe(tag);
    const revalidated = await loopbackGet(port, factsPath, { 'if-none-match': tag ?? '' });
    expect(revalidated.status).toBe(304);
    expect(revalidated.body).toBe('');
  });

  it('marks a request pinned to the served snapshot immutable, with the same body', async () => {
    const pinned = await loopbackGet(
      port,
      `${factsPath}&snapshot=${DEMO_SNAPSHOT_ID.slice(0, 12)}`,
    );
    expect(pinned.status).toBe(200);
    expect(pinned.headers['cache-control']).toBe(PINNED_CACHE_CONTROL);
    expect(pinned.body).toBe(expectedFacts());
    const other = await loopbackGet(port, `${factsPath}&snapshot=${'0'.repeat(12)}`);
    expect(other.status).toBe(404);
  });

  it('serves MCP at /mcp on the same port', async () => {
    const reply = await postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(reply.status).toBe(200);
    const body = JSON.parse(reply.body) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((tool) => tool.name)).toEqual([
      'habitat_search',
      'habitat_facts',
      'habitat_passage',
      'habitat_history',
      'habitat_status',
    ]);
  });

  it('applies one Host and Origin rule to /v1 and /mcp', async () => {
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    for (const [origin, status] of [
      ['http://localhost:3000', 200],
      ['https://evil.example', 403],
    ] as const) {
      const api = await loopbackGet(port, '/v1/status', { origin });
      const mcp = await postMcp(list, { origin });
      expect([api.status, mcp.status]).toEqual([status, status]);
    }
  });

  it('reports in /v1/status that search is lexical and why', async () => {
    const reply = await loopbackGet(port, '/v1/status');
    const status = JSON.parse(reply.body) as { snapshot: string; dense: unknown };
    expect(status.snapshot).toBe(DEMO_SNAPSHOT_ID);
    expect(status.dense).toEqual({
      available: false,
      reason: 'no model directory is configured (HABITAT_MODEL_DIR)',
    });
  });
});
