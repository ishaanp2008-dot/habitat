import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixedClock } from '../core/clock.ts';
import type { IsoTimestamp } from '../core/date.ts';
import { memoryStore, tempDir } from '../store/testing.ts';
import { blobName, DiskBlobStore, FetchLog } from './blobs.ts';
import { readFixtureLog, storeReplayLog, type ReplayLog } from './replay.ts';

const fixtures = join(import.meta.dirname, '../../test/fixtures');

function unwrapLog(dir: string): ReplayLog {
  const log = readFixtureLog(dir);
  if (!log.ok) {
    throw new Error(log.error.message);
  }
  return log.value;
}

describe('readFixtureLog over the committed fixtures', () => {
  it('reads the SEC manifest (an array of entries) keyed by url and cursor', () => {
    const log = unwrapLog(join(fixtures, 'sec'));
    const url = 'https://data.sec.gov/submissions/CIK0000320193.json';
    const blob = log.lookup({ url, cursor: '-', unit: '0000320193' });
    expect(blob).toBe('839346eac798f377a847e9d4c1978b450c0c72dd37d3ed66d49d41540593e789');
    expect(blob === undefined ? undefined : blobName(log.blobs.get(blob) ?? new Uint8Array())).toBe(
      blob,
    );
    expect(log.lookup({ url, cursor: 'other', unit: null })).toBeUndefined();
  });

  it('keys an eCFR entry by the plan item it stands for, not by the request it was cut from', () => {
    const log = unwrapLog(join(fixtures, 'ecfr'));
    const planned = {
      url: 'https://www.ecfr.gov/api/versioner/v1/full/2017-01-01/title-12.xml?part=1026&section=1026.10',
      cursor: '2017-01-01@2023-03-29',
      unit: '12 CFR 1026.10',
    };
    expect(log.lookup(planned)).toBe(
      '061e128cc5c4c308b347a38ab92b2335e078fcc5d6e164a5baa7bcbe94d35a8e',
    );
    const requested = {
      ...planned,
      url: 'https://www.ecfr.gov/api/versioner/v1/full/2026-11-01/title-12.xml?part=1026',
    };
    expect(log.lookup(requested)).toBeUndefined();
  });

  it('keys an entry without planUrl by its url', () => {
    const log = unwrapLog(join(fixtures, 'ecfr'));
    const titles = {
      url: 'https://www.ecfr.gov/api/versioner/v1/titles.json',
      cursor: '-',
      unit: null,
    };
    expect(log.lookup(titles)).toBeDefined();
  });
});

describe('readFixtureLog over a malformed directory', () => {
  let dir: ReturnType<typeof tempDir>;
  beforeEach(() => {
    dir = tempDir();
  });
  afterEach(() => {
    dir.remove();
  });

  const sha = (c: string): string => c.repeat(64);

  it('fails with E_BAD_INPUT when there is no manifest', () => {
    const log = readFixtureLog(dir.path);
    expect(log.ok ? undefined : log.error.message).toMatch(
      /^E_BAD_INPUT: cannot read .*MANIFEST\.json .*; pass a fixture directory\.$/,
    );
  });

  it.each([
    ['not JSON', '{'],
    ['no sha256', JSON.stringify([{ url: 'u', cursor: '-' }])],
    ['a short sha256', JSON.stringify([{ url: 'u', cursor: '-', sha256: 'ab' }])],
    ['an object without files', JSON.stringify({ entries: [] })],
  ])('fails with E_BAD_INPUT for %s', (_name, text) => {
    writeFileSync(join(dir.path, 'MANIFEST.json'), text);
    const log = readFixtureLog(dir.path);
    expect(log.ok ? undefined : log.error.code).toBe('E_BAD_INPUT');
  });

  it('refuses one (url, cursor) listed with two different blobs', () => {
    const rows = [
      { url: 'u', cursor: '-', sha256: sha('a') },
      { url: 'u', cursor: '-', sha256: sha('b') },
    ];
    writeFileSync(join(dir.path, 'MANIFEST.json'), JSON.stringify(rows));
    const log = readFixtureLog(dir.path);
    expect(log.ok ? undefined : log.error.message).toMatch(
      /lists u at cursor - twice; keep one\.$/,
    );
  });

  it('accepts the same row listed twice', () => {
    const row = { url: 'u', cursor: '-', sha256: sha('a') };
    writeFileSync(join(dir.path, 'MANIFEST.json'), JSON.stringify([row, row]));
    expect(unwrapLog(dir.path).lookup({ url: 'u', cursor: '-', unit: null })).toBe(sha('a'));
  });

  it('reads blobs from <dir>/blobs', () => {
    mkdirSync(join(dir.path, 'blobs'));
    const bytes = new TextEncoder().encode('x');
    writeFileSync(join(dir.path, 'blobs', blobName(bytes)), bytes);
    writeFileSync(
      join(dir.path, 'MANIFEST.json'),
      JSON.stringify({ files: [{ url: 'u', cursor: '-', sha256: blobName(bytes) }] }),
    );
    expect(unwrapLog(dir.path).blobs.get(blobName(bytes))).toEqual(bytes);
  });
});

describe('storeReplayLog', () => {
  it('answers each item with the latest successful fetch the working store logged', () => {
    const store = memoryStore();
    const dir = tempDir();
    try {
      const blobs = new DiskBlobStore(dir.path);
      const log = new FetchLog(store, fixedClock('2026-12-01T00:00:00.000Z' as IsoTimestamp));
      const item = { url: 'https://www.ecfr.gov/x', cursor: '-', unit: null };
      const blob = blobs.put(new TextEncoder().encode('x'));
      log.record(item, 200, blob);
      const replay = storeReplayLog(log, blobs, 'the data directory');
      expect(replay.name).toBe('the data directory');
      expect(replay.lookup(item)).toBe(blob);
      expect(replay.lookup({ ...item, url: 'https://www.ecfr.gov/y' })).toBeUndefined();
    } finally {
      store.close();
      dir.remove();
    }
  });
});
