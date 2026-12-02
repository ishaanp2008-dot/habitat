import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { Decimal, RecordId, Sha256Hex } from '../contracts/ids.ts';
import type { Draft } from '../contracts/records.ts';
import type { FetchLogEntry } from '../contracts/store.ts';
import type { IsoTimestamp } from '../core/date.ts';
import { recordIdOf } from './identity.ts';
import { openStore, type WorkingStore } from './working.ts';
import {
  batch,
  fact,
  filing,
  memoryStore,
  passage,
  passageDraft,
  slot,
  tempDir,
  testVersions,
  unwrap,
} from './testing.ts';

const open: WorkingStore[] = [];
const cleanups: (() => void)[] = [];

function store(): WorkingStore {
  const s = memoryStore();
  open.push(s);
  return s;
}

afterEach(() => {
  open.splice(0).forEach((s) => {
    s.close();
  });
  cleanups.splice(0).forEach((f) => {
    f();
  });
});

const fy23 = slot('2023-01-01', '2023-12-31');
const first = fact(fy23, '100', filing(1, '2024-02-01'));

const added = (drafts: readonly Draft[]) => (s: WorkingStore) => unwrap(s.commit(batch(drafts)));

describe('commit', () => {
  it('inserts new records under the next seq and records a snapshot', () => {
    const s = store();
    const result = added(first)(s);
    expect(result.seq).toBe(1);
    expect(result.unchanged).toBe(0);
    expect(Object.fromEntries(result.added)).toEqual({
      entity: 0,
      concept: 0,
      filing: 1,
      slot: 1,
      assertion: 1,
      passage: 0,
      coverage: 0,
    });
    expect(s.latestSeq()).toBe(1);
    expect(unwrap(s.reader()).snapshot()).toMatchObject({ id: result.snapshot, seq: 1 });
  });

  it('adds nothing and writes no snapshot when every record is already held', () => {
    const s = store();
    const once = added(first)(s);
    const twice = added([...first, ...first])(s);
    expect(twice).toEqual({
      seq: null,
      added: once.added.map(([kind]) => [kind, 0]),
      unchanged: 6,
      snapshot: once.snapshot,
    });
    expect(s.latestSeq()).toBe(1);
  });

  it('counts a draft repeated within one batch once', () => {
    const result = added([...first, ...first])(store());
    expect(result.unchanged).toBe(3);
    expect(result.added.reduce((sum, [, n]) => sum + n, 0)).toBe(3);
  });

  it('accepts drafts in any order, children before parents included', () => {
    const result = added([...first].reverse())(store());
    expect(result.seq).toBe(1);
  });

  it('refuses a second, different filing for an accession and writes nothing', () => {
    const s = store();
    added(first)(s);
    const other = filing(1, '2024-02-02');
    const result = s.commit(batch(fact(slot('2022-01-01', '2022-12-31'), '5', other)));
    expect(!result.ok && result.error.code).toBe('E_SEC_FILING_CONFLICT');
    expect(s.latestSeq()).toBe(1);
    const reader = unwrap(s.reader());
    expect(reader.snapshot().manifest.counts).toContainEqual(['slot', 1]);
  });

  it('refuses a batch whose normalizer version differs from the one the store holds', () => {
    const s = store();
    added(first)(s);
    const result = s.commit(
      batch(fact(fy23, '101', filing(2, '2024-03-01')), { normalizerVersion: 2 }),
    );
    expect(!result.ok && result.error.code).toBe('E_STORE');
    expect(s.latestSeq()).toBe(1);
  });

  it('rolls back and reports E_STORE when a row breaks the schema', () => {
    const s = store();
    const filingDraft: Draft = { kind: 'filing', record: filing(1, '2024-02-01') };
    const orphan: Draft = {
      kind: 'assertion',
      record: {
        slot: 'f'.repeat(64) as RecordId,
        value: '1' as Decimal,
        filing: recordIdOf(filingDraft),
      },
    };
    const result = s.commit(batch([filingDraft, orphan]));
    expect(!result.ok && result.error.code).toBe('E_STORE');
    expect(s.latestSeq()).toBe(0);
    expect(unwrap(s.reader()).filing(filing(1, '2024-02-01').accession)).toBeUndefined();
  });

  it('lists each source in the manifest with its normalizer version', () => {
    const s = store();
    added(first)(s);
    const text = passage('99 CFR 1.1', '2020-01-01', '2020-01-01', 'Text.');
    unwrap(s.commit(batch([passageDraft(text)], { source: 'ecfr', normalizerVersion: 3 })));
    expect(unwrap(s.reader()).snapshot().manifest.normalizers).toEqual([
      ['ecfr', 3],
      ['sec', 1],
    ]);
  });

  it('writes a chunk once per passage and position', () => {
    const s = store();
    const text = passage('99 CFR 1.1', '2020-01-01', '2020-01-01', 'Lenders verify income.');
    const id = recordIdOf(passageDraft(text));
    const chunk = { passage: id, n: 0, heading: 'H', text: 'Lenders verify income.', tokens: 6 };
    unwrap(s.commit(batch([passageDraft(text)], { source: 'ecfr', chunks: [chunk, chunk] })));
    unwrap(s.commit(batch([passageDraft(text)], { source: 'ecfr', chunks: [chunk] })));
    expect(s.chunksWithoutVectors('m')).toEqual([chunk]);
    const reader = unwrap(s.reader());
    const hits = reader.searchChunks({
      terms: ['incom'],
      mode: 'and',
      limit: 10,
      entity: null,
      at: null,
    });
    expect(hits).toHaveLength(1);
  });
});

