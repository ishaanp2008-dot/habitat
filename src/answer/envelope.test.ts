import { describe, expect, it } from 'vitest';
import { notFound } from '../contracts/errors.ts';
import type { IsoDate, SnapshotId } from '../contracts/ids.ts';
import type { SnapshotInfo } from '../contracts/store.ts';
import { buildEnvelope } from './envelope.ts';
import type { AnswerItem } from './items.ts';
import { serializeEnvelope } from './serialize.ts';
import { sampleFact, sampleHit, samplePassage } from './testing.ts';

const snapshot = {
  id: '7'.repeat(64) as SnapshotId,
  published: '2026-11-06' as IsoDate,
} as SnapshotInfo;

describe('envelope assembly', () => {
  const items: AnswerItem[] = [
    { kind: 'not_found', notFound: notFound('ambiguous_entity', 'one', { candidates: [] }) },
    { kind: 'fact', fact: sampleFact() },
    { kind: 'hit', hit: sampleHit('c', 'First hit.') },
    { kind: 'passage', passage: samplePassage(1) },
    { kind: 'hit', hit: sampleHit('d', 'Second hit.') },
  ];

  it('files each kept item under its list in rank order and states the snapshot', () => {
    const envelope = buildEnvelope({
      snapshot,
      known: 'latest',
      items,
      maxTokens: 2000,
      nextCursor: null,
    });
    expect(envelope.format).toBe(1);
    expect(envelope.snapshot).toBe(snapshot.id);
    expect(envelope.published).toBe('2026-11-06');
    expect(envelope.facts).toEqual([sampleFact()]);
    expect(envelope.notFound.map((n) => n.query)).toEqual(['one']);
    expect(envelope.hits.map((h) => h.text)).toEqual(['First hit.', 'Second hit.']);
    expect(envelope.passages).toHaveLength(1);
    expect(envelope.history).toEqual([]);
  });

  it('gives the same bytes for the same parts, with no clock involved', () => {
    const first = serializeEnvelope(
      buildEnvelope({ snapshot, known: 'latest', items, maxTokens: 300, nextCursor: 'c' }),
    );
    const second = serializeEnvelope(
      buildEnvelope({
        snapshot,
        known: 'latest',
        items: [...items],
        maxTokens: 300,
        nextCursor: 'c',
      }),
    );
    expect(second).toBe(first);
  });
});
