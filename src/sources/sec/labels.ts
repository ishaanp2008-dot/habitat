import type {
  DurationClass,
  FiscalLabel,
  FiscalQuarter,
  IsoDate,
  RecordId,
} from '../../contracts/ids.ts';
import type { FilingDraft, SlotDraft } from '../../contracts/records.ts';
import type { LabelBasis, LabelCheck, SlotLabel } from '../../contracts/store.ts';
import { addDays, daysBetween, parseIsoDate, toDayNumber } from '../../core/date.ts';
import { durationDays, periodClassOf } from '../../core/interval.ts';

/** Days by which two dates may differ and still name the same period end or start. */
export const DATE_TOLERANCE_DAYS = 7;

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

const annualForms = new Set(['10-K', '10-K/A']);
const quarterlyForms = new Set(['10-Q', '10-Q/A']);

function near(a: IsoDate, b: IsoDate): boolean {
  return Math.abs(daysBetween(a, b)) <= DATE_TOLERANCE_DAYS;
}

function yearOf(date: IsoDate): number {
  return Number(date.slice(0, 4));
}

/** Orders filings as reads do: `(filed, accepted, accession)`, a null `accepted` first. */
export function compareFilings(a: FilingDraft, b: FilingDraft): number {
  if (a.filed !== b.filed) {
    return a.filed < b.filed ? -1 : 1;
  }
  const acceptedA = a.accepted ?? '';
  const acceptedB = b.accepted ?? '';
  if (acceptedA !== acceptedB) {
    return acceptedA < acceptedB ? -1 : 1;
  }
  return a.accession < b.accession ? -1 : a.accession > b.accession ? 1 : 0;
}

interface Duration {
  readonly input: LabelInput;
  readonly start: IsoDate;
  readonly end: IsoDate;
  readonly days: number;
  readonly focus: FilingDraft | null;
}

// Rule 1: a 10-K is the focus filing of the year-long durations it asserts that end within 7 days
// of its report date; a 10-Q of its shorter durations. The latest filing wins among amendments.
function focusOf(input: LabelInput, end: IsoDate, days: number): FilingDraft | null {
  let best: FilingDraft | null = null;
  for (const filing of input.filings) {
    const fits =
      (annualForms.has(filing.form) && periodClassOf(days) === 'FY') ||
      (quarterlyForms.has(filing.form) && days < 350);
    if (fits && filing.reportDate !== null && near(end, filing.reportDate)) {
      if (best === null || compareFilings(filing, best) > 0) {
        best = filing;
      }
    }
  }
  return best;
}

function mostFrequent<T>(counts: Map<T, number>, before: (a: T, b: T) => boolean): T | undefined {
  let best: T | undefined;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount || (count === bestCount && best !== undefined && before(value, best))) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

function increment<T>(counts: Map<T, number>, key: T, by = 1): void {
  counts.set(key, (counts.get(key) ?? 0) + by);
}

// Rule 2: each focus 10-K's offset is its fy minus the year of its period end; the company's is
// the most frequent, ties to the value nearer zero.
function companyOffset(durations: readonly Duration[]): { offset: number; ends: IsoDate[] } | null {
  const byFiling = new Map<string, { fy: number; ends: Map<IsoDate, number> }>();
  for (const duration of durations) {
    const focus = duration.focus;
    if (focus === null || !annualForms.has(focus.form) || focus.fy === null) {
      continue;
    }
    const entry = byFiling.get(focus.accession) ?? {
      fy: focus.fy,
      ends: new Map<IsoDate, number>(),
    };
    increment(entry.ends, duration.end);
    byFiling.set(focus.accession, entry);
  }
  const offsets = new Map<number, number>();
  const ends: IsoDate[] = [];
  for (const { fy, ends: endCounts } of byFiling.values()) {
    const end = mostFrequent(endCounts, (a, b) => a < b);
    if (end !== undefined) {
      ends.push(end);
      increment(offsets, fy - yearOf(end));
    }
  }
  const offset = mostFrequent(
    offsets,
    (a, b) => Math.abs(a) < Math.abs(b) || (Math.abs(a) === Math.abs(b) && a < b),
  );
  return offset === undefined ? null : { offset, ends };
}

function sameDayIn(year: number, monthDay: string): IsoDate {
  const exact = parseIsoDate(`${String(year).padStart(4, '0')}-${monthDay}`);
  // 29 February of a common year: the nearest real day is the 28th.
  return exact.ok ? exact.value : addDays(sameDayIn(year, '03-01'), -1);
}

