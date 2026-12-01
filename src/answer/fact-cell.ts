import type { FactAnswer, TagConflict } from '../contracts/envelope.ts';
import type { NotFound } from '../contracts/errors.ts';
import type { ConceptId, Decimal } from '../contracts/ids.ts';
import type { StoredEntity } from '../contracts/records.ts';
import type { FactRow, Known, PeriodKey, StoreReader } from '../contracts/store.ts';
import { resolveMetric, unitMatches, type Metric } from '../sources/sec/metrics.ts';
import type { EntityResolution } from '../search/structured/entity.ts';
import type { MetricResolution } from '../search/structured/metric.ts';
import type { PeriodSpec } from '../search/structured/period.ts';
import { buildFactAnswer } from './fact-answer.ts';
import {
  candidateDecimal,
  candidateValue,
  conceptGroups,
  holdsPeriod,
  latestPeriod,
  yearToDateAt,
  type CandidateValue,
  type ConceptGroups,
  type ConcretePeriod,
} from './fact-groups.ts';
import { placePeriod } from './fact-place.ts';
import { notFound } from './not-found.ts';

/** One cell of a facts request, resolved as far as resolution goes, with the text it echoes. */
export interface Cell {
  readonly query: string;
  readonly entity: EntityResolution;
  readonly metric: (entity: StoredEntity) => MetricResolution;
  readonly period: PeriodSpec;
}

/** How a cell is read: the knowledge bound, hindsight, and whether quarters may be derived. */
export interface CellRead {
  readonly reader: StoreReader;
  readonly known: Known;
  readonly hindsight: boolean;
  readonly allowDerived: boolean;
}

/** A fact with the group it was read from (null for a derived quarter), or a reason there is none. */
export type CellOutcome =
  | { readonly kind: 'fact'; readonly fact: FactAnswer; readonly group: PeriodKey | null }
  | { readonly kind: 'not_found'; readonly notFound: NotFound };

function firstRow(value: CandidateValue): FactRow {
  if (value.kind === 'head') {
    return value.head.head;
  }
  const { minuend, subtrahend } = value.derivation;
  return compareRows(minuend.head, subtrahend.head) >= 0 ? minuend.head : subtrahend.head;
}

// The read order of the store: filed, then acceptance time (unknown first), then accession.
function compareRows(a: FactRow, b: FactRow): number {
  const keys = (row: FactRow): string[] => [
    row.filing.filed,
    row.filing.accepted ?? '',
    row.filing.accession,
  ];
  const [x, y] = [keys(a), keys(b)];
  for (let i = 0; i < x.length; i++) {
    const p = x[i] ?? '';
    const q = y[i] ?? '';
    if (p !== q) {
      return p < q ? -1 : 1;
    }
  }
  return 0;
}

interface Choice {
  readonly value: CandidateValue;
  readonly conflicts: readonly TagConflict[];
}

/**
 * The candidate a metric reads at `known`. At latest or a date the first candidate in priority
 * order with a value wins, and later candidates holding a different value are conflicts. As
 * reported, the candidate whose value was filed first wins, priority breaking a tie within one
 * filing, and only candidates read from that same filing can conflict.
 */
function choose(
  metric: Metric | null,
  values: ReadonlyMap<ConceptId, CandidateValue>,
  known: Known,
): Choice | undefined {
  const ordered = [...values.values()];
  let chosen = ordered[0];
  if (chosen === undefined || metric === null) {
    return chosen === undefined ? undefined : { value: chosen, conflicts: [] };
  }
  if (known === 'as_reported') {
    for (const value of ordered) {
      if (compareRows(firstRow(value), firstRow(chosen)) < 0) {
        chosen = value;
      }
    }
  }
  const pick = chosen;
  const accession = firstRow(pick).filing.accession;
  const comparable = (value: CandidateValue): boolean =>
    known !== 'as_reported' || firstRow(value).filing.accession === accession;
  const candidates = [pick.concept, ...metric.candidates.filter((c) => c !== pick.concept)];
  const resolution = resolveMetric({ ...metric, candidates }, (concept) => {
    const value = values.get(concept);
    return value !== undefined && comparable(value) ? candidateDecimal(value) : undefined;
  });
  return { value: pick, conflicts: resolution.found ? resolution.conflicts : [] };
}

function chooseAt(
  read: CellRead,
  metric: Metric | null,
  candidates: readonly ConceptGroups[],
  period: ConcretePeriod,
): (Choice & { readonly latest: Decimal | undefined }) | undefined {
  const values = new Map<ConceptId, CandidateValue>();
  const groupsOf = new Map<ConceptId, ConceptGroups>();
  for (const groups of candidates) {
    const value = candidateValue(read.reader, groups, period, read.known, read.allowDerived);
    if (value !== undefined) {
      values.set(groups.concept, value);
      groupsOf.set(groups.concept, groups);
    }
  }
  const choice = choose(metric, values, read.known);
  const groups = choice === undefined ? undefined : groupsOf.get(choice.value.concept);
  if (choice === undefined || groups === undefined) {
    return undefined;
  }
  // Latest knowledge holds every assertion a bounded read holds, so this value has a latest one.
  const later = read.hindsight
    ? candidateValue(read.reader, groups, period, 'latest', read.allowDerived)
    : undefined;
  return { ...choice, latest: later === undefined ? undefined : candidateDecimal(later) };
}

