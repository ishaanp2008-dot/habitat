import { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import type { IsoDate } from '../contracts/ids.ts';
import type { Draft, PassageDraft } from '../contracts/records.ts';
import type { StoreReader } from '../contracts/store.ts';
import {
  conceptDraft,
  draftsOf,
  factOf,
  filings,
  key,
  knowns,
  labels,
  roundingValues,
  slotDrafts,
} from './laws-testing.ts';
import { buildSnapshot, openSnapshot, verifySnapshot } from './snapshot.ts';
import {
  batch,
  chunksOf,
  company,
  concept,
  memoryStore,
  part,
  passage,
  passageDraft,
  tempDir,
  unwrap,
} from './testing.ts';
import type { WorkingStore } from './working.ts';

// Laws of snapshot ids, passage validity and snapshot files, as properties over the tiny domain
// of laws-testing.ts.
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((f) => {
    f();
  });
});

function store(): WorkingStore {
  const s = memoryStore();
  cleanups.unshift(() => {
    s.close();
  });
  return s;
}

// Units that commit together: one fact (slot, filing, assertion) or one passage version.
const passageDays = ['2020-01-01', '2020-06-01', '2021-01-01', '2021-06-01'];
const passageVersion = fc
  .record({
    path: fc.constantFrom('99 CFR 1.1', '99 CFR 1.2'),
    valid: fc.constantFrom(...passageDays),
    known: fc.constantFrom(...passageDays),
    text: fc.constantFrom('First text.', 'Second text.'),
    removed: fc.boolean(),
  })
  .map((v) => passage(v.path, v.valid, v.known, v.text, { removed: v.removed }));
const unit = fc.oneof(
  factOf(roundingValues, filings).map((f) => draftsOf([f])),
  passageVersion.map((p) => [passageDraft(p)]),
);

describe('law: snapshot ids depend only on the set of records', () => {
  it('gives one id for one set of units, whatever the batch split and order', () => {
    fc.assert(
      fc.property(
        fc.array(unit, { minLength: 1, maxLength: 8 }),
        fc.array(fc.nat(), { minLength: 8, maxLength: 8 }),
        fc.array(fc.nat({ max: 3 }), { minLength: 8, maxLength: 8 }),
        (units, order, batchOf) => {
          const whole = store();
          unwrap(whole.commit(batch(units.flat())));
          const shuffled = units
            .map((u, i) => ({ u, k: order[i] ?? 0, b: batchOf[i] ?? 0 }))
            .sort((a, b) => a.k - b.k);
          const split = store();
          for (let b = 0; b <= 3; b++) {
            unwrap(split.commit(batch(shuffled.filter((x) => x.b === b).flatMap((x) => x.u))));
          }
          expect(unwrap(split.reader()).snapshot().id).toBe(unwrap(whole.reader()).snapshot().id);
        },
      ),
      { numRuns: 60 },
    );
  });

  it('adds nothing when the same batch is committed twice', () => {
    fc.assert(
      fc.property(fc.array(unit, { minLength: 1, maxLength: 6 }), (units) => {
        const s = store();
        const once = unwrap(s.commit(batch(units.flat())));
        const twice = unwrap(s.commit(batch(units.flat())));
        expect(twice.seq).toBeNull();
        expect(twice.snapshot).toBe(once.snapshot);
        expect(twice.added.every(([, n]) => n === 0)).toBe(true);
        expect(s.latestSeq()).toBe(1);
      }),
      { numRuns: 40 },
    );
  });
});

