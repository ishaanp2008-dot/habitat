import { readFileSync } from 'node:fs';
import { format } from 'prettier';
import { describe, expect, it } from 'vitest';
import { formatJson } from './json-file.ts';

const prettierOptions = JSON.parse(
  readFileSync(new URL('../../.prettierrc', import.meta.url), 'utf8'),
) as Record<string, unknown>;

async function prettier(text: string): Promise<string> {
  return format(text, { ...prettierOptions, parser: 'json', filepath: 'x.json' });
}

const samples: unknown[] = [
  {},
  [],
  { a: [] },
  { evidence: ['0000320193-23-000106'], tolerance: null, n: 3, ok: true },
  { list: [1, 2, 3], nested: { deeper: { deepest: ['x', 'y'] } } },
  {
    pairs: [
      ['entity', 4],
      ['slot', 1391],
    ],
  },
  {
    objects: [
      { a: 1, b: 2 },
      { a: 3, b: 4 },
    ],
  },
  { one: [{ only: 1 }] },
  { long: Array.from({ length: 12 }, (_, i) => `item-number-${String(i)}`) },
  { edge: ['x'.repeat(84)] },
  { edge: ['x'.repeat(85)] },
  { edge: ['x'.repeat(86)] },
  { first: { second: ['y'.repeat(70)] }, last: ['z'.repeat(90)] },
  { text: 'quotes " and \\ and é and \n newlines' },
];

describe('formatJson', () => {
  it.each(samples.map((sample) => [JSON.stringify(sample).slice(0, 40), sample]))(
    'writes what Prettier leaves unchanged: %s',
    async (_name, sample) => {
      const text = formatJson(sample);
      expect(await prettier(text)).toBe(text);
      expect(JSON.parse(text)).toEqual(sample);
    },
  );

  it('leaves the committed development task set unchanged', async () => {
    const text = readFileSync(new URL('../../bench/tasks/dev.json', import.meta.url), 'utf8');
    expect(formatJson(JSON.parse(text))).toBe(text);
    expect(await prettier(text)).toBe(text);
  });

  it('refuses a value with no JSON form', () => {
    expect(() => formatJson(undefined)).toThrow(TypeError);
  });
});
