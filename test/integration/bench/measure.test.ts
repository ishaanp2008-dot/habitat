import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { scratchDir } from '../../../src/cli/testing.ts';
import { FixedDate } from '../../../src/mcp/testing.ts';
import { buildDemoSnapshot, DEMO_SNAPSHOT_ID, type DemoSnapshot } from '../e2e/demo-snapshot.ts';
import { FIXTURE_BLOBS, habitat } from './cli.ts';

// Each free measurement on the demo snapshot prints its table and writes a well-formed record.
// The numbers themselves depend on the machine, so only their shape and invariants are checked.
let demo: DemoSnapshot;
let scratch: ReturnType<typeof scratchDir>;

beforeAll(async () => {
  demo = await buildDemoSnapshot();
  scratch = scratchDir('hab-measure-');
}, 60_000);

afterAll(() => {
  scratch.remove();
  demo.remove();
});

beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface MeasuredRecord {
  readonly measurement: string;
  readonly snapshot: string;
  readonly machine: { cpu: string; cores: number; node: string; platform: string };
  readonly settings: unknown;
  readonly results: Readonly<Record<string, unknown>>;
}

async function measure(
  name: string,
  args: readonly string[],
): Promise<{ out: string; record: MeasuredRecord }> {
  const path = join(scratch.path, `${name}.json`);
  const ran = await habitat(['measure', name, ...args, '--out', path]);
  expect(ran.err).toBe('');
  expect(ran.code).toBe(0);
  expect(ran.out).toMatch(
    /^Measured on .+ \(\d+ logical cores\), Node v\d+\.\d+\.\d+, \S+ .+; snapshot 76a5b1a36e68\.$/m,
  );
  expect(ran.out).toContain(`wrote ${path}`);
  const record = JSON.parse(readFileSync(path, 'utf8')) as MeasuredRecord;
  expect(record.measurement).toBe(name);
  expect(record.snapshot).toBe(DEMO_SNAPSHOT_ID);
  expect(record.machine.cores).toBeGreaterThan(0);
  expect(record.machine.node).toBe(process.version);
  expect(record.machine.cpu.length).toBeGreaterThan(0);
  return { out: ran.out, record };
}

