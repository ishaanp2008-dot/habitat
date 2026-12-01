import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { IsoDate } from '../../core/date.ts';
import { readGold, type GoldPeriod, type GoldQuestion } from './reader.ts';

// A synthetic companyfacts file in the real file's shape; no value in it describes a real company.
const fixture = readFileSync(
  fileURLToPath(
    new URL('../../../test/fixtures/bench/gold/companyfacts-synthetic.json', import.meta.url),
  ),
  'utf8',
);

function question(tag: string, period: GoldPeriod, vintage: GoldQuestion['vintage']): GoldQuestion {
  return { cik: 1, taxonomy: 'us-gaap', tag, unit: 'USD', period, vintage };
}

const day = (text: string): IsoDate => text as IsoDate;

describe('the gold reader', () => {
  it('takes the earliest filing for first_reported and the latest for latest', () => {
    const period: GoldPeriod = { kind: 'annual', end: day('2022-09-30') };
    expect(readGold(fixture, question('Revenues', period, 'first_reported'))).toEqual({
      ok: true,
      value: {
        value: '1000',
        unit: 'USD',
        accession: '0000000001-22-000010',
        filed: '2022-11-01',
        form: '10-K',
        evidence: ['0000000001-22-000010'],
      },
    });
    expect(readGold(fixture, question('Revenues', period, 'latest'))).toMatchObject({
      ok: true,
      value: { value: '1005', accession: '0000000001-24-000010', filed: '2024-11-01' },
    });
  });

  it('tells a quarter from a year and from a year-to-date span ending the same day', () => {
    expect(
      readGold(
        fixture,
        question('Revenues', { kind: 'quarter', end: day('2022-09-30') }, 'latest'),
      ),
    ).toMatchObject({ ok: true, value: { value: '300' } });
    expect(
      readGold(
        fixture,
        question('Revenues', { kind: 'quarter', end: day('2023-06-30') }, 'latest'),
      ),
    ).toMatchObject({ ok: true, value: { value: '250' } });
    expect(
      readGold(fixture, question('Revenues', { kind: 'annual', end: day('2023-06-30') }, 'latest')),
    ).toMatchObject({ ok: false, error: { code: 'no_fact' } });
  });

  it('tells an instant from a duration ending the same day', () => {
    expect(
      readGold(fixture, question('Assets', { kind: 'instant', end: day('2023-09-30') }, 'latest')),
    ).toMatchObject({ ok: true, value: { value: '5000.25' } });
    expect(
      readGold(fixture, question('Assets', { kind: 'annual', end: day('2023-09-30') }, 'latest')),
    ).toMatchObject({ ok: true, value: { value: '1' } });
  });

  it('keeps every digit of the source token', () => {
    expect(
      readGold(fixture, question('Revenues', { kind: 'annual', end: day('2023-09-30') }, 'latest')),
    ).toMatchObject({ ok: true, value: { value: '9007199254740993' } });
    const tiny = JSON.stringify({
      cik: 1,
      facts: { 'us-gaap': { X: { units: { USD: [] } } } },
    }).replace(
      '"USD":[]',
      '"USD":[{"end":"2020-12-31","val":0.10000000000000000555,"accn":"a","form":"10-K","filed":"2021-02-01"}]',
    );
    expect(
      readGold(tiny, question('X', { kind: 'instant', end: day('2020-12-31') }, 'latest')),
    ).toMatchObject({ ok: true, value: { value: '0.10000000000000000555' } });
  });

  it('reads negative values', () => {
    expect(
      readGold(
        fixture,
        question('NetIncomeLoss', { kind: 'annual', end: day('2022-09-30') }, 'first_reported'),
      ),
    ).toMatchObject({ ok: true, value: { value: '-42.5' } });
  });

  it('reads only filings of the forms a question names', () => {
    const asked = question('Assets', { kind: 'instant', end: day('2023-09-30') }, 'latest');
    expect(readGold(fixture, { ...asked, forms: ['10-K', '10-Q'] })).toMatchObject({
      ok: true,
      value: { form: '10-K', evidence: ['0000000001-23-000010'] },
    });
    expect(readGold(fixture, { ...asked, forms: ['8-K'] })).toMatchObject({
      ok: true,
      value: { form: '8-K', evidence: ['0000000001-23-000011'] },
    });
    expect(readGold(fixture, { ...asked, forms: ['10-Q'] })).toMatchObject({
      ok: false,
      error: { code: 'no_fact' },
    });
  });

  it('lists every accession filed the same day with the same value as evidence', () => {
    expect(
      readGold(fixture, question('Assets', { kind: 'instant', end: day('2023-09-30') }, 'latest')),
    ).toMatchObject({
      ok: true,
      value: { evidence: ['0000000001-23-000010', '0000000001-23-000011'] },
    });
  });

  it('refuses a vintage when filings of that day disagree', () => {
    expect(
      readGold(
        fixture,
        question('Liabilities', { kind: 'instant', end: day('2023-09-30') }, 'first_reported'),
      ),
    ).toMatchObject({ ok: false, error: { code: 'ambiguous_vintage' } });
  });

  it('refuses a filing that reports two values for one period', () => {
    expect(
      readGold(
        fixture,
        question('NetIncomeLoss', { kind: 'annual', end: day('2023-09-30') }, 'latest'),
      ),
    ).toMatchObject({ ok: false, error: { code: 'conflict_in_filing' } });
  });

  it.each<[string, GoldQuestion, string]>([
    [
      '{',
      question('Revenues', { kind: 'instant', end: day('2020-01-01') }, 'latest'),
      'json_malformed',
    ],
    ['[]', question('Revenues', { kind: 'instant', end: day('2020-01-01') }, 'latest'), 'shape'],
    [
      '{"cik":"1"}',
      question('Revenues', { kind: 'instant', end: day('2020-01-01') }, 'latest'),
      'shape',
    ],
  ])('refuses malformed text %j', (text, asked, code) => {
    expect(readGold(text, asked)).toMatchObject({ ok: false, error: { code } });
  });

  it('refuses another company, an unknown concept, a missing period and a malformed fact', () => {
    const period: GoldPeriod = { kind: 'annual', end: day('2022-09-30') };
    expect(readGold(fixture, { ...question('Revenues', period, 'latest'), cik: 2 })).toMatchObject({
      ok: false,
      error: { code: 'wrong_company' },
    });
    expect(readGold(fixture, question('NoSuchTag', period, 'latest'))).toMatchObject({
      ok: false,
      error: { code: 'no_concept' },
    });
    expect(
      readGold(fixture, { ...question('Revenues', period, 'latest'), unit: 'EUR' }),
    ).toMatchObject({
      ok: false,
      error: { code: 'no_concept' },
    });
    expect(
      readGold(fixture, question('Revenues', { kind: 'annual', end: day('2019-09-30') }, 'latest')),
    ).toMatchObject({ ok: false, error: { code: 'no_fact' } });
    expect(readGold(fixture, question('BadDate', period, 'latest'))).toMatchObject({
      ok: false,
      error: { code: 'shape' },
    });
  });
});

