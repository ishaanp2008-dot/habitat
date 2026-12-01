import type { YearToDateFact } from '../contracts/errors.ts';
import type { FactInput } from '../contracts/envelope.ts';
import type {
  ConceptId,
  Decimal,
  DurationClass,
  EntityKey,
  FiscalLabel,
  FiscalQuarter,
  IsoDate,
} from '../contracts/ids.ts';
import type { GroupHead, Known, PeriodGroup, StoreReader } from '../contracts/store.ts';
import { daysBetween } from '../core/date.ts';
import { deriveQuarters, isCurrencyUnit, type DerivedQuarter } from '../sources/sec/derive.ts';
import { DATE_TOLERANCE_DAYS } from '../sources/sec/labels.ts';

/** Whether a concept is reported over periods or at instants, read from its slots. */
export type ConceptKind = 'duration' | 'instant';

/** A period pinned down: a fiscal label, or the instant nearest a date. */
export type ConcretePeriod =
  | { readonly kind: 'label'; readonly fiscalYear: number; readonly periodClass: DurationClass }
  | { readonly kind: 'date'; readonly date: IsoDate };

/** One candidate concept of a company with its period groups in the units the metric allows. */
export interface ConceptGroups {
  readonly entity: EntityKey;
  readonly concept: ConceptId;
  readonly kind: ConceptKind;
  readonly groups: readonly PeriodGroup[];
}

/** A quarter derived from two heads read at the same knowledge bound. */
export interface Derivation {
  readonly fiscalYear: number;
  readonly quarter: DerivedQuarter;
  readonly minuend: GroupHead;
  readonly subtrahend: GroupHead;
}

/** What one candidate concept holds for a period at a knowledge bound. */
export type CandidateValue =
  | { readonly kind: 'head'; readonly concept: ConceptId; readonly head: GroupHead }
  | { readonly kind: 'derived'; readonly concept: ConceptId; readonly derivation: Derivation };

const instantQuarters: Readonly<Record<DurationClass, FiscalQuarter>> = {
  Q1: 1,
  Q2: 2,
  H1: 2,
  Q3: 3,
  '9M': 3,
  Q4: 4,
  FY: 4,
};

/** The instant quarter whose balance a duration label names: FY and Q4 give 4, H1 gives 2. */
export function instantQuarter(periodClass: DurationClass): FiscalQuarter {
  return instantQuarters[periodClass];
}

const quarterClasses: Readonly<Record<FiscalQuarter, DurationClass>> = {
  1: 'Q1',
  2: 'Q2',
  3: 'Q3',
  4: 'FY',
};

/** The class a label asks for when its instant quarter is read back as a duration label. */
export function classOfQuarter(quarter: FiscalQuarter): DurationClass {
  return quarterClasses[quarter];
}

/** The value a candidate holds. */
export function candidateDecimal(value: CandidateValue): Decimal {
  return value.kind === 'head' ? value.head.head.assertion.value : value.derivation.quarter.value;
}

/**
 * The groups of one concept for a company in the units `unitOk` accepts, or undefined when it has
 * none. The concept is an instant concept when any of its slots has no start.
 */
export function conceptGroups(
  reader: StoreReader,
  entity: EntityKey,
  concept: ConceptId,
  unitOk: (unit: string) => boolean,
): ConceptGroups | undefined {
  const groups = reader.groups(entity, concept).filter((group) => unitOk(group.key.unit));
  if (groups.length === 0) {
    return undefined;
  }
  const instant = groups.some((group) => group.slots.some((slot) => slot.start === null));
  return { entity, concept, kind: instant ? 'instant' : 'duration', groups };
}

function sameLabel(a: FiscalLabel, b: FiscalLabel): boolean {
  if (a.fiscalYear !== b.fiscalYear || a.periodClass !== b.periodClass) {
    return false;
  }
  return a.periodClass !== 'instant' || b.periodClass !== 'instant' || a.quarter === b.quarter;
}

/** The label a fiscal period has for a concept of this kind: the duration itself, or its closing balance. */
export function labelFor(
  kind: ConceptKind,
  fiscalYear: number,
  periodClass: DurationClass,
): FiscalLabel {
  return kind === 'duration'
    ? { fiscalYear, periodClass }
    : { fiscalYear, periodClass: 'instant', quarter: instantQuarter(periodClass) };
}

