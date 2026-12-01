import { copyFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { IsoDate, IsoTimestamp } from '../contracts/ids.ts';
import type { Draft } from '../contracts/records.ts';
import type { PeriodKey } from '../contracts/store.ts';
import { recordIdOf } from './identity.ts';
import { buildSnapshot, openSnapshot, verifySnapshot, type SnapshotFile } from './snapshot.ts';
import {
  batch,
  company,
  concept,
  fact,
  filing,
  memoryStore,
  part,
  passage,
  passageDraft,
  slot,
  tempDir,
  unwrap,
} from './testing.ts';
import type { WorkingStore } from './working.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((f) => {
    f();
  });
});

function track<T extends { close(): void }>(handle: T): T {
  cleanups.unshift(() => {
    handle.close();
  });
  return handle;
}

function dir(): string {
  const made = tempDir();
  cleanups.push(made.remove);
  return made.path;
}

const fy = slot('2023-01-01', '2023-12-31');
const text = passage('99 CFR 1.1', '2020-01-01', '2020-01-02', 'Lenders verify income.');
const later = passage(
  '99 CFR 1.1',
  '2021-01-01',
  '2021-01-02',
  'Lenders verify income and assets.',
);
const chunk = (p: typeof text) => ({
  passage: recordIdOf(passageDraft(p)),
  n: 0,
  heading: p.heading,
  text: p.text,
  tokens: 5,
});

const member: Draft = {
  kind: 'coverage',
  record: {
    scope: company(),
    kind: 'member',
    from: null,
    to: null,
    detail: [],
    asOf: '2024-02-01T00:00:00.000Z' as IsoTimestamp,
  },
};

// Two commits: facts, a coverage statement and a passage, then a later passage version and another fact.
function twoCommits(): WorkingStore {
  const s = track(memoryStore());
  const labels = [
    {
      entity: company(),
      labels: [
        {
          slot: recordIdOf({ kind: 'slot', record: fy }),
          label: { fiscalYear: 2023, periodClass: 'FY' as const },
          basis: 'anchored' as const,
          check: 'agrees' as const,
        },
      ],
    },
  ];
  const first = [...fact(fy, '100', filing(1, '2024-02-01')), passageDraft(text), member];
  unwrap(s.commit(batch(first, { labels, chunks: [chunk(text)] })));
  const second = [...fact(fy, '120', filing(2, '2024-05-01')), passageDraft(later)];
  unwrap(s.commit(batch(second, { chunks: [chunk(later)] })));
  return s;
}

const fyKey: PeriodKey = {
  entity: company(),
  concept: concept(),
  unit: 'USD',
  period: { by: 'label', label: { fiscalYear: 2023, periodClass: 'FY' } },
};

