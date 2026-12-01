import type {
  Budget,
  Envelope,
  FactAnswer,
  FactInput,
  FactSource,
  HistoryEntry,
  Match,
  PassageAnswer,
  SearchHit,
  StatusAnswer,
} from '../contracts/envelope.ts';
import type { EntityCandidate, NotFound, YearToDateFact } from '../contracts/errors.ts';
import type { FiscalLabel } from '../contracts/ids.ts';
import type { DateRange } from '../contracts/store.ts';

type Field = readonly [string, string];

const str = (value: string): string => JSON.stringify(value);

function int(value: number): string {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`an answer holds integers only, not ${String(value)}`);
  }
  return String(value);
}

const bool = (value: boolean): string => (value ? 'true' : 'false');

function nullable<T>(value: T | null, write: (value: T) => string): string {
  return value === null ? 'null' : write(value);
}

function list<T>(values: readonly T[], write: (value: T) => string): string {
  return `[${values.map(write).join(',')}]`;
}

function obj(fields: readonly Field[]): string {
  return `{${fields.map(([key, value]) => `${str(key)}:${value}`).join(',')}}`;
}

const range = (r: DateRange): string =>
  obj([
    ['start', nullable(r.start, str)],
    ['end', str(r.end)],
  ]);

function label(l: FiscalLabel): string {
  const fields: Field[] = [
    ['fiscalYear', int(l.fiscalYear)],
    ['periodClass', str(l.periodClass)],
  ];
  if (l.periodClass === 'instant') {
    fields.push(['quarter', int(l.quarter)]);
  }
  return obj(fields);
}

const source = (s: FactSource): string =>
  obj([
    ['accession', str(s.accession)],
    ['form', str(s.form)],
    ['filed', str(s.filed)],
    ['accepted', nullable(s.accepted, str)],
    ['reportDate', nullable(s.reportDate, str)],
    ['url', str(s.url)],
  ]);

const input = (i: FactInput): string =>
  obj([
    ['id', str(i.id)],
    ['periodClass', str(i.periodClass)],
    ['start', str(i.start)],
    ['end', str(i.end)],
    ['value', str(i.value)],
    ['accession', str(i.accession)],
    ['filed', str(i.filed)],
  ]);

function fact(f: FactAnswer): string {
  const { period, changes } = f;
  return obj([
    ['id', str(f.id)],
    [
      'entity',
      obj([
        ['key', str(f.entity.key)],
        ['name', str(f.entity.name)],
        ['ticker', nullable(f.entity.ticker, str)],
      ]),
    ],
    ['metric', nullable(f.metric, str)],
    ['concept', str(f.concept)],
    ['unit', str(f.unit)],
    ['value', str(f.value)],
    [
      'period',
      obj([
        ['label', nullable(period.label, label)],
        ['start', nullable(period.start, str)],
        ['end', str(period.end)],
        ['variants', list(period.variants, range)],
        ['basis', nullable(period.basis, str)],
        ['check', nullable(period.check, str)],
      ]),
    ],
    ['source', source(f.source)],
    [
      'changes',
      obj([
        ['confirmed', int(changes.confirmed)],
        ['rounding', int(changes.rounding)],
        ['rescaled', int(changes.rescaled)],
        ['changed', int(changes.changed)],
      ]),
    ],
    ['flags', list(f.flags, str)],
    [
      'derived',
      nullable(f.derived, (d) =>
        obj([
          ['op', str(d.op)],
          ['inputs', list(d.inputs, input)],
        ]),
      ),
    ],
    [
      'conflicts',
      list(f.conflicts, (c) =>
        obj([
          ['concept', str(c.concept)],
          ['value', str(c.value)],
        ]),
      ),
    ],
    ['laterValueExists', nullable(f.laterValueExists, bool)],
  ]);
}

const match = (m: Match): string =>
  obj([
    ['termsMatched', int(m.termsMatched)],
    ['termsTotal', int(m.termsTotal)],
    ['lexicalRank', nullable(m.lexicalRank, int)],
    ['denseRank', nullable(m.denseRank, int)],
    ['agreement', str(m.agreement)],
  ]);

const passage = (p: PassageAnswer): string =>
  obj([
    ['id', str(p.id)],
    ['entity', str(p.entity)],
    ['citation', str(p.citation)],
    ['heading', str(p.heading)],
    ['text', str(p.text)],
    ['truncated', bool(p.truncated)],
    [
      'validity',
      obj([
        ['from', str(p.validity.from)],
        ['fromIsFloor', bool(p.validity.fromIsFloor)],
        ['to', nullable(p.validity.to, str)],
        ['currentAsOf', nullable(p.validity.currentAsOf, str)],
      ]),
    ],
    ['knownFrom', str(p.knownFrom)],
    ['url', str(p.url)],
    ['match', nullable(p.match, match)],
  ]);

const hit = (h: SearchHit): string =>
  obj([
    ['kind', str(h.kind)],
    ['id', str(h.id)],
    ['ref', str(h.ref)],
    ['heading', str(h.heading)],
    ['text', str(h.text)],
    ['match', match(h.match)],
  ]);

