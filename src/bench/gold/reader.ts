import { daysBetween, parseIsoDate, type IsoDate } from '../../core/date.ts';
import type { Decimal } from '../../core/decimal.ts';
import { ExactNumber, parseJsonExact, type JsonExact } from '../../core/json-exact.ts';
import { err, ok, type Result } from '../../core/result.ts';

/**
 * The period a gold question asks about, by its own rules (independent of the index's period
 * logic): an `instant` is a balance on `end`; an `annual` duration runs 350 to 380 days and a
 * `quarter` 80 to 100 days, ending on `end`.
 */
export type GoldPeriod =
  | { readonly kind: 'instant'; readonly end: IsoDate }
  | { readonly kind: 'annual' | 'quarter'; readonly end: IsoDate };

/**
 * Which filing's value is gold: `first_reported` is the value of the earliest filing that reports
 * the period, `latest` that of the most recent one.
 */
export type Vintage = 'first_reported' | 'latest';

/**
 * A question the gold reader answers from one company's companyfacts JSON. `forms`, when set,
 * limits the reader to facts from filings of those forms, so a question can name the filing it
 * means: with `['10-K', '10-Q', '10-K/A', '10-Q/A']`, an earnings release filed as an 8-K before
 * the 10-Q never becomes the first reported value.
 */
export interface GoldQuestion {
  readonly cik: number;
  readonly taxonomy: string;
  readonly tag: string;
  readonly unit: string;
  readonly period: GoldPeriod;
  readonly vintage: Vintage;
  readonly forms?: readonly string[];
}

/**
 * A gold value: exactly the number token the source file holds, the filing it was read from, and
 * every accession filed the same day with the same value.
 */
export interface GoldValue {
  readonly value: Decimal;
  readonly unit: string;
  readonly accession: string;
  readonly filed: IsoDate;
  readonly form: string;
  readonly evidence: readonly string[];
}

/** Why the reader gave no gold. Each code means the question must not become a task. */
export type GoldErrorCode =
  | 'json_malformed'
  | 'shape'
  | 'wrong_company'
  | 'no_concept'
  | 'no_fact'
  | 'conflict_in_filing'
  | 'ambiguous_vintage';

/** A refused gold question, with a one-line reason. */
export interface GoldError {
  readonly code: GoldErrorCode;
  readonly message: string;
}

/** The day ranges, end minus start, that count as each duration (inclusive). */
export const GOLD_DURATION_DAYS = {
  annual: [350, 380],
  quarter: [80, 100],
} as const;

interface Fact {
  readonly start: IsoDate | null;
  readonly end: IsoDate;
  readonly value: Decimal;
  readonly accession: string;
  readonly form: string;
  readonly filed: IsoDate;
}

type JsonObject = Readonly<Record<string, JsonExact>>;

function isObject(value: JsonExact | undefined): value is JsonObject {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof ExactNumber)
  );
}

function shape(path: string): Result<never, GoldError> {
  return err({ code: 'shape', message: `unexpected shape at ${path}` });
}

function dateAt(entry: JsonObject, key: string): IsoDate | null {
  const value = entry[key];
  if (typeof value !== 'string') {
    return null;
  }
  const parsed = parseIsoDate(value);
  return parsed.ok ? parsed.value : null;
}

function readFact(entry: JsonExact, path: string): Result<Fact, GoldError> {
  if (!isObject(entry)) {
    return shape(path);
  }
  const end = dateAt(entry, 'end');
  const filed = dateAt(entry, 'filed');
  const start = entry.start === undefined ? null : dateAt(entry, 'start');
  const { val, accn, form } = entry;
  if (end === null || filed === null || (entry.start !== undefined && start === null)) {
    return shape(path);
  }
  if (!(val instanceof ExactNumber) || typeof accn !== 'string' || typeof form !== 'string') {
    return shape(path);
  }
  const value = val.toDecimal();
  if (!value.ok) {
    return shape(`${path}.val`);
  }
  return ok({ start, end, value: value.value, accession: accn, form, filed });
}

