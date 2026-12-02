import type { Task, TaskFamily } from '../../contracts/bench.ts';
import { compareDecimals, isZero, subtractDecimals, type Decimal } from '../../core/decimal.ts';
import type { Rng } from '../../core/rng.ts';
import {
  differenceTolerance,
  farApart,
  percentChange,
  percentTolerance,
  valuePrecision,
  valueTolerance,
} from './arithmetic.ts';
import { cellName, type AgreedValue, type FactCell, type FactReader } from './fact-reads.ts';
import {
  companyPhrase,
  metricPhrase,
  periodPhrase,
  periodPreposition,
  unitPhrase,
  vintagePhrase,
} from './phrasing.ts';
import type { Disagreement, DisagreementCell } from './task-set.ts';

/** A task before its id is assigned: everything but `id` and `canary`. */
export type TaskDraft = Omit<Task, 'id' | 'canary'> & { readonly idPrefix: string };

/** What every fact family reads from: the cells, the two readers and the date questions name. */
export interface FactFamilyContext {
  readonly reader: FactReader;
  readonly cells: readonly FactCell[];
  /** The snapshot's published date, the "on or before" date of the latest vintage. */
  readonly published: string;
  /** Receives every candidate dropped because its two readings disagreed. */
  readonly disagreements: Disagreement[];
}

function company(cell: FactCell): string {
  return companyPhrase(cell.entity.name, cell.cik, cell.entity.tickers[0] ?? null);
}

function subject(cell: FactCell, value: AgreedValue): string {
  return `the ${metricPhrase(cell.metric.label, value.index.concept)} of ${company(cell)}`;
}

function when(cell: FactCell, value: AgreedValue): string {
  return `${periodPreposition(cell.label)} ${periodPhrase(cell.label, value.index.dates)}`;
}

// The answer instruction of a single-value question: the unit and the precision its tolerance
// implies, such as "Answer in US dollars (USD), to the nearest 1000000."
function answerIn(unit: string, tolerance: Decimal): string {
  return `Answer in ${unitPhrase(unit)}, to the nearest ${valuePrecision(tolerance)}.`;
}

function agreedCell(
  cell: FactCell,
  value: AgreedValue,
  vintage: 'latest' | 'first_reported',
): DisagreementCell {
  const text = `${value.index.value} ${value.index.unit} (${value.gold.accession})`;
  return { cell: cellName(cell, vintage), gold: text, index: text };
}

/**
 * Single lookups: one company, metric and fiscal period, as most recently reported by the
 * snapshot's published date. Cells are tried in seeded order until `count` tasks are made; a cell
 * the two readers answer differently is recorded as a disagreement. Zero values are skipped, since
 * their tolerance would be zero.
 */
export function lookupTasks(ctx: FactFamilyContext, rng: Rng, count: number): TaskDraft[] {
  const drafts: TaskDraft[] = [];
  for (const cell of rng.shuffle(ctx.cells)) {
    if (drafts.length >= count) {
      break;
    }
    const check = ctx.reader.check(cell, 'latest');
    if (check.kind === 'skip') {
      continue;
    }
    if (check.kind === 'disagree') {
      ctx.disagreements.push({
        family: 'lookup',
        question: cellName(cell, 'latest'),
        cells: [check.cell],
      });
      continue;
    }
    const value = check.value;
    if (isZero(value.index.value)) {
      continue;
    }
    const tolerance = valueTolerance(value.index.value);
    drafts.push({
      idPrefix: 'lookup',
      family: 'lookup',
      question:
        `What was ${subject(cell, value)} ${when(cell, value)}, ` +
        `${vintagePhrase('latest', ctx.published)}? ${answerIn(value.index.unit, tolerance)}`,
      answerKind: 'number',
      tolerance,
      gold: {
        kind: 'number',
        value: value.gold.value,
        unit: value.gold.unit,
        evidence: [...value.gold.evidence],
      },
    });
  }
  return drafts;
}

