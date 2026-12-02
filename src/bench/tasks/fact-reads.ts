import type { FactAnswer } from '../../contracts/envelope.ts';
import type { FiscalLabel } from '../../contracts/ids.ts';
import type { StoredEntity } from '../../contracts/records.ts';
import type { AnswerService } from '../../contracts/service.ts';
import type { DateRange, StoreReader, ValueChanges } from '../../contracts/store.ts';
import { factsInput } from '../../contracts/tools.ts';
import { compareDecimals, type Decimal } from '../../core/decimal.ts';
import { err, type Result } from '../../core/result.ts';
import { METRICS, type Metric } from '../../sources/sec/metrics.ts';
import {
  parseGoldSource,
  readGoldFrom,
  type GoldError,
  type GoldPeriod,
  type GoldSource,
  type GoldValue,
} from '../gold/reader.ts';
import type { FactVintage } from './phrasing.ts';
import type { DisagreementCell } from './task-set.ts';

/** One company, metric and labelled fiscal period: the unit fact tasks are built from. */
export interface FactCell {
  readonly entity: StoredEntity;
  readonly cik: number;
  readonly metric: Metric;
  readonly label: FiscalLabel;
}

/**
 * What the index serves for a cell at one vintage: the value, the slot it was read from, and how
 * the value changed across filings up to that vintage, by change class.
 */
export interface IndexValue {
  readonly value: Decimal;
  readonly unit: string;
  readonly concept: string;
  readonly dates: DateRange;
  readonly accession: string;
  readonly changes: ValueChanges;
}

/** A cell both readers answered with the same value, with the gold reader's evidence. */
export interface AgreedValue {
  readonly index: IndexValue;
  readonly gold: GoldValue;
}

/**
 * The outcome of reading one cell both ways: `skip` when the index serves no reported value for it
 * (no fact, a derived quarter, or another period), `agree` when the gold reader returns the same
 * value in the same unit, and `disagree` otherwise, with what each side gave.
 */
export type CellCheck =
  | { readonly kind: 'skip' }
  | { readonly kind: 'agree'; readonly value: AgreedValue }
  | { readonly kind: 'disagree'; readonly cell: DisagreementCell };

/** The SEC CIK of an entity key `sec:cik:0000320193`, or undefined for any other entity. */
export function cikOf(entity: StoredEntity): number | undefined {
  const match = /^sec:cik:(\d{10})$/.exec(entity.key);
  return match === null ? undefined : Number(match[1]);
}

/** The period text a facts request uses for a label: `FY2023`, `Q2 FY2024`, `Q3 FY2024`. */
export function labelQuery(label: FiscalLabel): string {
  const year = `FY${String(label.fiscalYear)}`;
  if (label.periodClass === 'instant') {
    return label.quarter === 4 ? year : `Q${String(label.quarter)} ${year}`;
  }
  return label.periodClass === 'FY' ? year : `${label.periodClass} ${year}`;
}

function sameLabel(a: FiscalLabel | null, b: FiscalLabel): boolean {
  if (a === null) {
    return false;
  }
  if (a.fiscalYear !== b.fiscalYear || a.periodClass !== b.periodClass) {
    return false;
  }
  return a.periodClass !== 'instant' || (b.periodClass === 'instant' && a.quarter === b.quarter);
}

function goldPeriod(label: FiscalLabel, dates: DateRange): GoldPeriod | undefined {
  switch (label.periodClass) {
    case 'instant':
      return { kind: 'instant', end: dates.end };
    case 'FY':
      return { kind: 'annual', end: dates.end };
    case 'Q1':
    case 'Q2':
    case 'Q3':
    case 'Q4':
      return { kind: 'quarter', end: dates.end };
    case 'H1':
    case '9M':
      return undefined;
  }
}

/** A short name for a cell in a disagreement report: `AAPL revenue FY2023 latest`. */
export function cellName(cell: FactCell, vintage: FactVintage): string {
  const who = cell.entity.tickers[0] ?? `CIK ${String(cell.cik)}`;
  return `${who} ${cell.metric.name} ${labelQuery(cell.label)} ${vintage}`;
}

/**
 * Every cell the snapshot could answer for the companies that have a companyfacts file: each
 * metric the company reports a candidate concept of, with each of its fiscal periods of the
 * metric's kind (fiscal years and quarters for a duration, quarter-end balances for an instant).
 * Half years and nine-month spans are left out, because the gold reader has no rule for them.
 * Ordered by entity key, metric name and the snapshot's period order.
 */
