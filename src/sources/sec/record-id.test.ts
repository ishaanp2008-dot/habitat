import { describe, expect, it } from 'vitest';
import type {
  Accession,
  ConceptId,
  Decimal,
  EntityKey,
  IsoDate,
  IsoTimestamp,
  RecordId,
} from '../../contracts/ids.ts';
import type {
  ConceptDraft,
  CoverageDraft,
  EntityDraft,
  FilingDraft,
  SlotDraft,
} from '../../contracts/records.ts';
import { toHex } from '../../core/hash.ts';
import { encodeSecDraft, secDraftId } from './record-id.ts';

const slot: SlotDraft = {
  entity: 'sec:cik:0000320193' as EntityKey,
  concept: 'us-gaap:Assets' as ConceptId,
  unit: 'USD',
  start: null,
  end: '2023-09-30' as IsoDate,
};

const filing: FilingDraft = {
  accession: '0000320193-23-000106' as Accession,
  cik: '0000320193',
  form: '10-K',
  filed: '2023-11-03' as IsoDate,
  accepted: null,
  reportDate: '2023-09-30' as IsoDate,
  reportDateFrom: 'facts',
  fy: 2023,
  fp: 'FY',
};

// Field bytes written by hand from the format in contracts/records.ts.
function field(text: string): string {
  const bytes = new TextEncoder().encode(text);
  return bytes.length.toString(16).padStart(8, '0') + toHex(bytes);
}

describe('encodeSecDraft', () => {
  it('writes a slot as version, tag 4, then entity, concept, unit, optional start and end', () => {
    const expected =
      '0104' +
      field('sec:cik:0000320193') +
      field('us-gaap:Assets') +
      field('USD') +
      '00' +
      field('2023-09-30');
    expect(toHex(encodeSecDraft({ kind: 'slot', record: slot }))).toBe(expected);
  });

  it('writes a filing with absent and present optional fields told apart', () => {
    const expected =
      '0103' +
      field('0000320193-23-000106') +
      field('0000320193') +
      field('10-K') +
      field('2023-11-03') +
      '00' +
      '01' +
      field('2023-09-30') +
      field('facts') +
      '01' +
      field('2023') +
      '01' +
      field('FY');
    expect(toHex(encodeSecDraft({ kind: 'filing', record: filing }))).toBe(expected);
  });

  it('writes an assertion as slot id, value and filing id', () => {
    const id = 'ab'.repeat(32) as RecordId;
    const record = { slot: id, value: '-12.5' as Decimal, filing: id };
    expect(toHex(encodeSecDraft({ kind: 'assertion', record }))).toBe(
      '0105' + field(id) + field('-12.5') + field(id),
    );
  });
});

describe('encodeSecDraft on versioned records', () => {
  const asOf = '2023-11-02T22:08:27.000Z' as IsoTimestamp;

  it('writes an entity with tickers as a sorted set without duplicates and attrs sorted by key', () => {
    const entity: EntityDraft = {
      key: 'sec:cik:0000320193' as EntityKey,
      kind: 'company',
      name: 'Apple Inc.',
      tickers: ['AAPL', 'A', 'AAPL'],
      formerNames: ['Apple Computer Inc'],
      attrs: [
        ['sic', '3571'],
        ['fiscalYearEnd', '0925'],
      ],
      asOf,
    };
    const expected =
      '0101' +
      field('sec:cik:0000320193') +
      field('company') +
      field('Apple Inc.') +
      '00000002' +
      field('A') +
      field('AAPL') +
      '00000001' +
      field('Apple Computer Inc') +
      '00000002' +
      field('fiscalYearEnd') +
      field('0925') +
      field('sic') +
      field('3571') +
      field(asOf);
    expect(toHex(encodeSecDraft({ kind: 'entity', record: entity }))).toBe(expected);
  });

  it('writes a concept with an absent label and an empty description told apart', () => {
    const concept: ConceptDraft = {
      key: 'us-gaap:Revenues' as ConceptId,
      label: null,
      description: '',
      asOf: '2024-03-02' as IsoDate,
    };
    const expected =
      '0102' + field('us-gaap:Revenues') + '00' + '01' + field('') + field('2024-03-02');
    expect(toHex(encodeSecDraft({ kind: 'concept', record: concept }))).toBe(expected);
  });

  it('writes sec_xbrl coverage as scope, kind, optional from and to, detail and asOf', () => {
    const coverage: CoverageDraft = {
      scope: 'sec:cik:0000320193' as EntityKey,
      kind: 'sec_xbrl',
      from: '2009-06-27' as IsoDate,
      to: '2026-09-26' as IsoDate,
      detail: [['firstAccession', '0001193125-09-153165']],
      asOf,
    };
    const expected =
      '0107' +
      field('sec:cik:0000320193') +
      field('sec_xbrl') +
      '01' +
      field('2009-06-27') +
      '01' +
      field('2026-09-26') +
      '00000001' +
      field('firstAccession') +
      field('0001193125-09-153165') +
      field(asOf);
    expect(toHex(encodeSecDraft({ kind: 'coverage', record: coverage }))).toBe(expected);
  });
});

describe('secDraftId', () => {
  it('is 64 lower-case hex characters and differs when any field differs', () => {
    const id = secDraftId({ kind: 'slot', record: slot });
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(secDraftId({ kind: 'slot', record: { ...slot } })).toBe(id);
    expect(
      secDraftId({ kind: 'slot', record: { ...slot, start: '2023-09-30' as IsoDate } }),
    ).not.toBe(id);
    expect(secDraftId({ kind: 'filing', record: { ...filing, fy: null } })).not.toBe(
      secDraftId({ kind: 'filing', record: filing }),
    );
  });
});
