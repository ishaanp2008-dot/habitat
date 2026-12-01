import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sha256Hex } from '../contracts/ids.ts';
import { fixedClock } from '../core/clock.ts';
import type { IsoTimestamp } from '../core/date.ts';
import { memoryStore, tempDir } from '../store/testing.ts';
import type { WorkingStore } from '../store/working.ts';
import { blobName, DiskBlobStore, FetchLog } from './blobs.ts';
import {
  acceptFor,
  onlineSource,
  replaySource,
  runIngest,
  type ByteSource,
  type IngestRun,
} from './pipeline.ts';
import { storeReplayLog } from './replay.ts';
import {
  encode,
  fakeHttp,
  listUrl,
  MemoryBlobs,
  sectionUrl,
  syntheticAdapter,
  syntheticFiles,
  testClock,
  type AdapterCalls,
  type SyntheticParsed,
} from './testing.ts';

describe('onlineSource', () => {
  let store: WorkingStore;
  let calls: AdapterCalls;
  beforeEach(() => {
    store = memoryStore();
    calls = { plans: 0, normalized: [] };
  });
  afterEach(() => {
    store.close();
  });

  const adapter = (): IngestRun<null, SyntheticParsed> => ({
    adapter: syntheticAdapter(calls),
    config: null,
  });

  it('fetches each item, keeps its bytes in the blob store and logs a row with the blob', async () => {
    const http = fakeHttp(syntheticFiles);
    const blobs = new MemoryBlobs();
    const log = new FetchLog(store, testClock);
    const result = await runIngest(adapter(), {
      source: onlineSource({ http, blobs, log }),
      store,
      clock: testClock,
    });
    expect(result.ok && result.value).toMatchObject({ requested: 3, reused: 0 });
    const entry = log.last({ url: sectionUrl('a.1'), cursor: 'v1', unit: 'a.1' });
    expect(entry).toEqual({
      url: sectionUrl('a.1'),
      cursor: 'v1',
      fetchedAt: '2026-12-01T12:00:00.000Z',
      status: 200,
      blob: blobName(encode('Text of a.1.')),
    });
    expect(entry && blobs.get(entry.blob ?? ('' as Sha256Hex))).toEqual(encode('Text of a.1.'));
  });

  it('refetches live files (cursor -) on the next run and reuses fixed content it still holds', async () => {
    const http = fakeHttp(syntheticFiles);
    const blobs = new MemoryBlobs();
    const log = new FetchLog(store, testClock);
    await runIngest(adapter(), {
      source: onlineSource({ http, blobs, log }),
      store,
      clock: testClock,
    });
    http.requested.length = 0;
    const again = await runIngest(adapter(), {
      source: onlineSource({ http, blobs, log }),
      store,
      clock: testClock,
    });
    expect(http.requested.map((r) => r.url)).toEqual([listUrl]);
    expect(again.ok && again.value).toMatchObject({
      requested: 1,
      reused: 2,
      commit: { seq: null },
    });
  });

  it('fetches fixed content again when its logged blob is gone', async () => {
    const http = fakeHttp(syntheticFiles);
    const log = new FetchLog(store, testClock);
    await runIngest(adapter(), {
      source: onlineSource({ http, blobs: new MemoryBlobs(), log }),
      store,
      clock: testClock,
    });
    http.requested.length = 0;
    await runIngest(adapter(), {
      source: onlineSource({ http, blobs: new MemoryBlobs(), log }),
      store,
      clock: testClock,
    });
    expect(http.requested).toHaveLength(3);
  });

  it('fetches fixed content again, and logs it, when the blob it holds does not hash to its name', async () => {
    const http = fakeHttp(syntheticFiles);
    const blobs = new MemoryBlobs();
    await runIngest(adapter(), {
      source: onlineSource({ http, blobs, log: new FetchLog(store, testClock) }),
      store,
      clock: testClock,
    });
    const a1 = blobName(encode('Text of a.1.'));
    blobs.held.set(a1, encode('Text of a.1 damaged.'));
    http.requested.length = 0;
    const later = fixedClock('2026-12-02T12:00:00.000Z' as IsoTimestamp);
    const again = await runIngest(adapter(), {
      source: onlineSource({ http, blobs, log: new FetchLog(store, later) }),
      store,
      clock: later,
    });
    expect(http.requested.map((r) => r.url)).toEqual([listUrl, sectionUrl('a.1')]);
    expect(again.ok && again.value).toMatchObject({
      requested: 2,
      reused: 1,
      commit: { seq: null },
    });
    expect(store.lastFetch(sectionUrl('a.1'), 'v1')).toMatchObject({
      fetchedAt: '2026-12-02T12:00:00.000Z',
      blob: a1,
    });
    expect(store.lastFetch(sectionUrl('b.2'), 'v1')?.fetchedAt).toBe('2026-12-01T12:00:00.000Z');
    expect(blobs.get(a1)).toEqual(encode('Text of a.1.'));
  });

  it('logs a final failure status with no blob and stops the run', async () => {
    const http = fakeHttp(syntheticFiles, { [sectionUrl('b.2')]: 503 });
    const log = new FetchLog(store, testClock);
    const source = onlineSource({ http, blobs: new MemoryBlobs(), log });
    const result = await runIngest(adapter(), { source, store, clock: testClock });
    expect(result.ok ? undefined : result.error.code).toBe('E_HTTP_STATUS');
    expect(store.lastFetch(sectionUrl('b.2'), 'v1')).toBeUndefined();
    expect(store.latestSeq()).toBe(0);
  });

  it('logs nothing for a failure below HTTP', async () => {
    const http = fakeHttp(syntheticFiles, { [listUrl]: 0 });
    const recorded: unknown[] = [];
    const log = new FetchLog({ ...store, recordFetch: (e) => recorded.push(e) }, testClock);
    const result = await onlineSource({ http, blobs: new MemoryBlobs(), log }).fetch({
      url: listUrl,
      cursor: '-',
      unit: null,
    });
    expect(result.ok ? undefined : result.error.code).toBe('E_HTTP_NETWORK');
    expect(recorded).toEqual([]);
  });

  it('records the failure row through the store', async () => {
    const http = fakeHttp(syntheticFiles, { [listUrl]: 503 });
    const recorded: unknown[] = [];
    const log = new FetchLog({ ...store, recordFetch: (e) => recorded.push(e) }, testClock);
    await onlineSource({ http, blobs: new MemoryBlobs(), log }).fetch({
      url: listUrl,
      cursor: '-',
      unit: null,
    });
    expect(recorded).toEqual([
      { url: listUrl, cursor: '-', fetchedAt: '2026-12-01T12:00:00.000Z', status: 503, blob: null },
    ]);
  });

  it('asks for the format the URL names', () => {
    expect(
      acceptFor(
        'https://www.ecfr.gov/api/versioner/v1/full/2021-03-01/title-12.xml?part=1026&section=1026.43',
      ),
    ).toBe('application/xml');
    expect(acceptFor('https://data.sec.gov/submissions/CIK0000320193.json')).toBe(
      'application/json',
    );
    expect(
      acceptFor('https://www.ecfr.gov/api/versioner/v1/versions/title-12.json?part=1026'),
    ).toBe('application/json');
  });
});

