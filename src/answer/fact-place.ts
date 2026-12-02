import type { NotFound } from '../contracts/errors.ts';
import type { IsoDate } from '../contracts/ids.ts';
import type { StoredEntity } from '../contracts/records.ts';
import type { FiscalPeriod, Known, PeriodGroup, StoreReader } from '../contracts/store.ts';
import { daysBetween } from '../core/date.ts';
import { DATE_TOLERANCE_DAYS } from '../sources/sec/fiscal-calendar.ts';
import { instantQuarter, type ConceptGroups, type ConcretePeriod } from './fact-groups.ts';
import { notFound } from './not-found.ts';

/** Most period ends a `no_such_period` answer lists. */
const MAX_NEAREST_PERIODS = 3;

function namesLabel(period: FiscalPeriod, asked: ConcretePeriod & { kind: 'label' }): boolean {
  const { label } = period;
  if (label.fiscalYear !== asked.fiscalYear) {
    return false;
  }
  return label.periodClass === 'instant'
    ? label.quarter === instantQuarter(asked.periodClass)
    : label.periodClass === asked.periodClass;
}

function groupEnds(group: PeriodGroup): IsoDate[] {
  return group.slots.map((slot) => slot.end);
}

function nearDate(ends: readonly IsoDate[], date: IsoDate): boolean {
  return ends.some((end) => Math.abs(daysBetween(end, date)) <= DATE_TOLERANCE_DAYS);
}

/**
 * The ends of the candidate groups nearest `anchor` that hold a value at `known`, at most three,
 * ascending. Only groups with a head at `known` count, so the list never shows a period that was
 * reported later.
 */
function nearestEnds(
  reader: StoreReader,
  candidates: readonly ConceptGroups[],
  anchor: IsoDate | undefined,
  known: Known,
): IsoDate[] {
  if (anchor === undefined) {
    return [];
  }
  const groups = candidates.flatMap((c) => c.groups);
  const away = (group: PeriodGroup): number =>
    Math.min(...groupEnds(group).map((end) => Math.abs(daysBetween(end, anchor))));
  const ordered = groups
    .map((group) => ({ group, away: away(group) }))
    .sort((a, b) => a.away - b.away)
    .map((item) => item.group);
  const ends = new Set<IsoDate>();
  for (const group of ordered) {
    if (ends.size === MAX_NEAREST_PERIODS) {
      break;
    }
    const head = reader.head(group.key, known);
    if (head !== undefined) {
      ends.add(head.head.slot.end);
    }
  }
  return [...ends].sort();
}

/**
 * Places a period against the company's coverage and its period names before any value is read
 * (the third test of the fact order). Returns undefined when the company has the period. A date
 * after the last report date held is `after_coverage`; a date before the first XBRL filing with
 * no period near it is `before_coverage`. A label no period of the company carries, for any
 * concept, is placed by its fiscal year: after the latest named year `after_coverage`, before the
 * earliest `before_coverage`, otherwise `no_such_period` with the nearest period ends that hold a
 * value of the candidates at `known`. Period names are snapshot-scoped, so the first two outcomes
 * are the same at every knowledge bound.
 */
export function placePeriod(
  reader: StoreReader,
  entity: StoredEntity,
  period: ConcretePeriod,
  candidates: readonly ConceptGroups[],
  known: Known,
  query: string,
): NotFound | undefined {
  const coverage = reader.coverage(entity.key).find((c) => c.kind === 'sec_xbrl');
  const periods = reader.fiscalPeriods(entity.key);
  if (period.kind === 'date') {
    const held =
      periods.some((p) => p.dates.start === null && nearDate([p.dates.end], period.date)) ||
      candidates.some((c) => c.groups.some((g) => nearDate(groupEnds(g), period.date)));
    if (held) {
      return undefined;
    }
    const to = coverage?.to ?? null;
    const from = coverage?.from ?? null;
    if (to !== null && period.date > to) {
      return notFound('after_coverage', query, { lastDate: to });
    }
    if (from !== null && period.date < from) {
      return notFound('before_coverage', query, { floor: from });
    }
    const nearestPeriodEnds = nearestEnds(reader, candidates, period.date, known);
    return notFound('no_such_period', query, { nearestPeriodEnds });
  }
  if (periods.some((p) => namesLabel(p, period))) {
    return undefined;
  }
  const years = periods.map((p) => p.label.fiscalYear);
  const last = periods.at(-1);
  const first = periods[0];
  if (last !== undefined && period.fiscalYear > Math.max(...years)) {
    return notFound('after_coverage', query, { lastDate: coverage?.to ?? last.dates.end });
  }
  if (first !== undefined && period.fiscalYear < Math.min(...years)) {
    return notFound('before_coverage', query, { floor: coverage?.from ?? first.dates.end });
  }
  const anchor = periods.find(
    (p) => p.label.periodClass === 'FY' && p.label.fiscalYear === period.fiscalYear,
  )?.dates.end;
  const nearestPeriodEnds = nearestEnds(reader, candidates, anchor, known);
  return notFound('no_such_period', query, { nearestPeriodEnds });
}