function distance(group: PeriodGroup, date: IsoDate): number {
  return Math.min(...group.slots.map((slot) => Math.abs(daysBetween(slot.end, date))));
}

// Which duration a date names when several end near it: the fiscal year, then the shortest
// labelled class, then an unlabelled duration.
const dateClassOrder: Readonly<Record<DurationClass, number>> = {
  FY: 0,
  Q1: 1,
  Q2: 1,
  Q3: 1,
  Q4: 1,
  H1: 2,
  '9M': 3,
};
const UNLABELLED_PREFERENCE = 4;

function datePreference(kind: ConceptKind, group: PeriodGroup): number {
  const { period } = group.key;
  if (kind === 'instant') {
    return 0;
  }
  return period.by === 'label' && period.label.periodClass !== 'instant'
    ? dateClassOrder[period.label.periodClass]
    : UNLABELLED_PREFERENCE;
}

/**
 * The group of a concept that a period names, in the first unit (in unit order) that has one. A
 * label matches exactly. A date matches a group with a slot ending within 7 days of it: for an
 * instant concept the nearest balance; for a duration concept the fiscal year, else the shortest
 * labelled class (a quarter, then H1, then 9M), else an unlabelled duration, the nearest end
 * deciding within a class. The earlier group wins a tie.
 */
export function groupFor(groups: ConceptGroups, period: ConcretePeriod): PeriodGroup | undefined {
  if (period.kind === 'label') {
    const label = labelFor(groups.kind, period.fiscalYear, period.periodClass);
    return groups.groups.find(
      (group) => group.key.period.by === 'label' && sameLabel(group.key.period.label, label),
    );
  }
  let best: { group: PeriodGroup; preference: number; distance: number } | undefined;
  for (const group of groups.groups) {
    const d = distance(group, period.date);
    const preference = datePreference(groups.kind, group);
    const better =
      best === undefined ||
      preference < best.preference ||
      (preference === best.preference && d < best.distance);
    if (d <= DATE_TOLERANCE_DAYS && better) {
      best = { group, preference, distance: d };
    }
  }
  return best?.group;
}

function inputOf(head: GroupHead, periodClass: DurationClass): FactInput | undefined {
  const { assertion, slot, filing } = head.head;
  if (slot.start === null) {
    return undefined;
  }
  return {
    id: assertion.id,
    periodClass,
    start: slot.start,
    end: slot.end,
    value: assertion.value,
    accession: filing.accession,
    filed: filing.filed,
  };
}

const inputClasses: readonly DurationClass[] = ['Q1', 'H1', '9M', 'FY'];

/**
 * A quarter of a duration concept derived at `known` (`Q2 = H1 - Q1`, `Q3 = 9M - H1`,
 * `Q4 = FY - 9M`) by the SEC source's `deriveQuarters`, in the first currency unit that allows it,
 * with the heads of both inputs. Undefined when the inputs have no heads at `known`.
 */
export function deriveAt(
  reader: StoreReader,
  groups: ConceptGroups,
  fiscalYear: number,
  quarter: DurationClass,
  known: Known,
): Derivation | undefined {
  const units = [...new Set(groups.groups.map((group) => group.key.unit))].filter(isCurrencyUnit);
  for (const unit of units) {
    const heads = new Map<string, GroupHead>();
    const inputs: FactInput[] = [];
    for (const periodClass of inputClasses) {
      const group = groups.groups.find(
        (g) =>
          g.key.unit === unit &&
          g.key.period.by === 'label' &&
          sameLabel(g.key.period.label, { fiscalYear, periodClass }),
      );
      const head = group === undefined ? undefined : reader.head(group.key, known);
      const input = head === undefined ? undefined : inputOf(head, periodClass);
      if (head !== undefined && input !== undefined) {
        heads.set(input.id, head);
        inputs.push(input);
      }
    }
    for (const derived of deriveQuarters(inputs, unit)) {
      const [minuend, subtrahend] = derived.derivedFrom.inputs;
      const m = heads.get(minuend.id);
      const s = heads.get(subtrahend.id);
      if (derived.periodClass === quarter && m !== undefined && s !== undefined) {
        return { fiscalYear, quarter: derived, minuend: m, subtrahend: s };
      }
    }
  }
  return undefined;
}

const derivable = new Set<DurationClass>(['Q2', 'Q3', 'Q4']);

