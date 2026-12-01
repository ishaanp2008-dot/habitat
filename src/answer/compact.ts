import type {
  Envelope,
  FactAnswer,
  FactInput,
  FactPeriod,
  HistoryEntry,
  PassageAnswer,
  SearchHit,
  StatusAnswer,
} from '../contracts/envelope.ts';
import type { EntityCandidate, NotFound } from '../contracts/errors.ts';
import type { FiscalLabel, IsoDate } from '../contracts/ids.ts';
import { classOfQuarter } from './fact-groups.ts';
import type { AnswerItem } from './items.ts';
import { labelText } from '../search/structured/period.ts';

function dates(start: IsoDate | null, end: IsoDate): string {
  return start === null ? `(${end})` : `(${start}..${end})`;
}

/** A fiscal label as answers write it: `FY2023`, `Q2 FY2024`, or `end of FY2023` for a balance. */
export function fiscalLabelText(label: FiscalLabel): string {
  if (label.periodClass === 'instant') {
    return `end of ${labelText(label.fiscalYear, classOfQuarter(label.quarter))}`;
  }
  return labelText(label.fiscalYear, label.periodClass);
}

function periodText(period: FactPeriod): string {
  const shown = dates(period.start, period.end);
  return period.label === null ? shown : `${fiscalLabelText(period.label)} ${shown}`;
}

function inputText(input: FactInput): string {
  return `${input.value} (${input.periodClass} ${dates(input.start, input.end)} acc ${input.accession})`;
}

/**
 * One fact as one line, dates always echoed:
 * `AAPL revenue FY2023 (2022-09-25..2023-09-30) = 383285000000 USD | 10-K filed 2023-11-03 acc
 * 0000320193-23-000106 | 0 changed, 0 rescaled`, followed by the derivation, any tag conflicts
 * and, when hindsight was asked for, whether a later filing holds a different value.
 */
export function renderFact(fact: FactAnswer): string {
  const who = fact.entity.ticker ?? fact.entity.name;
  const what = fact.metric ?? fact.concept;
  const { source, changes } = fact;
  const parts = [
    `${who} ${what} ${periodText(fact.period)} = ${fact.value} ${fact.unit}`,
    `${source.form} filed ${source.filed} acc ${source.accession}`,
    `${String(changes.changed)} changed, ${String(changes.rescaled)} rescaled`,
  ];
  if (fact.derived !== null) {
    const [minuend, subtrahend] = fact.derived.inputs;
    parts.push(`derived ${fact.derived.op}: ${inputText(minuend)} - ${inputText(subtrahend)}`);
  }
  if (fact.conflicts.length > 0) {
    const listed = fact.conflicts.map((c) => `${c.concept} = ${c.value}`).join(', ');
    parts.push(`tag conflict: ${listed}`);
  }
  if (fact.laterValueExists !== null) {
    parts.push(
      fact.laterValueExists
        ? 'a later filing holds a different value'
        : 'no later filing holds a different value',
    );
  }
  return parts.join(' | ');
}

function names(candidates: readonly EntityCandidate[]): string {
  return candidates.length === 0
    ? 'none'
    : candidates.map((c) => `${c.name} (${c.key})`).join(', ');
}

function listOrNone(values: readonly string[]): string {
  return values.length === 0 ? 'none' : values.join(', ');
}

function notFoundDetail(item: NotFound): string {
  switch (item.code) {
    case 'outside_corpus':
      return `not in this corpus; corpus entities sharing a word: ${names(item.detail.nearNames)}`;
    case 'before_coverage':
      return `coverage starts ${item.detail.floor}`;
    case 'after_coverage':
      return `nothing held after ${item.detail.lastDate}`;
    case 'not_tagged_in_source':
      return `the source holds no value under ${listOrNone(item.detail.tagsTried)}`;
    case 'no_such_period':
      return `nearest reported period ends: ${listOrNone(item.detail.nearestPeriodEnds)}`;
    case 'not_in_force': {
      const ranges = item.detail.inForce.map((r) => `${r.from}..${r.to ?? 'open'}`);
      return `in force: ${listOrNone(ranges)}`;
    }
    case 'only_year_to_date': {
      const ytd = item.detail.yearToDate;
      return `only year to date: ${ytd.periodClass} ${dates(ytd.start, ytd.end)} = ${ytd.value} ${ytd.unit} | filed ${ytd.filed} acc ${ytd.accession}`;
    }
    case 'ambiguous_entity':
      return `candidates: ${names(item.detail.candidates)}`;
    case 'unknown_metric':
      return `suggested concepts: ${listOrNone(item.detail.suggestions)}`;
  }
}

