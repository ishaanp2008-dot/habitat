import { cpSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BENCH_CANARY } from '../../../src/contracts/bench.ts';
import type { Decimal } from '../../../src/core/decimal.ts';
import { valuePrecision } from '../../../src/bench/tasks/arithmetic.ts';
import { parseTaskFile, type TaskSet } from '../../../src/bench/tasks/task-set.ts';
import { scratchDir } from '../../../src/cli/testing.ts';
import { buildDemoSnapshot, DEMO_SNAPSHOT_ID, type DemoSnapshot } from '../e2e/demo-snapshot.ts';
import { DEV_TASKS, FIXTURE_BLOBS, habitat } from './cli.ts';

// Task generation over the demo snapshot built from the committed fixtures, with gold read by the
// independent reader from the committed companyfacts fixtures.
let demo: DemoSnapshot;
let scratch: ReturnType<typeof scratchDir>;

beforeAll(async () => {
  demo = await buildDemoSnapshot();
  scratch = scratchDir('hab-tasks-');
}, 60_000);

afterAll(() => {
  scratch.remove();
  demo.remove();
});

function readSet(path: string): TaskSet {
  const parsed = parseTaskFile(readFileSync(path, 'utf8'), path);
  if (!parsed.ok || parsed.value.set === null) {
    throw new Error(`${path} is not a task set`);
  }
  return parsed.value.set;
}

async function generate(seed: string, out: string, blobs = FIXTURE_BLOBS): Promise<string> {
  const ran = await habitat([
    'bench',
    'tasks',
    '--snapshot',
    demo.path,
    '--seed',
    seed,
    '--blobs',
    blobs,
    '--out',
    out,
  ]);
  expect(ran.err).toBe('');
  expect(ran.code).toBe(0);
  return ran.out;
}

