import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateTokens } from '../core/tokens.ts';
import { createMcpHttpHandler } from './http.ts';
import {
  FixedDate,
  MCP_POST_HEADERS,
  fakeService,
  listenOnLoopback,
  rawRequest,
  type LoopbackServer,
} from './testing.ts';

// The golden file holds the `result` of tools/list exactly as the server writes it, plus a final
// newline. Every agent session starts by paying for these bytes, and the SDK rebuilds them from
// zod on every request, so an upgrade of the SDK or zod can change them without any code change
// here. If this test fails after such an upgrade, read the diff, check that the new definitions
// are still right, and replace the file with the bytes received.
const golden = readFileSync(new URL('./tools-list.golden.txt', import.meta.url), 'utf8');

let listening: LoopbackServer | undefined;

beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
});

afterEach(async () => {
  await listening?.close();
  listening = undefined;
  vi.unstubAllGlobals();
});

async function toolsListResult(): Promise<string> {
  listening = await listenOnLoopback(createMcpHttpHandler(fakeService().service));
  const response = await rawRequest(
    listening.url,
    'POST',
    { ...MCP_POST_HEADERS, host: `127.0.0.1:${String(listening.port)}` },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  );
  const body = JSON.parse(response.text) as { result: unknown };
  const result = JSON.stringify(body.result);
  // Re-serializing must give back the bytes on the wire, or the golden would pin something else.
  expect(response.text).toContain(`"result":${result}`);
  return result;
}

describe('tools/list bytes', () => {
  it('are exactly the golden bytes', async () => {
    expect(`${await toolsListResult()}\n`).toBe(golden);
  });

  it('are 9,110 bytes, an estimated 3,285 tokens in full', async () => {
    const result = await toolsListResult();
    expect(Buffer.byteLength(result, 'utf8')).toBe(9110);
    expect(estimateTokens(result)).toBe(3285);
  });

  it('show a model 4,073 bytes, an estimated 1,472 tokens, as name, description and input schema', async () => {
    // What a model is charged for when a client passes the tools on as model tool definitions;
    // output schemas and annotations stay with the client.
    const { tools } = JSON.parse(await toolsListResult()) as {
      tools: { name: string; description: string; inputSchema: unknown }[];
    };
    const shown = tools
      .map((tool) =>
        JSON.stringify({
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema,
        }),
      )
      .join('');
    expect(Buffer.byteLength(shown, 'utf8')).toBe(4073);
    expect(estimateTokens(shown)).toBe(1472);
  });
});