describe('onlineSource and replaySource over blobs on disk', () => {
  let store: WorkingStore;
  let dir: ReturnType<typeof tempDir>;
  beforeEach(() => {
    store = memoryStore();
    dir = tempDir();
  });
  afterEach(() => {
    store.close();
    dir.remove();
  });

  const run = (source: ByteSource) =>
    runIngest(
      { adapter: syntheticAdapter({ plans: 0, normalized: [] }), config: null },
      { source, store, clock: testClock },
    );
  const a1 = { url: sectionUrl('a.1'), cursor: 'v1', unit: 'a.1' };
  const a1Blob = blobName(encode('Text of a.1.'));

  it('repairs a corrupt blob by fetching it again, after which the log replays cleanly', async () => {
    const http = fakeHttp(syntheticFiles);
    const blobs = new DiskBlobStore(join(dir.path, 'blobs'));
    const log = new FetchLog(store, testClock);
    expect((await run(onlineSource({ http, blobs, log }))).ok).toBe(true);
    writeFileSync(blobs.path(a1Blob), 'Text of');
    const replay = () =>
      run(replaySource(storeReplayLog(log, blobs, 'the data log'), { skipMissing: false }));
    const broken = await replay();
    expect(broken.ok ? undefined : broken.error.message).toBe(
      `E_BAD_INPUT: the blob ${a1Blob} logged for ${a1.url} does not hash to its name in the data log; restore it or fetch online again.`,
    );
    http.requested.length = 0;
    expect((await run(onlineSource({ http, blobs, log }))).ok).toBe(true);
    expect(http.requested.map((r) => r.url)).toEqual([listUrl, a1.url]);
    const replayed = await replay();
    expect(replayed.ok && replayed.value).toMatchObject({ reused: 3, commit: { seq: null } });
  });

  it('fails with E_STORE and the fix, logging nothing, when the blob directory cannot be written', async () => {
    // A file where the blob directory should be, so the directory cannot be created.
    const blocked = join(dir.path, 'blobs');
    writeFileSync(blocked, '');
    const recorded: unknown[] = [];
    const log = new FetchLog({ ...store, recordFetch: (e) => recorded.push(e) }, testClock);
    const source = onlineSource({
      http: fakeHttp(syntheticFiles),
      blobs: new DiskBlobStore(blocked),
      log,
    });
    const result = await source.fetch({ url: listUrl, cursor: '-', unit: null });
    const message = result.ok ? '' : result.error.message;
    expect(result.ok ? undefined : result.error.code).toBe('E_STORE');
    expect(message.startsWith(`E_STORE: cannot store the blob for ${listUrl} (`)).toBe(true);
    expect(message.endsWith('); check the data directory.')).toBe(true);
    expect(recorded).toEqual([]);
  });

  it('fails with E_STORE, sending nothing, when a logged blob cannot be read online', async () => {
    const http = fakeHttp(syntheticFiles);
    const log = new FetchLog(store, testClock);
    log.record(a1, 200, a1Blob);
    // A directory under the blob's name cannot be read as a file.
    mkdirSync(join(dir.path, a1Blob));
    const result = await onlineSource({ http, blobs: new DiskBlobStore(dir.path), log }).fetch(a1);
    expect(result.ok ? undefined : result.error.code).toBe('E_STORE');
    expect(result.ok ? '' : result.error.message).toMatch(
      new RegExp(`^E_STORE: cannot read the blob ${a1Blob} for .+; check the data directory\.$`),
    );
    expect(http.requested).toEqual([]);
  });

  it('fails with E_STORE when a replayed blob cannot be read', async () => {
    mkdirSync(join(dir.path, a1Blob));
    const source = replaySource(
      { name: 'the test log', blobs: new DiskBlobStore(dir.path), lookup: () => a1Blob },
      { skipMissing: false },
    );
    const result = await source.fetch(a1);
    expect(result.ok ? undefined : result.error.code).toBe('E_STORE');
  });
});
