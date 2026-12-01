import { mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sha256Hex } from '../contracts/ids.ts';
import type { IsoTimestamp } from '../core/date.ts';
import { fixedClock } from '../core/clock.ts';
import { memoryStore, tempDir } from '../store/testing.ts';
import type { WorkingStore } from '../store/working.ts';
import { blobName, DiskBlobStore, FetchLog } from './blobs.ts';

const bytes = new TextEncoder().encode('hello');
// sha256("hello")
const helloHash = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824' as Sha256Hex;

describe('DiskBlobStore', () => {
  let dir: ReturnType<typeof tempDir>;
  beforeEach(() => {
    dir = tempDir();
  });
  afterEach(() => {
    dir.remove();
  });

  it('names a blob by the sha256 of its bytes and stores it at <dir>/<sha256>', () => {
    const blobs = new DiskBlobStore(join(dir.path, 'blobs'));
    expect(blobName(bytes)).toBe(helloHash);
    expect(blobs.put(bytes)).toBe(helloHash);
    expect(readFileSync(join(dir.path, 'blobs', helloHash), 'utf8')).toBe('hello');
    expect(blobs.get(helloHash)).toEqual(bytes);
  });

  it('leaves no temporary file behind', () => {
    const blobs = new DiskBlobStore(dir.path);
    blobs.put(bytes);
    expect(readdirSync(dir.path)).toEqual([helloHash]);
  });

  it('leaves a stored blob whose bytes match its name untouched on a second put', () => {
    const blobs = new DiskBlobStore(dir.path);
    blobs.put(bytes);
    const path = blobs.path(helloHash);
    // A rewrite would move the modification time off this old value.
    utimesSync(path, 1_000_000, 1_000_000);
    expect(blobs.put(bytes)).toBe(helloHash);
    expect(statSync(path).mtimeMs).toBe(1_000_000_000);
    expect(readdirSync(dir.path)).toEqual([helloHash]);
  });

  it('replaces a stored blob whose bytes do not hash to its name', () => {
    const blobs = new DiskBlobStore(dir.path);
    const path = blobs.path(helloHash);
    writeFileSync(path, 'trunc');
    expect(blobs.put(bytes)).toBe(helloHash);
    const held = blobs.get(helloHash);
    expect(held && blobName(held)).toBe(helloHash);
    expect(readdirSync(dir.path)).toEqual([helloHash]);
  });

  it('counts a failed rename as success when another writer has put the right bytes in place', () => {
    const blobs = new DiskBlobStore(dir.path, (_from, to) => {
      writeFileSync(to, bytes);
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    expect(blobs.put(bytes)).toBe(helloHash);
    expect(readdirSync(dir.path)).toEqual([helloHash]);
  });

  it('throws a failed rename, removing its temporary file, when nothing right is in place', () => {
    const blobs = new DiskBlobStore(dir.path, () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    expect(() => blobs.put(bytes)).toThrow('operation not permitted');
    expect(readdirSync(dir.path)).toEqual([]);
  });

  it('returns undefined for a blob it does not hold, without creating the directory', () => {
    const blobs = new DiskBlobStore(join(dir.path, 'absent'));
    expect(blobs.get(helloHash)).toBeUndefined();
    expect(() => statSync(join(dir.path, 'absent'))).toThrow();
  });

  it('throws when the blob path exists but cannot be read as a file', () => {
    const blobs = new DiskBlobStore(dir.path);
    mkdirSync(join(dir.path, helloHash));
    expect(() => blobs.get(helloHash)).toThrow();
  });
});

describe('FetchLog', () => {
  let store: WorkingStore;
  beforeEach(() => {
    store = memoryStore();
  });
  afterEach(() => {
    store.close();
  });

  const item = { url: 'https://www.ecfr.gov/x', cursor: '2021-03-01@2021-03-01', unit: null };

  it('writes each attempt through the store, dated by the injected clock', () => {
    const log = new FetchLog(store, fixedClock('2026-12-01T10:00:00.000Z' as IsoTimestamp));
    const entry = log.record(item, 200, helloHash);
    expect(entry).toEqual({
      url: item.url,
      cursor: item.cursor,
      fetchedAt: '2026-12-01T10:00:00.000Z',
      status: 200,
      blob: helloHash,
    });
    expect(store.lastFetch(item.url, item.cursor)).toEqual(entry);
  });

  it('answers last() with the latest successful fetch, ignoring later failures', () => {
    const times = [
      '2026-12-01T10:00:00.000Z',
      '2026-12-02T10:00:00.000Z',
      '2026-12-03T10:00:00.000Z',
    ];
    let i = 0;
    const log = new FetchLog(store, { now: () => times[i++] as IsoTimestamp });
    log.record(item, 200, helloHash);
    const second = log.record(item, 200, blobName(new Uint8Array([1])));
    log.record(item, 503, null);
    expect(log.last(item)).toEqual(second);
    expect(log.last({ ...item, cursor: '-' })).toBeUndefined();
  });
});
