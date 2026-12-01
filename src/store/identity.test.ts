import fc from 'fast-check';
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
} from '../contracts/ids.ts';
import {
  IDENTITY_FIELDS,
  RECORD_KINDS,
  type Draft,
  type DraftOf,
  type Manifest,
  type RecordKind,
} from '../contracts/records.ts';
import { toHex } from '../core/hash.ts';
import {
  canonicalPairs,
  canonicalSet,
  decodeManifest,
  encodeDraft,
  encodeManifest,
  recordIdOf,
  snapshotIdOf,
} from './identity.ts';

const entity = 'sec:cik:0000000001' as EntityKey;
const someId = 'a'.repeat(64) as RecordId;

// One hand-written synthetic record per kind. The golden ids below pin the canonical encoding:
// any change to field order, tags or the way a field is written changes them.
const samples: { readonly [K in RecordKind]: DraftOf[K] } = {
  entity: {
    key: entity,
    kind: 'company',
    name: 'Example Holdings Inc.',
    tickers: ['EXA', 'EXB'],
    formerNames: ['EXAMPLE CORP'],
    attrs: [
      ['sic', '1000'],
      ['fiscalYearEnd', '1231'],
    ],
    asOf: '2024-02-01T12:00:00.000Z' as IsoTimestamp,
  },
  concept: {
    key: 'us-gaap:Revenues' as ConceptId,
    label: 'Revenues',
    description: null,
    asOf: '2024-02-01' as IsoDate,
  },
  filing: {
    accession: '0000000001-24-000001' as Accession,
    cik: '0000000001',
    form: '10-K',
    filed: '2024-02-01' as IsoDate,
    accepted: '2024-02-01T12:00:00.000Z' as IsoTimestamp,
    reportDate: '2023-12-31' as IsoDate,
    reportDateFrom: 'submissions',
    fy: 2023,
    fp: 'FY',
  },
  slot: {
    entity,
    concept: 'us-gaap:Revenues' as ConceptId,
    unit: 'USD',
    start: '2023-01-01' as IsoDate,
    end: '2023-12-31' as IsoDate,
  },
  assertion: { slot: someId, value: '1250.5' as Decimal, filing: someId },
  passage: {
    entity: 'ecfr:99:1' as EntityKey,
    path: '99 CFR 1.1',
    heading: '§ 1.1 Example section.',
    text: '(a) Example text.',
    removed: false,
    validFrom: '2020-01-01' as IsoDate,
    validFromIsFloor: true,
    knownFrom: '2020-01-02' as IsoDate,
  },
  coverage: {
    scope: entity,
    kind: 'sec_xbrl',
    from: '2010-03-31' as IsoDate,
    to: null,
    detail: [['firstAccession', '0000000001-10-000001']],
    asOf: '2024-02-01T12:00:00.000Z' as IsoTimestamp,
  },
};

const golden: Readonly<Record<RecordKind, string>> = {
  entity: '610859d7509341d75bcee7a1462a58dc767436c9a08bc77e4260f58ffb1fa9cb',
  concept: '14197f20152b11bba1552e5839c6d1c4453e546b019ad8e3d47138721affa39d',
  filing: '7b207e80332d09432ab07c1c8f7dc7e478877e2a8cb1131688c8674c9c7909eb',
  slot: '0f9cd1fdeba2a0b9a738e728c8b10340d733052f4d8b2f3f7c30931b12558143',
  assertion: '0a905ba332eb863f3c130cf147588c97aadf2a063429e34e0b96801fc6f8700d',
  passage: '2836251ed8ce4dd1d1e893aee93684870973188773a5d1e3bfc1ef3a4e869d46',
  coverage: 'dbe4157837feb6c0c08068fcf55c1082614456f4d209e0ecd5513844d1bbfb9b',
};

const draftOf = <K extends RecordKind>(kind: K, record: DraftOf[K]): Draft =>
  ({ kind, record }) as Draft;

const utf8 = (text: string): number[] => [...new TextEncoder().encode(text)];
const field = (text: string): number[] => {
  const bytes = utf8(text);
  return [0, 0, (bytes.length >> 8) & 0xff, bytes.length & 0xff, ...bytes];
};

