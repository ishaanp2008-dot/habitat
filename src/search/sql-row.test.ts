import { describe, expect, it } from 'vitest';
import { searchConceptText } from './lexical.ts';
import { blob, nullableText, number, text } from './sql-row.ts';
import { addConcept, withCorpus } from './testing/corpus.ts';

describe('row readers', () => {
  const row = { s: 'x', n: 7, b: new Uint8Array([1]), z: null };

  it('return a value of the expected type', () => {
    expect([text(row, 's'), number(row, 'n'), blob(row, 'b')]).toEqual([
      'x',
      7,
      new Uint8Array([1]),
    ]);
    expect([nullableText(row, 'z'), nullableText(row, 's')]).toEqual([null, 'x']);
  });

  it('throw a TypeError for any other type or a missing column', () => {
    expect(() => text(row, 'n')).toThrow('column n is not text');
    expect(() => number(row, 's')).toThrow(TypeError);
    expect(() => blob(row, 's')).toThrow(TypeError);
    expect(() => nullableText(row, 'n')).toThrow(TypeError);
    expect(() => text(row, 'missing')).toThrow(TypeError);
  });

  it('stop a search on a full-text row of the wrong type instead of returning it', () => {
    withCorpus((db) => {
      addConcept(db, 'us-gaap:Revenues', 'Revenues', null, 1);
      // FTS5 columns are untyped: a number stored as a label reaches the reader as a number.
      db.prepare('UPDATE concept_fts SET label = 42, description = ? WHERE key = ?').run(
        'revenues',
        'us-gaap:Revenues',
      );
      expect(() =>
        searchConceptText(db, { text: 'revenues', limit: 5, seq: 1, entity: null }),
      ).toThrow('column label is not text');
    });
  });
});
