import { describe, expect, it } from 'vitest';
import type {
  Accession,
  ConceptId,
  Decimal,
  EntityKey,
  IsoDate,
  IsoTimestamp,
  RecordId,
  Sha256Hex,
} from './ids.ts';
import {
  conceptAsOf,
  IDENTITY_FIELDS,
  MANIFEST_FIELDS,
  RECORD_KINDS,
  RECORD_TYPE_TAGS,
  type DraftOf,
  type Manifest,
  type RecordKind,
} from './records.ts';

const id = 'a'.repeat(64) as RecordId;
const entity = 'sec:cik:0000320193' as EntityKey;

// One complete draft per kind. Each is typed as its draft interface, so a field added to an
// interface without being added here fails the type check, and the test below then fails until the
// field is also placed in IDENTITY_FIELDS.
const samples: { readonly [K in RecordKind]: DraftOf[K] } = {
  entity: {
    key: entity,
    kind: 'company',
    name: 'Apple Inc.',
    tickers: ['AAPL'],
    formerNames: ['APPLE COMPUTER INC'],
    attrs: [['fiscalYearEnd', '0930']],
    asOf: '2023-11-02T18:08:27.000Z' as IsoTimestamp,
  },
  concept: {
    key: 'us-gaap:Revenues' as ConceptId,
    label: 'Revenues',
    description: null,
    asOf: '2023-01-01' as IsoDate,
  },
  filing: {
    accession: '0000320193-23-000106' as Accession,
    cik: '0000320193',
    form: '10-K',
    filed: '2023-11-03' as IsoDate,
    accepted: null,
    reportDate: '2023-09-30' as IsoDate,
    reportDateFrom: 'facts',
    fy: 2023,
    fp: 'FY',
  },
  slot: {
    entity,
    concept: 'us-gaap:Revenues' as ConceptId,
    unit: 'USD',
    start: '2022-09-25' as IsoDate,
    end: '2023-09-30' as IsoDate,
  },
  assertion: { slot: id, value: '383285000000' as Decimal, filing: id },
  passage: {
    entity: 'ecfr:12:1026' as EntityKey,
    path: '12 CFR 1026.43',
    heading: '§ 1026.43 Minimum standards for transactions secured by a dwelling.',
    text: '(a) Scope.',
    removed: false,
    validFrom: '2021-03-01' as IsoDate,
    validFromIsFloor: false,
    knownFrom: '2021-03-01' as IsoDate,
  },
  coverage: {
    scope: entity,
    kind: 'sec_xbrl',
    from: '2009-06-27' as IsoDate,
    to: '2023-09-30' as IsoDate,
    detail: [['firstAccession', '0001193125-09-153165']],
    asOf: '2023-11-02T18:08:27.000Z' as IsoTimestamp,
  },
};

describe('identity fields', () => {
  it.each(RECORD_KINDS)('list every field of the %s draft exactly once', (kind) => {
    const fields: readonly string[] = IDENTITY_FIELDS[kind];
    expect(new Set(fields).size).toBe(fields.length);
    expect([...fields].sort()).toEqual(Object.keys(samples[kind]).sort());
  });

  it('list every manifest field exactly once', () => {
    const manifest: Manifest = {
      encodingVersion: 1,
      normalizers: [['sec', 1]],
      chunkerVersion: 1,
      metricMapHash: 'b'.repeat(64) as Sha256Hex,
      counts: [['entity', 1]],
      recordsDigest: 'c'.repeat(64) as Sha256Hex,
    };
    expect([...MANIFEST_FIELDS].sort()).toEqual(Object.keys(manifest).sort());
  });
});

describe('conceptAsOf', () => {
  it('is 1 January of the newest filed year, so a refresh within a year keeps the version', () => {
    expect(conceptAsOf('2023-11-03' as IsoDate)).toBe('2023-01-01');
    expect(conceptAsOf('2023-01-01' as IsoDate)).toBe('2023-01-01');
    expect(conceptAsOf('2023-12-31' as IsoDate)).toBe(conceptAsOf('2023-02-14' as IsoDate));
    expect(conceptAsOf('2024-01-02' as IsoDate)).toBe('2024-01-01');
  });
});

describe('type tags', () => {
  it('are distinct, one per record kind plus the manifest, numbered from 1 in kind order', () => {
    const tags = Object.values(RECORD_TYPE_TAGS);
    expect(new Set(tags).size).toBe(tags.length);
    expect(RECORD_KINDS.map((kind) => RECORD_TYPE_TAGS[kind])).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(RECORD_TYPE_TAGS.manifest).toBe(8);
  });
});