describe('buildSnapshot', () => {
  it('writes a file named by the snapshot id that verifies and leaves no sidecar files', () => {
    const s = twoCommits();
    const out = dir();
    const built = unwrap(buildSnapshot(s, 1, out));
    expect(built.id).toBe(unwrap(s.reader(1)).snapshot().id);
    expect(built.path).toBe(join(out, `${built.id}.habitat`));
    expect(unwrap(verifySnapshot(built.path))).toBe(built.id);
    track(unwrap(openSnapshot(built.path))).entities();
    expect(readdirSync(out)).toEqual([`${built.id}.habitat`]);
  });

  it('holds exactly the rows of its seq, so its reads equal the working store at that seq', () => {
    const s = twoCommits();
    const file = track(unwrap(openSnapshot(unwrap(buildSnapshot(s, 1, dir())).path)));
    const work = unwrap(s.reader(1));
    expect(file.snapshot()).toEqual(work.snapshot());
    expect(file.head(fyKey, 'latest')).toEqual(work.head(fyKey, 'latest'));
    expect(file.head(fyKey, 'latest')?.head.assertion.value).toBe('100');
    expect(file.passageVersions(part(), '99 CFR 1.1')).toEqual(
      work.passageVersions(part(), '99 CFR 1.1'),
    );
    expect(file.passageVersions(part(), '99 CFR 1.1')).toHaveLength(1);
    expect(file.fiscalPeriods(company())).toEqual(work.fiscalPeriods(company()));
    const db = new DatabaseSync(unwrap(buildSnapshot(s, 1, dir())).path, { readOnly: true });
    expect(db.prepare('SELECT count(*) AS n FROM chunk').get()?.n).toBe(1);
    expect(db.prepare('SELECT count(*) AS n FROM snapshot').get()?.n).toBe(1);
    db.close();
  });

  it('indexes only its own chunks, so lexical statistics belong to the snapshot', () => {
    const s = twoCommits();
    const first = track(unwrap(openSnapshot(unwrap(buildSnapshot(s, 1, dir())).path)));
    const second = track(unwrap(openSnapshot(unwrap(buildSnapshot(s, 2, dir())).path)));
    const at = { validAt: '2021-06-01' as IsoDate, known: 'latest' as const };
    const query = { terms: ['asset'], mode: 'or' as const, limit: 5, entity: null, at };
    expect(first.searchChunks(query)).toEqual([]);
    expect(second.searchChunks(query).map((h) => h.text)).toEqual([later.text]);
    // One chunk in the first file: every stem is in more than half of its chunks.
    expect(first.lexicalTerms('lenders verify')).toEqual([]);
    // Two chunks in the second: "asset" is in one of them, which is not more than half.
    expect(second.lexicalTerms('lenders assets')).toEqual(['asset']);
    expect(second.lexicalTerms('assets of lenders')).toEqual(['asset']);
  });

  it('refuses a commit whose slots a later batch relabelled', () => {
    const s = twoCommits();
    const fy24 = { fiscalYear: 2024, periodClass: 'FY' as const };
    const relabelled = [
      {
        entity: company(),
        labels: [
          {
            slot: recordIdOf({ kind: 'slot', record: fy }),
            label: fy24,
            basis: 'extrapolated' as const,
            check: 'unchecked' as const,
          },
        ],
      },
    ];
    const third = fact(fy, '130', filing(3, '2024-08-01'));
    expect(unwrap(s.commit(batch(third, { labels: relabelled }))).seq).toBe(3);
    for (const seq of [1, 2]) {
      const built = buildSnapshot(s, seq, dir());
      expect(!built.ok && built.error.code).toBe('E_SNAPSHOT_NOT_FOUND');
      expect(!built.ok && built.error.message).toContain('relabelled');
      const read = s.reader(seq);
      expect(!read.ok && read.error.code).toBe('E_SNAPSHOT_NOT_FOUND');
    }
    expect(unwrap(s.reader(0)).snapshot().seq).toBe(0);
    const file = track(unwrap(openSnapshot(unwrap(buildSnapshot(s, 3, dir())).path)));
    const key: PeriodKey = { ...fyKey, period: { by: 'label', label: fy24 } };
    expect(file.head(key, 'latest')?.head.assertion.value).toBe('130');
    expect(file.head(fyKey, 'latest')).toBeUndefined();
  });

  it('keeps earlier commits readable when a batch only labels slots they cannot see', () => {
    const s = twoCommits();
    const fresh = slot('2024-01-01', '2024-12-31');
    const labels = [
      {
        entity: company(),
        labels: [fy, fresh].map((record, i) => ({
          slot: recordIdOf({ kind: 'slot', record }),
          label: { fiscalYear: 2023 + i, periodClass: 'FY' as const },
          basis: 'anchored' as const,
          check: 'agrees' as const,
        })),
      },
    ];
    unwrap(s.commit(batch(fact(fresh, '140', filing(3, '2025-02-01')), { labels })));
    expect(unwrap(buildSnapshot(s, 1, dir())).id).toBe(unwrap(s.reader(1)).snapshot().id);
    expect(unwrap(s.reader(2)).head(fyKey, 'latest')?.head.assertion.value).toBe('120');
  });

  it('refuses a seq that is not a commit', () => {
    const s = twoCommits();
    for (const seq of [0, 3]) {
      const result = buildSnapshot(s, seq, dir());
      expect(!result.ok && result.error.code).toBe('E_SNAPSHOT_NOT_FOUND');
    }
  });

  it('reports E_STORE when the file cannot be written', () => {
    const s = twoCommits();
    const out = dir();
    const blocker = join(out, 'file');
    writeFileSync(blocker, '');
    const result = buildSnapshot(s, 1, join(blocker, 'below'));
    expect(!result.ok && result.error.code).toBe('E_STORE');
  });
});