describe('fetch log and source state', () => {
  const entry = (fetchedAt: string, status: number, blob: string | null): FetchLogEntry => ({
    url: 'https://example.test/a',
    cursor: '-',
    fetchedAt: fetchedAt as IsoTimestamp,
    status,
    blob: blob as Sha256Hex | null,
  });

  it('returns the latest successful fetch of a url and cursor', () => {
    const s = store();
    s.recordFetch(entry('2024-01-01T00:00:00.000Z', 200, 'a'.repeat(64)));
    s.recordFetch(entry('2024-01-03T00:00:00.000Z', 503, null));
    s.recordFetch(entry('2024-01-02T00:00:00.000Z', 200, 'b'.repeat(64)));
    expect(s.lastFetch('https://example.test/a', '-')).toEqual(
      entry('2024-01-02T00:00:00.000Z', 200, 'b'.repeat(64)),
    );
    expect(s.lastFetch('https://example.test/a', 'other')).toBeUndefined();
  });

  it('keeps one state per source, with its detail sorted by key', () => {
    const s = store();
    const state = {
      source: 'ecfr' as const,
      normalizerVersion: 1,
      checkedAt: null,
      detail: [
        ['ecfr:99:up_to_date_as_of', '2024-01-01'],
        ['ecfr:98:up_to_date_as_of', '2024-01-02'],
      ] as const,
    };
    s.setSourceState(state);
    s.setSourceState({ ...state, checkedAt: '2024-01-03T00:00:00.000Z' as IsoTimestamp });
    expect(unwrap(s.reader()).sourceStates()).toEqual([
      {
        ...state,
        checkedAt: '2024-01-03T00:00:00.000Z',
        detail: [...state.detail].reverse(),
      },
    ]);
  });
});

describe('chunk vectors', () => {
  // Two passages with one chunk each; the first chunk written is chunk 1.
  function withChunks(): { s: WorkingStore; a: RecordId; b: RecordId } {
    const s = store();
    const [a, b] = ['99 CFR 1.1', '99 CFR 1.2'].map((path) =>
      passageDraft(passage(path, '2020-01-01', '2020-01-01', `Text of ${path}.`)),
    ) as [Draft, Draft];
    const chunk = (draft: Draft) => ({
      passage: recordIdOf(draft),
      n: 0,
      heading: 'H',
      text: 'T',
      tokens: 1,
    });
    unwrap(s.commit(batch([a, b], { source: 'ecfr', chunks: [chunk(a), chunk(b)] })));
    return { s, a: recordIdOf(a), b: recordIdOf(b) };
  }

  it('stores float32 vectors, replaces one per chunk and serves them in chunk order', () => {
    const { s, a, b } = withChunks();
    s.writeChunkVectors('m', [{ passage: b, n: 0, vector: Float32Array.of(3, 4) }]);
    expect(s.chunksWithoutVectors('m').map((c) => c.passage)).toEqual([a]);
    s.writeChunkVectors('m', [{ passage: a, n: 0, vector: Float32Array.of(1, 2.5) }]);
    s.writeChunkVectors('m', [{ passage: a, n: 0, vector: Float32Array.of(1, 2) }]);
    expect(unwrap(s.reader()).chunkVectors('m')).toEqual({
      model: 'm',
      dim: 2,
      chunks: [1, 2],
      vectors: Float32Array.of(1, 2, 3, 4),
    });
    expect(unwrap(s.reader()).chunkVectors('other')).toBeUndefined();
  });

  it('refuses a vector of another length or for a chunk it does not hold', () => {
    const { s, a } = withChunks();
    s.writeChunkVectors('m', [{ passage: a, n: 0, vector: Float32Array.of(1, 2) }]);
    expect(() => {
      s.writeChunkVectors('m', [{ passage: a, n: 0, vector: Float32Array.of(1) }]);
    }).toThrow(RangeError);
    expect(() => {
      s.writeChunkVectors('m', [{ passage: a, n: 1, vector: Float32Array.of(1, 2) }]);
    }).toThrow(RangeError);
  });
});

