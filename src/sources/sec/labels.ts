import type { DurationClass, FiscalLabel, FiscalQuarter, RecordId } from '../../contracts/ids.ts';
import type { FilingDraft, SlotDraft } from '../../contracts/records.ts';
import type { LabelBasis, LabelCheck, SlotLabel } from '../../contracts/store.ts';
import { toDayNumber } from '../../core/date.ts';
import { durationDays, periodClassOf } from '../../core/interval.ts';
import {
  calendarConflicts,
  companyOffset,
  DATE_TOLERANCE_DAYS,
  fiscalYearTable,
  focusOf,
  isAnniversary,
  near,
  placeInYear,
  spread,
  yearOf,
  type Duration,
  type FiscalYear,
} from './fiscal-calendar.ts';

/** A slot to label, with every filing that asserts a value for it. */
export interface LabelInput {
  readonly id: RecordId;
  readonly slot: SlotDraft;
  readonly filings: readonly FilingDraft[];
}

/** The labels of one company, with what the rules decided on the way. */
export interface LabelOutcome {
  /** One label per labelled slot, ordered by slot id. Unlabelled slots are absent. */
  readonly labels: readonly SlotLabel[];
  /** `fy - year(period end)` agreed by the company's focus 10-Ks; null when it has none. */
  readonly offset: number | null;
  /** Groups whose members spread more than 7 days in start or end, so lost their label. */
  readonly withheldGroups: number;
  /**
   * True when the fiscal calendar is inconsistent: two fiscal years of one name end more than 7
   * days apart, or the names do not rise by exactly one in order of end date. The company then
   * has no labels; `status` reports it as `fiscal_calendar_conflict`.
   */
  readonly calendarConflict: boolean;
}

function subYearClass(d: Duration, year: FiscalYear): DurationClass | null {
  const quarter = Math.round(durationDays(year.start, d.end) / 91.25);
  const fromYearStart = near(d.start, year.start);
  switch (periodClassOf(d.days)) {
    case 'quarter':
      return quarter >= 1 && quarter <= 4 ? (`Q${String(quarter)}` as DurationClass) : null;
    case 'H1':
      return fromYearStart && quarter === 2 ? 'H1' : null;
    case '9M':
      return fromYearStart && quarter === 3 ? '9M' : null;
    case 'FY':
    case null:
      return null;
  }
}

const filedPeriod: Record<DurationClass, string> = {
  FY: 'FY',
  Q1: 'Q1',
  Q2: 'Q2',
  H1: 'Q2',
  Q3: 'Q3',
  '9M': 'Q3',
  Q4: 'FY',
};

// Rule 5: the filing's own fy and fp only check a label, never set it.
function checkOf(focus: FilingDraft | null, fiscalYear: number, cls: DurationClass): LabelCheck {
  const fy = focus?.fy ?? null;
  const fp = focus?.fp ?? null;
  if (fy === null || fp === null) {
    return 'unchecked';
  }
  return fy === fiscalYear && fp === filedPeriod[cls] ? 'agrees' : 'disagrees';
}

const instantQuarter: Record<DurationClass, FiscalQuarter> = {
  Q1: 1,
  Q2: 2,
  H1: 2,
  Q3: 3,
  '9M': 3,
  Q4: 4,
  FY: 4,
};

interface Labelled {
  readonly input: LabelInput;
  readonly label: FiscalLabel;
  readonly basis: LabelBasis;
  readonly check: LabelCheck;
}

function groupKey(item: Labelled): string {
  const { slot } = item.input;
  const { label } = item;
  const quarter = label.periodClass === 'instant' ? String(label.quarter) : '';
  return [slot.concept, slot.unit, label.fiscalYear, label.periodClass, quarter].join('|');
}

