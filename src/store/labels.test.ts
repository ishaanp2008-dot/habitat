import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import type { FiscalLabel } from '../contracts/ids.ts';
import type { Draft } from '../contracts/records.ts';
import type { EntityLabels, LabelBasis, LabelCheck, StoreReader } from '../contracts/store.ts';
import { recordIdOf } from './identity.ts';
import { buildSnapshot, openSnapshot } from './snapshot.ts';
import {
  batch,
  company,
  concept,
  fact,
  filing,
  memoryStore,
  slot,
  tempDir,
  unwrap,
} from './testing.ts';
import { storeInternals, type WorkingStore } from './working.ts';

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

// Three slots whose labels differ between commits, so that grouping depends on the label set read.
const slots = [
  slot('2023-01-01', '2023-12-31'),
  slot('2023-01-02', '2023-12-31'),
  slot('2024-01-01', '2024-03-31'),
];
const slotDrafts: Draft[] = slots.map((record) => ({ kind: 'slot', record }));
const labelChoices: FiscalLabel[] = [
  { fiscalYear: 2023, periodClass: 'FY' },
  { fiscalYear: 2024, periodClass: 'FY' },
  { fiscalYear: 2024, periodClass: 'Q1' },
];
const bases: LabelBasis[] = ['anchored', 'extrapolated'];
const checks: LabelCheck[] = ['agrees', 'disagrees', 'unchecked'];

interface Step {
  readonly values: readonly (readonly [number, string])[];
  // One entry per slot: an index into labelChoices with a basis and check, or null for no label.
  readonly labels: readonly ({ label: number; basis: number; check: number } | null)[] | null;
}

const step = fc.record({
  values: fc.array(fc.tuple(fc.nat({ max: 2 }), fc.constantFrom('10', '11', '12')), {
    maxLength: 3,
  }),
  labels: fc.option(
    fc.array(
      fc.option(
        fc.record({
          label: fc.nat({ max: 2 }),
          basis: fc.nat({ max: 1 }),
          check: fc.nat({ max: 2 }),
        }),
      ),
      { minLength: 3, maxLength: 3 },
    ),
  ),
});

function labelSet(labels: NonNullable<Step['labels']>): EntityLabels {
  return {
    entity: company(),
    labels: labels.flatMap((choice, i) => {
      const record = slots[i];
      return choice === null || record === undefined
        ? []
        : [
            {
              slot: recordIdOf({ kind: 'slot', record }),
              label: labelChoices[choice.label] ?? { fiscalYear: 2023, periodClass: 'FY' },
              basis: bases[choice.basis] ?? 'anchored',
              check: checks[choice.check] ?? 'unchecked',
            },
          ];
    }),
  };
}

// Every commit carries all three slots (labels may only name stored slots) and a filing of its own,
// so each one adds at least one record and gets the next commit number.
function draftsOf(steps: readonly Step[], from: number): Draft[] {
  return steps.flatMap((s, i) => {
    const n = from + i;
    const by = filing(n, `2025-${String(n).padStart(2, '0')}-01`);
    return [
      ...slotDrafts,
      { kind: 'filing', record: by } satisfies Draft,
      ...s.values.flatMap(([at, value]) => fact(slots[at] ?? slot(null, '2023-12-31'), value, by)),
    ];
  });
}

// `seq` says which commit added a row, which differs between the two stores compared.
function withoutSeq(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutSeq);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([name]) => name !== 'seq')
        .map(([name, field]) => [name, withoutSeq(field)]),
    );
  }
  return value;
}

function reads(reader: StoreReader): unknown {
  const groups = reader.groups(company(), concept());
  return withoutSeq({
    groups,
    heads: groups.map((group) => reader.head(group.key, 'latest')),
    periods: reader.fiscalPeriods(company()),
  });
}

