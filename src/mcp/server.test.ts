import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ErrorCode } from '../contracts/errors.ts';
import type { IsoTimestamp } from '../contracts/ids.ts';
import type { AnswerService } from '../contracts/service.ts';
import { TOOLS } from '../contracts/tools.ts';
import { err, ok } from '../core/result.ts';
import {
  MAX_ISSUE_LENGTH,
  buildMcpServer,
  envelopeOutput,
  errorText,
  inputError,
  statusOutput,
  type McpServerOptions,
} from './server.ts';
import {
  FAKE_CHECKED_AT,
  FAKE_SNAPSHOT,
  FixedDate,
  MISSING_SNAPSHOT,
  MISSING_SNAPSHOT_ERROR,
  VALID_CALLS,
  fakeService,
  fakeStatus,
  resultText,
} from './testing.ts';

const opened: (() => Promise<void>)[] = [];

beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
});

afterEach(async () => {
  for (const close of opened.splice(0)) {
    await close();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function connect(service: AnswerService, options?: McpServerOptions): Promise<Client> {
  const server = buildMcpServer(service, options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'habitat-dev', version: '0.1' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  opened.push(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

async function call(client: Client, name: string, args: unknown): Promise<CallToolResult> {
  return (await client.callTool({
    name,
    arguments: args as Record<string, unknown>,
  })) as CallToolResult;
}

describe('buildMcpServer tools/list', () => {
  it('declares tools whose list never changes while the server runs', async () => {
    const client = await connect(fakeService().service);
    expect(client.getServerCapabilities()?.tools).toEqual({ listChanged: false });
  });

  it('lists the five tools of TOOLS in their order, with their descriptions', async () => {
    const client = await connect(fakeService().service);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => [tool.name, tool.description])).toEqual(
      TOOLS.map((tool) => [tool.name, tool.description]),
    );
  });

  it('declares every tool read-only and closed-world, with input and output schemas', async () => {
    const client = await connect(fakeService().service);
    const { tools } = await client.listTools();
    for (const [index, tool] of tools.entries()) {
      const definition = TOOLS[index];
      expect(tool.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
      expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(
        Object.keys(definition?.inputSchema.shape ?? {}),
      );
      const output = tool.name === 'habitat_status' ? statusOutput : envelopeOutput;
      expect(tool.outputSchema?.required).toEqual(Object.keys(output.shape));
    }
  });
});

describe('buildMcpServer tools/call', () => {
  it.each(VALID_CALLS)(
    '$tool calls $method once with the validated input, defaults filled in',
    async ({ tool, method, args, received }) => {
      const fake = fakeService();
      const client = await connect(fake.service);
      const result = await call(client, tool, args);
      expect(result.isError).toBeUndefined();
      expect(fake.calls).toEqual([{ method, input: received }]);
    },
  );

  it.each(VALID_CALLS)(
    '$tool returns the answer as structuredContent and its JSON text by default',
    async ({ tool, args }) => {
      const client = await connect(fakeService().service);
      await client.listTools();
      const result = await call(client, tool, args);
      const answer = result.structuredContent;
      const output = tool === 'habitat_status' ? statusOutput : envelopeOutput;
      expect(output.safeParse(answer).success).toBe(true);
      expect(resultText(result)).toBe(JSON.stringify(answer));
    },
  );

  it('puts the text of the render functions passed in, not JSON, in content', async () => {
    const client = await connect(fakeService().service, {
      renderEnvelope: (envelope) => `envelope from ${envelope.hits[0]?.ref ?? ''}`,
      renderStatus: (status) => `status of ${status.snapshot.slice(0, 12)}`,
    });
    expect(resultText(await call(client, 'habitat_facts', VALID_CALLS[1].args))).toBe(
      'envelope from facts',
    );
    expect(resultText(await call(client, 'habitat_status', {}))).toBe('status of aaaaaaaaaaaa');
  });

  it('returns a service error as an isError result led by its stable code', async () => {
    const client = await connect(fakeService().service);
    const result = await call(client, 'habitat_search', {
      query: 'revenue',
      snapshot: MISSING_SNAPSHOT,
    });
    expect(result).toEqual({
      content: [{ type: 'text', text: errorText(MISSING_SNAPSHOT_ERROR) }],
      isError: true,
    });
    expect(resultText(result)).toMatch(/^E_SNAPSHOT_NOT_FOUND: /);
  });

  it.each([
    ['an empty query', 'habitat_search', { query: '' }],
    ['an unknown argument', 'habitat_search', { query: 'x', page: 2 }],
    [
      'a date that does not exist',
      'habitat_passage',
      { citation: '1 CFR 1.1', valid: '2023-02-30' },
    ],
    ['both citation and id', 'habitat_passage', { citation: '1 CFR 1.1', id: 'a'.repeat(64) }],
    ['a cell without a period', 'habitat_history', { entity: 'AAPL', metric: 'revenue' }],
    ['a missing argument object', 'habitat_facts', undefined],
  ])('refuses %s with E_BAD_INPUT and never calls the service', async (_, tool, args) => {
    const fake = fakeService();
    const client = await connect(fake.service);
    const result = await call(client, tool, args);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toMatch(new RegExp(`^E_BAD_INPUT: ${tool}: `));
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ['k over 50', 'habitat_search', { query: 'x', k: 51 }],
    ['a query over 512 characters', 'habitat_search', { query: 'x'.repeat(513) }],
    ['max_tokens over 8000', 'habitat_passage', { citation: '1 CFR 1.1', max_tokens: 8001 }],
    [
      'more than 200 cells',
      'habitat_facts',
      { entities: ['A', 'B', 'C'], metrics: ['m1', 'm2', 'm3'], periods: Array(23).fill('FY2023') },
    ],
  ])('refuses %s with E_CAP_EXCEEDED and never calls the service', async (_, tool, args) => {
    const fake = fakeService();
    const client = await connect(fake.service);
    const result = await call(client, tool, args);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toMatch(new RegExp(`^E_CAP_EXCEEDED: ${tool}: `));
    expect(fake.calls).toEqual([]);
  });

  it('refuses an unknown tool with E_BAD_INPUT, naming the tools there are', async () => {
    const client = await connect(fakeService().service);
    const result = await call(client, 'habitat_sql', {});
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe(
      'E_BAD_INPUT: unknown tool "habitat_sql"; the tools are habitat_search, habitat_facts, ' +
        'habitat_passage, habitat_history, habitat_status',
    );
  });

  it('logs a service that throws, sends only a fixed internal error, and keeps serving', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { service } = fakeService();
    const client = await connect({
      ...service,
      facts: () => {
        throw new Error('store fault');
      },
    });
    const error = await internalError(call(client, 'habitat_facts', VALID_CALLS[1].args));
    expect(error.message).not.toContain('store fault');
    expect(logged).toHaveBeenCalledWith(
      'habitat mcp: habitat_facts failed:',
      expect.objectContaining({ message: 'store fault' }),
    );
    expect((await call(client, 'habitat_status', {})).isError).toBeUndefined();
  });

  it('treats a render function that throws as a fault, as it does the service', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const client = await connect(fakeService().service, {
      renderStatus: () => {
        throw new Error('render fault');
      },
    });
    const error = await internalError(call(client, 'habitat_status', {}));
    expect(error.message).not.toContain('render fault');
    expect(logged).toHaveBeenCalledOnce();
  });

  it('answers a call whose arguments field is omitted as if it were empty', async () => {
    const fake = fakeService();
    const client = await connect(fake.service);
    const result = (await client.callTool({ name: 'habitat_status' })) as CallToolResult;
    expect(result.isError).toBeUndefined();
    expect(fake.calls).toEqual([{ method: 'status', input: undefined }]);
  });
});

describe('buildMcpServer habitat_status', () => {
  it('returns an error from the service as it is, whatever snapshot is pinned', async () => {
    const failure = { code: ErrorCode.E_STORE, message: 'the status could not be read' };
    const client = await connect({ ...fakeService().service, status: () => err(failure) });
    for (const args of [{}, { snapshot: FAKE_SNAPSHOT.slice(0, 12) }]) {
      expect(resultText(await call(client, 'habitat_status', args))).toBe(errorText(failure));
    }
  });

  it('refuses a snapshot it does not serve with E_SNAPSHOT_NOT_FOUND', async () => {
    const client = await connect(fakeService().service);
    const result = await call(client, 'habitat_status', { snapshot: MISSING_SNAPSHOT });
    expect(result).toEqual({
      content: [{ type: 'text', text: errorText(MISSING_SNAPSHOT_ERROR) }],
      isError: true,
    });
  });

  it.each([12, 64])(
    'answers for the served snapshot named by its first %i characters',
    async (n) => {
      const client = await connect(fakeService().service);
      const result = await call(client, 'habitat_status', { snapshot: FAKE_SNAPSHOT.slice(0, n) });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ snapshot: FAKE_SNAPSHOT });
    },
  );

  it('carries no check time: the same bytes whatever checkedAt the service reports', async () => {
    const results: CallToolResult[] = [];
    const times = [FAKE_CHECKED_AT, '2027-06-01T08:30:00.000Z' as IsoTimestamp, null];
    for (const checkedAt of times) {
      const status = fakeStatus();
      const sources = status.sources.map((source) => ({ ...source, checkedAt }));
      const client = await connect({
        ...fakeService().service,
        status: () => ok({ ...status, sources }),
      });
      results.push(await call(client, 'habitat_status', {}));
    }
    expect(results).toHaveLength(times.length);
    expect(results[0]?.structuredContent).toMatchObject({
      sources: [{ source: 'sec', checkedAt: null }],
    });
    expect(new Set(results.map(resultText)).size).toBe(1);
    expect(new Set(results.map((result) => JSON.stringify(result.structuredContent))).size).toBe(1);
  });
});

// The SDK client rethrows a JSON-RPC error as an McpError whose message is "MCP error <code>: "
// followed by the message the server sent.
async function internalError(pending: Promise<unknown>): Promise<McpError> {
  const error = await pending.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(McpError);
  const mcpError = error as McpError;
  expect(mcpError.code).toBe(-32603);
  expect(mcpError.message).toBe('MCP error -32603: internal error');
  return mcpError;
}

describe('inputError', () => {
  it('names the path of every issue on one line', () => {
    const schema = z.strictObject({ a: z.string(), b: z.object({ c: z.int() }) });
    const parsed = schema.safeParse({ a: 1, b: { c: 'x' } });
    expect(parsed.success).toBe(false);
    const error = inputError('habitat_search', parsed.error?.issues ?? []);
    expect(error.code).toBe('E_BAD_INPUT');
    expect(error.message).toMatch(/^habitat_search: a: .+; b\.c: .+$/);
    expect(error.message).not.toContain('\n');
  });

  it('keeps an issue that quotes a client-chosen key on one line, cut to a bounded length', () => {
    const key = `a\nb${'x'.repeat(1000)}`;
    const parsed = TOOLS[0].inputSchema.safeParse({ query: 'x', [key]: 1 });
    const { message } = inputError('habitat_search', parsed.error?.issues ?? []);
    expect(message).not.toMatch(/[\r\n]/);
    expect(message).toContain('a b');
    expect(message).toMatch(/\.\.\.$/);
    expect(message).toHaveLength('habitat_search: '.length + MAX_ISSUE_LENGTH + '...'.length);
  });

  it('is E_CAP_EXCEEDED when any issue is too_big, even beside other issues', () => {
    const parsed = z
      .strictObject({ a: z.string(), b: z.string().max(1) })
      .safeParse({ a: 1, b: 'long' });
    expect(inputError('habitat_facts', parsed.error?.issues ?? []).code).toBe('E_CAP_EXCEEDED');
  });

  it('omits the path of a whole-object issue', () => {
    const parsed = TOOLS[2].inputSchema.safeParse({});
    expect(inputError('habitat_passage', parsed.error?.issues ?? []).message).toBe(
      'habitat_passage: give exactly one of citation and id',
    );
  });
});