/** One not-found answer as one line: what was asked, the code and its family, and the detail. */
export function renderNotFound(item: NotFound): string {
  return `not found: ${item.query} | ${item.code} (${item.family}) | ${notFoundDetail(item)}`;
}

/**
 * A passage as a citation line (validity, known date, flags), its heading and its text. A
 * validity that starts on the coverage floor says so, because the text may be older than that.
 */
export function renderPassage(passage: PassageAnswer): string {
  const { validity } = passage;
  const until = validity.to ?? `current as of ${validity.currentAsOf ?? 'unknown'}`;
  const floor = validity.fromIsFloor
    ? ' (in force on the coverage floor; earlier dates unknown)'
    : '';
  const cut = passage.truncated ? ' | truncated' : '';
  const head = `${passage.citation} | in force ${validity.from}..${until}${floor} | known from ${passage.knownFrom}${cut}`;
  return [head, passage.heading, passage.text].join('\n');
}

/** A search hit as a line naming it and how it matched, its heading and its text. */
export function renderHit(hit: SearchHit): string {
  const { match } = hit;
  const rank = (r: number | null): string => (r === null ? '-' : String(r));
  const how = `lexical ${rank(match.lexicalRank)}, dense ${rank(match.denseRank)}, ${match.agreement}`;
  const terms = `terms ${String(match.termsMatched)}/${String(match.termsTotal)}`;
  return [`hit ${hit.kind} ${hit.ref} | ${how} | ${terms}`, hit.heading, hit.text].join('\n');
}

/** A history row as one line. */
export function renderHistory(entry: HistoryEntry): string {
  if (entry.kind === 'fact') {
    const { source } = entry;
    return `${source.filed} ${source.form} acc ${source.accession} ${dates(entry.start, entry.end)} = ${entry.value} | ${entry.class}, head ${entry.head}`;
  }
  const floor = entry.validFromIsFloor ? ' (coverage floor)' : '';
  const removed = entry.removed ? ' | removed' : '';
  return `version ${entry.id} | valid from ${entry.validFrom}${floor} | known from ${entry.knownFrom}${removed}`;
}

/** The compact text of one packable item. */
export function renderItem(item: AnswerItem): string {
  switch (item.kind) {
    case 'fact':
      return renderFact(item.fact);
    case 'not_found':
      return renderNotFound(item.notFound);
    case 'passage':
      return renderPassage(item.passage);
    case 'hit':
      return renderHit(item.hit);
    case 'history':
      return renderHistory(item.entry);
  }
}

/**
 * The text a model reads for an envelope: a header with the snapshot, its published date and the
 * knowledge bound; one line per fact; one line per not-found answer; each passage as citation,
 * validity and text; each hit; each history row; and a closing line when the budget left items
 * out or a cursor continues the history. A pure function of the envelope.
 */
export function renderCompact(envelope: Envelope): string {
  const lines = [
    `habitat snapshot ${envelope.snapshot.slice(0, 12)} | published ${envelope.published ?? 'none'} | known ${envelope.known}`,
    ...envelope.facts.map(renderFact),
    ...envelope.notFound.map(renderNotFound),
    ...envelope.passages.map(renderPassage),
    ...envelope.hits.map(renderHit),
    ...envelope.history.map(renderHistory),
  ];
  const { budget } = envelope;
  if (budget.omittedCount > 0) {
    lines.push(
      `omitted ${String(budget.omittedCount)} items to fit ${String(budget.maxTokens)} estimated tokens: ${budget.omittedIds.join(', ')}`,
    );
  }
  if (envelope.nextCursor !== null) {
    lines.push(`more rows: cursor ${envelope.nextCursor}`);
  }
  return lines.join('\n');
}

/**
 * The text a model reads for a status answer: the snapshot and its published date, each source's
 * normalizer version, one line per coverage row, and whether dense search is available and why
 * not. It writes no check time, so the text is the same whenever and wherever it is rendered.
 */
export function renderStatus(status: StatusAnswer): string {
  const range = (from: IsoDate | null, to: IsoDate | null): string =>
    `${from ?? 'open'}..${to ?? 'open'}`;
  return [
    `habitat snapshot ${status.snapshot.slice(0, 12)} | published ${status.published ?? 'none'}`,
    ...status.sources.map(
      (source) => `source ${source.source} | normalizer ${String(source.normalizerVersion)}`,
    ),
    ...status.coverage.map(
      (row) => `coverage ${row.name} (${row.entity}) | ${row.kind} | ${range(row.from, row.to)}`,
    ),
    status.dense.available
      ? 'dense search: available'
      : `dense search: unavailable (${status.dense.reason ?? 'no reason given'})`,
  ].join('\n');
}