describe('habitat measure', () => {
  it('index: records by kind, period groups, value changes, size and timings', async () => {
    const { out, record } = await measure('index', ['--data', join(demo.dir, 'd')]);
    const results = record.results as {
      records: [string, number][];
      periodGroups: number;
      changes: Record<string, number>;
      snapshotBytes: number;
      buildMs: number;
      verifyMs: number;
    };
    expect(Object.fromEntries(results.records)).toMatchObject({
      entity: 4,
      filing: 140,
      slot: 1391,
    });
    expect(results.periodGroups).toBeGreaterThan(0);
    expect(results.changes.first).toBeLessThanOrEqual(results.periodGroups);
    expect(results.snapshotBytes).toBeGreaterThan(0);
    expect(results.buildMs).toBeGreaterThan(0);
    expect(results.verifyMs).toBeGreaterThan(0);
    expect(out).toMatch(/^\| slot \| 1,391 \|$/m);
  }, 60_000);

  it('retrieval: lexical scores, and says why dense and fused were not measured', async () => {
    const { out, record } = await measure('retrieval', [
      '--snapshot',
      demo.path,
      '--sentences',
      '2',
    ]);
    const results = record.results as {
      queries: number;
      methods: {
        method: string;
        all: { queries: number; recallAt1: number; recallAt5: number; mrr: number };
      }[];
      denseMissing: string | null;
    };
    expect(results.methods.map((m) => m.method)).toEqual(['lexical']);
    const all = results.methods[0]?.all;
    expect(all?.queries).toBe(results.queries);
    expect(all?.recallAt1).toBeLessThanOrEqual(all?.recallAt5 ?? 0);
    expect(all?.mrr).toBeGreaterThanOrEqual(all?.recallAt1 ?? 1);
    expect(results.denseMissing).toBe('no model directory is configured (HABITAT_MODEL_DIR)');
    expect(out).toContain('Queries copied from the text favour lexical search');
    // With no dense row there is nothing to qualify, in the table or in the record.
    expect(out).not.toContain('The dense row ranks sections');
    expect((record.settings as { denseRow: string | null }).denseRow).toBeNull();
  }, 60_000);

  it('footprint: estimated tokens of the answer and tool definitions against the source file', async () => {
    const { out, record } = await measure('footprint', [
      '--snapshot',
      demo.path,
      '--blobs',
      FIXTURE_BLOBS,
      '--questions',
      '5',
    ]);
    const results = record.results as {
      toolDefinitionTokens: number;
      sources: { cik: number; tokens: number; bytes: number }[];
      rows: { compactTokens: number; envelopeTokens: number; sourceTokens: number }[];
    };
    // The same figure src/mcp/tools-list.test.ts pins for the tools as a model sees them.
    expect(results.toolDefinitionTokens).toBe(1472);
    expect(results.sources.map((s) => s.cik)).toEqual([98677, 320193]);
    expect(results.rows).toHaveLength(5);
    for (const row of results.rows) {
      expect(row.compactTokens).toBeGreaterThan(0);
      expect(row.envelopeTokens).toBeGreaterThan(row.compactTokens);
      expect(row.sourceTokens).toBeGreaterThan(row.envelopeTokens);
    }
    expect(out).toMatch(/^Token counts are estimates from the pinned estimator/);
  }, 60_000);

  it('latency: cold and warm percentiles per route from a real server, and requests per second', async () => {
    const { out, record } = await measure('latency', [
      '--snapshot',
      demo.path,
      '--per-kind',
      '4',
      '--warm-passes',
      '2',
    ]);
    const results = record.results as {
      cold: {
        byKind: Record<string, { n: number; p50: number; p95: number; p99: number }>;
        statuses: Record<string, number>;
      };
      warm: {
        byKind: Record<string, { n: number; p50: number; p95: number; p99: number }>;
        statuses: Record<string, number>;
      };
      warmRequestsPerSecond: number;
    };
    expect(results.cold.byKind.all?.n).toBe(16);
    expect(results.warm.byKind.all?.n).toBe(32);
    expect(results.cold.statuses).toEqual({ '200': 16 });
    for (const phase of [results.cold, results.warm]) {
      for (const p of Object.values(phase.byKind)) {
        expect(p.p50).toBeLessThanOrEqual(p.p95);
        expect(p.p95).toBeLessThanOrEqual(p.p99);
      }
    }
    expect(results.warmRequestsPerSecond).toBeGreaterThan(0);
    expect(out).toMatch(/^\| warm \| all \| 32 \|/m);
    expect(out).toContain('HTTP statuses: cold 200 x 16; warm 200 x 32.');
    expect(out).toContain(
      'Percentiles are nearest-rank, so on a row with fewer than 100 requests (the smallest here ' +
        'has 4) p99 is the slowest request.',
    );
  }, 60_000);

  it('explains a data directory with no working store', async () => {
    const ran = await habitat([
      'measure',
      'index',
      '--data',
      join(scratch.path, 'empty'),
      '--out',
      join(scratch.path, 'x.json'),
    ]);
    expect(ran.code).toBe(1);
    expect(ran.err).toMatch(/^habitat: E_SNAPSHOT_NOT_FOUND: no working store at /);
    expect(existsSync(join(scratch.path, 'x.json'))).toBe(false);
  }, 60_000);

  it('prints the table and then one line when the record cannot be written', async () => {
    const ran = await habitat([
      'measure',
      'index',
      '--data',
      join(demo.dir, 'd'),
      '--out',
      scratch.path,
    ]);
    expect(ran.code).toBe(1);
    expect(ran.out).toMatch(/^\| slot \| 1,391 \|$/m);
    expect(ran.out).not.toContain('wrote ');
    expect(ran.err).toMatch(
      /^habitat: E_BAD_INPUT: cannot write .* \(E[A-Z]+\); pass --out a file path in a folder you can write\.\n$/,
    );
  }, 60_000);
});