describe('openStore', () => {
  it('creates a WAL store on disk and reopens it with its commits', () => {
    const dir = tempDir();
    cleanups.push(dir.remove);
    const path = join(dir.path, 'work.db');
    const s = unwrap(openStore(path, testVersions));
    const committed = added(first)(s);
    s.close();
    const again = unwrap(openStore(path, testVersions));
    open.push(again);
    expect(again.latestSeq()).toBe(1);
    expect(unwrap(again.reader(1)).snapshot().id).toBe(committed.snapshot);
    const db = new DatabaseSync(path, { readOnly: true });
    expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
    db.close();
  });

  it('refuses a database of another schema version and a path it cannot open', () => {
    const dir = tempDir();
    cleanups.push(dir.remove);
    const path = join(dir.path, 'other.db');
    const db = new DatabaseSync(path);
    db.exec(
      "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('schema_version', '0');",
    );
    db.close();
    const result = openStore(path, testVersions);
    expect(!result.ok && result.error.code).toBe('E_STORE');
    const missing = openStore(join(dir.path, 'no', 'such', 'dir.db'), testVersions);
    expect(!missing.ok && missing.error.code).toBe('E_STORE');
  });

  it('refuses to reopen a store under another chunker, encoding or metric map version', () => {
    const dir = tempDir();
    cleanups.push(dir.remove);
    const path = join(dir.path, 'work.db');
    const s = unwrap(openStore(path, testVersions));
    added(first)(s);
    s.close();
    const others = [
      { ...testVersions, chunkerVersion: testVersions.chunkerVersion + 1 },
      { ...testVersions, encodingVersion: testVersions.encodingVersion + 1 },
      { ...testVersions, metricMapHash: '1'.repeat(64) as Sha256Hex },
    ];
    const fields = ['chunkerVersion', 'encodingVersion', 'metricMapHash'];
    others.forEach((versions, i) => {
      const result = openStore(path, versions);
      expect(!result.ok && result.error.code).toBe('E_STORE');
      expect(!result.ok && result.error.message).toContain(fields[i]);
      expect(!result.ok && result.error.message).toContain('rebuild it');
    });
    const same = unwrap(openStore(path, testVersions));
    open.push(same);
    expect(same.latestSeq()).toBe(1);
  });

  it('opens an empty store under any versions', () => {
    const dir = tempDir();
    cleanups.push(dir.remove);
    const path = join(dir.path, 'work.db');
    unwrap(openStore(path, testVersions)).close();
    const other = { ...testVersions, chunkerVersion: testVersions.chunkerVersion + 1 };
    const again = unwrap(openStore(path, other));
    open.push(again);
    expect(again.latestSeq()).toBe(0);
  });

  it('serves the empty snapshot at seq 0 and refuses a seq that is not a commit', () => {
    const s = store();
    expect(unwrap(s.reader()).snapshot()).toMatchObject({ seq: 0, published: null });
    const result = s.reader(1);
    expect(!result.ok && result.error.code).toBe('E_SNAPSHOT_NOT_FOUND');
    expect(!result.ok && result.error.message).toBe(
      'E_SNAPSHOT_NOT_FOUND: commit 1 does not exist in this store.',
    );
  });
});
