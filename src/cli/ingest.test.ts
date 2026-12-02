import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixedClock } from '../core/clock.ts';
import type { IsoTimestamp } from '../core/date.ts';
import { DiskBlobStore, FetchLog } from '../ingest/blobs.ts';
import { dataPaths, openDataStore } from '../ingest/data-dir.ts';
import { readFixtureLog } from '../ingest/replay.ts';
import { ingestCommand } from './ingest.ts';
import { memoryIo, scratchDir } from './testing.ts';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const ecfrFixtures = join(repoRoot, 'test/fixtures/ecfr');
const parts = '12:1026,31:1010';

describe('habitat ingest', () => {
  let dir: ReturnType<typeof scratchDir>;
  beforeEach(() => {
    dir = scratchDir('hab-ingest-');
  });
  afterEach(() => {
    dir.remove();
  });

  const data = (): string => join(dir.path, 'data');
  const ingest = async (args: string[], env: Record<string, string> = {}) => {
    const io = memoryIo(repoRoot, env);
    const code = await ingestCommand.run(args, io);
    return { code, out: io.out(), err: io.err() };
  };

  it('prints its hand-written help', async () => {
    const result = await ingest(['--help']);
    expect(result).toEqual({ code: 0, out: ingestCommand.usage, err: '' });
    expect(ingestCommand.usage).toContain('--skip-missing');
  });

  it.each([
    [[], '--source is required'],
    [['--source', 'edgar'], '--source must be sec or ecfr, not edgar'],
    [['--source', 'sec'], '--source sec takes --companies <file> and no --parts'],
    [
      ['--source', 'sec', '--companies', 'c', '--parts', parts],
      '--source sec takes --companies <file> and no --parts',
    ],
    [['--source', 'ecfr'], '--source ecfr takes --parts <list> and no --companies'],
    [
      ['--source', 'ecfr', '--parts', parts, '--fixtures', 'x'],
      '--fixtures and --skip-missing need --offline',
    ],
    [
      ['--source', 'ecfr', '--parts', parts, '--skip-missing'],
      '--fixtures and --skip-missing need --offline',
    ],
    [['--source', 'ecfr', '--parts', parts, 'extra'], 'unexpected argument: extra'],
    [['--sauce', 'sec'], "unknown option '--sauce'"],
  ])('%j is a usage error', async (args, reason) => {
    const result = await ingest(args);
    expect(result.code).toBe(2);
    expect(result.out).toBe('');
    expect(result.err).toMatch(/^habitat: E_BAD_INPUT: .*; run habitat ingest --help\.\n$/);
    expect(result.err).toContain(reason);
  });

  it('refuses an online SEC run without HABITAT_USER_AGENT before creating anything', async () => {
    const result = await ingest(['--source', 'sec', '--companies', 'c.txt', '--data', data()]);
    expect(result).toEqual({
      code: 1,
      out: '',
      err: 'habitat: E_SEC_UA: set HABITAT_USER_AGENT="habitat/0.1 you@example.com" (SEC fair-access policy)\n',
    });
    expect(existsSync(data())).toBe(false);
  });

  it('runs an online eCFR ingest through the HTTP client and reports a network failure in one line', async () => {
    // The test setup blocks the network, so the first request fails below HTTP.
    const result = await ingest(['--source', 'ecfr', '--parts', '12:1026', '--data', data()]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(
      /^habitat: E_HTTP_NETWORK: https:\/\/www\.ecfr\.gov\/api\/versioner\/v1\/titles\.json: .*blocked.*; check the connection and run again\.\n$/,
    );
  });

  it('reports a companies file it cannot read', async () => {
    const result = await ingest([
      '--source',
      'sec',
      '--companies',
      join(dir.path, 'none.txt'),
      '--offline',
      '--data',
      data(),
    ]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(
      /^habitat: E_BAD_INPUT: cannot read the companies file .*none\.txt; check --companies\.\n$/,
    );
  });

  it('reports a companies entry that is not a CIK', async () => {
    const file = join(dir.path, 'companies.txt');
    writeFileSync(file, '320193\nAPPLE\n');
    const result = await ingest([
      '--source',
      'sec',
      '--companies',
      file,
      '--offline',
      '--data',
      data(),
    ]);
    expect(result).toEqual({
      code: 1,
      out: '',
      err: 'habitat: E_BAD_INPUT: not a CIK: "APPLE"; a CIK is 1 to 10 digits, one per line.\n',
    });
  });

  it('reports a --parts entry that does not parse as a usage mistake', async () => {
    const result = await ingest([
      '--source',
      'ecfr',
      '--parts',
      '12-1026',
      '--offline',
      '--data',
      data(),
    ]);
    expect(result).toEqual({
      code: 2,
      out: '',
      err: 'habitat: E_BAD_INPUT: --parts entry "12-1026" is not title:part, as in 12:1026; run habitat ingest --help.\n',
    });
  });

  it('reports a fixture directory without a manifest', async () => {
    const args = [
      '--source',
      'ecfr',
      '--parts',
      parts,
      '--offline',
      '--fixtures',
      dir.path,
      '--data',
      data(),
    ];
    const result = await ingest(args);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/^habitat: E_BAD_INPUT: cannot read .*MANIFEST\.json/);
  });

  it('reports a data directory that cannot be created', async () => {
    const file = join(dir.path, 'a-file');
    writeFileSync(file, '');
    const args = ['--source', 'ecfr', '--parts', parts, '--offline', '--data', join(file, 'data')];
    const result = await ingest(args);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/^habitat: E_STORE: cannot create .*; pass another --data\.\n$/);
  });

  it('fails offline with E_OFFLINE_MISS naming the URL when the fixture log lacks a planned item', async () => {
    const args = [
      '--source',
      'ecfr',
      '--parts',
      parts,
      '--offline',
      '--fixtures',
      ecfrFixtures,
      '--data',
      data(),
    ];
    const result = await ingest(args);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(
      /^habitat: E_OFFLINE_MISS: https:\/\/www\.ecfr\.gov\/api\/versioner\/v1\/full\/2016-12-23\/title-31\.xml\?part=1010&section=1010\.655 \(cursor 2016-12-23@2016-12-30\) is not in /,
    );
  });

  it('replays the fixtures with --skip-missing, lists what was left out and commits once', async () => {
    const args = [
      '--source',
      'ecfr',
      '--parts',
      parts,
      '--offline',
      '--fixtures',
      ecfrFixtures,
      '--skip-missing',
      '--data',
      data(),
    ];
    const first = await ingest(args);
    expect(first.code).toBe(0);
    expect(first.out).toMatch(
      /^ecfr: 11 planned, 0 fetched, 10 from the log, 1 missing, 5 units\n {2}missing https:\/\/www\.ecfr\.gov\/.*section=1010\.655 \(cursor 2016-12-23@2016-12-30\)\ncommit 1 added entity 2, concept 0, filing 0, slot 0, assertion 0, passage 7, coverage 4\nsnapshot [0-9a-f]{64}\n$/,
    );
    const second = await ingest(args);
    const id = /snapshot ([0-9a-f]{64})/.exec(first.out)?.[1] ?? '';
    expect(second.out).toContain(`nothing new; snapshot ${id} unchanged\n`);
  });

  it('replays the data directory’s own fetch log when --fixtures is not given', async () => {
    // Fill the data directory's log and blob cache from the fixtures, as an online run would.
    const paths = dataPaths(data());
    const fixtures = readFixtureLog(ecfrFixtures);
    const store = openDataStore(paths);
    if (!fixtures.ok || !store.ok) {
      throw new Error('setup failed');
    }
    const log = new FetchLog(store.value, fixedClock('2026-12-01T00:00:00.000Z' as IsoTimestamp));
    const blobs = new DiskBlobStore(paths.blobs);
    const manifest = JSON.parse(readFileSync(join(ecfrFixtures, 'MANIFEST.json'), 'utf8')) as {
      files: { url: string; planUrl: string; cursor: string }[];
    };
    for (const file of manifest.files) {
      const item = { url: file.planUrl, cursor: file.cursor, unit: null };
      const blob = fixtures.value.lookup(item);
      const bytes = blob === undefined ? undefined : fixtures.value.blobs.get(blob);
      if (bytes === undefined) {
        throw new Error(`no fixture for ${file.planUrl}`);
      }
      log.record(item, 200, blobs.put(bytes));
    }
    store.value.close();

    const fromLog = await ingest([
      '--source',
      'ecfr',
      '--parts',
      parts,
      '--offline',
      '--skip-missing',
      '--data',
      data(),
    ]);
    expect(fromLog.code).toBe(0);
    expect(fromLog.out).toContain(
      'ecfr: 11 planned, 0 fetched, 10 from the log, 1 missing, 5 units\n',
    );
    expect(fromLog.out).toContain(
      'commit 1 added entity 2, concept 0, filing 0, slot 0, assertion 0, passage 7, coverage 4\n',
    );

    const strict = await ingest([
      '--source',
      'ecfr',
      '--parts',
      parts,
      '--offline',
      '--data',
      data(),
    ]);
    expect(strict.code).toBe(1);
    expect(strict.err).toMatch(
      /E_OFFLINE_MISS: .*section=1010\.655 .* is not in .*work\.db; fetch it online first/,
    );
  });
});
