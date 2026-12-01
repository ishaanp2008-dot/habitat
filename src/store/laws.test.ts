import { DatabaseSync } from 'node:sqlite';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import type { IsoDate } from '../contracts/ids.ts';
import type { Draft, FilingDraft, PassageDraft } from '../contracts/records.ts';
import type { EntityLabels, Known, PeriodKey, StoreReader } from '../contracts/store.ts';
import { recordIdOf } from './identity.ts';
import { buildSnapshot, openSnapshot, verifySnapshot } from './snapshot.ts';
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

function store(): WorkingStore {
  const s = memoryStore();
  cleanups.unshift(() => {
    s.close();
  });
  return s;
}

// A tiny domain so that ties and collisions are common: two slots of one labelled group, six
// filings sharing filing dates and acceptance times, and values that round to one another.
const slots = [slot('2023-01-01', '2023-03-31'), slot('2023-01-02', '2023-03-31')];
const filings: FilingDraft[] = [
  filing(1, '2023-05-01'),
  filing(2, '2023-05-01', '2023-05-01T10:00:00.000Z'),
  filing(3, '2023-08-01', '2023-08-01T09:00:00.000Z'),
  filing(4, '2023-08-01'),
  filing(5, '2024-01-01', '2024-01-01T20:00:00.000Z'),
  filing(6, '2024-01-01', '2024-01-01T20:00:00.000Z'),
];
const laterFilings = [filing(7, '2025-01-01'), filing(8, '2025-03-01', '2025-03-01T08:00:00.000Z')];
const knowns: Known[] = [
  '2023-04-30',
  '2023-05-01',
  '2023-08-01',
  '2023-12-31',
  '2024-01-01',
  'latest',
  'as_reported',
] as Known[];

const label = { fiscalYear: 2023, periodClass: 'Q1' as const };
const labels: EntityLabels = {
  entity: company(),
  labels: slots.map((s) => ({
    slot: recordIdOf({ kind: 'slot', record: s }),
    label,
    basis: 'anchored',
    check: 'agrees',
  })),
};
// Labels may only name stored slots, so every labelled batch carries both slots.
const slotDrafts: Draft[] = slots.map((record) => ({ kind: 'slot', record }));
const conceptDraft: Draft = {
  kind: 'concept',
  record: { key: concept(), label: 'Revenues', description: null, asOf: '2024-01-01' as IsoDate },
};
const key: PeriodKey = {
  entity: company(),
  concept: concept(),
  unit: 'USD',
  period: { by: 'label', label },
};

interface Fact {
  readonly slot: number;
  readonly filing: FilingDraft;
  readonly value: string;
}

const factOf = (values: readonly string[], from: readonly FilingDraft[]) =>
  fc.record({
    slot: fc.nat({ max: slots.length - 1 }),
    filing: fc.constantFrom(...from),
    value: fc.constantFrom(...values),
  });

const roundingValues = ['2062000', '2100000', '2062', '2000000', '5'];
// Two significant digits each, no ratio near a power of a thousand: every change is `changed`.
const plainValues = ['11', '13', '17', '19', '23'];

const draftsFor = (f: Fact): [Draft, Draft, Draft] =>
  fact(slots[f.slot] ?? slot(null, '2023-03-31'), f.value, f.filing);
const draftsOf = (facts: readonly Fact[]): Draft[] => facts.flatMap(draftsFor);

function commitFacts(s: WorkingStore, facts: readonly Fact[]): void {
  unwrap(s.commit(batch([...slotDrafts, ...draftsOf(facts)], { labels: [labels] })));
}

// The read order of the contract, written out independently of the SQL.
function readOrder(facts: readonly Fact[]): Fact[] {
  const unique = new Map(facts.map((f) => [recordIdOf(draftsFor(f)[2]), f]));
  return [...unique.entries()]
    .sort(([ida, a], [idb, b]) => {
      // A null acceptance time is the empty string here, which sorts before any timestamp.
      const keyA = [a.filing.filed, a.filing.accepted ?? '', a.filing.accession, ida];
      const keyB = [b.filing.filed, b.filing.accepted ?? '', b.filing.accession, idb];
      const at = keyA.findIndex((part, i) => part !== keyB[i]);
      return at === -1 ? 0 : (keyA[at] ?? '') < (keyB[at] ?? '') ? -1 : 1;
    })
    .map(([, f]) => f);
}

// The classes of the specification (section 4.2) written out for the test domain alone: positive
// integers small enough for exact float arithmetic, in a unit that is not a share count. It shares
// no code with `head.ts` or `core/decimal.ts`.
const significant = (v: string): number => v.replace(/0+$/, '').length;
const roundedTo = (v: number, digits: number): number => {
  const unit = 10 ** (String(v).length - digits);
  return Math.round(v / unit) * unit;
};

function referenceClass(head: string, next: string): string {
  if (head === next) {
    return 'confirmed';
  }
  const [h, n] = [Number(head), Number(next)];
  const [sh, sn] = [significant(head), significant(next)];
  if (Math.min(sh, sn) >= 2 && sh !== sn) {
    const [coarse, fine] = sh < sn ? [h, n] : [n, h];
    if (roundedTo(fine, Math.min(sh, sn)) === coarse) {
      return 'rounding';
    }
  }
  const ratio = Math.max(h, n) / Math.min(h, n);
  if ([1e3, 1e6, 1e9].some((target) => Math.abs(ratio - target) <= 0.005 * target)) {
    return 'rescaled';
  }
  return 'changed';
}

