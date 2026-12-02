import { describe, expect, it } from 'vitest';
import type { Envelope, StatusAnswer } from '../contracts/envelope.ts';
import { notFound } from '../contracts/errors.ts';
import type { ConceptId, Decimal, IsoDate, SnapshotId } from '../contracts/ids.ts';
import type { SnapshotInfo } from '../contracts/store.ts';
import { buildEnvelope } from './envelope.ts';
import type { AnswerItem } from './items.ts';
import { serializeEnvelope, serializeStatus } from './serialize.ts';
import { idOf, sampleFact, sampleHit, samplePassage } from './testing.ts';

const snapshot: SnapshotInfo = {
  id: '5'.repeat(64) as SnapshotId,
  seq: 3,
  manifest: {
    encodingVersion: 1,
    normalizers: [],
    chunkerVersion: 1,
    metricMapHash: idOf('0') as string as SnapshotInfo['manifest']['metricMapHash'],
    counts: [],
    recordsDigest: idOf('0') as string as SnapshotInfo['manifest']['recordsDigest'],
  },
  published: '2026-11-06' as IsoDate,
};

const items: AnswerItem[] = [
  { kind: 'fact', fact: sampleFact() },
  {
    kind: 'not_found',
    notFound: notFound('after_coverage', 'q', { lastDate: '2026-09-26' as IsoDate }),
  },
  { kind: 'passage', passage: samplePassage(2) },
  { kind: 'hit', hit: sampleHit('c', 'Hit text.') },
  {
    kind: 'history',
    entry: {
      kind: 'passage',
      id: idOf('d'),
      removed: false,
      validFrom: '2021-03-01' as IsoDate,
      validFromIsFloor: false,
      knownFrom: '2021-03-01' as IsoDate,
    },
  },
];

function reversed<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(reversed) as T;
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, inner]) => [key, reversed(inner)]),
    ) as T;
  }
  return value;
}

describe('the envelope serializer', () => {
  const envelope = buildEnvelope({
    snapshot,
    known: 'latest',
    items,
    maxTokens: 2000,
    nextCursor: null,
  });
  const bytes = serializeEnvelope(envelope);

  it('writes keys in the declared order whatever order the object was built in', () => {
    expect(serializeEnvelope(reversed(envelope))).toBe(bytes);
    expect(bytes.startsWith('{"format":1,"snapshot":"5555')).toBe(true);
    expect(Object.keys(JSON.parse(bytes) as object)).toEqual([
      'format',
      'snapshot',
      'published',
      'known',
      'facts',
      'passages',
      'hits',
      'history',
      'notFound',
      'nextCursor',
      'budget',
    ]);
  });

  it('round-trips through JSON.parse to an equal envelope', () => {
    expect(JSON.parse(bytes)).toEqual(envelope);
  });

  it('has no whitespace between tokens, decimals as strings and integers as numbers', () => {
    expect(bytes).not.toMatch(/[:,]\s/);
    expect(bytes).toContain('"value":"383285000000"');
    expect(bytes).toContain('"maxTokens":2000');
  });

  it('refuses a number that is not an integer', () => {
    const broken: Envelope = { ...envelope, budget: { ...envelope.budget, usedTokens: 1.5 } };
    expect(() => serializeEnvelope(broken)).toThrow(RangeError);
  });

  it('writes every not-found detail and an instant label with its quarter', () => {
    const fact = sampleFact({
      flags: ['tag_conflict'],
      conflicts: [{ concept: 'us-gaap:Revenues' as ConceptId, value: '1' as Decimal }],
      period: {
        ...sampleFact().period,
        label: { fiscalYear: 2023, periodClass: 'instant', quarter: 4 },
      },
    });
    const day = '2020-01-01' as IsoDate;
    const all = buildEnvelope({
      snapshot,
      known: day,
      items: [
        { kind: 'fact', fact },
        {
          kind: 'not_found',
          notFound: notFound('outside_corpus', 'a', {
            nearNames: [{ key: fact.entity.key, name: 'Apple Inc.' }],
          }),
        },
        { kind: 'not_found', notFound: notFound('before_coverage', 'b', { floor: day }) },
        {
          kind: 'not_found',
          notFound: notFound('not_tagged_in_source', 'c', { tagsTried: [fact.concept] }),
        },
        {
          kind: 'not_found',
          notFound: notFound('no_such_period', 'd', { nearestPeriodEnds: [day] }),
        },
        {
          kind: 'not_found',
          notFound: notFound('not_in_force', 'e', { inForce: [{ from: day, to: null }] }),
        },
        { kind: 'not_found', notFound: notFound('ambiguous_entity', 'f', { candidates: [] }) },
        {
          kind: 'not_found',
          notFound: notFound('unknown_metric', 'g', { suggestions: [fact.concept] }),
        },
        {
          kind: 'not_found',
          notFound: notFound('only_year_to_date', 'h', {
            yearToDate: {
              id: idOf('e'),
              periodClass: 'H1',
              start: day,
              end: day,
              value: fact.value,
              unit: 'USD',
              accession: fact.source.accession,
              filed: day,
            },
          }),
        },
        {
          kind: 'history',
          entry: {
            kind: 'fact',
            id: idOf('f'),
            value: fact.value,
            class: 'rounding',
            head: fact.value,
            start: null,
            end: day,
            source: fact.source,
          },
        },
      ],
      maxTokens: 8000,
      nextCursor: '1.0123456789abcdef',
    });
    const text = serializeEnvelope(all);
    expect(JSON.parse(text)).toEqual(all);
    expect(text).toContain('"label":{"fiscalYear":2023,"periodClass":"instant","quarter":4}');
    expect(serializeEnvelope(reversed(all))).toBe(text);
  });
});

describe('the status serializer', () => {
  it('writes the declared keys in order and round-trips', () => {
    const status: StatusAnswer = {
      format: 1,
      snapshot: snapshot.id,
      published: null,
      sources: [{ source: 'sec', normalizerVersion: 1, checkedAt: null }],
      coverage: [
        {
          entity: sampleFact().entity.key,
          name: 'Apple Inc.',
          kind: 'sec_xbrl',
          from: null,
          to: null,
        },
      ],
      dense: { available: false, reason: 'no embedding model was loaded' },
    };
    const text = serializeStatus(status);
    expect(JSON.parse(text)).toEqual(status);
    expect(serializeStatus(reversed(status))).toBe(text);
    expect(Object.keys(JSON.parse(text) as object)).toEqual([
      'format',
      'snapshot',
      'published',
      'sources',
      'coverage',
      'dense',
    ]);
  });
});
