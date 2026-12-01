import { describe, expect, it } from 'vitest';
import type {
  Accession,
  EntityKey,
  FiscalLabel,
  IsoDate,
  IsoTimestamp,
  RecordId,
} from '../../contracts/ids.ts';
import type { FilingDraft, SlotDraft } from '../../contracts/records.ts';
import { labelCompany, type LabelInput } from './labels.ts';

function labelText(label: FiscalLabel | undefined): string {
  if (label === undefined) {
    return 'none';
  }
  return label.periodClass === 'instant'
    ? `I-Q${String(label.quarter)} ${String(label.fiscalYear)}`
    : `${label.periodClass} ${String(label.fiscalYear)}`;
}

const entity = 'sec:cik:0000000001' as EntityKey;

function filing(
  accession: string,
  form: string,
  reportDate: string,
  fy: number | null,
  fp: string | null,
): FilingDraft {
  return {
    accession: accession as Accession,
    cik: '0000000001',
    form,
    filed: reportDate as IsoDate,
    accepted: null,
    reportDate: reportDate as IsoDate,
    reportDateFrom: 'facts',
    fy,
    fp,
  };
}

let nextId = 0;
function input(start: string | null, end: string, filings: FilingDraft[]): LabelInput {
  nextId += 1;
  return {
    id: String(nextId).padStart(64, '0') as RecordId,
    slot: {
      entity,
      concept: 'us-gaap:Revenues' as SlotDraft['concept'],
      unit: 'USD',
      start: start as IsoDate | null,
      end: end as IsoDate,
    },
    filings,
  };
}

function labelsById(inputs: LabelInput[], unsupported = false): Map<RecordId, string> {
  const outcome = labelCompany(inputs, { unsupported });
  return new Map(outcome.labels.map((l) => [l.slot, labelText(l.label)]));
}