describe('law: passage validity intervals for one path never overlap', () => {
  it('every in-force read lies in its own interval, and distinct intervals are disjoint', () => {
    const dates = ['2019-12-31', ...passageDays, '2020-03-01', '2021-03-01', '2022-01-01'];
    fc.assert(
      fc.property(fc.array(passageVersion, { minLength: 1, maxLength: 8 }), (versions) => {
        const s = store();
        unwrap(s.commit(batch(versions.map(passageDraft), { source: 'ecfr' })));
        const reader = unwrap(s.reader());
        for (const known of [...passageDays, 'latest'] as const) {
          for (const path of ['99 CFR 1.1', '99 CFR 1.2']) {
            const intervals = new Map<string, readonly [string, string]>();
            for (const at of dates) {
              const read = reader.passageAt(part(), path, at as IsoDate, known as IsoDate);
              if (read.status === 'in_force') {
                const to = read.validTo ?? '9999-12-31';
                expect(read.passage.validFrom <= at && at < to).toBe(true);
                expect(read.passage.removed).toBe(false);
                intervals.set(read.passage.id, [read.passage.validFrom, to]);
              }
            }
            const list = [...intervals.values()].sort();
            list.forEach(([, to], i) => {
              const next = list[i + 1];
              if (next !== undefined) {
                expect(to <= next[0]).toBe(true);
              }
            });
          }
        }
      }),
      { numRuns: 60 },
    );
  });
});

describe('law: snapshot files', () => {
  const versionsFor = (p: PassageDraft) => [p.path, p.validFrom] as const;

  // Every run builds and reads snapshot files on disk, so this test has a longer timeout.
  it('a built file verifies, reads like the working store at its seq, and a changed value fails', () => {
    fc.assert(
      fc.property(
        fc.array(unit, { minLength: 1, maxLength: 6 }),
        fc.array(unit, { minLength: 1, maxLength: 4 }),
        fc.nat(),
        (first, second, pick) => {
          const s = store();
          const commit = (drafts: readonly Draft[]) => {
            const chunks = drafts.flatMap((d) => (d.kind === 'passage' ? chunksOf(d.record) : []));
            unwrap(s.commit(batch(drafts, { labels: [labels], chunks })));
          };
          commit([...slotDrafts, conceptDraft, ...first.flat()]);
          const seq = s.latestSeq();
          commit([...slotDrafts, ...second.flat()]);
          const dir = tempDir();
          cleanups.push(dir.remove);
          const built = unwrap(buildSnapshot(s, seq, dir.path));
          expect(unwrap(verifySnapshot(built.path))).toBe(built.id);

          const file = unwrap(openSnapshot(built.path));
          const work = unwrap(s.reader(seq));
          try {
            expect(file.snapshot()).toEqual(work.snapshot());
            expect(file.groups(company(), concept())).toEqual(work.groups(company(), concept()));
            for (const known of knowns) {
              expect(file.head(key, known)).toEqual(work.head(key, known));
              const pages = (r: StoreReader) => {
                const one = unwrap(r.history(key, known, { cursor: null, limit: 2 }));
                const cursor = one.nextCursor;
                const two =
                  cursor === null ? undefined : r.history(key, known, { cursor, limit: 200 });
                return [one.rows, two === undefined ? [] : unwrap(two).rows];
              };
              expect(pages(file)).toEqual(pages(work));
            }
            expect(file.fiscalPeriods(company())).toEqual(work.fiscalPeriods(company()));
            expect(file.entities()).toEqual(work.entities());
            expect(file.coverage(company())).toEqual(work.coverage(company()));
            // The second batch adds no concept, so both concept indexes hold the same rows.
            const query = { terms: ['revenu'], mode: 'or' as const, limit: 5, entity: null };
            expect(file.searchConcepts(query)).toEqual(work.searchConcepts(query));
            expect(file.searchConcepts(query)).toHaveLength(1);
            const paths = first
              .flat()
              .flatMap((d) => (d.kind === 'passage' ? [versionsFor(d.record)] : []));
            for (const [path, validFrom] of paths) {
              expect(file.passageAt(part(), path, validFrom, 'latest')).toEqual(
                work.passageAt(part(), path, validFrom, 'latest'),
              );
            }
          } finally {
            file.close();
          }

          const db = new DatabaseSync(built.path);
          const values = db.prepare('SELECT value FROM assertion ORDER BY id').all();
          const target = values[pick % Math.max(values.length, 1)]?.value;
          if (typeof target === 'string') {
            const changed = target.startsWith('9') ? `8${target.slice(1)}` : `9${target.slice(1)}`;
            db.prepare('UPDATE assertion SET value = ? WHERE value = ?').run(changed, target);
          }
          db.close();
          expect(verifySnapshot(built.path).ok).toBe(typeof target !== 'string');
        },
      ),
      { numRuns: 15 },
    );
  }, 60_000);
});
