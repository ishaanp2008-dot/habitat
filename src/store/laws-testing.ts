import fc from 'fast-check';
import type { IsoDate } from '../contracts/ids.ts';
import type { Draft, FilingDraft } from '../contracts/records.ts';
import type { EntityLabels, Known, PeriodKey } from '../contracts/store.ts';
import { recordIdOf } from './identity.ts';
import { batch, company, concept, fact, filing, slot, unwrap } from './testing.ts';
import type { WorkingStore } from './working.ts';

// Test support for the property tests of the store's laws (laws.test.ts, record-laws.test.ts):
// a tiny domain so that ties and collisions are common.

const slots = [slot('2023-01-01', '2023-03-31'), slot('2023-01-02', '2023-03-31')];
const label = { fiscalYear: 2023, periodClass: 'Q1' as const };

/** Six filings, in pairs that share a filing date, some also sharing an acceptance time. */
export const filings: FilingDraft[] = [
  filing(1, '2023-05-01'),
  filing(2, '2023-05-01', '2023-05-01T10:00:00.000Z'),
  filing(3, '2023-08-01', '2023-08-01T09:00:00.000Z'),
  filing(4, '2023-08-01'),
  filing(5, '2024-01-01', '2024-01-01T20:00:00.000Z'),
  filing(6, '2024-01-01', '2024-01-01T20:00:00.000Z'),
];

/** Two filings dated after every calendar date in `knowns`. */
export const laterFilings = [
  filing(7, '2025-01-01'),
  filing(8, '2025-03-01', '2025-03-01T08:00:00.000Z'),
];

/** Knowledge dates before, on and between the filing dates, plus `latest` and `as_reported`. */
export const knowns: Known[] = [
  '2023-04-30',
  '2023-05-01',
  '2023-08-01',
  '2023-12-31',
  '2024-01-01',
  'latest',
  'as_reported',
] as Known[];

/** One label set that puts both slots, whose starts differ by a day, in one Q1 2023 group. */
export const labels: EntityLabels = {
  entity: company(),
  labels: slots.map((s) => ({
    slot: recordIdOf({ kind: 'slot', record: s }),
    label,
    basis: 'anchored',
    check: 'agrees',
  })),
};

/** Both slots; labels may only name stored slots, so every labelled batch carries them. */
export const slotDrafts: Draft[] = slots.map((record) => ({ kind: 'slot', record }));

/** The one concept of the domain, with a label the concept search can find. */
export const conceptDraft: Draft = {
  kind: 'concept',
  record: { key: concept(), label: 'Revenues', description: null, asOf: '2024-01-01' as IsoDate },
};

/** The period key of the labelled group both slots belong to. */
export const key: PeriodKey = {
  entity: company(),
  concept: concept(),
  unit: 'USD',
  period: { by: 'label', label },
};

/** One assertion of the domain: which slot, which filing, which value. */
export interface Fact {
  readonly slot: number;
  readonly filing: FilingDraft;
  readonly value: string;
}

/** An arbitrary fact on either slot, from one of `from`, with one of `values`. */
export const factOf = (values: readonly string[], from: readonly FilingDraft[]) =>
  fc.record({
    slot: fc.nat({ max: slots.length - 1 }),
    filing: fc.constantFrom(...from),
    value: fc.constantFrom(...values),
  });

/** Values that round to one another or differ by a power of a thousand, so every class occurs. */
export const roundingValues = ['2062000', '2100000', '2062', '2000000', '5'];

/** Two significant digits each, no ratio near a power of a thousand: every change is `changed`. */
export const plainValues = ['11', '13', '17', '19', '23'];

/** The slot, filing and assertion drafts of one fact. */
export const draftsFor = (f: Fact): [Draft, Draft, Draft] =>
  fact(slots[f.slot] ?? slot(null, '2023-03-31'), f.value, f.filing);

/** The drafts of every fact, in order. */
export const draftsOf = (facts: readonly Fact[]): Draft[] => facts.flatMap(draftsFor);

/** Commits the facts with both slots and the label set in one batch; throws if the commit fails. */
export function commitFacts(s: WorkingStore, facts: readonly Fact[]): void {
  unwrap(s.commit(batch([...slotDrafts, ...draftsOf(facts)], { labels: [labels] })));
}
