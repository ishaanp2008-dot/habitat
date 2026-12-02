import type { FactAnswer, PassageAnswer, SearchHit } from '../contracts/envelope.ts';
import type {
  Accession,
  ConceptId,
  Decimal,
  EntityKey,
  IsoDate,
  IsoTimestamp,
  RecordId,
} from '../contracts/ids.ts';

// Hand-built answers for the answer module's tests. The fact carries the values of Apple's fiscal
// 2023 10-K; the passage and hit texts are made up for the test that uses them.

/** A record id made of one repeated hex digit. */
export const idOf = (digit: string): RecordId => digit.repeat(64) as RecordId;

/** Apple's fiscal 2023 revenue as its 10-K reported it, with `overrides` applied. */
export function sampleFact(overrides: Partial<FactAnswer> = {}): FactAnswer {
  return {
    id: idOf('a'),
    entity: { key: 'sec:cik:0000320193' as EntityKey, name: 'Apple Inc.', ticker: 'AAPL' },
    metric: 'revenue',
    concept: 'us-gaap:RevenueFromContractWithCustomerExcludingAssessedTax' as ConceptId,
    unit: 'USD',
    value: '383285000000' as Decimal,
    period: {
      label: { fiscalYear: 2023, periodClass: 'FY' },
      start: '2022-09-25' as IsoDate,
      end: '2023-09-30' as IsoDate,
      variants: [{ start: '2022-09-25' as IsoDate, end: '2023-09-30' as IsoDate }],
      basis: 'anchored',
      check: 'agrees',
    },
    source: {
      accession: '0000320193-23-000106' as Accession,
      form: '10-K',
      filed: '2023-11-03' as IsoDate,
      accepted: '2023-11-02T22:08:27.000Z' as IsoTimestamp,
      reportDate: '2023-09-30' as IsoDate,
      url: 'https://www.sec.gov/Archives/edgar/data/320193/000032019323000106/0000320193-23-000106-index.htm',
    },
    changes: { confirmed: 0, rounding: 0, rescaled: 0, changed: 0 },
    flags: [],
    derived: null,
    conflicts: [],
    laterValueExists: null,
    ...overrides,
  };
}

/** A passage of `sentences` made-up sentences of about ten words each. */
export function samplePassage(sentences: number, digit = 'b'): PassageAnswer {
  const text = Array.from(
    { length: sentences },
    (_, i) => `Sentence ${String(i + 1)} says what a creditor must do before it lends.`,
  ).join(' ');
  return {
    id: idOf(digit),
    entity: 'ecfr:99:1' as EntityKey,
    citation: '99 CFR 1.1',
    heading: '§ 1.1 Test section.',
    text,
    truncated: false,
    validity: {
      from: '2021-03-01' as IsoDate,
      fromIsFloor: false,
      to: null,
      currentAsOf: '2026-11-27' as IsoDate,
    },
    knownFrom: '2021-03-01' as IsoDate,
    url: 'https://www.ecfr.gov/on/2026-11-27/title-99/section-1.1',
    match: null,
  };
}

/** A search hit over a made-up chunk. */
export function sampleHit(digit: string, text: string): SearchHit {
  return {
    kind: 'passage',
    id: idOf(digit),
    ref: '99 CFR 1.1',
    heading: '§ 1.1 Test section.',
    text,
    match: {
      termsMatched: 2,
      termsTotal: 3,
      lexicalRank: 1,
      denseRank: null,
      agreement: 'dense_unavailable',
    },
  };
}
