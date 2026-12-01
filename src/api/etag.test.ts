import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalQuery, entityTag, ifNoneMatchHas } from './etag.ts';

describe('canonicalQuery', () => {
  it('sorts keys bytewise, drops absent fields and writes no whitespace', () => {
    expect(
      canonicalQuery({ query: 'a b', k: 10, entity: undefined, Known: 'x', hindsight: false }),
    ).toBe('{"Known":"x","hindsight":false,"k":10,"query":"a b"}');
  });

  it('keeps list order, because facts answer in request order', () => {
    expect(canonicalQuery({ entities: ['MSFT', 'AAPL'] })).not.toBe(
      canonicalQuery({ entities: ['AAPL', 'MSFT'] }),
    );
  });

  it('does not depend on the order fields were added', () => {
    expect(canonicalQuery({ a: 1, b: '2' })).toBe(canonicalQuery({ b: '2', a: 1 }));
  });
});

describe('entityTag', () => {
  it('is the first 32 hex of sha256 over the four length-prefixed strings, quoted', () => {
    // Built independently of the module: 4-byte big-endian length, then UTF-8 bytes.
    const field = (value: string) => {
      const bytes = Buffer.from(value, 'utf8');
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      return Buffer.concat([length, bytes]);
    };
    const snapshot = 'ab'.repeat(32);
    const query = '{"query":"é"}';
    const expected = createHash('sha256')
      .update(Buffer.concat([field(snapshot), field('/v1/search'), field(query), field('1')]))
      .digest('hex')
      .slice(0, 32);
    expect(entityTag(snapshot, '/v1/search', query, 1)).toBe(`"${expected}"`);
  });

  it('changes with each of its four inputs', () => {
    const base = entityTag('s', '/v1/facts', '{}', 1);
    expect(entityTag('t', '/v1/facts', '{}', 1)).not.toBe(base);
    expect(entityTag('s', '/v1/search', '{}', 1)).not.toBe(base);
    expect(entityTag('s', '/v1/facts', '{"a":1}', 1)).not.toBe(base);
    expect(entityTag('s', '/v1/facts', '{}', 2)).not.toBe(base);
  });

  it('length prefixes keep field boundaries: moving a character between fields changes the tag', () => {
    expect(entityTag('ab', 'c', '{}', 1)).not.toBe(entityTag('a', 'bc', '{}', 1));
  });
});

describe('ifNoneMatchHas', () => {
  const tag = '"0123456789abcdef0123456789abcdef"';
  it.each([
    [tag, true],
    [`W/${tag}`, true],
    [`"x", ${tag}`, true],
    ['*', true],
    [' * ', true],
    ['"x"', false],
    [tag.slice(1, -1), false],
    ['', false],
    [undefined, false],
  ])('%j matches: %s', (header, expected) => {
    expect(ifNoneMatchHas(header, tag)).toBe(expected);
  });
});