export function factCells(reader: StoreReader, ciks: ReadonlySet<number>): FactCell[] {
  const cells: FactCell[] = [];
  for (const entity of reader.entities()) {
    const cik = cikOf(entity);
    if (cik === undefined || !ciks.has(cik)) {
      continue;
    }
    const reported = new Set<string>(reader.conceptsOf(entity.key));
    const periods = reader.fiscalPeriods(entity.key);
    for (const metric of METRICS) {
      if (!metric.candidates.some((concept) => reported.has(concept))) {
        continue;
      }
      for (const { label } of periods) {
        const instant = label.periodClass === 'instant';
        const spanned = label.periodClass === 'H1' || label.periodClass === '9M';
        if (spanned || instant !== (metric.periodKind === 'instant')) {
          continue;
        }
        cells.push({ entity, cik, metric, label });
      }
    }
  }
  return cells;
}

/**
 * Reads cells from the index through the answer service and from the raw companyfacts files
 * through the independent gold reader, and compares the two. Each file is parsed once.
 */
export class FactReader {
  readonly #service: AnswerService;
  readonly #texts: ReadonlyMap<number, string>;
  readonly #sources = new Map<number, Result<GoldSource, GoldError>>();

  /** `texts` holds each company's companyfacts text by CIK. */
  constructor(service: AnswerService, texts: ReadonlyMap<number, string>) {
    this.#service = service;
    this.#texts = texts;
  }

  /**
   * The value the index serves for `cell` at `known` (`latest` or `as_reported`), or undefined
   * when it serves none, the value is a derived quarter, or the answer is for another period.
   */
  index(cell: FactCell, known: 'latest' | 'as_reported'): IndexValue | undefined {
    const input = factsInput.parse({
      entities: [String(cell.cik)],
      metrics: [cell.metric.name],
      periods: [labelQuery(cell.label)],
      known,
    });
    const answer = this.#service.facts(input);
    const fact: FactAnswer | undefined = answer.ok ? answer.value.facts[0] : undefined;
    if (fact === undefined) {
      return undefined;
    }
    if (fact.derived !== null || !sameLabel(fact.period.label, cell.label)) {
      return undefined;
    }
    return {
      value: fact.value,
      unit: fact.unit,
      concept: fact.concept,
      dates: { start: fact.period.start, end: fact.period.end },
      accession: fact.source.accession,
      changes: fact.changes,
    };
  }

  /** The gold reader's value for the concept, unit and slot dates the index answered with. */
  gold(cell: FactCell, index: IndexValue, vintage: FactVintage): Result<GoldValue, GoldError> {
    let source = this.#sources.get(cell.cik);
    if (source === undefined) {
      const text = this.#texts.get(cell.cik);
      source =
        text === undefined
          ? err({
              code: 'wrong_company',
              message: `no companyfacts file for CIK ${String(cell.cik)}`,
            })
          : parseGoldSource(text);
      this.#sources.set(cell.cik, source);
    }
    if (!source.ok) {
      return source;
    }
    const period = goldPeriod(cell.label, index.dates);
    const [taxonomy = '', tag = ''] = index.concept.split(':');
    if (period === undefined) {
      return err({ code: 'no_fact', message: 'the gold reader has no rule for this period class' });
    }
    return readGoldFrom(source.value, {
      cik: cell.cik,
      taxonomy,
      tag,
      unit: index.unit,
      period,
      vintage,
    });
  }

  /** Reads `cell` both ways at `vintage` and compares the values. */
  check(cell: FactCell, vintage: FactVintage): CellCheck {
    const index = this.index(cell, vintage === 'latest' ? 'latest' : 'as_reported');
    if (index === undefined) {
      return { kind: 'skip' };
    }
    return this.compare(cell, index, vintage);
  }

  /** Compares an index value already read with the gold reader's value for the same cell. */
  compare(cell: FactCell, index: IndexValue, vintage: FactVintage): CellCheck {
    const gold = this.gold(cell, index, vintage);
    if (
      gold.ok &&
      gold.value.unit === index.unit &&
      compareDecimals(gold.value.value, index.value) === 0
    ) {
      return { kind: 'agree', value: { index, gold: gold.value } };
    }
    const goldText = gold.ok
      ? `${gold.value.value} ${gold.value.unit} (${gold.value.accession})`
      : `none (${gold.error.code}: ${gold.error.message})`;
    return {
      kind: 'disagree',
      cell: {
        cell: cellName(cell, vintage),
        gold: goldText,
        index: `${index.value} ${index.unit} (${index.accession})`,
      },
    };
  }
}
