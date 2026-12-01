import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { FiscalLabel, IsoDate, RecordId } from '../../contracts/ids.ts';
import type { SlotDraft } from '../../contracts/records.ts';
import { daysBetween, toDayNumber } from '../../core/date.ts';
import { durationDays } from '../../core/interval.ts';
import {
  APPLE,
  TOOTSIE,
  joinedFacts,
  normalizedFixture,
  type JoinedFact,
} from '../../../test/fixtures/sec/load.ts';
import { labelCompany, type LabelInput } from './labels.ts';
import { periodKeyText } from './period-key.ts';

const companies = [
  ['Apple', APPLE],
  ['Tootsie Roll', TOOTSIE],
] as const;

const facts = new Map<string, JoinedFact[]>(
  companies.map(([, cik]) => [cik, joinedFacts(normalizedFixture(cik))]),
);

function factsOf(cik: string): JoinedFact[] {
  return facts.get(cik) ?? [];
}

function spreadDays(dates: readonly IsoDate[]): number {
  const days = dates.map(toDayNumber);
  return days.length === 0 ? 0 : Math.max(...days) - Math.min(...days);
}

function labelText(label: FiscalLabel | undefined): string {
  if (label === undefined) {
    return 'none';
  }
  return label.periodClass === 'instant'
    ? `I-Q${String(label.quarter)} ${String(label.fiscalYear)}`
    : `${label.periodClass} ${String(label.fiscalYear)}`;
}

function labelOf(cik: string, concept: string, start: string | null, end: string): string {
  const fact = factsOf(cik).find(
    (f) => f.slot.concept === concept && f.slot.start === start && f.slot.end === end,
  );
  if (fact === undefined) {
    throw new Error(`test setup: no ${concept} ${String(start)}..${end}`);
  }
  return labelText(fact.label?.label);
}

describe.each(companies)('fiscal labels on the %s fixture', (_name, cik) => {
  const labelled = factsOf(cik).filter((f) => f.label !== undefined);

  it('labels most slots', () => {
    expect(labelled.length).toBeGreaterThan(factsOf(cik).length / 2);
  });

  it('gives a quarter label only to a duration of 80 to 100 days', () => {
    for (const { slot, label } of labelled) {
      if (label !== undefined && /^Q[1-4]$/.test(label.label.periodClass)) {
        expect(slot.start).not.toBeNull();
        const days = durationDays(slot.start ?? slot.end, slot.end);
        expect(days).toBeGreaterThanOrEqual(80);
        expect(days).toBeLessThanOrEqual(100);
      }
    }
  });

  it('keeps each (entity, concept, unit, label) group within 7 days in start and in end', () => {
    const groups = new Map<string, SlotDraft[]>();
    for (const { slot, label } of labelled) {
      if (label !== undefined) {
        const key = periodKeyText(slot, label.label);
        groups.set(key, [...(groups.get(key) ?? []), slot]);
      }
    }
    for (const members of groups.values()) {
      expect(spreadDays(members.map((m) => m.end))).toBeLessThanOrEqual(7);
      expect(
        spreadDays(members.flatMap((m) => (m.start === null ? [] : [m.start]))),
      ).toBeLessThanOrEqual(7);
    }
  });

  it('gives fiscal years that increase strictly with period end, one at a time', () => {
    const years = new Map<number, IsoDate>();
    for (const { slot, label } of labelled) {
      if (label?.label.periodClass === 'FY') {
        const seen = years.get(label.label.fiscalYear);
        if (seen === undefined || slot.end < seen) {
          years.set(label.label.fiscalYear, slot.end);
        }
      }
    }
    const ordered = [...years].sort((a, b) => (a[1] < b[1] ? -1 : 1));
    for (let i = 1; i < ordered.length; i += 1) {
      expect(ordered[i]?.[0]).toBe((ordered[i - 1]?.[0] ?? 0) + 1);
    }
    expect(ordered.length).toBeGreaterThan(10);
  });

  it('starts every H1 and 9M within 7 days of the FY start of its year', () => {
    const yearStarts = new Map<number, IsoDate>();
    for (const { slot, label } of labelled) {
      if (label?.label.periodClass === 'FY' && slot.start !== null) {
        yearStarts.set(label.label.fiscalYear, slot.start);
      }
    }
    for (const { slot, label } of labelled) {
      const cls = label?.label.periodClass;
      const start = label === undefined ? undefined : yearStarts.get(label.label.fiscalYear);
      if ((cls === 'H1' || cls === '9M') && start !== undefined) {
        expect(Math.abs(daysBetween(start, slot.start ?? start))).toBeLessThanOrEqual(7);
      }
    }
  });

  it('agrees with the fiscal year and period every focus 10-K and 10-Q states for itself', () => {
    const checks = labelled.map((f) => f.label?.check);
    expect(checks).not.toContain('disagrees');
    expect(checks.filter((c) => c === 'agrees').length).toBeGreaterThan(100);
  });
});

