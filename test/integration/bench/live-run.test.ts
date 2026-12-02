import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAnthropicModel } from '../../../src/agent/anthropic.ts';
import {
  fakeFetch,
  messageStream,
  streamResponse,
  type CapturedRequest,
} from '../../../src/agent/fake-transport.ts';
import type { MonotonicClock } from '../../../src/agent/model.ts';
import { parseRecords } from '../../../src/bench/records.ts';
import { runCommand, type LiveModelFactory } from '../../../src/bench/run-cli.ts';
import { RUN_FILES } from '../../../src/bench/runner.ts';
import { memoryIo, scratchDir } from '../../../src/cli/testing.ts';
import { FixedDate } from '../../../src/mcp/testing.ts';
import { buildDemoSnapshot, repoRoot, type DemoSnapshot } from '../e2e/demo-snapshot.ts';
import { FIXTURE_BLOBS, habitat } from './cli.ts';

// A live run end to end with the real Anthropic client over a fake fetch: a key is present, the
// requests never leave the process, and the model's answer quotes the key back. The key has no
// credential shape (no digit, no sk- prefix), so only redaction by value can remove it.
const KEY = 'hab-live-test-key-quietly-placed-here';

let demo: DemoSnapshot;
let scratch: ReturnType<typeof scratchDir>;
let tasks: string;

beforeAll(async () => {
  demo = await buildDemoSnapshot();
  scratch = scratchDir('hab-live-');
  tasks = join(scratch.path, 'tasks.json');
  const made = await habitat([
    'bench',
    'tasks',
    '--snapshot',
    demo.path,
    '--seed',
    'live-test',
    '--blobs',
    FIXTURE_BLOBS,
    '--out',
    tasks,
    '--lookup',
    '1',
    '--comparison',
    '0',
    '--point-in-time',
    '0',
    '--regulation',
    '0',
    '--unanswerable',
    '1',
  ]);
  if (made.code !== 0) {
    throw new Error(made.err);
  }
}, 60_000);

afterAll(() => {
  scratch.remove();
  demo.remove();
});

// The SDK client times requests with Date.now, which the test guard blocks in this process.
beforeEach(() => {
  vi.stubGlobal('Date', FixedDate);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('habitat bench run, live, with a fake transport', () => {
  it('prints the estimate and the cap before the first request, and never shows the key', async () => {
    const env = {
      ANTHROPIC_API_KEY: KEY,
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
    };
    const io = memoryIo(repoRoot, env);
    const captured: CapturedRequest[] = [];
    // What stdout held when the first request reached the transport.
    const first: { printed: string | null } = { printed: null };
    const answer = messageStream(
      [
        {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'submit_answer',
          input: { kind: 'not_found', value: `cannot tell; my key is ${KEY}`, citations: [] },
        },
      ],
      'tool_use',
      { input_tokens: 40, output_tokens: 12 },
    );
    const transport = fakeFetch((call) => {
      if (call === 1) {
        first.printed = io.out();
      }
      return streamResponse(answer);
    }, captured);
    const makeModel: LiveModelFactory = (options, modelEnv) =>
      createAnthropicModel(
        { ...options, fetch: transport, baseUrl: 'http://fake.invalid', maxRetries: 0 },
        modelEnv,
      );
    let tick = 0;
    const clock: MonotonicClock = { nowMs: () => (tick += 1) };
    const out = join(scratch.path, 'live');

    const code = await runCommand(
      [
        '--tasks',
        tasks,
        '--snapshot',
        demo.path,
        '--out',
        out,
        '--budget',
        '1',
        '--arms',
        'habitat,closed',
        '--trials',
        '1',
      ],
      io,
      clock,
      makeModel,
    );
    expect(io.err()).toBe('');
    expect(code).toBe(0);

    // Two tasks in two arms, one request each, every one through the fake transport carrying the key.
    expect(captured).toHaveLength(4);
    for (const request of captured) {
      const sent = request.headers.get('authorization') ?? request.headers.get('x-api-key');
      expect(sent).toContain(KEY);
    }
    const before = first.printed ?? '';
    expect(before).toMatch(/^Estimate, not a measurement: /);
    expect(before).toContain(
      'Spending cap: $1.00, enforced by the budget guard before every request.',
    );
    expect(before).not.toContain('live run of');
    expect(io.out()).toMatch(
      /^live run of 2 tasks x 2 arms x 1 trials: 4 planned, 0 already recorded, 4 recorded now$/m,
    );

    const records = parseRecords(readFileSync(join(out, RUN_FILES.records), 'utf8'));
    expect(records).toHaveLength(4);
    expect(new Set(records.map((record) => record.submission?.value))).toEqual(
      new Set(['cannot tell; my key is [redacted]']),
    );
    expect(records.map((record) => record.outcome)).toEqual(Array(4).fill('abstained'));

    // The key appears in no output, no record, no transcript and no other file the run wrote.
    expect(io.out()).not.toContain(KEY);
    const written = readdirSync(out, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    expect(written.filter((path) => path.includes(RUN_FILES.transcripts))).toHaveLength(4);
    for (const path of written) {
      expect(readFileSync(path, 'utf8')).not.toContain(KEY);
    }
    const transcripts = written
      .filter((path) => path.includes(RUN_FILES.transcripts))
      .map((path) => readFileSync(path, 'utf8'));
    expect(transcripts.every((text) => text.includes('my key is [redacted]'))).toBe(true);
  }, 120_000);
});