function history(entry: HistoryEntry): string {
  if (entry.kind === 'fact') {
    return obj([
      ['kind', str(entry.kind)],
      ['id', str(entry.id)],
      ['value', str(entry.value)],
      ['class', str(entry.class)],
      ['head', str(entry.head)],
      ['start', nullable(entry.start, str)],
      ['end', str(entry.end)],
      ['source', source(entry.source)],
    ]);
  }
  return obj([
    ['kind', str(entry.kind)],
    ['id', str(entry.id)],
    ['removed', bool(entry.removed)],
    ['validFrom', str(entry.validFrom)],
    ['validFromIsFloor', bool(entry.validFromIsFloor)],
    ['knownFrom', str(entry.knownFrom)],
  ]);
}

const candidate = (c: EntityCandidate): string =>
  obj([
    ['key', str(c.key)],
    ['name', str(c.name)],
  ]);

const yearToDate = (y: YearToDateFact): string =>
  obj([
    ['id', str(y.id)],
    ['periodClass', str(y.periodClass)],
    ['start', str(y.start)],
    ['end', str(y.end)],
    ['value', str(y.value)],
    ['unit', str(y.unit)],
    ['accession', str(y.accession)],
    ['filed', str(y.filed)],
  ]);

function detail(n: NotFound): string {
  switch (n.code) {
    case 'outside_corpus':
      return obj([['nearNames', list(n.detail.nearNames, candidate)]]);
    case 'before_coverage':
      return obj([['floor', str(n.detail.floor)]]);
    case 'after_coverage':
      return obj([['lastDate', str(n.detail.lastDate)]]);
    case 'not_tagged_in_source':
      return obj([['tagsTried', list(n.detail.tagsTried, str)]]);
    case 'no_such_period':
      return obj([['nearestPeriodEnds', list(n.detail.nearestPeriodEnds, str)]]);
    case 'not_in_force':
      return obj([
        [
          'inForce',
          list(n.detail.inForce, (r) =>
            obj([
              ['from', str(r.from)],
              ['to', nullable(r.to, str)],
            ]),
          ),
        ],
      ]);
    case 'only_year_to_date':
      return obj([['yearToDate', yearToDate(n.detail.yearToDate)]]);
    case 'ambiguous_entity':
      return obj([['candidates', list(n.detail.candidates, candidate)]]);
    case 'unknown_metric':
      return obj([['suggestions', list(n.detail.suggestions, str)]]);
  }
}

const notFound = (n: NotFound): string =>
  obj([
    ['family', str(n.family)],
    ['code', str(n.code)],
    ['query', str(n.query)],
    ['detail', detail(n)],
  ]);

const budget = (b: Budget): string =>
  obj([
    ['estimated', bool(b.estimated)],
    ['maxTokens', int(b.maxTokens)],
    ['usedTokens', int(b.usedTokens)],
    ['omittedIds', list(b.omittedIds, str)],
    ['omittedCount', int(b.omittedCount)],
    ['truncated', bool(b.truncated)],
  ]);

/**
 * The canonical JSON of an envelope: keys in the order the contract declares them, whatever order
 * the object was built in; no whitespace; integers as JSON numbers; decimals, dates and ids as
 * strings. Equal envelopes give identical bytes. Throws a RangeError on a non-integer number,
 * which no envelope holds.
 */
export function serializeEnvelope(envelope: Envelope): string {
  return obj([
    ['format', int(envelope.format)],
    ['snapshot', str(envelope.snapshot)],
    ['published', nullable(envelope.published, str)],
    ['known', str(envelope.known)],
    ['facts', list(envelope.facts, fact)],
    ['passages', list(envelope.passages, passage)],
    ['hits', list(envelope.hits, hit)],
    ['history', list(envelope.history, history)],
    ['notFound', list(envelope.notFound, notFound)],
    ['nextCursor', nullable(envelope.nextCursor, str)],
    ['budget', budget(envelope.budget)],
  ]);
}

/** The canonical JSON of a status answer, under the same rules as `serializeEnvelope`. */
export function serializeStatus(status: StatusAnswer): string {
  return obj([
    ['format', int(status.format)],
    ['snapshot', str(status.snapshot)],
    ['published', nullable(status.published, str)],
    [
      'sources',
      list(status.sources, (s) =>
        obj([
          ['source', str(s.source)],
          ['normalizerVersion', int(s.normalizerVersion)],
          ['checkedAt', nullable(s.checkedAt, str)],
        ]),
      ),
    ],
    [
      'coverage',
      list(status.coverage, (c) =>
        obj([
          ['entity', str(c.entity)],
          ['name', str(c.name)],
          ['kind', str(c.kind)],
          ['from', nullable(c.from, str)],
          ['to', nullable(c.to, str)],
        ]),
      ),
    ],
    [
      'dense',
      obj([
        ['available', bool(status.dense.available)],
        ['reason', nullable(status.dense.reason, str)],
      ]),
    ],
  ]);
}