// Hand-written inputs, not source data: each states one rule on a few slots.
describe('labelCompany rules', () => {
  // A retailer whose fiscal 2023 ends on 3 February 2024: its 10-Ks state fy = year(end) - 1.
  const k2023 = filing('0000000001-24-000001', '10-K', '2024-02-03', 2023, 'FY');
  const k2022 = filing('0000000001-23-000001', '10-K', '2023-01-28', 2022, 'FY');
  const q1 = filing('0000000001-24-000002', '10-Q', '2024-05-04', 2024, 'Q1');

  it('learns a negative offset for a January year end and names years by it', () => {
    const fy2023 = input('2023-01-29', '2024-02-03', [k2023]);
    const fy2022 = input('2022-01-30', '2023-01-28', [k2022, k2023]);
    const q1Of2024 = input('2024-02-04', '2024-05-04', [q1]);
    const outcome = labelCompany([fy2023, fy2022, q1Of2024], { unsupported: false });
    expect(outcome.offset).toBe(-1);
    const labels = labelsById([fy2023, fy2022, q1Of2024]);
    expect(labels.get(fy2023.id)).toBe('FY 2023');
    expect(labels.get(fy2022.id)).toBe('FY 2022');
    expect(labels.get(q1Of2024.id)).toBe('Q1 2024');
    const check = outcome.labels.find((l) => l.slot === q1Of2024.id);
    expect(check?.basis).toBe('extrapolated');
    expect(check?.check).toBe('agrees');
  });

  it('ignores the filed fy when it disagrees, and reports the disagreement', () => {
    const wrong = filing('0000000001-24-000009', '10-K', '2024-02-03', 2030, 'FY');
    const fy2023 = input('2023-01-29', '2024-02-03', [wrong]);
    const fy2022 = input('2022-01-30', '2023-01-28', [k2022]);
    const ref = input('2021-01-31', '2022-01-29', [
      filing('0000000001-22-000001', '10-K', '2022-01-29', 2021, 'FY'),
    ]);
    const outcome = labelCompany([fy2023, fy2022, ref], { unsupported: false });
    expect(outcome.offset).toBe(-1);
    const label = outcome.labels.find((l) => l.slot === fy2023.id);
    expect(labelText(label?.label)).toBe('FY 2023');
    expect(label?.check).toBe('disagrees');
  });

  it('leaves a year-long duration that ends at no anniversary unlabelled', () => {
    const fy = input('2023-01-29', '2024-02-03', [k2023]);
    const odd = input('2023-05-01', '2024-04-30', [k2023]);
    expect(labelsById([fy, odd]).get(odd.id)).toBeUndefined();
  });

  it('gives no labels to a company without a focus 10-K', () => {
    const quarter = input('2024-02-04', '2024-05-04', [q1]);
    const outcome = labelCompany([quarter], { unsupported: false });
    expect(outcome.labels).toEqual([]);
    expect(outcome.offset).toBeNull();
  });

  it('gives no labels to an unsupported filer', () => {
    expect(
      labelCompany([input('2023-01-29', '2024-02-03', [k2023])], { unsupported: true }).labels,
    ).toEqual([]);
  });

  it('withholds the label of a group whose ends spread more than 7 days', () => {
    const fy2023 = input('2023-01-29', '2024-02-03', [k2023]);
    const fy2022 = input('2022-01-30', '2023-01-28', [k2022]);
    // Both 91 and 100 days from the year start, so both are Q1 2023, nine days apart in end.
    const a = input('2023-01-29', '2023-04-29', [k2023]);
    const b = input('2023-01-29', '2023-05-08', [k2023]);
    const outcome = labelCompany([fy2023, fy2022, a, b], { unsupported: false });
    expect(outcome.labels.map((l) => l.slot).sort()).toEqual([fy2023.id, fy2022.id].sort());
    expect(outcome.withheldGroups).toBe(1);
    expect(outcome.calendarConflict).toBe(false);
  });

  it('treats two fiscal years of one name ending more than 7 days apart as a calendar conflict', () => {
    const a = input('2023-01-29', '2024-02-03', [k2023]);
    const b = input('2023-01-25', '2024-01-24', [k2023]);
    const fy2022 = input('2022-01-30', '2023-01-28', [k2022]);
    const outcome = labelCompany([a, b, fy2022], { unsupported: false });
    expect(outcome.labels).toEqual([]);
    expect(outcome.calendarConflict).toBe(true);
  });

  it('never labels a six-month period that does not start at the fiscal year start', () => {
    const fy = input('2023-01-29', '2024-02-03', [k2023]);
    const late = input('2023-05-01', '2023-10-28', [k2023]);
    expect(labelsById([fy, late]).get(late.id)).toBeUndefined();
  });

  it('leaves a period of no class length, or far past the last fiscal year, unlabelled', () => {
    const fy = input('2023-01-29', '2024-02-03', [k2023]);
    const fourMonths = input('2023-01-29', '2023-05-27', [k2023]);
    const farLater = input('2025-04-01', '2025-06-30', [k2023]);
    const labels = labelsById([fy, fourMonths, farLater]);
    expect(labels.get(fy.id)).toBe('FY 2023');
    expect(labels.get(fourMonths.id)).toBeUndefined();
    expect(labels.get(farLater.id)).toBeUndefined();
  });

  it('breaks an offset tie toward zero', () => {
    const a = input('2022-01-02', '2022-12-31', [
      filing('0000000001-23-000001', '10-K', '2022-12-31', 2022, 'FY'),
    ]);
    const b = input('2023-01-01', '2023-12-30', [
      filing('0000000001-24-000001', '10-K', '2023-12-30', 2024, 'FY'),
    ]);
    expect(labelCompany([b, a], { unsupported: false }).offset).toBe(0);
  });

  it('takes the latest accepted of an original and its amendment as the focus filing', () => {
    const original = { ...k2023, accepted: '2024-03-20T20:00:00.000Z' as IsoTimestamp };
    const amendment = {
      ...k2023,
      accession: '0000000001-24-000005' as Accession,
      form: '10-K/A',
      accepted: '2024-03-20T21:00:00.000Z' as IsoTimestamp,
      fy: 2031,
    };
    const fy = input('2023-01-29', '2024-02-03', [amendment, original]);
    expect(labelCompany([fy], { unsupported: false }).offset).toBe(2031 - 2024);
  });

  it('treats 28 February as the anniversary of a 29 February year end', () => {
    const leap = filing('0000000001-20-000001', '10-K', '2020-02-29', 2019, 'FY');
    const fy2019 = input('2019-03-03', '2020-02-29', [leap]);
    const fy2020 = input('2020-03-01', '2021-02-21', [leap]);
    expect(labelsById([fy2019, fy2020]).get(fy2020.id)).toBe('FY 2020');
  });

  it('gives no labels to a company whose year end moved, so two years share a name', () => {
    // 52/53-week years ending 2021-01-02 (fy 2020), 2022-01-01 (fy 2021) and 2022-12-31 (fy 2022):
    // the offset is -1, so the last two are both named 2021.
    const k20 = filing('0000000001-21-000001', '10-K', '2021-01-02', 2020, 'FY');
    const k21 = filing('0000000001-22-000001', '10-K', '2022-01-01', 2021, 'FY');
    const k22 = filing('0000000001-23-000001', '10-K', '2022-12-31', 2022, 'FY');
    const q = filing('0000000001-21-000002', '10-Q', '2021-04-03', 2021, 'Q1');
    const inputs = [
      input('2019-12-29', '2021-01-02', [k20]),
      input('2021-01-03', '2022-01-01', [k21]),
      input('2022-01-02', '2022-12-31', [k22]),
      input('2021-01-03', '2021-04-03', [q]),
    ];
    expect(labelCompany(inputs, { unsupported: false })).toEqual({
      labels: [],
      offset: -1,
      withheldGroups: 0,
      calendarConflict: true,
    });
  });

  it('gives no labels when the fiscal year names skip one, and labels them when they do not', () => {
    const k21 = filing('0000000001-22-000001', '10-K', '2021-12-31', 2021, 'FY');
    const k22 = filing('0000000001-23-000001', '10-K', '2022-12-31', 2022, 'FY');
    const k23 = filing('0000000001-24-000001', '10-K', '2023-12-31', 2023, 'FY');
    const fy21 = input('2021-01-01', '2021-12-31', [k21]);
    const fy23 = input('2023-01-01', '2023-12-31', [k23]);
    const gap = labelCompany([fy21, fy23], { unsupported: false });
    expect(gap.calendarConflict).toBe(true);
    expect(gap.labels).toEqual([]);
    const fy22 = input('2022-01-01', '2022-12-31', [k22]);
    const consecutive = labelCompany([fy21, fy22, fy23], { unsupported: false });
    expect(consecutive.calendarConflict).toBe(false);
    expect(consecutive.labels).toHaveLength(3);
  });

  it('takes the fiscal year dates asserted by the most filings, not by the most slots', () => {
    // Fiscal 2023 is stated as 2023-01-01..2023-12-31 by one slot that three filings assert, and
    // as 2022-12-20..2023-12-31 by two slots that one filing each asserts. A half year from
    // 2023-01-01 is H1 only if the calendar takes the first.
    const k = filing('0000000001-24-000001', '10-K', '2023-12-31', 2023, 'FY');
    const amended = [2, 3].map((n) => ({
      ...k,
      accession: `0000000001-24-00000${String(n)}` as Accession,
      form: '10-K/A',
    }));
    const other = (item: LabelInput, concept: string): LabelInput => ({
      ...item,
      slot: { ...item.slot, concept: concept as SlotDraft['concept'] },
    });
    const majority = input('2023-01-01', '2023-12-31', [k, ...amended]);
    const longA = other(input('2022-12-20', '2023-12-31', [k]), 'us-gaap:CostOfRevenue');
    const longB = other(input('2022-12-20', '2023-12-31', [k]), 'us-gaap:GrossProfit');
    const half = input('2023-01-01', '2023-07-01', [
      filing('0000000001-23-000002', '10-Q', '2023-07-01', 2023, 'Q2'),
    ]);
    const labels = labelsById([longA, longB, majority, half]);
    expect(labels.get(majority.id)).toBe('FY 2023');
    expect(labels.get(half.id)).toBe('H1 2023');
  });
});