function concretePeriod(
  read: CellRead,
  period: PeriodSpec,
  candidates: readonly ConceptGroups[],
): ConcretePeriod | undefined {
  if (period.kind !== 'latest') {
    return period;
  }
  let best: { period: ConcretePeriod; end: string } | undefined;
  for (const groups of candidates) {
    const latest = latestPeriod(read.reader, groups, read.known);
    if (latest !== undefined && (best === undefined || latest.end > best.end)) {
      best = latest;
    }
  }
  return best?.period;
}

function absent(
  read: CellRead,
  cell: Cell,
  candidates: readonly ConceptGroups[],
  tried: readonly ConceptId[],
  period: ConcretePeriod | undefined,
): NotFound {
  for (const groups of candidates) {
    const yearToDate =
      period === undefined ? undefined : yearToDateAt(read.reader, groups, period, read.known);
    if (yearToDate !== undefined) {
      return notFound('only_year_to_date', cell.query, { yearToDate });
    }
  }
  const { known } = read;
  if (known !== 'latest' && known !== 'as_reported') {
    const held = candidates.some((groups) =>
      period === undefined ? groups.groups.length > 0 : holdsPeriod(groups, period),
    );
    // The snapshot holds the period, but nothing about it had been filed by `known`: a
    // statement about what was known then, never a claim that the value does not exist.
    if (held) {
      return notFound('after_coverage', cell.query, { lastDate: known });
    }
  }
  return notFound('not_tagged_in_source', cell.query, { tagsTried: tried });
}

/**
 * Reads one cell in the order of the not-found taxonomy: the entity (`ambiguous_entity`,
 * `outside_corpus`), the metric (`unknown_metric`), the period against coverage and the company's
 * period names (`after_coverage`, `before_coverage`, `no_such_period`), then the value at `known`:
 * a head, or a derived quarter, else `only_year_to_date` when the year-to-date fact has a value,
 * else `after_coverage` dated `known` when the snapshot holds the period but nothing was filed by
 * then, else `not_tagged_in_source`. A regulation part holds no facts, so a part named as the
 * entity is `outside_corpus` with no near names. A date asked of a duration metric reads the
 * duration that ends within 7 days of it (`groupFor`). Every cell gets an answer: no input that
 * reaches a cell fails the request.
 */
export function readCell(read: CellRead, cell: Cell): CellOutcome {
  const { reader, known } = read;
  const { query } = cell;
  const resolved = cell.entity;
  if (resolved.status === 'ambiguous') {
    return {
      kind: 'not_found',
      notFound: notFound('ambiguous_entity', query, { candidates: resolved.candidates }),
    };
  }
  if (resolved.status === 'outside') {
    return {
      kind: 'not_found',
      notFound: notFound('outside_corpus', query, { nearNames: resolved.nearNames }),
    };
  }
  const entity = resolved.entity;
  if (entity.kind !== 'company') {
    return { kind: 'not_found', notFound: notFound('outside_corpus', query, { nearNames: [] }) };
  }
  const metricResolution = cell.metric(entity);
  if (metricResolution.status === 'unknown') {
    const { suggestions } = metricResolution;
    return { kind: 'not_found', notFound: notFound('unknown_metric', query, { suggestions }) };
  }
  const metric = metricResolution.status === 'metric' ? metricResolution.metric : null;
  const tried =
    metricResolution.status === 'metric'
      ? metricResolution.metric.candidates
      : [metricResolution.concept];
  const unitOk = (unit: string): boolean => metric === null || unitMatches(metric.unitKind, unit);
  const candidates = tried.flatMap(
    (concept) => conceptGroups(reader, entity.key, concept, unitOk) ?? [],
  );
  const period = concretePeriod(read, cell.period, candidates);
  if (period !== undefined && cell.period.kind !== 'latest') {
    const placed = placePeriod(reader, entity, period, candidates, known, query);
    if (placed !== undefined) {
      return { kind: 'not_found', notFound: placed };
    }
  }
  const choice = period === undefined ? undefined : chooseAt(read, metric, candidates, period);
  if (choice === undefined) {
    return { kind: 'not_found', notFound: absent(read, cell, candidates, tried, period) };
  }
  const fact = buildFactAnswer(reader, {
    entity,
    metric: metric?.name ?? null,
    value: choice.value,
    conflicts: choice.conflicts,
    known,
    latest: choice.latest,
  });
  const group = choice.value.kind === 'head' ? choice.value.head.group.key : null;
  return { kind: 'fact', fact, group };
}
