import { describe, expect, it } from 'vitest';
import type { Envelope, FactInput, StatusAnswer } from '../contracts/envelope.ts';
import type { NotFound } from '../contracts/errors.ts';
import type { Accession, ConceptId, Decimal, EntityKey, IsoDate } from '../contracts/ids.ts';
import {
  fiscalLabelText,
  renderCompact,
  renderFact,
  renderHistory,
  renderHit,
  renderNotFound,
  renderPassage,
  renderStatus,
} from './compact.ts';
import { notFound } from './not-found.ts';
import { idOf, sampleFact, sampleHit, samplePassage } from './testing.ts';

const day = (text: string): IsoDate => text as IsoDate;

describe('compact facts', () => {
  it('write one line per fact, with the period dates echoed', () => {
    expect(renderFact(sampleFact())).toBe(
      'AAPL revenue FY2023 (2022-09-25..2023-09-30) = 383285000000 USD | 10-K filed 2023-11-03 acc 0000320193-23-000106 | 0 changed, 0 rescaled',
    );
  });

  it('name the company and the concept when there is no ticker or metric', () => {
    const fact = sampleFact({
      entity: {
        key: 'sec:cik:0000098677' as EntityKey,
        name: 'TOOTSIE ROLL INDUSTRIES INC',
        ticker: null,
      },
      metric: null,
      period: { ...sampleFact().period, label: null },
    });
    expect(renderFact(fact)).toMatch(
      /^TOOTSIE ROLL INDUSTRIES INC us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax \(2022-09-25\.\.2023-09-30\) = /,
    );
  });

  it('write a balance as the end of its fiscal period, with its one date', () => {
    expect(fiscalLabelText({ fiscalYear: 2023, periodClass: 'instant', quarter: 4 })).toBe(
      'end of FY2023',
    );
    expect(fiscalLabelText({ fiscalYear: 2024, periodClass: 'instant', quarter: 2 })).toBe(
      'end of Q2 FY2024',
    );
    const fact = sampleFact({
      period: {
        ...sampleFact().period,
        label: { fiscalYear: 2023, periodClass: 'instant', quarter: 4 },
        start: null,
      },
    });
    expect(renderFact(fact)).toContain(' end of FY2023 (2023-09-30) = ');
  });

  it('say whether a later filing holds a different value only under hindsight', () => {
    expect(renderFact(sampleFact({ laterValueExists: true }))).toBe(
      `${renderFact(sampleFact())} | a later filing holds a different value`,
    );
    expect(renderFact(sampleFact({ laterValueExists: false }))).toBe(
      `${renderFact(sampleFact())} | no later filing holds a different value`,
    );
  });

  it('show a derivation with both inputs, and every tag conflict', () => {
    const input = (periodClass: 'H1' | 'Q1', value: string, end: string): FactInput => ({
      id: idOf('c'),
      periodClass,
      start: day('2022-09-25'),
      end: day(end),
      value: value as Decimal,
      accession: '0000320193-23-000064' as Accession,
      filed: day('2023-05-05'),
    });
    const fact = sampleFact({
      flags: ['derived', 'tag_conflict'],
      derived: {
        op: 'h1_minus_q1',
        inputs: [
          input('H1', '62565000000', '2023-04-01'),
          input('Q1', '34005000000', '2022-12-31'),
        ],
      },
      conflicts: [{ concept: 'us-gaap:Revenues' as ConceptId, value: '1' as Decimal }],
    });
    expect(renderFact(fact)).toMatch(
      / \| derived h1_minus_q1: 62565000000 \(H1 \(2022-09-25\.\.2023-04-01\) acc 0000320193-23-000064\) - 34005000000 \(Q1 \(2022-09-25\.\.2022-12-31\) acc 0000320193-23-000064\) \| tag conflict: us-gaap:Revenues = 1$/,
    );
  });
});

describe('compact not-found lines', () => {
  const candidate = { key: 'ecfr:12:1026' as EntityKey, name: '12 CFR Part 1026' };
  const cases: [NotFound, string][] = [
    [notFound('outside_corpus', 'q', { nearNames: [] }), 'corpus entities sharing a word: none'],
    [
      notFound('outside_corpus', 'q', { nearNames: [candidate] }),
      '12 CFR Part 1026 (ecfr:12:1026)',
    ],
    [notFound('before_coverage', 'q', { floor: day('2009-06-27') }), 'coverage starts 2009-06-27'],
    [
      notFound('after_coverage', 'q', { lastDate: day('2026-09-26') }),
      'nothing held after 2026-09-26',
    ],
    [
      notFound('not_tagged_in_source', 'q', { tagsTried: ['us-gaap:Revenues' as ConceptId] }),
      'no value under us-gaap:Revenues',
    ],
    [
      notFound('no_such_period', 'q', { nearestPeriodEnds: [] }),
      'nearest reported period ends: none',
    ],
    [
      notFound('not_in_force', 'q', {
        inForce: [
          { from: day('2017-01-01'), to: day('2020-09-01') },
          { from: day('2021-01-01'), to: null },
        ],
      }),
      'in force: 2017-01-01..2020-09-01, 2021-01-01..open',
    ],
    [
      notFound('ambiguous_entity', 'q', { candidates: [candidate] }),
      'candidates: 12 CFR Part 1026',
    ],
    [notFound('unknown_metric', 'q', { suggestions: [] }), 'suggested concepts: none'],
  ];
  it.each(cases)('state the code, its family and the detail (%#)', (item, detail) => {
    const line = renderNotFound(item);
    expect(line.startsWith(`not found: q | ${item.code} (${item.family}) | `)).toBe(true);
    expect(line).toContain(detail);
    expect(line).not.toContain('\n');
  });

  it('carry the year-to-date fact in place of a quarter', () => {
    const item = notFound('only_year_to_date', 'AAPL eps Q4 2023', {
      yearToDate: {
        id: idOf('d'),
        periodClass: 'FY',
        start: day('2022-09-25'),
        end: day('2023-09-30'),
        value: '6.13' as Decimal,
        unit: 'USD/shares',
        accession: '0000320193-23-000106' as Accession,
        filed: day('2023-11-03'),
      },
    });
    expect(renderNotFound(item)).toBe(
      'not found: AAPL eps Q4 2023 | only_year_to_date (in_coverage) | only year to date: FY (2022-09-25..2023-09-30) = 6.13 USD/shares | filed 2023-11-03 acc 0000320193-23-000106',
    );
  });
});