function inPeriod(fact: Fact, period: GoldPeriod): boolean {
  if (fact.end !== period.end) {
    return false;
  }
  if (period.kind === 'instant') {
    return fact.start === null;
  }
  if (fact.start === null) {
    return false;
  }
  const [low, high] = GOLD_DURATION_DAYS[period.kind];
  const days = daysBetween(fact.start, fact.end);
  return days >= low && days <= high;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Reads the gold value of `question` from the raw text of a companyfacts file. Facts of the tag
 * and unit whose period matches are grouped by accession; an accession that reports two different
 * values for the period is refused (`conflict_in_filing`). Filings are ordered by filing date,
 * then accession. The vintage picks the earliest or the latest filing date; if accessions filed
 * that day disagree, the question is refused (`ambiguous_vintage`). Numbers are taken from the
 * source text exactly, never through a double.
 */
export function readGold(text: string, question: GoldQuestion): Result<GoldValue, GoldError> {
  const source = parseGoldSource(text);
  return source.ok ? readGoldFrom(source.value, question) : source;
}

/** A companyfacts file parsed once, exactly, for reading several gold questions from it. */
export interface GoldSource {
  readonly root: JsonExact;
}

/** Parses the raw text of a companyfacts file; fails with `json_malformed` when it is not JSON. */
export function parseGoldSource(text: string): Result<GoldSource, GoldError> {
  const parsed = parseJsonExact(text);
  if (!parsed.ok) {
    return err({ code: 'json_malformed', message: parsed.error.message });
  }
  return ok({ root: parsed.value });
}

/** `readGold` over a file already parsed with `parseGoldSource`: the same rules and refusals. */
export function readGoldFrom(
  source: GoldSource,
  question: GoldQuestion,
): Result<GoldValue, GoldError> {
  const { root } = source;
  if (!isObject(root)) {
    return shape('$');
  }
  const cik = root.cik;
  if (!(cik instanceof ExactNumber)) {
    return shape('$.cik');
  }
  if (cik.source !== String(question.cik)) {
    return err({
      code: 'wrong_company',
      message: `file is CIK ${cik.source}, question is CIK ${String(question.cik)}`,
    });
  }
  const facts = root.facts;
  const taxonomy = isObject(facts) ? facts[question.taxonomy] : undefined;
  const concept = isObject(taxonomy) ? taxonomy[question.tag] : undefined;
  const units = isObject(concept) ? concept.units : undefined;
  const entries = isObject(units) ? units[question.unit] : undefined;
  const name = `${question.taxonomy}:${question.tag} in ${question.unit}`;
  if (entries === undefined) {
    return err({ code: 'no_concept', message: `no ${name}` });
  }
  if (!Array.isArray(entries)) {
    return shape(`$.facts.${name}`);
  }
  const matching: Fact[] = [];
  for (const [index, entry] of (entries as readonly JsonExact[]).entries()) {
    const fact = readFact(entry, `$.facts.${name}[${String(index)}]`);
    if (!fact.ok) {
      return fact;
    }
    const formAllowed = question.forms?.includes(fact.value.form) ?? true;
    if (formAllowed && inPeriod(fact.value, question.period)) {
      matching.push(fact.value);
    }
  }
  const filings = byFiling(matching);
  if (!filings.ok) {
    return filings;
  }
  const [first] = filings.value;
  const last = filings.value.at(-1);
  if (first === undefined || last === undefined) {
    return err({
      code: 'no_fact',
      message: `no ${name} for ${question.period.kind} ${question.period.end}`,
    });
  }
  return pickVintage(filings.value, question.vintage === 'first_reported' ? first : last, question);
}

function byFiling(facts: readonly Fact[]): Result<Fact[], GoldError> {
  const filings = new Map<string, Fact>();
  for (const fact of facts) {
    const seen = filings.get(fact.accession);
    if (seen === undefined) {
      filings.set(fact.accession, fact);
    } else if (seen.value !== fact.value) {
      return err({
        code: 'conflict_in_filing',
        message: `${fact.accession} reports ${seen.value} and ${fact.value}`,
      });
    }
  }
  return ok(
    [...filings.values()].sort(
      (a, b) => compareText(a.filed, b.filed) || compareText(a.accession, b.accession),
    ),
  );
}

function pickVintage(
  filings: readonly Fact[],
  chosen: Fact,
  question: GoldQuestion,
): Result<GoldValue, GoldError> {
  const sameDay = filings.filter((fact) => fact.filed === chosen.filed);
  if (sameDay.some((fact) => fact.value !== chosen.value)) {
    return err({
      code: 'ambiguous_vintage',
      message: `filings of ${chosen.filed} report different values`,
    });
  }
  return ok({
    value: chosen.value,
    unit: question.unit,
    accession: chosen.accession,
    filed: chosen.filed,
    form: chosen.form,
    evidence: sameDay.map((fact) => fact.accession),
  });
}
