import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dataPaths, openDataStore } from '../ingest/data-dir.ts';
import { ingestCommand } from './ingest.ts';
import { snapshotCommand } from './snapshot.ts';
import { memoryIo, scratchDir } from './testing.ts';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const ecfrFixtures = join(repoRoot, 'test/fixtures/ecfr');

describe('habitat snapshot', () => {
  let dir: ReturnType<typeof scratchDir>;
  beforeEach(() => {
    dir = scratchDir('hab-snap-');
  });
  afterEach(() => {
    dir.remove();
  });

  const data = (): string => join(dir.path, 'data');
  const snapshot = async (args: string[], env: Record<string, string> = {}) => {
    const io = memoryIo(dir.path, env);
    const code = await snapshotCommand.run(args, io);
    return { code, out: io.out(), err: io.err() };
  };
  const ingestFixtures = async (): Promise<void> => {
    const io = memoryIo(repoRoot);
    const args = [
      '--source',
      'ecfr',
      '--parts',
      '12:1026,31:1010',
      '--offline',
      '--fixtures',
      ecfrFixtures,
      '--skip-missing',
      '--data',
      data(),
    ];
    expect(await ingestCommand.run(args, io)).toBe(0);
  };

  it.each([[['--help']], [['-h']], [['build', '--help']], [['verify', '-h']]])(
    '%j prints its help',
    async (args) => {
      expect(await snapshot(args)).toEqual({ code: 0, out: snapshotCommand.usage, err: '' });
    },
  );

  it.each([
    [[], 'no action given; use build, verify or list'],
    [['export'], 'unknown action: export; use build, verify or list'],
    [['toString'], 'unknown action: toString; use build, verify or list'],
    [['build', '--seq', '0'], '--seq must be a commit number, not 0'],
    [['build', '--seq', 'x'], '--seq must be a commit number, not x'],
    [['build', 'extra'], 'unexpected argument: extra'],
    [['build', '--nope'], "unknown option '--nope'"],
    [['verify'], 'snapshot verify takes exactly one file'],
    [['verify', 'a', 'b'], 'snapshot verify takes exactly one file'],
    [['verify', '--deep', 'a'], "unknown option '--deep'"],
    [['list', 'extra'], 'unexpected argument: extra'],
    [['list', '--nope'], "unknown option '--nope'"],
  ])('%j is a usage error', async (args, reason) => {
    const result = await snapshot(args);
    expect(result.code).toBe(2);
    expect(result.err).toBe(`habitat: E_BAD_INPUT: ${reason}; run habitat snapshot --help.\n`);
  });

  it('refuses to build from a data directory with no working store, creating nothing', async () => {
    const result = await snapshot(['build', '--data', data()]);
    expect(result).toEqual({
      code: 1,
      out: '',
      err: `habitat: E_SNAPSHOT_NOT_FOUND: no working store at ${join(data(), 'work.db')}; run habitat ingest first or pass --data.
`,
    });
    expect(existsSync(data())).toBe(false);
  });

  it('refuses to build when nothing is committed', async () => {
    const opened = openDataStore(dataPaths(data()));
    if (opened.ok) {
      opened.value.close();
    }
    expect(opened.ok).toBe(true);
    const result = await snapshot(['build', '--data', data()]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(
      /^habitat: E_SNAPSHOT_NOT_FOUND: nothing is committed in .*work\.db; run habitat ingest first\.\n$/,
    );
  });

  it('refuses to build a commit that does not exist', async () => {
    await ingestFixtures();
    const result = await snapshot(['build', '--seq', '9', '--data', data()]);
    expect(result).toEqual({
      code: 1,
      out: '',
      err: 'habitat: E_SNAPSHOT_NOT_FOUND: commit 9 does not exist in this store; omit --seq to build the latest commit.\n',
    });
  });

  it('builds the latest commit to <data>/snapshots/<id>.habitat, which then verifies', async () => {
    await ingestFixtures();
    const built = await snapshot(['build', '--data', data()]);
    expect(built.code).toBe(0);
    const match = /^snapshot ([0-9a-f]{64})\nfile (.+)\nsize (\d+) bytes\n$/.exec(built.out);
    const [, id = '', path = ''] = match ?? [];
    expect(path).toBe(join(data(), 'snapshots', `${id}.habitat`));
    expect(readdirSync(join(data(), 'snapshots'))).toEqual([`${id}.habitat`]);
    expect(await snapshot(['verify', path])).toEqual({ code: 0, out: `ok ${id}\n`, err: '' });
    expect(await snapshot(['build', '--seq', '1', '--data', data()])).toEqual(built);
  });

  it('verify exits 1 for a file whose chunks or full-text index were edited, naming the row', async () => {
    await ingestFixtures();
    const built = await snapshot(['build', '--data', data()]);
    const path = /file (.+)\n/.exec(built.out)?.[1] ?? '';
    const edits = {
      chunk: "UPDATE chunk SET text = 'Edited text.' WHERE rowid = 2",
      index: `INSERT INTO chunk_fts (chunk_fts, rowid, heading, text)
              SELECT 'delete', rowid, heading, text FROM chunk WHERE rowid = 2`,
    };
    const results: Record<string, string> = {};
    for (const [name, sql] of Object.entries(edits)) {
      const copy = join(dir.path, name, basename(path));
      mkdirSync(join(dir.path, name));
      copyFileSync(path, copy);
      const db = new DatabaseSync(copy);
      db.exec(sql);
      db.close();
      const result = await snapshot(['verify', copy]);
      expect(result.code).toBe(1);
      results[name] = result.err;
    }
    expect(results.chunk).toMatch(
      /^habitat: E_SNAPSHOT_INVALID: the chunk row 2 is not chunk \d+ of passage [0-9a-f]{64} as the chunker cuts it\.\n$/,
    );
    expect(results.index).toBe(
      'habitat: E_SNAPSHOT_INVALID: the chunk_fts index does not hold exactly the terms of chunk row 2.\n',
    );
  });

  it('verify exits 1 for a file renamed away from its id, a file that is not SQLite and a missing file', async () => {
    await ingestFixtures();
    const built = await snapshot(['build', '--data', data()]);
    const path = /file (.+)\n/.exec(built.out)?.[1] ?? '';
    const renamed = join(dir.path, `${'0'.repeat(64)}.habitat`);
    copyFileSync(path, renamed);
    const wrongName = await snapshot(['verify', renamed]);
    expect(wrongName.code).toBe(1);
    expect(wrongName.err).toMatch(
      /^habitat: E_SNAPSHOT_INVALID: the file is named 0{64}\.habitat, not after its id [0-9a-f]{64}\.\n$/,
    );

    writeFileSync(join(dir.path, 'junk.habitat'), 'not a database');
    const junk = await snapshot(['verify', 'junk.habitat']);
    expect(junk.code).toBe(1);
    expect(junk.err).toBe(
      `habitat: E_SNAPSHOT_INVALID: ${join(dir.path, 'junk.habitat')} is not a SQLite file; pass a .habitat file written by habitat snapshot build.\n`,
    );

    const absent = await snapshot(['verify', 'absent.habitat']);
    expect(absent).toEqual({
      code: 1,
      out: '',
      err: `habitat: E_SNAPSHOT_NOT_FOUND: ${join(dir.path, 'absent.habitat')} does not exist; pass a .habitat file written by habitat snapshot build.\n`,
    });
  });

  it('verify names a directory as not a file and says what to pass', async () => {
    const result = await snapshot(['verify', dir.path]);
    expect(result).toEqual({
      code: 1,
      out: '',
      err: `habitat: E_SNAPSHOT_NOT_FOUND: ${dir.path} is not a file; pass a .habitat file written by habitat snapshot build.\n`,
    });
  });

  it('lists the snapshots of a data directory, and says so when there are none', async () => {
    expect(await snapshot(['list', '--data', data()])).toEqual({
      code: 0,
      out: `no snapshots in ${join(data(), 'snapshots')}\n`,
      err: '',
    });
    await ingestFixtures();
    const built = await snapshot(['build', '--data', data()]);
    const id = /snapshot ([0-9a-f]{64})/.exec(built.out)?.[1] ?? '';
    const size = /size (\d+) bytes/.exec(built.out)?.[1] ?? '';
    expect(await snapshot(['list', '--data', data()])).toEqual({
      code: 0,
      out: `${id}  commit 1  published 2021-03-01  13 records  ${size} bytes\n`,
      err: '',
    });
  });

  it('lists the files it can open and exits 1 naming each one it cannot', async () => {
    await ingestFixtures();
    await snapshot(['build', '--data', data()]);
    mkdirSync(join(data(), 'snapshots'), { recursive: true });
    writeFileSync(join(data(), 'snapshots', 'broken.habitat'), 'not a database');
    const result = await snapshot(['list', '--data', data()]);
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/^[0-9a-f]{64} {2}commit 1 /);
    expect(result.err).toMatch(
      /^habitat: E_SNAPSHOT_INVALID: .*broken\.habitat is not a SQLite file;[^\n]*\n$/,
    );
  });

  it('lists a directory with the snapshot extension as an entry to remove', async () => {
    const snapshots = join(data(), 'snapshots');
    mkdirSync(join(snapshots, 'odd.habitat'), { recursive: true });
    expect(await snapshot(['list', '--data', data()])).toEqual({
      code: 1,
      out: '',
      err: `habitat: E_SNAPSHOT_NOT_FOUND: ${join(snapshots, 'odd.habitat')} is not a file; remove it from ${snapshots}.
`,
    });
  });

  it('prefers --data over HABITAT_DATA_DIR', async () => {
    await ingestFixtures();
    const other = join(dir.path, 'other');
    const result = await snapshot(['build', '--data', data()], { HABITAT_DATA_DIR: other });
    expect(result.code).toBe(0);
    expect(result.out).toContain(`file ${join(data(), 'snapshots')}`);
    expect(existsSync(other)).toBe(false);
  });

  it('reads the data directory from HABITAT_DATA_DIR when --data is not given', async () => {
    await ingestFixtures();
    const result = await snapshot(['build'], { HABITAT_DATA_DIR: data() });
    expect(result.code).toBe(0);
    expect(result.out).toContain(`file ${join(data(), 'snapshots')}`);
  });

  it('defaults the data directory to .data under the working directory', async () => {
    const result = await snapshot(['list']);
    expect(result.out).toBe(`no snapshots in ${join(dir.path, '.data', 'snapshots')}\n`);
  });

  it('reports a working store that cannot be opened', async () => {
    // A directory where the store file should be.
    mkdirSync(join(data(), 'work.db'), { recursive: true });
    const result = await snapshot(['build', '--data', data()]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/^habitat: E_STORE: /);
  });

  it('lists several snapshots oldest commit first', async () => {
    await ingestFixtures();
    const companies = join(dir.path, 'companies.txt');
    writeFileSync(companies, '0000098677\n');
    const secArgs = [
      ...['--source', 'sec', '--companies', companies, '--offline', '--skip-missing'],
      ...['--fixtures', join(repoRoot, 'test/fixtures/sec'), '--data', data()],
    ];
    expect(await ingestCommand.run(secArgs, memoryIo(repoRoot))).toBe(0);
    const second = await snapshot(['build', '--data', data()]);
    const first = await snapshot(['build', '--seq', '1', '--data', data()]);
    const idOf = (out: string): string => /snapshot ([0-9a-f]{64})/.exec(out)?.[1] ?? '';
    const lines = (await snapshot(['list', '--data', data()])).out.split('\n');
    expect(lines.map((line) => line.slice(0, 74))).toEqual([
      `${idOf(first.out)}  commit 1`,
      `${idOf(second.out)}  commit 2`,
      '',
    ]);
  });
});
