import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { Stemmer } from './stemmer.ts';

const stemmer = new Stemmer();
afterAll(() => {
  stemmer.close();
});

describe('Stemmer', () => {
  it('gives the porter stems of a text in order, repeats included', () => {
    expect(stemmer.stems('Appraisals of appraised homes; appraisals.')).toEqual([
      'apprais',
      'of',
      'apprais',
      'home',
      'apprais',
    ]);
    expect(stemmer.stems('')).toEqual([]);
  });

  it('finds a query word for a stem that does not stem to itself', () => {
    expect(stemmer.stems('apprais')).toEqual(['apprai']);
    const word = stemmer.queryWord('apprais');
    expect(stemmer.stems(word)).toEqual(['apprais']);
    expect(stemmer.queryWord('apprais')).toBe(word);
    expect(stemmer.queryWord('incom')).toBe('incom');
  });

  it('finds, for the stem of any word, a query word that stems back to it', () => {
    const word = fc.stringMatching(/^[aeiouybcdglmnrst]{2,12}$/);
    fc.assert(
      fc.property(word, (w) => {
        const [stem] = stemmer.stems(w);
        if (stem !== undefined) {
          expect(stemmer.stems(stemmer.queryWord(stem))).toEqual([stem]);
        }
      }),
      { numRuns: 500 },
    );
  });

  it('returns a text that is not one stem unchanged, so it matches nothing', () => {
    expect(stemmer.queryWord('two words')).toBe('two words');
  });

  it('stems the stop words', () => {
    const stop = stemmer.stopStems();
    expect(stop.has('the')).toBe(true);
    expect(stop.has('thi')).toBe(true);
    expect(stop.has('lender')).toBe(false);
  });
});
