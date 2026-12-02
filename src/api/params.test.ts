import { describe, expect, it } from 'vitest';
import { ErrorCode } from '../contracts/errors.ts';
import { factsInput, searchInput } from '../contracts/tools.ts';
import { FACTS_PARAMS, readParams, SEARCH_PARAMS, validate } from './params.ts';

describe('readParams', () => {
  it('renames q to query, turns digits into numbers and true/false into booleans', () => {
    expect(readParams('q=a+b%26c&k=7', SEARCH_PARAMS)).toEqual({
      ok: true,
      value: { query: 'a b&c', k: 7 },
    });
    expect(readParams('hindsight=false', FACTS_PARAMS)).toEqual({
      ok: true,
      value: { hindsight: false },
    });
  });

  it('refuses a number parameter that is not plain digits, naming it and the value', () => {
    for (const value of ['07', '-1', '1.5', '1e3', ' 1', '']) {
      const read = readParams(`max_tokens=${encodeURIComponent(value)}`, SEARCH_PARAMS);
      expect(read).toEqual({
        ok: false,
        error: {
          code: ErrorCode.E_BAD_INPUT,
          message: `max_tokens: expected a whole number in plain digits, got ${JSON.stringify(value)}`,
        },
      });
    }
  });

  it('leaves a boolean that is not true or false as a string for the schema to refuse', () => {
    expect(readParams('hindsight=TRUE', FACTS_PARAMS)).toEqual({
      ok: true,
      value: { hindsight: 'TRUE' },
    });
  });

  it('collects every value of a list parameter in order', () => {
    expect(readParams('entities=B&metrics=m&entities=A', FACTS_PARAMS)).toEqual({
      ok: true,
      value: { entities: ['B', 'A'], metrics: ['m'] },
    });
  });

  it('refuses a field name used as a parameter when the route renames it', () => {
    const read = readParams('query=x', SEARCH_PARAMS);
    expect(read.ok ? null : read.error.code).toBe(ErrorCode.E_BAD_INPUT);
  });

  it('refuses names inherited from Object.prototype', () => {
    expect(readParams('constructor=x', SEARCH_PARAMS).ok).toBe(false);
    expect(readParams('__proto__=x', SEARCH_PARAMS).ok).toBe(false);
  });
});

describe('validate', () => {
  it('fills the schema defaults', () => {
    expect(validate(searchInput, { query: 'x' })).toEqual({
      ok: true,
      value: { query: 'x', known: 'latest', k: 10, max_tokens: 2000 },
    });
  });

  it('is E_CAP_EXCEEDED only when every issue is over a cap', () => {
    const over = validate(searchInput, { query: 'x', k: 51, max_tokens: 9000 });
    expect(over.ok ? null : over.error.code).toBe(ErrorCode.E_CAP_EXCEEDED);
    const mixed = validate(searchInput, { query: 'x', k: 51, valid: 'soon' });
    expect(mixed.ok ? null : mixed.error.code).toBe(ErrorCode.E_BAD_INPUT);
  });

  it('names the field of each issue and lists at most three', () => {
    const result = validate(factsInput, {
      entities: [],
      metrics: [],
      periods: [],
      known: 'x',
      max_tokens: 1,
    });
    expect(result.ok).toBe(false);
    const message = result.ok ? '' : result.error.message;
    expect(message).toMatch(/^entities: /);
    expect(message).toMatch(/; and \d+ more$/);
    expect(message.split('; ').length).toBe(4);
  });
});