/**
 * Point-in-time questions: a value as first reported, for cells whose first and most recent
 * values (both read by the index and confirmed by the gold reader) differ by at least five times
 * the first value's tolerance. Only cells whose value was restated count: a cell with any rescale
 * (a stock split, say) or with only rounding changes is skipped, since its first value is the same
 * fact on another scale or to another precision.
 */
export function pointInTimeTasks(ctx: FactFamilyContext, rng: Rng, count: number): TaskDraft[] {
  const drafts: TaskDraft[] = [];
  for (const cell of rng.shuffle(ctx.cells)) {
    if (drafts.length >= count) {
      break;
    }
    const latest = ctx.reader.index(cell, 'latest');
    if (latest === undefined || latest.changes.changed === 0 || latest.changes.rescaled > 0) {
      continue;
    }
    const first = ctx.reader.index(cell, 'as_reported');
    if (first === undefined || isZero(first.value)) {
      continue;
    }
    const tolerance = valueTolerance(first.value);
    if (!farApart(first.value, latest.value, tolerance)) {
      continue;
    }
    const checks = [
      ctx.reader.compare(cell, first, 'first_reported'),
      ctx.reader.compare(cell, latest, 'latest'),
    ];
    const [firstCheck, latestCheck] = checks;
    if (firstCheck?.kind !== 'agree' || latestCheck?.kind !== 'agree') {
      ctx.disagreements.push({
        family: 'point_in_time',
        question: cellName(cell, 'first_reported'),
        cells: checks.flatMap((check, i) =>
          check.kind === 'disagree'
            ? [check.cell]
            : check.kind === 'agree'
              ? [agreedCell(cell, check.value, i === 0 ? 'first_reported' : 'latest')]
              : [],
        ),
      });
      continue;
    }
    const value = firstCheck.value;
    drafts.push({
      idPrefix: 'point-in-time',
      family: 'point_in_time',
      question:
        `What was ${subject(cell, value)} ${when(cell, value)}, ` +
        `${vintagePhrase('first_reported', ctx.published)}? Later filings reported a different ` +
        `value; give the first one. ${answerIn(value.index.unit, tolerance)}`,
      answerKind: 'number',
      tolerance,
      gold: {
        kind: 'number',
        value: value.gold.value,
        unit: value.gold.unit,
        evidence: [...value.gold.evidence],
      },
    });
  }
  return drafts;
}

interface Pair {
  readonly a: FactCell;
  readonly b: FactCell;
  readonly across: 'years' | 'companies';
}

// Year pairs: a fiscal year (or year-end balance) and the year before, same company and metric.
// Company pairs: two companies, same metric and fiscal year.
function comparisonPairs(cells: readonly FactCell[]): { years: Pair[]; companies: Pair[] } {
  const annual = cells.filter(
    (cell) =>
      cell.label.periodClass === 'FY' ||
      (cell.label.periodClass === 'instant' && cell.label.quarter === 4),
  );
  const key = (cell: FactCell, year: number): string =>
    JSON.stringify([cell.entity.key, cell.metric.name, cell.label.periodClass, year]);
  const byKey = new Map(annual.map((cell) => [key(cell, cell.label.fiscalYear), cell]));
  const years: Pair[] = [];
  const companies: Pair[] = [];
  for (const b of annual) {
    const a = byKey.get(key(b, b.label.fiscalYear - 1));
    if (a !== undefined) {
      years.push({ a, b, across: 'years' });
    }
    if (b.label.periodClass !== 'FY') {
      continue;
    }
    for (const other of annual) {
      if (
        other.entity.key > b.entity.key &&
        other.metric.name === b.metric.name &&
        other.label.periodClass === 'FY' &&
        other.label.fiscalYear === b.label.fiscalYear
      ) {
        companies.push({ a: b, b: other, across: 'companies' });
      }
    }
  }
  return { years, companies };
}

function interleave<T>(first: readonly T[], second: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.max(first.length, second.length); i++) {
    const x = first[i];
    const y = second[i];
    if (x !== undefined) {
      out.push(x);
    }
    if (y !== undefined) {
      out.push(y);
    }
  }
  return out;
}