describe('fiscal labels of known periods', () => {
  it.each([
    ['us-gaap:NetIncomeLoss', '2022-09-25', '2023-09-30', 'FY 2023'],
    ['us-gaap:NetIncomeLoss', '2018-09-30', '2019-09-28', 'FY 2019'],
    ['us-gaap:NetIncomeLoss', '2008-09-28', '2009-09-26', 'FY 2009'],
    ['us-gaap:NetIncomeLoss', '2022-09-25', '2022-12-31', 'Q1 2023'],
    ['us-gaap:NetIncomeLoss', '2023-04-02', '2023-07-01', 'Q3 2023'],
    ['us-gaap:NetIncomeLoss', '2022-09-25', '2023-07-01', '9M 2023'],
    ['us-gaap:NetCashProvidedByUsedInOperatingActivities', '2022-09-25', '2023-04-01', 'H1 2023'],
    ['us-gaap:Assets', null, '2023-09-30', 'I-Q4 2023'],
    ['us-gaap:UnrecognizedTaxBenefits', null, '2012-09-29', 'I-Q4 2012'],
  ] as const)('Apple %s %s..%s is %s, as its 10-K and 10-Q say', (concept, start, end, text) => {
    expect(labelOf(APPLE, concept, start, end)).toBe(text);
  });

  it.each([
    ['us-gaap:CostOfGoodsSold', '2013-01-01', '2013-12-31', 'FY 2013'],
    ['us-gaap:NetIncomeLoss', '2020-01-01', '2020-12-31', 'FY 2020'],
    ['us-gaap:CostOfGoodsSold', '2013-03-31', '2013-06-29', 'Q2 2013'],
    ['us-gaap:CostOfGoodsSold', '2013-04-01', '2013-06-29', 'Q2 2013'],
    ['us-gaap:CostOfGoodsSold', '2013-01-01', '2013-06-29', 'H1 2013'],
    ['us-gaap:Assets', null, '2013-12-31', 'I-Q4 2013'],
  ] as const)(
    'Tootsie Roll %s %s..%s is %s, as its 10-K and 10-Q say',
    (concept, start, end, text) => {
      expect(labelOf(TOOTSIE, concept, start, end)).toBe(text);
    },
  );

  it('labels the six-month operating cash flow H1, never Q2', () => {
    const operating = factsOf(APPLE).filter(
      (f) =>
        f.slot.concept === 'us-gaap:NetCashProvidedByUsedInOperatingActivities' &&
        f.slot.start !== null,
    );
    const classes = new Set(operating.map((f) => f.label?.label.periodClass));
    expect(classes).toContain('H1');
    expect(classes).not.toContain('Q2');
    expect(classes).not.toContain('Q3');
  });

  it('puts the two Tootsie Roll Q2 2013 cost of goods sold slots, a day apart, in one period group', () => {
    const quarter = factsOf(TOOTSIE).filter(
      (f) =>
        f.slot.concept === 'us-gaap:CostOfGoodsSold' &&
        f.slot.end === '2013-06-29' &&
        f.slot.start !== '2013-01-01',
    );
    expect(new Set(quarter.map((f) => f.slot.start))).toEqual(
      new Set(['2013-03-31', '2013-04-01']),
    );
    const keys = new Set(
      quarter.map((f) => (f.label === undefined ? 'none' : periodKeyText(f.slot, f.label.label))),
    );
    expect(keys.size).toBe(1);
    expect([...keys][0]).not.toBe('none');
  });
});

describe('labelCompany on the Apple fixture', () => {
  it('labels the same slots the same way in any input order', () => {
    const apple = normalizedFixture(APPLE);
    const inputs = rebuildInputs(apple);
    const expected = labelCompany(inputs, { unsupported: false });
    fc.assert(
      fc.property(fc.shuffledSubarray(inputs, { minLength: inputs.length }), (shuffled) => {
        expect(labelCompany(shuffled, { unsupported: false })).toEqual(expected);
      }),
      { seed: 20261202, numRuns: 5 },
    );
  });
});

function rebuildInputs(company: ReturnType<typeof normalizedFixture>): LabelInput[] {
  const bySlot = new Map<RecordId, LabelInput>();
  for (const fact of joinedFacts(company)) {
    const seen = bySlot.get(fact.slotId);
    bySlot.set(fact.slotId, {
      id: fact.slotId,
      slot: fact.slot,
      filings: [...(seen?.filings ?? []), fact.filing].reverse(),
    });
  }
  return [...bySlot.values()];
}
