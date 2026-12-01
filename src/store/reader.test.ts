import { afterEach, describe, expect, it } from 'vitest';
import type { Decimal, IsoDate, IsoTimestamp } from '../contracts/ids.ts';
import type { Draft, EntityDraft, SlotDraft } from '../contracts/records.ts';
import type { EntityLabels, PeriodKey, StoreReader } from '../contracts/store.ts';
import { recordIdOf } from './identity.ts';
import { batch, company, concept, fact, filing, memoryStore, slot, unwrap } from './testing.ts';
import type { WorkingStore } from './working.ts';

const open: WorkingStore[] = [];
afterEach(() => {
  open.splice(0).forEach((s) => {
    s.close();
  });
});

function store(): WorkingStore {
  const s = memoryStore();
  open.push(s);
  return s;
}

const entity = (name: string, asOf: string, key = company()): Draft => ({
  kind: 'entity',
  record: {
    key,
    kind: 'company',
    name,
    tickers: ['EXA'],
    formerNames: [],
    attrs: [],
    asOf: asOf as IsoTimestamp,
  } satisfies EntityDraft,
});

const conceptDraft = (tag: string, label: string, asOf: string): Draft => ({
  kind: 'concept',
  record: { key: concept(tag), label, description: null, asOf: asOf as IsoDate },
});

describe('versioned records', () => {
  it('serve the greatest (asOf, id) among versions committed up to the snapshot', () => {
    const s = store();
    unwrap(s.commit(batch([entity('Example Two', '2024-01-01T00:00:00.000Z', company(2))])));
    unwrap(s.commit(batch([entity('Example New', '2024-03-01T00:00:00.000Z')])));
    unwrap(s.commit(batch([entity('Example Old', '2024-02-01T00:00:00.000Z')])));
    const at2 = unwrap(s.reader(2));
    const at3 = unwrap(s.reader(3));
    expect(at2.entity(company())?.name).toBe('Example New');
    expect(at3.entity(company())?.name).toBe('Example New');
    expect(unwrap(s.reader(1)).entity(company())).toBeUndefined();
    expect(at3.entities().map((e) => [e.key, e.name])).toEqual([
      [company(1), 'Example New'],
      [company(2), 'Example Two'],
    ]);
  });

  it('serve the current concept and the concepts an entity has assertions for', () => {
    const s = store();
    unwrap(
      s.commit(
        batch([
          conceptDraft('Revenues', 'Revenue', '2024-01-01'),
          conceptDraft('Revenues', 'Revenues', '2024-02-01'),
          conceptDraft('Assets', 'Assets', '2024-02-01'),
          ...fact(
            slot(null, '2023-12-31', { concept: concept('Assets') }),
            '9',
            filing(1, '2024-02-01'),
          ),
        ]),
      ),
    );
    const reader = unwrap(s.reader());
    expect(reader.concept(concept('Revenues'))?.label).toBe('Revenues');
    expect(reader.conceptsOf(company())).toEqual([concept('Assets')]);
    expect(reader.conceptsOf(company(2))).toEqual([]);
  });

  it('serve the current coverage statement of each kind, ordered by kind', () => {
    const s = store();
    const coverage = (kind: 'member' | 'sec_xbrl', to: string, asOf: string): Draft => ({
      kind: 'coverage',
      record: {
        scope: company(),
        kind,
        from: null,
        to: to as IsoDate,
        detail: [],
        asOf: asOf as IsoTimestamp,
      },
    });
    unwrap(
      s.commit(
        batch([
          coverage('sec_xbrl', '2023-12-31', '2024-02-01T00:00:00.000Z'),
          coverage('sec_xbrl', '2023-09-30', '2024-01-01T00:00:00.000Z'),
          coverage('member', '2023-12-31', '2024-01-01T00:00:00.000Z'),
        ]),
      ),
    );
    const rows = unwrap(s.reader()).coverage(company());
    expect(rows.map((c) => [c.kind, c.to])).toEqual([
      ['member', '2023-12-31'],
      ['sec_xbrl', '2023-12-31'],
    ]);
  });
});