describe('compact passages, hits and history', () => {
  it('write a passage as citation and validity, heading, then text', () => {
    const passage = samplePassage(1);
    expect(renderPassage(passage).split('\n')).toEqual([
      '99 CFR 1.1 | in force 2021-03-01..current as of 2026-11-27 | known from 2021-03-01',
      '§ 1.1 Test section.',
      passage.text,
    ]);
    const floor = {
      ...passage,
      truncated: true,
      validity: {
        ...passage.validity,
        fromIsFloor: true,
        to: day('2022-01-01'),
        currentAsOf: null,
      },
    };
    expect(renderPassage(floor).split('\n')[0]).toBe(
      '99 CFR 1.1 | in force 2021-03-01..2022-01-01 (in force on the coverage floor; earlier dates unknown) | known from 2021-03-01 | truncated',
    );
  });

  it('write a hit with its ranks and terms', () => {
    expect(renderHit(sampleHit('e', 'Chunk text.')).split('\n')[0]).toBe(
      'hit passage 99 CFR 1.1 | lexical 1, dense -, dense_unavailable | terms 2/3',
    );
  });

  it('write each history row on one line', () => {
    const fact = sampleFact();
    expect(
      renderHistory({
        kind: 'fact',
        id: idOf('a'),
        value: fact.value,
        class: 'first',
        head: fact.value,
        start: fact.period.start,
        end: fact.period.end,
        source: fact.source,
      }),
    ).toBe(
      '2023-11-03 10-K acc 0000320193-23-000106 (2022-09-25..2023-09-30) = 383285000000 | first, head 383285000000',
    );
    expect(
      renderHistory({
        kind: 'passage',
        id: idOf('f'),
        removed: true,
        validFrom: day('2017-01-01'),
        validFromIsFloor: true,
        knownFrom: day('2017-01-03'),
      }),
    ).toBe(
      `version ${idOf('f')} | valid from 2017-01-01 (coverage floor) | known from 2017-01-03 | removed`,
    );
  });

  it('frame an envelope with its snapshot, knowledge bound, omissions and cursor', () => {
    const envelope: Envelope = {
      format: 1,
      snapshot: idOf('9') as string as Envelope['snapshot'],
      published: null,
      known: 'as_reported',
      facts: [sampleFact()],
      passages: [],
      hits: [],
      history: [],
      notFound: [notFound('before_coverage', 'AAPL revenue FY2001', { floor: day('2009-06-27') })],
      nextCursor: '200.0123456789abcdef',
      budget: {
        estimated: true,
        maxTokens: 100,
        usedTokens: 90,
        omittedIds: ['x'],
        omittedCount: 1,
        truncated: false,
      },
    };
    expect(renderCompact(envelope).split('\n')).toEqual([
      'habitat snapshot 999999999999 | published none | known as_reported',
      renderFact(sampleFact()),
      'not found: AAPL revenue FY2001 | before_coverage (coverage) | coverage starts 2009-06-27',
      'omitted 1 items to fit 100 estimated tokens: x',
      'more rows: cursor 200.0123456789abcdef',
    ]);
  });
});

describe('compact status', () => {
  const status = (checkedAt: string | null, dense: StatusAnswer['dense']): StatusAnswer => ({
    format: 1,
    snapshot: idOf('7') as string as StatusAnswer['snapshot'],
    published: day('2026-11-06'),
    sources: [
      {
        source: 'sec',
        normalizerVersion: 1,
        checkedAt: checkedAt as StatusAnswer['sources'][number]['checkedAt'],
      },
    ],
    coverage: [
      {
        entity: 'sec:cik:0000320193' as EntityKey,
        name: 'Apple Inc.',
        kind: 'sec_xbrl',
        from: day('2009-06-27'),
        to: null,
      },
    ],
    dense,
  });

  it('lists the snapshot, sources, coverage and why dense search is off', () => {
    expect(
      renderStatus(status(null, { available: false, reason: 'no model' })).split('\n'),
    ).toEqual([
      'habitat snapshot 777777777777 | published 2026-11-06',
      'source sec | normalizer 1',
      'coverage Apple Inc. (sec:cik:0000320193) | sec_xbrl | 2009-06-27..open',
      'dense search: unavailable (no model)',
    ]);
  });

  it('writes no check time, so the text does not depend on when a source was checked', () => {
    const dense = { available: true, reason: null };
    const text = renderStatus(status('2026-12-01T12:00:00.000Z', dense));
    expect(text).toBe(renderStatus(status(null, dense)));
    expect(text.endsWith('dense search: available')).toBe(true);
  });
});