/**
 * What one candidate holds for a period at `known`: the head of the group the period names or,
 * for Q2 to Q4 of a duration concept when that group has no head and `allowDerived` is set, a
 * derived quarter. Undefined when it holds neither.
 */
export function candidateValue(
  reader: StoreReader,
  groups: ConceptGroups,
  period: ConcretePeriod,
  known: Known,
  allowDerived: boolean,
): CandidateValue | undefined {
  const group = groupFor(groups, period);
  const head = group === undefined ? undefined : reader.head(group.key, known);
  if (head !== undefined) {
    return { kind: 'head', concept: groups.concept, head };
  }
  if (
    !allowDerived ||
    period.kind !== 'label' ||
    groups.kind !== 'duration' ||
    !derivable.has(period.periodClass)
  ) {
    return undefined;
  }
  const derivation = deriveAt(reader, groups, period.fiscalYear, period.periodClass, known);
  return derivation === undefined
    ? undefined
    : { kind: 'derived', concept: groups.concept, derivation };
}

const yearToDate: Readonly<Partial<Record<DurationClass, 'H1' | '9M' | 'FY'>>> = {
  Q2: 'H1',
  Q3: '9M',
  Q4: 'FY',
};

/**
 * The year-to-date fact that ends where a quarter of a duration concept ends (H1 for Q2, 9M for
 * Q3, FY for Q4), with a head at `known`; undefined for Q1, other classes and instants.
 */
export function yearToDateAt(
  reader: StoreReader,
  groups: ConceptGroups,
  period: ConcretePeriod,
  known: Known,
): YearToDateFact | undefined {
  if (period.kind !== 'label' || groups.kind !== 'duration') {
    return undefined;
  }
  const periodClass = yearToDate[period.periodClass];
  if (periodClass === undefined) {
    return undefined;
  }
  const group = groupFor(groups, { ...period, periodClass });
  const head = group === undefined ? undefined : reader.head(group.key, known);
  const start = head?.head.slot.start ?? null;
  if (head === undefined || start === null) {
    return undefined;
  }
  const { assertion, slot, filing } = head.head;
  return {
    id: assertion.id,
    periodClass,
    start,
    end: slot.end,
    value: assertion.value,
    unit: slot.unit,
    accession: filing.accession,
    filed: filing.filed,
  };
}

/**
 * Whether the snapshot holds a group of this concept for the period, or for an input of its
 * derivation, whatever the knowledge bound: the test that tells "not yet reported at K" from "not
 * tagged in the source".
 */
export function holdsPeriod(groups: ConceptGroups, period: ConcretePeriod): boolean {
  if (groupFor(groups, period) !== undefined) {
    return true;
  }
  if (period.kind !== 'label' || !derivable.has(period.periodClass)) {
    return false;
  }
  return inputClasses.some(
    (periodClass) => groupFor(groups, { ...period, periodClass }) !== undefined,
  );
}

/**
 * The latest period of a concept with a head at `known`: the latest fiscal year of a duration
 * concept, or the latest balance of an instant concept, labelled or not. Returns it with its end.
 */
export function latestPeriod(
  reader: StoreReader,
  groups: ConceptGroups,
  known: Known,
): { readonly period: ConcretePeriod; readonly end: IsoDate } | undefined {
  const eligible = groups.groups.filter(
    (group) =>
      groups.kind === 'instant' ||
      (group.key.period.by === 'label' && group.key.period.label.periodClass === 'FY'),
  );
  const ends = (group: PeriodGroup): IsoDate => group.slots.at(-1)?.end ?? ('' as IsoDate);
  const ordered = [...eligible].sort((a, b) =>
    ends(a) < ends(b) ? 1 : ends(a) > ends(b) ? -1 : 0,
  );
  for (const group of ordered) {
    if (reader.head(group.key, known) === undefined) {
      continue;
    }
    const { period } = group.key;
    if (period.by === 'dates') {
      return { period: { kind: 'date', date: period.dates.end }, end: ends(group) };
    }
    const label = period.label;
    const periodClass =
      label.periodClass === 'instant' ? classOfQuarter(label.quarter) : label.periodClass;
    return {
      period: { kind: 'label', fiscalYear: label.fiscalYear, periodClass },
      end: ends(group),
    };
  }
  return undefined;
}