const q1 = slot('2023-01-01', '2023-03-31');
const q1Variant = slot('2023-01-02', '2023-03-31');
const odd = slot('2023-02-01', '2023-03-15');
const year = slot(null, '2023-12-31');
const slotId = (s: SlotDraft) => recordIdOf({ kind: 'slot', record: s });

const labels: EntityLabels = {
  entity: company(),
  labels: [
    {
      slot: slotId(q1),
      label: { fiscalYear: 2023, periodClass: 'Q1' },
      basis: 'anchored',
      check: 'agrees',
    },
    {
      slot: slotId(q1Variant),
      label: { fiscalYear: 2023, periodClass: 'Q1' },
      basis: 'extrapolated',
      check: 'unchecked',
    },
    {
      slot: slotId(year),
      label: { fiscalYear: 2023, periodClass: 'instant', quarter: 4 },
      basis: 'anchored',
      check: 'disagrees',
    },
  ],
};

const q1Key: PeriodKey = {
  entity: company(),
  concept: concept(),
  unit: 'USD',
  period: { by: 'label', label: { fiscalYear: 2023, periodClass: 'Q1' } },
};

// Filings 1 and 2 share a filing date; 2 has no acceptance time, so it is read first.
const f1 = filing(1, '2023-05-01', '2023-05-01T20:00:00.000Z');
const f2 = filing(2, '2023-05-01');
const f3 = filing(3, '2023-08-01', '2023-08-01T20:00:00.000Z');
const f4 = filing(4, '2024-05-01', '2024-05-01T20:00:00.000Z');

function factStore(): StoreReader {
  const s = store();
  const drafts = [
    ...fact(q1, '2062000', f1),
    ...fact(q1Variant, '2100000', f2),
    ...fact(q1, '2100000', f3),
    ...fact(q1Variant, '2062', f4),
    ...fact(odd, '5', f1),
    ...fact(year, '7', f1),
  ];
  unwrap(s.commit(batch(drafts, { labels: [labels] })));
  return unwrap(s.reader());
}

describe('period groups', () => {
  it('group labelled slots by label and leave an unlabelled slot alone, by its dates', () => {
    const reader = factStore();
    const groups = reader.groups(company(), concept());
    expect(groups.map((g) => [g.key.period, g.slots.length, g.basis, g.check])).toEqual([
      [{ by: 'dates', dates: { start: '2023-02-01', end: '2023-03-15' } }, 1, null, null],
      [
        { by: 'label', label: { fiscalYear: 2023, periodClass: 'Q1' } },
        2,
        'extrapolated',
        'agrees',
      ],
      [
        { by: 'label', label: { fiscalYear: 2023, periodClass: 'instant', quarter: 4 } },
        1,
        'anchored',
        'disagrees',
      ],
    ]);
    expect(reader.groups(company(), concept(), 'EUR')).toEqual([]);
    expect(reader.group(q1Key)?.slots.map((s) => s.start)).toEqual(['2023-01-01', '2023-01-02']);
    const dates = groups[0]?.key;
    expect(dates === undefined ? undefined : reader.group(dates)?.slots).toHaveLength(1);
  });

  it('list fiscal periods with the dates of their earliest-ending slot', () => {
    expect(factStore().fiscalPeriods(company())).toEqual([
      {
        label: { fiscalYear: 2023, periodClass: 'Q1' },
        dates: { start: '2023-01-01', end: '2023-03-31' },
      },
      {
        label: { fiscalYear: 2023, periodClass: 'instant', quarter: 4 },
        dates: { start: null, end: '2023-12-31' },
      },
    ]);
  });
});