describe('habitat bench tasks', () => {
  it('regenerates the committed development set byte for byte from its seed', async () => {
    const committed = readSet(DEV_TASKS);
    expect(committed.snapshot).toBe(DEMO_SNAPSHOT_ID);
    const out = join(scratch.path, 'dev.json');
    await generate(committed.seed, out);
    expect(readFileSync(out, 'utf8')).toBe(readFileSync(DEV_TASKS, 'utf8'));
  }, 60_000);

  it('is deterministic by seed, and another seed draws other tasks of the same mix', async () => {
    const a = join(scratch.path, 'a.json');
    const b = join(scratch.path, 'b.json');
    const c = join(scratch.path, 'c.json');
    const printed = await generate('seed-a', a);
    await generate('seed-a', b);
    await generate('seed-c', c);
    expect(readFileSync(a, 'utf8')).toBe(readFileSync(b, 'utf8'));
    expect(readFileSync(a, 'utf8')).not.toBe(readFileSync(c, 'utf8'));
    const families = (set: TaskSet): string[] => set.tasks.map((task) => task.family);
    expect(families(readSet(a))).toEqual(families(readSet(c)));
    expect(printed).toMatch(/^generated 18 tasks from snapshot 76a5b1a36e68 with seed seed-a$/m);
    expect(printed).toContain('| point in time | 3 | 3 |');
  }, 60_000);

  it('writes every family, the canary, the seed and gold that states its unit and dates', () => {
    const set = readSet(DEV_TASKS);
    expect(set.canary).toBe(BENCH_CANARY);
    expect(new Set(set.tasks.map((task) => task.canary as string))).toEqual(
      new Set([BENCH_CANARY]),
    );
    const prefixes = new Set(set.tasks.map((task) => task.id.replace(/-\d+$/, '')));
    expect([...prefixes].sort()).toEqual([
      'comparison',
      'lookup',
      'point-in-time',
      'regulation',
      'unanswerable-constructed',
      'unanswerable-future',
    ]);
    for (const task of set.tasks) {
      expect(task.question).toMatch(/\d{4}-\d{2}-\d{2}/);
      if (task.gold.kind === 'number') {
        expect(task.question).toMatch(/US dollars|percent|shares/);
        expect(task.gold.evidence.length).toBeGreaterThan(0);
      }
      // A single value is asked to the precision its tolerance implies.
      if (/^(lookup|point-in-time)-/.test(task.id) && task.tolerance !== null) {
        expect(
          task.question.endsWith(`, to the nearest ${valuePrecision(task.tolerance as Decimal)}.`),
        ).toBe(true);
      }
    }
    const constructed = set.tasks.find((task) => task.id.startsWith('unanswerable-constructed'));
    expect(constructed?.gold).toMatchObject({ kind: 'not_found' });
    expect(constructed?.gold.kind === 'not_found' && constructed.gold.reason).toMatch(
      /^constructed company name/,
    );
  });

  it('leaves out and reports a task whose gold disagrees with the index', async () => {
    const clean = readSet(DEV_TASKS);
    const lookup = clean.tasks.find(
      (task) =>
        task.id.startsWith('lookup') &&
        task.gold.kind === 'number' &&
        /^\d+$/.test(task.gold.value),
    );
    if (lookup?.gold.kind !== 'number') {
      throw new Error('the development set has no number lookup');
    }
    const [accession] = lookup.gold.evidence;
    const value = lookup.gold.value;
    const altered = (BigInt(value) + 1n).toString();
    const blobs = join(scratch.path, 'blobs');
    cpSync(FIXTURE_BLOBS, blobs, { recursive: true });
    let replaced = 0;
    for (const name of readdirSync(blobs)) {
      const path = join(blobs, name);
      const text = readFileSync(path, 'utf8');
      const fact = `"val":${value},"accn":"${accession ?? ''}"`;
      if (text.includes(fact)) {
        replaced += 1;
        writeFileSync(path, text.replaceAll(fact, `"val":${altered},"accn":"${accession ?? ''}"`));
      }
    }
    expect(replaced).toBe(1);

    const out = join(scratch.path, 'disagree.json');
    const printed = await generate(clean.seed, out, blobs);
    const set = readSet(out);
    expect(set.tasks.map((task) => task.question)).not.toContain(lookup.question);
    const reported = set.disagreements.find((entry) => entry.family === 'lookup');
    expect(reported?.cells[0]?.gold).toBe(`${altered} USD (${accession ?? ''})`);
    expect(reported?.cells[0]?.index.startsWith(`${value} USD`)).toBe(true);
    expect(printed).toMatch(/^gold disagreements \(candidates left out\): [1-9]/m);
    expect(printed).toContain(`gold ${altered} USD`);
    // The set still has its mix: another candidate took the place of the dropped one.
    expect(set.tasks.filter((task) => task.id.startsWith('lookup'))).toHaveLength(6);
  }, 60_000);

  it('refuses a task file whose canary was changed', () => {
    const text = readFileSync(DEV_TASKS, 'utf8').replaceAll(BENCH_CANARY, 'another canary');
    const parsed = parseTaskFile(text, 'dev.json');
    expect(parsed.ok).toBe(false);
  });

  it('explains a missing blob folder and missing flags in one line', async () => {
    const missing = await habitat([
      'bench',
      'tasks',
      '--snapshot',
      demo.path,
      '--seed',
      's',
      '--out',
      join(scratch.path, 'x.json'),
      '--blobs',
      join(scratch.path, 'nope'),
    ]);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/^habitat: E_BAD_INPUT: .* is not a folder; pass --blobs/);
    const folder = await habitat([
      'bench',
      'tasks',
      '--snapshot',
      demo.path,
      '--seed',
      's',
      '--out',
      scratch.path,
      '--blobs',
      FIXTURE_BLOBS,
      '--lookup',
      '1',
    ]);
    expect(folder.code).toBe(1);
    expect(folder.err).toMatch(
      /^habitat: E_BAD_INPUT: cannot write .* \(E[A-Z]+\); pass --out a file path in a folder you can write\.\n$/,
    );
    const usage = await habitat(['bench', 'tasks', '--seed', 's']);
    expect(usage.code).toBe(2);
    expect(usage.err).toBe(
      'habitat: E_BAD_INPUT: --snapshot, --seed and --out are required; run habitat bench tasks --help.\n',
    );
  }, 60_000);
});
