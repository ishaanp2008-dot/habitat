import { describe, expect, it } from 'vitest';
import { parseCitation } from './citation.ts';
import { nameScore, nameWords, normalizeName } from './names.ts';
import { labelText, parsePeriod } from './period.ts';

describe('name words', () => {
  it('ignore case, punctuation and corporate suffixes', () => {
    expect(nameWords('APPLE COMPUTER INC/ FA')).toEqual(['apple', 'computer', 'fa']);
    expect(normalizeName('Apple Inc.')).toBe(normalizeName('apple'));
    expect(normalizeName('Tootsie Roll Industries, Inc.')).toBe('tootsie roll industries');
    expect(normalizeName('Acme Corporation Ltd plc Co Company Incorporated Corp')).toBe('acme');
  });

  it('score 1 for the same words, 0 for none shared, symmetrically', () => {
    expect(nameScore(['apple'], ['apple'])).toBe(1);
    expect(nameScore(['apple'], ['tootsie', 'roll'])).toBe(0);
    expect(nameScore([], ['apple'])).toBe(0);
    expect(nameScore(['tootsie', 'roll'], ['tootsie', 'roll', 'industries'])).toBe(0.8);
    expect(nameScore(['tootsie', 'roll', 'industries'], ['tootsie', 'roll'])).toBe(0.8);
  });
});

describe('the period grammar', () => {
  it.each([
    ['FY2023', { kind: 'label', fiscalYear: 2023, periodClass: 'FY' }],
    ['fy 2023', { kind: 'label', fiscalYear: 2023, periodClass: 'FY' }],
    ['fiscal 2023', { kind: 'label', fiscalYear: 2023, periodClass: 'FY' }],
    ['Fiscal  Year 2023', { kind: 'label', fiscalYear: 2023, periodClass: 'FY' }],
    ['Q2 2024', { kind: 'label', fiscalYear: 2024, periodClass: 'Q2' }],
    ['q4 FY2024', { kind: 'label', fiscalYear: 2024, periodClass: 'Q4' }],
    ['H1 2024', { kind: 'label', fiscalYear: 2024, periodClass: 'H1' }],
    ['9M fy 2024', { kind: 'label', fiscalYear: 2024, periodClass: '9M' }],
    ['2023-09-30', { kind: 'date', date: '2023-09-30' }],
    [' latest ', { kind: 'latest' }],
  ])('reads %j', (text, spec) => {
    expect(parsePeriod(text)).toEqual(spec);
  });

  it.each(['Q5 2024', 'FY23', '2023-02-30', 'H2 2024', 'Q2', 'latest FY', 'FY2023 revenue', ''])(
    'rejects %j as a whole string',
    (text) => {
      expect(parsePeriod(text)).toBeUndefined();
    },
  );

  it('writes labels the way the grammar reads them back', () => {
    for (const periodClass of ['FY', 'Q1', 'Q2', 'Q3', 'Q4', 'H1', '9M'] as const) {
      const text = labelText(2024, periodClass);
      expect(parsePeriod(text)).toEqual({ kind: 'label', fiscalYear: 2024, periodClass });
    }
  });
});

describe('CFR citations', () => {
  it.each([
    ['12 CFR 1026.43', '12 CFR 1026.43', ''],
    ['12 C.F.R. § 1026.43', '12 CFR 1026.43', ''],
    ['12 cfr §1026.43(c)(2)(i)', '12 CFR 1026.43', '(c)(2)(i)'],
    ['  31 CFR Section 1010.100 ', '31 CFR 1010.100', ''],
    ['31 C.F.R. Sec. 1010.230', '31 CFR 1010.230', ''],
  ])('read %j as the section %s', (text, path, paragraph) => {
    const citation = parseCitation(text);
    expect(citation?.path).toBe(path);
    expect(citation?.paragraph).toBe(paragraph);
  });

  it('name the part entity, the title and the section', () => {
    expect(parseCitation('12 CFR 1026.43')).toEqual({
      entity: 'ecfr:12:1026',
      title: 12,
      section: '1026.43',
      path: '12 CFR 1026.43',
      paragraph: '',
    });
  });

  it.each([
    '0 CFR 1026.43',
    '12 CFR 1026',
    'see 12 CFR 1026.43',
    '12 CFR 1026.43 and more',
    '§ 1026.43',
    'AAPL revenue FY2023',
  ])('reject %j', (text) => {
    expect(parseCitation(text)).toBeUndefined();
  });
});