describe('head', () => {
  it('folds the group in read order: filed date, then acceptance time with null first', () => {
    const head = factStore().head(q1Key, 'latest');
    expect(head?.head.filing.accession).toBe(f4.accession);
    expect(head?.head.assertion.value).toBe('2062');
    expect(head?.head.slot.start).toBe('2023-01-02');
    expect(head?.changes).toEqual({ confirmed: 0, rounding: 2, rescaled: 1, changed: 0 });
  });

  it('reads only filings filed by the end of the knowledge date', () => {
    const reader = factStore();
    expect(reader.head(q1Key, '2023-04-30' as IsoDate)).toBeUndefined();
    const early = reader.head(q1Key, '2023-05-01' as IsoDate);
    expect(early?.head.assertion.value).toBe('2062000');
    expect(early?.changes).toEqual({ confirmed: 0, rounding: 1, rescaled: 0, changed: 0 });
  });

  it('reads the first assertion for as_reported', () => {
    const head = factStore().head(q1Key, 'as_reported');
    expect(head?.head.filing.accession).toBe(f2.accession);
    expect(head?.head.assertion.value).toBe('2100000' as Decimal);
  });

  it('is undefined for a key with no group', () => {
    expect(factStore().head({ ...q1Key, unit: 'EUR' }, 'latest')).toBeUndefined();
  });
});

describe('history', () => {
  it('pages through the rows in read order with a cursor', () => {
    const reader = factStore();
    const page1 = unwrap(reader.history(q1Key, 'latest', { cursor: null, limit: 3 }));
    expect(page1.rows.map((r) => [r.filing.accession, r.class, r.head])).toEqual([
      [f2.accession, 'first', '2100000'],
      [f1.accession, 'rounding', '2062000'],
      [f3.accession, 'rounding', '2062000'],
    ]);
    const page2 = unwrap(reader.history(q1Key, 'latest', { cursor: page1.nextCursor, limit: 3 }));
    expect(page2.rows.map((r) => [r.filing.accession, r.class, r.head])).toEqual([
      [f4.accession, 'rescaled', '2062'],
    ]);
    expect(page2.nextCursor).toBeNull();
  });

  it('refuses a cursor from another query or a malformed one, and a limit out of range', () => {
    const reader = factStore();
    const page = unwrap(reader.history(q1Key, 'latest', { cursor: null, limit: 1 }));
    const other = reader.history(q1Key, '2024-01-01' as IsoDate, {
      cursor: page.nextCursor,
      limit: 1,
    });
    expect(!other.ok && other.error.code).toBe('E_BAD_CURSOR');
    const junk = reader.history(q1Key, 'latest', { cursor: 'x', limit: 1 });
    expect(!junk.ok && junk.error.code).toBe('E_BAD_CURSOR');
    const tag = page.nextCursor?.split('.')[1] ?? '';
    const past = reader.history(q1Key, 'latest', { cursor: `99.${tag}`, limit: 1 });
    expect(!past.ok && past.error.code).toBe('E_BAD_CURSOR');
    for (const limit of [0, 201, 1.5]) {
      const result = reader.history(q1Key, 'latest', { cursor: null, limit });
      expect(!result.ok && result.error.code).toBe('E_BAD_INPUT');
    }
  });

  it('accepts a cursor for the same key written with its properties in another order', () => {
    const reader = factStore();
    const page1 = unwrap(reader.history(q1Key, 'latest', { cursor: null, limit: 3 }));
    const reordered: PeriodKey = {
      period: { label: { periodClass: 'Q1', fiscalYear: 2023 }, by: 'label' },
      unit: 'USD',
      concept: concept(),
      entity: company(),
    };
    const page2 = unwrap(
      reader.history(reordered, 'latest', { cursor: page1.nextCursor, limit: 3 }),
    );
    expect(page2.rows.map((r) => r.filing.accession)).toEqual([f4.accession]);
  });

  it('has no rows for a key with no group', () => {
    const empty = unwrap(
      factStore().history({ ...q1Key, unit: 'EUR' }, 'latest', { cursor: null, limit: 5 }),
    );
    expect(empty).toEqual({ rows: [], nextCursor: null });
  });
});

describe('filings and snapshot info', () => {
  it('serve a filing by accession and the latest known date as published', () => {
    const reader = factStore();
    expect(reader.filing(f3.accession)?.filed).toBe('2023-08-01');
    expect(reader.snapshot().published).toBe('2024-05-01');
    expect(reader.snapshot().manifest.counts).toContainEqual(['assertion', 6]);
  });
});
