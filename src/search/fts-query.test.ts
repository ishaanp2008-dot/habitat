import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { matchExpression, queryTokens, quoteTerm } from './fts-query.ts';

describe('queryTokens', () => {
  it('splits on every FTS5 operator character and keeps words as written', () => {
    expect(queryTokens('"Escrow"* AND heading:(loan^) -x +y {a b} NEAR/3 é1')).toEqual([
      'Escrow',
      'AND',
      'heading',
      'loan',
      'x',
      'y',
      'a',
      'b',
      'NEAR',
      '3',
      'é1',
    ]);
  });

  it('gives no token for text without letters or digits', () => {
    expect(queryTokens(' *"():^-+{} ')).toEqual([]);
  });
});

describe('quoteTerm', () => {
  it('wraps in double quotes and doubles any quote inside', () => {
    expect(quoteTerm('loan')).toBe('"loan"');
    expect(quoteTerm('a"b')).toBe('"a""b"');
  });
});

describe('matchExpression', () => {
  it('joins quoted terms with AND or OR and nothing else', () => {
    expect(matchExpression(['escrow', 'NEAR'], 'and')).toBe('"escrow" AND "NEAR"');
    expect(matchExpression(['escrow', 'NEAR'], 'or')).toBe('"escrow" OR "NEAR"');
  });

  it('refuses an empty term list', () => {
    expect(() => matchExpression([], 'and')).toThrow(RangeError);
  });

  it('has the fixed shape "t" (AND "t")* for any input text', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 80 }), (text) => {
        const tokens = queryTokens(text);
        fc.pre(tokens.length > 0);
        const expression = matchExpression(tokens, 'and');
        expect(expression).toMatch(/^"[^"]+"(?: AND "[^"]+")*$/u);
        expect(expression.split(' AND ')).toHaveLength(tokens.length);
      }),
    );
  });
});