// Rule 3: a year-long duration is a fiscal year if it ends within 7 days of an anniversary of a
// focus 10-K period end.
function isAnniversary(end: IsoDate, monthDays: ReadonlySet<string>): boolean {
  const year = yearOf(end);
  for (const monthDay of monthDays) {
    for (const candidate of [year - 1, year, year + 1]) {
      if (candidate >= 0 && candidate <= 9999 && near(end, sameDayIn(candidate, monthDay))) {
        return true;
      }
    }
  }
  return false;
}

interface FiscalYear {
  readonly fiscalYear: number;
  readonly start: IsoDate;
  readonly end: IsoDate;
}

// Rule 3, the calendar: per name, the (start, end) asserted most often, counting one assertion per
// filing that asserts the slot; ties go to the earlier end, then the earlier start.
function fiscalYearTable(years: readonly { fiscalYear: number; d: Duration }[]): FiscalYear[] {
  const variants = new Map<number, Map<string, number>>();
  for (const { fiscalYear, d } of years) {
    const counts = variants.get(fiscalYear) ?? new Map<string, number>();
    increment(counts, `${d.end}|${d.start}`, d.input.filings.length);
    variants.set(fiscalYear, counts);
  }
  const table: FiscalYear[] = [];
  for (const [fiscalYear, counts] of variants) {
    const chosen = mostFrequent(counts, (a, b) => a < b) ?? '';
    const [end = '', start = ''] = chosen.split('|');
    table.push({ fiscalYear, start: start as IsoDate, end: end as IsoDate });
  }
  return table.sort((a, b) => (a.end < b.end ? -1 : a.end > b.end ? 1 : 0));
}

// Rule 3, the conflict test: one name must not cover two different years (a change of year end
// can give two years ending in one calendar year), and the names must rise by exactly one.
function calendarConflicts(
  years: readonly { fiscalYear: number; d: Duration }[],
  table: readonly FiscalYear[],
): boolean {
  const ends = new Map<number, number[]>();
  for (const { fiscalYear, d } of years) {
    ends.set(fiscalYear, [...(ends.get(fiscalYear) ?? []), toDayNumber(d.end)]);
  }
  for (const days of ends.values()) {
    if (spread(days) > DATE_TOLERANCE_DAYS) {
      return true;
    }
  }
  return table.some((year, i) => i > 0 && year.fiscalYear !== (table[i - 1]?.fiscalYear ?? 0) + 1);
}

// Rule 4: the fiscal year of a sub-year period, on file or the one after the latest on file.
function placeInYear(
  end: IsoDate,
  years: readonly FiscalYear[],
): { year: FiscalYear; basis: LabelBasis } | null {
  for (const year of years) {
    if (year.start <= end && daysBetween(year.end, end) <= DATE_TOLERANCE_DAYS) {
      return { year, basis: 'anchored' };
    }
  }
  const latest = years.at(-1);
  if (latest !== undefined && end > latest.end && daysBetween(latest.end, end) <= 371) {
    const next = { fiscalYear: latest.fiscalYear + 1, start: addDays(latest.end, 1), end };
    return { year: next, basis: 'extrapolated' };
  }
  return null;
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

function spread(dates: readonly number[]): number {
  return Math.max(...dates) - Math.min(...dates);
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
 * Computes the fiscal label of every slot of one company from its dates, by the rules of the SEC
 * source: focus filings, the company's fiscal-year offset (`fy - year(end)` by majority over its
 * focus 10-Ks), fiscal years at anniversaries of focus 10-K period ends named `year(end) + offset`,
 * sub-year periods placed in the fiscal year whose span holds their end, and instants labelled by
 * a labelled duration ending within 7 days. A quarter label goes only to an 80 to 100 day duration;
 * `H1` and `9M` only to periods starting within 7 days of their fiscal year start. A filing's own
 * `fy` and `fp` only set `check`. Labels within one `(concept, unit, label)` never spread more
 * than 7 days in start or end: such a group is left unlabelled. Each fiscal year's calendar
 * dates are the `(start, end)` asserted by the most filings under its name. A company with no
 * focus 10-K, one flagged `unsupported`, or one whose fiscal calendar conflicts (a name covering
 * years whose ends are more than 7 days apart, or names that do not rise by exactly one in order
 * of end) gets no labels. The result does not depend on input order.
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