// The fold of the specification: the class of each value and the head value after it.
function referenceFold(values: readonly string[]): [string, string][] {
  const steps: [string, string][] = [];
  let head: string | undefined;
  for (const value of values) {
    if (head === undefined) {
      head = value;
      steps.push(['first', head]);
      continue;
    }
    const kind = referenceClass(head, value);
    if (
      kind === 'rescaled' ||
      kind === 'changed' ||
      (kind === 'rounding' && significant(value) > significant(head))
    ) {
      head = value;
    }
    steps.push([kind, head]);
  }
  return steps;
}

function knownBy(facts: readonly Fact[], known: Known): Fact[] {
  const ordered = readOrder(facts);
  if (known === 'as_reported') {
    return ordered.slice(0, 1);
  }
  return ordered.filter((f) => known === 'latest' || f.filing.filed <= known);
}

describe('law: the head is the brute-force head of the group', () => {
  it('when every change is a change, the head value is that of the last assertion known', () => {
    fc.assert(
      fc.property(
        fc.array(factOf(plainValues, filings), { minLength: 1, maxLength: 10 }),
        (facts) => {
          const s = store();
          commitFacts(s, facts);
          const reader = unwrap(s.reader());
          for (const known of knowns) {
            const expected = knownBy(facts, known).at(-1);
            const head = reader.head(key, known);
            expect(head?.head.assertion.value).toBe(expected?.value);
            if (head !== undefined && known !== 'latest' && known !== 'as_reported') {
              expect(head.head.filing.filed <= known).toBe(true);
            }
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it('with roundings and rescales, the head and classes are the reference fold', () => {
    fc.assert(
      fc.property(
        fc.array(factOf(roundingValues, filings), { minLength: 1, maxLength: 10 }),
        (facts) => {
          const s = store();
          commitFacts(s, facts);
          const reader = unwrap(s.reader());
          for (const known of knowns) {
            const steps = referenceFold(knownBy(facts, known).map((f) => f.value));
            const head = reader.head(key, known);
            expect(head?.head.assertion.value).toBe(steps.at(-1)?.[1]);
            const history = unwrap(reader.history(key, known, { cursor: null, limit: 200 }));
            expect(history.rows.map((r) => [r.class, r.head])).toEqual(steps);
            const counted = steps.slice(1).filter(([kind]) => kind === 'changed').length;
            expect(head?.changes.changed ?? 0).toBe(counted);
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it('reads a value restated in rounder form as three roundings and keeps the precise head', () => {
    // The shape of the specification's fixture sequence (4.2): a 10-K value, the same value
    // rounded in three later filings, then the precise value again.
    const s = store();
    // Filings 1 to 5 are read in the order 1, 2, 4, 3, 5; only the first and last are precise.
    const facts = filings.slice(0, 5).map((f, i) => ({
      slot: i % 2,
      filing: f,
      value: i === 0 || i === 4 ? '2062000000' : '2100000000',
    }));
    commitFacts(s, facts);
    const reader = unwrap(s.reader());
    expect(reader.head(key, '2023-04-30' as Known)).toBeUndefined();
    for (const known of knowns.filter((k) => k !== '2023-04-30')) {
      expect(reader.head(key, known)?.head.assertion.value).toBe('2062000000');
      expect(reader.head(key, known)?.changes.changed).toBe(0);
    }
    expect(reader.head(key, 'latest')?.changes).toEqual({
      confirmed: 1,
      rounding: 3,
      rescaled: 0,
      changed: 0,
    });
  });
});

describe('law: no look-ahead', () => {
  it('a read at knowledge date K is unchanged by assertions filed after K', () => {
    const facts = fc.array(factOf(roundingValues, filings), { minLength: 1, maxLength: 8 });
    const later = fc.array(factOf(roundingValues, laterFilings), { minLength: 1, maxLength: 4 });
    fc.assert(
      fc.property(facts, later, (before, after) => {
        const s = store();
        commitFacts(s, before);
        const first = unwrap(s.reader());
        commitFacts(s, after);
        const second = unwrap(s.reader());
        for (const known of knowns.filter((k) => k !== 'latest')) {
          // The value and counts are bounded by K. Group membership is snapshot-scoped (spec 4.4),
          // so it may change with any commit; it is equal here only because both batches commit
          // the same two slots under the same labels.
          const [now, then] = [second.head(key, known), first.head(key, known)];
          expect(now?.head).toEqual(then?.head);
          expect(now?.changes).toEqual(then?.changes);
          expect(now?.group).toEqual(then?.group);
          const rows = (r: StoreReader) =>
            unwrap(r.history(key, known, { cursor: null, limit: 200 })).rows;
          expect(rows(second)).toEqual(rows(first));
        }
      }),
      { numRuns: 40 },
    );
  });
});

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

  it('a built file verifies, reads like the working store at its seq, and a changed value fails', () => {
    fc.assert(
      fc.property(
        fc.array(unit, { minLength: 1, maxLength: 6 }),
        fc.array(unit, { minLength: 1, maxLength: 4 }),
        fc.nat(),
        (first, second, pick) => {
          const s = store();
          const firstDrafts = [...slotDrafts, conceptDraft, ...first.flat()];
          unwrap(s.commit(batch(firstDrafts, { labels: [labels] })));
          const seq = s.latestSeq();
          unwrap(s.commit(batch([...slotDrafts, ...second.flat()], { labels: [labels] })));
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
  });
});