describe('verifySnapshot', () => {
  function built(): string {
    return unwrap(buildSnapshot(twoCommits(), 2, dir())).path;
  }

  function edit(path: string, sql: string): void {
    const db = new DatabaseSync(path);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  }

  it('fails when one byte of one stored value changes', () => {
    const path = built();
    edit(path, "UPDATE assertion SET value = '130' WHERE value = '120'");
    const result = verifySnapshot(path);
    expect(!result.ok && result.error.code).toBe('E_SNAPSHOT_INVALID');
  });

  it('fails, without throwing, when a column no longer parses', () => {
    const path = built();
    edit(path, "UPDATE coverage SET detail = 'not json'");
    const result = verifySnapshot(path);
    expect(!result.ok && result.error.code).toBe('E_SNAPSHOT_INVALID');
  });

  it('fails when a record row is removed, or the manifest is altered', () => {
    const removed = built();
    edit(removed, 'PRAGMA foreign_keys = OFF; DELETE FROM assertion WHERE value = 120');
    expect(verifySnapshot(removed).ok).toBe(false);
    const altered = built();
    edit(altered, "UPDATE snapshot SET manifest = CAST(manifest || x'00' AS BLOB)");
    expect(verifySnapshot(altered).ok).toBe(false);
  });

  it('fails when the stored published date is not the latest known date of the rows', () => {
    const path = built();
    expect(track(unwrap(openSnapshot(path))).snapshot().published).toBe('2024-05-01');
    for (const published of ["'2099-01-01'", "'2024-02-01'", 'NULL']) {
      const tampered = built();
      edit(tampered, `UPDATE snapshot SET published = ${published}`);
      const result = verifySnapshot(tampered);
      expect(!result.ok && result.error.code).toBe('E_SNAPSHOT_INVALID');
      expect(!result.ok && result.error.message).toContain('published');
    }
    expect(unwrap(verifySnapshot(path))).toBeDefined();
  });

  it('fails when a row is newer than the snapshot or the file is renamed', () => {
    const newer = built();
    edit(newer, 'UPDATE snapshot SET seq = 1');
    expect(verifySnapshot(newer).ok).toBe(false);
    const original = built();
    const renamed = join(dir(), 'copy.habitat');
    copyFileSync(original, renamed);
    const result = verifySnapshot(renamed);
    expect(!result.ok && result.error.message).toMatch(/named copy\.habitat/);
  });

  it('fails on a file with no snapshot row, and on a path that is not a store', () => {
    const empty = built();
    edit(empty, 'DELETE FROM snapshot');
    expect(verifySnapshot(empty).ok).toBe(false);
    const opened = openSnapshot(empty);
    expect(!opened.ok && opened.error.code).toBe('E_SNAPSHOT_INVALID');
    const missing = verifySnapshot(join(dir(), 'missing.habitat'));
    expect(!missing.ok && missing.error.code).toBe('E_STORE');
    expect(openSnapshot(join(dir(), 'missing.habitat')).ok).toBe(false);
    const plain = join(dir(), 'plain.habitat');
    edit(plain, 'CREATE TABLE t (x INTEGER)');
    const notStore = openSnapshot(plain);
    expect(!notStore.ok && notStore.error.code).toBe('E_STORE');
  });

  it('refuses to open a file whose snapshot id does not match its manifest', () => {
    const path = built();
    edit(path, 'UPDATE snapshot SET id = zeroblob(32)');
    const opened = openSnapshot(path);
    expect(!opened.ok && opened.error.code).toBe('E_SNAPSHOT_INVALID');
  });
});

describe('openSnapshot', () => {
  it('opens read-only', () => {
    const path = unwrap(buildSnapshot(twoCommits(), 2, dir())).path;
    const file: SnapshotFile = track(unwrap(openSnapshot(path)));
    expect(file.snapshot().seq).toBe(2);
    expect(() => {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        db.exec("INSERT INTO meta (key, value) VALUES ('x', 'y')");
      } finally {
        db.close();
      }
    }).toThrow(/readonly/);
  });
});