describe('label sets', () => {
  const fy = slots[0] ?? slot(null, '2023-12-31');
  const setOf = (label: FiscalLabel | null): EntityLabels => ({
    entity: company(),
    labels:
      label === null
        ? []
        : [
            {
              slot: recordIdOf({ kind: 'slot', record: fy }),
              label,
              basis: 'anchored',
              check: 'agrees',
            },
          ],
  });
  const fy23: FiscalLabel = { fiscalYear: 2023, periodClass: 'FY' };
  const fy24: FiscalLabel = { fiscalYear: 2024, periodClass: 'FY' };
  const periods = (s: WorkingStore, seq: number) =>
    unwrap(s.reader(seq))
      .fiscalPeriods(company())
      .map((p) => p.label);

  it('refuses a label naming a slot of another entity, and writes nothing', () => {
    const s = store();
    const other = slot('2023-01-01', '2023-12-31', { entity: company(2) });
    const labels: EntityLabels = {
      entity: company(),
      labels: [
        {
          slot: recordIdOf({ kind: 'slot', record: other }),
          label: fy23,
          basis: 'anchored',
          check: 'agrees',
        },
      ],
    };
    const result = s.commit(
      batch(fact(other, '10', filing(1, '2024-01-01')), { labels: [labels] }),
    );
    expect(!result.ok && result.error.code).toBe('E_STORE');
    expect(!result.ok && result.error.message).toContain(company(2));
    expect(s.latestSeq()).toBe(0);
  });

  it('lets a later empty set remove every label from its commit on, and not before', () => {
    const s = store();
    unwrap(s.commit(batch(fact(fy, '10', filing(1, '2024-01-01')), { labels: [setOf(fy23)] })));
    unwrap(s.commit(batch(fact(fy, '11', filing(2, '2024-02-01')), { labels: [setOf(null)] })));
    expect(periods(s, 1)).toEqual([fy23]);
    expect(periods(s, 2)).toEqual([]);
    expect(unwrap(s.reader(2)).groups(company(), concept())).toMatchObject([
      { key: { period: { by: 'dates' } }, basis: null, check: null },
    ]);
  });

  it('writes no new set when a commit repeats the labels the entity has, instants included', () => {
    const s = store();
    const instant = slot(null, '2023-12-31');
    const labels: EntityLabels = {
      entity: company(),
      labels: [
        {
          slot: recordIdOf({ kind: 'slot', record: instant }),
          label: { fiscalYear: 2023, periodClass: 'instant', quarter: 4 },
          basis: 'anchored',
          check: 'unchecked',
        },
      ],
    };
    unwrap(s.commit(batch(fact(instant, '10', filing(1, '2024-01-01')), { labels: [labels] })));
    unwrap(s.commit(batch(fact(instant, '11', filing(2, '2024-02-01')), { labels: [labels] })));
    const db = storeInternals.get(s)?.db;
    expect(db?.prepare('SELECT seq FROM label_set').all()).toEqual([{ seq: 1 }]);
    const moved: EntityLabels = {
      ...labels,
      labels: labels.labels.map((l) => ({ ...l, basis: 'extrapolated' as const })),
    };
    unwrap(s.commit(batch(fact(instant, '12', filing(3, '2024-03-01')), { labels: [moved] })));
    expect(db?.prepare('SELECT seq FROM label_set ORDER BY seq').all()).toEqual([
      { seq: 1 },
      { seq: 3 },
    ]);
  });

  it('writes the labels of a batch with no new record at the latest commit, once', () => {
    const s = store();
    const drafts = fact(fy, '10', filing(1, '2024-01-01'));
    unwrap(s.commit(batch(drafts, { labels: [setOf(fy23)] })));
    expect(unwrap(s.commit(batch(drafts, { labels: [setOf(fy24)] }))).seq).toBeNull();
    expect(periods(s, 1)).toEqual([fy24]);
    expect(unwrap(s.commit(batch(drafts, { labels: [setOf(fy24)] }))).seq).toBeNull();
    const db = storeInternals.get(s)?.db;
    expect(db?.prepare('SELECT seq FROM label_set').all()).toEqual([{ seq: 1 }]);
    expect(db?.prepare('SELECT fiscal_year FROM period_label').all()).toEqual([
      { fiscal_year: 2024 },
    ]);
  });
});

describe('law: every snapshot reads the labels of its own commit', () => {
  // Every run builds, verifies and reads a snapshot file on disk. On a slow shared disk 20 runs have
  // taken over a minute, so this test has a longer timeout than the rest.
  it('a commit reads like one commit of its records under the newest label set it had', () => {
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 3 }), fc.nat(), (steps, pick) => {
        const s = store();
        steps.forEach((current, i) => {
          const labels = current.labels === null ? [] : [labelSet(current.labels)];
          const committed = unwrap(s.commit(batch(draftsOf([current], i + 1), { labels })));
          expect(committed.seq).toBe(i + 1);
        });
        // Building a file is the slow step, so one commit per run is also exported.
        const exported = (pick % steps.length) + 1;
        steps.forEach((_, i) => {
          const seq = i + 1;
          // The reference: the same records in one commit, labelled by the last set given up to seq.
          const given = steps.slice(0, seq).flatMap((x) => (x.labels === null ? [] : [x.labels]));
          const last = given.at(-1);
          const whole = memoryStore();
          let expected: unknown;
          let id: string;
          try {
            const labels = last === undefined ? [] : [labelSet(last)];
            unwrap(whole.commit(batch(draftsOf(steps.slice(0, seq), 1), { labels })));
            const reference = unwrap(whole.reader());
            expected = reads(reference);
            id = reference.snapshot().id;
          } finally {
            whole.close();
          }

          const work = unwrap(s.reader(seq));
          expect(work.snapshot().id).toBe(id);
          expect(reads(work)).toEqual(expected);
          if (seq !== exported) {
            return;
          }
          const dir = tempDir();
          cleanups.push(dir.remove);
          const file = unwrap(openSnapshot(unwrap(buildSnapshot(s, seq, dir.path)).path));
          try {
            expect(file.snapshot().id).toBe(work.snapshot().id);
            expect(reads(file)).toEqual(expected);
          } finally {
            file.close();
          }
        });
      }),
      { numRuns: 20 },
    );
  }, 180_000);
});
