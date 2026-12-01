import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderCompact, renderStatus } from '../../../src/answer/compact.ts';
import { serializeEnvelope } from '../../../src/answer/serialize.ts';
import type { OpenedSnapshot } from '../../../src/api/command.ts';
import { openServed } from '../../../src/cli/compose.ts';
import type { Envelope } from '../../../src/contracts/envelope.ts';
import type { HabitatError } from '../../../src/contracts/errors.ts';
import { factsInput, passageInput, TOOLS } from '../../../src/contracts/tools.ts';
import type { Result } from '../../../src/core/result.ts';
import { FixedDate, resultText } from '../../../src/mcp/testing.ts';
import {
  buildDemoSnapshot,
  DEMO_SNAPSHOT_ID,
  mainEntry,
  repoRoot,
  type DemoSnapshot,
} from './demo-snapshot.ts';

// `habitat mcp` runs as a child process over the demo snapshot and the official SDK client talks
// to it over stdio. Its structured results must be the envelopes the service gives for the same
// questions, and its text the compact rendering of them.
let demo: DemoSnapshot;
let direct: OpenedSnapshot;

beforeAll(async () => {
  demo = await buildDemoSnapshot();
  const opened = await openServed(demo.path, {});
  if (!opened.ok) {
    throw new Error(opened.error.message);
  }
  direct = opened.value;
});

afterAll(() => {
  direct.close();
  demo.remove();
});

// The SDK client times requests with Date.now, which the test guard blocks in this process.
beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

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

function envelope(result: Result<Envelope, HabitatError>): Envelope {
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

async function withClient(use: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ name: 'habitat-e2e', version: '0.1' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [mainEntry, 'mcp', '--snapshot', demo.path],
      cwd: repoRoot,
      env: childEnv(),
      stderr: 'pipe',
    }),
  );
  try {
    await use(client);
  } finally {
    await client.close();
  }
}

describe('habitat mcp over stdio with the SDK client', () => {
  it('lists the five tools and answers facts and passages as the service does', async () => {
    await withClient(async (client) => {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));

      const factsArgs = {
        entities: ['AAPL'],
        metrics: ['operating_cash_flow'],
        periods: ['Q2 2023'],
      };
      const facts = (await client.callTool({
        name: 'habitat_facts',
        arguments: factsArgs,
      })) as CallToolResult;
      const expectedFacts = envelope(direct.service.facts(factsInput.parse(factsArgs)));
      expect(facts.isError).toBeUndefined();
      expect(JSON.stringify(facts.structuredContent)).toBe(serializeEnvelope(expectedFacts));
      expect(resultText(facts)).toBe(renderCompact(expectedFacts));
      expect(resultText(facts).split('\n')[1]).toMatch(
        /^AAPL operating_cash_flow Q2 FY2023 \(2023-01-01\.\.2023-04-01\) = 28560000000 USD/,
      );

      const passageArgs = { citation: '12 CFR 1026.43', valid: '2021-03-01' };
      const passage = (await client.callTool({
        name: 'habitat_passage',
        arguments: passageArgs,
      })) as CallToolResult;
      const expectedPassage = envelope(direct.service.passage(passageInput.parse(passageArgs)));
      expect(JSON.stringify(passage.structuredContent)).toBe(serializeEnvelope(expectedPassage));
      expect(resultText(passage)).toBe(renderCompact(expectedPassage));
      expect(resultText(passage).split('\n')[1]).toMatch(
        /^12 CFR 1026\.43 \| in force 2021-03-01\.\./,
      );
    });
  });

  it('serves status with no check time and the compact status text', async () => {
    await withClient(async (client) => {
      const status = (await client.callTool({
        name: 'habitat_status',
        arguments: {},
      })) as CallToolResult;
      const served = status.structuredContent as { snapshot: string; sources: unknown[] };
      expect(served.snapshot).toBe(DEMO_SNAPSHOT_ID);
      const expected = direct.service.status();
      expect(expected.ok && resultText(status)).toBe(expected.ok && renderStatus(expected.value));
      expect(resultText(status)).toContain(
        'dense search: unavailable (no model directory is configured (HABITAT_MODEL_DIR))',
      );
    });
  });

  it('refuses a call pinned to another snapshot with the code written once', async () => {
    await withClient(async (client) => {
      const other = '0'.repeat(12);
      const refused = (await client.callTool({
        name: 'habitat_facts',
        arguments: {
          entities: ['AAPL'],
          metrics: ['revenue'],
          periods: ['FY2023'],
          snapshot: other,
        },
      })) as CallToolResult;
      expect(refused.isError).toBe(true);
      expect(resultText(refused)).toBe(
        `E_SNAPSHOT_NOT_FOUND: this server does not serve snapshot ${other}; omit snapshot to read the one it serves.`,
      );
    });
  });
});
