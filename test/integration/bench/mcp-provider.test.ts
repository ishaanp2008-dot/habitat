import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpToolProvider } from '../../../src/agent/mcp-provider.ts';
import { mcpServerCommand } from '../../../src/bench/processes.ts';
import { TOOLS } from '../../../src/contracts/tools.ts';
import { FixedDate } from '../../../src/mcp/testing.ts';
import { buildDemoSnapshot, repoRoot, type DemoSnapshot } from '../e2e/demo-snapshot.ts';

// The habitat arm's provider against a real `habitat mcp` child process over stdio.
let demo: DemoSnapshot;
let tick = 0;
const clock = { nowMs: (): number => (tick += 5) };

beforeAll(async () => {
  demo = await buildDemoSnapshot();
}, 60_000);

afterAll(() => {
  demo.remove();
});

beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function env(): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: process.env.TEMP,
    ANTHROPIC_API_KEY: 'x',
  };
}

describe('McpToolProvider', () => {
  it('lists the tools once, returns compact text only, and times every call', async () => {
    const connected = await McpToolProvider.connect(
      mcpServerCommand({ cwd: repoRoot, env: env() }, demo.path),
      clock,
    );
    if (!connected.ok) {
      throw new Error(connected.error.message);
    }
    const provider = connected.value;
    try {
      expect(provider.tools().map((tool) => tool.name)).toEqual(TOOLS.map((tool) => tool.name));
      expect(provider.tools()).toBe(provider.tools());
      const facts = await provider.call('habitat_facts', {
        entities: ['AAPL'],
        metrics: ['revenue'],
        periods: ['FY2023'],
      });
      expect(facts.isError).toBe(false);
      expect(facts.text.split('\n')[1]).toMatch(
        /^AAPL revenue FY2023 \(2022-09-25\.\.2023-09-30\) = 383285000000 USD/,
      );
      expect(facts.text).not.toContain('"format"');
      const refused = await provider.call('habitat_facts', { entities: [] });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^E_BAD_INPUT: /);
      const unknown = await provider.call('no_such_tool', 'not an object');
      expect(unknown.isError).toBe(true);
      expect(provider.timings.map((t) => [t.name, t.isError])).toEqual([
        ['habitat_facts', false],
        ['habitat_facts', true],
        ['no_such_tool', true],
      ]);
      expect(provider.timings.every((t) => t.ms === 5)).toBe(true);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it('passes only the short environment list to the server, never the key', () => {
    const command = mcpServerCommand({ cwd: repoRoot, env: env() }, demo.path);
    expect(Object.keys(command.env)).not.toContain('ANTHROPIC_API_KEY');
    expect(command.args.slice(1)).toEqual(['mcp', '--snapshot', demo.path]);
  });

  it('fails with what the server said when it cannot start', async () => {
    const missing = join(demo.dir, 'missing.habitat');
    const connected = await McpToolProvider.connect(
      mcpServerCommand({ cwd: repoRoot, env: env() }, missing),
      clock,
    );
    expect(connected.ok).toBe(false);
    expect(!connected.ok && connected.error.message).toMatch(
      /^E_BAD_INPUT: the MCP server did not start \(.*\); it said: habitat: E_SNAPSHOT_NOT_FOUND: /,
    );
  }, 60_000);
});