describe('the gold reader stays independent of the index', () => {
  it('imports only from src/core and src/contracts', () => {
    const folder = fileURLToPath(new URL('.', import.meta.url));
    const sources = readdirSync(folder).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    expect(sources.length).toBeGreaterThan(0);
    for (const name of sources) {
      const text = readFileSync(`${folder}/${name}`, 'utf8');
      const specifiers = [...text.matchAll(/(?:import|export)[^'"]*from\s+['"]([^'"]+)['"]/g)].map(
        (match) => match[1] ?? '',
      );
      for (const specifier of specifiers) {
        expect(specifier, `${name} imports ${specifier}`).toMatch(
          /^(?:\.\.\/\.\.\/(?:core|contracts)\/[\w-]+\.ts|\.\/[\w-]+\.ts)$/,
        );
      }
      expect(text).not.toMatch(/\bimport\(/);
    }
  });
});

describe('malformed facts', () => {
  const base = { end: '2020-12-31', val: 1, accn: 'a', form: '10-K', filed: '2021-02-01' };
  const fileWith = (entries: unknown): string =>
    JSON.stringify({ cik: 1, facts: { 'us-gaap': { X: { units: { USD: entries } } } } });
  const asked = question('X', { kind: 'instant', end: day('2020-12-31') }, 'latest');

  it.each<[string, unknown]>([
    ['a list of facts that is not a list', { not: 'a list' }],
    ['a fact that is not an object', [1]],
    ['a value that is not a number', [{ ...base, val: '1' }]],
    ['an accession that is not text', [{ ...base, accn: 7 }]],
    ['a start date that does not exist', [{ ...base, start: '2020-02-30' }]],
    ['a filing date that is missing', [{ ...base, filed: undefined }]],
  ])('refuses %s', (_label, entries) => {
    expect(readGold(fileWith(entries), asked)).toMatchObject({
      ok: false,
      error: { code: 'shape' },
    });
  });

  it('refuses a value with more digits than an exact decimal may hold', () => {
    const text = fileWith([base]).replace('"val":1', `"val":${'9'.repeat(2000)}`);
    expect(readGold(text, asked)).toMatchObject({ ok: false, error: { code: 'shape' } });
  });
});