describe('record encoders', () => {
  it.each(RECORD_KINDS)('give the pinned id for the hand-written %s', (kind) => {
    expect(recordIdOf(draftOf(kind, samples[kind]))).toBe(golden[kind]);
  });

  it('write a slot as version, tag, then entity, concept, unit, optional start and end', () => {
    const expected = [
      1,
      4,
      ...field('sec:cik:0000000001'),
      ...field('us-gaap:Revenues'),
      ...field('USD'),
      1,
      ...field('2023-01-01'),
      ...field('2023-12-31'),
    ];
    expect([...encodeDraft(draftOf('slot', samples.slot))]).toEqual(expected);
  });

  it('write an absent optional as one zero byte, so null and the empty string differ', () => {
    const instant = { ...samples.slot, start: null };
    const bytes = [...encodeDraft(draftOf('slot', instant))];
    const unit = field('USD');
    const at = bytes.findIndex((_, i) => unit.every((b, j) => bytes[i + j] === b));
    expect(bytes[at + unit.length]).toBe(0);
    const emptyLabel = { ...samples.concept, label: '' };
    const nullLabel = { ...samples.concept, label: null };
    expect(recordIdOf(draftOf('concept', emptyLabel))).not.toBe(
      recordIdOf(draftOf('concept', nullLabel)),
    );
  });

  it('ignore the order and repeats of set members and the order of pairs', () => {
    const shuffled = {
      ...samples.entity,
      tickers: ['EXB', 'EXA', 'EXB'],
      attrs: [...samples.entity.attrs].reverse(),
    };
    expect(recordIdOf(draftOf('entity', shuffled))).toBe(
      recordIdOf(draftOf('entity', samples.entity)),
    );
  });

  it('ignore the id and seq of a stored record', () => {
    const stored = { ...samples.slot, id: someId, seq: 7 };
    expect(recordIdOf(draftOf('slot', stored))).toBe(recordIdOf(draftOf('slot', samples.slot)));
  });

  // Each identity field, changed alone, changes the id: nothing listed is left out of the bytes.
  const changed: { readonly [K in RecordKind]: Partial<DraftOf[K]> } = {
    entity: {
      key: 'sec:cik:0000000002' as EntityKey,
      kind: 'regulation',
      name: 'Other',
      tickers: ['EXC'],
      formerNames: [],
      attrs: [],
      asOf: '2024-02-02T00:00:00.000Z' as IsoTimestamp,
    },
    concept: {
      key: 'us-gaap:Assets' as ConceptId,
      label: 'Assets',
      description: 'd',
      asOf: '2024-02-02' as IsoDate,
    },
    filing: {
      accession: '0000000001-24-000002' as Accession,
      cik: '0000000002',
      form: '10-Q',
      filed: '2024-02-02' as IsoDate,
      accepted: null,
      reportDate: null,
      reportDateFrom: 'facts',
      fy: null,
      fp: null,
    },
    slot: {
      entity: 'sec:cik:0000000002' as EntityKey,
      concept: 'us-gaap:Assets' as ConceptId,
      unit: 'EUR',
      start: null,
      end: '2023-12-30' as IsoDate,
    },
    assertion: {
      slot: 'b'.repeat(64) as RecordId,
      value: '1250.6' as Decimal,
      filing: 'c'.repeat(64) as RecordId,
    },
    passage: {
      entity: 'ecfr:99:2' as EntityKey,
      path: '99 CFR 1.2',
      heading: 'h',
      text: 't',
      removed: true,
      validFrom: '2020-01-03' as IsoDate,
      validFromIsFloor: false,
      knownFrom: '2020-01-04' as IsoDate,
    },
    coverage: {
      scope: 'sec:cik:0000000002' as EntityKey,
      kind: 'member',
      from: null,
      to: '2024-01-01' as IsoDate,
      detail: [],
      asOf: '2024-02-02T00:00:00.000Z' as IsoTimestamp,
    },
  };

  it.each(RECORD_KINDS)('change the %s id when any one identity field changes', (kind) => {
    const original = recordIdOf(draftOf(kind, samples[kind]));
    const fields: readonly string[] = IDENTITY_FIELDS[kind];
    for (const name of fields) {
      const replacement = (changed[kind] as Record<string, unknown>)[name];
      const record = { ...samples[kind], [name]: replacement };
      expect(recordIdOf(draftOf(kind, record)), `${kind}.${name}`).not.toBe(original);
    }
  });
});