// A group whose members are more than 7 days apart in start or end loses its label entirely.
function withholdSpread(items: readonly Labelled[]): { kept: Labelled[]; withheld: number } {
  const groups = new Map<string, Labelled[]>();
  for (const item of items) {
    const key = groupKey(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const kept: Labelled[] = [];
  let withheld = 0;
  for (const members of groups.values()) {
    const ends = members.map((m) => toDayNumber(m.input.slot.end));
    const starts = members.flatMap((m) =>
      m.input.slot.start === null ? [] : [toDayNumber(m.input.slot.start)],
    );
    if (
      spread(ends) > DATE_TOLERANCE_DAYS ||
      (starts.length > 0 && spread(starts) > DATE_TOLERANCE_DAYS)
    ) {
      withheld += 1;
    } else {
      kept.push(...members);
    }
  }
  return { kept, withheld };
}

function labelInstants(
  instants: readonly LabelInput[],
  durations: readonly Labelled[],
): Labelled[] {
  const anchors = new Map<
    number,
    { fiscalYear: number; quarter: FiscalQuarter; basis: LabelBasis }[]
  >();
  for (const { input, label, basis } of durations) {
    if (label.periodClass !== 'instant') {
      const day = toDayNumber(input.slot.end);
      const quarter = instantQuarter[label.periodClass];
      anchors.set(day, [
        ...(anchors.get(day) ?? []),
        { fiscalYear: label.fiscalYear, quarter, basis },
      ]);
    }
  }
  const out: Labelled[] = [];
  for (const input of instants) {
    const day = toDayNumber(input.slot.end);
    for (let distance = 0; distance <= DATE_TOLERANCE_DAYS; distance += 1) {
      const found = [
        ...(anchors.get(day - distance) ?? []),
        ...(anchors.get(day + distance) ?? []),
      ];
      found.sort((a, b) => a.fiscalYear - b.fiscalYear || a.quarter - b.quarter);
      const anchor = found[0];
      if (anchor !== undefined) {
        const label = {
          fiscalYear: anchor.fiscalYear,
          periodClass: 'instant',
          quarter: anchor.quarter,
        } as const;
        out.push({ input, label, basis: anchor.basis, check: 'unchecked' });
        break;
      }
    }
  }
  return out;
}

/**
 * Computes the fiscal label of every slot of one company from its dates, by five rules: (1) focus
 * filings; (2) the company's fiscal-year offset (`fy - year(end)` by majority over its focus
 * 10-Ks); (3) fiscal years at anniversaries of focus 10-K period ends, named `year(end) + offset`;
 * (4) sub-year periods placed in the fiscal year whose span holds their end; (5) a filing's own
 * `fy` and `fp` only set `check`. Instants are labelled by a labelled duration ending within 7
 * days. A quarter label goes only to an 80 to 100 day duration; `H1` and `9M` only to periods
 * starting within 7 days of their fiscal year start. Labels within one `(concept, unit, label)`
 * never spread more than 7 days in start or end: such a group is left unlabelled. Each fiscal
 * year's calendar dates are the `(start, end)` asserted by the most filings under its name. A
 * company with no focus 10-K, one flagged `unsupported`, or one whose fiscal calendar conflicts
 * (a name covering years whose ends are more than 7 days apart, or names that do not rise by
 * exactly one in order of end) gets no labels. The result does not depend on input order.
 */
export function labelCompany(
  inputs: readonly LabelInput[],
  options: { readonly unsupported: boolean },
): LabelOutcome {
  const durations: Duration[] = [];
  const instants: LabelInput[] = [];
  for (const input of inputs) {
    const { start, end } = input.slot;
    if (start === null) {
      instants.push(input);
    } else {
      const days = durationDays(start, end);
      durations.push({ input, start, end, days, focus: focusOf(input, end, days) });
    }
  }
  const found = options.unsupported ? null : companyOffset(durations);
  if (found === null) {
    return { labels: [], offset: null, withheldGroups: 0, calendarConflict: false };
  }
  const monthDays = new Set(found.ends.map((end) => end.slice(5)));

  const years: { fiscalYear: number; d: Duration }[] = [];
  for (const d of durations) {
    if (periodClassOf(d.days) === 'FY' && isAnniversary(d.end, monthDays)) {
      years.push({ fiscalYear: yearOf(d.end) + found.offset, d });
    }
  }
  const table = fiscalYearTable(years);
  if (calendarConflicts(years, table)) {
    return { labels: [], offset: found.offset, withheldGroups: 0, calendarConflict: true };
  }
  const labelled: Labelled[] = years.map(({ fiscalYear, d }) => ({
    input: d.input,
    label: { fiscalYear, periodClass: 'FY' },
    basis: 'anchored',
    check: checkOf(d.focus, fiscalYear, 'FY'),
  }));
  for (const d of durations) {
    const placed = periodClassOf(d.days) === 'FY' ? null : placeInYear(d.end, table);
    const cls = placed === null ? null : subYearClass(d, placed.year);
    if (placed !== null && cls !== null) {
      const fiscalYear = placed.year.fiscalYear;
      labelled.push({
        input: d.input,
        label: { fiscalYear, periodClass: cls },
        basis: placed.basis,
        check: checkOf(d.focus, fiscalYear, cls),
      });
    }
  }
  const durationsKept = withholdSpread(labelled);
  const instantsKept = withholdSpread(labelInstants(instants, durationsKept.kept));
  const labels = [...durationsKept.kept, ...instantsKept.kept]
    .map(({ input, label, basis, check }) => ({ slot: input.id, label, basis, check }))
    .sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0));
  return {
    labels,
    offset: found.offset,
    withheldGroups: durationsKept.withheld + instantsKept.withheld,
    calendarConflict: false,
  };
}