/**
 * Comparisons, alternating between two companies (the same metric and fiscal year) and two fiscal
 * years of one company. A company pair asks for the difference; a year pair asks for the
 * difference or the percent change, chosen by the seed. Both values are read as most recently
 * reported and must agree between the two readers. The tolerance is derived from the inputs'
 * tolerances. A percent change is asked only when both values are positive.
 */
export function comparisonTasks(ctx: FactFamilyContext, rng: Rng, count: number): TaskDraft[] {
  const pairs = comparisonPairs(ctx.cells);
  const order = interleave(
    rng.fork('companies').shuffle(pairs.companies),
    rng.fork('years').shuffle(pairs.years),
  );
  const kinds = rng.fork('kind');
  const drafts: TaskDraft[] = [];
  for (const pair of order) {
    if (drafts.length >= count) {
      break;
    }
    const checks = [ctx.reader.check(pair.a, 'latest'), ctx.reader.check(pair.b, 'latest')];
    const [ca, cb] = checks;
    if (ca?.kind === 'skip' || cb?.kind === 'skip' || ca === undefined || cb === undefined) {
      continue;
    }
    const percent = pair.across === 'years' && kinds.int(0, 1) === 1;
    const question = `${cellName(pair.a, 'latest')} against ${cellName(pair.b, 'latest')}`;
    if (ca.kind !== 'agree' || cb.kind !== 'agree') {
      ctx.disagreements.push({
        family: 'comparison',
        question,
        cells: [
          ca.kind === 'agree' ? agreedCell(pair.a, ca.value, 'latest') : ca.cell,
          cb.kind === 'agree' ? agreedCell(pair.b, cb.value, 'latest') : cb.cell,
        ],
      });
      continue;
    }
    const a = ca.value;
    const b = cb.value;
    if (a.index.unit !== b.index.unit) {
      continue;
    }
    const evidence = [...new Set([...a.gold.evidence, ...b.gold.evidence])];
    const both = vintagePhrase('latest', ctx.published);
    const ta = valueTolerance(a.gold.value);
    const tb = valueTolerance(b.gold.value);
    if (percent) {
      const positive = (value: AgreedValue): boolean =>
        compareDecimals(value.gold.value, '0' as typeof value.gold.value) > 0;
      if (!positive(a) || !positive(b)) {
        continue;
      }
      drafts.push({
        idPrefix: 'comparison',
        family: 'comparison',
        question:
          `By what percent did ${subject(pair.a, a)} change from ${periodPhrase(pair.a.label, a.index.dates)} ` +
          `to ${periodPhrase(pair.b.label, b.index.dates)}, both ${both}? Give 100 x (later - earlier) / ` +
          'earlier in percent, to two decimal places; a decrease is negative.',
        answerKind: 'number',
        tolerance: percentTolerance(a.gold.value, ta, b.gold.value, tb),
        gold: {
          kind: 'number',
          value: percentChange(a.gold.value, b.gold.value),
          unit: 'percent',
          evidence,
        },
      });
      continue;
    }
    // Year pairs ask later minus earlier; company pairs ask the first named minus the second.
    const [minuend, subtrahend] = pair.across === 'years' ? [b, a] : [a, b];
    const [first, second] = pair.across === 'years' ? [pair.b, pair.a] : [pair.a, pair.b];
    drafts.push({
      idPrefix: 'comparison',
      family: 'comparison',
      question:
        `What is ${subject(first, minuend)} ${when(first, minuend)} minus ${subject(second, subtrahend)} ` +
        `${when(second, subtrahend)}, both ${both}? Answer in ${unitPhrase(a.index.unit)}; a ` +
        'negative answer means the second value is larger.',
      answerKind: 'number',
      tolerance: differenceTolerance(ta, tb),
      gold: {
        kind: 'number',
        value: subtractDecimals(minuend.gold.value, subtrahend.gold.value),
        unit: a.gold.unit,
        evidence,
      },
    });
  }
  return drafts;
}

/** The families these builders cover, for counting. */
export const FACT_FAMILIES: readonly TaskFamily[] = ['lookup', 'comparison', 'point_in_time'];