describe('canonical sets and pairs', () => {
  it('sort by UTF-8 bytes, not UTF-16 code units', () => {
    // In UTF-16 the emoji sorts first (its high surrogate 0xD83D is below 0xFF21); in UTF-8, last.
    expect(canonicalSet(['\u{1F600}', 'Ａ', 'b', 'b'])).toEqual(['b', 'Ａ', '\u{1F600}']);
    expect(
      canonicalPairs([
        ['b', '2'],
        ['a', '9'],
        ['b', '1'],
      ]),
    ).toEqual([
      ['a', '9'],
      ['b', '1'],
      ['b', '2'],
    ]);
  });
});

const sha = fc
  .uint8Array({ minLength: 32, maxLength: 32 })
  .map((bytes) => toHex(bytes) as Sha256Hex);
const count = fc.nat({ max: 1_000_000 });
const manifest: fc.Arbitrary<Manifest> = fc.record({
  encodingVersion: fc.nat({ max: 9 }),
  normalizers: fc
    .uniqueArray(fc.constantFrom('ecfr' as const, 'sec' as const), { maxLength: 2 })
    .chain((ids) => fc.tuple(...ids.map((id) => count.map((v) => [id, v] as const))))
    .map((pairs) => [...pairs].sort(([a], [b]) => (a < b ? -1 : 1))),
  chunkerVersion: fc.nat({ max: 9 }),
  metricMapHash: sha,
  counts: fc
    .uniqueArray(fc.constantFrom(...RECORD_KINDS), { maxLength: 7 })
    .chain((kinds) => fc.tuple(...kinds.map((kind) => count.map((n) => [kind, n] as const))))
    .map((pairs) => [...pairs].sort(([a], [b]) => (a < b ? -1 : 1))),
  recordsDigest: sha,
});

describe('manifest encoding', () => {
  it('decodes back to the manifest it encoded', () => {
    fc.assert(
      fc.property(manifest, (m) => {
        const decoded = decodeManifest(encodeManifest(m));
        expect(decoded.ok && decoded.value).toEqual(m);
      }),
    );
  });

  it('rejects a trailing byte, a wrong tag and a digit with a leading zero', () => {
    fc.assert(
      fc.property(manifest, (m) => {
        const bytes = encodeManifest(m);
        expect(decodeManifest(Uint8Array.from([...bytes, 0])).ok).toBe(false);
        expect(decodeManifest(Uint8Array.from([1, 7, ...bytes.slice(2)])).ok).toBe(false);
        expect(decodeManifest(bytes.slice(0, -1)).ok).toBe(false);
      }),
    );
    const leadingZero = Uint8Array.from([1, 8, 0, 0, 0, 2, 0x30, 0x31]);
    expect(decodeManifest(leadingZero).ok).toBe(false);
  });

  // Manifest bytes written by hand, so that shapes encodeManifest never writes can be tried.
  function rawManifest(normalizers: string[][], counts: string[][]): Uint8Array {
    const bytes: number[] = [1, 8];
    const text = (value: string): void => {
      const utf = [...new TextEncoder().encode(value)];
      bytes.push(0, 0, 0, utf.length, ...utf);
    };
    const pairs = (list: string[][]): void => {
      bytes.push(0, 0, 0, list.length);
      for (const [k = '', v = ''] of list) {
        text(k);
        text(v);
      }
    };
    text('1');
    pairs(normalizers);
    text('1');
    text('a'.repeat(64));
    pairs(counts);
    text('b'.repeat(64));
    return Uint8Array.from(bytes);
  }

  it('rejects an unknown source or record kind and pairs out of canonical order', () => {
    expect(decodeManifest(rawManifest([['sec', '1']], [['slot', '2']])).ok).toBe(true);
    expect(decodeManifest(rawManifest([['web', '1']], [])).ok).toBe(false);
    expect(decodeManifest(rawManifest([], [['row', '1']])).ok).toBe(false);
    expect(
      decodeManifest(
        rawManifest(
          [
            ['sec', '1'],
            ['ecfr', '1'],
          ],
          [],
        ),
      ).ok,
    ).toBe(false);
  });

  it('refuses to encode a negative count', () => {
    fc.assert(
      fc.property(manifest, (m) => {
        expect(() => encodeManifest({ ...m, counts: [['slot', -1]] })).toThrow(RangeError);
      }),
      { numRuns: 5 },
    );
  });

  it('gives a snapshot id that changes with any field', () => {
    fc.assert(
      fc.property(manifest, manifest, (a, b) => {
        const same = toHex(encodeManifest(a)) === toHex(encodeManifest(b));
        expect(snapshotIdOf(a) === snapshotIdOf(b)).toBe(same);
      }),
    );
  });
});
