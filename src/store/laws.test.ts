import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import type { Known, StoreReader } from '../contracts/store.ts';
import { recordIdOf } from './identity.ts';
import {
  commitFacts,
  draftsFor,
  factOf,
  filings,
  key,
  knowns,
  laterFilings,
  plainValues,
  roundingValues,
  type Fact,
} from './laws-testing.ts';
import { memoryStore, unwrap } from './testing.ts';
import type { WorkingStore } from './working.ts';

// Laws of the group head, checked against reference implementations over a tiny domain
// (laws-testing.ts). record-laws.test.ts holds the laws of snapshot ids, passages and files.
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

// The classes `classifyChange` documents, written out for the test domain alone: positive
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

// The fold `foldValues` documents: the class of each value and the head value after it.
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
    // A common restatement pattern: a 10-K value, the same value rounded in three later
    // filings, then the precise value again.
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
          // The value and counts are bounded by K. Group membership is snapshot-scoped,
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
