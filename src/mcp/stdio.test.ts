import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { JSONRPCMessageSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOLS } from '../contracts/tools.ts';
import { serveStdio } from './stdio.ts';
import {
  FAKE_SNAPSHOT,
  FixedDate,
  MISSING_SNAPSHOT,
  VALID_CALLS,
  fakeService,
  resultText,
} from './testing.ts';

// These tests start `habitat mcp` over the fake service in a child process (fake-stdio.ts), so
// stdin and stdout are real pipes, as they are for an agent client.
const entry = fileURLToPath(new URL('./fake-stdio.ts', import.meta.url));
const args = [entry, '--snapshot', 'fake.habitat'];
const golden = readFileSync(new URL('./tools-list.golden.txt', import.meta.url), 'utf8').trimEnd();

// The stdio client passes the server only the variables it is given, plus a short default list.
function childEnv(): Record<string, string> {
  const env: Record<string, string> = { ANTHROPIC_API_KEY: 'disabled' };
  for (const name of ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR']) {
    const value = process.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}

beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Exchange {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

/** Sends `requests` one line each, waits for a response to every id, then closes stdin. */
function exchange(requests: readonly object[]): Promise<Exchange> {
  const ids = new Set(requests.flatMap((request) => ('id' in request ? [request.id] : [])));
  const child = spawn(process.execPath, args, { env: childEnv(), stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    for (const line of stdout.split('\n').slice(0, -1)) {
      // A line that is not JSON is left for the test's assertions to report.
      if (line.startsWith('{')) {
        ids.delete((JSON.parse(line) as { id?: unknown }).id);
      }
    }
    if (ids.size === 0) {
      child.stdin.end();
    }
  });
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  for (const request of requests) {
    child.stdin.write(`${JSON.stringify(request)}\n`);
  }
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode) => {
      resolve({ stdout, stderr, exitCode });
    });
  });
}

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'habitat-dev', version: '0.1' },
  },
};

describe('habitat mcp over stdio', () => {
  it('writes only protocol messages to stdout, even when the service logs', async () => {
    const result = await exchange([
      initialize,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'habitat_search', arguments: { query: 'revenue' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'habitat_facts', arguments: { entities: [] } },
      },
    ]);
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.split('\n');
    expect(lines.pop()).toBe('');
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      expect(JSONRPCMessageSchema.safeParse(JSON.parse(line)).success).toBe(true);
    }
    expect(result.stdout).not.toContain('fake search called');
    expect(result.stderr).toContain('fake search called');
  });

  it('serves the golden tools/list bytes, as HTTP does', async () => {
    const result = await exchange([initialize, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
    expect(result.stdout.split('\n')[1]).toBe(`{"result":${golden},"jsonrpc":"2.0","id":2}`);
  });

  it('lists the tools and answers each one through the SDK client', async () => {
    const client = new Client({ name: 'habitat-dev', version: '0.1' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args,
        env: childEnv(),
        stderr: 'pipe',
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
      for (const { tool, method, args: input, received } of VALID_CALLS) {
        const result = (await client.callTool({ name: tool, arguments: input })) as CallToolResult;
        expect(result.isError).toBeUndefined();
        const answer = result.structuredContent as {
          snapshot: string;
          hits?: { ref: string; text: string }[];
        };
        expect(answer.snapshot).toBe(FAKE_SNAPSHOT);
        if (received !== undefined) {
          expect(answer.hits?.[0]).toMatchObject({ ref: method, text: JSON.stringify(received) });
        }
      }

      const invalid = (await client.callTool({
        name: 'habitat_passage',
        arguments: { citation: '12 CFR 1026.43', valid: 'yesterday' },
      })) as CallToolResult;
      expect(invalid.isError).toBe(true);
      expect(resultText(invalid)).toMatch(/^E_BAD_INPUT: habitat_passage: valid: /);

      const failed = (await client.callTool({
        name: 'habitat_facts',
        arguments: { entities: ['A'], metrics: ['m'], periods: ['p'], snapshot: MISSING_SNAPSHOT },
      })) as CallToolResult;
      expect(failed.isError).toBe(true);
      expect(resultText(failed)).toBe(
        `E_SNAPSHOT_NOT_FOUND: no served snapshot matches ${MISSING_SNAPSHOT}`,
      );
    } finally {
      await client.close();
    }
  });
}, 30_000);

describe('serveStdio', () => {
  it('stops serving when stdin closes without ending, as a killed parent leaves it', async () => {
    const stdin = new PassThrough();
    const serving = serveStdio(
      fakeService().service,
      {},
      {
        stdin,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      },
    );
    stdin.destroy();
    await expect(serving).resolves.toBeUndefined();
  });

  it('ends at once on a stdin destroyed before serving starts, as a stop signal can leave it', async () => {
    const stdin = new PassThrough();
    stdin.destroy();
    // Let the close event pass, so only the destroyed state can end serving.
    await new Promise((resolve) => setImmediate(resolve));
    const streams = { stdin, stdout: new PassThrough(), stderr: new PassThrough() };
    await expect(serveStdio(fakeService().service, {}, streams)).resolves.toBeUndefined();
  });
});
