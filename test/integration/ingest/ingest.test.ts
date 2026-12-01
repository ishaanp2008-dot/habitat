import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../../../src/cli/main.ts';
import { memoryIo, scratchDir } from '../../../src/cli/testing.ts';
import { openSnapshot } from '../../../src/store/snapshot.ts';

// The committed SEC and eCFR fixtures, replayed offline through the command line, must always
// give the same snapshot: these golden values change only when the fixtures, a normalizer, the
// record encoding or the manifest change, and any such change must update them on purpose.
const GOLDEN_SNAPSHOT_ID = '76a5b1a36e681313d95e279347a8ddd702f349771fe8bfaf7f5bef716b915c85';
const GOLDEN_COUNTS = [
  ['assertion', 2893],
  ['concept', 19],
  ['coverage', 6],
  ['entity', 4],
  ['filing', 140],
  ['passage', 7],
  ['slot', 1391],
];

const repoRoot = join(import.meta.dirname, '../../..');
const companies = join(import.meta.dirname, 'companies.txt');

const secArgs = (data: string): string[] => [
  'ingest',
  '--source',
  'sec',
  '--companies',
  companies,
  '--offline',
  '--fixtures',
  'test/fixtures/sec',
  '--skip-missing',
  '--data',
  data,
];

const ecfrArgs = (data: string): string[] => [
  'ingest',
  '--source',
  'ecfr',
  '--parts',
  '12:1026,31:1010',
  '--offline',
  '--fixtures',
  'test/fixtures/ecfr',
  '--skip-missing',
  '--data',
  data,
];

async function habitat(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const io = memoryIo(repoRoot);
  const code = await run(args, io);
  return { code, out: io.out(), err: io.err() };
}

async function ok(args: string[]): Promise<string> {
  const result = await habitat(args);
  expect(result.err).toBe('');
  expect(result.code).toBe(0);
  return result.out;
}

function idIn(out: string): string {
  return /^snapshot ([0-9a-f]{64})$/m.exec(out)?.[1] ?? '';
}

describe('offline ingest of the committed fixtures', () => {
  let dir: ReturnType<typeof scratchDir>;
  beforeAll(() => {
    dir = scratchDir('hab-int-');
  });
  afterAll(() => {
    dir.remove();
  });

  it('fails with E_OFFLINE_MISS naming the URL when a planned file is not in the fixtures', async () => {
    const data = join(dir.path, 's');
    const strict = secArgs(data).filter((arg) => arg !== '--skip-missing');
    const result = await habitat(strict);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(
      /^habitat: E_OFFLINE_MISS: https:\/\/data\.sec\.gov\/submissions\/CIK0000098677\.json \(cursor -\) is not in .*MANIFEST\.json;/,
    );
    expect(await habitat(['snapshot', 'build', '--data', data])).toMatchObject({ code: 1 });
  });

  it('SEC then eCFR gives the golden snapshot, which builds, verifies and holds the golden counts', async () => {
    const data = join(dir.path, 'a');
    const sec = await ok(secArgs(data));
    expect(sec).toContain(
      'missing https://data.sec.gov/submissions/CIK0000098677.json (cursor -)\n',
    );
    expect(sec).toContain(
      'missing https://data.sec.gov/submissions/CIK0000320193-submissions-001.json (cursor -)\n',
    );
    const ecfr = await ok(ecfrArgs(data));
    expect(idIn(ecfr)).toBe(GOLDEN_SNAPSHOT_ID);

    const built = await ok(['snapshot', 'build', '--data', data]);
    expect(idIn(built)).toBe(GOLDEN_SNAPSHOT_ID);
    const file = join(data, 'snapshots', `${GOLDEN_SNAPSHOT_ID}.habitat`);
    expect(await ok(['snapshot', 'verify', file])).toBe(`ok ${GOLDEN_SNAPSHOT_ID}\n`);

    const opened = openSnapshot(file);
    if (!opened.ok) {
      throw new Error(opened.error.message);
    }
    try {
      expect(opened.value.snapshot().manifest.counts).toEqual(GOLDEN_COUNTS);
      expect(opened.value.snapshot().manifest.normalizers).toEqual([
        ['ecfr', 1],
        ['sec', 1],
      ]);
    } finally {
      opened.value.close();
    }
  });

  it('eCFR then SEC gives the same snapshot id', async () => {
    const data = join(dir.path, 'b');
    await ok(ecfrArgs(data));
    const sec = await ok(secArgs(data));
    expect(idIn(sec)).toBe(GOLDEN_SNAPSHOT_ID);
    expect(idIn(await ok(['snapshot', 'build', '--data', data]))).toBe(GOLDEN_SNAPSHOT_ID);
  });

  it('ingesting the same fixtures again commits nothing and adds no snapshot', async () => {
    const data = join(dir.path, 'c');
    await ok(secArgs(data));
    await ok(ecfrArgs(data));
    expect(idIn(await ok(['snapshot', 'build', '--data', data]))).toBe(GOLDEN_SNAPSHOT_ID);
    const secAgain = await ok(secArgs(data));
    const ecfrAgain = await ok(ecfrArgs(data));
    expect(secAgain).toContain(`nothing new; snapshot ${GOLDEN_SNAPSHOT_ID} unchanged\n`);
    expect(ecfrAgain).toContain(`nothing new; snapshot ${GOLDEN_SNAPSHOT_ID} unchanged\n`);
    const listed = await ok(['snapshot', 'list', '--data', data]);
    expect(listed).toMatch(
      new RegExp(
        `^${GOLDEN_SNAPSHOT_ID} {2}commit 2 {2}published 2026-11-06 {2}4460 records {2}\\d+ bytes\\n$`,
      ),
    );
    expect(await ok(['snapshot', 'build', '--data', data])).toContain(
      `snapshot ${GOLDEN_SNAPSHOT_ID}\n`,
    );
    expect(readdirSync(join(data, 'snapshots'))).toEqual([`${GOLDEN_SNAPSHOT_ID}.habitat`]);
  });
});
