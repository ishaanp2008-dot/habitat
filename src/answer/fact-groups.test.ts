import { afterAll, describe, expect, it } from 'vitest';
import type { ConceptId, EntityKey, IsoDate } from '../contracts/ids.ts';
import type { PeriodGroup } from '../contracts/store.ts';
import { openFixtureStore } from '../../test/integration/answers/fixture-store.ts';
import { groupFor, type ConceptGroups } from './fact-groups.ts';

// Apple's revenue groups from the fixtures. Apple files no fourth quarter alone and the fixtures
// hold no unlabelled duration, so those are made by relabelling a group or dropping its label.
const { store, reader } = openFixtureStore();
afterAll(() => {
  store.close();
});

const apple = 'sec:cik:0000320193' as EntityKey;
const revenue = 'us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax' as ConceptId;
const all = reader.groups(apple, revenue, 'USD');

function labelled(periodClass: string, fiscalYear: number): PeriodGroup {
  const group = all.find(
    (g) =>
      g.key.period.by === 'label' &&
      g.key.period.label.periodClass === periodClass &&
      g.key.period.label.fiscalYear === fiscalYear,
  );
  if (group === undefined) {
    throw new Error(`the fixtures hold Apple revenue ${periodClass} ${String(fiscalYear)}`);
  }
  return group;
}

function relabelled(group: PeriodGroup, periodClass: 'FY' | 'Q4'): PeriodGroup {
  const { period } = group.key;
  if (period.by !== 'label') {
    throw new Error('only a labelled group is relabelled');
  }
  const label = { fiscalYear: period.label.fiscalYear, periodClass };
  return { ...group, key: { ...group.key, period: { by: 'label', label } } };
}

function unlabelled(group: PeriodGroup): PeriodGroup {
  const [slot] = group.slots;
  if (slot === undefined || slot.start === null) {
    throw new Error('a duration group has a slot with a start');
  }
  return {
    ...group,
    key: { ...group.key, period: { by: 'dates', dates: { start: slot.start, end: slot.end } } },
  };
}

const durations = (groups: PeriodGroup[]): ConceptGroups => ({
  entity: apple,
  concept: revenue,
  kind: 'duration',
  groups,
});

const date = (text: string) => ({ kind: 'date', date: text as IsoDate }) as const;

describe('the duration a date names', () => {
  it('is the fiscal year before any shorter class ending on the same day', () => {
    const year = labelled('FY', 2023);
    const fourth = relabelled(year, 'Q4');
    expect(groupFor(durations([fourth, year]), date('2023-09-30'))).toBe(year);
    expect(groupFor(durations([year, fourth]), date('2023-09-28'))).toBe(year);
    expect(groupFor(durations([fourth]), date('2023-09-28'))).toBe(fourth);
  });

  it('is the shortest labelled class, then an unlabelled duration, whichever ends nearer', () => {
    const q3 = labelled('Q3', 2023);
    const nineMonths = labelled('9M', 2023);
    const loose = unlabelled(q3);
    expect(groupFor(durations([loose, nineMonths, q3]), date('2023-07-01'))).toBe(q3);
    expect(groupFor(durations([loose, nineMonths]), date('2023-07-01'))).toBe(nineMonths);
    expect(groupFor(durations([loose]), date('2023-07-05'))).toBe(loose);
  });

  it('is none when no duration ends within 7 days', () => {
    expect(groupFor(durations([labelled('FY', 2023)]), date('2023-10-08'))).toBeUndefined();
    expect(groupFor(durations([labelled('FY', 2023)]), date('2023-10-07'))).toBeDefined();
  });
});
