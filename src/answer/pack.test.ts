import { describe, expect, it } from 'vitest';
import type { NotFound } from '../contracts/errors.ts';
import type { IsoDate } from '../contracts/ids.ts';
import type { AnswerItem } from './items.ts';
import { notFound } from './not-found.ts';
import { cutToFit, fittingCount, itemTokens, MAX_OMITTED_IDS, packItems } from './pack.ts';
import { idOf, sampleFact, sampleHit, samplePassage } from './testing.ts';

const passageItem = (sentences: number, digit = 'b'): AnswerItem => ({
  kind: 'passage',
  passage: samplePassage(sentences, digit),
});

const miss = (query: string): NotFound =>
  notFound('before_coverage', query, { floor: '2009-06-27' as IsoDate });

describe('packing under a token budget', () => {
  it('keeps every item that fits, in rank order, and counts what it used', () => {
    const items: AnswerItem[] = [
      { kind: 'fact', fact: sampleFact() },
      { kind: 'not_found', notFound: miss('a') },
    ];
    const packed = packItems(items, 2000);
    expect(packed.items).toEqual(items);
    expect(packed.budget).toEqual({
      estimated: true,
      maxTokens: 2000,
      usedTokens: items.reduce((sum, item) => sum + itemTokens(item), 0),
      omittedIds: [],
      omittedCount: 0,
      truncated: false,
    });
  });

  it('lists omitted items by record id, and a not-found answer by its query', () => {
    const fact = sampleFact();
    const hit = sampleHit('e', 'A hit.');
    const items: AnswerItem[] = [
      passageItem(40),
      { kind: 'fact', fact },
      { kind: 'hit', hit },
      { kind: 'not_found', notFound: miss('lost') },
      {
        kind: 'history',
        entry: {
          kind: 'passage',
          id: idOf('f'),
          removed: false,
          validFrom: '2021-03-01' as IsoDate,
          validFromIsFloor: false,
          knownFrom: '2021-03-01' as IsoDate,
        },
      },
    ];
    expect(packItems(items, 100).budget.omittedIds).toEqual([
      fact.id,
      hit.id,
      'lost',
      'f'.repeat(64),
    ]);
  });

  it('skips an item that does not fit and goes on with the next', () => {
    const small = passageItem(1, 'c');
    const large = passageItem(40, 'd');
    const last = passageItem(1, 'e');
    const budget = itemTokens(small) + itemTokens(last) + 5;
    const packed = packItems([small, large, last], budget);
    expect(packed.items).toEqual([small, last]);
    expect(packed.budget.omittedIds).toEqual(['d'.repeat(64)]);
    expect(packed.budget.usedTokens).toBeLessThanOrEqual(budget);
  });

  it('always keeps rank 1, cut at a sentence boundary when it alone is over the budget', () => {
    const item = passageItem(60);
    const packed = packItems([item, passageItem(1, 'c')], 200);
    const [first] = packed.items;
    expect(packed.budget.truncated).toBe(true);
    expect(packed.budget.omittedCount).toBe(1);
    expect(first?.kind).toBe('passage');
    const cut = first?.kind === 'passage' ? first.passage : undefined;
    expect(cut?.truncated).toBe(true);
    expect(cut?.text.endsWith('lends.')).toBe(true);
    expect(item.kind === 'passage' && item.passage.text.startsWith(cut?.text ?? '-')).toBe(true);
    expect(packed.budget.usedTokens).toBeLessThanOrEqual(200);
    const sentences = cut?.text.split('. ').length ?? 0;
    const longer = cutToFit(passageItem(sentences + 1), 10_000);
    expect(itemTokens(longer)).toBeGreaterThan(200);
  });

  it('keeps paragraph breaks in a cut text and keeps at least one sentence', () => {
    const passage = samplePassage(3);
    const item: AnswerItem = {
      kind: 'passage',
      passage: { ...passage, text: `${passage.text}\n${passage.text}` },
    };
    const [s1, s2] = passage.text.split(/(?<=\.) /);
    const cut = cutToFit(item, itemTokens(item) - 1);
    expect(cut.kind === 'passage' && cut.passage.text).toBe(
      `${passage.text}\n${s1 ?? ''} ${s2 ?? ''}`,
    );
    const tiny = cutToFit(item, 1);
    expect(tiny.kind === 'passage' && tiny.passage.text).toBe(s1);
  });

  it('cuts the text of a search hit too, and never an item without text', () => {
    const hit: AnswerItem = { kind: 'hit', hit: sampleHit('f', samplePassage(30).text) };
    const cut = cutToFit(hit, 60);
    expect(itemTokens(cut)).toBeLessThanOrEqual(60);
    const fact: AnswerItem = { kind: 'fact', fact: sampleFact() };
    expect(cutToFit(fact, 1)).toBe(fact);
    const packed = packItems([fact], 1);
    expect(packed.items).toEqual([fact]);
    expect(packed.budget.truncated).toBe(false);
  });

  it('never marks a one-sentence text truncated, since nothing of it was cut', () => {
    const item = passageItem(1);
    expect(itemTokens(item)).toBeGreaterThan(10);
    expect(cutToFit(item, 10)).toBe(item);
    const packed = packItems([item], 10);
    expect(packed.items[0]).toBe(item);
    expect(packed.budget.truncated).toBe(false);
    expect(packed.items[0]?.kind === 'passage' && packed.items[0].passage.truncated).toBe(false);
  });

  it('counts the leading items that fit together, and always the first', () => {
    const small = passageItem(1, 'c');
    const cost = itemTokens(small);
    const items = [small, small, small, small];
    expect(fittingCount(items, cost * 2)).toBe(2);
    expect(fittingCount(items, cost * 2 - 1)).toBe(1);
    expect(fittingCount(items, 1)).toBe(1);
    expect(fittingCount(items, cost * 10)).toBe(4);
    expect(fittingCount([], 100)).toBe(0);
    // The prefix it counts is exactly what packing keeps with nothing omitted.
    expect(packItems(items.slice(0, fittingCount(items, cost * 3)), cost * 3).budget).toMatchObject(
      { omittedCount: 0, usedTokens: cost * 3 },
    );
  });

  it(`lists at most ${String(MAX_OMITTED_IDS)} omitted ids and counts them all`, () => {
    const items = Array.from({ length: 70 }, (_, i): AnswerItem => ({
      kind: 'not_found',
      notFound: miss(`query ${String(i)}`),
    }));
    const packed = packItems(items, 100);
    expect(packed.items.length + packed.budget.omittedCount).toBe(70);
    expect(packed.budget.omittedIds).toHaveLength(MAX_OMITTED_IDS);
    expect(packed.budget.omittedIds[0]).toBe(`query ${String(packed.items.length)}`);
  });
});
