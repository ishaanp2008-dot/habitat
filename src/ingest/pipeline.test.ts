import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { err, ok } from '../core/result.ts';
import { memoryStore } from '../store/testing.ts';
import type { WorkingStore } from '../store/working.ts';
import { FetchLog } from './blobs.ts';
import {
  onlineSource,
  replaySource,
  runIngest,
  type ByteSource,
  type IngestRun,
} from './pipeline.ts';
import {
  encode,
  fakeHttp,
  listUrl,
  memoryLog,
  MemoryBlobs,
  sectionUrl,
  syntheticAdapter,
  syntheticFiles,
  testClock,
  type AdapterCalls,
  type SyntheticParsed,
} from './testing.ts';

describe('runIngest', () => {
  let store: WorkingStore;
  let calls: AdapterCalls;
  beforeEach(() => {
    store = memoryStore();
    calls = { plans: 0, normalized: [] };
  });
  afterEach(() => {
    store.close();
  });

  const run = (source: ByteSource, fail?: { parse?: string; normalize?: string }) =>
    runIngest(
      { adapter: syntheticAdapter(calls, fail), config: null },
      { source, store, clock: testClock },
    );

  it('plans until nothing new appears and commits every unit in one batch', async () => {
    const result = await run(replaySource(memoryLog(syntheticFiles), { skipMissing: false }));
    expect(result.ok && result.value).toMatchObject({
      source: 'ecfr',
      planned: 3,
      requested: 0,
      reused: 3,
      missing: [],
      units: 2,
      commit: { seq: 1, added: expect.arrayContaining([['passage', 2]]) as unknown },
    });
    // Round 1 names the list, round 2 the sections, round 3 nothing new.
    expect(calls.plans).toBe(3);
    expect(store.latestSeq()).toBe(1);
  });

  it('normalizes each unit over its own items and every list item, in unit order', async () => {
    await run(replaySource(memoryLog(syntheticFiles), { skipMissing: false }));
    expect(calls.normalized).toEqual([
      { unit: 'a.1', items: [sectionUrl('a.1'), listUrl] },
      { unit: 'b.2', items: [sectionUrl('b.2'), listUrl] },
    ]);
  });

  it('normalizes in unit order whatever order the plan names the units in', async () => {
    const reversed = { ...syntheticFiles, [listUrl]: '["b.2","a.1"]' };
    await run(replaySource(memoryLog(reversed), { skipMissing: false }));
    expect(calls.normalized.map((c) => c.unit)).toEqual(['a.1', 'b.2']);
  });

  it('adds no commit and so no snapshot when a second run brings nothing new', async () => {
    const first = await run(replaySource(memoryLog(syntheticFiles), { skipMissing: false }));
    const second = await run(replaySource(memoryLog(syntheticFiles), { skipMissing: false }));
    expect(second.ok && second.value.commit.seq).toBeNull();
    expect(second.ok && second.value.commit.snapshot).toBe(first.ok && first.value.commit.snapshot);
    expect(store.latestSeq()).toBe(1);
  });

  it('fails offline with E_OFFLINE_MISS naming the URL of a planned item the log lacks, committing nothing', async () => {
    const partial = { [listUrl]: '["a.1","b.2"]', [sectionUrl('a.1')]: 'Text of a.1.' };
    const result = await run(replaySource(memoryLog(partial), { skipMissing: false }));
    expect(result).toEqual({
      ok: false,
      error: {
        code: 'E_OFFLINE_MISS',
        url: sectionUrl('b.2'),
        cursor: 'v1',
        message: `E_OFFLINE_MISS: ${sectionUrl('b.2')} (cursor v1) is not in the test log; fetch it online first, or pass --skip-missing to leave it out.`,
      },
    });
    expect(store.latestSeq()).toBe(0);
  });

  it('with skipMissing, lists the missing items and normalizes only units that have items', async () => {
    const partial = { [listUrl]: '["a.1","b.2"]', [sectionUrl('a.1')]: 'Text of a.1.' };
    const result = await run(replaySource(memoryLog(partial), { skipMissing: true }));
    expect(result.ok && result.value.missing).toEqual([
      { url: sectionUrl('b.2'), cursor: 'v1', unit: 'b.2' },
    ]);
    expect(calls.normalized.map((n) => n.unit)).toEqual(['a.1']);
  });

  it('stops at a parse error and commits nothing', async () => {
    const result = await run(replaySource(memoryLog(syntheticFiles), { skipMissing: false }), {
      parse: sectionUrl('b.2'),
    });
    expect(result.ok ? undefined : result.error.code).toBe('E_SOURCE_SHAPE');
    expect(store.latestSeq()).toBe(0);
  });

  it('stops at a unit that fails to normalize and commits none of the others', async () => {
    const result = await run(replaySource(memoryLog(syntheticFiles), { skipMissing: false }), {
      normalize: 'b.2',
    });
    expect(result.ok ? undefined : result.error.code).toBe('E_ECFR_INCOMPLETE_CHAIN');
    expect(store.latestSeq()).toBe(0);
  });

  it('stops when the run check fails, before normalizing', async () => {
    const checked: IngestRun<null, SyntheticParsed> = {
      adapter: syntheticAdapter(calls),
      config: null,
      check: (fetched) =>
        fetched.length === 3
          ? err({ code: 'E_ECFR_IMPORT_IN_PROGRESS', message: 'E_ECFR_IMPORT_IN_PROGRESS: wait' })
          : ok(undefined),
    };
    const result = await runIngest(checked, {
      source: replaySource(memoryLog(syntheticFiles), { skipMissing: false }),
      store,
      clock: testClock,
    });
    expect(result.ok ? undefined : result.error.code).toBe('E_ECFR_IMPORT_IN_PROGRESS');
    expect(calls.normalized).toEqual([]);
  });

  it('fails with E_BAD_INPUT when a logged blob is absent or does not hash to its name', async () => {
    const missingBlob = memoryLog(syntheticFiles);
    missingBlob.blobs.held.clear();
    const absent = await run(replaySource(missingBlob, { skipMissing: false }));
    expect(absent.ok ? undefined : absent.error.message).toMatch(
      /^E_BAD_INPUT: the blob [0-9a-f]{64} logged for https:\/\/list\.test\/sections\.json is missing in the test log;/,
    );

    const altered = memoryLog(syntheticFiles);
    for (const name of altered.blobs.held.keys()) {
      altered.blobs.held.set(name, encode('altered'));
    }
    const corrupt = await run(replaySource(altered, { skipMissing: false }));
    expect(corrupt.ok ? undefined : corrupt.error.message).toMatch(/does not hash to its name/);
  });

  it('returns the store’s refusal when the commit fails, adding nothing', async () => {
    await run(replaySource(memoryLog(syntheticFiles), { skipMissing: false }));
    const newer: IngestRun<null, SyntheticParsed> = {
      adapter: { ...syntheticAdapter(calls), normalizerVersion: 2 },
      config: null,
    };
    const result = await runIngest(newer, {
      source: replaySource(memoryLog({ ...syntheticFiles, [sectionUrl('a.1')]: 'Changed.' }), {
        skipMissing: false,
      }),
      store,
      clock: testClock,
    });
    expect(result.ok ? undefined : result.error.code).toBe('E_STORE');
    expect(store.latestSeq()).toBe(1);
  });

  it('records when an online run checked the source, and an offline run leaves that alone', async () => {
    await run(replaySource(memoryLog(syntheticFiles), { skipMissing: false }));
    expect(unwrapReader(store).sourceStates()).toEqual([]);
    const http = fakeHttp(syntheticFiles);
    await run(
      onlineSource({ http, blobs: new MemoryBlobs(), log: new FetchLog(store, testClock) }),
    );
    expect(unwrapReader(store).sourceStates()).toEqual([
      { source: 'ecfr', normalizerVersion: 1, checkedAt: '2026-12-01T12:00:00.000Z', detail: [] },
    ]);
  });

  it('records the run’s detail after an online run, also when the check stopped it', async () => {
    const online = () =>
      onlineSource({
        http: fakeHttp(syntheticFiles),
        blobs: new MemoryBlobs(),
        log: new FetchLog(store, testClock),
      });
    const flagged = (refuse: boolean): IngestRun<null, SyntheticParsed> => ({
      adapter: syntheticAdapter(calls),
      config: null,
      check: () =>
        refuse
          ? err({ code: 'E_ECFR_IMPORT_IN_PROGRESS', message: 'E_ECFR_IMPORT_IN_PROGRESS: wait' })
          : ok(undefined),
      detail: (fetched) => [
        ['test:items', String(fetched.length)],
        ['test:refused', String(refuse)],
      ],
    });
    const refused = await runIngest(flagged(true), { source: online(), store, clock: testClock });
    expect(refused.ok ? undefined : refused.error.code).toBe('E_ECFR_IMPORT_IN_PROGRESS');
    expect(store.latestSeq()).toBe(0);
    expect(unwrapReader(store).sourceStates()[0]?.detail).toEqual([
      ['test:items', '3'],
      ['test:refused', 'true'],
    ]);
    const done = await runIngest(flagged(false), { source: online(), store, clock: testClock });
    expect(done.ok).toBe(true);
    expect(unwrapReader(store).sourceStates()[0]?.detail).toEqual([
      ['test:items', '3'],
      ['test:refused', 'false'],
    ]);
  });

  it('leaves the source state alone when an offline run is stopped by its check', async () => {
    const result = await runIngest(
      {
        adapter: syntheticAdapter(calls),
        config: null,
        check: () => err({ code: 'E_ECFR_IMPORT_IN_PROGRESS', message: 'wait' }),
        detail: () => [['test:refused', 'true']],
      },
      {
        source: replaySource(memoryLog(syntheticFiles), { skipMissing: false }),
        store,
        clock: testClock,
      },
    );
    expect(result.ok).toBe(false);
    expect(unwrapReader(store).sourceStates()).toEqual([]);
  });
});

function unwrapReader(store: WorkingStore) {
  const reader = store.reader();
  if (!reader.ok) {
    throw new Error(reader.error.message);
  }
  return reader.value;
}
